import { isDeepStrictEqual } from 'node:util';
import { PROVIDER_SYNC_VALUE_MAX_BYTES, providerSyncValueBytes } from '@cindy/model-providers/provider-use';
import type { ModelGroupsConfig } from '../../shared/modelGroups.js';
import {
  AccountPreferenceError,
  isAccountPreferenceConflict,
  type AccountPreferences,
} from '../account-preferences/accountPreferencesCore.js';
import type { ProviderSyncStorage } from '../provider-sync/providerSyncCore.js';
import {
  MODEL_GROUP_SYNC_INDEX_KEY,
  isNewerModelGroupStamp,
  joinAutoModelGroup,
  modelGroupIndexValue,
  modelGroupNameHere,
  modelGroupUnitDocValue,
  modelGroupUnitKey,
  modelGroupUnitRef,
  orderedModelGroupRefs,
  parseModelGroupIndex,
  parseModelGroupUnitDoc,
  sameModelGroupStamp,
  showModelGroups,
  splitModelGroups,
  storeModelGroupUnit,
  type ModelGroupPlaces,
  type ModelGroupSyncIndex,
  type ModelGroupSyncStamp,
  type ModelGroupUnit,
  type ModelGroupUnitKind,
  type ModelGroupUnitDoc,
} from './modelGroupSyncDoc.js';

export const MODEL_GROUP_SYNC_DEBOUNCE_MS = 1_000;
export const MODEL_GROUP_SYNC_RETRY_MS = 5_000;
export const MODEL_GROUP_SYNC_MAX_RETRY_MS = 10 * 60_000;
const MAX_ROUNDS = 5;
const READ_BATCH = 4;

export interface ModelGroupSyncStore {
  read(): { revision: string; config: ModelGroupsConfig; missing: boolean } | null;
  write(config: ModelGroupsConfig, options: { expectedRevision: string; assertCurrent(): void }): Promise<'saved' | 'conflict'>;
  onChanged(listener: () => void): () => void;
}

