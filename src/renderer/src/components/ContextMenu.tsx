import { t as translate } from '../utils/i18n'
// Context menu aligned with the upstream radix ContextMenu (w-72, 28px items,
// 13px font, ns-selected hover, Shortcut right-aligned, nested Sub with
// hover-open + arrow, fadeIn/zoom-in-95 open animation, fade-out close).
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import './ContextMenu.css'

/** Leading-slot descriptor: a plain node, or a 12px round color swatch
    (built with swatchIcon(), consumed by ItemLead). */
interface SwatchIcon {
  swatch: true
  color: string
  ring?: string
}

type CtxIcon = React.ReactNode | SwatchIcon

interface CtxMenuBase {
  label?: string
  icon?: CtxIcon
  /** right-aligned gray shortcut hint, e.g. "Ctrl+C" */
  shortcut?: string
  disabled?: boolean
  /** destructive red text */
  danger?: boolean
  onClick?(): void
}

export interface CtxMenuItem extends CtxMenuBase {
  type?: 'item'
  /** leading check mark (plain item, keeps label full-width) */
  checked?: boolean
  /** extra left padding so the label lines up with checkbox items (SSL Proxying) */
  inset?: boolean
}

export interface CtxMenuCheckboxItem extends CtxMenuBase {
  type: 'checkbox'
  checked?: boolean
}

export interface CtxMenuSubItem extends CtxMenuBase {
  type: 'sub'
  /** content width override (upstream w-72 = 288px default; Highlight uses w-56) */
  widthPx?: number
  items: CtxMenuEntry[]
}

export interface CtxMenuSeparatorItem {
  type: 'separator'
}

/** Header/section caption (legacy compat shape from the old MenuItem API). */
export interface CtxMenuHeaderItem {
  header: true
  label?: string
}

export type CtxMenuEntry =
  | CtxMenuItem
  | CtxMenuCheckboxItem
  | CtxMenuSubItem
  | CtxMenuSeparatorItem
  | CtxMenuHeaderItem

/** @deprecated legacy shape kept so old call sites keep compiling */
export interface MenuItem {
  label?: string
  separator?: boolean
  header?: boolean
  checked?: boolean
  click?(): void
}

const isSeparator = (it: CtxMenuEntry): boolean =>
  (it as CtxMenuSeparatorItem).type === 'separator' || (it as MenuItem).separator === true
const isHeader = (it: CtxMenuEntry): boolean => (it as CtxMenuHeaderItem).header === true

export function ContextMenu({
  x,
  y,
  items,
  onClose,
  widthPx = 288
}: {
  x: number
  y: number
  items: CtxMenuEntry[]
  onClose(): void
  widthPx?: number
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef<number | null>(null)

  const requestClose = (): void => {
    if (closing) return
    setClosing(true)
    closeTimer.current = window.setTimeout(() => onClose(), 90)
  }

  useEffect(() => {
    const close = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const esc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', esc)
      if (closeTimer.current) window.clearTimeout(closeTimer.current)
    }
  }, [onClose])

  // keep the menu inside the viewport (radix collision handling equivalent)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    const left = Math.max(4, Math.min(x, window.innerWidth - r.width - 6))
    const top = Math.max(4, Math.min(y, window.innerHeight - r.height - 6))
    setPos({ left, top })
  }, [x, y])

  return (
    <div
      className={'ctx-menu' + (closing ? ' ctx-closing' : '')}
      ref={ref}
      style={{ left: pos.left, top: pos.top, width: widthPx }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <MenuList items={items} requestClose={requestClose} />
    </div>
  )
}

function MenuList({ items, requestClose }: { items: CtxMenuEntry[]; requestClose(): void }): React.JSX.Element {
  const run = (it: CtxMenuItem | CtxMenuCheckboxItem): void => {
    if (it.disabled) return
    it.onClick?.()
    requestClose()
  }
  return (
    <>
      {items.map((item, i) => {
        if (isSeparator(item)) return <div key={i} className="ctx-sep" />
        if (isHeader(item)) return <div key={i} className="ctx-menu-header">{translate((item as CtxMenuHeaderItem).label ?? '')}</div>
        const base = item as CtxMenuItem
        const cls =
          'ctx-item' +
          (base.disabled ? ' disabled' : '') +
          (base.danger ? ' danger' : '') +
          ((item as CtxMenuItem).inset ? ' inset' : '')
        if ((item as CtxMenuSubItem).type === 'sub') {
          const sub = item as CtxMenuSubItem
          return (
            <div key={i} className="ctx-subwrap">
              <div className={cls + ' subtrigger'} title={base.disabled ? translate(base.label ?? '') : undefined}>
                <ItemLead icon={base.icon} checked={base.checked} />
                <span className="ctx-label">{translate(base.label ?? '')}</span>
                <span className="ctx-arrow">▸</span>
              </div>
              <SubMenu items={sub.items} widthPx={sub.widthPx ?? 288} requestClose={requestClose} />
            </div>
          )
        }
        if ((item as CtxMenuCheckboxItem).type === 'checkbox') {
          const cb = item as CtxMenuCheckboxItem
          return (
            <div key={i} className={cls} onClick={() => run(cb)}>
              <span className="ctx-check">{cb.checked ? '✓' : ''}</span>
              <ItemLead icon={cb.icon} />
              <span className="ctx-label">{translate(cb.label ?? '')}</span>
              {cb.shortcut ? <span className="ctx-shortcut">{cb.shortcut}</span> : null}
            </div>
          )
        }
        return (
          <div key={i} className={cls} onClick={() => run(base)}>
            <ItemLead icon={base.icon} checked={base.checked} />
            <span className="ctx-label">{translate(base.label ?? '')}</span>
            {base.shortcut ? <span className="ctx-shortcut">{base.shortcut}</span> : null}
          </div>
        )
      })}
    </>
  )
}

/** Leading slot: 12px round color swatch or a plain check for non-checkbox items. */
function ItemLead({ icon, checked }: { icon?: CtxIcon; checked?: boolean }): React.JSX.Element {
  if (isSwatchIcon(icon)) {
    return <span className="ctx-swatch" style={{ background: icon.color, borderColor: icon.ring }} />
  }
  if (icon) return <span className="ctx-icon">{icon}</span>
  return <span className="ctx-check">{checked ? '✓' : ''}</span>
}

/** Tag an object as a color swatch (used by the Highlight submenu). */
export function swatchIcon(color: string, ring?: string): SwatchIcon {
  return { swatch: true, color, ring: ring ?? 'rgba(0,0,0,0.12)' }
}

function isSwatchIcon(icon: CtxIcon | undefined): icon is SwatchIcon {
  return !!icon && typeof icon === 'object' && (icon as SwatchIcon).swatch === true
}

/** Hover-open submenu content; flips to the left when it would overflow. */
function SubMenu({
  items,
  widthPx,
  requestClose
}: {
  items: CtxMenuEntry[]
  widthPx: number
  requestClose(): void
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [flip, setFlip] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (r.right > window.innerWidth - 4) setFlip(true)
  }, [])
  return (
    <div className={'ctx-menu ctx-sub' + (flip ? ' flip-left' : '')} ref={ref} style={{ width: widthPx }}>
      <MenuList items={items} requestClose={requestClose} />
    </div>
  )
}
