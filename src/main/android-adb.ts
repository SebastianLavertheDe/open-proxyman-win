import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import * as forge from 'node-forge'

export type AdbRunner = (args: string[]) => Promise<string>
export interface AndroidActionOptions { stateDirectory?: string }
export interface AndroidActionResult { message: string; systemCertificate?: boolean; canRestore?: boolean }
interface AndroidSystemState { version: 1; id: string; remote: string; marker: string; previousProxy: string; mounts: { pid: number; target: string }[] }
const deviceLocks = new Map<string, Promise<unknown>>()
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'"'"'`)}'`

export async function androidDevices(run: AdbRunner): Promise<{id:string;model:string}[]> {
  return (await run(['devices', '-l'])).split(/\r?\n/).slice(1).filter(line => /^\S+\s+device(?:\s|$)/.test(line)).map(line => ({ id: line.split(/\s/)[0], model: /model:(\S+)/.exec(line)?.[1] ?? line.split(/\s/)[0] }))
}

/** The Android certificate store expects OpenSSL's old (MD5) X509_NAME hash. */
export async function androidCertificateName(file: string): Promise<string> {
  const pem = await fs.readFile(file, 'utf8')
  const f = forge as unknown as {
    pem: { decode(text: string): { body: string }[] }
    asn1: { fromDer(der: string): { value: unknown[] }; toDer(value: unknown): { getBytes(): string } }
  }
  const root = f.asn1.fromDer(f.pem.decode(pem)[0].body)
  const tbs = root.value[0] as { value: { tagClass: number; type: number }[] }
  const hasVersion = tbs.value[0].tagClass === 128 && tbs.value[0].type === 0
  const subject = tbs.value[hasVersion ? 5 : 4]
  const digest = createHash('md5').update(Buffer.from(f.asn1.toDer(subject).getBytes(), 'binary')).digest()
  return digest.readUInt32LE(0).toString(16).padStart(8, '0') + '.0'
}

export async function androidAction(run: AdbRunner, certificate: () => string, id: string, action: string, host?: string, port?: number, options: AndroidActionOptions = {}): Promise<AndroidActionResult> {
  if (!id || !/^[A-Za-z0-9_.:-]+$/.test(id)) throw new Error('Select an Android device')
  if (action === 'install') {
    await run(['-s', id, 'push', certificate(), '/sdcard/Download/openproxyman-ca.crt'])
    await run(['-s', id, 'shell', 'am', 'start', '-a', 'android.settings.SECURITY_SETTINGS'])
    return { message: 'Certificate copied to Download/openproxyman-ca.crt. In Android Security settings, choose Install a certificate > CA certificate and select this file. Android requires confirmation on the device; apps must trust user CAs.' }
  }
  if (action === 'proxy' || action === 'restore') {
    const address = action === 'proxy' ? proxyAddress(host, port) : ':0'
    await run(['-s', id, 'shell', 'settings', 'put', 'global', 'http_proxy', address])
    return { message: action === 'restore' ? 'Android proxy removed.' : 'Android proxy configured. Relaunch the app to capture traffic.' }
  }
  if (!['system-install', 'system-restore', 'status'].includes(action)) throw new Error('Unknown Android action')
  const before = deviceLocks.get(id) ?? Promise.resolve()
  const operation = before.catch(() => undefined).then(() => systemAction(run, certificate, id, action, host, port, options))
  deviceLocks.set(id, operation)
  try { return await operation } finally { if (deviceLocks.get(id) === operation) deviceLocks.delete(id) }
}

function proxyAddress(host?: string, port?: number): string {
  if (!host || !/^[a-zA-Z0-9.:-]+$/.test(host) || !Number.isInteger(port) || port! < 1 || port! > 65535) throw new Error('Enter a valid reachable host and port')
  return `${host.includes(':') ? `[${host}]` : host}:${port}`
}

