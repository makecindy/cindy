import { lstatSync, readFileSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import {
  addManagedHostWithInclude,
  updateManagedHostFields,
  removeManagedHost,
  readSshConfigDetailed,
  MANAGED_CONFIG_CONCURRENT_MODIFICATION_CODE,
  MANAGED_CONFIG_OWNERSHIP_REQUIRED_CODE,
  type HostConfig,
  type RemoteHost,
} from '@cindy/maker-remote-ssh';
import { isDeviceHost, type HostSnapshotWithPrefs } from '../../../../desktop/src/main/remote-ssh/remoteSshSnapshotCore.js';
import { remoteConnectionFieldsChanged } from '../../../../desktop/src/main/remote-ssh/remoteSshReloadCore.js';
import { captureSshConfigAdmission, normalizeAddInput } from '../../../../desktop/src/main/remote-ssh/sshDirectoryActionsCore.js';
import { readSshHostPrefsSnapshot } from '../../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { checkSshDirectoryLocation, sshDirectoryPaths, SshDirectoryWriteUnavailableError,
  type withSshDirectoryWriteLease } from '../../ssh/directory-write-lease.js';
import { forgetCodexRestart } from '../../ssh/codex-restarts.js';
import { pathRevision, type createHostSshPool } from '../../ssh/pool.js';

export interface SshSettingsPorts {
  directory: Parameters<typeof withSshDirectoryWriteLease>[0];
  pool: ReturnType<typeof createHostSshPool>;
  assertSettingsIdentity?(): void;
  registerSettingsReply?(check: Guard): void;
  noSessionReferences(id: string): void;
  refreshAfterEdit(id: string, change: 'add' | 'update' | 'remove', original: RemoteHost | undefined,
    check: () => void): Promise<HostSnapshotWithPrefs | null>;
}

type Change = 'add' | 'update' | 'remove';
type Guard = () => void;
const quiet = { warn() {} };

function changed(): never {
  throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'The SSH directory changed while editing');
}

function matchesInput(config: HostConfig, input: HostConfig) {
  return config.hostname === input.hostname && config.port === input.port && config.user === input.user &&
    config.identityFile === input.identityFile && config.authMethod === input.authMethod;
}

export async function captureDeviceHostConfig(files: ReturnType<typeof sshDirectoryPaths>, id: string) {
  const revisions = new Map<string, string | null>();
  const includes: Guard[] = [];
  let publishedNewManagedFile = false;
  function observePath(file: string) {
    if (revisions.has(file)) return;
    if (revisions.size + includes.length >= 256) changed();
    revisions.set(file, pathRevision(file));
  }
  observePath(files.managedConfig);
  const view = await readSshConfigDetailed(files.userConfig, {
    managedConfigPath: files.managedConfig,
    observePath,
    observeIncludeMatches(_root, _pattern, matches, reread) {
      if (revisions.size + includes.length >= 256) changed();
      includes.push(() => {
        const observed = reread();
        const current = publishedNewManagedFile && observed.length === matches.length + 1
          ? observed.filter(name => name !== files.managedConfig)
          : observed;
        if (current.length !== matches.length || matches.some((name, i) => name !== current[i])) changed();
      });
    },
  });
  if (view.diagnostic) throwIpcError('SSH_CONFIG_IO_FAILED', 'The SSH directory is unreadable');
  function verifyManaged() {
    if (pathRevision(files.managedConfig) !== revisions.get(files.managedConfig)) changed();
  }
  function preparePublication(staged: string, content: string) {
    const next = lstatSync(staged, { bigint: true });
    if (!next.isFile() || !next.ino || next.nlink !== 1n || next.size !== BigInt(Buffer.byteLength(content))) changed();
    const previous = revisions.get(files.managedConfig) === null ? null : statSync(files.managedConfig, { bigint: true });
    const aliases = [files.managedConfig];
    for (const [name, revision] of revisions) {
      if (!previous || revision === null || name === files.managedConfig) continue;
      const file = statSync(name, { bigint: true });
      if (file.dev === previous.dev && file.ino === previous.ino) aliases.push(name);
    }
    return () => {
      for (const name of aliases) {
        const revision = pathRevision(name);
        const file = statSync(name, { bigint: true });
        if (!revision || file.dev !== next.dev || file.ino !== next.ino || file.nlink !== 1n || file.size !== next.size) changed();
        revisions.set(name, revision);
      }
      if (!readFileSync(files.managedConfig).equals(Buffer.from(content))) changed();
      verifyManaged();
      publishedNewManagedFile = previous === null;
    };
  }
  function verify() {
    for (const check of includes) check();
    for (const [file, revision] of revisions) {
      if (pathRevision(file) !== revision) changed();
    }
  }
  verify();
  return { host: view.hosts.find(host => host.id === id), token: view.managedConfigWriteToken, verify, verifyManaged, preparePublication };
}

