import { access } from 'node:fs/promises';
import { types as utilTypes } from 'node:util';
import {
  commitSshHostPrefs, readSshHostPrefsSnapshot, SshHostPrefsConflictError,
} from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { renameManagedHost, addManagedHostWithInclude, updateManagedHostFields, readSshConfigDetailed, type HostConfig } from '@cindy/maker-remote-ssh';
import type { DeviceControllerBinding } from './deviceControllerOwner.js';
import { sshDirectoryPaths } from './directory-write-lease.js';
import { captureDeviceHostConfig } from '../agent/wave4/sshSettingsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Check = () => void;
type Ports = Pick<DeviceControllerBinding['controllerInstance'], 'upsertHost' | 'hostAliases' | 'hostIdentityFile' | 'keyFileExists' | 'renameHost'>;

function managedConfig(spec: Parameters<Ports['upsertHost']>[0]): HostConfig {
  return {
    id: spec.alias, hostname: spec.hostname, port: spec.port, user: spec.user,
    authMethod: 'key', identityFile: spec.identityFile, hostKeyAlias: spec.hostKeyAlias,
    userKnownHostsFile: spec.userKnownHostsFile, strictHostKeyChecking: true,
    source: 'ssh-config', managedByCindy: true,
  };
}


const PREFS_DIAGNOSTIC_CODES = new Set([
  'EACCES', 'EBUSY', 'EDQUOT', 'EEXIST', 'EINVAL', 'EIO', 'EISDIR', 'ELOOP',
  'EMFILE', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS', 'EXDEV',
]);

function prefsFailureCode(error: unknown): string {
  if (error instanceof SshHostPrefsConflictError) return 'CONFLICT';
  if (error instanceof SyntaxError || (utilTypes.isNativeError(error) && error.name === 'SyntaxError')) return 'INVALID_JSON';
  if (utilTypes.isNativeError(error)) {
    const code = Object.getOwnPropertyDescriptor(error, 'code')?.value;
    if (typeof code === 'string' && PREFS_DIAGNOSTIC_CODES.has(code)) return code;
  }
  return 'UNKNOWN';
}

