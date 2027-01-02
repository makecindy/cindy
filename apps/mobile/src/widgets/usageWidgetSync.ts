import { requireOptionalNativeModule } from 'expo-modules-core';
import type { DeviceView } from '@cindy/device-link';
import {
  DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL,
  type MobileUsageWidgetSnapshot,
} from '@cindy/maker-shared/device-link-contract';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import {
  chooseAutomaticComputer,
  rankUsageWidgetComputers,
  resolveAutoUsageDeviceId,
  usageWidgetComputerReadings,
  usageWidgetDay,
  type UsageWidgetAutomaticChoice,
} from './usageWidgetAutomatic';

export interface UsageWidgetFallbackStoragePort {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
}

const FALLBACK_STORAGE_PREFIX = 'xdt.mobileUsageWidgetStore.v1.';

export type UsageWidgetState =
  | { kind: 'snapshot'; receivedAtMs: number; deviceName: string; snapshot: MobileUsageWidgetSnapshot }
  | { kind: 'update-desktop'; receivedAtMs: number };

export interface UsageWidgetStore {
  version: 2;
  accountId?: string;
  autoDeviceId: string | null;
  automatic?: UsageWidgetAutomaticChoice;
  remoteControlOff?: string[];
  computers: { id: string; name: string }[];
  states: Record<string, UsageWidgetState>;
}

const native = requireOptionalNativeModule<{
  writeSnapshot(json: string): boolean;
  readSnapshot(): string | null;
  clearSnapshot(): void;
  readPinnedDeviceIds(): string[];
  finishBackgroundRefresh?(success: boolean): Promise<void>;
  addListener?(event: 'onBackgroundRefresh', listener: () => void): { remove(): void };
}>('CindyUsageWidgets');

export const usageWidgetsSupported = native !== null;

export function onUsageWidgetBackgroundRefresh(refresh: () => Promise<boolean>): () => void {
  if (!native?.addListener || !native.finishBackgroundRefresh) return () => {};
  let running = false;
  const subscription = native.addListener('onBackgroundRefresh', () => {
    if (running) return;
    running = true;
    void refresh().catch(() => false).then((success) => {
      running = false;
      void native.finishBackgroundRefresh?.(success)?.catch(() => undefined);
    });
  });
  return () => subscription.remove();
}

let currentStore: UsageWidgetStore | null | undefined;
let fallbackStorage: UsageWidgetFallbackStoragePort | null = null;
let fallbackHydrateGen = 0;
let lastRelayKey = coldStartRelayKey(getActiveSelfHostedRelay());
let lastRelayGen = getSelfHostedRelayRouteGeneration();
const listeners = new Set<() => void>();

function parseStoredWidgetStore(raw: string | null): UsageWidgetStore | null {
  if (!raw) return null;
  try {
    const store = JSON.parse(raw) as Partial<UsageWidgetStore> | null;
    return store?.version === 2 && store.states && Array.isArray(store.computers)
      ? store as UsageWidgetStore
      : null;
  } catch {
    return null;
  }
}

function fallbackStorageKey(): string {
  return `${FALLBACK_STORAGE_PREFIX}${coldStartRelayKey(getActiveSelfHostedRelay())}`;
}

export function installUsageWidgetFallbackStorage(port: UsageWidgetFallbackStoragePort | null): void {
  fallbackStorage = port;
}

export async function hydrateUsageWidgetFallbackStore(): Promise<UsageWidgetStore | null> {
  if (native !== null || !fallbackStorage) return readUsageWidgetStore();
  const mine = ++fallbackHydrateGen;
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGen = getSelfHostedRelayRouteGeneration();
  const key = `${FALLBACK_STORAGE_PREFIX}${relayKey}`;
  try {
    const raw = await fallbackStorage.getItem(key);
    if (
      mine !== fallbackHydrateGen
      || coldStartRelayKey(getActiveSelfHostedRelay()) !== relayKey
      || getSelfHostedRelayRouteGeneration() !== relayGen
    ) {
      return null;
    }
    const parsed = parseStoredWidgetStore(raw);
    if (currentStore === undefined || currentStore === null) {
      publishStore(parsed);
    }
    return currentStore ?? parsed;
  } catch {
    return null;
  }
}