export function createSshSettingsMutator(ports: SshSettingsPorts, guards: { check: Guard; storage: Guard; delivery: Guard }) {
  const { directory, pool } = ports;
  const files = sshDirectoryPaths(directory.profileDir, directory.homeDir);
  const preferences = () => readSshHostPrefsSnapshot(directory.profileDir, quiet, true);

  async function commit(change: Change, raw: unknown) {
    guards.check();
    ports.assertSettingsIdentity?.();
    if (!directory.captureLaunchFence) throw new SshDirectoryWriteUnavailableError('disabled');
    const id = requireString(requireObject(raw).id, 'id').trim();
    const input = change === 'remove' ? null : normalizeAddInput(raw, { allowIdentityFileUnchanged: change === 'update' });
    const original = pool.get(id);
    const target = captureSshConfigAdmission(guards.check, () => pool.get(id));
    const location = await checkSshDirectoryLocation(directory, undefined, { allowMissingSshDir: change === 'add' });
    target();
    location.assertDeliveryCurrent();
    const { revision } = preferences();
    const initial = await captureDeviceHostConfig(files, id);
    target();
    let publication: Guard | undefined = target;
    const deliver = () => {
      guards.delivery();
      location.assertDeliveryCurrent();
      ports.assertSettingsIdentity?.();
    };
    const writable = () => {
      guards.storage();
      ports.assertSettingsIdentity?.();
      publication?.();
    };
    const receipt = await location.withWriteLease(writable, async locked => {
      locked.assertCurrent();
      initial.verify();
      if (preferences().revision !== revision) changed();
      const existing = initial.host;
      if (change === 'add') {
        if (existing || original) throwIpcError('ALREADY_EXISTS', 'The SSH host already exists');
      } else if (!original || !existing || existing.managedByCindy !== original.config.managedByCindy ||
          remoteConnectionFieldsChanged(original.config, existing)) {
        throwIpcError('PRECONDITION_FAILED', 'The SSH host is no longer current');
      }
      const config: HostConfig | null = input && { id, hostname: input.hostname, port: input.port ?? 22, user: input.user,
        authMethod: input.authMethod ?? 'agent', identityFile: input.identityFileUnchanged ? existing?.identityFile : input.identityFile,
        managedByCindy: true, source: 'ssh-config' };
      if (input?.identityFileUnchanged && !existing?.identityFile) throwIpcError('INVALID_PARAMS', 'No previous identity file');
      const editConnection = config && existing && !matchesInput(existing, config);
      const commit = () => {
        target();
        locked.assertCurrent();
        initial.verify();
        if (preferences().revision !== revision) changed();
        ports.noSessionReferences(id);
      };
      const committedConfig = change !== 'update' || Boolean(editConnection);
      publication = undefined;
      try {
        if (change === 'add' && config) {
          if (location.sshDirMissing) {
            location.ensureSshDir(commit, error => {
              if (error instanceof SshDirectoryWriteUnavailableError || isIpcError(error)) throw error;
              const code = (error as NodeJS.ErrnoException | null)?.code;
              console.warn('SSH directory mkdir failed', {
                code: typeof code === 'string' && Object.hasOwn(constants.errno, code) ? code : 'UNKNOWN',
              });
              throwIpcError('SSH_CONFIG_IO_FAILED', 'The SSH directory is unavailable');
            });
          }
          await addManagedHostWithInclude(config, files.userConfig, files.managedConfig,
            commit, () => { locked.assertCurrent(); initial.verifyManaged(); }, initial.preparePublication);
        } else if (change === 'remove' || editConnection) {
          if (!existing?.managedByCindy || !initial.token || (editConnection && isDeviceHost(existing)))
            throwIpcError('SSH_CONFIG_OWNERSHIP_REQUIRED', 'This SSH configuration cannot be edited');
          if (change === 'remove') await removeManagedHost(id, files.managedConfig, initial.token, commit);
          else if (config) await updateManagedHostFields(config, files.managedConfig, initial.token, commit);
        }
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === MANAGED_CONFIG_CONCURRENT_MODIFICATION_CODE)
          throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'The SSH directory changed while writing');
        if (code === MANAGED_CONFIG_OWNERSHIP_REQUIRED_CODE)
          throwIpcError('SSH_CONFIG_OWNERSHIP_REQUIRED', 'This SSH configuration cannot be edited');
        throw error;
      }
      locked.assertCurrent();
      if (committedConfig) forgetCodexRestart(directory.profileDir, id);
      const current = committedConfig ? await captureDeviceHostConfig(files, id) : initial;
      const seen = current.host;
      if (!config ? !!seen : !seen || !matchesInput(seen, config) || (committedConfig && !seen.managedByCindy))
        throwIpcError('SSH_CONFIG_RELOAD_REQUIRED', 'The SSH alias changed while reloading');
      publication = () => {
        if (!committedConfig) target();
        current.verify();
      };
      locked.assertCurrent();
      let host: HostSnapshotWithPrefs | null = null;
      let refreshFailed = false;
      try {
        host = await ports.refreshAfterEdit(id, change, original, locked.assertCurrent);
      } catch {
        refreshFailed = true;
      }
      locked.assertCurrent();
      if (!committedConfig && (refreshFailed || !host))
        throwIpcError('SSH_CONFIG_RELOAD_REQUIRED', 'Reload the SSH configuration');
      const reloaded = captureSshConfigAdmission(current.verify, () => pool.get(id));
      publication = () => {
        if (!committedConfig) target();
        reloaded();
      };
      const saved = await locked.commitPreferences(input
        ? { type: 'patch', hostId: id, patch: { displayName: input.displayName,
            ...(input.agentProxy !== undefined && { agentProxy: input.agentProxy }) } }
        : { type: 'remove', hostId: id }, quiet, revision).catch(() => {
        locked.assertCurrent();
        throwIpcError('SSH_HOST_PREFS_WRITE_FAILED', 'Reload SSH host preferences before editing again');
      });
      if (refreshFailed || (!host && change !== 'remove')) {
        deliver();
        throwIpcError('SSH_CONFIG_RELOAD_REQUIRED', 'Reload the committed SSH configuration');
      }
      return { host, saved: saved[id], reloaded };
    });
    const reply = () => {
      deliver();
      receipt.reloaded();
      const persisted = preferences().prefs[id];
      if (JSON.stringify(persisted) !== JSON.stringify(receipt.saved)) changed();
      return persisted;
    };
    const pref = reply();
    ports.registerSettingsReply?.(reply);
    if (!receipt.host || change === 'remove') return { ok: true };
    return { host: {
      ...receipt.host,
      config: { ...receipt.host.config, displayName: pref?.displayName?.trim() || id },
      autoConnect: pref?.autoConnect === true,
      agentProxy: pref?.agentProxy?.enabled ? pref.agentProxy : null,
    } };
  }

  return async function mutate(change: Change, raw: unknown) {
    try {
      return await commit(change, raw);
    } catch (error) {
      if (!(error instanceof SshDirectoryWriteUnavailableError)) throw error;
      if (error.reason === 'busy') throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'Another Cindy process is writing the SSH directory');
      if (error.reason === 'disabled' || error.reason === 'legacy-writer')
        throwIpcError('UNSUPPORTED_CAPABILITY', 'This Host cannot write the SSH directory');
      throw error;
    }
  };
}
