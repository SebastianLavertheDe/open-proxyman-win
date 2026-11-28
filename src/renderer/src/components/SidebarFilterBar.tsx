// Tree filter bar (spec §4.2): h-10 mt-[1px] border-t bg-surface-1000; the
// input is `#tree-filter-input` (Ctrl+Shift+F target) with an inline magnifier
// SVG at left 8px and an XMARK_CIRCLE_FILL clear button that appears only
// when there is text. Filtering is debounced 200ms and stays local to the
// Sidebar tree (it does not touch the store's global text filter).
// Esc clears the text and refocuses the tree container (#SourceListTree).
import { useEffect, useRef, useState } from 'react'
import { useT } from '../utils/i18n'

/** Global DOM id so Ctrl+Shift+F (Shortcuts.ts focusTreeFilter) can find it. */
export const TREE_FILTER_INPUT_ID = 'tree-filter-input'

/** Tree scroll container id (spec §4.2 div#SourceListTree, tabIndex=4). */
export const TREE_CONTAINER_ID = 'SourceListTree'

const DEBOUNCE_MS = 200

export function SidebarFilterBar({ onFilterChange }: { onFilterChange(text: string): void }): React.JSX.Element {
  const t = useT()
  const [value, setValue] = useState('')
  const debounceRef = useRef<number | null>(null)

  const commitDebounced = (text: string): void => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current)
    debounceRef.current = window.setTimeout(() => onFilterChange(text), DEBOUNCE_MS)
  }

  const clearAndRefocusTree = (): void => {
    if (debounceRef.current) window.clearTimeout(debounceRef.current)
    debounceRef.current = null
    setValue('')
    onFilterChange('')
    document.getElementById(TREE_CONTAINER_ID)?.focus()
  }

  // Ctrl+Shift+F: focus the filter input and select all (spec §4.2
  // `Filter (Ctrl ⇧ F)`). Shortcuts.ts declares the shortcut but nothing
  // mounts its controller yet, so Sidebar owns this listener for now; when an
  // App-level shortcut controller lands it should target the same DOM id and
  // this listener can be removed.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (document.querySelector('[role=dialog], [role=alertdialog]')) return
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.code !== 'KeyF') return
      const el = document.getElementById(TREE_FILTER_INPUT_ID)
      if (!el) return
      e.preventDefault()
      el.focus()
      ;(el as HTMLInputElement).select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(
    () => () => {
      if (debounceRef.current) window.clearTimeout(debounceRef.current)
    },
    []
  )

  return (
    <div className="tree-filter-bar">
      <div className="tree-filter-field">
        <svg className="tree-filter-magnifier" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="6.9" cy="6.9" r="4.6" stroke="currentColor" strokeWidth="1.4" />
          <path d="M10.4 10.4L14 14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
        <input
          id={TREE_FILTER_INPUT_ID}
          className="tree-filter-input"
          type="text"
          placeholder={t('Filter (Ctrl ⇧ F)')}
          value={value}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setValue(e.target.value)
            commitDebounced(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              clearAndRefocusTree()
            }
          }}
        />
        {value.length > 0 && (
          <button className="tree-filter-clear" title={t('Clear')} onClick={clearAndRefocusTree}>
            <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d="M8 1.3a6.7 6.7 0 1 0 0 13.4A6.7 6.7 0 0 0 8 1.3zM5.9 5.2a.55.55 0 0 1 .78 0L8 6.5l1.32-1.32a.55.55 0 1 1 .78.78L8.78 7.28l1.32 1.32a.55.55 0 1 1-.78.78L8 8.06 6.68 9.38a.55.55 0 0 1-.78-.78l1.32-1.32L5.9 5.96a.55.55 0 0 1 0-.78z" />
            </svg>
          </button>
        )}
      </div>
    </div>
  )
}

