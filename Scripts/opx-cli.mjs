#!/usr/bin/env node
// OpenProxyman CLI client (proxyman-cli parity): reads the handshake file
// written by the app (userData/proxyman-cli-handshake.json = {port, token,
// pid}) and POSTs {command, params} to http://127.0.0.1:<port>/cli with a
// Bearer token.
//
// Usage: node Scripts/opx-cli.mjs <command> [args] [--handshake <path>]
// Commands (proxyman-cli parity):
//   export --output <file> [--mode all|enabledRules]
//   import --input <file> [--mode append|override]
//   proxy <on|off>
//   proxy-host
//   clear-session
//   scripting <on|off>
//   maplocal <on|off>
//   breakpoint <on|off>
//   export-log --output <path> [--mode all|domains] [--domains <host>]... [--format proxymanlogv2|har|raw] [--since <flow_id>]
//   custom-cert add|replace|remove client <certificate.p12> --password <password> --host <host> [--port <port>]
//   quit
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--handshake') {
      args.handshake = argv[++i]
      continue
    }
    if (a.startsWith('--')) {
      args[a.slice(2)] = argv[++i]
      // allow repeated --domains
      if (a === '--domains' && Array.isArray(args.domains)) {
        args.domains = [...args.domains, argv[i]]
      }
      continue
    }
    args._.push(a)
    if (a === '--domains') {
      args.domains = (args.domains ?? [])
    }
  }
  return args
}

function findHandshake(explicit) {
  const candidates = []
  if (explicit) candidates.push(explicit)
  if (process.env.OPX_HANDSHAKE) candidates.push(process.env.OPX_HANDSHAKE)
  const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
  for (const app of ['OpenProxyman', 'open-proxyman-win', 'Proxyman']) {
    candidates.push(path.join(appData, app, 'proxyman-cli-handshake.json'))
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  throw new Error(`Handshake file not found (tried: ${candidates.join(', ')}). Start OpenProxyman first or pass --handshake <path>.`)
}

function toCommand(head, args) {
  switch (head) {
    case 'export':
      return { command: 'export_config', params: { output: args.output, mode: args.mode ?? 'all' } }
    case 'import':
      return { command: 'import_config', params: { input: args.input, mode: args.mode ?? 'append' } }
    case 'proxy': {
      const state = args._[1]
      if (state !== 'on' && state !== 'off') throw new Error("Expected 'proxy <on|off>'")
      return { command: 'set_system_proxy', params: { state } }
    }
    case 'proxy-host':
      return { command: 'get_proxy_host', params: {} }
    case 'clear-session':
      return { command: 'clear_session', params: {} }
    case 'scripting':
    case 'maplocal':
    case 'breakpoint': {
      const state = args._[1]
      if (state !== 'on' && state !== 'off') throw new Error(`Expected '${head} <on|off>'`)
      return { command: 'toggle_tool', params: { tool: head, enabled: state === 'on' } }
    }
    case 'export-log': {
      const domains = Array.isArray(args.domains) ? args.domains : args.domains ? [args.domains] : []
      return {
        command: 'export_log',
        params: {
          output: args.output,
          mode: args.mode ?? 'all',
          ...(domains.length > 0 ? { domains } : {}),
          ...(args.format ? { format: args.format } : {}),
          ...(args.since ? { since: args.since } : {})
        }
      }
    }
    case 'custom-cert': {
      const action = args._[1]
      const kind = args._[2] ?? 'client'
      return {
        command: 'custom_cert',
        params: {
          action,
          kind,
          host: args.host,
          port: args.port ? Number(args.port) : undefined,
          certificate_path: args._[3],
          password: args.password
        }
      }
    }
    case 'activate':
      // Retained for old callers; never send a license key.
      return { command: 'activate_license', params: {} }
    case 'unlink':
      return { command: 'unlink_license', params: {} }
    case 'quit':
      return { command: 'quit_app', params: {} }
    default:
      throw new Error(
        [
          'Unknown command. Usage:',
          '  export --output <file> [--mode all|enabledRules]',
          '  import --input <file> [--mode append|override]',
          '  proxy <on|off>',
          '  proxy-host',
          '  clear-session',
          '  scripting|maplocal|breakpoint <on|off>',
          '  export-log --output <path> [--mode all|domains] [--domains <host>] [--format proxymanlogv2|har|raw] [--since <flow_id>]',
          '  custom-cert add|replace|remove client <certificate.p12> --password <password> --host <host> [--port <port>]',
          '  quit'
        ].join('\n')
      )
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const args = parseArgs(argv)
  const head = args._[0]
  if (!head || head === '-h' || head === '--help' || head === 'help') {
    console.log('All features are free. No license key or activation is required.')
    try {
      toCommand('unknown-x', args)
    } catch (e) {
      console.log(e.message.replace('Unknown command. Usage:', 'Usage:'))
    }
    process.exit(0)
  }
  const { command, params } = toCommand(head, args)
  const hs = JSON.parse(fs.readFileSync(findHandshake(args.handshake), 'utf8'))
  const res = await fetch(`http://127.0.0.1:${hs.port}/cli`, {
    method: 'POST',
    headers: { authorization: `Bearer ${hs.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ command, params })
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body.ok === false) {
    console.error(`error (${res.status}):`, body.error ?? res.statusText)
    process.exit(1)
  }
  console.log(JSON.stringify(body, null, 2))
}

main().catch((e) => {
  console.error('error:', e.message)
  process.exit(1)
})
