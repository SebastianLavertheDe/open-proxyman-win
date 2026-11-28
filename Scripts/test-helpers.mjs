// Shared helpers for Scripts/test_*.mjs suites.
// Goals:
//   (a) no fixed TCP ports — every listener binds an OS-assigned ephemeral port;
//   (b) no sleep-based sync — poll observable conditions instead.
// Everything here is assertion-neutral: suites keep their own check() counters.
import net from 'node:net'

/** Plain timeout promise (kept for the few genuinely unobservable waits). */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Bind a TCP server to an OS-assigned ephemeral port.
 * Resolves with the actual port once listening; the caller should read URLs
 * from this value instead of a fixed constant.
 */
export function listenOnRandomPort(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    server.once('error', onError)
    server.listen(0, host, () => {
      server.off('error', onError)
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })
}

/**
 * Find a currently-free TCP port (reserve + release). There is a small
 * reserve/release race window, but it is far safer than hard-coded ports and
 * lets suites run in parallel.
 */
export function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, host, () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

/**
 * Poll `fn` (sync or async) until it returns a truthy value; resolve with that
 * value. Throws an Error mentioning `desc` when `timeout` elapses.
 */
export async function waitFor(desc, fn, { timeout = 15000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const result = await fn()
    if (result) return result
    if (Date.now() > deadline) {
      throw new Error(`waitFor timeout after ${timeout}ms: ${desc}`)
    }
    await sleep(interval)
  }
}

/**
 * Fake Electron utilityProcess parentPort harness shared by the engine-driving
 * suites. Installs process.parentPort, collects engine->host messages and
 * exposes sendToEngine / waitForMessage with the exact semantics the suites
 * previously inlined.
 */
export function createEngineHarness() {
  let hostHandler = null
  const engineMessages = []
  const waiters = []
  process.parentPort = {
    postMessage(message) {
      engineMessages.push(message)
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i](message)) waiters.splice(i, 1)
      }
    },
    on(_event, listener) {
      hostHandler = listener
    }
  }
  return {
    engineMessages,
    waiters,
    sendToEngine(data) {
      hostHandler({ data })
    },
    waitForMessage(pred, timeoutMs = 15000) {
      const existing = engineMessages.find(pred)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for engine message (${timeoutMs}ms)`)), timeoutMs)
        waiters.push((message) => {
          if (pred(message)) {
            clearTimeout(timer)
            resolve(message)
            return true
          }
          return false
        })
      })
    }
  }
}

/**
 * Resolve once the engine reports its proxy listener as up — the observable
 * replacement for `sendToEngine({type:'start'}); await sleep(800)`.
 * (initialize() never emits `status`; the first listening:true status is
 * emitted from the listen callback inside ProxyServer.start().)
 */
export function waitForProxyListening(harness, timeoutMs = 15000) {
  return harness.waitForMessage((m) => m.type === 'status' && m.status?.listening === true, timeoutMs)
}

/**
 * Resolve once a captured transaction row matching `pred` has been flushed to
 * the host (capture.ts throttles rows emission by ~40ms — poll instead of
 * sleeping past the throttle window).
 */
export function waitForRow(harness, pred, timeoutMs = 15000) {
  return harness.waitForMessage(
    (m) => m.type === 'rows' && Array.isArray(m.rows) && m.rows.some((r) => pred(r)),
    timeoutMs
  )
}
