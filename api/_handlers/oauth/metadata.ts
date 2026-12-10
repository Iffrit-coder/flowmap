import type { ServerResponse } from 'node:http'
import { sendJson } from '../../_lib/http.js'
import type { ApiRequest } from '../../_lib/http.js'
import { SCOPE, mcpUrl, publicOrigin } from '../../_lib/oauth.js'

/** RFC 8414. Served at /.well-known/oauth-authorization-server (see vercel.json). */
export function serverMetadata(req: ApiRequest, res: ServerResponse) {
  const origin = publicOrigin(req)
  sendJson(res, 200, {
    issuer: origin,
    authorization_endpoint: `${origin}/api/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
  })
}

/** RFC 9728. Served at /.well-known/oauth-protected-resource[/api/mcp]. This is
 * what an MCP client fetches after its first 401 to learn where to sign in. */
export function resourceMetadata(req: ApiRequest, res: ServerResponse) {
  const origin = publicOrigin(req)
  sendJson(res, 200, {
    resource: mcpUrl(origin),
    resource_name: 'flowmap',
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
  })
}
