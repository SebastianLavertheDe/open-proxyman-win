import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { JsonHighlight } from '../../src/renderer/src/components/detail/JsonHighlight'
import { BodyView } from '../../src/renderer/src/components/detail/BodyView'
import { RulesWindow, type RulesTarget } from '../../src/renderer/src/components/rules/RulesWindow'
import { trafficStore, useTrafficSelector } from '../../src/renderer/src/store/traffic'
import { useSelectedDetail } from '../../src/renderer/src/hooks/useSelectedDetail'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const assert = (value: unknown, message: string): void => { if (!value) throw new Error(message) }

Object.assign(window, { runRendererChecks: async () => {
  const result: Record<string, unknown> = { runtime: navigator.userAgent }
  const element = document.getElementById('root')!
  const root = createRoot(element)
  const json = JSON.stringify(Array.from({ length: 10000 }, (_, i) => ({ id: i, name: 'synthetic item', value: 'x'.repeat(48) })))
  const samples: number[] = []
  for (let i = 0; i < 6; i++) {
    const start = performance.now()
    flushSync(() => root.render(<JsonHighlight key={i} text={json} />))
    if (i > 0) samples.push(performance.now() - start)
    await delay(30)
  }
  const spans = element.querySelectorAll('span').length
  assert(spans < 1000 && element.textContent!.includes('synthetic item'), 'large JSON must display a bounded preview')
  result.jsonHighlight = { inputBytes: json.length, spans, samplesMs: samples, metric: 'React synchronous commit, excluding later layout/paint' }

  const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL)
  let created = 0, revoked = 0
  URL.createObjectURL = (blob) => { created++; return create(blob) }
  URL.revokeObjectURL = (url) => { revoked++; revoke(url) }
  for (const kind of ['video', 'multipart']) {
    const before = { created, revoked }
    for (let i = 0; i < 10; i++) {
      const text = kind === 'video' ? 'synthetic video ' + i : '--abc\r\nContent-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nsynthetic ' + i + '\r\n--abc--\r\n'
      flushSync(() => root.render(<BodyView key={kind + i} body={btoa(text)} contentType={kind === 'video' ? 'video/mp4' : 'multipart/form-data; boundary=abc'} headers={[]} />))
      await delay(5)
    }
    flushSync(() => root.render(null))
    await delay(10)
    const counts = { mounts: 10, created: created - before.created, revoked: revoked - before.revoked }
    assert(counts.created === 10 && counts.revoked === 10, kind + ' Blob URLs must be released')
    result[kind + 'BlobURLs'] = counts
  }
  URL.createObjectURL = create
  URL.revokeObjectURL = revoke

  trafficStore.reset()
  const transaction = { id: 'fixture', seq: 1, state: 'active' as const, startedAt: 1, request: { method: 'GET', path: '/', host: 'fixture.invalid', scheme: 'http' as const, httpVersion: '1.1', headers: [], bodySize: 0 } }
  const renders = { rows: 0, detail: 0, selection: 0 }
  function Rows(): React.JSX.Element { useTrafficSelector((s) => s.rows); renders.rows++; return <div /> }
  function Detail(): React.JSX.Element { useTrafficSelector((s) => s.detail); renders.detail++; return <div /> }
  function Selection(): React.JSX.Element { useTrafficSelector((s) => s.selectedId); renders.selection++; return <div /> }
  function Reader(): null { useSelectedDetail(); return null }
  flushSync(() => root.render(<><Rows /><Detail /><Selection /><Reader /></>))
  const baseline = { ...renders }
  for (let i = 0; i < 100; i++) flushSync(() => trafficStore.setDetail({ ...transaction, duration: i }))
  assert(renders.rows === baseline.rows && renders.selection === baseline.selection, 'detail notifications must not rerender row/selection consumers')
  result.detailIsolation = { mutations: 100, rowRenders: renders.rows - baseline.rows, selectionRenders: renders.selection - baseline.selection }
  let calls = 0, inFlight = 0, peakInFlight = 0
  const readTimes: number[] = []
  Object.assign(window.proxy, { engineGetDetailUpdate: async () => {
    readTimes.push(performance.now())
    calls++; inFlight++; peakInFlight = Math.max(peakInFlight, inFlight)
    await delay(40)
    inFlight--
    return { version: calls, transaction }
  } })
  trafficStore.applyRows([transaction])
  await delay(70)
  flushSync(() => trafficStore.select(transaction.id))
  for (let i = 0; i < 20; i++) {
    trafficStore.applyRows([{ ...transaction, request: { ...transaction.request, bodySize: i } }])
    await delay(60)
  }
  assert(peakInFlight === 1 && readTimes.every((at, i) => i === 0 || at - readTimes[i - 1] >= 750), 'selected streaming detail must be paced and single-flight')
  result.selectedDetail = { rowBatches: 20, calls, peakInFlight }
  flushSync(() => root.render(null))
  trafficStore.reset()

  const rules = { sslProxying: [], sslProxyingWildcard: false, sslBypassHosts: [], bypassHosts: [], mapLocal: [], mapRemote: [], blockAllow: [], noCache: [], dnsOverride: [], reverseProxy: [], latency: [], externalProxy: { enabled: false, host: '', port: 0, protocol: 'http' as const }, clientTLSIdentities: [], breakpoints: [], scripts: [], rewrite: [], redirect: [], abort: [] }
  const targets: RulesTarget[] = ['all', 'sslProxyingList', 'mapLocal', 'mapRemote', 'blockList', 'allowList', 'noCaching', 'breakpoint', 'networkConditions', 'dnsOverride', 'reverseProxy', 'externalProxy', 'rewrite', 'redirect', 'abort', 'clientTLS']
  for (const target of targets) {
    flushSync(() => root.render(<RulesWindow key={target} target={target} rules={rules} onPatch={() => undefined} onClose={() => undefined} />))
    assert(element.textContent!.includes('Test rules'), 'rule editor failed to mount: ' + target + ': ' + element.textContent?.slice(0, 500))
  }
  result.ruleEditorsMounted = targets.length
  root.unmount()
  return result
} })
