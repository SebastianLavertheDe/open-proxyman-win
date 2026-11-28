// Query string / URL params table.
export function QueryView({ url }: { url: string }): React.JSX.Element {
  const qIndex = url.indexOf('?')
  const query = qIndex >= 0 ? url.slice(qIndex + 1) : ''
  const pairs = query
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=')
      const key = eq >= 0 ? pair.slice(0, eq) : pair
      const value = eq >= 0 ? pair.slice(eq + 1) : ''
      return { key: safeDecode(key), value: safeDecode(value) }
    })
  return (
    <div className="query-view">
      {pairs.length === 0 ? (
        <div className="query-empty">No Query</div>
      ) : (
        <>
          <div className="qv-toolbar">
            <button
              className="qv-copy"
              title="Copy query string"
              onClick={() => void navigator.clipboard.writeText(query)}
            >
              Copy
            </button>
          </div>
          <div className="qv-cols">
            <div className="qv-col">Key</div>
            <div className="qv-col">Value</div>
          </div>
          {pairs.map((p, i) => (
            <div className="qv-row" key={i}>
              <div className="qv-key mono">{p.key}</div>
              <div className="qv-value mono">{p.value}</div>
            </div>
          ))}
        </>
      )}
    </div>
  )
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}
