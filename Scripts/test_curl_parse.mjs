// Unit test for the cURL parser + Charles-format auto-detection
// (src/renderer/src/utils/curlParse.ts).
// Usage: node Scripts/test_curl_parse.mjs
import { buildSync } from 'esbuild'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-curl-'))
const outfile = path.join(tmp, 'curlparse.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/renderer/src/utils/curlParse.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral'
})
const { parseCurlAuto, parseCurl, detectCharlesProxyCurlFormat, convertCharlesProxyCurlToNormalCurl } = await import('file:///' + outfile.replace(/\\/g, '/'))

let passed = 0
let failed = 0
const check = (name, ok, extra = '') => {
  if (ok) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name} ${extra}`)
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/* Charles detection */
const charlesCurl = `curl -X POST 'https://api.example.com/v1/users' \\
  -H 'Content-Type: application/json' \\
  --data-binary '{"name":"x"}' \\
  --compressed \\
  # https://api.example.com/v1/users`
check('Charles 检测(--data-binary+--compressed)', detectCharlesProxyCurlFormat(charlesCurl) === true)
check('非 Charles 检测为否', detectCharlesProxyCurlFormat("curl 'https://a.com' --data-raw 'x'") === false)
check('Charles 转换去掉注释行 + --data-raw', !convertCharlesProxyCurlToNormalCurl(charlesCurl).includes('--data-binary') && !convertCharlesProxyCurlToNormalCurl(charlesCurl).includes('# https'))

/* Charles full pipeline */
const r1 = parseCurlAuto(charlesCurl)
check('Charles 完整解析 method/url', r1.method === 'POST' && r1.url === 'https://api.example.com/v1/users', JSON.stringify(r1))
check('Charles 完整解析 header', r1.headers.some((h) => h.name === 'Content-Type'))
check('Charles body(经 --data-binary→--data-raw)', r1.body === '{"name":"x"}', r1.body)

/* normal parsing */
const r2 = parseCurlAuto(`curl 'https://api.example.com/v1/users' -X PUT -H 'X-A: 1' -H "X-B: 2" --data-raw '{"k":5}'`)
check('常规解析 method/url/headers', r2.method === 'PUT' && r2.url === 'https://api.example.com/v1/users' && eq(r2.headers, [{ name: 'X-A', value: '1' }, { name: 'X-B', value: '2' }]), JSON.stringify(r2))
check('常规解析 body', r2.body === '{"k":5}')

/* data implies POST; -G turns it into GET */
check('-d 隐含 POST', parseCurlAuto(`curl https://a.com -d 'x=1'`).method === 'POST')
check('-G + -d → GET', parseCurlAuto(`curl https://a.com -G -d 'x=1'`).method === 'GET')

/* basic auth */
const r3 = parseCurlAuto(`curl -u alice:s3cret https://a.com`)
const authHeader = r3.headers.find((h) => h.name === 'Authorization')
check('-u → Basic Authorization', authHeader?.value === `Basic ${Buffer.from('alice:s3cret').toString('base64')}`, authHeader?.value)

/* urlencoded data */
const r4 = parseCurlAuto(`curl https://a.com --data-urlencode 'name=张三'`)
check('--data-urlencode 编码', r4.body === 'name=%E5%BC%A0%E4%B8%89', r4.body)

/* line continuations + double quotes */
const r5 = parseCurlAuto("curl \\\n  'https://a.com/p' \\\n  -H \"X-Multi: a b\" \\\n  -X PATCH")
check('换行续行 + 双引号 header', r5.method === 'PATCH' && r5.headers.some((h) => h.value === 'a b'), JSON.stringify(r5))

/* errors */
let threw = ''
try {
  parseCurlAuto('wget https://a.com')
} catch (e) {
  threw = e.message
}
check('非 cURL 报错', threw.includes('Not a cURL'))
threw = ''
try {
  parseCurlAuto('curl')
} catch (e) {
  threw = e.message
}
check('无 URL 报错', threw.includes('No URL'))

/* PowerShell style: curl.exe + backtick continuations + double quotes */
const ps = `curl.exe \`
  -X POST \`
  "https://api.example.com/v1/orders" \`
  -H "Content-Type: application/json" \`
  -H "Accept: application/json" \`
  --data-raw "{\\"sku\\":\\"A-1\\",\\"qty\\":2}"`
const rps = parseCurlAuto(ps)
check('PowerShell curl.exe + 反引号续行', rps.method === 'POST' && rps.url === 'https://api.example.com/v1/orders', JSON.stringify(rps))
check('PowerShell 双引号头', rps.headers.some((h) => h.name === 'Content-Type' && h.value === 'application/json'), JSON.stringify(rps.headers))
check('PowerShell 转义 body', rps.body === '{"sku":"A-1","qty":2}', rps.body)

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
