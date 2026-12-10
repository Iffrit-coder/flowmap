import type { ServerResponse } from 'node:http'
import { nanoid } from 'nanoid'
import sql from '../../_lib/db.js'
import { readJson, sendJson, withErrors } from '../../_lib/http.js'
import type { ApiRequest } from '../../_lib/http.js'
import { checkRedirectUri, hashSecret } from '../../_lib/oauth.js'
import type { AuthMethod } from '../../_lib/oauth.js'
import { clientIp, hit } from '../../_lib/rateLimit.js'
import { randomBytes } from 'node:crypto'

const METHODS: AuthMethod[] = ['none', 'client_secret_post', 'client_secret_basic']

/** Dynamic client registration (RFC 7591). Open by design — that is how an MCP
 * client that has never heard of this deployment gets a client_id — so it is
 * throttled, and registering grants nothing until a user approves the client. */
export default withErrors('oauth/register', async (req: ApiRequest, res: ServerResponse) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })

  const throttle = await hit({ key: `oauth-register:ip:${clientIp(req)}`, max: 30, windowSeconds: 3600 })
  if (throttle.limited) {
    res.setHeader('Retry-After', String(throttle.retryAfter))
    return sendJson(res, 429, { error: 'too_many_requests', error_description: 'Too many registrations. Try again later.' })
  }

  let body: Record<string, unknown>
  try {
    body = (await readJson<Record<string, unknown>>(req)) ?? {}
  } catch {
    return sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Body must be JSON.' })
  }

  const uris = body.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must list 1–10 URIs.' })
  }
  for (const uri of uris) {
    const problem = checkRedirectUri(uri)
    if (problem) return sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: problem })
  }

  const requested = body.token_endpoint_auth_method ?? 'none'
  if (!METHODS.includes(requested as AuthMethod)) {
    return sendJson(res, 400, {
      error: 'invalid_client_metadata',
      error_description: `token_endpoint_auth_method must be one of ${METHODS.join(', ')}.`,
    })
  }
  const authMethod = requested as AuthMethod

  const grantTypes = Array.isArray(body.grant_types) ? body.grant_types : ['authorization_code', 'refresh_token']
  if (grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
    return sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Unsupported grant_types.' })
  }

  const rawName = typeof body.client_name === 'string' ? body.client_name.trim() : ''
  const name = (rawName || 'Unnamed app').slice(0, 100)

  const clientId = `mcp_${nanoid(24)}`
  const secret = authMethod === 'none' ? null : randomBytes(32).toString('base64url')

  await sql`
    insert into oauth_clients (client_id, client_secret_hash, name, redirect_uris, auth_method)
    values (${clientId}, ${secret ? hashSecret(secret) : null}, ${name}, ${JSON.stringify(uris)}::jsonb, ${authMethod})
  `

  sendJson(res, 201, {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    redirect_uris: uris,
    token_endpoint_auth_method: authMethod,
    grant_types: grantTypes,
    response_types: ['code'],
  })
})
