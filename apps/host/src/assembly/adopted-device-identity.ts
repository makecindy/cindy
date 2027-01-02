import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { AgentNetNodeIdentityStore } from '../../../desktop/src/main/device-link/agentNetNode.js';
import { resolveRuntimeDeviceId, resolveRuntimeDeviceIdentity } from '../../../desktop/src/main/deviceId.js';
import {
  resolveAdoptedOrHostDeviceId,
  resolveSessionDevice,
} from '../auth/device-identity.mjs';
import { HostRefreshDeferredError } from '../auth/refresh.mjs';
import {
  createHostOfficialAgentNetIdentityStore,
  officialAgentNetDirectoryCachePath,
  type HostAgentNetCredentialStore,
} from '../device-link/agent-net-official-identity.js';

export interface HostAdoptedDeviceIdentityDeps {
  readonly admission: { assertCurrent(): void } | null;
  readonly cutoverSignal?: AbortSignal;
  readonly isProfileHeldSync: () => boolean;
  readonly profileDir: () => string;
  readonly syncDeviceLinkRegistration: () => void;
  readonly readMachineIdSync?: () => string;
}

export interface HostAgentNetIdentityAssemblyInput {
  readonly realm: 'cn' | 'global';
  readonly base: string;
  readonly credentials: () => Promise<HostAgentNetCredentialStore>;
  readonly getSubject: () => string | null;
  readonly isOwnerWritable: (subject: string) => boolean;
}

export function createHostAdoptedDeviceIdentity(deps: HostAdoptedDeviceIdentityDeps) {
  const readMachineIdSync: () => string =
    deps.readMachineIdSync ?? createRequire(import.meta.url)('node-machine-id').machineIdSync;
  const isAdoptedDesktopProfile = deps.admission !== null;

  let remoteIdentityReady = false;
  let remoteIdentityAdopted = false;

  const isAdoptedDesktopIdentityCurrent = (): boolean => {
    const admission = deps.admission;
    if (!admission || deps.cutoverSignal?.aborted === true || deps.isProfileHeldSync()) return false;
    try {
      admission.assertCurrent();
      return true;
    } catch {
      return false;
    }
  };

  const readDesktopDeviceId = (): string =>
    resolveRuntimeDeviceId(readMachineIdSync, '', deps.profileDir());

  const resolveProfileDeviceId = (): string =>
    resolveAdoptedOrHostDeviceId(deps.profileDir(), readDesktopDeviceId, isAdoptedDesktopProfile);

  const resolveSessionDeviceId = (raw: string | null): string =>
    resolveSessionDevice(raw, readDesktopDeviceId, undefined, { adopted: isAdoptedDesktopProfile });

  const isRemoteIdentityReady = (): boolean =>
    remoteIdentityReady && (!remoteIdentityAdopted || isAdoptedDesktopIdentityCurrent());

  const clearRemoteIdentity = (): void => {
    remoteIdentityReady = false;
    remoteIdentityAdopted = false;
  };

  deps.cutoverSignal?.addEventListener(
    'abort',
    () => {
      clearRemoteIdentity();
      deps.syncDeviceLinkRegistration();
    },
    { once: true },
  );

  return {
    isAdoptedDesktopProfile,
    isAdoptedDesktopIdentityCurrent,
    assertAdoptedWritable(): void {
      if (isAdoptedDesktopProfile && !isAdoptedDesktopIdentityCurrent()) {
        throw new HostRefreshDeferredError('Adopted Desktop profile is held or handover is no longer current');
      }
    },
    isAuthHeldByAdoptionLoss: (): boolean => isAdoptedDesktopProfile && !isAdoptedDesktopIdentityCurrent(),
    readDesktopDeviceId,
    resolveProfileDeviceId,
    resolveSessionDeviceId,
    isRemoteIdentityReady,
    clearRemoteIdentity,
    syncIfAdopted(): void {
      if (remoteIdentityAdopted) deps.syncDeviceLinkRegistration();
    },
    setResolvedDevice(canRegister: () => boolean): void {
      const ready = canRegister();
      remoteIdentityAdopted = isAdoptedDesktopProfile;
      remoteIdentityReady = ready;
    },
    activateAccountDevice(): string {
      const desktopId = readDesktopDeviceId();
      const deviceId = resolveAdoptedOrHostDeviceId(deps.profileDir(), () => desktopId, isAdoptedDesktopProfile);
      if (isAdoptedDesktopProfile) {
        if (!isAdoptedDesktopIdentityCurrent()) {
          remoteIdentityAdopted = true;
          remoteIdentityReady = false;
          throw new Error('HOST_PROFILE_ADOPTED_UNAVAILABLE');
        }
        remoteIdentityAdopted = true;
        remoteIdentityReady = true;
        return deviceId;
      }
      remoteIdentityAdopted = false;
      remoteIdentityReady = deviceId !== desktopId;
      return deviceId;
    },
    createAgentNetIdentityPorts(input: HostAgentNetIdentityAssemblyInput): {
      identityStore?: AgentNetNodeIdentityStore;
      directoryCacheFile: () => string | null;
    } {
      const identityStore = isAdoptedDesktopProfile
        ? createHostOfficialAgentNetIdentityStore({
            profileDir: deps.profileDir,
            realm: () => input.realm,
            credentials: input.credentials,
            retiredDeviceIds: () =>
              resolveRuntimeDeviceIdentity(
                readMachineIdSync,
                process.env.XDT_DEVICE_ID_OVERRIDE ?? '',
                deps.profileDir(),
              ).retiredDeviceIds ?? [],
            assertWritable: (subject) => {
              if (!isRemoteIdentityReady() || !isAdoptedDesktopIdentityCurrent() || !input.isOwnerWritable(subject)) {
                throw new Error('AGENT_NET_OWNER_CHANGED');
              }
            },
          })
        : undefined;
      return {
        ...(identityStore ? { identityStore } : {}),
        directoryCacheFile: () => {
          const subject = input.getSubject();
          if (!subject) return null;
          if (isAdoptedDesktopProfile) {
            return officialAgentNetDirectoryCachePath(deps.profileDir(), subject, input.realm, input.base);
          }
          const scope = createHash('sha256').update(JSON.stringify([input.base, subject])).digest('hex').slice(0, 32);
          return path.join(deps.profileDir(), 'agent-net', scope, 'directory.json');
        },
      };
    },
  };
}
