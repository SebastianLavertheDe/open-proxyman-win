import { useState } from 'react'
import type { ClientEntry } from '../api'

export function findAppClient(app: string, clients: ClientEntry[]): ClientEntry | undefined {
  const matches = clients.filter((client) => client.processName.toLowerCase() === app.toLowerCase() || app === `pid:${client.pid}`)
  return matches.find((client) => client.icon) ?? matches[0]
}

export function AppIcon({ app, clients }: { app: string; clients: ClientEntry[] }): React.JSX.Element {
  const client = findAppClient(app, clients)
  const [failedIcon, setFailedIcon] = useState<string | null>(null)
  if (client?.icon && client.icon !== failedIcon) {
    return <img className="tree-app-icon" src={`data:image/png;base64,${client.icon}`} alt="" onError={() => setFailedIcon(client.icon!)} />
  }
  return <svg className="tree-app-icon fallback" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="16" height="14" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M2 7h16M6 7v10" stroke="currentColor" strokeWidth="1.5" /></svg>
}

