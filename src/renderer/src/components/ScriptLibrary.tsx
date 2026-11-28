import { t as translate } from '../utils/i18n'
import { useRef, useState } from 'react'
import type { Rules, ScriptEntry } from '@shared/protocol'
import { api } from '../api'
import { ContextMenu, type CtxMenuEntry } from './ContextMenu'
import { ModalWindow } from './ModalWindow'
import { importRulesConfig } from '../utils/rulesConfig'
import { toast } from './Toast'
type Folders = NonNullable<Rules['scriptFolders']>
export function ScriptLibrary({ rules, scripts, selectedId, select, change, makeScript, patchRules }: { rules: Rules; scripts: ScriptEntry[]; selectedId: string | null; select(id: string): void; change(scripts: ScriptEntry[]): void; makeScript(): ScriptEntry; patchRules(patch: Partial<Rules>): void }): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [folder, setFolder] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; items: CtxMenuEntry[] } | null>(null)
  const [folderDraft, setFolderDraft] = useState<{ id: string; name: string } | null>(null)
  const [remove, setRemove] = useState<{ title: string; run(): void } | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const folders: Folders = rules.scriptFolders ?? []
  const add = (): void => { const script = { ...makeScript(), folderId: folder || undefined }; change([...scripts, script]); select(script.id) }
  const addFolder = (): void => setFolderDraft({ id: crypto.randomUUID(), name: '' })
  const exportScripts = (files: boolean): void => { void (async () => {
    try { const scriptAssets = files ? await api.scriptingAssets() : undefined; await api.saveData({ defaultName: files ? 'scripts-and-imports.config' : 'scripts.config', text: JSON.stringify({ scripts, scriptFolders: folders, environments: rules.environments, scriptAssets }, null, 2) }) }
    catch (error) { toast.show({ title: translate("Export failed"), description: String(error), variant: 'destructive' }) }
  })() }
  const importScripts = (): void => { void (async () => {
    const data = await importRulesConfig('scripting') as (Partial<Rules> & { scriptAssets?: Record<string, string> }) | null
    if (!data?.scripts) return
    if (data.scriptAssets) await api.scriptingRestoreAssets(data.scriptAssets)
    const incoming = data.scripts.map((s) => ({ ...s, id: scripts.some((old) => old.id === s.id) ? crypto.randomUUID() : s.id }))
    change([...scripts, ...incoming]); patchRules({ scriptFolders: [...folders, ...(data.scriptFolders ?? []).filter((f) => !folders.some((old) => old.id === f.id))] })
    if (incoming[0]) select(incoming[0].id)
  })().catch((error) => toast.show({ title: translate("Import failed"), description: String(error), variant: 'destructive' })) }
  const common: CtxMenuEntry[] = [
    { type: 'item', label: translate("New Rule..."), onClick: add }, { type: 'item', label: translate("New Folder"), onClick: addFolder },
    { type: 'sub', label: translate("Import Settings"), items: [{ type: 'item', label: translate("From Proxyman..."), onClick: importScripts }] },
    { type: 'sub', label: translate("Export Settings..."), items: [{ type: 'item', label: translate("Only Scripts..."), onClick: () => exportScripts(false) }, { type: 'item', label: translate("Scripts and All Imported Files..."), onClick: () => exportScripts(true) }] },
    { type: 'item', label: translate("Import JSON or Other File..."), onClick: () => { void api.scriptingImportFile().then((name) => { if (name) toast.show({ title: translate("Imported file"), description: `require('${name}')` }) }) } }
  ]
  const itemsFor = (script: ScriptEntry): CtxMenuEntry[] => {
    const index = scripts.indexOf(script)
    const move = (direction: number): void => { const next = [...scripts]; next.splice(index, 1); next.splice(index + direction, 0, script); change(next) }
    return [...common.slice(0, 2),
      { type: 'item', label: translate("Duplicate"), onClick: () => { const copy = { ...script, id: crypto.randomUUID(), name: script.name + ' copy' }; change([...scripts.slice(0, index + 1), copy, ...scripts.slice(index + 1)]); select(copy.id) } },
      { type: 'item', label: translate("Edit"), onClick: () => { select(script.id); document.querySelector<HTMLInputElement>('.scripting-name-input')?.focus() } },
      { type: 'item', label: script.enabled ? 'Disable Rule' : 'Enable Rule', onClick: () => change(scripts.map((s) => s.id === script.id ? { ...s, enabled: !s.enabled } : s)) },
      { type: 'item', label: translate("Delete"), onClick: () => setRemove({ title: translate("Delete selected rules?"), run: () => change(scripts.filter((s) => s.id !== script.id)) }) },
      { type: 'sub', label: translate("Reorder Rule"), items: [{ type: 'item', label: translate("Move Up"), disabled: index <= 0, onClick: () => move(-1) }, { type: 'item', label: translate("Move Down"), disabled: index >= scripts.length - 1, onClick: () => move(1) }] },
      { type: 'sub', label: translate("Relocate to..."), items: [{ type: 'item', label: translate("to Root"), onClick: () => change(scripts.map((s) => s.id === script.id ? { ...s, folderId: undefined } : s)) }, ...folders.map((f) => ({ type: 'item' as const, label: f.name, onClick: () => change(scripts.map((s) => s.id === script.id ? { ...s, folderId: f.id } : s)) }))] },
      { type: 'separator' }, ...common.slice(2)
    ]
  }
  return <div className="script-library" onKeyDownCapture={(e) => {
    if (!(e.ctrlKey || e.metaKey)) return
    if (e.key.toLowerCase() === 'f') { e.preventDefault(); e.stopPropagation(); search.current?.focus() }
    if (e.key.toLowerCase() === 'n') { e.preventDefault(); e.stopPropagation(); add() }
    if (e.key.toLowerCase() === 'd') { e.preventDefault(); e.stopPropagation(); const script = scripts.find((s) => s.id === selectedId); if (script) { const copy = { ...script, id: crypto.randomUUID(), name: script.name + ' copy' }; change([...scripts, copy]); select(copy.id) } }
  }}>
    <label><input type="checkbox" checked={rules.toolToggles?.scripting !== false} onChange={(e) => patchRules({ toolToggles: { ...rules.toolToggles, scripting: e.target.checked } })} />{translate("Enable Scripting Tool")}</label>
    <input ref={search} aria-label={translate("Filter scripts")} placeholder={translate("Filter (Show: Ctrl F, Hide: ESC)")} value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setFilter('') } }} />
    <div className="script-folder-buttons"><button onClick={() => setFolder(null)}>{translate("All")}</button><button onClick={() => setFolder('')}>{translate("Root")}</button><button onClick={addFolder}>{translate("New Folder")}</button><button onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom, items: common }) }}>{translate("More")}</button></div>
    {folders.map((f) => <button className="script-folder" key={f.id} aria-pressed={folder === f.id} onClick={() => setFolder(f.id)} onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, items: [{ type: 'item', label: translate("Rename Folder"), onClick: () => setFolderDraft({ ...f }) }, { type: 'item', label: translate("Delete Folder"), onClick: () => setRemove({ title: translate("Delete folder?"), run: () => { patchRules({ scriptFolders: folders.filter((old) => old.id !== f.id) }); change(scripts.map((s) => s.folderId === f.id ? { ...s, folderId: undefined } : s)); setFolder(null) } }) }] }) }}>▸ {f.name}</button>)}
    <div className="scripting-list-items">{scripts.filter((s) => (folder === null || (s.folderId ?? '') === folder) && `${s.name} ${s.url ?? ''}`.toLowerCase().includes(filter.toLowerCase())).map((s) => <div className={'script-item' + (s.id === selectedId ? ' active' : '')} key={s.id} onClick={() => select(s.id)} onContextMenu={(e) => { e.preventDefault(); select(s.id); setMenu({ x: e.clientX, y: e.clientY, items: itemsFor(s) }) }}>
      <input type="checkbox" aria-label={`Enable ${s.name}`} checked={s.enabled} onChange={() => change(scripts.map((old) => old.id === s.id ? { ...old, enabled: !old.enabled } : old))} /><span className="script-name">{s.folderId && folder === null ? (folders.find((f) => f.id === s.folderId)?.name ?? '') + '/' : ''}{s.name}</span>
      <button className="script-del" title={translate("Delete script")} onClick={(e) => { e.stopPropagation(); setRemove({ title: translate("Delete selected rules?"), run: () => change(scripts.filter((old) => old.id !== s.id)) }) }}>×</button>
    </div>)}</div>
    <p className="rw-footnote">{translate("New: Ctrl N · Duplicate: Ctrl D")}</p>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    {folderDraft && <ModalWindow title={translate("Folder")} width={420} onClose={() => setFolderDraft(null)}><input autoFocus aria-label={translate("Folder name")} value={folderDraft.name} onChange={(e) => setFolderDraft({ ...folderDraft, name: e.target.value })} /><button className="rw-btn" disabled={!folderDraft.name.trim()} onClick={() => { patchRules({ scriptFolders: [...folders.filter((f) => f.id !== folderDraft.id), { ...folderDraft, name: folderDraft.name.trim() }] }); setFolderDraft(null) }}>{translate("Save")}</button></ModalWindow>}
    {remove && <ModalWindow title={remove.title} width={420} onClose={() => setRemove(null)}><p>{translate("This action could not be reverted.")}</p><button className="rw-btn" onClick={() => setRemove(null)}>{translate("Cancel")}</button><button className="rw-btn" onClick={() => { remove.run(); setRemove(null) }}>{translate("Delete")}</button></ModalWindow>}
  </div>
}
