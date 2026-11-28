// About dialog: version, runtime details (Build/Edition/Arch/Electron/Node),
// copy-to-clipboard diagnostics and an optional update check.
import { useEffect, useState } from 'react'
import { api } from '../api'
import { useT } from '../utils/i18n'
import { ModalWindow } from './ModalWindow'
import './AboutDialog.css'

export interface AboutDialogProps {
  version: string
  updateManifestUrl?: string
  onClose(): void
}

interface Manifest {
  version?: string
  url?: string
  notes?: string
}

export function isNewer(manifestVersion: string, current: string): boolean {
  const mv = manifestVersion.split('.').map((n) => parseInt(n, 10) || 0)
  const cv = current.split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((mv[i] ?? 0) > (cv[i] ?? 0)) return true
    if ((mv[i] ?? 0) < (cv[i] ?? 0)) return false
  }
  return false
}

export function AboutDialog({ version, updateManifestUrl, onClose }: AboutDialogProps): React.JSX.Element {
  const t = useT()
  const [checkState, setCheckState] = useState<{ kind: 'idle' | 'busy' | 'latest' | 'update' | 'error'; manifest?: Manifest; message?: string }>({ kind: 'idle' })
  const [processInfo, setProcessInfo] = useState<{ arch: string; electron: string; node: string }>({ arch: '', electron: '', node: '' })

  useEffect(() => {
    void api
      .appInfo()
      .then((info) => setProcessInfo({ arch: info.arch, electron: info.electron, node: info.node }))
      .catch(() => undefined)
  }, [])

  const check = async (): Promise<void> => {
    if (!updateManifestUrl) return
    setCheckState({ kind: 'busy' })
    try {
      const res = await api.appRequest(updateManifestUrl)
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`)
      const manifest = JSON.parse(res.body) as Manifest
      if (manifest.version && isNewer(manifest.version, version)) {
        setCheckState({ kind: 'update', manifest })
      } else {
        setCheckState({ kind: 'latest' })
      }
    } catch (err) {
      setCheckState({ kind: 'error', message: (err as Error).message })
    }
  }

  return (
    <ModalWindow title="About OpenProxyman" width={440} onClose={onClose}>
      <div className="about-body">
        <div className="about-logo">⇄</div>
        <div className="about-name">OpenProxyman</div>
        <div className="about-version">Version {version}</div>
        <div className="about-details mono">
          <span>Build: open-source</span>
          <span>{t('Edition: Free — all features')}</span>
          <span>Arch: {processInfo.arch}</span>
          <span>Electron: {processInfo.electron}</span>
          <span>Node: {processInfo.node}</span>
        </div>
        <button
          className="about-copy-btn"
          title="Copy diagnostics to clipboard"
          onClick={() =>
            void navigator.clipboard.writeText(
              `OpenProxyman ${version} — arch ${processInfo.arch}, Electron ${processInfo.electron}, Node ${processInfo.node}`
            )
          }
        >
          Copy to clipboard
        </button>
        <UpdateCheck state={checkState} onCheck={() => void check()} updateManifestUrl={updateManifestUrl} />
        <p className="about-desc">{t('All features are free. No subscription, license key or activation is required.')}</p>
        <p className="about-desc">
          An open-source Proxyman clone for Windows. Capture, inspect, mock and debug HTTP(S) traffic with SSL
          proxying, map local/remote, block/allow rules, breakpoints, DNS overrides and network conditioning.
        </p>
        <div className="about-copy">Copyright © MIT License</div>
      </div>
    </ModalWindow>
  )
}

// Runtime versions arrive via api.appInfo() (loaded in the component above).

function UpdateCheck({
  state,
  onCheck,
  updateManifestUrl
}: {
  state: { kind: 'idle' | 'busy' | 'latest' | 'update' | 'error'; manifest?: Manifest; message?: string }
  onCheck(): void
  updateManifestUrl?: string
}): React.JSX.Element | null {
  if (!updateManifestUrl) return null
  return (
    <div className="about-update">
      <button className="about-check-btn" onClick={onCheck} disabled={state.kind === 'busy'}>
        {state.kind === 'busy' ? 'Checking…' : 'Check for Updates'}
      </button>
      {state.kind === 'latest' && <div className="about-update-ok">You are on the latest version.</div>}
      {state.kind === 'update' && (
        <div className="about-update-new">
          New version available: {state.manifest?.version}
          {state.manifest?.url && (
            <>
              {' — '}
              <a href={state.manifest.url} target="_blank" rel="noreferrer">
                download
              </a>
            </>
          )}
          {state.manifest?.notes && <div className="about-update-notes">{state.manifest.notes}</div>}
        </div>
      )}
      {state.kind === 'error' && <div className="about-update-err">Check failed: {state.message}</div>}
    </div>
  )
}
