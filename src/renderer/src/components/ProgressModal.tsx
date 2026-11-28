/* =====================================================================
   ProgressModal — the electron-progressbar equivalent (spec §7.1).
   Upstream: `width:500, height:170, modal:true, resizable:false,
   closable:false, minimizable:false, maximizable:false`, title default
   "Wait...", SET_TEXT / SET_DETAIL IPC updates, and a `completed` class
   that turns the window into a green check.

   Not closable by design: no ✕, no backdrop click, no Esc — the owner
   decides when `open` becomes false. Intended for long engine-side
   operations (certificate install/reset, npm install, exports).
   ===================================================================== */
import './ProgressModal.css'

export interface ProgressModalProps {
  open?: boolean
  /** Window title; upstream default `Wait...`. */
  title?: string
  /** Primary progress line (upstream SET_TEXT). */
  text?: string
  /** Secondary detail line (upstream SET_DETAIL). */
  detail?: string
  /** Animated indeterminate bar (default when no `value` is given). */
  indeterminate?: boolean
  /** 0–100; when present the bar shows a determinate fill. */
  value?: number
  /** Finished state: green CHECK icon + `completed` styling. */
  completed?: boolean
}

function CheckIcon(): React.JSX.Element {
  return (
    <svg width="44" height="44" viewBox="0 0 44 44" aria-hidden="true" className="progress-check-icon">
      <circle cx="22" cy="22" r="20" fill="currentColor" opacity="0.14" />
      <circle cx="22" cy="22" r="16" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <path d="M14.5 22.6l5 5L30 17.2" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function ProgressModal({
  open = true,
  title = 'Wait...',
  text,
  detail,
  indeterminate,
  value,
  completed
}: ProgressModalProps): React.JSX.Element | null {
  if (!open) return null

  const showValue = !completed && typeof value === 'number' && Number.isFinite(value)
  const clamped = showValue ? Math.min(100, Math.max(0, value as number)) : 0
  const barIndeterminate = !completed && !showValue && indeterminate !== false

  return (
    <div className="modal-overlay progress-overlay" role="alertdialog" aria-modal="true" aria-label={title}>
      <div className={`modal-panel progress-panel${completed ? ' completed' : ''}`} role="status" aria-busy={!completed}>
        <div className="modal-header progress-head">
          <span className="modal-header-title">{title}</span>
        </div>
        <div className="modal-body progress-body">
          {completed ? (
            <CheckIcon />
          ) : (
            <div className={`progress-bar${barIndeterminate ? ' indeterminate' : ''}`}>
              <div
                className="progress-fill"
                style={showValue && !barIndeterminate ? { width: `${clamped}%` } : undefined}
              />
            </div>
          )}
          {text ? <div className="progress-text">{text}</div> : null}
          {detail ? <div className="progress-detail">{detail}</div> : null}
        </div>
      </div>
    </div>
  )
}