export interface ModelGroupSyncPorts {
  preferences: AccountPreferences;
  storage: ProviderSyncStorage;
  store: ModelGroupSyncStore;
  account(): string | null;
  deviceId(): string | null;
  deviceName(): string;
  boundProviders(): Promise<((providerId: string) => boolean) | null>;
  newId(): string;
  now(): number;
  onApplied?(): void;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface ModelGroupSync {
  start(): void;
  stop(): void;
  resumed(missed: boolean): void;
  notifyPreferenceChanged(key: string): void;
  sync(): Promise<void>;
}

interface UnitState extends ModelGroupSyncStamp {
  unit?: ModelGroupUnit;
  sent: boolean;
  joining?: true;
  over?: ModelGroupSyncStamp;
  foreign?: true;
}

interface SyncState {
  joined: boolean;
  units: Map<string, UnitState>;
  order: ModelGroupSyncStamp & { refs: string[]; sent: boolean; joining?: true };
  before?: ModelGroupsConfig;
}

type Outcome = 'done' | 'again' | 'unready' | 'failed';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyState(): SyncState {
  return { joined: false, units: new Map(), order: { at: 0, by: '', refs: [], sent: true } };
}

function parseState(raw: unknown): SyncState {
  const state = emptyState();
  if (!isRecord(raw) || raw.joined !== true) return state;
  const units = isRecord(raw.units) ? raw.units : {};
  for (const [ref, item] of Object.entries(units)) {
    if (!isRecord(item)) continue;
    const parsed = parseModelGroupUnitDoc(ref, { v: 1, at: item.at, by: item.by, ...(isRecord(item.unit) ? item.unit : { deleted: true }) });
    if (parsed.status !== 'ok' || !parsed.value) continue;
    const over = isRecord(item.over) && Number.isSafeInteger(item.over.at) && typeof item.over.by === 'string'
      ? { at: item.over.at as number, by: item.over.by } : null;
    state.units.set(ref, {
      at: parsed.value.at,
      by: parsed.value.by,
      ...('unit' in parsed.value ? { unit: parsed.value.unit } : {}),
      sent: item.sent === true,
      ...(item.joining === true ? { joining: true as const, ...(over ? { over } : {}) } : {}),
      ...(item.foreign === true ? { foreign: true as const } : {}),
    });
  }
  const order = isRecord(raw.order) ? raw.order : {};
  const index = parseModelGroupIndex({ v: 1, units: {}, order });
  if (index.status === 'ok') {
    state.order = { ...index.value.order, sent: order.sent === true, ...(order.joining === true ? { joining: true as const } : {}) };
  }
  state.joined = true;
  if (isRecord(raw.before)) state.before = raw.before as unknown as ModelGroupsConfig;
  return state;
}

function stateValue(state: SyncState): Record<string, unknown> {
  return {
    v: 1,
    joined: state.joined,
    units: Object.fromEntries(state.units),
    order: state.order,
    ...(state.before ? { before: state.before } : {}),
  };
}

function copyState(state: SyncState): SyncState {
  return { ...state, units: new Map(state.units), order: { ...state.order } };
}

function liveUnits(state: SyncState): Map<string, ModelGroupUnit> {
  const live = new Map<string, ModelGroupUnit>();
  for (const [ref, item] of state.units) if (item.unit) live.set(ref, item.unit);
  return live;
}

function sameUnit(a: ModelGroupUnit | undefined, b: ModelGroupUnit | undefined): boolean {
  return a !== undefined && b !== undefined && isDeepStrictEqual(a.value, b.value);
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
}

function remapModelGroupReferences(
  unit: ModelGroupUnit,
  routes: ReadonlyMap<string, string> | undefined,
  sources: ReadonlyMap<string, string> | undefined,
): ModelGroupUnit {
  const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  let changed = false;
  const swap = (id: unknown, map: ReadonlyMap<string, string> | undefined): unknown => {
    const next = typeof id === 'string' ? map?.get(id) : undefined;
    if (next === undefined) return id;
    changed = true;
    return next;
  };
  const value: Record<string, unknown> = { ...unit.value };
  if (Array.isArray(value.exceptions)) {
    value.exceptions = value.exceptions.map((item) => {
      if (!record(item) || !record(item.use) || item.use.type !== 'route') return item;
      const routeId = swap(item.use.routeId, routes);
      return routeId === item.use.routeId ? item : { ...item, use: { ...item.use, routeId } };
    });
  }
  if (unit.kind === 'route' && Array.isArray(value.candidates)) {
    value.candidates = value.candidates.map((item) => {
      if (!record(item)) return item;
      const merged = record(item.merged) ? swap(item.merged.id, sources) : undefined;
      const via = record(item.via) ? swap(item.via.sourceRouteId, sources) : undefined;
      if ((merged === undefined || merged === (item.merged as Record<string, unknown>).id)
        && (via === undefined || via === (item.via as Record<string, unknown>).sourceRouteId)) return item;
      return {
        ...item,
        ...(merged !== undefined ? { merged: { ...(item.merged as Record<string, unknown>), id: merged } } : {}),
        ...(via !== undefined ? { via: { ...(item.via as Record<string, unknown>), sourceRouteId: via } } : {}),
      };
    });
  }
  return changed ? { ...unit, value } : unit;
}

export function createModelGroupSync(ports: ModelGroupSyncPorts): ModelGroupSync {
  let started = false;
  let epoch = 0;
  let account: string | null = null;
  let state: SyncState | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDue = 0;
  let running: Promise<void> | null = null;
  let again = false;
  let failures = 0;
  let lastFailure: string | null = null;
  let offStore: (() => void) | null = null;
  let unlisted = new Set<string>();
  let behind = true;

  function clearTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function adopt(): boolean {
    const next = started ? ports.account() : null;
    if (next === account) return account !== null;
    epoch += 1;
    account = next;
    state = null;
    running = null;
    again = false;
    failures = 0;
    lastFailure = null;
    unlisted = new Set();
    behind = true;
    clearTimer();
    if (account !== null) schedule(0);
    return account !== null;
  }

  function current(at: number): boolean {
    adopt();
    return at === epoch;
  }

  function assertCurrent(at: number): void {
    if (!current(at)) throw new AccountPreferenceError('ACCOUNT_CHANGED');
  }

  function schedule(delay: number): void {
    const due = performance.now() + delay;
    if (timer && timerDue <= due) return;
    clearTimer();
    const at = epoch;
    timerDue = due;
    timer = setTimeout(() => {
      timer = null;
      if (current(at)) void run();
    }, delay);
  }

  function run(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    clearTimer();
    const at = epoch;
    const task = (async () => {
      let outcome: Outcome = 'again';
      for (let round = 0; round < MAX_ROUNDS && (outcome === 'again' || again); round += 1) {
        again = false;
        outcome = await runOnce(at).catch((error: unknown): Outcome => {
          if (at !== epoch) return 'done';
          const code = errorCode(error);
          if (code !== lastFailure) ports.log.warn('model group sync failed', { code });
          lastFailure = code;
          return 'failed';
        });
        if (!current(at)) return;
        if (outcome !== 'done') behind = true;
        if (outcome === 'failed' || outcome === 'unready') break;
      }
      if (outcome === 'done' && !again) {
        failures = 0;
        lastFailure = null;
        return;
      }
      failures += 1;
      schedule(Math.min(MODEL_GROUP_SYNC_MAX_RETRY_MS, MODEL_GROUP_SYNC_RETRY_MS * 2 ** Math.min(failures - 1, 8)));
    })().finally(() => {
      if (running === task) running = null;
    });
    running = task;
    return task;
  }

  async function keep(at: number, next: SyncState): Promise<void> {
    assertCurrent(at);
    state = next;
    await ports.storage.update(account!, () => stateValue(next));
    assertCurrent(at);
  }

  function capture(base: SyncState, local: { config: ModelGroupsConfig; missing: boolean }, places: ModelGroupPlaces): SyncState | null {
    const units = liveUnits(base);
    const shown = splitModelGroups(showModelGroups(units, base.order.refs, places.self));
    const here = splitModelGroups(local.config);
    if (local.missing && shown.units.size > 0) {
      ports.log.warn('the model groups file is missing here; restoring them from the account', { count: shown.units.size });
      return null;
    }
    const next = copyState(base);
    const now = ports.now();
    let changed = false;
    const stamp = (known?: ModelGroupSyncStamp & Pick<UnitState, 'sent' | 'joining' | 'over'>) => ({
      at: Math.max(now, (known?.at ?? 0) + 1),
      by: places.self,
      ...(known?.joining && !known.sent ? { joining: true as const, ...(known.over ? { over: known.over } : {}) } : {}),
    });
    for (const [ref] of shown.units) {
      if (here.units.has(ref)) continue;
      const known = base.units.get(ref)!;
      if (known.foreign) continue;
      next.units.set(ref, { ...stamp(known), sent: false });
      changed = true;
    }
    for (const [ref, local] of here.units) {
      const known = base.units.get(ref);
      const was = shown.units.get(ref);
      if (sameUnit(local, was) || known?.foreign) continue;
      next.units.set(ref, { ...stamp(known), unit: storeModelGroupUnit(local, was, known?.unit, places), sent: false });
      changed = true;
    }
    const kept = shown.order.filter((ref) => here.units.has(ref));
    const mine = here.order.filter((ref) => shown.units.has(ref));
    const added = here.order.some((ref) => !shown.units.has(ref));
    if (added || !isDeepStrictEqual(kept, mine)) {
      const elsewhere = orderedModelGroupRefs(liveUnits(next), base.order.refs).filter((ref) => !here.units.has(ref));
      next.order = { ...stamp(base.order), refs: [...here.order, ...elsewhere], sent: false };
      changed = true;
    }
    return changed ? next : base;
  }

  async function readUnits(refs: readonly string[], at: number): Promise<Map<string, ModelGroupUnitDoc | 'unsupported' | null>> {
    const docs = new Map<string, ModelGroupUnitDoc | 'unsupported' | null>();
    for (let from = 0; from < refs.length; from += READ_BATCH) {
      await Promise.all(refs.slice(from, from + READ_BATCH).map(async (ref) => {
        const row = await ports.preferences.read(modelGroupUnitKey(ref), () => assertCurrent(at));
        const parsed = parseModelGroupUnitDoc(ref, row.value);
        docs.set(ref, parsed.status === 'ok' ? parsed.value : 'unsupported');
      }));
      assertCurrent(at);
    }
    return docs;
  }

  function joining(config: ModelGroupsConfig, places: ModelGroupPlaces): SyncState {
    const here = splitModelGroups(config);
    const stamp = { at: ports.now(), by: places.self, sent: false, joining: true as const };
    return {
      joined: true,
      units: new Map([...here.units].map(([ref, unit]) => [ref, { ...stamp, unit: storeModelGroupUnit(unit, undefined, undefined, places) }])),
      order: here.order.length > 0 ? { ...stamp, refs: here.order } : emptyState().order,
      ...(here.units.size > 0 ? { before: config } : {}),
    };
  }

  function merge(
    base: SyncState,
    index: ModelGroupSyncIndex,
    docs: Awaited<ReturnType<typeof readUnits>>,
    config: ModelGroupsConfig,
    self: string,
  ): SyncState {
    const next = copyState(base);
    const now = ports.now();
    const after = (known: ModelGroupSyncStamp) => ({
      at: Math.max(now, known.at + 1), by: self, sent: false, joining: true as const, over: { at: known.at, by: known.by },
    });
    const settledOver = (mine: UnitState, theirs: ModelGroupSyncStamp) =>
      sameModelGroupStamp(theirs, mine) || (mine.over !== undefined && sameModelGroupStamp(theirs, mine.over));
    const own: Array<{ ref: string; item: UnitState & { unit: ModelGroupUnit } }> = [];

    for (const ref of new Set([...index.units.keys(), ...docs.keys()])) {
      const mine = base.units.get(ref);
      const fresh = mine?.joining && !mine.sent && mine.unit ? { ...mine, unit: mine.unit } : null;
      const listed = index.units.get(ref);
      const doc = docs.get(ref);
      if (listed?.deleted && !(doc && doc !== 'unsupported' && isNewerModelGroupStamp(doc, listed))) {
        if (fresh) next.units.set(ref, settledOver(fresh, listed) ? fresh : { ...fresh, ...after(listed) });
        else if (!mine || isNewerModelGroupStamp(listed, mine)) next.units.set(ref, { at: listed.at, by: listed.by, sent: true });
        continue;
      }
      if (doc === 'unsupported') {
        const stamp = listed ?? mine ?? { at: 0, by: '' };
        next.units.set(ref, { at: stamp.at, by: stamp.by, ...(mine?.unit ? { unit: mine.unit } : {}), sent: true, foreign: true });
        continue;
      }
      if (!doc) continue;
      const theirs: UnitState = {
        at: doc.at,
        by: doc.by,
        ...('unit' in doc ? { unit: doc.unit } : {}),
        sent: listed !== undefined && !isNewerModelGroupStamp(doc, listed),
      };
      if (!fresh) {
        if (!mine || mine.foreign || isNewerModelGroupStamp(doc, mine)) next.units.set(ref, theirs);
      } else if (settledOver(fresh, doc)) {
        continue;
      } else if (!theirs.unit) {
        next.units.set(ref, { ...fresh, ...after(theirs) });
      } else if (fresh.unit.kind === 'auto') {
        const joined = joinAutoModelGroup(theirs.unit, fresh.unit);
        next.units.set(ref, sameUnit(joined, theirs.unit) ? theirs : { ...after(theirs), unit: joined });
      } else {
        next.units.set(ref, theirs);
        own.push({ ref, item: fresh });
      }
    }
    for (const [ref, mine] of base.units) if (mine.sent && !index.units.has(ref) && !docs.get(ref)) next.units.delete(ref);

    if (own.length > 0) {
      const shown = splitModelGroups(showModelGroups(liveUnits(next), index.order.refs, self));
      const here = splitModelGroups(config);
      const renamed = new Map<ModelGroupUnitKind, Map<string, string>>();
      for (const { ref, item } of own) {
        if (sameUnit(shown.units.get(ref), here.units.get(ref))) continue;
        const id = ports.newId();
        next.units.set(modelGroupUnitRef(item.unit.kind, id), { ...item, unit: { ...item.unit, id, value: { ...item.unit.value, id } } });
        renamed.set(item.unit.kind, (renamed.get(item.unit.kind) ?? new Map()).set(item.unit.id, id));
      }
      if (renamed.size > 0) {
        for (const [ref, item] of next.units) {
          if (!item.joining || item.sent || !item.unit) continue;
          const unit = remapModelGroupReferences(item.unit, renamed.get('route'), renamed.get('source'));
          if (unit !== item.unit) next.units.set(ref, { ...item, unit });
        }
      }
    }
    const device = ports.deviceName();
    for (const [ref, item] of next.units) {
      if (!item.joining || item.sent || !item.unit || item.unit.kind === 'auto') continue;
      const { unit } = item;
      const taken = new Set([...next.units].filter(([other, theirs]) => other !== ref && theirs.unit?.kind === unit.kind)
        .map(([, theirs]) => String(theirs.unit!.value.name ?? '')));
      const settled = [...next.units].some(([, theirs]) => !theirs.joining && theirs.unit?.kind === unit.kind && theirs.unit.value.name === unit.value.name);
      if (!settled) continue;
      const name = modelGroupNameHere(String(unit.value.name ?? ''), device, taken);
      next.units.set(ref, { ...item, unit: { ...unit, value: { ...unit.value, name } } });
    }

    if (base.order.joining && !base.order.sent) {
      const refs = [...index.order.refs, ...orderedModelGroupRefs(liveUnits(next), base.order.refs).filter((ref) => !index.order.refs.includes(ref))];
      next.order = isDeepStrictEqual(refs, index.order.refs)
        ? { ...index.order, sent: true }
        : { ...base.order, refs, at: Math.max(base.order.at, index.order.at + 1) };
    } else if (isNewerModelGroupStamp(index.order, base.order)) {
      next.order = { ...index.order, sent: true };
    }
    return next;
  }

  async function push(at: number): Promise<Outcome> {
    const pending = state!;
    const written = new Map<string, UnitState>();
    let rerun = false;
    for (const [ref, item] of pending.units) {
      if (item.sent || item.foreign) continue;
      const value = modelGroupUnitDocValue({ at: item.at, by: item.by, ...(item.unit ? { unit: item.unit } : { deleted: true as const }) });
      if (providerSyncValueBytes(value) > PROVIDER_SYNC_VALUE_MAX_BYTES) {
        ports.log.warn('model group is too large to sync', { ref });
        continue;
      }
      const key = modelGroupUnitKey(ref);
      const row = await ports.preferences.read(key, () => assertCurrent(at));
      assertCurrent(at);
      const parsed = parseModelGroupUnitDoc(ref, row.value);
      const theirs = parsed.status === 'ok' ? parsed.value : null;
      const same = theirs !== null && sameModelGroupStamp(theirs, item);
      const settled = theirs === null || same || (item.over !== undefined && sameModelGroupStamp(theirs, item.over));
      if (parsed.status !== 'ok' || (!settled && (item.joining || isNewerModelGroupStamp(theirs, item)))) {
        unlisted.add(ref);
        rerun = true;
        continue;
      }
      if (!same) {
        try {
          await ports.preferences.write(key, value, row.revision, () => assertCurrent(at));
        } catch (error) {
          if (!isAccountPreferenceConflict(error)) throw error;
          unlisted.add(ref);
          rerun = true;
          continue;
        }
        assertCurrent(at);
      }
      written.set(ref, item);
    }

    const { order } = pending;
    let newer = false;
    await ports.preferences.update(MODEL_GROUP_SYNC_INDEX_KEY, (raw) => {
      const parsed = parseModelGroupIndex(raw);
      newer = parsed.status !== 'ok';
      if (parsed.status !== 'ok') return undefined;
      const index = parsed.value;
      let changed = false;
      for (const [ref, item] of written) {
        const theirs = index.units.get(ref);
        if (theirs && !isNewerModelGroupStamp(item, theirs)) {
          if (!sameModelGroupStamp(item, theirs)) newer = true;
          continue;
        }
        index.units.set(ref, { at: item.at, by: item.by, ...(item.unit ? {} : { deleted: true as const }) });
        changed = true;
      }
      if (!order.sent && isNewerModelGroupStamp(order, index.order)) {
        const live = (ref: string) => index.units.has(ref) && !index.units.get(ref)!.deleted;
        const missing = index.order.refs.filter((ref) => !order.refs.includes(ref) && live(ref));
        index.order = { at: order.at, by: order.by, refs: [...order.refs.filter(live), ...missing] };
        changed = true;
      } else if (isNewerModelGroupStamp(index.order, order)) {
        newer = true;
      }
      return changed ? modelGroupIndexValue(index) : undefined;
    }, () => assertCurrent(at));
    assertCurrent(at);

    if (newer) return 'again';
    const next = copyState(pending);
    for (const [ref, { joining: _joining, over: _over, ...item }] of written) next.units.set(ref, { ...item, sent: true });
    const { joining: _joining, ...sentOrder } = order;
    next.order = { ...sentOrder, sent: true };
    await keep(at, next);
    return rerun ? 'again' : 'done';
  }

  async function runOnce(at: number): Promise<Outcome> {
    assertCurrent(at);
    const self = ports.deviceId();
    const bound = self ? await ports.boundProviders() : null;
    assertCurrent(at);
    if (!self || !bound) return 'unready';
    const places: ModelGroupPlaces = { self, bound };
    if (!state) {
      const loaded = parseState(await ports.storage.load(account!));
      assertCurrent(at);
      state = loaded;
    }
    const local = ports.store.read();
    if (!local) return 'unready';

    if (state.joined) {
      const captured = capture(state, local, places);
      if (!captured) behind = true;
      else if (captured !== state) await keep(at, captured);
    }
    const unsent = (item: SyncState) => !item.order.sent || [...item.units.values()].some((unit) => !unit.sent && !unit.foreign);
    if (state.joined && !behind && !unsent(state)) return 'done';
    const base = state.joined ? state : joining(local.config, places);
    behind = false;
    const row = await ports.preferences.read(MODEL_GROUP_SYNC_INDEX_KEY, () => assertCurrent(at));
    assertCurrent(at);
    const parsed = parseModelGroupIndex(row.value);
    if (parsed.status !== 'ok') {
      if (lastFailure !== 'UNSUPPORTED') ports.log.warn('model groups were saved by a newer version');
      lastFailure = 'UNSUPPORTED';
      return 'unready';
    }
    const wanted = new Set([...parsed.value.units].filter(([ref, theirs]) => {
      const mine = base.units.get(ref);
      return !theirs.deleted && (!mine || mine.foreign || (mine.joining && !mine.sent) || isNewerModelGroupStamp(theirs, mine));
    }).map(([ref]) => ref));
    for (const ref of unlisted) wanted.add(ref);
    const docs = await readUnits([...wanted], at);
    const next = merge(base, parsed.value, docs, local.config, self);
    unlisted = new Set();

    const shown = showModelGroups(liveUnits(next), next.order.refs, self);
    const shownIds = { route: new Set(shown.routes.map((item) => item.id)), source: new Set((shown.sourceRoutes ?? []).map((item) => item.id)) };
    const overflow = [...liveUnits(next).values()].some((unit) =>
      unit.kind !== 'auto' && !(unit.kind === 'route' ? shownIds.route : shownIds.source).has(unit.id));
    if (overflow) {
      if (lastFailure !== 'OVERFLOW') ports.log.warn('model groups do not fit together, so this computer keeps its own');
      lastFailure = 'OVERFLOW';
      return 'unready';
    }
    if (!isDeepStrictEqual(splitModelGroups(shown), splitModelGroups(local.config))) {
      const result = await ports.store.write(shown, { expectedRevision: local.revision, assertCurrent: () => assertCurrent(at) });
      assertCurrent(at);
      if (result === 'conflict') return 'again';
      ports.onApplied?.();
    }
    if (!state.joined) ports.log.info('model groups joined the account', { here: base.units.size, now: liveUnits(next).size });
    if (!isDeepStrictEqual(stateValue(next), stateValue(state))) await keep(at, next);
    return unsent(next) ? push(at) : 'done';
  }

  return {
    start() {
      if (started) return;
      started = true;
      offStore = ports.store.onChanged(() => {
        if (adopt()) schedule(MODEL_GROUP_SYNC_DEBOUNCE_MS);
      });
      adopt();
    },
    stop() {
      started = false;
      offStore?.();
      offStore = null;
      adopt();
    },
    resumed(missed) {
      if (!adopt()) return;
      if (missed) behind = true;
      failures = 0;
      schedule(0);
    },
    notifyPreferenceChanged(key) {
      if (key !== MODEL_GROUP_SYNC_INDEX_KEY || !adopt()) return;
      behind = true;
      schedule(MODEL_GROUP_SYNC_DEBOUNCE_MS);
    },
    async sync() {
      if (!adopt()) return;
      behind = true;
      await run();
    },
  };
}
