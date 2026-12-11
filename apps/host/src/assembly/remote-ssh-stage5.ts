import { createStage5Directory, type SshDirectoryRuntime } from '../ssh/stage5-directory.js';
import { createSshAgentTransport, type SshAgentPlatform } from '../../../desktop/src/main/remote-ssh/remoteSshAgentTransportCore.js';
import { captureSshActionTarget } from '../ssh/explicit-action.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { RemoteHost, RemoteAgentKind } from '@cindy/maker-remote-ssh';
import { createSshAgentActions, type SshAgentActions } from '../../../desktop/src/main/remote-ssh/remoteSshActionsCore.js';
import { createSshUpgradeRegistry, createSshUpgradeSessions } from '../../../desktop/src/main/remote-ssh/remoteSshUpgradeCore.js';
import { reloadSshDirectory } from '../../../desktop/src/main/remote-ssh/remoteSshReloadCore.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { withSshDirectoryWriteLease } from '../ssh/directory-write-lease.js';

type DirectoryOptions = Parameters<typeof withSshDirectoryWriteLease>[0];

interface Stage5SshPorts {
  directoryRuntime: SshDirectoryRuntime;
  // Capture the confirmed connection, host key and caller scope. Each multi-step
  // port must call check immediately before writing or exposing account data.
  pool: Parameters<typeof captureSshActionTarget>[0];
  platform: SshAgentPlatform;
  managerActions(host: RemoteHost, check: () => void, signal?: AbortSignal):
    Pick<SshAgentActions, 'closeSessions' | 'upgrade' | 'ensureDaemon' | 'reportDaemonFailure'>;
}

export function createStage5RemoteSsh(
  directory: DirectoryOptions,
  ports: Stage5SshPorts,
  publish: Parameters<typeof createSshUpgradeRegistry>[0],
  admission?: DomainAdmissionLease | null,
) {
  const view = createStage5Directory(directory.profileDir, directory.homeDir, ports.pool.directory, ports.directoryRuntime);
  const sessions = createSshUpgradeSessions();
  const upgrades = createSshUpgradeRegistry(publish);
  let registryOwner: (() => void) | undefined;
  function captureWriteAdmission() {
    const checkLease = captureDomainAdmission(directory.profileDir, admission);
    const checkOwner = directory.captureWriteAdmission();
    return () => { checkLease(); checkOwner(); };
  }
  function checkRegistryOwner() {
    const check = captureWriteAdmission();
    check();
    registryOwner ??= check;
    registryOwner();
  }
  const options = { ...directory, captureWriteAdmission };
  async function actions(hostId: string, signal?: AbortSignal) {
    const checkOwner = captureWriteAdmission();
    signal?.throwIfAborted();
    checkOwner();
    const host = ports.pool.get(hostId);
    if (!host) throwIpcError('SSH_HOST_NOT_FOUND', `unknown host: ${hostId}`);
    if (host.getStatus() !== 'ready') throwIpcError('SSH_NOT_CONNECTED', 'The SSH connection is not ready');
    const identity = await captureSshActionTarget(ports.pool, host);
    const check = () => { signal?.throwIfAborted(); checkOwner(); identity.assertTarget(); };
    check();
    const target: SshAgentActions = {
      assertCurrent: check,
      ...createSshAgentTransport(host, ports.platform, check, signal),
      ...ports.managerActions(host, check, signal),
    };
    return { agent: createSshAgentActions(hostId, target), check };
  }
  return {
    reload: () => withSshDirectoryWriteLease(options, lease => reloadSshDirectory(view, lease.assertCurrent)),
    list: () => withSshDirectoryWriteLease(options, async lease => {
      await view.ensureHydrated(lease.assertCurrent);
      lease.assertCurrent();
      await view.refreshPinned(lease.assertCurrent);
      lease.assertCurrent();
      return view.snapshot();
    }),
    registerPending(entry: Parameters<typeof upgrades.setPending>[0]) {
      checkRegistryOwner();
      upgrades.setPending(entry);
    },
    listPending() {
      checkRegistryOwner();
      return { pending: upgrades.listPendingCcMgrUpgrades() };
    },
    dismissPending(hostId: string, agent: 'cc' | 'pi') {
      checkRegistryOwner();
      upgrades.dismissPendingCcMgrUpgrade(hostId, agent);
      return { ok: true as const };
    },
    probe: async (id: string, kind: RemoteAgentKind, signal?: AbortSignal) => (await actions(id, signal)).agent.probe(kind),
    oneShot: async (id: string, kind: RemoteAgentKind, prompt: string, signal?: AbortSignal) => (await actions(id, signal)).agent.oneShot(kind, prompt),
    uninstall: async (id: string, kind: RemoteAgentKind, signal?: AbortSignal) => (await actions(id, signal)).agent.uninstall(kind),
    isUpgradeInFlight: sessions.has,
    async forceUpgrade(id: string, agent: 'cc' | 'pi', sessionId?: string, signal?: AbortSignal) {
      const target = await actions(id, signal);
      target.check();
      return sessions.run(sessionId, () => target.agent.forceUpgrade(agent, sessionId));
    },
  };
}
