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

/** Belt and braces for the /.well-known rewrites: if the platform hands over
 * the original path without the action filled in, work it out from the path. */
function fromPath(url: string | undefined): string {
  const path = (url ?? '').split('?')[0]
  if (path.startsWith('/.well-known/oauth-protected-resource')) return 'resource-metadata'
  if (path.startsWith('/.well-known/oauth-authorization-server')) return 'server-metadata'
  if (path === '/.well-known/openid-configuration') return 'server-metadata'
  return path.match(/^\/api\/oauth\/([^/]+)$/)?.[1] ?? ''
}

export default async function handler(req: ApiRequest, res: ServerResponse) {
  const raw = req.query?.action as string | string[] | undefined
  const action = (Array.isArray(raw) ? raw[0] : raw) || fromPath(req.url)
  const route = ROUTES[action]
  if (!route) return sendJson(res, 404, { error: 'not found' })
  if (PUBLIC.has(action) && allowCors(req, res)) return
  await route(req, res)
}
