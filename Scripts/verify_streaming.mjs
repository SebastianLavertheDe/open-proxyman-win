// Supplemental verification: streaming chunked relay + gzip passthrough
// consistency through the running proxy (default http://127.0.0.1:9090).
// Usage: node Scripts/verify_streaming.mjs [proxyUrl]
import * as http from 'node:http'
import * as zlib from 'node:zlib'

const proxyUrl = process.argv[2] ?? 'http://127.0.0.1:9090'
const proxy = new URL(proxyUrl)

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${extra}`)
  }
}

// fixture: chunked streaming server (no content-length, paced writes)
const fixture = http.createServer((req, res) => {
  if (req.url === '/stream') {
    res.writeHead(200, { 'content-type': 'text/plain' })
    let i = 0
    const timer = setInterval(() => {
      res.write(`chunk-${i}\n`)
      i++
      if (i >= 5) {
        clearInterval(timer)
        res.end()
      }
    }, 250)
    req.on('close', () => clearInterval(timer))
    return
  }
  if (req.url === '/gzip') {
    const body = zlib.gzipSync(Buffer.from('GZIP-PAYLOAD-OK'))
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': body.length })
    res.end(body)
    return
  }
  res.writeHead(404)
  res.end()
})
await new Promise((r) => fixture.listen(18099, '127.0.0.1', r))

function fetchViaProxy(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port,
      path: `http://127.0.0.1:18099${path}`,
      method: 'GET',
      headers: { Host: '127.0.0.1:18099' }
    })
    const arrivalTimes = []
    const chunks = []
    req.on('response', (res) => {
      const t0 = Date.now()
      res.on('data', (c) => {
        arrivalTimes.push(Date.now() - t0)
        chunks.push(c)
      })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), arrivalTimes }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

try {
  // 1. streaming: chunked body arrives progressively (not all at once at the end)
  const t0 = Date.now()
  const r1 = await fetchViaProxy('/stream')
  const elapsed = Date.now() - t0
  const spread = Math.max(...r1.arrivalTimes) - Math.min(...r1.arrivalTimes)
  const text = r1.body.toString('utf8')
  check(
    '流式转发: chunked 逐块到达(非全缓冲)',
    r1.status === 200 && text.includes('chunk-4') && spread > 400 && arrivalOk(r1.arrivalTimes),
    `elapsed=${elapsed}ms spread=${spread}ms body=${JSON.stringify(text.slice(0, 60))} arrivals=${r1.arrivalTimes.join(',')}`
  )
  check('流式响应无 content-length 但完整', !r1.headers['content-length'] && text.trim().split('\n').length === 5)

  // 2. gzip passthrough: the client receives a valid gzip stream (header intact)
  const r2 = await fetchViaProxy('/gzip')
  let gunzipped = ''
  try {
    gunzipped = zlib.gunzipSync(r2.body).toString('utf8')
  } catch {
    gunzipped = '<invalid gzip>'
  }
  check(
    'gzip 响应保持 content-encoding 一致(raw 透传)',
    r2.status === 200 && r2.headers['content-encoding'] === 'gzip' && gunzipped === 'GZIP-PAYLOAD-OK',
    `encoding=${r2.headers['content-encoding']} gunzipped=${gunzipped}`
  )
} catch (err) {
  check('verification run', false, err.message)
}

fixture.close()
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)

function arrivalOk(times) {
  // at least 2 separate arrival instants with growing data
  if (times.length < 2) return false
  const first = times[0]
  const last = times[times.length - 1]
  return last - first > 300
}
