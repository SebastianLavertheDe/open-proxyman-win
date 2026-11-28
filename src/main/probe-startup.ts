// Startup lifecycle probe — runs UNDER ELECTRON (`npx electron out/main/probe.js`,
// built as a second main entry) and exercises the REAL production path:
// EngineHost -> engine bundle (utilityProcess) -> startEngineWithLifecycle.
//
//   PROBE_SCENARIO=start-failure  occupy the port first: start must return
//                                 {ok:false} WITHOUT any system-proxy takeover,
//                                 and the engine process must stay alive so a
//                                 retry on a free port succeeds
//   PROBE_SCENARIO=exit-restore   successful start + takeover (spy), then the
//                                 engine process is killed: the lifecycle must
//                                 run the restore
//
// Both scenarios use a SystemProxyLike SPY — no real registry writes. Verdict
// is printed as the last JSON line on stdout; exit code 1 on failure.
import { app } from 'electron'
import * as net from 'node:net'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { EngineHost } from './engine-host'
import { startEngineWithLifecycle, wireEngineExitRestore, type SystemProxyLike } from './engine-lifecycle'

const spyProxy = (): SystemProxyLike & { overrideCalls: number; restoreCalls: number; overridePorts: number[] } => {
  const state = { overridden: false, overrideCalls: 0, restoreCalls: 0 }
  const proxy = {
    get isOverridden(): boolean {
      return state.overridden
    },
    overrideCalls: 0,
    restoreCalls: 0,
    overridePorts: [] as number[],
    async override(_host: string, port: number): Promise<boolean> {
      proxy.overrideCalls++
      proxy.overridePorts.push(port)
      state.overridden = true
      return true
    },
    async restore(): Promise<void> {
      proxy.restoreCalls++
      state.overridden = false
    }
  }
  return proxy
}

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
    s.on('error', reject)
  })

const waitFor = async (pred: () => boolean, timeoutMs: number, what: string): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

async function runScenario(scenario: string): Promise<string[]> {
  const failures: string[] = []
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-probe-'))
  const engine = new EngineHost((channel) => {
    if (channel === 'engine-exit') console.log('[probe] engine-exit')
  }, () => dataDir)
  const proxy = spyProxy()
  const deps = {
    engine,
    systemProxy: proxy,
    getSettings: () => ({ listenPort: 9090, listenHost: '127.0.0.1', autoOverrideSystemProxy: true }),
    dataDir: () => dataDir,
    // hermetic: the spy is the only "system proxy". start-failure asserts ZERO
    // takeover calls; exit-restore exercises the takeover->restore cycle.
    noSystemProxy: scenario === 'start-failure'
  }
  wireEngineExitRestore(deps)

  if (scenario === 'start-failure') {
    // occupy a port, then ask the engine to bind it
    const blocker = net.createServer()
    const port = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as net.AddressInfo).port))
    })
    const r = await startEngineWithLifecycle(deps, { port, host: '127.0.0.1', overrideSystemProxy: true })
    if (r.ok) failures.push('start unexpectedly succeeded on an occupied port')
    if (r.overridden) failures.push('system proxy was overridden despite the failed start')
    if (proxy.overrideCalls !== 0) failures.push(`override called ${proxy.overrideCalls}x on a failed start`)
    blocker.close()
    // the failure must NOT have crashed the engine process: a retry on a free
    // port succeeds (the old fire-and-forget start exited the process with 1)
    const retry = await startEngineWithLifecycle(deps, { port: await getFreePort(), host: '127.0.0.1', overrideSystemProxy: false })
    if (!retry.ok) failures.push(`retry after failed start did not succeed: ${retry.error ?? '?'}`)
    if (proxy.overrideCalls !== 0) failures.push(`retry touched the proxy unexpectedly (${proxy.overrideCalls}x)`)
  } else if (scenario === 'exit-restore' || scenario === 'exit-restore-twice') {
    const cycles = scenario === 'exit-restore-twice' ? 2 : 1
    for (let cycle = 1; cycle <= cycles; cycle++) {
      const started = await startEngineWithLifecycle(deps, { port: await getFreePort(), host: '127.0.0.1', overrideSystemProxy: true })
      if (!started.ok) failures.push(`start failed in cycle ${cycle}: ${started.error ?? '?'}`)
      if (!started.overridden) failures.push(`takeover missing in cycle ${cycle}`)
      engine.kill()
      await waitFor(() => proxy.restoreCalls === cycle, 5000, `engine-exit restore ${cycle}`)
      if (proxy.isOverridden) failures.push(`proxy still overridden after cycle ${cycle}`)
    }
  } else if (scenario === 'port-change') {
    const firstPort = await getFreePort()
    const secondPort = await getFreePort()
    const first = await startEngineWithLifecycle(deps, { port: firstPort, host: '127.0.0.1', overrideSystemProxy: false })
    if (!first.ok) failures.push('first start failed')
    await engine.request({ type: 'stop' })
    const second = await startEngineWithLifecycle(deps, { port: secondPort, host: '127.0.0.1', overrideSystemProxy: true })
    if (!second.ok) failures.push('restart on changed port failed')
    const accepts = (port: number): Promise<boolean> => new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port })
      socket.once('connect', () => { socket.destroy(); resolve(true) })
      socket.once('error', () => resolve(false))
    })
    if (!await accepts(secondPort)) failures.push('new port does not accept connections')
    if (await accepts(firstPort)) failures.push('old port is still listening')
    if (proxy.overridePorts.at(-1) !== secondPort) failures.push('system proxy points to a different port')
    await engine.request({ type: 'stop' })
    await proxy.restore()
    const starts = await Promise.all([
      startEngineWithLifecycle(deps, { port: secondPort, host: '127.0.0.1', overrideSystemProxy: false }),
      startEngineWithLifecycle(deps, { port: secondPort, host: '127.0.0.1', overrideSystemProxy: false })
    ])
    if (starts.some((result) => !result.ok)) failures.push('concurrent starts did not share the listener startup')
    const refused = await startEngineWithLifecycle(deps, { port: firstPort, host: '127.0.0.1', overrideSystemProxy: true })
    if (refused.ok) failures.push('changing an active listener must require stopping it first')
    if (proxy.overrideCalls !== 1) failures.push('refused reconfiguration changed the system proxy')
    await engine.request({ type: 'stop' })
  } else {
    failures.push(`unknown PROBE_SCENARIO: ${scenario}`)
  }

  engine.kill()
  return failures
}

app.whenReady().then(() => {
  const scenario = process.env.PROBE_SCENARIO ?? 'start-failure'
  runScenario(scenario)
    .then((failures) => {
      console.log(
        JSON.stringify({
          probe: 'startup-rollback',
          scenario,
          ok: failures.length === 0,
          failures
        })
      )
      app.exit(failures.length === 0 ? 0 : 1)
    })
    .catch((err: Error) => {
      console.log(JSON.stringify({ probe: 'startup-rollback', scenario, ok: false, failures: [err.message] }))
      app.exit(2)
    })
})
