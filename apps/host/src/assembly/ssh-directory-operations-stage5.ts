import { sshCodexAuthActions, type SshCodexAuthExecutor } from '../../../desktop/src/main/remote-ssh/sshCodexAuthCore.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { createSshSettingsMutator, type SshSettingsPorts } from '../agent/wave4/sshSettingsCore.js';
import { captureSshActionTarget } from '../ssh/explicit-action.js';
import { assertSshDocument, generateDocumentWorktreeName, readDocumentSshDraft, withReadySshHost,
  statRemotePath, listRemoteDir, mkdirInSelectedSshDirectory, type SshPhysicalDirectory, type SshLocalDocument } from '../../../desktop/src/main/remote-ssh/sshConnectedPathCore.js';
import { handleSshAccessRequest, handleSshDeviceHostsRequest } from '../../../desktop/src/main/remote-ssh/sshDirectoryActionsCore.js';
import type { createSshKeyOperations } from '../../../desktop/src/main/remote-ssh/sshKeyOperationsCore.js';
import { buildInstallCommand } from '../../../desktop/src/main/remote-ssh/ssh-keys.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type GitPorts = Parameters<typeof readDocumentSshDraft>[3];
type Model = Parameters<typeof generateDocumentWorktreeName>[2];

interface DirectoryOperationPorts extends SshSettingsPorts {
  authorizedDirectory(document: SshLocalDocument, id: string, path: string): boolean;
  selectedRoot(document: SshLocalDocument, id: string): SshPhysicalDirectory | null;
  git: Pick<GitPorts, 'findProjects' | 'isCurrentOwner'>;
  loadModel: Model;
  codexAuth?: SshCodexAuthExecutor;
  localKeys?: ReturnType<typeof createSshKeyOperations>;
  accessTarget(): Parameters<typeof handleSshAccessRequest>[0];
  accessController(): Parameters<typeof handleSshDeviceHostsRequest>[0];
}

export function assembleSshDirectoryOperations(ports: DirectoryOperationPorts, lease: DomainAdmissionLease & { assertDeliveryCurrent?(): void }) {
  const { directory, pool } = ports;
  return function capture(document: SshLocalDocument, signal: AbortSignal, peer?: () => void) {
    assertSshDocument(document);
    const admitted = captureDomainAdmission(directory.profileDir, lease);
    const owner = directory.captureWriteAdmission();
    const selectionScope = () => { assertSshDocument(document); admitted(); owner(); };
    const check = () => { signal.throwIfAborted(); selectionScope(); peer?.(); };
    const ready = <T>(id: string, work: (host: RemoteHost, assertCurrent: () => void) => Promise<T>) =>
      withReadySshHost(id, check, pool.get, async host => (await captureSshActionTarget(pool, host)).assertTarget, work);
    const mutate = createSshSettingsMutator(ports, {
      check,
      storage() { admitted(); owner(); peer?.(); },
      delivery() {
        signal.throwIfAborted();
        assertSshDocument(document);
        if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
        else admitted();
      },
    });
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