async function systemAction(run: AdbRunner, certificate: () => string, id: string, action: string, host: string | undefined, port: number | undefined, options: AndroidActionOptions): Promise<AndroidActionResult> {
  if (!options.stateDirectory) throw new Error('Android setup state directory is unavailable.')
  const stateFile = path.join(options.stateDirectory, createHash('sha256').update(id).digest('hex') + '.json')
  const shell = (script: string): Promise<string> => run(['-s', id, 'shell', 'sh', '-c', shellQuote(script)])
  let state: AndroidSystemState | null = null
  try { state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as AndroidSystemState } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Android setup state cannot be read. Preserve the state file before retrying.') }
  if (state && (state.id !== id || state.version !== 1 || !/^\/data\/local\/tmp\/openproxyman-ca-[a-f0-9]{16}$/.test(state.remote) || !/^\.openproxyman-[a-f0-9]{16}$/.test(state.marker) || !Array.isArray(state.mounts) || state.mounts.some(m => !Number.isInteger(m.pid) || m.pid < 1 || !['/system/etc/security/cacerts', '/apex/com.android.conscrypt/cacerts'].includes(m.target)))) throw new Error('Android setup state is invalid; no device changes were made.')
  if (action === 'status') return { message: state ? 'A reversible system CA setup is recorded for this device. Restore it before changing certificates; mounts are temporary and may disappear after an emulator restart.' : 'No system CA setup is recorded for this device.', systemCertificate: !!state, canRestore: !!state }
  const qemu = (await run(['-s', id, 'shell', 'getprop', 'ro.kernel.qemu'])).trim()
  const bootQemu = qemu === '1' ? '1' : (await run(['-s', id, 'shell', 'getprop', 'ro.boot.qemu'])).trim()
  if (bootQemu !== '1') throw new Error('System CA setup is only available on Android emulators. Use user CA installation for physical devices.')
  if ((await run(['-s', id, 'shell', 'id', '-u'])).trim() !== '0') throw new Error('This emulator does not provide a root ADB shell. Use a root-capable AOSP emulator and enable adb root yourself, or install a user CA. OpenProxyman does not root devices.')
  if (action === 'system-restore') {
    if (!state) return { message: 'No recorded system CA setup to restore.', systemCertificate: false, canRestore: false }
    await restoreSystemState(shell, state)
    await fs.rm(stateFile, { force: true })
    return { message: 'System CA overlays removed and the previous Android proxy restored. Relaunch affected apps. No original system certificate files were changed.', systemCertificate: false, canRestore: false }
  }
  if (state) throw new Error('Restore the recorded system CA setup before installing another certificate.')
  const address = proxyAddress(host, port)
  const certName = await androidCertificateName(certificate())
  const token = randomBytes(8).toString('hex'), remote = `/data/local/tmp/openproxyman-ca-${token}`, marker = `.openproxyman-${token}`
  const targets = (await shell('for d in /system/etc/security/cacerts /apex/com.android.conscrypt/cacerts; do [ ! -d "$d" ] || printf "%s\\n" "$d"; done')).split(/\r?\n/).filter(t => ['/system/etc/security/cacerts', '/apex/com.android.conscrypt/cacerts'].includes(t))
  if (!targets.length) throw new Error('No supported Android system CA store was found.')
  await shell('command -v nsenter >/dev/null || { echo "nsenter is required for reversible Android CA mounts" >&2; exit 1; }')
  const zygotes = (await shell('pidof zygote zygote64 2>/dev/null || true')).split(/\s+/).filter(v => /^\d+$/.test(v)).map(Number)
  const pids = [...new Set([1, ...zygotes])]
  state = { version: 1, id, remote, marker, previousProxy: (await run(['-s', id, 'shell', 'settings', 'get', 'global', 'http_proxy'])).trim(), mounts: [] }
  await fs.mkdir(options.stateDirectory, { recursive: true })
  await fs.writeFile(stateFile, JSON.stringify(state), { mode: 0o600 })
  try {
    await shell(`mkdir -m 700 ${shellQuote(remote)}`)
    await run(['-s', id, 'push', certificate(), `${remote}/certificate.pem`])
    for (const [index, target] of targets.entries()) {
      const overlay = `${remote}/store${index}`
      await shell(`mkdir -m 755 ${shellQuote(overlay)} && cp -a ${shellQuote(target)}/. ${shellQuote(overlay)}/ && cp ${shellQuote(remote + '/certificate.pem')} ${shellQuote(overlay + '/' + certName)} && chmod 644 ${shellQuote(overlay + '/' + certName)} && chown 0:0 ${shellQuote(overlay + '/' + certName)} && touch ${shellQuote(overlay + '/' + marker)} && (chcon --reference=${shellQuote(target)} ${shellQuote(overlay)} 2>/dev/null || true) && (chcon u:object_r:system_file:s0 ${shellQuote(overlay + '/' + certName)} 2>/dev/null || true)`)
      for (const pid of pids) {
        const already = (await shell(`nsenter -t ${pid} -m -- sh -c ${shellQuote(`[ -f ${shellQuote(target + '/' + marker)} ] && echo mounted || true`)}`)).trim()
        if (already === 'mounted') continue
        state.mounts.push({ pid, target })
        await fs.writeFile(stateFile, JSON.stringify(state), { mode: 0o600 })
        await shell(`nsenter -t ${pid} -m -- mount --bind ${shellQuote(overlay)} ${shellQuote(target)}`)
        const check = (await shell(`nsenter -t ${pid} -m -- sh -c ${shellQuote(`[ -r ${shellQuote(target + '/' + certName)} ] && [ -f ${shellQuote(target + '/' + marker)} ] && echo verified`)}`)).trim()
        if (check !== 'verified') throw new Error('Android did not expose the installed CA in the selected namespace.')
      }
    }
    await run(['-s', id, 'shell', 'settings', 'put', 'global', 'http_proxy', address])
    return { message: 'System CA overlays installed in the emulator init/zygote namespaces and proxy configured. Fully relaunch target apps. Certificate pinning and custom trust stores still require app-specific setup. Restore System Setup removes these temporary overlays and restores your previous proxy; overlays do not survive emulator reboot.', systemCertificate: true, canRestore: true }
  } catch (error) {
    try { await restoreSystemState(shell, state); await fs.rm(stateFile, { force: true }) }
    catch { throw new Error(`System CA setup failed and rollback is incomplete. Keep this device connected and use Restore System Setup. ${String(error)}`) }
    throw new Error(`System CA setup failed; recorded changes were rolled back. ${String(error)}`)
  }
}

async function restoreSystemState(shell: (script: string) => Promise<string>, state: AndroidSystemState): Promise<void> {
  const failures: string[] = []
  for (const mount of [...state.mounts].reverse()) {
    try { await shell(`if [ -d /proc/${mount.pid} ]; then nsenter -t ${mount.pid} -m -- sh -c ${shellQuote(`if [ -f ${shellQuote(mount.target + '/' + state.marker)} ]; then umount ${shellQuote(mount.target)}; fi`)}; fi`) }
    catch { failures.push(`mount ${mount.pid}:${mount.target}`) }
  }
  const proxy = state.previousProxy
  try { await shell(proxy && proxy !== 'null' ? `settings put global http_proxy ${shellQuote(proxy)}` : 'settings delete global http_proxy') } catch { failures.push('previous proxy') }
  if (failures.length) throw new Error(`Could not restore ${failures.join(', ')}.`)
  await shell(`rm -rf ${shellQuote(state.remote)}`)
}
