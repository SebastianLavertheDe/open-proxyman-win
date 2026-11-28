/* =====================================================================
   ErrorBoundary — React render-error recovery page (spec §6).
   Fallback: centered page with the verbatim upstream copy and two
   actions — `Reload UI` (reset internal error state, re-render the
   subtree; stores survive) and `Open Logs` (reveal <dataDir>/logs via
   api.shellShowItemInFolder, falling back to the data dir itself).
   ===================================================================== */
import React from 'react'
import { useT, t } from '../utils/i18n'
import { api } from '../api'

interface ErrorBoundaryProps {
  children: React.ReactNode
}

interface ErrorBoundaryState {
  error: Error | null
}

const pageStyle: React.CSSProperties = {
  height: '100vh',
  width: '100vw',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 10,
  background: 'var(--bg-window)',
  color: 'var(--text)',
  fontFamily: 'var(--font-ui)',
  userSelect: 'none'
}

const buttonStyle: React.CSSProperties = {
  minHeight: 30,
  minWidth: 100,
  padding: '0 14px',
  border: '1px solid var(--line)',
  borderRadius: 6,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  fontSize: 13,
  cursor: 'default'
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    void api.reportDiagnostic('crash', error.name).catch(() => undefined)
    console.error('[ErrorBoundary]', error.message, '\nCOMPONENT STACK:', info.componentStack)
  }

  private readonly reloadUi = (): void => {
    this.setState({ error: null })
  }

  private readonly openLogs = (): void => {
    void api
      .appInfo()
      .then((info) => {
        const dataDir = info.dataDir.replace(/[\\/]+$/, '')
        void api
          .shellShowItemInFolder(`${dataDir}/logs`)
          .catch(() => void api.shellShowItemInFolder(dataDir))
      })
      .catch(() => undefined)
  }

  render(): React.ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <div style={pageStyle}>
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 600 }}>{t('Proxyman could not display the interface')}</h2>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-secondary)' }}>
          {t('Reload the interface to keep using the captured session.')}
        </p>
        <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
          <FallbackButton label="Reload UI" onClick={this.reloadUi} />
          <FallbackButton label="Copy Logs" onClick={() => { void api.readLogs().then(logs => navigator.clipboard.writeText(logs)) }} />
          <FallbackButton label="Open Logs" onClick={this.openLogs} />
        </div>
      </div>
    )
  }
}

function FallbackButton(props: { label: string; onClick: () => void }): React.JSX.Element {
  // t() is reactive through the hook in a function component
  useT()
  return (
    <button type="button" style={buttonStyle} onClick={props.onClick}>
      {t(props.label)}
    </button>
  )
}
