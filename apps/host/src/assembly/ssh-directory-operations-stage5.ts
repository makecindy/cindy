import { sshCodexAuthActions, type SshCodexAuthExecutor } from '../../../desktop/src/main/remote-ssh/sshCodexAuthCore.js';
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
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { sshDirectoryPaths, withSshDirectoryWriteLease } from '../ssh/directory-write-lease.js';
import { captureSshActionTarget } from '../ssh/explicit-action.js';
import { assertSshDocument, generateDocumentWorktreeName, readDocumentSshDraft, withReadySshHost,
  statRemotePath, listRemoteDir, mkdirInSelectedSshDirectory, type SshPhysicalDirectory, type SshLocalDocument } from '../../../desktop/src/main/remote-ssh/sshConnectedPathCore.js';
import { captureSshConfigAdmission, handleSshAccessRequest, handleSshDeviceHostsRequest, normalizeAddInput } from '../../../desktop/src/main/remote-ssh/sshDirectoryActionsCore.js';
import { isDeviceHost, type HostSnapshotWithPrefs } from '../../../desktop/src/main/remote-ssh/remoteSshSnapshotCore.js';
import { remoteConnectionFieldsChanged } from '../../../desktop/src/main/remote-ssh/remoteSshReloadCore.js';
import type { createSshKeyOperations } from '../../../desktop/src/main/remote-ssh/sshKeyOperationsCore.js';
import { buildInstallCommand } from '../../../desktop/src/main/remote-ssh/ssh-keys.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Directory = Parameters<typeof withSshDirectoryWriteLease>[0];
type Pool = Parameters<typeof captureSshActionTarget>[0];
type GitPorts = Parameters<typeof readDocumentSshDraft>[3];
type Model = Parameters<typeof generateDocumentWorktreeName>[2];

interface DirectoryOperationPorts {
  directory: Directory;
  pool: Pool;
  authorizedDirectory(document: SshLocalDocument, id: string, path: string): boolean;
  selectedRoot(document: SshLocalDocument, id: string): SshPhysicalDirectory | null;
  noSessionReferences(id: string): void;
  refreshAfterEdit(id: string, change: 'add' | 'update' | 'remove', original: RemoteHost | undefined,
    check: () => void): Promise<HostSnapshotWithPrefs | null>;
  git: Pick<GitPorts, 'findProjects' | 'isCurrentOwner'>;
  loadModel: Model;
  codexAuth?: SshCodexAuthExecutor;
  localKeys?: ReturnType<typeof createSshKeyOperations>;
  accessTarget(): Parameters<typeof handleSshAccessRequest>[0];
  accessController(): Parameters<typeof handleSshDeviceHostsRequest>[0];
}

