// CLI command implementations (Proxyman proxyman-cli parity): the 13 verbs
// map to snake_case commands and share one handler surface. Config
// import/export uses the proxyman-mcp-config envelope (spec §9); export-log
// formats: 'har' (minimal HAR), 'proxymanlogv2' (Proxyman's real binary
// archive — ZIP of per-flow JSON, see proxymanlogv2.ts), 'raw' (plain text).
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as forge from 'node-forge'
import type { EngineHost } from './engine-host'
import type { SystemProxyManager } from './system-proxy'
import type { Rules, Transaction } from '@shared/protocol'
import type { CliCommandHandler } from './cli-server'
import { encodeProxymanLogV2, encodeProxymanSessionV2 } from './proxymanlogv2'
import { toHar } from '../shared/har'
import { applyRulesConfig, decodeRulesConfig, encodeRulesConfig } from '../shared/rules-config'

export interface CliHandlerDeps {
  engine: EngineHost
  systemProxy: SystemProxyManager
  getRules(): Rules
  applyRules(rules: Rules): Promise<void>
  dataDir(): string
  listenPort(): number
  quitApp(): Promise<void>
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const boolParam = (v: unknown): boolean | undefined => (v === true || v === 'true' || v === 'on' ? true : v === false || v === 'false' || v === 'off' ? false : undefined)

function toolToggleOf(rules: Rules, tool: string): boolean | undefined {
  const t = rules.toolToggles ?? {}
  if (tool === 'scripting') return t.scripting
  if (tool === 'maplocal') return t.mapLocal
  if (tool === 'breakpoint') return t.breakpoint
  return undefined
}

function withToolToggle(rules: Rules, tool: string, enabled: boolean): Rules {
  const t = { ...(rules.toolToggles ?? {}) }
  if (tool === 'scripting') t.scripting = enabled
  else if (tool === 'maplocal') t.mapLocal = enabled
  else if (tool === 'breakpoint') t.breakpoint = enabled
  return { ...rules, toolToggles: t }
}

export function createCliHandlers(deps: CliHandlerDeps): CliCommandHandler {
  return async (command: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    switch (command) {
      case 'export_config': {
        const output = str(params.output)
        if (!output) throw new Error('Missing --output <file>')
        const mode = str(params.mode) === 'enabledRules' ? 'enabledRules' : 'all'
        fs.mkdirSync(path.dirname(output), { recursive: true })
        fs.writeFileSync(output, JSON.stringify(encodeRulesConfig(deps.getRules(), mode), null, 2))
        return { output, mode }
      }
      case 'import_config': {
        const input = str(params.input)
        if (!input) throw new Error('Missing --input <file>')
        const raw = JSON.parse(fs.readFileSync(input, 'utf8')) as Record<string, unknown>
        if (raw.format !== 'proxyman-mcp-config') throw new Error('Unsupported config format')
        const mode = str(params.mode) === 'override' ? 'override' : 'append'
        const current = deps.getRules()
        const patch = decodeRulesConfig(raw)
        if (!patch) throw new Error('No supported rules in this configuration')
        const next = applyRulesConfig(current, patch, mode)
        await deps.applyRules(next)
        return { mode }
      }
      case 'set_system_proxy': {
        const state = str(params.state) || (params.enabled === true ? 'on' : params.enabled === false ? 'off' : '')
        if (state === 'on') {
          await deps.systemProxy.override('127.0.0.1', deps.listenPort())
          return { proxy: 'on' }
        }
        if (state === 'off') {
          await deps.systemProxy.restore()
          return { proxy: 'off' }
        }
        throw new Error("Expected 'proxy <on|off>'")
      }
      case 'get_system_proxy_status':
      case 'get_proxy_host': {
        const current = await deps.systemProxy.readCurrent()
        return {
          overridden: deps.systemProxy.isOverridden,
          enabled: current.enabled,
          server: current.server,
          bypass: current.override,
          port: deps.listenPort()
        }
      }
      case 'clear_session': {
        deps.engine.send({ type: 'clear', keepComments: false })
        return { cleared: true }
      }
      case 'toggle_tool': {
        const tool = str(params.tool)
        const enabled = boolParam(params.enabled)
        if (!['scripting', 'maplocal', 'breakpoint'].includes(tool)) throw new Error(`Unknown tool '${tool}'`)
        if (enabled === undefined) throw new Error("Expected on|off")
        const next = withToolToggle(deps.getRules(), tool, enabled)
        await deps.applyRules(next)
        return { tool, enabled }
      }
      case 'export_log': {
        const output = str(params.output)
        if (!output) throw new Error('Missing --output <path>')
        const domains = (Array.isArray(params.domains) ? params.domains : [params.domains]).filter((d): d is string => typeof d === 'string')
        const since = Number(params.since ?? params.since_flow_id) || 0
        const flows = (await deps.engine.request<Transaction[]>({
          type: 'exportLogFlows',
          ...(domains.length > 0 ? { domains } : {}),
          ...(since > 0 ? { since } : {})
        })) as Transaction[]
        const format = (str(params.format) || 'proxymanlogv2').toLowerCase()
        if (!['har', 'raw', 'proxymanlogv2', 'proxymansessionv2'].includes(format)) throw new Error(`Unsupported export format '${format}'`)
        const target = format === 'raw' ? output : path.extname(output) ? output : path.join(output, `proxyman-log.${format}`)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        if (format === 'har') {
          fs.writeFileSync(target, JSON.stringify(toHar(flows ?? []), null, 2))
        } else if (format === 'raw') {
          fs.mkdirSync(target, { recursive: true })
          for (const [index, transaction] of (flows ?? []).entries()) {
            const stem = `${String(index + 1).padStart(5, '0')}_${transaction.request.host.replace(/[^a-zA-Z0-9_.-]/g, '_')}`
            const message = (line: string, headers: Transaction['request']['headers'], body?: string): Buffer => Buffer.concat([Buffer.from(line + '\r\n' + headers.map(h => `${h.name}: ${h.value}`).join('\r\n') + '\r\n\r\n', 'utf8'), Buffer.from(body ?? '', 'base64')])
            const req = transaction.request
            const version = (v: string): string => /^HTTP\//i.test(v) ? v : `HTTP/${v || '1.1'}`
            fs.writeFileSync(path.join(target, `${stem}_request.txt`), message(`${req.method} ${req.path} ${version(req.httpVersion)}`, req.headers, req.body))
            const res = transaction.response
            if (res) fs.writeFileSync(path.join(target, `${stem}_response.txt`), message(`${version(res.httpVersion)} ${res.status} ${res.statusMessage}`, res.headers, res.body))
          }
        } else if (format === 'proxymansessionv2') {
          fs.writeFileSync(target, encodeProxymanSessionV2(flows ?? []))
        } else {
          // 'proxymanlogv2': Proxyman's real binary archive (ZIP of per-flow
          // JSON documents — reversed from getProxymnanLogV2Buffer, see
          // docs/specs/proxymanlogv2-format.md)
          fs.writeFileSync(target, encodeProxymanLogV2(flows ?? []))
        }
        return { output: target, format, count: flows?.length ?? 0 }
      }
      case 'custom_cert': {
        const action = str(params.action)
        const kind = str(params.kind) || 'client'
        if (kind !== 'client') throw new Error("Only kind 'client' is supported")
        const host = str(params.host)
        const port = Number(params.port) || 443
        if (!host) throw new Error('Missing --host')
        const current = deps.getRules()
        const removeMatching = (rules: Rules): { rules: Rules; removed: number } => {
          const kept = rules.clientTLSIdentities.filter((x) => !(x.host === host || x.host === `${host}:${port}`))
          return { rules: { ...rules, clientTLSIdentities: kept }, removed: rules.clientTLSIdentities.length - kept.length }
        }
        if (action === 'remove') {
          const { rules, removed } = removeMatching(current)
          if (removed === 0) return { removed_count: 0 }
          await deps.applyRules(rules)
          return { removed_count: removed }
        }
        if (action === 'add' || action === 'replace') {
          const certPath = str(params.certificate_path)
          const password = str(params.password)
          if (!certPath || !password) throw new Error('custom-cert add/replace requires --certificate_path and --password')
          let pem: string
          let keyPem: string
          try {
            // node-forge typings are unreliable in this project shape (see certs.ts)
            const f = forge as unknown as {
              util: { decode64(s: string): string }
              asn1: { fromDer(der: string): unknown }
              pkcs12: { fromAsn1(asn: unknown, password: string): { getBags(o: { bagType: string }): Record<string, Array<{ cert?: unknown; key?: unknown }>> } }
              pki: { oids: Record<string, string>; certificateToPem(c: unknown): string; privateKeyToPem(k: unknown): string }
            }
            const der = f.util.decode64(fs.readFileSync(certPath).toString('base64'))
            const p12 = f.pkcs12.fromAsn1(f.asn1.fromDer(der), password)
            const certBag = p12.getBags({ bagType: f.pki.oids.certBag })[f.pki.oids.certBag]?.[0]
            const keyBag = p12.getBags({ bagType: f.pki.oids.pkcs8ShroudedKeyBag })[f.pki.oids.pkcs8ShroudedKeyBag]?.[0]
            if (!certBag?.cert || !keyBag?.key) throw new Error('missing bags')
            pem = f.pki.certificateToPem(certBag.cert)
            keyPem = f.pki.privateKeyToPem(keyBag.key)
          } catch {
            throw new Error('Invalid P12 file or incorrect password')
          }
          const outDir = path.join(deps.dataDir(), 'custom-certificates')
          fs.mkdirSync(outDir, { recursive: true })
          const safeHost = host.replace(/[^\w.-]/g, '_')
          const certOut = path.join(outDir, `${safeHost}-${port}.pem`)
          const keyOut = path.join(outDir, `${safeHost}-${port}.key`)
          fs.writeFileSync(certOut, pem)
          fs.writeFileSync(keyOut, keyPem)
          let rules = current
          if (action === 'replace') rules = removeMatching(current).rules
          const identity = { id: `cli-${Date.now().toString(36)}`, host, certPath: certOut, keyPath: keyOut }
          await deps.applyRules({ ...rules, clientTLSIdentities: [...rules.clientTLSIdentities, identity] })
          return { added: true, host, port, certificate_path: certOut }
        }
        throw new Error("custom-cert action must be add|replace|remove")
      }
      case 'activate_license':
      case 'unlink_license':
        // Legacy callers need no key or entitlement; this edition has no paid tier.
        return { free: true, licenseRequired: false, message: 'All features are free. No license or activation is required.' }
      case 'quit_app':
        await deps.quitApp()
        return { quitting: true }
      default:
        throw new Error(`Unknown command '${command}'`)
    }
  }
}
