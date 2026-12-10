import type { ServerResponse } from 'node:http'
import { allowCors, readJson, sendJson, withErrors } from './_lib/http.js'
import type { ApiRequest } from './_lib/http.js'
import { callTool, toolListing } from './_lib/mcpTools.js'
import { publicOrigin, resourceMetadataUrl, verifyBearer } from './_lib/oauth.js'
import { hit } from './_lib/rateLimit.js'

/** The MCP endpoint: Streamable HTTP, stateless.
 *
 * Each POST carries one JSON-RPC message (or a batch) and gets a plain JSON
 * reply. There is no session to resume and nothing pushed from the server, so
 * it needs no SSE stream — which suits a serverless function that lives for
 * one request. Authentication is the OAuth access token from /api/oauth/token;
 * an unauthenticated call gets the 401 that sends an MCP client off to discover
 * the authorization server and sign the user in. */

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const LATEST = SUPPORTED_VERSIONS[0]

const INSTRUCTIONS = [
  'flowmap holds process maps: diagrams of how a piece of work actually happens.',
  'A map is made of steps (boxes) joined by connections (arrows). Each step has a title, an owner, a duration in',
  'minutes, a status (not-started, in-progress, done, blocked) and free-form notes. A connection back to an earlier',
  'step is a loop, e.g. "back to Draft if changes are requested", and can carry a label.',
  'Start with list_maps, then get_map before editing so you have current ids. Use create_map with steps and',
  'connections to build a new map in one call. Each edit is saved immediately and appears on the website; share the',
  'map url with the user so they can look. Confirm with the user before delete_map.',
].join(' ')

type JsonRpcMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }

function rpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

async function handle(msg: unknown, ctx: { userId: string; origin: string }) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return rpcError(null, -32600, 'Invalid Request')
  const { jsonrpc, id, method, params } = msg as JsonRpcMessage

  // Responses from the client (to requests we never send) and notifications
  // need no reply.
  const isRequest = id !== undefined && id !== null && typeof method === 'string'
  if (jsonrpc !== '2.0') return isRequest ? rpcError(id, -32600, 'Invalid Request') : null
  if (!isRequest) return null

  const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>

  switch (method) {
    case 'initialize': {
      const requested = typeof p.protocolVersion === 'string' ? p.protocolVersion : LATEST
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'flowmap', title: 'flowmap', version: '0.1.0' },
          instructions: INSTRUCTIONS,
        },
      }
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} }
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: toolListing() } }
    case 'tools/call': {
      if (typeof p.name !== 'string') return rpcError(id, -32602, 'tools/call needs a tool name')
      const result = await callTool(p.name, p.arguments, ctx)
      if (!result) return rpcError(id, -32602, `Unknown tool: ${p.name}`)
      return { jsonrpc: '2.0', id, result }
    }
    // Declared as empty rather than unknown, so clients that list everything
    // on connect don't log an error for capabilities this server doesn't use.
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } }
    case 'resources/templates/list':
      return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } }
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`)
  }
}

export default withErrors('mcp', async (req: ApiRequest, res: ServerResponse) => {
  if (allowCors(req, res)) return

  const origin = publicOrigin(req)
  const challenge = (extra = '') =>
    `Bearer resource_metadata="${resourceMetadataUrl(origin)}"${extra}`

  const auth = await verifyBearer(req, origin)
  if (!auth) {
    const presented = Boolean(req.headers.authorization)
    res.setHeader(
      'WWW-Authenticate',
      challenge(presented ? ', error="invalid_token", error_description="The access token is invalid or expired"' : ''),
    )
    return sendJson(res, 401, { error: presented ? 'invalid_token' : 'unauthorized' })
  }

  // No server-initiated stream and no sessions to end.
  if (req.method === 'GET' || req.method === 'DELETE') {
    res.setHeader('Allow', 'POST, OPTIONS')
    return sendJson(res, 405, { error: 'This server answers POST requests only.' })
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })

  const throttle = await hit({ key: `mcp:user:${auth.userId}`, max: 1200, windowSeconds: 3600 })
  if (throttle.limited) {
    res.setHeader('Retry-After', String(throttle.retryAfter))
    return sendJson(res, 429, rpcError(null, -32000, 'Too many requests. Try again later.'))
  }

  let body: unknown
  try {
    body = await readJson(req)
  } catch {
    return sendJson(res, 400, rpcError(null, -32700, 'Parse error'))
  }

  const ctx = { userId: auth.userId, origin }
  if (Array.isArray(body)) {
    if (body.length === 0) return sendJson(res, 400, rpcError(null, -32600, 'Invalid Request'))
    const replies = (await Promise.all(body.map((m) => handle(m, ctx)))).filter((r) => r !== null)
    if (replies.length === 0) {
      res.statusCode = 202
      res.end()
      return
    }
    return sendJson(res, 200, replies)
  }

  const reply = await handle(body, ctx)
  if (reply === null) {
    res.statusCode = 202
    res.end()
    return
  }
  sendJson(res, 200, reply)
})
