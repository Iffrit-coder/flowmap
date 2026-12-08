import type { ServerResponse } from 'node:http'
import { allowCors, sendJson } from '../_lib/http.js'
import type { ApiRequest, Handler } from '../_lib/http.js'
import { approve, authorize, describe } from '../_handlers/oauth/authorize.js'
import connections from '../_handlers/oauth/connections.js'
import { resourceMetadata, serverMetadata } from '../_handlers/oauth/metadata.js'
import register from '../_handlers/oauth/register.js'
import { revoke, token } from '../_handlers/oauth/token.js'

/** Every OAuth route in one function, for the same function-count reason as
 * api/auth. The two metadata documents are reached through rewrites from their
 * /.well-known paths (vercel.json). */
const ROUTES: Record<string, Handler> = {
  'server-metadata': serverMetadata,
  'resource-metadata': resourceMetadata,
  register,
  authorize,
  describe,
  approve,
  token,
  revoke,
  connections,
}

/** Called by MCP clients, possibly from a browser, and none of them carry cookies. */
const PUBLIC = new Set(['server-metadata', 'resource-metadata', 'register', 'token', 'revoke'])

export default async function handler(req: ApiRequest, res: ServerResponse) {
  const raw = req.query?.action as string | string[] | undefined
  const action = Array.isArray(raw) ? raw[0] : (raw ?? '')
  const route = ROUTES[action]
  if (!route) return sendJson(res, 404, { error: 'not found' })
  if (PUBLIC.has(action) && allowCors(req, res)) return
  await route(req, res)
}
