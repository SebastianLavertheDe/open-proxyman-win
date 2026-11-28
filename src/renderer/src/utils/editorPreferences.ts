import { useSyncExternalStore } from 'react'
import type { AppSettings } from '@shared/protocol'
export const DEFAULT_EDITOR_DEFAULTS: NonNullable<AppSettings['editorDefaults']> = { fontFamily: 'Consolas', fontSize: 12, tabSize: 2, wordWrap: true, minimap: false, renderWhitespace: false, scrollBeyondLastLine: false, useMonospacedFont: true, bodyTab: 'body' }
let preferences = DEFAULT_EDITOR_DEFAULTS
const listeners = new Set<() => void>()
export function setEditorDefaults(next?: AppSettings['editorDefaults']): void {
  preferences = next ? { ...DEFAULT_EDITOR_DEFAULTS, ...next } : DEFAULT_EDITOR_DEFAULTS
  document.documentElement.style.setProperty('--body-editor-font', preferences.useMonospacedFont ? preferences.fontFamily : 'Segoe UI')
  document.documentElement.style.setProperty('--body-editor-size', `${preferences.fontSize}px`)
  document.documentElement.style.setProperty('--body-editor-wrap', preferences.wordWrap ? 'pre-wrap' : 'pre')
  listeners.forEach((listener) => listener())
}
export function useEditorDefaults(): typeof DEFAULT_EDITOR_DEFAULTS {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => preferences)
}
export function monacoOptions(preferences: typeof DEFAULT_EDITOR_DEFAULTS) {
  return { fontFamily: preferences.useMonospacedFont ? preferences.fontFamily : 'Segoe UI', fontSize: preferences.fontSize, tabSize: preferences.tabSize, wordWrap: preferences.wordWrap ? 'on' as const : 'off' as const, minimap: { enabled: preferences.minimap }, renderWhitespace: preferences.renderWhitespace ? 'all' as const : 'none' as const, scrollBeyondLastLine: preferences.scrollBeyondLastLine }
}
