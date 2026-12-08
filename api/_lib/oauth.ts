import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import sql from './db.js'

/** The single scope flowmap hands out. It covers everything the signed-in user
 * can do with maps — the same reach the website has — so there is no point
 * pretending finer scopes exist until something actually enforces them. */
export const SCOPE = 'maps'

const CODE_TTL_SECONDS = 10 * 60
const ACCESS_TTL_SECONDS = 60 * 60
const REFRESH_TTL_SECONDS = 60 * 24 * 60 * 60

/** The origin this deployment is served from. `APP_URL` wins when set; without
 * it the request's own host is used. Unlike emailed links, nothing built from
 * this is ever shown to anyone but the requester, so a forged Host only
 * misleads the forger. */
export function publicOrigin(req: IncomingMessage): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '')
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim()
  const host = first(req.headers['x-forwarded-host']) || first(req.headers.host) || 'localhost'
  const proto = first(req.headers['x-forwarded-proto']) || (/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? 'http' : 'https')
  return `${proto}://${host}`
}

export function mcpUrl(origin: string): string {
  return `${origin}/api/mcp`
}

export function resourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource/api/mcp`
}

export function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function rawToken(): string {
  return randomBytes(32).toString('base64url')
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && timingSafeEqual(x, y)
}

// ---------------------------------------------------------------------------
// Clients

export type AuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic'

export type Client = {
  clientId: string
  name: string
  redirectUris: string[]
  authMethod: AuthMethod
  secretHash: string | null
}

export async function getClient(clientId: unknown): Promise<Client | null> {
  if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > 100) return null
  const rows = await sql`
    select client_id, client_secret_hash, name, redirect_uris, auth_method
      from oauth_clients where client_id = ${clientId}
  `
  if (rows.length === 0) return null
  const r = rows[0]
  return {
    clientId: r.client_id as string,
    name: r.name as string,
    redirectUris: r.redirect_uris as string[],
    authMethod: r.auth_method as AuthMethod,
    secretHash: (r.client_secret_hash as string | null) ?? null,
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** What a registered redirect may look like. https anywhere; plain http only
 * back to the user's own machine (native clients such as Claude Code listen on
 * a local port); and private-use schemes for desktop apps. The schemes a
 * browser would execute or render in place are refused outright. */
export function checkRedirectUri(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2000) return 'redirect_uri must be a string'
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return `${value} is not a valid URL`
  }
  if (url.hash) return 'redirect_uri must not contain a fragment'
  const scheme = url.protocol.slice(0, -1).toLowerCase()
  if (['javascript', 'data', 'file', 'vbscript', 'blob', 'about'].includes(scheme)) {
    return `${scheme}: redirect URIs are not allowed`
  }
  if (scheme === 'http' && !LOOPBACK.has(url.hostname)) {
    return 'http redirect URIs are only allowed for localhost'
  }
  return null
}

/** Exact match, except that a loopback redirect may come back on any port —
 * a native client gets whatever port is free when it starts (RFC 8252 §7.3). */
export function redirectMatches(registered: string[], candidate: string): boolean {
  if (registered.includes(candidate)) return true
  let c: URL
  try {
    c = new URL(candidate)
  } catch {
    return false
  }
  if (c.protocol !== 'http:' || !LOOPBACK.has(c.hostname)) return false
  return registered.some((r) => {
    try {
      const u = new URL(r)
      return (
        u.protocol === 'http:' &&
        u.hostname === c.hostname &&
        u.pathname === c.pathname &&
        u.search === c.search
      )
    } catch {
      return false
    }
  })
}

/** Checks the credentials a token request carries against the client's
 * registration. Public clients carry none and are held to PKCE instead. */
export function authenticateClient(
  client: Client,
  req: IncomingMessage,
  body: Record<string, string>,
): boolean {
  if (client.authMethod === 'none') return true
  let secret: string | undefined
  const header = req.headers.authorization
  if (header?.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    if (idx !== -1 && decodeURIComponent(decoded.slice(0, idx)) === client.clientId) {
      secret = decodeURIComponent(decoded.slice(idx + 1))
    }
  } else if (typeof body.client_secret === 'string') {
    secret = body.client_secret
  }
  if (!secret || !client.secretHash) return false
  return safeEqualHex(hashSecret(secret), client.secretHash)
}

// ---------------------------------------------------------------------------
// The authorization request, as the consent screen sends it back

export type AuthorizeParams = {
  client_id?: string
  redirect_uri?: string
  response_type?: string
  code_challenge?: string
  code_challenge_method?: string
  state?: string
  scope?: string
  resource?: string
}

export type CheckedAuthorize =
  /** Nothing the user can be shown a screen for, and nowhere safe to send them. */
  | { kind: 'fatal'; error: string }
  /** The client is known and the redirect is its own, so the error goes back there. */
  | { kind: 'redirect-error'; redirect: string }
  | { kind: 'ok'; client: Client; redirectUri: string; challenge: string; resource: string | null }

export function errorRedirect(redirectUri: string, error: string, state: string | undefined, iss: string, description?: string): string {
  const url = new URL(redirectUri)
  url.searchParams.set('error', error)
  if (description) url.searchParams.set('error_description', description)
  if (state) url.searchParams.set('state', state)
  url.searchParams.set('iss', iss)
  return url.toString()
}

/** Validates an authorization request in the order RFC 6749 §4.1.2.1 demands:
 * until the client and redirect URI are both known-good, errors must not be
 * sent to the redirect URI, or this endpoint becomes an open redirector. */
export async function checkAuthorize(p: AuthorizeParams, origin: string): Promise<CheckedAuthorize> {
  const client = await getClient(p.client_id)
  if (!client) return { kind: 'fatal', error: 'This app is not registered with flowmap. Try connecting again from the app.' }

  let redirectUri = p.redirect_uri
  if (!redirectUri) {
    if (client.redirectUris.length !== 1) return { kind: 'fatal', error: 'The app did not say where to return to.' }
    redirectUri = client.redirectUris[0]
  }
  if (!redirectMatches(client.redirectUris, redirectUri)) {
    return { kind: 'fatal', error: 'The app asked to return somewhere it did not register.' }
  }

  const fail = (error: string, description: string): CheckedAuthorize => ({
    kind: 'redirect-error',
    redirect: errorRedirect(redirectUri, error, p.state, origin, description),
  })

  if (p.response_type !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.')
  // PKCE is mandatory in OAuth 2.1, and plain is not worth supporting: every
  // MCP client already does S256.
  if (!p.code_challenge || p.code_challenge_method !== 'S256') {
    return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.')
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge)) return fail('invalid_request', 'Malformed code_challenge.')

  // The resource indicator (RFC 8707) pins the token to this server. Anything
  // else would mean minting a token meant for somebody else's API.
  let resource: string | null = null
  if (p.resource) {
    const normalized = p.resource.replace(/\/+$/, '')
    if (normalized !== mcpUrl(origin) && normalized !== origin) {
      return fail('invalid_target', 'This server only issues tokens for its own MCP endpoint.')
    }
    resource = mcpUrl(origin)
  }

  return { kind: 'ok', client, redirectUri, challenge: p.code_challenge, resource }
}

// ---------------------------------------------------------------------------
// Codes and tokens

export async function issueCode(args: {
  clientId: string
  userId: string
  redirectUri: string
  challenge: string
  resource: string | null
}): Promise<string> {
  const code = rawToken()
  const expiresAt = new Date(Date.now() + CODE_TTL_SECONDS * 1000).toISOString()
  await sql`
    insert into oauth_tokens (token_hash, kind, client_id, user_id, scope, resource, redirect_uri, code_challenge, expires_at)
    values (${hashSecret(code)}, 'code', ${args.clientId}, ${args.userId}, ${SCOPE}, ${args.resource},
            ${args.redirectUri}, ${args.challenge}, ${expiresAt})
  `
  return code
}

export type TokenResponse = {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

async function issuePair(clientId: string, userId: string, resource: string | null): Promise<TokenResponse> {
  const access = rawToken()
  const refresh = rawToken()
  const accessExpiry = new Date(Date.now() + ACCESS_TTL_SECONDS * 1000).toISOString()
  const refreshExpiry = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000).toISOString()
  await sql`
    insert into oauth_tokens (token_hash, kind, client_id, user_id, scope, resource, expires_at)
    values (${hashSecret(access)}, 'access', ${clientId}, ${userId}, ${SCOPE}, ${resource}, ${accessExpiry}),
           (${hashSecret(refresh)}, 'refresh', ${clientId}, ${userId}, ${SCOPE}, ${resource}, ${refreshExpiry})
  `
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_SECONDS, refresh_token: refresh, scope: SCOPE }
}

export class GrantError extends Error {
  readonly code: 'invalid_grant' | 'invalid_request' | 'invalid_target'

  constructor(code: 'invalid_grant' | 'invalid_request' | 'invalid_target', message: string) {
    super(message)
    this.code = code
  }
}

/** Redeems a code. The delete-returning is what makes it single-use: two
 * concurrent redemptions cannot both get the row back. */
export async function redeemCode(args: {
  code: string
  clientId: string
  redirectUri: string | undefined
  verifier: string | undefined
  resource: string | undefined
  origin: string
}): Promise<TokenResponse> {
  const rows = await sql`
    delete from oauth_tokens
     where token_hash = ${hashSecret(args.code)} and kind = 'code'
    returning client_id, user_id, redirect_uri, code_challenge, resource, expires_at
  `
  if (rows.length === 0) throw new GrantError('invalid_grant', 'Unknown or already-used authorization code.')
  const row = rows[0]
  if (new Date(row.expires_at as string).getTime() < Date.now()) {
    throw new GrantError('invalid_grant', 'Authorization code has expired.')
  }
  if (row.client_id !== args.clientId) throw new GrantError('invalid_grant', 'Code was issued to a different client.')
  if (args.redirectUri !== undefined && args.redirectUri !== row.redirect_uri) {
    throw new GrantError('invalid_grant', 'redirect_uri does not match the authorization request.')
  }
  if (!args.verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(args.verifier)) {
    throw new GrantError('invalid_request', 'A valid code_verifier is required.')
  }
  const challenge = createHash('sha256').update(args.verifier).digest('base64url')
  if (challenge !== row.code_challenge) throw new GrantError('invalid_grant', 'PKCE verification failed.')

  const resource = (row.resource as string | null) ?? (args.resource ? mcpUrl(args.origin) : null)
  return issuePair(args.clientId, row.user_id as string, resource)
}

/** Rotates a refresh token: the presented one is consumed and a fresh pair is
 * issued, so a leaked refresh token stops working the first time either party
 * uses it. Withdrawing the grant (the Connections panel) kills it too. */
export async function refresh(args: { token: string; clientId: string }): Promise<TokenResponse> {
  const rows = await sql`
    delete from oauth_tokens
     where token_hash = ${hashSecret(args.token)} and kind = 'refresh'
    returning client_id, user_id, resource, expires_at
  `
  if (rows.length === 0) throw new GrantError('invalid_grant', 'Unknown or already-used refresh token.')
  const row = rows[0]
  if (row.client_id !== args.clientId) throw new GrantError('invalid_grant', 'Token was issued to a different client.')
  if (new Date(row.expires_at as string).getTime() < Date.now()) {
    throw new GrantError('invalid_grant', 'Refresh token has expired.')
  }
  const grant = await sql`
    select 1 from oauth_grants where user_id = ${row.user_id as string} and client_id = ${args.clientId}
  `
  if (grant.length === 0) throw new GrantError('invalid_grant', 'Access to this account was withdrawn.')
  return issuePair(args.clientId, row.user_id as string, (row.resource as string | null) ?? null)
}

export type BearerAuth = { userId: string; clientId: string }

/** Resolves an `Authorization: Bearer` header to the user it acts for. */
export async function verifyBearer(req: IncomingMessage, origin: string): Promise<BearerAuth | null> {
  const header = req.headers.authorization
  if (!header || !/^Bearer\s+/i.test(header)) return null
  const token = header.replace(/^Bearer\s+/i, '').trim()
  if (token.length < 20 || token.length > 200) return null

  const rows = await sql`
    select user_id, client_id, resource from oauth_tokens
     where token_hash = ${hashSecret(token)} and kind = 'access' and expires_at > now()
  `
  if (rows.length === 0) return null
  // A token bound to some other resource is not ours to honour (RFC 8707).
  const resource = rows[0].resource as string | null
  if (resource && resource !== mcpUrl(origin)) return null

  const userId = rows[0].user_id as string
  const clientId = rows[0].client_id as string
  // Throttled to one write every few minutes; this runs on every tool call.
  await sql`
    update oauth_grants set last_used_at = now()
     where user_id = ${userId} and client_id = ${clientId}
       and (last_used_at is null or last_used_at < now() - interval '5 minutes')
  `
  return { userId, clientId }
}

/** Housekeeping only — expired rows are never honoured, just never deleted. */
export async function pruneExpired(): Promise<void> {
  await sql`delete from oauth_tokens where expires_at < now() - interval '1 day'`
}
