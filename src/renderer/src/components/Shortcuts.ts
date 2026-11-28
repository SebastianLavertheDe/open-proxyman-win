/* =====================================================================
   Central shortcut registry + engine — Proxyman Windows v26.3.0 §2.1
   (35 registry rows expanded to per-key defs; highlight/tab groups
   from §2.1 rows + §2.3 Ctrl+Shift+1..9 / Ctrl+/ / Ctrl+0).

   - `installShortcuts(handlers, state?)` attaches ONE idempotent global
     keydown listener and wires the static defs to App-provided handlers.
   - `SHORTCUT_LIST` is the single source of truth for combos; MenuBar
     renders its annotations via `getShortcutCombo(id)` so labels and
     engine never drift apart.
   - `allowInInput` defaults to true (= also fires inside inputs), the
     upstream semantic. Only `Esc` sets it to false.
   ===================================================================== */

/** App-provided action callbacks (see handoff_shell.md for wiring notes). */
export interface ShortcutHandlers {
  // workspace tabs
  newTab(): void
  closeTab(): void
  selectNextTab(): void
  selectPrevTab(): void
  /** 0-based tab index (Ctrl+1..8). */
  selectTabIndex(index: number): void
  selectLastTab(): void
  // dialogs / tool windows
  openSettings(): void
  openFile(): void
  openSslProxyingList(): void
  openCompose(): void
  openMapLocal(): void
  openMapRemote(): void
  openBreakpointRules(): void
  openBreakpointsList(): void
  openBlockList(): void
  openAllowList(): void
  openNetworkConditions(): void
  openScriptingList(): void
  openDiff(): void
  // toggles
  toggleOverrideProxy(): void
  toggleNoCaching(): void
  toggleExternalProxy(): void
  // focus behaviors
  /** Ctrl+F non-palette branch: open the Filter view / focus `.statusbar-filter-input`. */
  showFilter(): void
  /** Ctrl+Shift+F: focus the tree/sidebar filter input and select all. */
  focusTreeFilter(): void
  /** Ctrl+K: focus Compose/Breakpoint URL input, cursor to end. */
  focusComposeUrl(): void
  /** ArrowDown/ArrowUp while the palette is open (palette search focus). */
  focusCommandPaletteSearch(): void
  openCommandPalette(): void
  toggleFullScreen(): void
  // selection actions
  diffAddPool(): void
  /** 0-based highlight color index (0..8 = Red..Pink). */
  setHighlight(colorIndex: number): void
  toggleStrikethrough(): void
  resetHighlight(): void
  // overlay stack
  closeTopOverlay(): void
  // scripting editor (only fires when the editor tab is active)
  beautifyScripting(): void
}

/** Runtime state queries App can override at install time. */
export interface ShortcutRuntimeState {
  isCommandPaletteOpen(): boolean
  isScriptingEditorOpen(): boolean
}

export interface ShortcutContext extends ShortcutRuntimeState {
  handlers: ShortcutHandlers
}

export interface ShortcutDef {
  id: string
  /** Display combo, e.g. `Ctrl+Shift+P`. */
  combo: string
  /** KeyboardEvent.code */
  code: string
  shift?: boolean
  alt?: boolean
  /** Require Ctrl (default true). `false` = bare key, no modifiers (Esc/F11). */
  mod?: boolean
  /** Default true = also fires while focus is inside an input/textarea/contentEditable. */
  allowInInput?: boolean
  /** Default true = engine calls preventDefault() on match. */
  preventDefault?: boolean
  /** Raw upstream label (spec §2.1 "功能" column). */
  label: string
  /** Extra runtime gate; def is skipped when it returns false. */
  when?: (ctx: ShortcutContext) => boolean
  handler: (ctx: ShortcutContext) => void
}

/* ------------------------------------------------------------------ */
/* Combo matching                                                      */
/* ------------------------------------------------------------------ */

/** Test a KeyboardEvent against a def (Ctrl = mod, shift/alt exact). */
export function MATCH_COMBO(e: KeyboardEvent, def: ShortcutDef): boolean {
  if (def.mod === false) {
    return !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === def.code
  }
  if (e.metaKey || !e.ctrlKey) return false
  if ((def.shift ?? false) !== e.shiftKey) return false
  if ((def.alt ?? false) !== e.altKey) return false
  return e.code === def.code
}

