import type { ClientTLSIdentity } from '@shared/protocol'
import { matchHost } from './rules'
export function clientTLSIdentityFor(identities: ClientTLSIdentity[], host: string, port?: number): ClientTLSIdentity | undefined {
 return identities.find(identity => identity.enabled !== false && (!identity.port || identity.port === port) && matchHost(identity.host,host))
}
