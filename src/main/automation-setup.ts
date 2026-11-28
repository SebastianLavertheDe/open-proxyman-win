import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'

export interface SetupConfiguration { port: number; certificatePath: string; directory: string }
const psQuote = (value: string): string => "'" + value.replace(/'/g, "''") + "'"
const shQuote = (value: string): string => "'" + value.replace(/'/g, "'\\''") + "'"

export function terminalConfiguration(config: SetupConfiguration, shell: 'powershell' | 'bash' = 'powershell'): { command: string; certificatePath: string; proxyUrl: string } {
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Start the proxy before configuring a client')
  const proxyUrl = `http://127.0.0.1:${config.port}`
  const variables = { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NODE_EXTRA_CA_CERTS: config.certificatePath, REQUESTS_CA_BUNDLE: config.certificatePath, SSL_CERT_FILE: config.certificatePath, CURL_CA_BUNDLE: config.certificatePath, NO_PROXY: '', no_proxy: '' }
  const command = Object.entries(variables).map(([key, value]) => shell === 'bash'
    ? `export ${key}=${process.platform === 'win32' && value === config.certificatePath ? `"$(wslpath -u ${shQuote(value)})"` : shQuote(value)}`
    : `$env:${key} = ${psQuote(value)}`).join('\n')
  return { command, certificatePath: config.certificatePath, proxyUrl }
}

export async function launchConfiguredTerminal(config: SetupConfiguration, shell: 'powershell' | 'bash' = 'powershell'): Promise<ReturnType<typeof terminalConfiguration> & { pid?: number }> {
  await fs.access(config.certificatePath)
  const result = terminalConfiguration(config, shell)
  await fs.mkdir(config.directory, { recursive: true })
  const script = path.join(config.directory, shell === 'bash' ? 'openproxyman-session.sh' : 'openproxyman-session.ps1')
  const notice = shell === 'bash' ? "printf '%s\\n' 'OpenProxyman session configured. Proxy and CA variables apply only to this terminal.'" : "Write-Host 'OpenProxyman session configured. Proxy and CA variables apply only to this terminal.'"
  await fs.writeFile(script, result.command + '\n' + notice + '\n', { mode: 0o600 })
  // Visible terminal is intentional: the action explicitly opens a terminal the
  // user can type into. No persistent user/system environment is changed.
  let command: string, args: string[]
  if (process.platform === 'win32' && shell === 'powershell') {
    command = 'powershell.exe'; args = ['-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', script]
  } else if (process.platform === 'win32') {
    const { stdout } = await promisify(execFile)('wsl.exe', ['--exec', 'wslpath', '-a', '-u', script], { windowsHide: true, timeout: 15000 })
    const linuxScript = stdout.trim()
    if (!linuxScript.startsWith('/') || /[\r\n\0]/.test(linuxScript)) throw new Error('WSL could not resolve the terminal configuration path')
    command = 'wsl.exe'
    args = ['--exec', 'bash', '--rcfile', linuxScript, '-i']
  } else {
    command = process.platform === 'darwin' ? 'open' : 'x-terminal-emulator'
    args = process.platform === 'darwin' ? ['-a', 'Terminal', script] : ['-e', 'bash', '--rcfile', script]
  }
  const child = spawn(command, args, { detached: true, stdio: 'ignore', shell: false, windowsHide: false })
  await once(child, 'spawn'); child.on('error', () => undefined); child.unref()
  return { ...result, pid: child.pid }
}

export async function launchConfiguredElectron(config: SetupConfiguration, executable: string): Promise<{ pid?: number; proxyUrl: string; certificatePath: string }> {
  if (!path.isAbsolute(executable)) throw new Error('Select an absolute Electron executable path')
  const actual = await fs.realpath(executable)
  if (!(await fs.stat(actual)).isFile() || process.platform === 'win32' && !actual.toLowerCase().endsWith('.exe')) throw new Error('Select the Electron application executable file')
  await fs.access(config.certificatePath)
  const { proxyUrl, certificatePath } = terminalConfiguration(config)
  const child = spawn(actual, [`--proxy-server=${proxyUrl}`, '--proxy-bypass-list=<-loopback>'], { detached: true, stdio: 'ignore', shell: false, windowsHide: false, env: { ...process.env, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl, NODE_EXTRA_CA_CERTS: certificatePath } })
  await once(child, 'spawn'); child.on('error', () => undefined); child.unref()
  return { pid: child.pid, proxyUrl, certificatePath }
}
