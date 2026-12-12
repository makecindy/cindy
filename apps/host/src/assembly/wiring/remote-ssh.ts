import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type RemoteSshServices = Pick<SharedWiringServices, 'hostSsh'>;

export function wireRemoteSsh(ports: RemoteSshServices) {
  return {
    remoteSsh: { getSshRuntime: () => ports.hostSsh },
  } satisfies Partial<HostAssemblySources>;
}