function isEditableTarget(e: KeyboardEvent): boolean {
  const el = e.target as HTMLElement | null
  if (!el) return false
  const tag = el.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true
}

/** Focus the first element matching `selector`; optionally select its text. */
export function focusSelector(selector: string, selectAll = false): boolean {
  const el = document.querySelector<HTMLElement>(selector)
  if (!el) return false
  el.focus()
  if (selectAll && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) el.select()
  return true
}

/* ------------------------------------------------------------------ */
/* Registry (spec §2.1, in table order)                                */
/* ------------------------------------------------------------------ */

const PALETTE_SEARCH_SELECTORS = '#commandPaletteSearchInput, .palette-input'
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth']
const HIGHLIGHT_COLOR_NAMES = [
  'Red', 'Orange', 'Yellow', 'Green', 'Teal', 'Blue', 'Indigo', 'Purple', 'Pink'
]

export const SHORTCUT_LIST: ShortcutDef[] = [
  {
    id: 'newTab', combo: 'Ctrl+T', code: 'KeyT', label: 'New Tab',
    handler: (c) => c.handlers.newTab()
  },
  {
    id: 'openSettings', combo: 'Ctrl+,', code: 'Comma', label: 'Open Dialog Preferences',
    handler: (c) => c.handlers.openSettings()
  },
  {
    id: 'overrideProxy', combo: 'Ctrl+Shift+O', code: 'KeyO', shift: true, label: 'Toggle override proxy',
    handler: (c) => c.handlers.toggleOverrideProxy()
  },
  {
    id: 'sslProxyingList', combo: 'Ctrl+Shift+P', code: 'KeyP', shift: true, label: 'Open Dialog SSL Proxying',
    handler: (c) => c.handlers.openSslProxyingList()
  },
  {
    id: 'closeTab', combo: 'Ctrl+W', code: 'KeyW', label: 'Close selected Tab system',
    handler: (c) => c.handlers.closeTab()
  },
  {
    id: 'openFile', combo: 'Ctrl+O', code: 'KeyO', label: 'Open file',
    handler: (c) => c.handlers.openFile()
  },
  {
    id: 'noCaching', combo: 'Ctrl+Shift+N', code: 'KeyN', shift: true, label: 'Toggle No Caching Service',
    handler: (c) => c.handlers.toggleNoCaching()
  },
  {
    id: 'focusTreeFilter', combo: 'Ctrl+Shift+F', code: 'KeyF', shift: true,
    label: 'Focus text input Filter Bar on Tree View',
    handler: (c) => c.handlers.focusTreeFilter()
  },
  {
    // dual behavior (spec §2.1): palette open -> focus its search input,
    // otherwise open the Filter view via handlers.showFilter()
    id: 'showFilter', combo: 'Ctrl+F', code: 'KeyF', label: 'Open Filter View',
    handler: (c) => {
      if (c.isCommandPaletteOpen()) focusSelector(PALETTE_SEARCH_SELECTORS, true)
      else c.handlers.showFilter()
    }
  },
  {
    id: 'mapLocal', combo: 'Ctrl+Shift+L', code: 'KeyL', shift: true, label: 'Open Map Local',
    handler: (c) => c.handlers.openMapLocal()
  },
  {
    id: 'mapRemote', combo: 'Ctrl+Shift+R', code: 'KeyR', shift: true, label: 'Open Map Remote Windows',
    handler: (c) => c.handlers.openMapRemote()
  },
  {
    id: 'breakpointRules', combo: 'Ctrl+Shift+B', code: 'KeyB', shift: true, label: 'Open Breakpoint Rules',
    handler: (c) => c.handlers.openBreakpointRules()
  },
  {
    id: 'breakpointsList', combo: 'Ctrl+Shift+Alt+B', code: 'KeyB', shift: true, alt: true,
    label: 'Open Breakpoint List Tab',
    handler: (c) => c.handlers.openBreakpointsList()
  },
  {
    id: 'compose', combo: 'Ctrl+Shift+C', code: 'KeyC', shift: true, label: 'Open Compose Modal',
    handler: (c) => c.handlers.openCompose()
  },
  {
    id: 'selectNextTab', combo: 'Ctrl+Tab', code: 'Tab', label: 'Select next tab system',
    handler: (c) => c.handlers.selectNextTab()
  },
  {
    id: 'selectPrevTab', combo: 'Ctrl+Shift+Tab', code: 'Tab', shift: true, label: 'Select previous tab system',
    handler: (c) => c.handlers.selectPrevTab()
  },
  ...Array.from({ length: 8 }, (_, i) => ({
    id: `selectTab${i + 1}`,
    combo: `Ctrl+${i + 1}`,
    code: `Digit${i + 1}`,
    label: `Select the ${ORDINALS[i]} tab`,
    handler: (c: ShortcutContext): void => c.handlers.selectTabIndex(i)
  })),
  {
    id: 'selectLastTab', combo: 'Ctrl+9', code: 'Digit9', label: 'Select the last tab',
    handler: (c) => c.handlers.selectLastTab()
  },
  {
    id: 'diffView', combo: 'Ctrl+Shift+Y', code: 'KeyY', shift: true, label: 'Open Diff View',
    handler: (c) => c.handlers.openDiff()
  },
  {
    id: 'diffAddPool', combo: 'Ctrl+Y', code: 'KeyY', label: 'Add selected items to Diff Pool...',
    handler: (c) => c.handlers.diffAddPool()
  },
  {
    id: 'focusComposeUrl', combo: 'Ctrl+K', code: 'KeyK',
    label: 'Focus the input field in Compose and Breakpoint Editor',
    handler: (c) => c.handlers.focusComposeUrl()
  },
  {
    id: 'blockList', combo: 'Ctrl+Shift+[', code: 'LeftBracket', shift: true, label: 'Open Block List...',
    handler: (c) => c.handlers.openBlockList()
  },
  {
    id: 'allowList', combo: 'Ctrl+Shift+]', code: 'Bracket', shift: true, label: 'Open Allow List...',
    handler: (c) => c.handlers.openAllowList()
  },
  {
    id: 'networkConditions', combo: 'Ctrl+Shift+J', code: 'KeyJ', shift: true,
    label: 'Open Network Conditions List...',
    handler: (c) => c.handlers.openNetworkConditions()
  },
  {
    id: 'scriptingList', combo: 'Ctrl+Shift+I', code: 'KeyI', shift: true, label: 'Open Scripting List...',
    handler: (c) => c.handlers.openScriptingList()
  },
  {
    id: 'toggleExternalProxy', combo: 'Ctrl+Shift+E', code: 'KeyE', shift: true, label: 'Toggle External Proxy Tool',
    handler: (c) => c.handlers.toggleExternalProxy()
  },
  {
    id: 'closeTopOverlay', combo: 'Esc', code: 'Escape', mod: false, allowInInput: false, preventDefault: false,
    label: 'Close Dialog',
    handler: (c) => c.handlers.closeTopOverlay()
  },
  {
    id: 'beautifyScripting', combo: 'Ctrl+B', code: 'KeyB', preventDefault: false, label: 'Beautify Scripting Editor',
    when: (c) => c.isScriptingEditorOpen(),
    handler: (c) => c.handlers.beautifyScripting()
  },
  {
    id: 'commandPalette', combo: 'Ctrl+Alt+P', code: 'KeyP', alt: true, label: 'Open Command Palette',
    handler: (c) => c.handlers.openCommandPalette()
  },
  {
    id: 'paletteFocusDown', combo: 'ArrowDown', code: 'ArrowDown', mod: false, allowInInput: false,
    label: 'Focus Command Palette Search on Arrow Down',
    when: (c) => c.isCommandPaletteOpen(),
    handler: () => focusSelector(PALETTE_SEARCH_SELECTORS)
  },
  {
    id: 'paletteFocusUp', combo: 'ArrowUp', code: 'ArrowUp', mod: false, allowInInput: false,
    label: 'Focus Command Palette Search on Arrow Up',
    when: (c) => c.isCommandPaletteOpen(),
    handler: () => focusSelector(PALETTE_SEARCH_SELECTORS)
  },
  // highlight group (spec §2.3): Ctrl+Shift+1..9 = Red..Pink
  ...Array.from({ length: 9 }, (_, i) => ({
    id: `highlight${i + 1}`,
    combo: `Ctrl+Shift+${i + 1}`,
    code: `Digit${i + 1}`,
    shift: true as const,
    label: `Highlight ${HIGHLIGHT_COLOR_NAMES[i]}`,
    handler: (c: ShortcutContext): void => c.handlers.setHighlight(i)
  })),
  {
    id: 'strikethrough', combo: 'Ctrl+/', code: 'Slash', label: 'Strikethrough',
    handler: (c) => c.handlers.toggleStrikethrough()
  },
  {
    id: 'highlightReset', combo: 'Ctrl+0', code: 'Digit0', label: 'Highlight Reset',
    handler: (c) => c.handlers.resetHighlight()
  },
  // extra: menu-registered full screen toggle (View > Toggle Full Screen [F11]);
  // the maximize button uses windowMaximize, F11 is the full-screen semantic
  {
    id: 'toggleFullScreen', combo: 'F11', code: 'F11', mod: false, label: 'Toggle Full Screen',
    handler: (c) => c.handlers.toggleFullScreen()
  }
]

