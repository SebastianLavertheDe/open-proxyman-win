import { useState } from 'react'
import { ContextMenu } from '../ContextMenu'
import { ModalWindow } from '../ModalWindow'
// Overview tab: general transaction info.
import type { Transaction } from '../../api'
import './OverviewView.css'

export function OverviewView({ transaction }: { transaction: Transaction }): React.JSX.Element {
  const [menu,setMenu] = useState<{x:number;y:number;value:string}|null>(null), [view,setView] = useState<string|null>(null)
  const t = transaction
  const rows: [string, string][] = [
    ['URL', `${t.request.scheme === 'tunnel' ? 'https' : t.request.scheme}://${t.request.host}${t.request.port && t.request.port !== (t.request.scheme === 'https' ? 443 : 80) ? ':' + t.request.port : ''}${t.request.path}`],
    ['Method', t.request.method],
    ['Status', t.response ? `${t.response.status} ${t.response.statusMessage}` : '–'],
    ['Client', t.client?.displayName ?? t.client?.processName ?? '–'],
    ['Scheme', t.request.scheme],
    ['HTTP Version', t.request.httpVersion],
    ['Request Header', t.request.headers.map(h => `${h.name}: ${h.value}`).join('\n')],
    ['Response Header', t.response?.headers.map(h => `${h.name}: ${h.value}`).join('\n') ?? '–'],
    ['Connection', t.state],
    ['Debugging Tools', JSON.stringify(t.tools ?? {})],
    ['Notes', t.notes?.join('\n') ?? '–'],
    ['Started', new Date(t.startedAt).toLocaleString()],
    ['Duration', t.duration !== undefined ? `${t.duration} ms` : '–'],
    ['Request Size', `${t.request.bodySize} B`],
    ['Response Size', t.response ? `${t.response.bodySize} B` : '–'],
    ['Remote Address', t.remoteAddress ?? '–'],
    ['Content Type', t.contentType ?? '–'],
    ['State', t.state]
  ]
  return (
    <div className="overview-view">
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[{type:'item',label:'Copy',onClick:() => void navigator.clipboard.writeText(menu.value)},{type:'item',label:'View...',onClick:() => setView(menu.value)}]} />}
      {view !== null && <ModalWindow title="Summary Value" width={650} onClose={() => setView(null)}><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{view}</pre></ModalWindow>}
      {rows.map(([k, v]) => (
        <div className="ov-row" key={k} onContextMenu={e => { e.preventDefault(); setMenu({x:e.clientX,y:e.clientY,value:v}) }}>
          <div className="ov-key">{k}</div>
          <div className="ov-value" title={v}>
            {v}
          </div>
        </div>
      ))}
      {t.notes && t.notes.length > 0 && (
        <div className="ov-notes">
          <div className="ov-notes-title">Connection Log</div>
          {t.notes.map((note, i) => (
            <div className="ov-note mono" key={i}>
              {note}
            </div>
          ))}
        </div>
      )}
      {t.error && <div className="ov-error">Error: {t.error}</div>}
    </div>
  )
}
