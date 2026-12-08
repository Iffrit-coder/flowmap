import type { ServerResponse } from 'node:http'
import sql from '../../_lib/db.js'
import { readForm, sendJson, withErrors } from '../../_lib/http.js'
import type { ApiRequest } from '../../_lib/http.js'
import { GrantError, authenticateClient, getClient, hashSecret, pruneExpired, publicOrigin, redeemCode, refresh } from '../../_lib/oauth.js'
import { clientIp, hit } from '../../_lib/rateLimit.js'

/** The client_id can arrive in the body or, for client_secret_basic, only in
 * the Authorization header. */
function clientIdFrom(req: ApiRequest, body: Record<string, string>): string | undefined {
  if (body.client_id) return body.client_id
  const header = req.headers.authorization
  if (header?.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    if (idx !== -1) return decodeURIComponent(decoded.slice(0, idx))
  }
  return undefined
}

/** POST /api/oauth/token — RFC 6749 §3.2. Errors use the OAuth shape
 * (`error` + `error_description`), not the app's, because OAuth clients parse it. */
export const token = withErrors('oauth/token', async (req: ApiRequest, res: ServerResponse) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'invalid_request', error_description: 'POST only.' })
  res.setHeader('Pragma', 'no-cache')

  const throttle = await hit({ key: `oauth-token:ip:${clientIp(req)}`, max: 300, windowSeconds: 3600 })
  if (throttle.limited) {
    res.setHeader('Retry-After', String(throttle.retryAfter))
    return sendJson(res, 429, { error: 'slow_down', error_description: 'Too many token requests.' })
  }

  const body = await readForm(req)
  const client = await getClient(clientIdFrom(req, body))
  if (!client || !authenticateClient(client, req, body)) {
    return sendJson(res, 401, { error: 'invalid_client', error_description: 'Unknown client or bad credentials.' })
  }

  try {
    if (body.grant_type === 'authorization_code') {
      if (!body.code) throw new GrantError('invalid_request', 'code is required.')
      const tokens = await redeemCode({
        code: body.code,
        clientId: client.clientId,
        redirectUri: body.redirect_uri,
        verifier: body.code_verifier,
        resource: body.resource,
        origin: publicOrigin(req),
      })
      if (Math.random() < 0.05) await pruneExpired()
      return sendJson(res, 200, tokens)
    }
    if (body.grant_type === 'refresh_token') {
      if (!body.refresh_token) throw new GrantError('invalid_request', 'refresh_token is required.')
      return sendJson(res, 200, await refresh({ token: body.refresh_token, clientId: client.clientId }))
    }
    return sendJson(res, 400, { error: 'unsupported_grant_type', error_description: 'Use authorization_code or refresh_token.' })
  } catch (err) {
    if (err instanceof GrantError) return sendJson(res, 400, { error: err.code, error_description: err.message })
    throw err
  }
})

/** POST /api/oauth/revoke — RFC 7009. Always 200, whether or not the token
 * existed, so the endpoint can't be used to probe for valid tokens. */
export const revoke = withErrors('oauth/revoke', async (req: ApiRequest, res: ServerResponse) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'invalid_request' })
  const body = await readForm(req)
  const client = await getClient(clientIdFrom(req, body))
  if (!client || !authenticateClient(client, req, body)) {
    return sendJson(res, 401, { error: 'invalid_client' })
  }
  if (body.token) {
    await sql`
      delete from oauth_tokens
       where token_hash = ${hashSecret(body.token)} and client_id = ${client.clientId} and kind in ('access', 'refresh')
    `
  }
  sendJson(res, 200, {})
})
