import { useEffect, useState } from 'react'
import Editor from '@monaco-editor/react'
import { ensureMonacoSetup } from '../monacoSetup'
import { monacoOptions, useEditorDefaults } from '../utils/editorPreferences'
export function CodeEditor({ value, onChange, language = 'plaintext', onSave }: { value: string; onChange(value: string): void; language?: string; onSave?(): void }): React.JSX.Element {
  const defaults = useEditorDefaults()
  const [ready, setReady] = useState(false)
  useEffect(() => { let alive = true; void ensureMonacoSetup().then(() => { if (alive) setReady(true) }); return () => { alive = false } }, [])
  return <div style={{ height: 280, minHeight: 160 }} onKeyDownCapture={(e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); e.stopPropagation(); onSave?.() } }}>
    {ready ? <Editor height="100%" theme={document.documentElement.dataset.theme === 'dark' ? 'vs-dark' : 'vs'} language={language} value={value} options={{ automaticLayout: true, ...monacoOptions(defaults) }} onChange={(value) => onChange(value ?? '')} /> : <textarea style={{ width: '100%', height: '100%' }} value={value} onChange={(e) => onChange(e.target.value)} />}
  </div>
}
