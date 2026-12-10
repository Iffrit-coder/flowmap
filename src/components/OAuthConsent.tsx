import { useEffect, useState } from 'react'
import * as api from '../api'
import { useAuthStore } from '../authStore'

type State =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ask'; clientName: string; redirectHost: string }
  | { kind: 'leaving' }

/** "Let this app into your flowmap?" — the page an MCP client (Claude, say)
 * sends you to. Approving hands the app a code it trades for an access token;
 * it never sees your password. */
export default function OAuthConsent({ params }: { params: Record<string, string> }) {
  const email = useAuthStore((s) => s.email)
  const [state, setState] = useState<State>({ kind: 'loading' })

  useEffect(() => {
    let cancelled = false
    api
      .describeOAuth(params)
      .then((info) => {
        if (cancelled) return
        if ('redirect' in info) {
          setState({ kind: 'leaving' })
          window.location.assign(info.redirect)
        } else {
          setState({ kind: 'ask', ...info })
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setState({ kind: 'error', message: err instanceof Error ? err.message : 'Something went wrong.' })
      })
    return () => {
      cancelled = true
    }
  }, [params])

  const answer = async (approve: boolean) => {
    setState({ kind: 'leaving' })
    try {
      const { redirect } = await api.answerOAuth(params, approve)
      window.location.assign(redirect)
    } catch (err) {
      setState({ kind: 'error', message: err instanceof Error ? err.message : 'Something went wrong.' })
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-card consent-card">
        <h1>flowmap</h1>
        {state.kind === 'loading' && <p className="auth-subtitle">Checking the request…</p>}
        {state.kind === 'leaving' && <p className="auth-subtitle">Returning you to the app…</p>}
        {state.kind === 'error' && (
          <>
            <p className="auth-error">{state.message}</p>
            <a className="auth-switch" href="#/">
              Go to your maps
            </a>
          </>
        )}
        {state.kind === 'ask' && (
          <>
            <p className="auth-subtitle">
              <strong>{state.clientName}</strong> wants to connect to your flowmap account
              {email ? (
                <>
                  {' '}
                  (<span className="consent-email">{email}</span>)
                </>
              ) : null}
              .
            </p>
            <p className="consent-section-label">It will be able to</p>
            <ul className="consent-list">
              <li>See your maps and the maps shared with you</li>
              <li>Create maps, and add, change or remove steps and connections</li>
              <li>Delete maps you own</li>
            </ul>
            <p className="auth-hint">
              It acts as you, with the access you have. It never sees your password, and you can
              disconnect it at any time under <em>Connections</em> on your dashboard.
            </p>
            <p className="auth-hint">
              You'll be sent back to <strong>{state.redirectHost}</strong>. Only continue if you
              started this from there.
            </p>
            <div className="consent-actions">
              <button type="button" onClick={() => answer(false)}>
                Cancel
              </button>
              <button type="button" className="primary" onClick={() => answer(true)} autoFocus>
                Allow
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