/* ------------------------------------------------------------------ */
/* Menu-only annotations (no global binding; spec §2.2)                */
/* ------------------------------------------------------------------ */

/** Combos shown in menus but not globally registered. */
export const MENU_ONLY_COMBOS: Record<string, string> = {
  'Save and Activate': 'Ctrl+S',
  'Left Side': 'Ctrl+[',
  'Right Side': 'Ctrl+]'
}

/** Resolve a combo by registry def id ('' when unknown). */
export function getShortcutCombo(id: string): string {
  return SHORTCUT_LIST.find((d) => d.id === id)?.combo ?? ''
}

/** Resolve a combo by raw upstream label; registry first, then menu-only map. */
export function shortcutComboForLabel(label: string): string {
  return SHORTCUT_LIST.find((d) => d.label === label)?.combo ?? MENU_ONLY_COMBOS[label] ?? ''
}

/* ------------------------------------------------------------------ */
/* Engine (single idempotent window keydown listener)                  */
/* ------------------------------------------------------------------ */

const DEFAULT_STATE: ShortcutRuntimeState = {
  isCommandPaletteOpen: () => false,
  isScriptingEditorOpen: () => false
}

let activeCtx: ShortcutContext | null = null
let listenerAttached = false

function onKeyDown(e: KeyboardEvent): void {
  if (e.defaultPrevented) return
  const ctx = activeCtx
  if (!ctx) return
  for (const def of SHORTCUT_LIST) {
    if (!MATCH_COMBO(e, def)) continue
    const dialog = document.querySelector<HTMLElement>('[role=dialog], [role=alertdialog]')
    if (dialog && def.id === 'showFilter' && !ctx.isCommandPaletteOpen()) { const search = dialog.querySelector<HTMLInputElement>('input[type=search], input[placeholder*=Filter], input[placeholder*=Search]'); if (search) { e.preventDefault(); search.focus(); search.select() }; return }
    if (dialog && def.id === 'focusTreeFilter') continue
    if ((['selectNextTab', 'selectPrevTab', 'selectLastTab'].includes(def.id) || /^selectTab\d+$/.test(def.id)) && document.querySelectorAll('.workspace-tab').length < 2) continue
    if (def.when && !def.when(ctx)) continue
    if (def.allowInInput === false && isEditableTarget(e)) continue
    if (def.preventDefault !== false) e.preventDefault()
    def.handler(ctx)
    return
  }
}

/**
 * Install the global shortcut engine. Safe to call repeatedly: the
 * keydown listener is attached once; later calls just rewire the
 * handlers/state. Returns a detach fn (clears handlers, keeps the
 * single listener so re-install never stacks listeners).
 */
export function installShortcuts(
  handlers: ShortcutHandlers,
  state?: Partial<ShortcutRuntimeState>
): () => void {
  activeCtx = { ...DEFAULT_STATE, ...state, handlers }
  if (!listenerAttached) {
    window.addEventListener('keydown', onKeyDown)
    listenerAttached = true
  }
  return () => {
    activeCtx = null
  }
}
