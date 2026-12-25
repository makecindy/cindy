import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { closedSshManagementBindings } from '../ipc-bindings/remote-ssh-management.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { SharedWiringServices } from './wiring/services.js';

type Open = (ctx: HostIpcHandlerContext) => { runtime: NonNullable<SharedWiringServices['hostSsh']>; request: HostIpcHandlerContext };
declare module './family-ports.js' {
  interface HostFamilySources { readonly sshManagement?: Open; }
  interface HostFamilyPorts { readonly sshManagement: Open | undefined; }
}

const listFields = {
  'result': { hosts: 'required', warningCount: 'required', diagnostic: 'required' },
  'result.hosts[]': { config: 'required', status: 'required', statusChangedAt: 'required', lastError: 'optional', lastAuthLabel: 'optional', authFailure: 'optional', hostKeyMismatch: 'optional', autoConnect: 'required', hostKeyPinned: 'optional', agentProxy: 'required', agentProxyTunnel: 'required', device: 'optional' },
  'result.hosts[].config': { id: 'required', displayName: 'optional', hostname: 'required', port: 'required', user: 'required', authMethod: 'required', source: 'required', managedByCindy: 'required', managedAliasConflict: 'optional', identityFileConfigured: 'required', identityFileName: 'optional', deviceHost: 'optional' },
  'result.hosts[].authFailure': { kind: 'required', user: 'required', hostname: 'required', identities: 'required', command: 'optional', cause: 'optional' },
  'result.hosts[].hostKeyMismatch': { host: 'required', trusted: 'required', presented: 'required' },
  'result.hosts[].agentProxy|0': { enabled: 'required', mode: 'required', proxyUrl: 'required' },
  'result.hosts[].agentProxy|1': { enabled: 'required', mode: 'required', localHost: 'required', localPort: 'required', remotePort: 'required' },
  'result.hosts[].agentProxyTunnel': { phase: 'required', remotePort: 'optional', lastError: 'optional' },
  'result.hosts[].device': { deviceId: 'required', available: 'required' },
  'result.diagnostic': { kind: 'required' },
} as const;
export function sshHostSnapshotFields(prefix: string) {
  return Object.fromEntries(Object.entries(listFields).flatMap(([path, fields]) =>
    path.startsWith('result.hosts[]') ? [[prefix + path.slice('result.hosts[]'.length), fields]] : []));
}
const probeAgentFields = {
  'result': { probe: 'required' },
  'result.probe': { agentKind: 'required', nodeReady: 'required', nodeVersion: 'required', installed: 'required', installedVersion: 'required', installDir: 'required', binaryPath: 'required', error: 'required' },
} as const;
const runAgentOneShotFields = {
  'result': { result: 'required' },
  'result.result': { stdout: 'required', stderr: 'required', exitCode: 'required', signal: 'optional', durationMs: 'required' },
} as const;
const uninstallAgentFields = {
  'result': { ok: 'required' },
} as const;
const ccMgrListPendingUpgradesFields = {
  'result': { pending: 'required' },
  'result.pending[]': { hostId: 'required', agent: 'required', currentVersion: 'required', availableVersion: 'required' },
} as const;
const ccMgrForceUpgradeFields = {
  'result': { ok: 'required', daemonReady: 'required' },
} as const;
const SSH_FIELDS = {
  'maker:remote-ssh:list': listFields,
  'maker:remote-ssh:reload-config': listFields,
  'maker:remote-ssh:probe-agent': probeAgentFields,
  'maker:remote-ssh:run-agent-one-shot': runAgentOneShotFields,
  'maker:remote-ssh:uninstall-agent': uninstallAgentFields,
  'maker:remote-ssh:cc-mgr-list-pending-upgrades': ccMgrListPendingUpgradesFields,
  'maker:remote-ssh:cc-mgr-force-upgrade': ccMgrForceUpgradeFields,
};

export const modelsSshMountFamily = {
  family: 'models-ssh-mount',
  ports: { sshManagement: 'eager' },
  resultFields: SSH_FIELDS,
  bind(ctx) {
    const handlers: Record<string, HostIpcBinding> = {};
    for (const { channel } of HOST_IPC_FAMILIES['models-ssh-mount']) {
      handlers[channel] = (args, caller) => {
        const endpoint = ctx.sshManagement?.(caller);
        if (!endpoint) throwIpcError('PRECONDITION_FAILED', 'SSH management unavailable');
        const bindings = closedSshManagementBindings({ getSshRuntime: () => endpoint.runtime });
        return bindings[channel](args, endpoint.request);
      };
    }
    return handlers;
  },
} satisfies HostFamilyAssembly;
