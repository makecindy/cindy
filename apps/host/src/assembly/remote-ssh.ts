import { REMOTE_SSH_REPLY_SCOPE, REMOTE_SSH_RESULT_FIELDS, remoteSshIpcBindings, type RemoteSshDeps } from '../ipc-bindings/remote-ssh.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly remoteSsh?: RemoteSshDeps; }
  interface HostFamilyPorts { readonly remoteSsh: RemoteSshDeps; }
}

export const remoteSshAssembly = {
  ports: { remoteSsh: s => ({ getSshRuntime: () => s.remoteSsh?.getSshRuntime() ?? null }) },
  ...REMOTE_SSH_REPLY_SCOPE,
  nativeOwnerPushChannels: ['maker:remote-ssh:status-changed', 'maker:remote-ssh:cc-mgr-upgrade-available'],
  resultFields: REMOTE_SSH_RESULT_FIELDS,
  bind: ctx => remoteSshIpcBindings(ctx.remoteSsh),
} satisfies HostFamilyAssembly;
