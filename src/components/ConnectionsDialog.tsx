import { useEffect, useState } from 'react'
import * as api from '../api'

/** Apps the user has let into their account, plus how to connect one. The
 * address shown is what you paste into Claude (or any MCP client) as a custom
 * connector; signing in and approving happens from there. */
export default function ConnectionsDialog({ onClose }: { onClose: () => void }) {
  const [connections, setConnections] = useState<api.Connection[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const endpoint = `${window.location.origin}/api/mcp`

  const refresh = () =>
    api
      .listConnections()
      .then(({ connections }) => setConnections(connections))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load connections.'))

  useEffect(() => {
    void refresh()
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const disconnect = async (clientId: string) => {
    setBusy(true)
    setError(null)
    try {
      await api.disconnect(clientId)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.')
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(endpoint)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="dialog-backdrop" onClick={onClose} role="presentation">
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Connections"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-head">
          <h2>Connections</h2>
          <button type="button" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <section className="dialog-section">
          <h3>Connect Claude</h3>
          <p className="dialog-hint">
            Add this address as a custom connector in Claude (Settings → Connectors → Add custom
            connector). Claude will send you here to approve it, then it can read and edit your maps.
          </p>
          <div className="fresh-link">
            <input readOnly value={endpoint} aria-label="MCP server address" onFocus={(e) => e.target.select()} />
            <button type="button" onClick={copy}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </section>

        <section className="dialog-section">
          <h3>Connected apps</h3>
          {connections === null && !error && <p className="dialog-hint">Loading…</p>}
          {connections?.length === 0 && <p className="dialog-hint">Nothing is connected to your account.</p>}
          {connections && connections.length > 0 && (
            <ul className="share-list">
              {connections.map((c) => (
                <li key={c.clientId}>
                  <span className="share-what">
                    {c.name}
                    <span className="share-meta">
                      {c.host ? ` · ${c.host}` : ''}
                      {c.lastUsedAt
                        ? ` · last used ${new Date(c.lastUsedAt).toLocaleDateString()}`
                        : ` · connected ${new Date(c.connectedAt).toLocaleDateString()}`}
                    </span>
                  </span>
                  <button type="button" onClick={() => disconnect(c.clientId)} disabled={busy}>
                    Disconnect
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {error && <p className="auth-error">{error}</p>}
      </div>
    </div>
  )
}
