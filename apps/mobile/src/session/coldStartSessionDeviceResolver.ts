import { toDeviceListItems } from '@cindy/maker-shared/device-list';
import { isRetryableDeviceDirectoryError } from '@/device-link/deviceDirectoryRetry';
import { appNotRunningI18nKey, type AppNotRunningI18nKey } from '@/device-link/appNotRunningCopy';
import type { DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import { retryRemoteSyncRead, waitForRemoteSync } from '@/device-link/remoteSyncTask';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { findCachedHomeSession, getHomeDeviceDeletions } from './mobileHomeListCache';
import type { RemoteSession } from './types';

export const SESSION_DEVICE_PROBE_TIMEOUT_MS = 4_000;
const SESSION_DEVICE_PROBE_CONCURRENCY = 4;
const SESSION_DENIED_CODES = ['NOT_FOUND', 'FORBIDDEN', 'PERMISSION_DENIED', 'ACCESS_REVOKED', 'DEVICE_REVOKED'];

export function isSessionDeniedError(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  return SESSION_DENIED_CODES.includes(code ?? '') || SESSION_DENIED_CODES.some(value => String(error).includes(`[${value}]`));
}

type Candidate = { deviceId: string; deviceName: string };
type Match = Candidate & { status: 'found'; session: RemoteSession };
type Resolution = Match | { status: 'missing' } | { status: 'waiting' } | { status: 'failed'; errorKey?: AppNotRunningI18nKey | null };

function failedResolution(outcomes: readonly Resolution[]): Resolution {
  const errorKeys = outcomes.map((outcome) => outcome.status === 'failed' ? outcome.errorKey : null);
  return { status: 'failed', errorKey: errorKeys.every(Boolean) ? errorKeys[0] : null };
}
type Discovery = Pick<DeviceLinkContextValue, 'readDeviceList' | 'getPresenceAvailability' | 'openLink' | 'invoke'> & {
  sessionId: string;
  userId: string;
  scopeKey: string;
  signal: AbortSignal;
  isStale(): boolean;
};

async function* readSessionDirectories({ signal, isStale, readDeviceList }: Discovery) {
  const retryDelays = [500, 1_000];
  let waitForRefresh = false;
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted || isStale()) throw new Error('Session lookup cancelled');
    const delay = retryDelays[attempt];
    let roster: Awaited<ReturnType<Discovery['readDeviceList']>> | undefined;
    try {
      roster = await waitForRemoteSync(signal, () => waitForRefresh
        ? readDeviceList({ waitForRefresh: true }) : readDeviceList());
    } catch (error) {
      if (signal.aborted || isStale() || !isRetryableDeviceDirectoryError(error) || delay === undefined) throw error;
    }
    if (roster) {
      yield roster;
      if (delay === undefined) return;
      if (roster.stale && !waitForRefresh) {
        waitForRefresh = true;
        continue;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await waitForRemoteSync(signal, () => new Promise<void>(resolve => { timer = setTimeout(resolve, delay); }));
    } finally {
      clearTimeout(timer);
    }
  }
}

async function probeDevice(
  { sessionId, scopeKey, openLink, invoke, isStale }: Discovery,
  { deviceId, deviceName }: Candidate,
  signal: AbortSignal,
): Promise<Resolution> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const revocation = revokedDevicesStore.getRevocationToken(deviceId);
  const revoked = () => revokedDevicesStore.has(deviceId) || revokedDevicesStore.getRevocationToken(deviceId) !== revocation;
  const assertCurrent = () => {
    if (controller.signal.aborted || signal.aborted || isStale() || revoked()
      || getHomeDeviceDeletions(scopeKey).has(deviceId)) throw new Error('Session lookup cancelled');
  };
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, SESSION_DEVICE_PROBE_TIMEOUT_MS);
  let errorKey: AppNotRunningI18nKey | null = null;
  try {
    const session = await retryRemoteSyncRead({ signal: controller.signal, isStale }, async () => {
      errorKey = null;
      try {
        assertCurrent();
        await openLink(deviceId);
        assertCurrent();
        return await invoke<RemoteSession | null>(deviceId, 'local-db:sessions:get', [sessionId], { preSend: assertCurrent });
      } catch (error) {
        errorKey = appNotRunningI18nKey(error);
        throw error;
      }
    });
    assertCurrent();
    if (session === null) return { status: 'missing' };
    if (session?.id !== sessionId) return { status: 'failed' };
    return { status: 'found', deviceId, deviceName, session };
  } catch (error) {
    return revoked() || isSessionDeniedError(error) ? { status: 'missing' } : { status: 'failed', errorKey };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    abort();
  }
}

