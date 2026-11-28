// Bundle Monaco locally (no CDN) so the app works offline and under CSP.
//
// Setup is LAZY: monaco-editor (+ its 5 web workers, several MB) only loads
// when an editor window actually opens via ensureMonacoSetup(). The old
// module-level `import * as monaco` pulled the whole bundle into the
// renderer's initial chunk at startup.
import type * as Monaco from 'monaco-editor'

let setupPromise: Promise<void> | null = null
let monacoInstance: typeof Monaco | null = null

/** Configure the @monaco-editor/react loader with the local monaco bundle.
 *  Idempotent; concurrent callers share one setup. */
export function ensureMonacoSetup(): Promise<void> {
  if (setupPromise) return setupPromise
  setupPromise = (async () => {
    const [monaco, editorWorker, jsonWorker, cssWorker, htmlWorker, tsWorker, reactMonaco] = await Promise.all([
      import('monaco-editor'),
      import('monaco-editor/esm/vs/editor/editor.worker?worker'),
      import('monaco-editor/esm/vs/language/json/json.worker?worker'),
      import('monaco-editor/esm/vs/language/css/css.worker?worker'),
      import('monaco-editor/esm/vs/language/html/html.worker?worker'),
      import('monaco-editor/esm/vs/language/typescript/ts.worker?worker'),
      import('@monaco-editor/react')
    ])
    monacoInstance = monaco
    // Monaco's ESM runtime reads MonacoEnvironment, not loader.config.workers.
    // Without this dispatch it falls back to the absent AMD require.toUrl API.
    ;(globalThis as unknown as { MonacoEnvironment: { getWorker(moduleId: string, label: string): Worker } }).MonacoEnvironment = {
      getWorker(_moduleId, label) {
        if (label === 'json') return new jsonWorker.default()
        if (['css', 'scss', 'less'].includes(label)) return new cssWorker.default()
        if (['html', 'handlebars', 'razor'].includes(label)) return new htmlWorker.default()
        if (label === 'typescript' || label === 'javascript') return new tsWorker.default()
        return new editorWorker.default()
      }
    }
    reactMonaco.loader.config({ monaco })
  })().catch(error => { setupPromise = null; throw error })
  return setupPromise
}

/** Mirror the app theme into Monaco editors (upstream: Monaco follows .dark). */
export function applyMonacoTheme(theme: 'vs' | 'vs-dark'): void {
  try {
    monacoInstance?.editor.setTheme(theme)
  } catch {
    /* editor not mounted yet — @monaco-editor/react picks the theme on mount */
  }
  window.dispatchEvent(new CustomEvent('monaco-theme', { detail: theme }))
}
