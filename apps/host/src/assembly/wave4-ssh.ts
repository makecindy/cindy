import { sshAccessFields } from './ssh-access.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { SSH_DIRECTORY_LEASE_CHANNELS, type SshDirectoryLeaseChannel } from '../agent/wave4/sshDirectoryLeaseCore.js';
import { SSH_KEY_ACTION_CHANNELS, type SshKeyActionChannel } from '../agent/wave4/sshKeyActionGrantCore.js';
import { sshCodexSync, sshReads, type SshReadChannel } from '../agent/wave4/sshReadCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { sshHostSnapshotFields } from './models-ssh-mount.js';
import type { HostFamilyAssembly } from './context.js';
import type { Wave4SshServices, wireWave4Ssh } from './wiring/wave4-ssh.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly wave4SshDeviceHosts: HostIpcBinding;
    readonly wave4SshDirectories: ReturnType<typeof wireWave4Ssh>['wave4SshDirectories'];
    readonly wave4SshRead: ReturnType<typeof wireWave4Ssh>['wave4SshRead'];
    readonly wave4SshKeyActions: ReturnType<typeof wireWave4Ssh>['wave4SshKeyActions'];
    readonly wave4SshOwner: Wave4SshServices['captureWave4'];
  }
}

const deviceHosts = 'ssh-device-hosts:request';
const access = 'ssh-access:request';
const [stat, list, mkdir] = SSH_DIRECTORY_LEASE_CHANNELS;
const draftGit = 'git-context:get-for-ssh-draft';
const dismiss = 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade';
const generate = 'worktree:generate-name';
const [addHost, removeHost, updateHost] = ['maker:remote-ssh:add', 'maker:remote-ssh:remove', 'maker:remote-ssh:update'] as const;
const savedHostFields = { 'result|0': { host: 'required' }, ...sshHostSnapshotFields('result|0.host'), 'result|1': { ok: 'required' } } as const;
const [generateKey, loadKey] = SSH_KEY_ACTION_CHANNELS;
const keyActionResult = {
  'result|0': { requestId: 'required' },
  'result|1': { requestId: 'required', begun: 'required' },
  'result|2': { requestId: 'required', settled: 'required' },
} as const;

export const wave4SshAssembly = {
  family: 'wave4-ssh',
  ports: { wave4SshDeviceHosts: 'lazy', wave4SshDirectories: 'lazy', wave4SshOwner: 'lazy', wave4SshRead: 'lazy', wave4SshKeyActions: 'lazy' },
  resultFields: {
    [deviceHosts]: { 'result[]': {
      deviceId: 'required', alias: 'required', hostId: 'required', state: 'required', reason: 'required', blocked: 'required',
    } },
    [access]: sshAccessFields,
    [stat]: {
      'result|0': { selection: 'required' },
      'result|0.selection': { id: 'required', root: 'required', user: 'required', hostname: 'required', port: 'required', ticket: 'required' },
      'result|1': { cancelled: 'required' },
      'result|2': { resolvedPath: 'required', kind: 'required' },
    },
    [list]: {
      result: { resolvedPath: 'required', entries: 'required' },
      'result.entries[]': { name: 'required', kind: 'required' },
    },
    [mkdir]: { result: { resolvedPath: 'required' } },
    [sshReads.list]: {
      result: { keys: 'required', agentAvailable: 'required' },
      'result.keys[]': {
        privateKeyPath: 'required', pubkeyPath: 'required', type: 'required', comment: 'required',
        fingerprintSha256: 'required', inAgent: 'required', mtimeIso: 'required',
      },
    },
    [sshReads.read]: { result: { content: 'required' } },
    [sshReads.display]: { result: { command: 'required', platform: 'required' } },
    [sshReads.status]: { result: { localExists: 'required', remoteExists: 'required', remoteMtime: 'required' } },
    [sshCodexSync]: {
      result: { ok: 'required', daemonRestart: 'required' },
      'result.daemonRestart|0': { ok: 'required', deferred: 'optional' },
      'result.daemonRestart|1': { ok: 'required', reason: 'required' },
    },
    [draftGit]: { result: { kind: 'required', branch: 'required', shortSha: 'required' } },
    [dismiss]: { result: { ok: 'required' } },
    'worktree:generate-name:v2': { result: { name: 'required' } },
    [generate]: { result: { name: 'required' } },
    [addHost]: savedHostFields, [updateHost]: savedHostFields,
    [removeHost]: { result: { ok: 'required' } },
    [generateKey]: keyActionResult,
    [loadKey]: keyActionResult,
  },
  bind(ctx) {
    const bind = (name: typeof access | typeof draftGit | typeof dismiss | typeof generate | typeof addHost | typeof removeHost | typeof updateHost): HostIpcBinding => async ([input], req) => {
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
    const read = (name: SshReadChannel): HostIpcBinding => async ([input], req) => {
      const owner = ctx.wave4SshOwner(req);
      if (!owner) throwIpcError('PRECONDITION_FAILED', 'Local document unavailable');
      return ctx.wave4SshRead(name, req, owner.scope, input);
    };
    const keyAction = (name: SshKeyActionChannel): HostIpcBinding => async ([input, step], req) => {
      const owner = ctx.wave4SshOwner(req);
      if (!owner) throwIpcError('PRECONDITION_FAILED', 'Local document unavailable');
      return ctx.wave4SshKeyActions(name, req, owner.scope, input, step);
    };
    const directory = (name: SshDirectoryLeaseChannel): HostIpcBinding => (args, req) => {
      const dispatch = ctx.wave4SshDirectories?.[name];
      if (!dispatch) throwIpcError('PRECONDITION_FAILED', 'Original SSH window unavailable');
      return dispatch(args, req);
    };
    return {
      [deviceHosts]: (args, request) => ctx.wave4SshDeviceHosts(args, request),
      [access]: bind(access),
      [stat]: directory(stat), [list]: directory(list), [mkdir]: directory(mkdir),
      [draftGit]: bind(draftGit), [dismiss]: bind(dismiss), [generate]: bind(generate), 'worktree:generate-name:v2': bind(generate),
      [addHost]: bind(addHost), [removeHost]: bind(removeHost), [updateHost]: bind(updateHost),
      [generateKey]: keyAction(generateKey), [loadKey]: keyAction(loadKey),
      [sshReads.list]: read(sshReads.list),
      [sshReads.read]: read(sshReads.read),
      [sshReads.display]: read(sshReads.display),
      [sshReads.status]: read(sshReads.status),
      [sshCodexSync]: read(sshCodexSync),
    };
  },
} satisfies HostFamilyAssembly;
