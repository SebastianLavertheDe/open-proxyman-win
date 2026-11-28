/* =====================================================================
   icons.tsx — shared inline SVG icon library (no dependency).
   16-20px stroke line icons in the SF Symbols style used by Proxyman
   Windows v26.3.0 (upstream names noted per icon). All icons inherit
   `currentColor` and accept `size` (px) + `className`.

   Export list (consumed by SystemBar / BottomNavBar / later agents):
     Record state : IconPauseFill, IconPlayFill
     System bar   : IconSquareAndPencil, IconTrash, IconCommandSquare,
                    IconSplitView, IconPanelLeft, IconPanelBottom,
                    IconPanelRight, IconGear, IconXMarkCircleFill
     Bottom bar   : IconMapLocal, IconMapRemote, IconReverseProxy,
                    IconAllowList, IconBlockList, IconNetworkConditions,
                    IconScripting, IconTLSKeyLog, IconExternalProxy,
                    IconCustomCertificates, IconBreakpoint, IconNoCaching,
                    IconSocksProxy, IconGlobeChecked
   ===================================================================== */
import type { CSSProperties } from 'react'

export interface IconProps {
  size?: number
  className?: string
  style?: CSSProperties
}

function Svg({
  size = 16,
  className,
  style,
  viewBox = '0 0 16 16',
  children,
  label
}: IconProps & { viewBox?: string; children: React.ReactNode; label?: string }): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox={viewBox}
      className={className}
      style={style}
      fill="none"
      role={label ? 'img' : 'presentation'}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {children}
    </svg>
  )
}

const S = { stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const

/* ---------------- record state (PAUSE_FILL / PLAY_FILL) ---------------- */

export function IconPauseFill(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <rect x="4" y="2.8" width="2.7" height="10.4" rx="1" fill="currentColor" />
      <rect x="9.3" y="2.8" width="2.7" height="10.4" rx="1" fill="currentColor" />
    </Svg>
  )
}

export function IconPlayFill(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M4.6 2.9v10.2c0 .5.55.8 1 .55l8-5.1a.65.65 0 0 0 0-1.1l-8-5.1a.65.65 0 0 0-1 .55z" fill="currentColor" />
    </Svg>
  )
}

/* ---------------- system bar (left / right columns) ---------------- */

/** SQUARE_AND_PENCIL — box with an overlapping pencil. */
export function IconSquareAndPencil(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M8.6 3.1H4.2A2.2 2.2 0 0 0 2 5.3v6.5a2.2 2.2 0 0 0 2.2 2.2h6.5a2.2 2.2 0 0 0 2.2-2.2V7.4" {...S} />
      <path d="M13.4 2.2l1.4 1.4c.4.4.4 1 0 1.4l-5.5 5.5-2.6.7.7-2.6 5.5-5.5c.4-.4 1-.4 1.4 0z" {...S} />
    </Svg>
  )
}

/** TRASH — session clear. */
export function IconTrash(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M2.8 4.4h10.4M6.4 4.4V3.1c0-.4.3-.7.7-.7h1.8c.4 0 .7.3.7.7v1.3" {...S} />
      <path d="M4.3 4.4l.5 8.1c0 .4.4.8.8.8h4.8c.4 0 .8-.4.8-.8l.5-8.1" {...S} />
      <path d="M6.6 6.6v4.5M9.4 6.6v4.5" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** COMMAND_SQUARE — rounded square with the ⌘ glyph. */
export function IconCommandSquare(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <rect x="1.8" y="1.8" width="12.4" height="12.4" rx="3" {...S} />
      <rect x="6.2" y="6.2" width="3.6" height="3.6" rx="0.6" {...S} strokeWidth={1.1} />
      <circle cx="5.9" cy="5.9" r="1.5" {...S} strokeWidth={1.1} />
      <circle cx="10.1" cy="5.9" r="1.5" {...S} strokeWidth={1.1} />
      <circle cx="5.9" cy="10.1" r="1.5" {...S} strokeWidth={1.1} />
      <circle cx="10.1" cy="10.1" r="1.5" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Split View toggle — 20x20 rounded rect + center vertical divider. */
export function IconSplitView(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props} viewBox="0 0 20 20">
      <rect x="1.5" y="3.5" width="17" height="13" rx="2.5" {...S} />
      <path d="M10 3.5v13" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** RECTANGLE_LEADINGTHIRD_INSET_FILLED — panel-left toggle (mirrored trailing-third). */
export function IconPanelLeft(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props} viewBox="0 0 20 20">
      <rect x="1.5" y="3.5" width="17" height="13" rx="2.5" {...S} />
      <rect x="3.3" y="5.3" width="4" height="9.4" rx="1" fill="currentColor" stroke="none" />
    </Svg>
  )
}

/** RECTANGLE_BOTTOMTHIRD_INSET_FILLED — bottom window toggle. */
export function IconPanelBottom(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props} viewBox="0 0 20 20">
      <rect x="1.5" y="3.5" width="17" height="13" rx="2.5" {...S} />
      <rect x="3.3" y="10.9" width="13.4" height="3.8" rx="1" fill="currentColor" stroke="none" />
    </Svg>
  )
}

/** RECTANGLE_TRAILINGTHIRD_INSET_FILLED — right window toggle. */
export function IconPanelRight(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props} viewBox="0 0 20 20">
      <rect x="1.5" y="3.5" width="17" height="13" rx="2.5" {...S} />
      <rect x="12.7" y="5.3" width="4" height="9.4" rx="1" fill="currentColor" stroke="none" />
    </Svg>
  )
}

