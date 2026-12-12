import {
  mergeAgentNetDeviceRow,
  normalizeAgentNetBackfillName,
  preservedLegacyCustomName,
  PROVIDER_METADATA_TRUST_MS,
  type DeviceView,
} from '@cindy/device-link';
import type { DeviceView as AgentNetDeviceView } from '@cindy/agent-net-protocol';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isTemporaryProviderMetadataFailure, providerDirectoryGeneration } from './providerMetadataContinuity.js';
import {
  deviceDirectoryMutationGeneration,
  hasActiveDeviceDirectoryMutation,
  trackDeviceDirectoryBackfill,
} from './deviceDirectoryMutationFence.js';
import * as runtime from './agentNetRuntime.js';

export function projectAgentNetDevice(device: AgentNetDeviceView, selfId: string): DeviceView {
  return {
    deviceId: device.certificate.deviceId,
    name: device.name,
    selfName: device.selfName ?? null,
    deviceInfo: null,
    platform: device.platform ?? null,
    app: device.app,
    appVersion: device.appVersion ?? null,
    lastSeenAt: typeof device.lastSeenAt === 'number' ? new Date(device.lastSeenAt).toISOString() : null,
    online: device.online,
    busy: device.busy === true,
    remoteControlEnabled: device.remoteControlEnabled,
    ...(typeof device.remoteDesktopEnabled === 'boolean'
      ? { remoteDesktopEnabled: device.remoteDesktopEnabled }
      : {}),
    isSelf: device.certificate.deviceId === selfId,
  };
}