export function assembleSshDirectoryOperations(ports: DirectoryOperationPorts, lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void }) {
  const { directory, pool } = ports;
  const files = sshDirectoryPaths(directory.profileDir, directory.homeDir);
  async function disk() {
    const view = await readSshConfigDetailed(files.userConfig, { managedConfigPath: files.managedConfig });
    if (view.diagnostic) throwIpcError('SSH_CONFIG_IO_FAILED', 'The SSH directory is unreadable');
    return view;
  }
  return function capture(document: SshLocalDocument, signal: AbortSignal) {
    assertSshDocument(document);
    const admitted = captureDomainAdmission(directory.profileDir, lease);
    const owner = directory.captureWriteAdmission();
    const selectionScope = () => { assertSshDocument(document); admitted(); owner(); };
    const check = () => { signal.throwIfAborted(); selectionScope(); };
    const ready = <T>(id: string, work: (host: RemoteHost, assertCurrent: () => void) => Promise<T>) =>
      withReadySshHost(id, check, pool.get, async host => (await captureSshActionTarget(pool, host)).assertTarget, work);
    async function mutate(change: 'add' | 'update' | 'remove', raw: unknown) {
      check();
      const id = requireString(requireObject(raw).id, 'id').trim();
      const original = pool.get(id);
      const target = captureSshConfigAdmission(check, () => pool.get(id));
      const initial = await disk();
      target();
      const scopeAdmission = () => { admitted(); owner(); };
      return withSshDirectoryWriteLease({ ...directory, captureWriteAdmission: () => scopeAdmission }, async locked => {
        const scope = () => { scopeAdmission(); locked.assertCurrent(); };
        const active = () => { check(); locked.assertCurrent(); };
        const before = () => { active(); target(); };
        before();
        const latest = await disk();
        before();
        if (latest.managedConfigWriteToken !== initial.managedConfigWriteToken)
          throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'The SSH directory changed while waiting');
        const existing = latest.hosts.find(host => host.id === id);
        if (change === 'add') {
          if (existing || original) throwIpcError('ALREADY_EXISTS', 'The SSH host already exists');
        } else if (!original || !existing || remoteConnectionFieldsChanged(original.config, existing)) {
          throwIpcError('PRECONDITION_FAILED', 'The SSH host is no longer current');
        }
        const input = change === 'remove' ? null : normalizeAddInput(raw, { allowIdentityFileUnchanged: change === 'update' });
        const config: HostConfig | null = input && { id, hostname: input.hostname, port: input.port ?? 22, user: input.user,
          authMethod: input.authMethod ?? 'agent', identityFile: input.identityFileUnchanged ? existing?.identityFile : input.identityFile,
          managedByCindy: true, source: 'ssh-config' };
        if (input?.identityFileUnchanged && !existing?.identityFile) throwIpcError('INVALID_PARAMS', 'No previous identity file');
        const editConnection = config && existing && (existing.hostname !== config.hostname || existing.port !== config.port ||
          existing.user !== config.user || existing.identityFile !== config.identityFile || existing.authMethod !== config.authMethod);
        const commit = () => { before(); ports.noSessionReferences(id); };
        const committedConfig = change === 'add' || change === 'remove' || Boolean(editConnection);
        try {
          if (change === 'add' && config) {
            await addManagedHostWithInclude(config, files.userConfig, files.managedConfig, commit, scope);
          } else if (change === 'remove' || editConnection) {
            if (!existing?.managedByCindy || !latest.managedConfigWriteToken || (editConnection && isDeviceHost(existing)))
              throwIpcError('SSH_CONFIG_OWNERSHIP_REQUIRED', 'This SSH configuration cannot be edited');
            if (change === 'remove') await removeManagedHost(id, files.managedConfig, latest.managedConfigWriteToken, commit);
            else if (config) await updateManagedHostFields(config, files.managedConfig, latest.managedConfigWriteToken, commit);
          }
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          if (code === MANAGED_CONFIG_CONCURRENT_MODIFICATION_CODE)
            throwIpcError('SSH_CONFIG_CONCURRENT_MODIFICATION', 'The SSH directory changed while writing');
          if (code === MANAGED_CONFIG_OWNERSHIP_REQUIRED_CODE)
            throwIpcError('SSH_CONFIG_OWNERSHIP_REQUIRED', 'This SSH configuration cannot be edited');
          throw error;
        }
        const postCommit = committedConfig ? scope : active;
        let host: HostSnapshotWithPrefs | null = null;
        let refreshError: unknown;
        if (committedConfig) {
          try {
            postCommit();
            host = await ports.refreshAfterEdit(id, change, original, postCommit);
          } catch (error) {
            refreshError = error;
          }
        }
        let prefError: unknown;
        try {
          postCommit();
          if (input) await locked.commitPreferences({ type: 'patch', hostId: id, patch: { displayName: input.displayName,
            ...(input.agentProxy !== undefined && { agentProxy: input.agentProxy }) } }, { warn() {} });
          else await locked.commitPreferences({ type: 'remove', hostId: id }, { warn() {} });
        } catch (error) {
          prefError = error;
        }
        if (!committedConfig && prefError === undefined) {
          try {
            postCommit();
            host = await ports.refreshAfterEdit(id, change, original, postCommit);
          } catch (error) {
            refreshError = error;
          }
        }
        if (refreshError !== undefined) {
          active();
          throwIpcError('SSH_CONFIG_RELOAD_REQUIRED', 'Reload the committed SSH configuration');
        }
        if (prefError !== undefined) {
          active();
          throw prefError;
        }
        active();
        if (change === 'remove') return { ok: true };
        if (!host) throwIpcError('SSH_CONFIG_RELOAD_REQUIRED', 'Reload the committed SSH configuration');
        return { host };
      });
    }
    function pathRead(operation: 'stat' | 'list', id: string, path: string) {
      const allowed = (value: string) => {
        check();
        if (!ports.authorizedDirectory(document, id, value)) throwIpcError('PERMISSION_DENIED', 'Directory is outside this document');
      };
      allowed(path);
      return ready(id, async (host, current) => {
        const validate = () => { current(); allowed(path); };
        const value = operation === 'stat' ? await statRemotePath(host, path, validate) : await listRemoteDir(host, path, validate);
        validate();
        allowed(value.resolvedPath);
        return value;
      });
    }
    function localKeys() {
      check();
      if (!ports.localKeys) throwIpcError('PRECONDITION_FAILED', 'No approved local SSH key executor is available');
      return ports.localKeys;
    }
    function captureAuth() {
      check();
      const executor = ports.codexAuth;
      if (!executor) throwIpcError('PRECONDITION_FAILED', 'No authorized SSH login executor is available');
      return (host: RemoteHost, current: () => void) => sshCodexAuthActions(host, () => {
        current();
        if (ports.codexAuth !== executor) throwIpcError('PRECONDITION_FAILED', 'The SSH login executor changed');
      }, executor);
    }
    return {
      add: (raw: unknown) => mutate('add', raw), update: (raw: unknown) => mutate('update', raw),
      remove: (raw: unknown) => mutate('remove', raw), pathRead,
      async checkCodexAuth(id: string) {
        const auth = captureAuth();
        return ready(id, (host, current) => auth(host, current).check());
      },
      async syncCodexAuth(id: string) {
        const auth = captureAuth();
        return ready(id, (host, current) => auth(host, current).sync());
      },
      listLocalKeys: () => localKeys().list(document, check, selectionScope),
      async readPubkey(publicFile: string) {
        const content = await localKeys().read(document, publicFile, check);
        check();
        return { content };
      },
      generateKey(input: Parameters<ReturnType<typeof localKeys>['generate']>[1]) {
        return localKeys().generate(document, input, check, selectionScope);
      },
      addKeyToAgent(input: Parameters<ReturnType<typeof localKeys>['load']>[1]) {
        return localKeys().load(document, input, check);
      },
      buildInstallCommand(id: string, publicFile: string) {
        const selected = localKeys().checkPublic(document, publicFile, check);
        const host = pool.get(id);
        if (!host) throwIpcError('SSH_HOST_NOT_FOUND', 'Unknown SSH host');
        const { user, hostname, port } = host.config;
        return { command: buildInstallCommand(user, hostname, port, selected), platform: process.platform };
      },
      mkdir(id: string, pathname: string) {
        check();
        const original = ports.selectedRoot(document, id);
        if (!original) throwIpcError('PERMISSION_DENIED', 'A physical SSH directory selection is required');
        const { root, dev, ino } = original;
        return ready(id, (host, current) => mkdirInSelectedSshDirectory(host, pathname, { root, dev, ino }, () => {
          current();
          const now = ports.selectedRoot(document, id);
          if (now?.root !== root || now.dev !== dev || now.ino !== ino)
            throwIpcError('PERMISSION_DENIED', 'The selected SSH directory changed');
        }));
      },
      access(raw: unknown) {
        check();
        const target = ports.accessTarget();
        const scope = () => {
          admitted(); owner();
          if (!target || ports.accessTarget() !== target) throwIpcError('PRECONDITION_FAILED', 'SSH access is unavailable');
        };
        return handleSshAccessRequest(target, raw, () => { check(); scope(); }, scope);
      },
      deviceHosts(raw: unknown) {
        check();
        const controller = ports.accessController();
        const scope = () => {
          admitted(); owner();
          if (!controller || ports.accessController() !== controller) throwIpcError('PRECONDITION_FAILED', 'SSH controller is unavailable');
        };
        return handleSshDeviceHostsRequest(controller, raw, () => { check(); scope(); }, scope);
      },
      draftGit(raw: unknown) {
        return readDocumentSshDraft(document, raw, (id, path) => { check(); return ports.authorizedDirectory(document, id, path); },
          { ...ports.git, getHost: pool.get, captureReady: async id => {
            const host = pool.get(id);
            if (!host) throwIpcError('SSH_NOT_CONNECTED', 'The SSH draft connection is unavailable');
            return (await captureSshActionTarget(pool, host)).assertTarget;
          } });
      },
      generateName(raw: unknown) {
        const beforeDispatch = { source: document.source, current() { check(); return true; } };
        return generateDocumentWorktreeName(beforeDispatch, raw, ports.loadModel, () => {
          signal.throwIfAborted();
          assertSshDocument(document);
          if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
          else admitted();
        });
      },
    };
  };
}