export async function clearPersistedUsageWidgetFallback(): Promise<void> {
  fallbackHydrateGen += 1;
  clearUsageWidgetState();
  if (!fallbackStorage) return;
  try {
    const keys = await fallbackStorage.getAllKeys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(FALLBACK_STORAGE_PREFIX))
        .map((key) => fallbackStorage!.removeItem(key).catch(() => undefined)),
    );
  } catch {
  }
}

function syncRelayScope(): void {
  const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGen = getSelfHostedRelayRouteGeneration();
  if (relayKey === lastRelayKey && relayGen === lastRelayGen) return;
  lastRelayKey = relayKey;
  lastRelayGen = relayGen;
  fallbackHydrateGen += 1;
  syncWatermark = null;
  native?.clearSnapshot();
  publishStore(null);
  if (native === null && fallbackStorage) {
    void hydrateUsageWidgetFallbackStore();
  }
}

interface AccountSyncWatermark {
  accountId: string;
  rosterSeq: number;
  completeRosterSeq: number;
  onAccount: Map<string, number>;
  deviceSeq: Map<string, number>;
}

let nextSyncSeq = 0;
let syncWatermark: AccountSyncWatermark | null = null;

function watermarkForAccount(accountId: string): AccountSyncWatermark {
  if (!syncWatermark || syncWatermark.accountId !== accountId) {
    syncWatermark = { accountId, rosterSeq: 0, completeRosterSeq: 0, onAccount: new Map(), deviceSeq: new Map() };
  }
  return syncWatermark;
}

function publishStore(store: UsageWidgetStore | null) {
  currentStore = store;
  for (const listener of listeners) listener();
}