function isDeadlineAbort(error: unknown): boolean {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function knownRejectionStatus(error: unknown): number | null {
  const status = (error as { httpStatus?: unknown } | null | undefined)?.httpStatus;
  return typeof status === 'number' && Number.isFinite(status) && status >= 400 ? status : null;
}

interface LegacyCustomNameBackfill {
  deviceId: string;
  name: string;
  selfName: string | null;
  isSelf: boolean;
}

let backfillScopeKey: string | null = null;
const attemptedBackfills = new Map<string, string>();
const inflightBackfills = new Set<string>();

export function __resetDeviceDirectoryUnionForTests(): void {
  lastCompleteDirectory = null;
  backfillScopeKey = null;
  attemptedBackfills.clear();
  inflightBackfills.clear();
}

function scheduleLegacyCustomNameBackfill(options: {
  scopeKey: string;
  api: { request(method: 'PATCH', path: string, body: unknown): Promise<unknown> };
  items: LegacyCustomNameBackfill[];
  readDirectoryGen: number;
  readMutationGen: number;
  assertCurrent: () => void;
}): void {
  const { scopeKey, api, readDirectoryGen, readMutationGen, assertCurrent } = options;
  if (backfillScopeKey !== scopeKey) {
    backfillScopeKey = scopeKey;
    attemptedBackfills.clear();
    inflightBackfills.clear();
  }
  const ordered = [...options.items].sort((a, b) => Number(b.isSelf) - Number(a.isSelf));
  const pending = ordered.filter((item) => {
    const signature = `${item.name}\0${item.selfName ?? ''}`;
    return attemptedBackfills.get(item.deviceId) !== signature && !inflightBackfills.has(item.deviceId);
  });
  if (pending.length === 0) return;

  void (async () => {
    for (const item of pending) {
      try {
        assertCurrent();
      } catch {
        return;
      }
      if (
        backfillScopeKey !== scopeKey ||
        readDirectoryGen !== providerDirectoryGeneration() ||
        readMutationGen !== deviceDirectoryMutationGeneration()
      ) {
        return;
      }
      if (hasActiveDeviceDirectoryMutation(item.deviceId)) continue;
      const signature = `${item.name}\0${item.selfName ?? ''}`;
      if (attemptedBackfills.get(item.deviceId) === signature || inflightBackfills.has(item.deviceId)) continue;
      attemptedBackfills.set(item.deviceId, signature);
      inflightBackfills.add(item.deviceId);
      try {
        const request = api.request('PATCH', '/devices/' + encodeURIComponent(item.deviceId), { name: item.name });
        trackDeviceDirectoryBackfill(item.deviceId, request);
        await request;
      } catch {
      } finally {
        if (backfillScopeKey === scopeKey) inflightBackfills.delete(item.deviceId);
      }
    }
  })();
}

interface RememberedDirectory {
  key: string;
  generation: number;
  at: number;
  devices: DeviceView[];
}
let lastCompleteDirectory: RememberedDirectory | null = null;

function unionKey(scope: string, selection: string): string {
  return JSON.stringify([scope, selection]);
}

function rememberedUnion(scope: string, selection: string): { devices: DeviceView[]; until: number } | null {
  const union = lastCompleteDirectory;
  if (!union) return null;
  if (union.key !== unionKey(scope, selection)) return null;
  if (union.generation !== providerDirectoryGeneration()) { lastCompleteDirectory = null; return null; }
  if (Date.now() - union.at > PROVIDER_METADATA_TRUST_MS) { lastCompleteDirectory = null; return null; }
  return { devices: union.devices, until: union.at + PROVIDER_METADATA_TRUST_MS };
}

function partialDirectory(
  scope: string,
  selection: string,
  devices: DeviceView[],
  source: 'legacy' | 'encrypted',
): { devices: DeviceView[]; partial: true; rememberedUntilMs?: number } {
  const remembered = rememberedUnion(scope, selection);
  if (!remembered || remembered.devices.length === 0) return { devices, partial: true };
  const merged = new Map(remembered.devices.map((device) => [device.deviceId, device]));
  for (const device of devices) {
    const old = merged.get(device.deviceId);
    if (!device.online && old?.online) continue;
    const preserved = source === 'encrypted' ? preservedLegacyCustomName(old, device) : null;
    const mergedSelfName = device.selfName ?? old?.selfName ?? null;
    merged.set(device.deviceId, old
      ? {
          ...old,
          ...device,
          ...(preserved ? { name: preserved } : {}),
          ...(mergedSelfName !== null || device.selfName !== undefined || old.selfName !== undefined
            ? { selfName: mergedSelfName }
            : {}),
          deviceInfo: old.deviceInfo ?? device.deviceInfo,
        }
      : device);
  }
  return { devices: [...merged.values()], partial: true, rememberedUntilMs: remembered.until };
}

export async function readCurrentDeviceDirectory(
  readLegacy: () => Promise<{ devices: DeviceView[] }>,
  assertRoute: () => void,
  signal?: AbortSignal,
): Promise<{ devices: DeviceView[]; partial?: boolean; rememberedUntilMs?: number; encryptedOnly?: true }> {
  const scope = activeOwnerScopeKey();
  const assertOwner = () => {
    assertRoute();
    if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  };
  assertOwner();
  const selection = runtime.agentNetSelectionKey();
  const assertCurrent = () => {
    assertOwner();
    if (selection !== runtime.agentNetSelectionKey()) throw new Error('DEVICE_LINK_SCOPE_CHANGED');
  };
  const api = runtime.currentAgentNetClient();
  const onlyEncrypted = runtime.agentNetRequiresEncryption();
  if (!api) {
    if (onlyEncrypted) throw new Error('AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED');
    return readLegacy();
  }
  const readEncrypted = async () => {
    const devices = await api.directory(signal);
    assertCurrent();
    return { devices: devices.map(device => projectAgentNetDevice(device, api.certificate.deviceId)) };
  };
  const withoutRefused = <T extends { devices: DeviceView[] }>(value: T): T =>
    ({ ...value, devices: value.devices.filter(device => device.isSelf || runtime.agentNetDeviceAccepted(device.deviceId)) });
  if (onlyEncrypted) return { ...withoutRefused(await readEncrypted()), encryptedOnly: true };
  const readDirectoryGen = providerDirectoryGeneration();
  const readMutationGen = deviceDirectoryMutationGeneration();
  const deviceListRead = runtime.agentNetStartDeviceLinkRead();
  const [legacy, encrypted] = await Promise.allSettled([readLegacy(), readEncrypted()]);
  assertCurrent();
  if (legacy.status === 'fulfilled') runtime.agentNetNoteDeviceLinkDevices(legacy.value.devices.map(device => ({ deviceId: device.deviceId, platform: device.platform })), deviceListRead);
  if (encrypted.status === 'fulfilled') encrypted.value.devices = withoutRefused(encrypted.value).devices;
  const legIsTemporary = (reason: unknown): boolean => {
    const known = knownRejectionStatus(reason);
    if (known !== null) return known === 429 || (known >= 500 && known < 600);
    return isTemporaryProviderMetadataFailure(reason) || isDeadlineAbort(reason);
  };
  if (encrypted.status === 'rejected' && !legIsTemporary(encrypted.reason)) throw encrypted.reason;
  if (legacy.status === 'rejected' && !legIsTemporary(legacy.reason)) throw legacy.reason;
  if (encrypted.status === 'rejected') {
    if (legacy.status === 'rejected') throw encrypted.reason;
    return withoutRefused(partialDirectory(scope, selection, legacy.value.devices, 'legacy'));
  }
  if (legacy.status === 'rejected') return withoutRefused(partialDirectory(scope, selection, encrypted.value.devices, 'encrypted'));
  const devices = new Map(legacy.value.devices.map(device => [device.deviceId, device]));
  const backfills: LegacyCustomNameBackfill[] = [];
  for (const device of encrypted.value.devices) {
    const old = devices.get(device.deviceId);
    const { device: merged, backfilledCustomName } = mergeAgentNetDeviceRow(old, device);
    devices.set(device.deviceId, merged);
    if (backfilledCustomName) {
      const normalized = normalizeAgentNetBackfillName(backfilledCustomName);
      if (normalized) {
        backfills.push({
          deviceId: device.deviceId,
          name: normalized,
          selfName: device.selfName ?? null,
          isSelf: device.isSelf,
        });
      }
    }
  }
  const complete = { ...legacy.value, devices: [...devices.values()] };
  lastCompleteDirectory = {
    key: unionKey(scope, selection),
    generation: providerDirectoryGeneration(),
    at: Date.now(),
    devices: complete.devices,
  };
  if (
    backfills.length > 0 &&
    typeof api.request === 'function' &&
    readDirectoryGen === providerDirectoryGeneration() &&
    readMutationGen === deviceDirectoryMutationGeneration()
  ) {
    scheduleLegacyCustomNameBackfill({
      scopeKey: unionKey(scope, selection),
      api,
      items: backfills,
      readDirectoryGen,
      readMutationGen,
      assertCurrent,
    });
  }
  return complete;
}
