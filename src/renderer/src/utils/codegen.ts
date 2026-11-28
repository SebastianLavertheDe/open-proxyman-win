import { base64ToBytes } from './bodyText'
import type { AppSettings, HeaderEntry, Transaction } from '@shared/protocol'

export function requestUrl(t: Transaction): string {
  if (/^https?:\/\//i.test(t.request.path)) return t.request.path
  const scheme = t.request.scheme === 'tunnel' ? 'https' : t.request.scheme
  const defaultPort = scheme === 'https' || scheme === 'wss' ? 443 : 80
  return `${scheme}://${t.request.host}${t.request.port && t.request.port !== defaultPort ? ':' + t.request.port : ''}${t.request.path}`
}
function payloadHeaders(headers: HeaderEntry[]): HeaderEntry[] {
  return headers.filter(h => !['host', 'content-length', 'connection', 'transfer-encoding'].includes(h.name.toLowerCase()) && !h.name.toLowerCase().startsWith('proxy-'))
}
const str = (value: string): string => JSON.stringify(value)
const shellQuote = (value: string): string => value.replace(/'/g, "'\\''")
const body64 = (t: Transaction): string | undefined => t.request.body
function bodyText(t: Transaction): string | undefined {
  if (t.request.body === undefined) return undefined
  try { const text = new TextDecoder('utf-8', { fatal: true }).decode(base64ToBytes(t.request.body)); return /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) ? undefined : text } catch { return undefined }
}
const objectHeaders = (t: Transaction): Record<string, string> => Object.fromEntries(payloadHeaders(t.request.headers).map(h => [h.name, h.value]))

/** Binary bodies are embedded as base64. PowerShell uses a file because its
 * native-command stdin is text encoded. No payload is decoded lossily. */
export function toCurl(t: Transaction, settings?: Partial<AppSettings>): string {
  const powershell = settings?.curlShell === 'powershell'
  const quote = (value: string): string => powershell ? value.replace(/'/g, "''") : shellQuote(value)
  const line = powershell ? ' `\n  ' : ' \\\n  '
  let command = `${powershell ? 'curl.exe' : 'curl'} -X ${/^[A-Z]+$/.test(t.request.method) ? t.request.method : "'"+quote(t.request.method)+"'"} '${quote(requestUrl(t))}'`
  if (settings?.curlIncludeProxy) command += `${line}--proxy 'http://127.0.0.1:${settings.listenPort ?? 9090}'`
  for (const h of payloadHeaders(t.request.headers)) command += `${line}-H '${quote(h.name + ': ' + h.value)}'`
  const encoded = body64(t), text = bodyText(t)
  if (encoded !== undefined) {
    if (powershell && text === undefined) return `$bodyFile = [IO.Path]::GetTempFileName()\ntry {\n  [IO.File]::WriteAllBytes($bodyFile, [Convert]::FromBase64String('${encoded}'))\n  ${command}${line}--data-binary "@$bodyFile"\n} finally {\n  Remove-Item -LiteralPath $bodyFile\n}`
    if (text !== undefined) command += `${line}--data-raw '${quote(text)}'`
    else command = `printf '%s' '${encoded}' | base64 --decode | ${command}${line}--data-binary @-`
  }
  return command
}
export function toHttpie(t: Transaction): string {
  let command = `http ${t.request.method} '${shellQuote(requestUrl(t))}'`
  for (const h of payloadHeaders(t.request.headers)) command += ` \\\n  '${shellQuote(h.name + ':' + h.value)}'`
  return t.request.body === undefined ? command : `printf '%s' '${t.request.body}' | base64 --decode | ${command}`
}
export function toPython(t: Transaction): string {
  return `import base64\nimport requests\n\nresponse = requests.request(\n    ${str(t.request.method)},\n    ${str(requestUrl(t))},\n    headers=${JSON.stringify(objectHeaders(t), null, 4)},${body64(t) !== undefined ? `\n    data=base64.b64decode(${str(body64(t)!)}),` : ''}\n)\nprint(response.status_code)\nprint(response.text)`
}
export function toFetch(t: Transaction): string {
  return `const response = await fetch(${str(requestUrl(t))}, {\n  method: ${str(t.request.method)},\n  headers: ${JSON.stringify(objectHeaders(t), null, 2)},${body64(t) !== undefined ? `\n  body: Uint8Array.from(atob(${str(body64(t)!)}), c => c.charCodeAt(0)),` : ''}\n});\nconsole.log(response.status, await response.text());`
}
export function toAxios(t: Transaction): string {
  return `import axios from 'axios';\n\nconst response = await axios({\n  method: ${str(t.request.method)},\n  url: ${str(requestUrl(t))},\n  headers: ${JSON.stringify(objectHeaders(t), null, 2)},${body64(t) !== undefined ? `\n  data: Buffer.from(${str(body64(t)!)}, 'base64'),` : ''}\n});\nconsole.log(response.status, response.data);`
}
export function toNodeHttp(t: Transaction): string {
  return `import transport from 'node:${requestUrl(t).startsWith('https:') ? 'https' : 'http'}';\n\nconst request = transport.request(${str(requestUrl(t))}, {\n  method: ${str(t.request.method)},\n  headers: ${JSON.stringify(objectHeaders(t), null, 2)}\n}, response => {\n  console.log(response.statusCode);\n  response.pipe(process.stdout);\n});\nrequest.on('error', console.error);\nrequest.end(${body64(t) !== undefined ? `Buffer.from(${str(body64(t)!)}, 'base64')` : ''});`
}
export function toGo(t: Transaction): string {
  return `package main\n\nimport (\n  "bytes"\n  "encoding/base64"\n  "fmt"\n  "io"\n  "net/http"\n)\n\nfunc main() {\n  data, err := base64.StdEncoding.DecodeString(${str(body64(t) ?? '')})\n  if err != nil { panic(err) }\n  req, err := http.NewRequest(${str(t.request.method)}, ${str(requestUrl(t))}, bytes.NewReader(data))\n  if err != nil { panic(err) }\n${payloadHeaders(t.request.headers).map(h => `  req.Header.Add(${str(h.name)}, ${str(h.value)})`).join('\n')}\n  res, err := http.DefaultClient.Do(req)\n  if err != nil { panic(err) }\n  defer res.Body.Close()\n  response, err := io.ReadAll(res.Body)\n  if err != nil { panic(err) }\n  fmt.Println(res.Status, string(response))\n}`
}
export function toDart(t: Transaction): string {
  const literal = (value: string): string => str(value).replace(/\$/g, '\\$')
  return `import 'dart:convert';\nimport 'package:http/http.dart' as http;\n\nFuture<void> main() async {\n  final request = http.Request(${literal(t.request.method)}, Uri.parse(${literal(requestUrl(t))}));\n${payloadHeaders(t.request.headers).map(h => `  request.headers[${literal(h.name)}] = ${literal(h.value)};`).join('\n')}${body64(t) !== undefined ? `\n  request.bodyBytes = base64Decode(${str(body64(t)!)});` : ''}\n  final response = await http.Response.fromStream(await request.send());\n  print(response.statusCode);\n  print(response.body);\n}`
}
export function toJava(t: Transaction): string {
  return `import java.net.URI;\nimport java.net.http.*;\nimport java.util.Base64;\n\npublic class CapturedRequest {\n  public static void main(String[] args) throws Exception {\n    var request = HttpRequest.newBuilder(URI.create(${str(requestUrl(t))}))\n${payloadHeaders(t.request.headers).map(h => `      .header(${str(h.name)}, ${str(h.value)})`).join('\n')}\n      .method(${str(t.request.method)}, ${body64(t) !== undefined ? `HttpRequest.BodyPublishers.ofByteArray(Base64.getDecoder().decode(${str(body64(t)!)}))` : 'HttpRequest.BodyPublishers.noBody()'})\n      .build();\n    var response = HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.ofString());\n    System.out.println(response.statusCode());\n    System.out.println(response.body());\n  }\n}`
}
export function toKotlin(t: Transaction): string {
  const literal = (value: string): string => str(value).replace(/\$/g, '\\$')
  const body = body64(t) ?? (['POST','PUT','PATCH','PROPPATCH','REPORT'].includes(t.request.method) ? '' : undefined)
  return `import okhttp3.*\nimport okhttp3.RequestBody.Companion.toRequestBody\nimport java.util.Base64\n\nfun main() {\n  val request = Request.Builder().url(${literal(requestUrl(t))})\n${payloadHeaders(t.request.headers).map(h => `    .addHeader(${literal(h.name)}, ${literal(h.value)})`).join('\n')}\n    .method(${literal(t.request.method)}, ${body !== undefined ? `Base64.getDecoder().decode(${str(body)}).toRequestBody(null)` : 'null'})\n    .build()\n  OkHttpClient().newCall(request).execute().use { response ->\n    println(response.code)\n    println(response.body?.string())\n  }\n}`
}
export function toPhp(t: Transaction): string {
  const literal = (value: string): string => "'" + value.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"
  return `<?php\nrequire 'vendor/autoload.php';\n\n$client = new \\GuzzleHttp\\Client();\n$response = $client->request(${literal(t.request.method)}, ${literal(requestUrl(t))}, [\n  'headers' => [\n${payloadHeaders(t.request.headers).map(h => `    ${literal(h.name)} => ${literal(h.value)},`).join('\n')}\n  ],${body64(t) !== undefined ? `\n  'body' => base64_decode(${literal(body64(t)!)}),` : ''}\n]);\necho $response->getStatusCode();\necho $response->getBody();\n`
}
function swiftRequest(t: Transaction): string {
  return `var request = URLRequest(url: URL(string: ${str(requestUrl(t))})!)\nrequest.httpMethod = ${str(t.request.method)}\n${payloadHeaders(t.request.headers).map(h => `request.addValue(${str(h.value)}, forHTTPHeaderField: ${str(h.name)})`).join('\n')}${body64(t) !== undefined ? `\nrequest.httpBody = Data(base64Encoded: ${str(body64(t)!)})` : ''}`
}
export function toSwift(t: Transaction): string {
  return `import Foundation\n#if canImport(FoundationNetworking)\nimport FoundationNetworking\n#endif\n\n${swiftRequest(t)}\nlet (data, response) = try await URLSession.shared.data(for: request)\nprint((response as? HTTPURLResponse)?.statusCode ?? 0)\nprint(String(decoding: data, as: UTF8.self))`
}
export function toAlamofire(t: Transaction): string {
  return `import Foundation\nimport Alamofire\n\n${swiftRequest(t)}\nAF.request(request).responseData { response in\n  print(response.response?.statusCode ?? 0)\n  print(response.result)\n}`
}
export function toObjectiveC(t: Transaction): string {
  return `#import <Foundation/Foundation.h>\n\nNSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:[NSURL URLWithString:@${str(requestUrl(t))}]];\nrequest.HTTPMethod = @${str(t.request.method)};\n${payloadHeaders(t.request.headers).map(h => `[request addValue:@${str(h.value)} forHTTPHeaderField:@${str(h.name)}];`).join('\n')}${body64(t) !== undefined ? `\nrequest.HTTPBody = [[NSData alloc] initWithBase64EncodedString:@${str(body64(t)!)} options:0];` : ''}\n[[[NSURLSession sharedSession] dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *response, NSError *error) {\n  if (error) { NSLog(@"%@", error); return; }\n  NSLog(@"%@", [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]);\n}] resume];`
}
export function toRust(t: Transaction): string {
  return `// Cargo: reqwest = { version = "0.12", features = ["blocking"] }, base64 = "0.22"\nuse base64::Engine;\n\nfn main() -> Result<(), Box<dyn std::error::Error>> {\n  let response = reqwest::blocking::Client::new()\n    .request(reqwest::Method::from_bytes(${str(t.request.method)}.as_bytes())?, ${str(requestUrl(t))})\n${payloadHeaders(t.request.headers).map(h => `    .header(${str(h.name)}, ${str(h.value)})`).join('\n')}${body64(t) !== undefined ? `\n    .body(base64::engine::general_purpose::STANDARD.decode(${str(body64(t)!)})?)` : ''}\n    .send()?;\n  println!("{}", response.status());\n  println!("{}", response.text()?);\n  Ok(())\n}`
}
export function toJquery(t: Transaction): string {
  return `const requestBytes = Uint8Array.from(atob(${str(body64(t) ?? '')}), c => c.charCodeAt(0));\n$.ajax({\n  url: ${str(requestUrl(t))},\n  method: ${str(t.request.method)},\n  headers: ${JSON.stringify(objectHeaders(t), null, 2)},\n  processData: false,\n  contentType: false,${body64(t) !== undefined ? '\n  data: requestBytes.buffer,' : ''}\n}).done(console.log).fail(console.error);`
}
export function toMoya(t: Transaction): string {
  return `import Foundation\nimport Moya\n\nenum Captured: TargetType {\n  case request\n  var baseURL: URL { URL(string: ${str(requestUrl(t))})! }\n  var path: String { "" }\n  var method: Moya.Method { Moya.Method(rawValue: ${str(t.request.method)})! }\n  var headers: [String: String]? { [${payloadHeaders(t.request.headers).map(h => `${str(h.name)}: ${str(h.value)}`).join(', ') || ':'}] }\n  var task: Task { ${body64(t) !== undefined ? `.requestData(Data(base64Encoded: ${str(body64(t)!)})!)` : '.requestPlain'} }\n  var sampleData: Data { Data() }\n}\nMoyaProvider<Captured>().request(.request) { result in print(result) }`
}
export function toPostman(t: Transaction): string {
  const text = bodyText(t), encoded = body64(t)
  return JSON.stringify({ info: { name: 'Captured request', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ name: `${t.request.method} ${t.request.path}`, request: {
    method: t.request.method, url: requestUrl(t), header: payloadHeaders(t.request.headers).map(h => ({ key: h.name, value: h.value })),
    ...(encoded !== undefined ? text !== undefined ? { body: { mode: 'raw', raw: text } } : { body: { mode: 'file', file: { src: 'request-body.bin' } }, description: `Binary request body: decode this base64 into request-body.bin before sending: ${encoded}` } : {})
  } }] }, null, 2)
}
export const CODE_GENERATORS = [
  { id: 'curl', label: 'cURL', generate: toCurl },
  { id: 'httpie', label: 'HTTPie', generate: toHttpie },
  { id: 'python', label: 'Python · requests', generate: toPython },
  { id: 'fetch', label: 'JavaScript · Fetch', generate: toFetch },
  { id: 'axios', label: 'Node · Axios', generate: toAxios },
  { id: 'node-http', label: 'Node · HTTP', generate: toNodeHttp },
  { id: 'dart', label: 'Dart · http', generate: toDart },
  { id: 'go', label: 'Go · net/http', generate: toGo },
  { id: 'java', label: 'Java · HttpClient', generate: toJava },
  { id: 'kotlin', label: 'Kotlin · OkHttp', generate: toKotlin },
  { id: 'php', label: 'PHP · Guzzle', generate: toPhp },
  { id: 'rust', label: 'Rust · reqwest', generate: toRust },
  { id: 'swift', label: 'Swift · URLSession', generate: toSwift },
  { id: 'alamofire', label: 'Swift · Alamofire', generate: toAlamofire },
  { id: 'moya', label: 'Swift · Moya', generate: toMoya },
  { id: 'objective-c', label: 'Objective-C · NSURLSession', generate: toObjectiveC },
  { id: 'jquery', label: 'JavaScript · jQuery', generate: toJquery },
  { id: 'postman', label: 'Postman Collection 2', generate: toPostman }
] as const
export type CodeGeneratorId = typeof CODE_GENERATORS[number]['id']
export function generateRequestCode(id: string, transaction: Transaction, settings?: Partial<AppSettings>): string {
  const generator = CODE_GENERATORS.find(item => item.id === id)
  if (!generator) throw new Error(`Unknown code generator: ${id}`)
  return generator.id === 'curl' ? toCurl(transaction, settings) : generator.generate(transaction)
}