export function subscribeUsageWidgetStore(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function writeUsageWidgetStore(store: UsageWidgetStore): boolean {
  syncRelayScope();
  const serialized = JSON.stringify(store);
  let persisted = false;
  if (native !== null) {
    persisted = native.writeSnapshot(serialized);
  } else if (fallbackStorage) {
    fallbackHydrateGen += 1;
    const key = fallbackStorageKey();
    void fallbackStorage.setItem(key, serialized).catch(() => undefined);
    persisted = true;
  }
  publishStore(store);
  return persisted;
}

export function readUsageWidgetStore(): UsageWidgetStore | null {
  syncRelayScope();
  if (currentStore !== undefined) return currentStore;
  currentStore = parseStoredWidgetStore(native?.readSnapshot() ?? null);
  return currentStore;
}

export function clearUsageWidgetState(): void {
  fallbackHydrateGen += 1;
  syncWatermark = null;
  native?.clearSnapshot();
  if (native === null && fallbackStorage) {
    const key = fallbackStorageKey();
    void fallbackStorage.removeItem(key).catch(() => undefined);
  }
  publishStore(null);
}

subscribeSelfHostedRelayRoute(() => {
  syncRelayScope();
});

export function usageWidgetStoreForAccount(store: UsageWidgetStore | null, userId?: string): UsageWidgetStore | null {
  if (!userId || store?.accountId !== userId) return null;
  return store;
}

export function automaticUsageState(store: UsageWidgetStore | null, userId?: string) {
  const scoped = usageWidgetStoreForAccount(store, userId);
  const deviceId = resolveAutoUsageDeviceId(scoped);
  if (!deviceId) return null;
  return scoped?.states[deviceId] ?? null;
}

export function readPinnedUsageWidgetDevices(): string[] {
  return native?.readPinnedDeviceIds() ?? [];
}

const MOBILE_PLATFORMS = new Set(['ios', 'android', 'web']);

function isWidgetComputer(device: DeviceView): boolean {
  return !device.isSelf && device.remoteControlEnabled && !MOBILE_PLATFORMS.has(device.platform ?? '');
}

export function usageWidgetCandidates(devices: readonly DeviceView[], preferred: string | null = null): DeviceView[] {
  const rank = (device: DeviceView) => (device.deviceId === preferred ? 0 : device.platform === 'darwin' ? 1 : 2);
  return devices.filter(device => isWidgetComputer(device) && device.online).sort((a, b) => rank(a) - rank(b));
}

function automaticCandidates(
  devices: readonly DeviceView[],
  store: Pick<UsageWidgetStore, 'autoDeviceId' | 'automatic' | 'states'> | null,
  nowMs: number,
): DeviceView[] {
  const usual = store?.automatic?.deviceId;
  if (!usual) return usageWidgetCandidates(devices, store?.autoDeviceId);
  const candidates = usageWidgetCandidates(devices, usual);
  const others = candidates.filter(device => device.deviceId !== usual).map(device => device.deviceId);
  const ranked = rankUsageWidgetComputers(usageWidgetComputerReadings(others, store.states, nowMs));
  const rank = ({ deviceId }: DeviceView) => {
    if (deviceId === usual) return -1;
    const index = ranked.indexOf(deviceId);
    return index < 0 ? ranked.length : index;
  };
  return candidates.sort((a, b) => rank(a) - rank(b));
}

type Invoke = <T>(deviceId: string, channel: string, args?: unknown[]) => Promise<T>;

function isChannelNotAllowed(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  const message = error instanceof Error ? error.message : String(error);
  return `${code} ${message}`.includes('CHANNEL_NOT_ALLOWED');
}

function isSnapshot(value: unknown): value is MobileUsageWidgetSnapshot {
  const snapshot = value as Partial<MobileUsageWidgetSnapshot> | null;
  return !!snapshot && snapshot.version === 1 && Array.isArray(snapshot.sources)
    && !!snapshot.usage && Array.isArray(snapshot.usage.daily) && Array.isArray(snapshot.usage.days);
}

interface UsageWidgetDelta {
  accountId: string;
  rosterSeq: number;
  computers: { id: string; name: string }[];
  onAccount: ReadonlySet<string>;
  remoteControl: ReadonlyMap<string, boolean>;
  updates?: ReadonlyMap<string, { seq: number; state: UsageWidgetState }>;
  autoDeviceId?: string | null;
  autoMode?: 'fallback' | 'preserve';
  automatic?: UsageWidgetAutomaticChoice;
}

function sameComputerList(
  left: readonly { id: string; name: string }[],
  right: readonly { id: string; name: string }[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((item, index) => item.id === right[index]?.id && item.name === right[index]?.name);
}

function reconcileUsageComputers(
  watermark: AccountSyncWatermark,
  live: UsageWidgetStore | null,
  delta: UsageWidgetDelta,
  partialDeviceIds: ReadonlySet<string> | null,
): UsageWidgetStore['computers'] {
  if (delta.rosterSeq < watermark.completeRosterSeq) return live?.computers ?? [];
  const covered = (id: string) => (partialDeviceIds === null || partialDeviceIds.has(id))
    && (watermark.onAccount.get(id) ?? 0) <= delta.rosterSeq;
  const retained = live?.computers.filter(({ id }) => !covered(id)) ?? [];
  const computers = [...delta.computers.filter(({ id }) => covered(id)), ...retained];
  const onAccount = watermark.onAccount;
  for (const { id } of retained) {
    if (!onAccount.has(id)) onAccount.set(id, 0);
  }
  for (const id of Object.keys(live?.states ?? {})) {
    if (!covered(id) && !onAccount.has(id)) onAccount.set(id, 0);
  }
  for (const id of onAccount.keys()) {
    if (covered(id) && !delta.onAccount.has(id)) {
      onAccount.delete(id);
      watermark.deviceSeq.delete(id);
    }
  }
  for (const id of delta.onAccount) {
    if (covered(id)) onAccount.set(id, delta.rosterSeq);
  }
  if (partialDeviceIds === null) watermark.completeRosterSeq = delta.rosterSeq;
  watermark.rosterSeq = Math.max(watermark.rosterSeq, delta.rosterSeq);
  return computers;
}

function commitUsageWidgetDelta(delta: UsageWidgetDelta, partialDeviceIds: ReadonlySet<string> | null): {
  store: UsageWidgetStore;
  persisted: boolean;
  changed: boolean;
} {
  const watermark = watermarkForAccount(delta.accountId);
  const live = usageWidgetStoreForAccount(readUsageWidgetStore(), delta.accountId);
  const rosterIsFresh = delta.rosterSeq >= watermark.rosterSeq;
  const computers = reconcileUsageComputers(watermark, live, delta, partialDeviceIds);
  const activeAccountDevices = watermark.onAccount;

  const states: Record<string, UsageWidgetState> = {};
  for (const [id, state] of Object.entries(live?.states ?? {})) {
    if (activeAccountDevices.has(id)) {
      states[id] = state;
    }
  }

  let appliedAnyUpdate = false;
  if (delta.updates) {
    for (const [id, { seq, state }] of delta.updates) {
      if (!activeAccountDevices.has(id)) continue;
      const committedSeq = watermark.deviceSeq.get(id) ?? 0;
      if (seq < committedSeq) continue;
      const existing = states[id];
      if (
        seq === committedSeq
        && existing?.kind === 'snapshot'
        && state.kind === 'snapshot'
        && state.receivedAtMs < existing.receivedAtMs
      ) {
        continue;
      }
      states[id] = state;
      watermark.deviceSeq.set(id, seq);
      appliedAnyUpdate = true;
    }
  }

  const knownOff = live?.remoteControlOff ?? [];
  const remoteControlOff = Object.keys(states).filter((id) => {
    const enabled = rosterIsFresh ? delta.remoteControl.get(id) : undefined;
    return enabled === undefined ? knownOff.includes(id) : !enabled;
  });
  const remoteControlOffSet = new Set(remoteControlOff);

  let autoDeviceId = live?.autoDeviceId
    && activeAccountDevices.has(live.autoDeviceId)
    && !remoteControlOffSet.has(live.autoDeviceId)
    ? live.autoDeviceId
    : null;
  const candidateAuto = delta.autoDeviceId
    && (delta.autoDeviceId in states)
    && !remoteControlOffSet.has(delta.autoDeviceId)
    ? delta.autoDeviceId
    : null;
  if (candidateAuto && delta.autoMode !== 'preserve') {
    const liveHasSnapshot = autoDeviceId != null && states[autoDeviceId]?.kind === 'snapshot';
    const candidateHasSnapshot = states[candidateAuto]?.kind === 'snapshot';
    if (!autoDeviceId) {
      autoDeviceId = candidateAuto;
    } else if (!liveHasSnapshot && candidateHasSnapshot) {
      autoDeviceId = candidateAuto;
    } else if (!delta.autoMode && (rosterIsFresh || delta.automatic) && candidateHasSnapshot) {
      autoDeviceId = candidateAuto;
    }
  }

  if (delta.autoMode !== 'preserve' && (!autoDeviceId || states[autoDeviceId]?.kind !== 'snapshot')) {
    const fallbackSnapshotId = computers.find(
      computer => !remoteControlOffSet.has(computer.id) && states[computer.id]?.kind === 'snapshot',
    )?.id
      ?? Object.entries(states).find(
        ([id, state]) => !remoteControlOffSet.has(id) && state.kind === 'snapshot',
      )?.[0]
      ?? null;
    if (fallbackSnapshotId) {
      autoDeviceId = fallbackSnapshotId;
    }
  }

  const choice = delta.automatic ?? live?.automatic;
  const automatic = choice
    && activeAccountDevices.has(choice.deviceId)
    && !remoteControlOffSet.has(choice.deviceId)
    ? choice
    : undefined;
  const next: UsageWidgetStore = {
    version: 2,
    accountId: delta.accountId,
    autoDeviceId,
    ...(automatic ? { automatic } : {}),
    ...(remoteControlOff.length ? { remoteControlOff } : {}),
    computers,
    states,
  };

  const droppedAny = live ? Object.keys(live.states).some(id => !(id in states)) : false;
  const changed = !live
    ? (computers.length > 0 || Object.keys(states).length > 0)
    : (appliedAnyUpdate || droppedAny || !sameComputerList(live.computers, computers) || live.autoDeviceId !== autoDeviceId
      || live.automatic !== automatic || remoteControlOff.length !== knownOff.length
      || remoteControlOff.some(id => !knownOff.includes(id)));

  if (!changed) {
    return { store: live ?? next, persisted: native !== null, changed: false };
  }
  const persisted = writeUsageWidgetStore(next);
  return { store: next, persisted, changed: true };
}

export async function refreshUsageWidgetStore(
  previous: UsageWidgetStore | null,
  devices: readonly DeviceView[],
  invoke: Invoke,
  pinned: readonly string[] = [],
  nowMs: () => number = Date.now,
  isCurrent: () => boolean = () => true,
  capturedUpdates?: Map<string, { seq: number; state: UsageWidgetState }>,
  asked?: Set<string>,
  failed?: Set<string>,
): Promise<UsageWidgetStore> {
  const computers = devices.filter(isWidgetComputer);
  const onAccount = new Set(devices.filter(device => !device.isSelf).map(device => device.deviceId));
  const states: Record<string, UsageWidgetState> = {};
  for (const [id, state] of Object.entries(previous?.states ?? {})) {
    if (onAccount.has(id)) states[id] = state;
  }
  const remoteControlOff = new Set(previous?.remoteControlOff ?? []);
  for (const device of devices) {
    if (!device.online) continue;
    if (device.remoteControlEnabled) remoteControlOff.delete(device.deviceId);
    else remoteControlOff.add(device.deviceId);
  }
  let autoDeviceId = previous?.autoDeviceId
    && onAccount.has(previous.autoDeviceId)
    && !remoteControlOff.has(previous.autoDeviceId)
    ? previous.autoDeviceId
    : null;
  const outcomes = new Map<string, 'answered' | 'too-old' | 'failed'>();
  const deviceSeq = new Map<string, number>();
  const reasons: string[] = [];
  const ask = async (device: DeviceView) => {
    if (!isCurrent()) throw new Error('Widget refresh expired');
    const seq = ++nextSyncSeq;
    deviceSeq.set(device.deviceId, seq);
    asked?.add(device.deviceId);
    let outcome: 'answered' | 'too-old' | 'failed' = 'failed';
    let reason = 'unavailable';
    try {
      const result = await invoke<{ ok?: boolean; snapshot?: unknown }>(
        device.deviceId, DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL, [],
      );
      if (result?.ok === true && isSnapshot(result.snapshot)) {
        const nextState: UsageWidgetState = {
          kind: 'snapshot', receivedAtMs: nowMs(), deviceName: device.selfName || device.name, snapshot: result.snapshot,
        };
        states[device.deviceId] = nextState;
        capturedUpdates?.set(device.deviceId, { seq, state: nextState });
        outcome = 'answered';
        reason = 'answered';
      }
    } catch (error) {
      if (isChannelNotAllowed(error)) outcome = 'too-old';
      reason = outcome === 'too-old' ? 'too-old' : String((error as { code?: unknown } | null)?.code ?? 'error');
    }
    outcomes.set(device.deviceId, outcome);
    if (outcome === 'failed') failed?.add(device.deviceId);
    reasons.push(`${device.deviceId.slice(0, 8)}:${reason}`);
    return outcome;
  };

  const automatic = previous?.automatic
    && onAccount.has(previous.automatic.deviceId)
    && !remoteControlOff.has(previous.automatic.deviceId)
    ? previous.automatic
    : undefined;
  const candidates = automaticCandidates(devices, { autoDeviceId, automatic, states }, nowMs());
  let answered = false;
  for (const device of candidates) {
    if (await ask(device) === 'answered') {
      autoDeviceId = device.deviceId;
      answered = true;
      break;
    }
  }
  for (const id of pinned) {
    const device = candidates.find(candidate => candidate.deviceId === id);
    if (device && !outcomes.has(id)) await ask(device);
  }
  const allTooOld = !answered && candidates.length > 0
    && candidates.every(device => outcomes.get(device.deviceId) === 'too-old');
  if (allTooOld) autoDeviceId = candidates[0]!.deviceId;
  for (const [id, outcome] of outcomes) {
    if (outcome === 'too-old' && (allTooOld || pinned.includes(id))) {
      const nextState: UsageWidgetState = { kind: 'update-desktop', receivedAtMs: nowMs() };
      states[id] = nextState;
      capturedUpdates?.set(id, { seq: deviceSeq.get(id) ?? ++nextSyncSeq, state: nextState });
    }
  }
  mobileDebugLog('info', 'recovery', 'usage-widget-refresh', {
    asked: reasons,
    online: candidates.length,
    auto: autoDeviceId?.slice(0, 8) ?? null,
    autoState: autoDeviceId ? states[autoDeviceId]?.kind ?? 'none' : 'none',
  });
  return {
    version: 2,
    autoDeviceId,
    ...(automatic ? { automatic } : {}),
    computers: computers.map(device => ({ id: device.deviceId, name: device.selfName || device.name })),
    states,
  };
}

export type UsageComputerScope = 'auto' | 'all' | { deviceId: string };

export async function refreshUsageWidgets(
  latest: { readonly current: {
    readDeviceList: DeviceLinkContextValue['readDeviceList'];
    invoke: Invoke;
    accountGeneration: number;
    userId: string | null;
  } },
  generation: number,
  active: () => boolean,
  { scope, nowMs = Date.now }: { scope?: UsageComputerScope; nowMs?: () => number } = {},
  failed?: Set<string>,
): Promise<boolean> {
  const relayKeyAtStart = coldStartRelayKey(getActiveSelfHostedRelay());
  const relayGenAtStart = getSelfHostedRelayRouteGeneration();
  const isCurrent = () => (
    active()
    && latest.current.accountGeneration === generation
    && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKeyAtStart
    && getSelfHostedRelayRouteGeneration() === relayGenAtStart
  );
  if (!isCurrent()) return false;
  const initialAccountId = latest.current.userId;
  if (!initialAccountId) return false;
  const rosterSeq = ++nextSyncSeq;
  const { devices, accountDirectory, stale, partial } = await latest.current.readDeviceList();
  if (!isCurrent() || latest.current.userId !== initialAccountId) return false;
  const partialDeviceIds = accountDirectory === true && !stale && !partial
    ? null
    : new Set(devices.map(device => device.deviceId));
  const isSameAccount = () => isCurrent() && latest.current.userId === initialAccountId;
  const roster = {
    accountId: initialAccountId,
    rosterSeq,
    remoteControl: new Map(devices.filter(device => device.online).map(device => [device.deviceId, device.remoteControlEnabled])),
  };
  const getStore = () => usageWidgetStoreForAccount(readUsageWidgetStore(), initialAccountId);
  if (scope && scope !== 'auto') {
    const result = await refreshSelectedUsageWidgetStore(getStore, devices, latest.current.invoke, {
      deviceId: scope === 'all' ? undefined : scope.deviceId,
      failed,
      nowMs,
      isCurrent: isSameAccount,
      onDelta: delta => {
        if (!isSameAccount()) return null;
        return commitUsageWidgetDelta({
          ...delta,
          ...roster,
          autoMode: scope === 'all' ? 'fallback' : 'preserve',
        }, partialDeviceIds).store;
      },
    });
    return result !== null && isSameAccount();
  }
  const stored = getStore();
  const capturedUpdates = new Map<string, { seq: number; state: UsageWidgetState }>();
  const asked = new Set<string>();
  const store = await refreshUsageWidgetStore(
    stored, devices, latest.current.invoke,
    scope === 'auto' ? [] : readPinnedUsageWidgetDevices(), nowMs, isSameAccount, capturedUpdates, asked, failed,
  );
  if (!isSameAccount()) return false;
  const onAccount = new Set(devices.filter(device => !device.isSelf).map(device => device.deviceId));
  const base = { ...roster, computers: store.computers, onAccount };
  const committed = commitUsageWidgetDelta({
    ...base, updates: capturedUpdates, autoDeviceId: store.autoDeviceId,
  }, partialDeviceIds);
  const choiceIsDue = () => {
    const { automatic: choice, remoteControlOff } = getStore() ?? {};
    return choice?.checkedOn !== usageWidgetDay(nowMs()) || !!remoteControlOff?.includes(choice.deviceId);
  };
  if (!choiceIsDue()) return committed.persisted;
  const answered = new Set([...capturedUpdates].flatMap(([id, { state }]) => state.kind === 'snapshot' ? [id] : []));
  await refreshSelectedUsageWidgetStore(getStore, devices, latest.current.invoke, {
    skip: asked,
    nowMs,
    isCurrent: isSameAccount,
    onDelta: delta => {
      if (!isSameAccount()) return null;
      for (const [id, { state }] of delta.updates ?? []) {
        if (state.kind === 'snapshot') answered.add(id);
      }
      return commitUsageWidgetDelta({ ...delta, ...roster, autoMode: 'preserve' }, partialDeviceIds).store;
    },
  });
  if (!isSameAccount()) return false;
  const current = getStore();
  if (!current || !choiceIsDue()) return committed.persisted;
  const macs = new Set(devices.filter(device => device.platform === 'darwin').map(device => device.deviceId));
  const preference = (id: string) => (id === current.autoDeviceId ? 0 : macs.has(id) ? 1 : 2);
  const readings = usageWidgetComputerReadings(
    Object.keys(current.states).filter(id => !current.remoteControlOff?.includes(id)).sort((a, b) => preference(a) - preference(b)),
    current.states, nowMs(),
  );
  const automatic = chooseAutomaticComputer(current.automatic, readings, usageWidgetDay(nowMs()));
  if (!automatic) return committed.persisted;
  const fallbackAuto = current.autoDeviceId && !current.remoteControlOff?.includes(current.autoDeviceId)
    ? current.autoDeviceId
    : automatic.deviceId;
  const shown = answered.has(automatic.deviceId) ? automatic.deviceId
    : rankUsageWidgetComputers(readings.filter(reading => answered.has(reading.id)))[0] ?? fallbackAuto;
  return commitUsageWidgetDelta({ ...base, automatic, autoDeviceId: shown }, partialDeviceIds).persisted;
}

export const USAGE_ALL_COMPUTERS_CONCURRENCY = 4;

export interface RefreshSelectedUsageOptions {
  deviceId?: string;
  skip?: ReadonlySet<string>;
  failed?: Set<string>;
  concurrency?: number;
  nowMs?: () => number;
  isCurrent?: () => boolean;
  onStoreUpdate?: (store: UsageWidgetStore) => void;
  onDelta?: (delta: Omit<UsageWidgetDelta, 'accountId' | 'rosterSeq' | 'remoteControl'>) => UsageWidgetStore | null;
}

export async function refreshSelectedUsageWidgetStore(
  getStore: () => UsageWidgetStore | null,
  devices: readonly DeviceView[],
  invoke: Invoke,
  options: RefreshSelectedUsageOptions = {},
): Promise<UsageWidgetStore | null> {
  const {
    concurrency = USAGE_ALL_COMPUTERS_CONCURRENCY,
    nowMs = Date.now,
    isCurrent = () => true,
    onStoreUpdate,
    onDelta,
  } = options;
  if (!isCurrent()) return null;

  const computers = devices
    .filter(isWidgetComputer)
    .map(device => ({ id: device.deviceId, name: device.selfName || device.name }));
  const onAccount = new Set(devices.filter(device => !device.isSelf).map(device => device.deviceId));

  const localStates = new Map<string, UsageWidgetState>();
  let localAutoDeviceId: string | null = null;

  const mergeStore = (patch?: {
    deviceId: string;
    state: UsageWidgetState;
  } | {
    fallbackAutoDeviceId: string;
  }): UsageWidgetStore => {
    const base = getStore();
    const states: Record<string, UsageWidgetState> = {};
    for (const [id, state] of Object.entries(base?.states ?? {})) {
      if (onAccount.has(id)) states[id] = state;
    }
    for (const [id, state] of localStates) {
      if (onAccount.has(id)) states[id] = state;
    }
    const off = base?.remoteControlOff;
    let autoDeviceId = (base?.autoDeviceId && onAccount.has(base.autoDeviceId) && !off?.includes(base.autoDeviceId) ? base.autoDeviceId : null)
      ?? (localAutoDeviceId && onAccount.has(localAutoDeviceId) && !off?.includes(localAutoDeviceId) ? localAutoDeviceId : null);
    if (patch && 'state' in patch) {
      localStates.set(patch.deviceId, patch.state);
      states[patch.deviceId] = patch.state;
      if (patch.state.kind === 'snapshot' && (!autoDeviceId || states[autoDeviceId]?.kind !== 'snapshot')) {
        autoDeviceId = patch.deviceId;
        localAutoDeviceId = patch.deviceId;
      }
    } else if (patch && 'fallbackAutoDeviceId' in patch && !autoDeviceId) {
      autoDeviceId = patch.fallbackAutoDeviceId;
      localAutoDeviceId = patch.fallbackAutoDeviceId;
    }
    if (!autoDeviceId || states[autoDeviceId]?.kind !== 'snapshot') {
      const fallbackSnapshotId = computers.find(
        computer => !off?.includes(computer.id) && states[computer.id]?.kind === 'snapshot',
      )?.id
        ?? Object.entries(states).find(
          ([id, state]) => !off?.includes(id) && state.kind === 'snapshot',
        )?.[0]
        ?? null;
      if (fallbackSnapshotId) {
        autoDeviceId = fallbackSnapshotId;
        localAutoDeviceId = fallbackSnapshotId;
      }
    }
    return {
      version: 2,
      ...(base?.accountId ? { accountId: base.accountId } : {}),
      autoDeviceId,
      computers,
      states,
    };
  };

  let latestStore: UsageWidgetStore;
  if (onDelta) {
    latestStore = onDelta({ computers, onAccount }) ?? mergeStore();
  } else {
    const before = getStore();
    latestStore = mergeStore();
    const droppedAny = Object.keys(before?.states ?? {}).some(id => !onAccount.has(id));
    const rosterChanged = !before
      ? computers.length > 0
      : !sameComputerList(before.computers, computers) || droppedAny || before.autoDeviceId !== latestStore.autoDeviceId;
    if (rosterChanged) {
      onStoreUpdate?.(latestStore);
    }
  }

  const candidates = usageWidgetCandidates(devices, latestStore.autoDeviceId)
    .filter(device => (options.deviceId === undefined || device.deviceId === options.deviceId)
      && !options.skip?.has(device.deviceId));
  const outcomes = new Map<string, 'answered' | 'too-old' | 'failed'>();
  const reasons: string[] = [];
  let cursor = 0;

  const ask = async (device: DeviceView) => {
    if (!isCurrent()) return;
    const seq = ++nextSyncSeq;
    let outcome: 'answered' | 'too-old' | 'failed' = 'failed';
    let reason = 'unavailable';
    let nextState: UsageWidgetState | null = null;
    try {
      const result = await invoke<{ ok?: boolean; snapshot?: unknown }>(
        device.deviceId,
        DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL,
        [],
      );
      if (!isCurrent()) return;
      if (result?.ok === true && isSnapshot(result.snapshot)) {
        nextState = {
          kind: 'snapshot',
          receivedAtMs: nowMs(),
          deviceName: device.selfName || device.name,
          snapshot: result.snapshot,
        };
        outcome = 'answered';
        reason = 'answered';
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (isChannelNotAllowed(error)) {
        outcome = 'too-old';
        reason = 'too-old';
        nextState = { kind: 'update-desktop', receivedAtMs: nowMs() };
      } else {
        reason = String((error as { code?: unknown } | null)?.code ?? 'error');
      }
    }
    if (!isCurrent()) return;
    outcomes.set(device.deviceId, outcome);
    if (outcome === 'failed') options.failed?.add(device.deviceId);
    reasons.push(`${device.deviceId.slice(0, 8)}:${reason}`);
    if (nextState) {
      if (onDelta) {
        const committed = onDelta({
          computers,
          onAccount,
          updates: new Map([[device.deviceId, { seq, state: nextState }]]),
          autoDeviceId: nextState.kind === 'snapshot' ? device.deviceId : null,
        });
        if (committed) latestStore = committed;
      } else {
        latestStore = mergeStore({ deviceId: device.deviceId, state: nextState });
        onStoreUpdate?.(latestStore);
      }
    }
  };

  const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), candidates.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < candidates.length) {
        if (!isCurrent()) return;
        const device = candidates[cursor++]!;
        await ask(device);
      }
    }),
  );

  if (!isCurrent()) return null;

  const allTooOld = candidates.length > 0 && candidates.every(device => outcomes.get(device.deviceId) === 'too-old');
  if (allTooOld && !latestStore.autoDeviceId) {
    if (onDelta) {
      const committed = onDelta({
        computers,
        onAccount,
        autoDeviceId: candidates[0]!.deviceId,
      });
      if (committed) latestStore = committed;
    } else {
      latestStore = mergeStore({ fallbackAutoDeviceId: candidates[0]!.deviceId });
      onStoreUpdate?.(latestStore);
    }
  }

  mobileDebugLog('info', 'recovery', options.deviceId ? 'usage-computer-refresh' : 'usage-all-computers-refresh', {
    asked: reasons,
    online: candidates.length,
    computers: computers.length,
    auto: latestStore.autoDeviceId?.slice(0, 8) ?? null,
    autoState: latestStore.autoDeviceId ? latestStore.states[latestStore.autoDeviceId]?.kind ?? 'none' : 'none',
  });
  return latestStore;
}
