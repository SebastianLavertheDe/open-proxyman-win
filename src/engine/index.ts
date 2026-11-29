// Engine entry: runs inside an Electron utilityProcess, hosts the proxy server.
import { configurePacResolver } from './pac-resolver'
import { ProxyServer } from './proxy-server'
import type { AppSettings, EngineStatus, Rules, TrafficRow, Transaction, PendingBreakpoint, HeaderEntry } from '@shared/protocol'
import { totalmem } from 'node:os'

interface ParentPort {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

const parentPort: ParentPort | undefined = (process as unknown as { parentPort?: ParentPort }).parentPort

export interface EngineCommand {
  type: string
  [key: string]: unknown
}

let pacSequence = 0
const pacPending = new Map<number, { resolve(value: string): void; reject(error: Error): void }>()
configurePacResolver((pacUrl, url) => new Promise((resolve, reject) => {
  const id = ++pacSequence
  const timer = setTimeout(() => { pacPending.delete(id); reject(new Error('PAC resolution timed out')) }, 15000)
  pacPending.set(id, { resolve(value) { clearTimeout(timer); resolve(value) }, reject(error) { clearTimeout(timer); reject(error) } })
  post({ type: 'pacRequest', id, pacUrl, url })
}))
const composeControllers = new Map<string, AbortController>()
let server: ProxyServer | null = null
let preferences: Partial<AppSettings> = {}
const cleanupTimer = setInterval(() => {
  if (preferences.autoCleanupMemory !== false && process.memoryUsage().rss > Math.max(256 * 1048576, Math.min(1024 * 1048576, totalmem() / 4))) (() => { const count = server?.getCapture().cleanupCompleted() ?? 0; if (count) post({ type: 'cleanup', count }) })()
}, 5000)
cleanupTimer.unref()

function post(message: unknown): void {
  parentPort?.postMessage(message)
}

function sendStatus(s: EngineStatus): void {
  post({ type: 'status', status: s })
}

function startEngine(init: { port: number; host: string; dataDir: string }): void {
  server = new ProxyServer({ port: init.port, host: init.host, dataDir: init.dataDir }, sendStatus)
  server.on('rows', (rows: TrafficRow[]) => post({ type: 'rows', rows }))
  server.on('removed', (ids: string[]) => post({ type: 'removed', ids }))
  server.on('reset', () => post({ type: 'reset' }))
  server.on('breakpoint', (p: PendingBreakpoint) => post({ type: 'breakpoint', pending: p }))
  server.on('log', (l: { level: string; message: string }) => post({ type: 'log', log: l }))
  server.on('scriptLog', (l: { level: string; script: string; text: string; at: number }) => post({ type: 'scriptLog', log: l }))
  server.on('accessControlPrompt', (p: { id: number; ip: string }) => post({ type: 'accessControlPrompt', id: p.id, ip: p.ip }))
  const { caPem } = server.initialize()
  post({ type: 'ready', caPem })
}

export function handleMessage(data: unknown): void {
  const msg = data as EngineCommand
  const store = server?.getCapture()
  const patch = (id: string, p: Partial<Transaction>): void => {
    store?.update(id, p)
  }
  switch (msg?.type) {
    case 'listFlows': {
      const transactions = (store?.list() ?? []).map(t=>({...t,request:{...t.request,body:undefined},response:t.response?{...t.response,body:undefined}:undefined,wsMessageCount:t.wsFrames?.length,wsFrames:undefined,grpcMessages:undefined}))
      post({type:'listFlowsResult',requestId:msg.requestId,transactions});break
    }
    case 'closeWebSocket': post({type:'closeWebSocketResult',requestId:msg.requestId,result:{closed:server?.closeWebSocket(String(msg.id)) ?? false}});break
    case 'pacResolved': {
      const pending = pacPending.get(Number(msg.id)); pacPending.delete(Number(msg.id))
      if (msg.error) pending?.reject(new Error(String(msg.error))); else pending?.resolve(String(msg.result ?? ''))
      break
    }
    case 'composeCancel':
      composeControllers.get(String(msg.composeId))?.abort(new Error('Request stopped'))
      break
    case 'regenerateCertificate': {
      try {
        const pem = server?.regenerateCertificate()
        post({ type: 'regenerateCertificateResult', requestId: msg.requestId, result: { pem } })
      } catch (err) {
        post({ type: 'regenerateCertificateResult', requestId: msg.requestId, result: { error: String(err) } })
      }
      break
    }
    case 'init':
      startEngine(msg as never)
      break
    case 'scriptResetState':
      void Promise.resolve().then(() => { if(!server) throw Error('Engine is not initialized'); return server.resetScriptState() }).then(() => post({ type: 'scriptResetStateResult', requestId: msg.requestId, result: { ok: true } })).catch(error => post({ type:'scriptResetStateResult',requestId:msg.requestId,result:{ok:false,error:String(error)} }))
      break
    case 'start':
      // Awaitable start: a bind failure (port already taken) must reach the
      // host as a RESULT — the old fire-and-forget start crashed the engine
      // process with an unhandled rejection while main had already taken over
      // the system proxy.
      void Promise.resolve(server?.start({
        port: typeof msg.port === 'number' ? msg.port : undefined,
        host: typeof msg.host === 'string' ? msg.host : undefined
      }))
        .then(() => post({ type: 'startResult', requestId: msg.requestId, result: { ok: true, port: server?.listenerPort } }))
        .catch((err: Error) => post({ type: 'startResult', requestId: msg.requestId, result: { ok: false, error: err.message } }))
      break
    case 'stop':
      void Promise.resolve(server?.stop())
        .then(() => post({ type: 'stopResult', requestId: msg.requestId, result: { ok: true } }))
        .catch((err: Error) => post({ type: 'stopResult', requestId: msg.requestId, result: { ok: false, error: err.message } }))
      break
    case 'recording':
      server?.setRecording(msg.on as boolean)
      break
    case 'clear':
      store?.clear(msg.keepComments as boolean)
      break
    case 'rules':
      server?.setRules(msg.rules)
      break
    case 'accessControlPromptResponse': {
      server?.resolveAccessControl(Number(msg.id), msg.allow === true)
      break
    }
    case 'customCerts': {
      server?.setCustomCertificates(msg.payload as { root?: { certPem: string; keyPem: string } | null; hostCerts?: { host: string; port: number; certPem: string; keyPem: string }[] })
      break
    }
    case 'breakpointResolve': {
      server
        ?.getBreakpoints()
        .resolve(msg.pendingId as string, (msg.action as 'drop' | 'execute' | 'refuse') ?? 'drop', {
          headers: msg.headers as HeaderEntry[] | undefined,
          body: typeof msg.body === 'string' ? Buffer.from(msg.body, 'base64') : undefined,
          status: msg.status as number | undefined,
          statusMessage: msg.statusMessage as string | undefined,
          url: typeof msg.url === 'string' && msg.url ? msg.url : undefined,
          method: typeof msg.method === 'string' && msg.method ? msg.method : undefined,
          statusCode: typeof msg.statusCode === 'number' ? msg.statusCode : msg.status as number | undefined
        })
      break
    }
    case 'systemProxy':
      if (server) {
        server.systemProxyOverridden = msg.overridden === true
        server.refreshStatus()
      }
      break
    case 'settings': {
      // Apply capture/tool preferences and the independent listener toggles.
      const s = msg.settings as Partial<AppSettings> | undefined
      if (s && typeof s === 'object') {
        preferences = s
        server?.setPreferences(s)
        server?.setTlsKeyLog({ enabled: s.tlsKeyLogEnabled === true, filePath: s.tlsKeyLogPath })
        void server?.setSocks({ enabled: s.socksEnabled === true, port: Number(s.socksPort) || 8889, autoSelect: s.socksAutoSelectPort === true }).catch(error => post({ type: 'log', level: 'error', message: `SOCKS listener failed: ${String(error)}` }))
      }
      break
    }
    case 'tlsKeylog':
      server?.setTlsKeyLog({
        enabled: msg.enabled === true,
        filePath: typeof msg.filePath === 'string' ? msg.filePath : undefined
      })
      break
    case 'pacEnabled':
      server?.setPacEnabled(msg.enabled === true)
      break
    case 'getDetail': {
      if (msg.fullBodies === true || msg.fullBodies === 'request') {
        void Promise.resolve(store?.getDetailForExport(msg.id as string, msg.fullBodies === 'request' ? 'request' : undefined)).then((transaction) => post({ type: 'detail', requestId: msg.requestId, transaction: transaction ?? null })).catch((error) => post({ type: 'detail', requestId: msg.requestId, transaction: null, error: String(error) }))
      } else post({ type: 'detail', requestId: msg.requestId, transaction: store?.getDetail(msg.id as string) ?? null })
      break
    }
    case 'getDetailUpdate': {
      const id = String(msg.id)
      const version = store?.detailVersion(id) ?? 0
      const update = version === msg.version ? { version } : { version, transaction: store?.getDetail(id) ?? null }
      post({ type: 'detailUpdate', requestId: msg.requestId, update })
      break
    }
    case 'filterSearch': {
      const clauses = (msg.clauses as { field: string; op: string; value: string }[]) ?? []
      // async search yields to the event loop between transactions so big
      // scans don't stall proxied traffic; the reply stays request-correlated
      void Promise.resolve(store?.filterSearch(clauses) ?? [])
        .then((results) => {
          post({ type: 'filterSearchResult', requestId: msg.requestId, results })
        })
        .catch((error) => {
          post({ type: 'filterSearchResult', requestId: msg.requestId, results: [], error: String(error) })
        })
      break
    }
    case 'exportLogFlows': {
      // CLI export-log: transactions, optionally filtered host:port + seq cursor
      const domains = (msg.domains as string[] | undefined) ?? []
      const since = Number(msg.since) || 0
      let flows = store?.list() ?? []
      if (domains.length > 0) {
        flows = flows.filter((t) => {
          const host = t.request.host.toLowerCase()
          const hostPort = `${host}:${t.request.port}`
          return domains.some((d) => {
            const dd = d.toLowerCase()
            return dd === hostPort || dd === host || (!dd.includes(':') && host === dd)
          })
        })
      }
      if (since > 0) flows = flows.filter((t) => t.seq > since)
      void (async () => {
        const transactions: Transaction[] = []
        for (const flow of flows) { const complete = await store?.getDetailForExport(flow.id); if (complete) transactions.push(complete) }
        post({ type: 'exportLogFlowsResult', requestId: msg.requestId, transactions })
      })().catch((error) => post({ type: 'exportLogFlowsResult', requestId: msg.requestId, transactions: [], error: String(error) }))
      break
    }
    case 'compose': {
      const controller = new AbortController()
      const composeId = String(msg.composeId ?? msg.requestId)
      composeControllers.set(composeId, controller)
      void server
        ?.getRelay()
        .executeStandalone({
          method: msg.method as string,
          url: msg.url as string,
          headers: msg.headers as { name: string; value: string }[],
          body: msg.body as string | undefined,
          bodyBase64: msg.bodyBase64 as string | undefined,
          useProxy: false,
          signal: controller.signal,
          followRedirects: msg.followRedirects === true,
          timeoutMs: typeof msg.timeoutMs === 'number' ? msg.timeoutMs : (preferences.requestTimeoutSeconds ?? 30) * 1000
        })
        .then((r) => post({ type: 'composeResult', requestId: msg.requestId, transaction: r.transaction }))
        .catch((error) => post({ type: 'composeResult', requestId: msg.requestId, transaction: { id:'compose-failed-'+composeId,seq:0,startedAt:Date.now(),error:String(error),state:'failure',request:{method:String(msg.method ?? 'GET'),scheme:'unknown',host:'',path:String(msg.url ?? ''),httpVersion:'1.1',headers:Array.isArray(msg.headers)?msg.headers:[],bodySize:0} } }))
        .finally(() => composeControllers.delete(composeId))
      break
    }
    case 'repeat': {
      const source = store?.get(msg.id as string)
      const times = (msg.times as number) ?? 1
      const intervalMs = typeof msg.intervalMs === 'number' ? Math.max(0, msg.intervalMs) : 0
      const concurrency = typeof msg.concurrency === 'number' && msg.concurrency > 0 ? Math.floor(msg.concurrency) : 1
      if (source) {
        // mark the source transaction as repeated (tools badge)
        store?.update(msg.id as string, {
          tools: { ...(store.get(msg.id as string)?.tools ?? { breakpoint: false, scripted: false, blocked: false, repeated: false }), repeated: true }
        })
        void (async (): Promise<void> => {
          const t = await store?.getDetailForExport(msg.id as string, 'request')
          if (!t) return
          if (t.request.bodyStorage && !t.request.bodyStorage.complete) throw Error('Cannot repeat an incomplete captured request')
          for (let batch = 0; batch < times; batch += concurrency) {
            if (batch > 0 && intervalMs > 0) await new Promise((r) => setTimeout(r, intervalMs))
            const group = []
            for (let i = batch; i < Math.min(batch + concurrency, times); i++) {
              group.push(
                server
                  ?.getRelay()
                  .executeStandalone({
                    method: t.request.method,
                    url: `${t.request.scheme}://${t.request.host}${t.request.port ? ':' + t.request.port : ''}${t.request.path}`,
                    headers: t.request.headers,
                    bodyBase64: t.request.body,
                    useProxy: false
                  })
              )
            }
            await Promise.all(group.map((p) => p?.catch(() => undefined)))
          }
        })().catch(error => store?.appendNote(msg.id as string, `Repeat failed: ${String(error)}`))
      }
      break
    }
    case 'delete': {
      store?.remove(msg.id as string)
      break
    }
    case 'dnsFlush': {
      server?.flushDns()
      break
    }
    case 'addComment':
      patch(msg.id as string, { comment: msg.comment as string | undefined })
      break
    case 'setHighlight':
      patch(msg.id as string, { highlight: msg.color as number | undefined })
      break
    case 'setStrike':
      patch(msg.id as string, { strike: msg.strike as boolean })
      break
    case 'setPinned':
      patch(msg.id as string, { pinned: msg.pinned as boolean })
      break
    case 'setSaved':
      patch(msg.id as string, { saved: msg.saved as boolean })
      break
    default:
      post({ type: 'log', log: { level: 'warn', message: `unknown engine command: ${JSON.stringify(msg).slice(0, 120)}` } })
  }
}

if (parentPort) {
  parentPort.on('message', (event) => handleMessage(event.data))
} else {
  console.log('[engine] standalone mode (no parentPort)')
}
