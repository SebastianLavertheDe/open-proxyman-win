// Minimal i18n: string dictionaries (en/zh) + a tiny reactive hook.
// The zh translation falls back to ZH_MAP — Proxyman's official English→Chinese
// label map — so any English source string translates without registration.
import { useSyncExternalStore } from 'react'
import type { AppSettings } from '@shared/protocol'
import { ZH_MAP } from '@shared/i18nZh'
import { EXTRA_ZH } from '@shared/i18nExtraZh'

export type Language = 'en' | 'zh'

const DICT: Record<Language, Record<string, string>> = {
  en: {
    'toolbar.start': 'Start',
    'toolbar.stop': 'Stop',
    'toolbar.pause': 'Pause',
    'toolbar.resume': 'Resume',
    'toolbar.record': 'Recording',
    'toolbar.clear': 'Clear',
    'toolbar.settings': 'Settings',
    'tabs.all': 'All',
    'tabs.http': 'HTTP',
    'tabs.https': 'HTTPS',
    'tabs.websocket': 'WebSocket',
    'tabs.json': 'JSON',
    'tabs.form': 'Form',
    'tabs.xml': 'XML',
    'tabs.js': 'JS',
    'tabs.css': 'CSS',
    'tabs.graphql': 'GraphQL',
    'tabs.document': 'Document',
    'tabs.media': 'Media',
    'tabs.other': 'Other',
    'status.clear': 'Clear',
    'status.filter': 'Filter',
    'status.autoselect': 'Auto Select',
    'detail.overview': 'Overview',
    'detail.header': 'Header',
    'detail.query': 'Query',
    'detail.form': 'Form',
    'detail.multipart': 'Multipart',
    'detail.auth': 'Auth',
    'detail.setcookie': 'Set-Cookie',
    'detail.other': 'Other',
    'detail.cookies': 'Cookies',
    'detail.body': 'Body',
    'detail.timing': 'Timing',
    'detail.raw': 'Raw',
    'detail.ws': 'WebSocket',
    'detail.grpc': 'gRPC',
    'detail.sse': 'SSE',
    'detail.request': 'Request',
    'detail.response': 'Response',
    'detail.copy': 'Copy',
    'detail.save': 'Save…',
    'sidebar.apps': 'Apps',
    'sidebar.domains': 'Domains',
    'sidebar.pinned': 'Pinned',
    'sidebar.saved': 'Saved',
    'settings.title': 'Settings',
    'settings.general': 'General',
    'settings.language': 'Language',
    'settings.columns': 'Visible columns',
    'rules.rewrite': 'Rewrite',
    'rules.redirect': 'Redirect',
    'rules.abort': 'Abort',
    'rules.test': 'Test rules',
    'common.execute': 'Execute',
    'common.close': 'Close',
    'palette.title': 'Command Palette (type to filter, Enter to run)'
  },
  zh: {
    'toolbar.start': 'Start',
    'toolbar.stop': 'Stop',
    'toolbar.pause': 'Pause',
    'toolbar.resume': 'Resume',
    'toolbar.record': 'Recording',
    'toolbar.clear': 'Clear',
    'toolbar.settings': 'Settings',
    'tabs.all': 'All',
    'tabs.http': 'HTTP',
    'tabs.https': 'HTTPS',
    'tabs.websocket': 'WebSocket',
    'tabs.json': 'JSON',
    'tabs.form': 'Form',
    'tabs.xml': 'XML',
    'tabs.js': 'JS',
    'tabs.css': 'CSS',
    'tabs.graphql': 'GraphQL',
    'tabs.document': 'Document',
    'tabs.media': 'Media',
    'tabs.other': 'Other',
    'status.clear': 'Clear',
    'status.filter': 'Filter',
    'status.autoselect': 'Auto Select',
    'status.rows': 'rows',
    'status.selected': 'selected',
    'detail.overview': 'Overview',
    'detail.header': 'Header',
    'detail.query': 'Query',
    'detail.form': 'Form',
    'detail.multipart': 'Multipart',
    'detail.auth': 'Auth',
    'detail.setcookie': 'Set-Cookie',
    'detail.other': 'Other',
    'detail.cookies': 'Cookies',
    'detail.body': 'Body',
    'detail.timing': 'Timing',
    'detail.raw': 'Raw',
    'detail.ws': 'WebSocket',
    'detail.grpc': 'gRPC',
    'detail.sse': 'SSE',
    'detail.request': 'Request',
    'detail.response': 'Response',
    'detail.copy': 'Copy',
    'detail.save': 'Save…',
    'sidebar.apps': 'Apps',
    'sidebar.domains': 'Domains',
    'sidebar.pinned': 'Pinned',
    'sidebar.saved': 'Saved',
    'settings.title': 'Settings',
    'settings.general': 'General',
    'settings.language': 'Language',
    'settings.columns': 'Visible columns',
    'rules.rewrite': 'Rewrite',
    'rules.redirect': 'Redirect',
    'rules.abort': 'Abort',
    'rules.test': 'Test rules',
    'common.execute': 'Execute',
    'common.close': 'Close',
    'palette.title': 'Command Palette (type to filter, Enter to run)'
  }
}

let language: Language = 'en'
const listeners = new Set<() => void>()

