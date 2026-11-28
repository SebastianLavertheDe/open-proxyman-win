import * as net from 'node:net'
/** Probe without changing any proxy state. The listener still handles bind races. */
export function availablePort(preferred: number, host = '127.0.0.1'): Promise<number> {
  const tryPort = (port: number): Promise<number> => new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen({ port, host, exclusive: true }, () => {
      const address = probe.address(); const actual = typeof address === 'object' && address ? address.port : port
      probe.close(error => error ? reject(error) : resolve(actual))
    })
  })
  return tryPort(preferred).catch(error => { if (preferred && error.code === 'EADDRINUSE') return tryPort(0); throw error })
}
