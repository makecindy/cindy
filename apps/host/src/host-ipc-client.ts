import {
  HOST_IPC_CONTRACT_HEADER, HOST_IPC_DEFAULT_TIMEOUT_MS, HOST_IPC_MANIFEST_PATH, HOST_IPC_MANIFEST_TIMEOUT_MS,
  HOST_IPC_REJECTION, findHostIpcEntry, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { controlRequest, readHostEndpoint } from './control.mjs';

export interface HostIpcSession {
  readonly request: (pathname: string, body: unknown, timeoutMs?: number) => Promise<unknown>;
  readonly invoke: (channel: string, args: readonly unknown[], timeoutMs?: number) => Promise<unknown>;
}

interface AuthState {
  canEnterApp?: unknown;
  dataOwnerId?: unknown;
  ownerGeneration?: unknown;
  hostUnavailable?: { reason?: unknown } | null;
}
interface Manifest { instanceId?: unknown; entries?: unknown }

const refused = (status: number, code: string) => new Error(`Host control request failed (${status}): ${code}`);

export async function openHostIpcSession(profile: string): Promise<HostIpcSession> {
  const endpoint = readHostEndpoint(profile);
  if (!endpoint?.instanceId) throw new Error('Start Cindy Host first using the same data directory');
  const auth = await controlRequest(profile, endpoint, '/api/auth/state', {}) as AuthState | null;
  if (auth?.canEnterApp !== true || typeof auth.dataOwnerId !== 'string' || !Number.isSafeInteger(auth.ownerGeneration)) {
    const error = refused(409, 'owner_runtime_unavailable');
    if (auth?.hostUnavailable?.reason === 'HOST_PROFILE_IN_USE_BY_DESKTOP') Object.assign(error, { reason: auth.hostUnavailable.reason });
    throw error;
  }
  const owner = { dataOwnerId: auth.dataOwnerId, ownerGeneration: auth.ownerGeneration as number };
  return {
    request: (pathname, body, timeoutMs) => controlRequest(profile, endpoint, pathname, body, timeoutMs),
    async invoke(channel, args, timeoutMs = HOST_IPC_DEFAULT_TIMEOUT_MS) {
      const local = findHostIpcEntry(channel);
      if (!local) throw refused(501, HOST_IPC_REJECTION.channelUnsupported);
      const manifest = await controlRequest(profile, endpoint, HOST_IPC_MANIFEST_PATH, {}, HOST_IPC_MANIFEST_TIMEOUT_MS) as Manifest | null;
      if (!manifest || manifest.instanceId !== endpoint.instanceId) throw refused(409, HOST_IPC_REJECTION.instanceChanged);
      const offered = Array.isArray(manifest.entries)
        ? (manifest.entries as { channel?: unknown; fingerprint?: unknown }[]).find(item => item?.channel === channel) : undefined;
      if (typeof offered?.fingerprint !== 'string') throw refused(501, HOST_IPC_REJECTION.channelUnsupported);
      const fingerprint = hostIpcFingerprint(local);
      if (offered.fingerprint !== fingerprint) throw refused(409, HOST_IPC_REJECTION.contractMismatch);
      const reply = await controlRequest(profile, endpoint, hostIpcPath(channel), { args, owner }, timeoutMs,
        { [HOST_IPC_CONTRACT_HEADER]: fingerprint }) as { result?: unknown } | null;
      return reply?.result;
    },
  };
}
