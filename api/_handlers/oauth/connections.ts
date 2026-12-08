import type { ServerResponse } from 'node:http'
import { getUserId } from '../../_lib/auth.js'
import sql from '../../_lib/db.js'
import { readJson, sendJson, withErrors } from '../../_lib/http.js'
import type { ApiRequest } from '../../_lib/http.js'

/** /api/oauth/connections — the apps a user has let into their account.
 * GET lists them; DELETE { clientId } withdraws one, which ends its tokens at
 * once rather than waiting for them to expire. */
export default withErrors('oauth/connections', async (req: ApiRequest, res: ServerResponse) => {
  const userId = await getUserId(req)
  if (!userId) return sendJson(res, 401, { error: 'not signed in' })

  if (req.method === 'GET') {
    const rows = await sql`
      select g.client_id, c.name, c.redirect_uris, g.created_at, g.last_used_at
        from oauth_grants g
        join oauth_clients c on c.client_id = g.client_id
       where g.user_id = ${userId}
       order by g.created_at desc
    `
    return sendJson(res, 200, {
      connections: rows.map((r) => {
        let host = ''
        try {
          host = new URL((r.redirect_uris as string[])[0]).host
        } catch {
          // A private-use scheme with no host; the name alone will have to do.
        }
        return {
          clientId: r.client_id,
          name: r.name,
          host,
          connectedAt: new Date(r.created_at as string).toISOString(),
          lastUsedAt: r.last_used_at ? new Date(r.last_used_at as string).toISOString() : null,
        }
      }),
    })
  }

  if (req.method === 'DELETE') {
    const body = (await readJson<{ clientId?: unknown }>(req)) ?? {}
    if (typeof body.clientId !== 'string') return sendJson(res, 400, { error: 'clientId is required' })
    await sql`delete from oauth_tokens where user_id = ${userId} and client_id = ${body.clientId}`
    await sql`delete from oauth_grants where user_id = ${userId} and client_id = ${body.clientId}`
    return sendJson(res, 200, { ok: true })
  }

  sendJson(res, 405, { error: 'method not allowed' })
})
