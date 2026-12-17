import type { AuthRegion } from '@cindy/auth-client';
import { isAppSessionBoundaryPending, peekCommittedAppSession } from '../../../../desktop/src/main/appSessionState.js';
import type { assembleSshDirectoryOperations } from '../../assembly/ssh-directory-operations-stage5.js';
import { readAuthEndpoints, trustedServiceUrl } from '../../auth/endpoints.mjs';
import type { createOwnedSshRuntime } from '../../ssh/owned-runtime.js';
import type { LocalWindowAuthority } from '../m7/localPreferencesOwner.js';
import type { createCloudSettingsSessionOwner } from '../presweep/cloudSettingsSessionOwner.js';

type Settings = Omit<Parameters<typeof createCloudSettingsSessionOwner>[0], 'profileDir' | 'lease'>;
type Operations = Parameters<typeof assembleSshDirectoryOperations>[0];
type Runtime = Pick<ReturnType<typeof createOwnedSshRuntime>, 'reload' | 'withCaller'>;
type Pool = Operations['pool'];
type WindowAuthority = Omit<LocalWindowAuthority, 'admission'> & {
  admission(): (NonNullable<ReturnType<LocalWindowAuthority['admission']>> & { assertDeliveryCurrent?(): void }) | null;
};

export interface CloudSshRuntimePorts {
  window: WindowAuthority;
  cloud?: Pick<Settings, 'lifetime' | 'outboundFetch' | 'keepAlive'> & {
    configDir?: string;
    committed(): { userId: string; realm: AuthRegion; deviceId: string; accessToken: string } | null;
  };
  ssh?: Pick<Operations, 'directory' | 'noSessionReferences' | 'loadModel'> & {
    active(): { runtime: Runtime; pool: Pool } | null;
  };
}

function unavailable(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] SSH owner unavailable');
}

function settings(window: WindowAuthority, cloud: NonNullable<CloudSshRuntimePorts['cloud']>): Settings {
  const { lifetime, outboundFetch, keepAlive } = cloud;
  return {
    lifetime, outboundFetch, keepAlive,
    identity() {
      if (lifetime.aborted || isAppSessionBoundaryPending()) return null;
      const session = peekCommittedAppSession();
      const account = cloud.committed();
      const owner = window.owner();
      if (!account?.userId || !account.accessToken || !account.deviceId || session?.mode !== 'cloud' ||
          account.userId !== session.dataOwnerId || account.userId !== owner.dataOwnerId ||
          session.generation !== owner.ownerGeneration || (account.realm !== 'cn' && account.realm !== 'global')) return null;
      const baseUrl = trustedServiceUrl(readAuthEndpoints(account.realm, cloud.configDir).cloudInstanceApiBaseUrl);
      if (!baseUrl) return null;
      const generation = session.generation;
      const key = JSON.stringify([account.userId, generation, account.realm, account.deviceId, baseUrl]);
      return { key, generation, baseUrl, accessToken: account.accessToken };
    },
  };
}

function directoryPorts(window: WindowAuthority, ssh: NonNullable<CloudSshRuntimePorts['ssh']>) {
  const { pool, runtime } = ssh.active() ?? unavailable();
  const { directory } = ssh;
  const original = { ...window.owner() };
  const admission = window.admission();
  function check() {
    const now = ssh.active();
    const owner = window.owner();
    if (!admission || window.admission() !== admission || now?.pool !== pool || now.runtime !== runtime ||
        directory.profileDir !== window.profileDir || !original.dataOwnerId || original.dataOwnerId !== owner.dataOwnerId ||
        owner.ownerGeneration !== original.ownerGeneration || isAppSessionBoundaryPending()) unavailable();
  }
  check();
  const refreshAfterEdit: Operations['refreshAfterEdit'] = async (id, change, before, assertCurrent) => {
    const validate = () => { check(); assertCurrent(); };
    validate();
    if (pool.get(id) !== before) unavailable();
    const snapshot = await runtime.withCaller(validate, () => runtime.reload());
    validate();
    const host = snapshot.hosts.find(row => row.config.id === id);
    if (snapshot.diagnostic || (change === 'remove' ? !!host : !host)) unavailable();
    return host ?? null;
  };
  return {
    pool, refreshAfterEdit,
    assertSettingsIdentity() { check(); pool.assertReplyIdentity(); },
    directory: {
      ...directory,
      captureWriteAdmission() {
        check();
        const write = directory.captureWriteAdmission();
        return () => { check(); write(); };
      },
    },
    noSessionReferences(id: string) { check(); ssh.noSessionReferences(id); },
    loadModel: ssh.loadModel,
    authorizedDirectory: () => false,
    selectedRoot: () => null,
    device: () => null,
    git: { findProjects: unavailable, isCurrentOwner: () => false },
  };
}

export function createCloudSshRuntime({ window, cloud, ssh }: CloudSshRuntimePorts) {
  return {
    window,
    ...(cloud && { cloudSettings: settings(window, cloud) }),
    ...(ssh && { ssh: directoryPorts(window, ssh) }),
  };
}
