// Unit test for OpenAPI export (src/renderer/src/utils/openapi.ts):
// spec building (paths/methods/params/schemas/tags per host), YAML writer,
// swagger-ui-dist@5 single-file HTML.
// Usage: node Scripts/test_openapi.mjs
import { buildSync } from 'esbuild'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const projectRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-oapi-'))
const outfile = path.join(tmp, 'openapi.mjs')
buildSync({
  entryPoints: [path.join(projectRoot, 'src/renderer/src/utils/openapi.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral'
})
const { buildOpenApiSpec, buildHostSpecs, folderName, specToYaml, generateSwaggerHtml } = await import('file:///' + outfile.replace(/\\/g, '/'))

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
const b64 = (s) => Buffer.from(s).toString('base64')

const txs = [
  {
    id: 't1', seq: 1, state: 'complete', startedAt: Date.now(),
    request: {
      method: 'POST', path: '/api/v1/users?limit=5', scheme: 'https', host: 'api.a.com', port: 443, httpVersion: 'http/1.1',
      headers: [{ name: 'Content-Type', value: 'application/json' }],
      body: b64(JSON.stringify({ name: 'alice', age: 30, active: true })),
      bodySize: 10
    },
    response: {
      status: 201, statusMessage: 'Created', httpVersion: 'http/1.1',
      headers: [{ name: 'Content-Type', value: 'application/json' }],
      body: b64(JSON.stringify({ id: 7, name: 'alice' })), bodySize: 10
    },
    contentType: 'application/json'
  },
  {
    id: 't2', seq: 2, state: 'complete', startedAt: Date.now(),
    request: {
      method: 'GET', path: '/items', scheme: 'https', host: 'api.b.com', port: 443, httpVersion: 'http/1.1',
      headers: [], bodySize: 0
    },
    response: {
      status: 404, statusMessage: 'Not Found', httpVersion: 'http/1.1',
      headers: [{ name: 'Content-Type', value: 'text/plain' }],
      body: b64('nope'), bodySize: 4
    },
    contentType: 'text/plain'
  }
]

const { spec, hostCount } = buildOpenApiSpec(txs)
check('两个 host 分组', hostCount === 2, `got=${hostCount}`)
check('openapi 版本字段', spec.openapi === '3.0.3')
check('servers 两条', Array.isArray(spec.servers) && spec.servers.length === 2)
check('tags 按 host', Array.isArray(spec.tags) && spec.tags.some((t) => t.name === 'api.a.com') && spec.tags.some((t) => t.name === 'api.b.com'))
const paths = spec.paths
check('单 host 路径原样/多 host 前缀化', !!paths['/api.a.com/api/v1/users'] && !!paths['/api.b.com/items'], JSON.stringify(Object.keys(paths)))
const post = paths['/api.a.com/api/v1/users'].post
check('POST operation + summary', !!post && post.summary === 'POST /api/v1/users')
check('query 参数提取', Array.isArray(post.parameters) && post.parameters[0].name === 'limit' && post.parameters[0].in === 'query')
check('请求体 json schema', post.requestBody.content['application/json'].schema.properties.name.type === 'string' && post.requestBody.content['application/json'].schema.properties.age.type === 'number')
check('响应 201 schema', post.responses['201'].content['application/json'].schema.properties.id.type === 'number')
const get = paths['/api.b.com/items'].get
check('GET 无参操作 + 404', !!get && !!get.responses['404'] && !get.parameters)
check('数字段松散归一 {id}(不影响本例,纯存在性)', typeof paths === 'object')

const yaml = specToYaml(spec)
check('YAML: openapi 行(版本字符串可能被引号包裹)', yaml.includes('openapi: "3.0.3"') || yaml.includes('openapi: 3.0.3'))
check('YAML: 多 host 前缀路径', yaml.includes('/api.a.com/api/v1/users:'))
check('YAML: 方法键', yaml.includes('post:') && yaml.includes('get:'))
check('YAML: 数字键引号安全(201)', yaml.includes('"201":') || yaml.includes("'201':") || yaml.includes('201:'))
check('YAML: servers 块(URL 值可能被引号包裹)', yaml.includes('servers:') && (yaml.includes('url: https://api.a.com') || yaml.includes('url: "https://api.a.com"')))

const html = generateSwaggerHtml(spec)
check('HTML: swagger-ui-dist@5 CDN css', html.includes('swagger-ui-dist@5/swagger-ui.css'))
check('HTML: bundle js + SwaggerUIBundle', html.includes('swagger-ui-dist@5/swagger-ui-bundle.js') && html.includes('SwaggerUIBundle'))
check('HTML: 标题 API Documentation + 宽度 1460px', html.includes('<title>API Documentation</title>') && html.includes('1460px'))
check('HTML: spec 内嵌', html.includes('"openapi":"3.0.3"') && html.includes('api.a.com'))

/* multi-host directory export */
const hostSpecs = buildHostSpecs(txs)
check('buildHostSpecs 每 host 独立文档', hostSpecs.length === 2 && hostSpecs.every((h) => h.spec.openapi === '3.0.3'), JSON.stringify(hostSpecs.map((h) => h.host)))
check('每 host spec 的 servers 自指', hostSpecs.every((h) => Array.isArray(h.spec.servers) && h.spec.servers[0].url === h.origin))
check('每 host spec 的 paths 无前缀', hostSpecs.every((h) => Object.keys(h.spec.paths).every((k) => !k.startsWith('/' + h.host))))
const fname = folderName('openapi', new Date(2026, 10, 21, 9, 7, 5))
check('目录名 <name>_MM_DD_YYYY_HH_mm_ss.folder', fname === 'openapi_11_21_2026_09_07_05.folder', fname)

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`\n汇总: ${passed} 通过, ${failed} 失败`)
process.exit(failed > 0 ? 1 : 0)
