import { FolderRegular, AddRegular } from '@fluentui/react-icons'
import { t as translate } from '../../utils/i18n'
import type {
  BlockAllowRule,
  MapLocalRule,
  MapRemoteRule,
  NoCacheRule
} from '@shared/protocol'
import { api } from '../../api'
import { trafficStore } from '../../store/traffic'
import { getDetailForSave } from '../../utils/trafficDetail'
import { requestUrl } from '../../utils/codegen'
import { toast } from '../Toast'
import { Fragment, useEffect, useState } from 'react'
import { ModalWindow } from '../ModalWindow'
import { CodeEditor } from '../CodeEditor'
import type { Col } from './editor-common'
import { EditorFooter, EmptyRow, RuleMatchingFields, RuleHead, RuleRow, updateAt, useRuleTableKeys, uuid, type EditorProps } from './editor-common'
export function MapLocalEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.mapLocal
  const [folderNames, setFolderNames] = useState<string[]>(() => { try {const value=JSON.parse(localStorage.getItem('opx-maplocal-folders') ?? '[]'); return Array.isArray(value) ? value.filter(x=>typeof x==='string') : []} catch {return []} })
  const folders = [...new Set([...folderNames,...list.map(rule=>rule.folder).filter((value): value is string => !!value)])]
  const [folderDialog, setFolderDialog] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [temporaryOpen, setTemporaryOpen] = useState(false)
  const [editing, setEditing] = useState<MapLocalRule | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const setList = (next: MapLocalRule[]): void => patch({ mapLocal: next })
  const addRow = (): void => setList([...list, { id: uuid(), enabled: true, url: '', filePath: '' }])
  const keys = useRuleTableKeys(list, setList, addRow)
  const validMessage = editing?.responseMessage === undefined || /^HTTP\/1\.[01]\s+[1-5]\d{2}(?:[^\r\n]*)\r?\n/.test(editing.responseMessage) && /\r?\n\r?\n/.test(editing.responseMessage)
  const insertInFolder = (rows: MapLocalRule[], rule: MapLocalRule): MapLocalRule[] => {
    const last = rows.map(item => item.folder ?? '').lastIndexOf(rule.folder ?? '')
    return last < 0 ? [...rows, rule] : [...rows.slice(0, last + 1), rule, ...rows.slice(last + 1)]
  }
  const saveEditing = (): void => {
    if (!editing || !validMessage) return
    const original = list.find(rule => rule.id === editing.id)
    const next = original?.folder === editing.folder
      ? list.map(rule => rule.id === editing.id ? editing : rule)
      : insertInFolder(list.filter(rule => rule.id !== editing.id), editing)
    setList(next)
  }
  const saveFolders = (next: string[]): void => {
    setFolderNames(next)
    try { localStorage.setItem('opx-maplocal-folders', JSON.stringify(next)) } catch { /* Session folders remain available. */ }
  }
  const folderRow = (folder: string): React.JSX.Element => <div className="maplocal-folder-row"><FolderRegular /><span>{folder}</span><small>{list.filter(rule => rule.folder === folder).length} rules</small><button className="rw-btn" aria-label={`Add rule to ${folder}`} onClick={() => setList(insertInFolder(list, {id:uuid(),enabled:true,url:'',filePath:'',folder}))}><AddRegular /></button>{!list.some(rule => rule.folder === folder) && <button className="rw-btn" aria-label={`Remove empty folder ${folder}`} onClick={() => saveFolders(folderNames.filter(name => name !== folder))}>×</button>}</div>

  useEffect(() => { if (!editing?.autoSave) return; const timer = setTimeout(saveEditing, 500); return () => clearTimeout(timer) }, [editing])

  const browse = async (i: number, directory: boolean): Promise<void> => {
    const state = await api.stateLoad()
    const p = await api.showOpenDialog({ title: directory ? 'Select local directory' : 'Select local file', defaultPath: state.settings?.mapLocalDirectory, properties: [directory ? 'openDirectory' : 'openFile'] })
    if (p) setList(updateAt(list, i, { ...list[i], filePath: p, isDirectory: directory ? true : list[i].isDirectory }))
  }

  return (
    <div className="maplocal-editor">
      <p className="rw-note maplocal-description">
        {translate("Map a Response with a Local File. Support Status Code, Headers and Body.")}</p><p className="rw-note">{translate("Each request is checked against the rules from top to bottom, stopping when a match is found.")}</p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead
          cols={[
            { label: translate("Name"), flex: 1 },
            { label: translate("Method"), width: 90 },
            { label: translate("Matching Rule"), flex: 3 },
            { label: translate("Match"), width: 60 },
            { label: translate("Local Path"), flex: 3 },
            { label: translate("Type"), width: 90 }
          ]}
        />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <Fragment key={r.id}>
            {r.folder && (i === 0 || list[i - 1].folder !== r.folder) && folderRow(r.folder)}
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <input aria-label={translate("Map Local name")} className="rw-f1" value={r.name ?? ''} placeholder={translate("Name")} onChange={(e) => setList(updateAt(list, i, { ...r, name: e.target.value }))} />
              <select className="rw-w90" aria-label="HTTP method" value={r.method ?? '*'} onChange={e=>setList(updateAt(list,i,{...r,method:e.target.value === '*' ? undefined : e.target.value}))}>{['*','GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].map(method=><option key={method} value={method}>{method === '*' ? 'Any' : method}</option>)}</select>
              <input
                className="rw-f3 mono"
                type="text"
                value={r.url}
                placeholder={translate("https://api.example.com/v1/*")}
                onChange={(e) => setList(updateAt(list, i, { ...r, url: e.target.value }))}
              />
              <label className="rw-w60" title={translate("Treat the pattern as a regular expression")}>
                <input type="checkbox" checked={r.isRegex === true} onChange={(e) => setList(updateAt(list, i, { ...r, isRegex: e.target.checked }))} />
                {translate("re")}</label>
              <input
                className="rw-f3 mono"
                type="text"
                value={r.filePath}
                aria-invalid={!!errors[r.id]}
                title={errors[r.id]}
                onBlur={() => { if (r.filePath) void api.fileStat(r.filePath).then((stat) => setErrors((prev) => ({ ...prev, [r.id]: !stat.exists || stat.isDirectory !== !!r.isDirectory ? 'File is Missing or Invalid!' : '' }))) }}
                placeholder={r.isDirectory ? translate("D:\\mock\\dir") : translate("D:\\mock\\data.json")}
                onChange={(e) => setList(updateAt(list, i, { ...r, filePath: e.target.value }))}
              />
              <div className="rw-flex-row">
                <button className="rw-btn" onClick={() => setEditing({ ...r })}>{translate("Edit Response...")}</button>
                <select
                  className="rw-w90"
                  value={r.isDirectory ? "dir" : "file"}
                  title={translate("Map a single file or a directory")}
                  onChange={(e) => setList(updateAt(list, i, { ...r, isDirectory: e.target.value === 'dir' }))}
                >
                  <option value="file">{translate("File")}</option>
                  <option value="dir">{translate("Directory")}</option>
                </select>
                <button className="rw-btn rw-btn-sm" title={translate("Browse…")} onClick={() => void browse(i, r.isDirectory === true)}>
                  …
                </button>
              </div>
            </RuleRow>
            </Fragment>
          ))}
          {folders.filter(folder => !list.some(rule => rule.folder === folder)).map(folder => <Fragment key={folder}>{folderRow(folder)}</Fragment>)}
        </div>
      </div>
      <div className="maplocal-actionbar"><EditorFooter onAdd={addRow} />{keys.sel !== null && list[keys.sel] && <RuleMatchingFields rule={list[keys.sel]} onChange={p => setList(updateAt(list,keys.sel!,{...list[keys.sel!],...p}))}/>}<button type="button" className="rw-btn" onClick={()=>{setFolderName('');setFolderDialog(true)}}>{translate('New Folder')}</button><button type="button" className="rw-btn" onClick={()=>setTemporaryOpen(value=>!value)}>{translate('Local file options')}</button><span className="maplocal-action-spacer" /><small>{translate('Changes apply immediately.')}</small></div>
      {folderDialog && <ModalWindow title="New Folder" width={420} onClose={()=>setFolderDialog(false)}><form onSubmit={event=>{event.preventDefault();const name=folderName.trim();if(!name)return; const next=[...new Set([...folders,name])];saveFolders(next);setFolderDialog(false)}}><label>Folder name<input autoFocus aria-label="Folder name" value={folderName} onChange={e=>setFolderName(e.target.value)} /></label><button className="rw-btn" type="submit" disabled={!folderName.trim()}>Create Folder</button></form></ModalWindow>}
      {editing && <ModalWindow title={translate("Map Local — Accept HTTP Message Format or Local File")} width={800} onClose={() => setEditing(null)}>
        <p className="rw-note">Moving a rule to another folder also moves it after the last rule in that folder. Rules run in the displayed order.</p>
        <label>{translate('Folder')}<select aria-label="Rule folder" value={editing.folder ?? ''} onChange={e=>setEditing({...editing,folder:e.target.value || undefined})}><option value="">{translate('None')}</option>{folders.map(folder=><option key={folder}>{folder}</option>)}</select></label>
        <label>{translate("Name")}<input value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
        <label><input type="radio" name="map-local-mode" checked={editing.responseMessage === undefined} onChange={() => setEditing({ ...editing, responseMessage: undefined })} />{translate("Local File")}</label>
        <label><input type="radio" name="map-local-mode" checked={editing.responseMessage !== undefined} onChange={() => setEditing({ ...editing, responseMessage: 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{}' })} />{translate("HTTP/1.x Message format")}</label>
        {editing.responseMessage !== undefined ? <CodeEditor value={editing.responseMessage} onChange={(responseMessage) => setEditing({ ...editing, responseMessage })} onSave={saveEditing} language="http" /> : <input aria-label={translate("Local File")} style={{ width: '100%' }} value={editing.filePath} onChange={(e) => setEditing({ ...editing, filePath: e.target.value })} />}
        <p>{translate("Map an entire HTTP response including status and headers. Separate headers and body with a blank line. Use <FILE_URL=\"~/Desktop/myfile.json\"> in the body to read a local file.")}</p>
        {!validMessage && <p role="alert">{translate("Invalid HTTP message: include a status line and a blank line before the body.")}</p>}
        <label><input type="checkbox" checked={editing.autoSave === true} onChange={(e) => setEditing({ ...editing, autoSave: e.target.checked })} />{translate("Auto Save")}</label>
        <button className="rw-btn" disabled={!validMessage} onClick={() => { saveEditing(); setEditing(null) }}>{translate("Save (Ctrl S)")}</button>
      </ModalWindow>}
      {temporaryOpen && <button className="rw-btn" onClick={() => void (async () => {
        try {
          const selected = trafficStore.state.selectedId
          const t = selected ? await getDetailForSave(selected) : null
          const filePath = await api.createMapLocalFile(t?.response?.body)
          setList([...list, { id: uuid(), enabled: true, url: t ? requestUrl(t) : '', filePath }])
        } catch (err) { toast.show({ title: translate("Map Local"), description: String(err), variant: 'destructive' }) }
      })()}>{translate("Create temporary file")}</button>}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Map Remote                                                          */
/* ------------------------------------------------------------------ */

export { MapRemoteEditor } from './RemoteMappingEditor'

/* ------------------------------------------------------------------ */
/* Block / Allow List                                                  */
/* ------------------------------------------------------------------ */

export function BlockAllowEditor({ rules, patch, kind }: EditorProps & { kind: 'block' | 'allow' }): React.JSX.Element {
  const list = rules.blockAllow.filter((r) => r.kind === kind)
  const setList = (next: BlockAllowRule[]): void =>
    patch({ blockAllow: [...rules.blockAllow.filter((r) => r.kind !== kind), ...next] })
  const isBlock = kind === 'block'
  const addRow = (): void =>
    setList(
      isBlock
        ? [...list, { id: uuid(), enabled: true, kind: 'block', url: '', statusCode: 403 }]
        : [...list, { id: uuid(), enabled: true, kind: 'allow', url: '' }]
    )
  const keys = useRuleTableKeys(list, setList, addRow)

  const cols: Col[] = [{ label: translate("URL Pattern"), flex: 3 }, { label: translate("Match"), width: 60 }]
  if (isBlock) cols.push({ label: translate("Block Action"), width: 210 })

  return (
    <>
      <p className="rw-note">
        {isBlock
          ? translate("Requests matching a pattern are answered locally with the given status code (default 403) without contacting the server.")
          : translate("Only requests matching a pattern are allowed; everything else is answered with 403.")}
      </p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead cols={cols} />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <input
                className="rw-f3 mono"
                type="text"
                value={r.url}
                placeholder={translate("https://ads.example.com/*")}
                onChange={(e) => setList(updateAt(list, i, { ...r, url: e.target.value }))}
              />
              <label className="rw-w60" title={translate("Treat the pattern as a regular expression")}>
                <input type="checkbox" checked={r.isRegex === true} onChange={(e) => setList(updateAt(list, i, { ...r, isRegex: e.target.checked }))} />
                {translate("re")}</label>
              {isBlock && <select className="rw-w210" value={r.action ?? "display"} onChange={(e) => setList(updateAt(list, i, { ...r, action: e.target.value as BlockAllowRule['action'] }))}><option value="display">{translate("Block & Display Requests")}</option><option value="hide">{translate("Block & Hide Request")}</option><option value="hideOnly">{translate("Hide, but not Block")}</option></select>}
              {isBlock && (
                <input
                  className="rw-w90"
                  type="number"
                  min={100}
                  max={599}
                  value={r.statusCode ?? ''}
                  placeholder="403"
                  onChange={(e) =>
                    setList(
                      updateAt(list, i, {
                        ...r,
                        statusCode: e.target.value === '' ? undefined : Number(e.target.value) || 0
                      })
                    )
                  }
                />
              )}
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />{keys.sel !== null && list[keys.sel] && <RuleMatchingFields rule={list[keys.sel]} onChange={p => setList(updateAt(list,keys.sel!,{...list[keys.sel!],...p}))}/>}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* No Caching                                                          */
/* ------------------------------------------------------------------ */

export function NoCacheEditor({ rules, patch }: EditorProps): React.JSX.Element {
  const list = rules.noCache
  const setList = (next: NoCacheRule[]): void => patch({ noCache: next })
  const addRow = (): void => setList([...list, { id: uuid(), enabled: true, url: '' }])
  const keys = useRuleTableKeys(list, setList, addRow)

  return (
    <>
      <p className="rw-note"><strong>{translate("OpenProxyman extension: per-host No Caching rules.")}</strong> 
        {translate("Strip cache headers (Pragma: no-cache, Cache-Control and Expires manipulation) for matching requests so the server always returns fresh data.")}</p>
      <div className="rw-table" onKeyDown={keys.onKeyDown}>
        <RuleHead cols={[{ label: translate("URL Pattern"), flex: 1 }, { label: translate("Match"), width: 60 }]} />
        <div className="rw-rows">
          {list.length === 0 && <EmptyRow />}
          {list.map((r, i) => (
            <RuleRow rule={r}
              key={r.id}
              enabled={r.enabled}
              onToggle={() => setList(updateAt(list, i, { ...r, enabled: !r.enabled }))}
              onDelete={() => setList(list.filter((_, idx) => idx !== i))}
              selected={keys.sel === i}
              onSelect={() => keys.select(i)}
            >
              <input
                className="rw-f3 mono"
                type="text"
                value={r.url}
                placeholder={translate("https://api.example.com/*")}
                onChange={(e) => setList(updateAt(list, i, { ...r, url: e.target.value }))}
              />
              <label className="rw-w60" title={translate("Treat the pattern as a regular expression")}>
                <input type="checkbox" checked={r.isRegex === true} onChange={(e) => setList(updateAt(list, i, { ...r, isRegex: e.target.checked }))} />
                {translate("re")}</label>
            </RuleRow>
          ))}
        </div>
      </div>
      <EditorFooter onAdd={addRow} />{keys.sel !== null && list[keys.sel] && <RuleMatchingFields rule={list[keys.sel]} onChange={p => setList(updateAt(list,keys.sel!,{...list[keys.sel!],...p}))}/>}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* Breakpoints                                                         */
/* ------------------------------------------------------------------ */

