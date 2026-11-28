import { t as translate } from '../utils/i18n'
/* =====================================================================
   ModalDialog / ModalWindow — the common dialog shell (spec §7.4).

   Upstream v26.3.0 renders all 44 CB.* dialogs with Headless UI
   Dialog over the single BrowserWindow:
     - overlay   : fixed inset-0, `bg-gray-500 bg-opacity-75`
                   (= rgba(107,114,128,.75)), 200ms opacity transition
     - panel     : rounded-lg, `bg-backgroundDialog` (hsl(var(--background-dialog))),
                   shadow-xl (0 20px 25px -5px rgb(0 0 0/.1) + 0 8px 10px -6px),
                   200ms enter `translate-y-4 sm:scale-95 → 100`
                   (fade + zoom-in-95; exit plays the reverse)
     - Esc       : closes the top-most dialog; keys consumed inside the
                   content (e.defaultPrevented, e.g. Monaco) and elements
                   marked [data-noscclose] do not close it
     - backdrop  : click closes unless `closeOnBackdrop={false}`

   Width presets (G58 / §7.4 常见宽度):
     sm = 600, md = 620, lg = 650, xl = 700, xxl = 800, full = 980
   A `width` number always wins over `size`.

   `ModalDialog` is the canonical name. The legacy `ModalWindow`
   (title/width/onClose/children) delegates to it so every existing
   consumer (About/Settings/Compose/Scripting/Diff/Rules/Certificate)
   keeps working unchanged and gains Esc + animations.
   ===================================================================== */
import { useCallback, useEffect, useRef, useState } from 'react'
import './ModalWindow.css'

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | 'xxl' | 'full'

const SIZE_PX: Record<ModalSize, number> = {
  sm: 600,
  md: 620,
  lg: 650,
  xl: 700,
  xxl: 800,
  full: 980
}

const CLOSE_MS = 200

/* ---------------------------------------------------------------------
   Esc registry: only the top-most open dialog reacts to Escape, so a
   confirm child never closes its parent at the same time.
--------------------------------------------------------------------- */
type EscHandler = () => void
const escStack: EscHandler[] = []

let documentListenerAttached = false
function ensureDocumentListener(): void {
  if (documentListenerAttached) return
  documentListenerAttached = true
  document.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || escStack.length === 0) return
      // Leave keys already consumed by inner widgets alone (Monaco editor,
      // grid navigation, ...). Elements may opt out with [data-noscclose].
      if (e.defaultPrevented) return
      const target = e.target as Element | null
      if (target && typeof target.closest === 'function' && target.closest('[data-noscclose]')) return
      e.preventDefault()
      e.stopPropagation()
      escStack[escStack.length - 1]()
    },
    true
  )
}

function pushEscHandler(handler: EscHandler): () => void {
  ensureDocumentListener()
  escStack.push(handler)
  return () => {
    const i = escStack.indexOf(handler)
    if (i >= 0) escStack.splice(i, 1)
  }
}

/* --------------------------------------------------------------------- */

export interface ModalDialogProps {
  /** Declarative visibility; default true (imperative `{open && <Dialog/>}` usage). */
  open?: boolean
  /** Title shown in the dialog header (16px semibold) with a close ✕ button. */
  title: string
  /** Width preset (sm 600 / md 620 / lg 650 / xl 700 / xxl 800 / full 980). */
  size?: ModalSize
  /** Explicit pixel width; wins over `size`. */
  width?: number
  /** Hide the built-in header (footer-only dialogs / custom headers). */
  hideHeader?: boolean
  /** Let a click on the dark overlay close the dialog (default true). */
  closeOnBackdrop?: boolean
  /** Let Escape close the dialog (default true). */
  closeOnEsc?: boolean
  /** Called after the exit animation (200ms) on Esc / backdrop / ✕. */
  onClose(): void
  /** Sticky action bar pinned under the scrollable body. */
  footer?: React.ReactNode
  children: React.ReactNode
}

export function ModalDialog({
  open = true,
  title,
  size,
  width,
  hideHeader,
  closeOnBackdrop = true,
  closeOnEsc = true,
  onClose,
  footer,
  children
}: ModalDialogProps): React.JSX.Element {
  // 'open' → mounted & animating in; 'closing' → playing exit animation;
  // 'closed' → not rendered.
  const [phase, setPhase] = useState<'open' | 'closing' | 'closed'>(open ? 'open' : 'closed')
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closingRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const openRef = useRef(open)
  openRef.current = open

  useEffect(() => {
    if (open) {
      closingRef.current = false
      if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
      setPhase('open')
    } else if (phase === 'open') {
      closingRef.current = true
      closeTimer.current = setTimeout(() => {
        closingRef.current = false
        setPhase('closed')
      }, CLOSE_MS)
      setPhase('closing')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    return () => {
      if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
    }
  }, [])

  /** Play the exit animation, then hand control to the owner. If the
      owner keeps `open` true (e.g. validation rejected the close), the
      dialog snaps back instead of disappearing. */
  const requestClose = useCallback((): void => {
    if (closingRef.current) return
    closingRef.current = true
    setPhase('closing')
    closeTimer.current = setTimeout(() => {
      closingRef.current = false
      onCloseRef.current()
      // Owner did not flip `open` to false synchronously → stay mounted.
      if (openRef.current) setPhase('open')
      else setPhase('closed')
    }, CLOSE_MS)
  }, [])

  useEffect(() => {
    if (phase !== 'open' || !closeOnEsc) return
    return pushEscHandler(requestClose)
  }, [phase, closeOnEsc, requestClose])

  if (phase === 'closed') return <></>

  const resolvedWidth = width ?? (size ? SIZE_PX[size] : 620)

  return (
    <div
      className={`modal-overlay${phase === 'closing' ? ' closing' : ''}`}
      onMouseDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) requestClose()
      }}
    >
      <div className="modal-panel" style={{ width: resolvedWidth }} role="dialog" aria-modal="true" aria-label={translate(title)}>
        {!hideHeader && (
          <div className="modal-header">
            <span className="modal-header-title">{translate(title)}</span>
            <button type="button" className="modal-header-close" aria-label="Close" title="Close (Esc)" onClick={requestClose}>
              ✕
            </button>
          </div>
        )}
        <div className="modal-body">{children}</div>
        {footer != null && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  )
}

/* ---------------------------------------------------------------------
   Legacy frame — kept for existing consumers (AboutDialog, SettingsWindow,
   ComposeWindow, ScriptingWindow, DiffWindow, RulesWindow,
   CertificateWindow). Now delegates to the §7.4 shell: same props, plus
   Esc-to-close, backdrop rgba(107,114,128,.75), zoom-in-95 animation.
   Default width stays 760 for backwards compatibility.
--------------------------------------------------------------------- */
export function ModalWindow({
  title,
  width,
  hideHeader,
  onClose,
  children
}: {
  title: string
  width?: number
  hideHeader?: boolean
  onClose(): void
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <ModalDialog hideHeader={hideHeader} title={title} width={width ?? 760} onClose={onClose}>
      {children}
    </ModalDialog>
  )
}
