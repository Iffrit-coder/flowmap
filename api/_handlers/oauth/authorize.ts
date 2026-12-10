import type { ServerResponse } from 'node:http'
import { getUserId } from '../../_lib/auth.js'
import sql from '../../_lib/db.js'
import { readJson, sendJson, withErrors } from '../../_lib/http.js'
import type { ApiRequest } from '../../_lib/http.js'
import { SCOPE, checkAuthorize, errorRedirect, issueCode, publicOrigin } from '../../_lib/oauth.js'
import type { AuthorizeParams } from '../../_lib/oauth.js'

const PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
] as const

function pick(source: Record<string, unknown> | undefined): AuthorizeParams {
  const out: Record<string, string> = {}
  for (const key of PARAMS) {
    const v = source?.[key]
    if (typeof v === 'string') out[key] = v
  }
  return out
}

/** GET /api/oauth/authorize — the authorization endpoint an MCP client sends
 * the user's browser to. It only hands over to the consent screen in the app;
 * the screen is what knows whether anyone is signed in, and can sign them in
 * first without losing the request. */
export const authorize = withErrors('oauth/authorize', async (req: ApiRequest, res: ServerResponse) => {
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
  const query = new URLSearchParams()
  for (const [k, v] of Object.entries(pick(req.query))) query.set(k, v)
  res.statusCode = 302
  res.setHeader('Location', `/#/oauth/authorize?${query.toString()}`)
  res.end()
})

/** GET /api/oauth/describe — what the consent screen shows: who is asking, and
 * where they will be sent back to. The redirect host is shown alongside the
 * name because the name is whatever the app chose to call itself. */
export const describe = withErrors('oauth/describe', async (req: ApiRequest, res: ServerResponse) => {
  const checked = await checkAuthorize(pick(req.query), publicOrigin(req))
  if (checked.kind === 'fatal') return sendJson(res, 400, { error: checked.error })
  if (checked.kind === 'redirect-error') return sendJson(res, 200, { redirect: checked.redirect })
  sendJson(res, 200, {
    clientName: checked.client.name,
    redirectHost: new URL(checked.redirectUri).host || checked.redirectUri,
  })
})

/** POST /api/oauth/approve — the user's answer from the consent screen. Sends
 * back where to go next rather than redirecting: the page navigates there
 * itself, which keeps the hop to the app's callback out of the CSP's
 * `form-action` rule. */
export const approve = withErrors('oauth/approve', async (req: ApiRequest, res: ServerResponse) => {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
  const userId = await getUserId(req)
  if (!userId) return sendJson(res, 401, { error: 'not signed in' })

  const body = (await readJson<Record<string, unknown>>(req)) ?? {}
  const params = pick(body)
  const origin = publicOrigin(req)
  const checked = await checkAuthorize(params, origin)
  if (checked.kind === 'fatal') return sendJson(res, 400, { error: checked.error })
  if (checked.kind === 'redirect-error') return sendJson(res, 200, { redirect: checked.redirect })

  if (body.approve !== true) {
    return sendJson(res, 200, {
      redirect: errorRedirect(checked.redirectUri, 'access_denied', params.state, origin, 'The user declined.'),
    })
  }

  await sql`
    insert into oauth_grants (user_id, client_id, scope)
    values (${userId}, ${checked.client.clientId}, ${SCOPE})
    on conflict (user_id, client_id) do update set scope = excluded.scope
  `
  const code = await issueCode({
    clientId: checked.client.clientId,
    userId,
    redirectUri: checked.redirectUri,
    challenge: checked.challenge,
    resource: checked.resource,
  })

  const url = new URL(checked.redirectUri)
  url.searchParams.set('code', code)
  if (params.state) url.searchParams.set('state', params.state)
  url.searchParams.set('iss', origin)
  sendJson(res, 200, { redirect: url.toString() })
})