export function createDeviceHostConfigCore(profile: string, home: string, ports: {
  current(): void;
  pin(alias: string, fingerprint: string, check: Check): Promise<void>;
  referenced(id: string): boolean;
  warn(message: string): void;
}): Ports {
  const files = sshDirectoryPaths(profile, home);
  const keyFileExists = (file: string) => access(file).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  async function saveDisplayName(spec: Parameters<Ports['upsertHost']>[0], assertCurrent: Check): Promise<void> {
    let before: ReturnType<typeof readSshHostPrefsSnapshot>;
    try { before = readSshHostPrefsSnapshot(profile, ports, true); }
    catch (error) {
      ports.warn(`device SSH host name was not saved (stage=read, code=${prefsFailureCode(error)})`);
      return;
    }
    const currentName = before.prefs[spec.alias]?.displayName;
    if (spec.displayName === currentName || (currentName !== undefined && currentName !== spec.previousDisplayName)) return;
    assertCurrent();
    try {
      await commitSshHostPrefs(profile, { type: 'patch', hostId: spec.alias, patch: { displayName: spec.displayName } }, ports,
        { expectedRevision: before.revision, assertWritable: assertCurrent });
    } catch (error) {
      assertCurrent();
      ports.warn(`device SSH host name was not saved (stage=commit, code=${prefsFailureCode(error)})`);
    }
  }
  return {
    keyFileExists,
    async hostAliases() {
      ports.current();
      const view = await readSshConfigDetailed(files.userConfig, { managedConfigPath: files.managedConfig });
      ports.current();
      if (view.diagnostic) throwIpcError('SSH_CONFIG_IO_FAILED', 'SSH directory unavailable');
      return new Map(view.hosts.map(host => [host.id, host.managedByCindy ? host.hostKeyAlias ?? null : null]));
    },
    async hostIdentityFile(alias) {
      ports.current();
      const { host } = await captureDeviceHostConfig(files, alias);
      ports.current();
      return host?.managedByCindy ? host.identityFile ?? null : null;
    },
    async renameHost(from, spec, check) {
      check();
      const view = await captureDeviceHostConfig(files, from);
      check();
      if (!view.host?.managedByCindy || view.host.hostKeyAlias !== spec.hostKeyAlias ||
          view.host.identityFile !== spec.identityFile || !view.token) return 'missing';
      if ((await captureDeviceHostConfig(files, spec.alias)).host) return 'alias-taken';
      const prefs = () => readSshHostPrefsSnapshot(profile, ports, true);
      const before = prefs();
      if (before.prefs[spec.alias]) return 'alias-taken';
      if (ports.referenced(from) || ports.referenced(spec.alias)) return 'in-use';
      const available = () => {
        ports.current();
        check();
        if (ports.referenced(from) || ports.referenced(spec.alias))
          throwIpcError('PRECONDITION_FAILED', 'SSH alias is referenced by a session');
      };
      const guard = () => {
        available();
        view.verify();
        if (prefs().revision !== before.revision)
          throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'SSH preferences changed');
      };
      guard();
      await ports.pin(spec.hostKeyAlias, spec.hostKeyFingerprint, guard);
      guard();
      await renameManagedHost(from, managedConfig(spec), files.managedConfig, view.token, guard);
      available();
      if (before.prefs[from]) {
        await commitSshHostPrefs(profile, { type: 'move', from, to: spec.alias }, ports,
          { expectedRevision: before.revision, assertWritable: available });
      }
      available();
      return 'renamed';
    },
    async upsertHost(spec, options, check) {
      check();
      const view = await captureDeviceHostConfig(files, spec.alias);
      const guard = () => { check(); ports.current(); view.verify(); };
      guard();
      const previous = view.host;
      if (!previous && options.expectPresent) return 'missing';
      if (previous && (!previous.managedByCindy || previous.hostKeyAlias !== spec.hostKeyAlias ||
          (previous.identityFile !== spec.identityFile && (!previous.identityFile || await keyFileExists(previous.identityFile)))))
        return 'alias-taken';
      const config = managedConfig(spec);
      guard();
      await ports.pin(spec.hostKeyAlias, spec.hostKeyFingerprint, guard);
      guard();
      const same = previous && previous.hostname === config.hostname && previous.port === config.port &&
        previous.user === config.user && previous.authMethod === 'key' && previous.identityFile === config.identityFile &&
        previous.userKnownHostsFile === config.userKnownHostsFile && previous.strictHostKeyChecking === true;
      if (!previous) {
        await addManagedHostWithInclude(config, files.userConfig, files.managedConfig, guard,
          () => { check(); ports.current(); view.verifyManaged(); }, view.preparePublication);
      } else if (!same) {
        if (!view.token) throwIpcError('SSH_CONFIG_OWNERSHIP_REQUIRED', 'Managed SSH configuration unavailable');
        await updateManagedHostFields(config, files.managedConfig, view.token, guard);
      }
      check();
      const published = await captureDeviceHostConfig(files, spec.alias);
      const actual = published.host;
      if (!actual?.managedByCindy || actual.hostKeyAlias !== spec.hostKeyAlias ||
          actual.identityFile !== spec.identityFile || actual.hostname !== spec.hostname || actual.port !== spec.port ||
          actual.user !== spec.user || actual.strictHostKeyChecking !== true || actual.userKnownHostsFile !== spec.userKnownHostsFile)
        throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'Device SSH configuration changed');
      const current = () => { check(); ports.current(); published.verify(); };
      current();
      await saveDisplayName(spec, current);
      current();
      return previous ? same ? 'unchanged' : 'updated' : 'created';
    },
  };
}
