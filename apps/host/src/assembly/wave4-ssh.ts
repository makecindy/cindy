import { sshAccessFields } from './ssh-access.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { Wave4SshServices } from './wiring/wave4-ssh.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly wave4SshOwner: Wave4SshServices['captureWave4'];
  }
}

const access = 'ssh-access:request';
const draftGit = 'git-context:get-for-ssh-draft';
const dismiss = 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade';
const generate = 'worktree:generate-name';

export const wave4SshAssembly = {
  family: 'wave4-ssh',
  ports: { wave4SshOwner: 'lazy' },
  resultFields: {
    [access]: sshAccessFields,
    [draftGit]: { result: { kind: 'required', branch: 'required', shortSha: 'required' } },
    [dismiss]: { result: { ok: 'required' } },
    [generate]: { result: { name: 'required' } },
  },
  bind(ctx) {
    const bind = (name: typeof access | typeof draftGit | typeof dismiss | typeof generate): HostIpcBinding => async ([input], req) => {
      const owner = ctx.wave4SshOwner(req);
      const db = getCurrentDbClientSnapshot();
      if (!owner || !db || db.userId !== req.owner.dataOwnerId || !req.registerReplyCheck)
        throwIpcError('PRECONDITION_FAILED', 'Local document unavailable');
      const deliver = () => {
        owner.scope.assertCurrent();
        if (getCurrentDbClientSnapshot() !== db) throwIpcError('PRECONDITION_FAILED', 'Account database changed');
      };
      req.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
      owner.scope.assertBeforeCommit();
      const run = owner.operation('cloudSsh', name);
      if (!run) throwIpcError('UNSUPPORTED_CAPABILITY', 'Local operation unavailable');
      const result = await run(input);
      deliver();
      return result;
    };
    return { [access]: bind(access), [draftGit]: bind(draftGit), [dismiss]: bind(dismiss), [generate]: bind(generate) };
  },
} satisfies HostFamilyAssembly;
