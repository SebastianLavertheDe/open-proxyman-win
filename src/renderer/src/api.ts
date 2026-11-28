import type { ProxyApi } from '@shared/proxy-api'
export type { ProxyApi, ClientEntry, CertificateInfo } from '@shared/proxy-api'
export type { SSLProxyRule, Rules, AppSettings, TrafficRow, EngineStatus, Transaction, PendingBreakpoint } from '@shared/protocol'

export const api: ProxyApi = (window as unknown as { proxy: ProxyApi }).proxy