// the legacy zh dict mirrors en; real translations come from ZH_MAP
DICT.zh = Object.fromEntries(Object.entries(DICT.en).map(([k, v]) => [k, ZH_MAP[v] ?? v])) as (typeof DICT)['zh']

/* ---- shell additions (TitleBar/MenuBar/ErrorBoundary) ----
   English source strings not present in ZH_MAP; registered here with
   explicit zh translations so t('...') localizes immediately. */
const SHELL_EN: string[] = [
  'HTTP Clients...',
  'Docker...',
  'React Native...',
  'Flutter...',
  'Python...',
  'Ruby...',
  'VPN...',
  'Proxyman for macOS...',
  'Proxyman for iOS...',
  'Twitter...',
  'Github...',
  'Proxyman could not display the interface',
  'Reload the interface to keep using the captured session.',
  'Reload UI',
  'Open Logs'
]
const SHELL_ZH: Record<string, string> = {
  'Search Settings':'搜索设置', 'Confirm':'确认', 'Save Filter':'保存过滤器', 'Sort Alphabetically':'按字母排序', 'Greater Than':'大于', 'Less Than':'小于', 'At Least':'大于等于', 'At Most':'小于等于',
  'Connection tunnel': '连接隧道',
  'This CONNECT entry describes the connection and has no response body.': '这条 CONNECT 记录表示连接隧道，本身没有响应正文。',
  'HTTPS requests are decrypted automatically. Their response bodies appear in the separate GET/POST entries.': 'HTTPS 请求会自动解密，响应正文显示在单独的 GET/POST 请求记录中。',
  'Waiting for response': '正在等待响应',
  'Captured response content will appear automatically.': '捕获到响应内容后会自动显示。',
  'Request failed': '请求失败',
  'No response was received.': '未收到响应。',
  'Response unavailable': '响应不可用',
  'No response body was saved for this request.': '这条请求没有保存响应正文。',
  'Edition: Free — all features': '版本：免费 · 全部功能',
  'All features are free. No subscription, license key or activation is required.': '全部功能免费使用，无需订阅、许可证密钥或激活。',
  "Note: This proxy setting only affects Proxyman's own connections, such as app updates.": '注意：此代理设置仅影响 Proxyman 自身的连接，例如应用更新。',
  'Filter (Show: Ctrl+F, Hide: ESC)': '过滤（显示：Ctrl+F，隐藏：ESC）',
  'Proxyman | Listening on': 'Proxyman | 正在监听',
  'No Selection': '未选择请求', 'Select a request to inspect its request and response.': '选择请求以查看请求和响应详情。',
  'Configure your app or device to use the proxy, then send a request.': '将应用或设备设为使用此代理，然后发送请求。', 'Reset Filters': '重置过滤器',
  'Allow incoming connection?': '允许传入连接？', 'A remote device is attempting to connect to Proxyman.': '远程设备正在尝试连接 Proxyman。',
  'Allow this device to connect and capture its traffic?': '允许此设备连接并捕获流量吗？',
  'Open as Split View': '以分栏视图打开', 'Share Online...': '在线分享...', 'Please wait...': '请稍候...', 'Reset': '重置',

  'HTTP Clients...': 'HTTP 客户端...',
  'Docker...': 'Docker...',
  'React Native...': 'React Native...',
  'Flutter...': 'Flutter...',
  'Python...': 'Python...',
  'Ruby...': 'Ruby...',
  'VPN...': 'VPN...',
  'Proxyman for macOS...': 'macOS 版 Proxyman...',
  'Proxyman for iOS...': 'iOS 版 Proxyman...',
  'Twitter...': 'Twitter...',
  'Github...': 'Github...',
  'Proxyman could not display the interface': 'Proxyman 无法显示界面',
  'Reload the interface to keep using the captured session.': '重新加载界面以继续使用捕获的会话。',
  'Reload UI': '重新加载界面',
  'Open Logs': '打开日志'
}
for (const key of SHELL_EN) {
  if (!(key in DICT.en)) (DICT.en as Record<string, string>)[key] = key
}
Object.assign(DICT.zh as unknown as Record<string, string>, SHELL_ZH)

export function setLanguage(lang: Language | undefined): void {
  const next = lang === 'zh' ? 'zh' : 'en'
  if (next === language) return
  language = next
  for (const l of listeners) l()
}

export function getLanguage(): Language {
  return language
}

/** Translate a key or English source string; falls back to the input. */
export function t(key: string, values?: Record<string, string | number>): string {
  const result = DICT[language][key] ?? (language === 'zh' ? EXTRA_ZH[key] ?? ZH_MAP[key] ?? key : key)
  return values ? result.replace(/\{(\w+)\}/g, (match, name: string) => Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match) : result
}

const snapshotCache: Record<Language, unknown> = { en: null, zh: null }

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Reactive translate hook: returns t() bound to the current language. */
export function useT(): typeof t {
  useSyncExternalStore(
    subscribe,
    () => {
      if (!snapshotCache[language]) snapshotCache[language] = { lang: language }
      return snapshotCache[language]
    },
    () => snapshotCache[language] ?? {}
  )
  return t
}

export function languageFromSettings(settings?: Partial<AppSettings>): Language {
  return settings?.language === 'zh' ? 'zh' : 'en'
}
