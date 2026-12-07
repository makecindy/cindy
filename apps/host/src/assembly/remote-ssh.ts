import { REMOTE_SSH_REPLY_SCOPE, REMOTE_SSH_RESULT_FIELDS, remoteSshIpcBindings } from '../ipc-bindings/remote-ssh.js';
import type { HostFamilyAssembly } from './context.js';

export const remoteSshAssembly: HostFamilyAssembly = {
  ...REMOTE_SSH_REPLY_SCOPE,
  resultFields: REMOTE_SSH_RESULT_FIELDS,
  bind: ctx => remoteSshIpcBindings(ctx.remoteSsh),
};