export async function resolveColdStartSessionDevice(request: Discovery): Promise<Resolution> {
  const { sessionId, userId, scopeKey, signal, isStale, getPresenceAvailability } = request;
  const cancelled = () => signal.aborted || isStale();
  const unavailable = (id: string) => getPresenceAvailability(id) === false || unresponsiveDevicesStore.has(id);
  const tried = new Set<string>();
  let failed = false;
  const outcomes: Resolution[] = [];
  const cached = await waitForRemoteSync(signal, () => findCachedHomeSession(userId, sessionId, scopeKey)).catch(() => null);
  if (cancelled()) return { status: 'waiting' };
  const cachedUnavailable = !!cached?.deviceId && !revokedDevicesStore.has(cached.deviceId) && unavailable(cached.deviceId);
  if (cached?.deviceId && !revokedDevicesStore.has(cached.deviceId) && !cachedUnavailable) {
    tried.add(cached.deviceId);
    const result = await probeDevice(request, cached, signal);
    if (cancelled()) return { status: 'waiting' };
    if (result.status === 'found') return result;
    outcomes.push(result);
    failed = result.status === 'failed';
  }

  for await (const roster of readSessionDirectories(request)) {
    if (cancelled()) return { status: 'waiting' };
    const result = await probeDirectory(request, roster, tried, unavailable, outcomes);
    if (cancelled()) return { status: 'waiting' };
    if (result.status === 'found') return result;
    if (result.status === 'failed') failed = true;
    if (!roster.stale && !roster.partial) {
      if (cachedUnavailable || result.status === 'waiting') return { status: 'waiting' };
      return failed ? failedResolution(outcomes) : { status: 'missing' };
    }
  }
  return { status: 'waiting' };
}

async function probeDirectory(
  request: Discovery,
  roster: Awaited<ReturnType<Discovery['readDeviceList']>>,
  tried: Set<string>,
  unavailable: (id: string) => boolean,
  outcomes: Resolution[],
): Promise<Resolution> {
  const { signal, isStale, scopeKey } = request;
  const cancelled = () => signal.aborted || isStale();
  let waiting = false;
  let failed = false;
  const candidates: Candidate[] = [];
  for (const { device, canOpen, state } of toDeviceListItems(roster.devices, Date.now(), revokedDevicesStore.getSnapshot())) {
    const id = device.deviceId;
    if (!id || tried.has(id) || state === 'access_revoked' || getHomeDeviceDeletions(scopeKey).has(id)) continue;
    if (!canOpen) {
      waiting = true;
      continue;
    }
    tried.add(id);
    candidates.push({ deviceId: id, deviceName: device.name || id });
  }

  const search = new AbortController();
  const stop = () => search.abort();
  signal.addEventListener('abort', stop, { once: true });
  let next = 0;
  const worker = async (): Promise<Match | undefined> => {
    while (!search.signal.aborted && !cancelled() && next < candidates.length) {
      const candidate = candidates[next++];
      if (revokedDevicesStore.has(candidate.deviceId) || getHomeDeviceDeletions(scopeKey).has(candidate.deviceId)) continue;
      if (unavailable(candidate.deviceId)) {
        tried.delete(candidate.deviceId);
        waiting = true;
        continue;
      }
      const result = await probeDevice(request, candidate, search.signal);
      if (search.signal.aborted || cancelled()) return;
      if (result.status === 'found') {
        stop();
        return result;
      }
      outcomes.push(result);
      if (result.status === 'failed') failed = true;
    }
  };
  try {
    const count = Math.min(SESSION_DEVICE_PROBE_CONCURRENCY, candidates.length);
    const matches = await Promise.all(Array.from({ length: count }, worker));
    const match = matches.find(result => result !== undefined);
    if (match) return match;
    if ((roster.stale || roster.partial) && failed) return { status: 'failed' };
    return { status: waiting ? 'waiting' : failed ? 'failed' : 'missing' };
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
