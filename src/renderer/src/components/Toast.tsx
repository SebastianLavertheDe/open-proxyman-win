import { t as translate } from '../utils/i18n'
/* =====================================================================
   Toast — tiny toast store + bottom-right viewport (spec §8, shadcn/
   radix toast equivalent, no dependency).
   - `toast.show({title, description?, variant?, action?, duration?})`;
     only ONE toast at a time — a new show replaces the current one
     (upstream `slice(0, 1)`), default duration 60 000 ms.
   - Viewport: fixed right-0 bottom-0, padding 16px, z-index 10000;
     F8 focuses it (radix convention). Esc intentionally does NOT
     dismiss toasts.
   - `useToasts()` exposes the snapshot for rendering (used by the
     exported <ToastViewport/>).
   ===================================================================== */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import './Toast.css'

export type ToastVariant = 'default' | 'destructive' | 'warning'

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastOptions {
  title: string
  description?: string
  variant?: ToastVariant
  action?: ToastAction
  /** Auto-dismiss delay in ms; 0 = sticky. Default 60000. */
  duration?: number
}

export interface ToastItem {
  id: number
  title: string
  description?: string
  variant: ToastVariant
  action?: ToastAction
}

const MAX_DESCRIPTION_LENGTH = 200

let current: ToastItem | null = null
let snapshot: ToastItem[] = []
let timer: ReturnType<typeof setTimeout> | undefined
let seq = 0
const listeners = new Set<() => void>()

function truncate(text: string): string {
  return text.length > MAX_DESCRIPTION_LENGTH ? `${text.slice(0, MAX_DESCRIPTION_LENGTH)}…` : text
}

function publish(): void {
  snapshot = current ? [current] : []
  for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): ToastItem[] {
  return snapshot
}

export const toast = {
  /** Show (replace) the single visible toast. */
  show(options: ToastOptions): void {
    if (timer !== undefined) clearTimeout(timer)
    current = {
      id: ++seq,
      title: options.title,
      description: options.description !== undefined ? truncate(options.description) : undefined,
      variant: options.variant ?? 'default',
      action: options.action
    }
    const duration = options.duration ?? 60000
    if (duration > 0) timer = setTimeout(() => toast.dismiss(), duration)
    publish()
  },
  /** Remove the current toast immediately. */
  dismiss(): void {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!current) return
    current = null
    publish()
  }
}

/** Subscribe to the toast snapshot (0 or 1 items). */
export function useToasts(): ToastItem[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** Bottom-right toast viewport; mount once near the app root. */
export function ToastViewport(): React.JSX.Element {
  const toasts = useToasts()
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'F8') {
        e.preventDefault()
        ref.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div ref={ref} className="toast-viewport" role="region" aria-label="Notifications (F8)" tabIndex={0}>
      {toasts.map((item) => (
        <div key={item.id} className={`toast-card ${item.variant}`} role="status" aria-live="polite">
          <div className="toast-title">{translate(item.title)}</div>
          {item.description ? <div className="toast-description">{translate(item.description)}</div> : null}
          {item.action ? (
            <button type="button" className="toast-action" onClick={item.action.onClick}>
              {translate(item.action.label)}
            </button>
          ) : null}
          <button type="button" className="toast-close" aria-label="Dismiss notification" onClick={() => toast.dismiss()}>
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
              <path d="M0.6 0.6l6.8 6.8M7.4 0.6L0.6 7.4" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  )
}