/** Settings gear. */
export function IconGear(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="2.2" {...S} />
      <path
        d="M8 1.6v1.9M8 12.5v1.9M1.6 8h1.9M12.5 8h1.9M3.5 3.5l1.35 1.35M11.15 11.15l1.35 1.35M12.5 3.5l-1.35 1.35M4.85 11.15L3.5 12.5"
        {...S}
      />
    </Svg>
  )
}

/** XMARK_CIRCLE_FILL — invalid certificate badge. */
export function IconXMarkCircleFill(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="6.4" fill="currentColor" />
      <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" stroke="#fff" strokeWidth="1.4" strokeLinecap="round" />
    </Svg>
  )
}

/* ---------------- bottom navigation bar tool icons ---------------- */

/** Map Local — folder with a down arrow (response from local file). */
export function IconMapLocal(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.9l1.4 1.8h4.9A1.4 1.4 0 0 1 14 6.2v5.4a1.4 1.4 0 0 1-1.4 1.4H3.4A1.4 1.4 0 0 1 2 11.6z" {...S} />
      <path d="M8 5.9v3.7M6.5 8.1L8 9.6l1.5-1.5" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Map Remote — globe with an up-right arrow. */
export function IconMapRemote(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="6.6" cy="9.4" r="4.6" {...S} />
      <path d="M2.4 8h8.4M2.6 11h8M6.6 4.8c-2.6 2.8-2.6 6.4 0 9.2 2.6-2.8 2.6-6.4 0-9.2z" {...S} strokeWidth={1} />
      <path d="M11.2 4.8h3v3M14 4.6L9.9 8.7" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Reverse Proxy — two opposing arrows between rails. */
export function IconReverseProxy(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M2.2 5.4h8.4M10.6 5.4L8.7 3.5M10.6 5.4L8.7 7.3" {...S} strokeWidth={1.1} />
      <path d="M13.8 10.6H5.4M5.4 10.6l1.9-1.9M5.4 10.6l1.9 1.9" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Allow List — shield with a check. */
export function IconAllowList(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M8 1.9l5 1.9v3.8c0 3.2-2.1 5.5-5 6.5-2.9-1-5-3.3-5-6.5V3.8z" {...S} />
      <path d="M5.8 7.7l1.6 1.6 3-3" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Block List — shield with an X. */
export function IconBlockList(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M8 1.9l5 1.9v3.8c0 3.2-2.1 5.5-5 6.5-2.9-1-5-3.3-5-6.5V3.8z" {...S} />
      <path d="M6 6.2l4 3.6M10 6.2l-4 3.6" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Network Conditions — stopwatch (latency). */
export function IconNetworkConditions(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8.8" r="5.2" {...S} />
      <path d="M6.6 1.6h2.8M8 1.6v2M8 8.8l2.2-2.2" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Scripting — angle brackets with a slash. */
export function IconScripting(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M5.2 4.6L1.8 8l3.4 3.4M10.8 4.6L14.2 8l-3.4 3.4M9.2 3l-2.4 10" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** TLS Key Logging — key. */
export function IconTLSKeyLog(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="5.4" cy="10.6" r="3.2" {...S} />
      <path d="M7.6 8.4L13.4 2.6M11.2 4.8l1.7 1.7M9.4 6.6l1.4 1.4" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** External Proxying — box with an outgoing arrow. */
export function IconExternalProxy(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M6.4 4H3.4A1.4 1.4 0 0 0 2 5.4v7.2A1.4 1.4 0 0 0 3.4 14h7.2a1.4 1.4 0 0 0 1.4-1.4v-3" {...S} />
      <path d="M9.4 6.6L13.8 2.2M10.2 2h3.8v3.8" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Custom Certificates — certificate seal with ribbons. */
export function IconCustomCertificates(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="8" cy="6.4" r="3.6" {...S} />
      <path d="M5.6 9.3l-1 4.7 3.4-1.9 3.4 1.9-1-4.7" {...S} strokeWidth={1.1} />
      <path d="M6.6 6.4h2.8" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Breakpoint — pause bars inside a circle. */
export function IconBreakpoint(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="6.2" {...S} />
      <path d="M6.5 5.6v4.8M9.5 5.6v4.8" {...S} strokeWidth={1.3} />
    </Svg>
  )
}

/** No Caching — database cylinder with a slash. */
export function IconNoCaching(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <ellipse cx="8" cy="4" rx="5" ry="2" {...S} strokeWidth={1.1} />
      <path d="M3 4v8c0 1.1 2.2 2 5 2 .6 0 1.2-.03 1.8-.1M13 4v4" {...S} strokeWidth={1.1} />
      <path d="M2.4 13.6L13.6 2.4" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** SOCKS Proxy — socket/plug. */
export function IconSocksProxy(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M5.4 1.9v3M10.6 1.9v3" {...S} strokeWidth={1.1} />
      <path d="M2.8 6.4A1.4 1.4 0 0 1 4.2 5h7.6a1.4 1.4 0 0 1 1.4 1.4v3.2A4.4 4.4 0 0 1 8.8 14h-1.6a4.4 4.4 0 0 1-4.4-4.4z" {...S} />
      <path d="M6.4 8.6h3.2" {...S} strokeWidth={1.1} />
    </Svg>
  )
}

/** Proxy Overridden — globe with a check. */
export function IconGlobeChecked(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="8" cy="8" r="6.2" {...S} />
      <path d="M1.9 8h12.2M8 1.8c-3.4 3.6-3.4 8.8 0 12.4 3.4-3.6 3.4-8.8 0-12.4z" {...S} strokeWidth={1} />
      <path d="M5.8 8.6l1.6 1.6 3.2-3.2" {...S} strokeWidth={1.2} />
    </Svg>
  )
}
