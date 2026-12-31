import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isProviderDeviceId } from '@cindy/model-providers/provider-use';
import {
  MODEL_GROUP_LIMITS,
  isAutoModelGroupId,
  modelGroupCandidateKey,
  modelGroupSourceKey,
  normalizeModelGroupsConfig,
  type ModelGroupCandidate,
  type ModelGroupsConfig,
  type ModelGroupSource,
} from '../../shared/modelGroups.js';

export const MODEL_GROUP_SYNC_INDEX_KEY = 'modelGroups.index.v1';
const UNIT_KEY_PREFIX = 'modelGroups.unit.v1:';
const UNIT_REF = /^(route|source|auto):[a-f0-9]{32}$/;
const MAX_UNITS = 512;

export type ModelGroupUnitKind = 'route' | 'source' | 'auto';
type Fields = Record<string, unknown>;

export interface ModelGroupUnit {
  kind: ModelGroupUnitKind;
  id: string;
  value: Fields;
}

export interface ModelGroupUnits {
  units: Map<string, ModelGroupUnit>;
  order: string[];
}

export interface ModelGroupSyncStamp {
  at: number;
  by: string;
}

export interface ModelGroupSyncIndex {
  units: Map<string, ModelGroupSyncStamp & { deleted?: true }>;
  order: ModelGroupSyncStamp & { refs: string[] };
}

export type ModelGroupUnitDoc = ModelGroupSyncStamp & ({ unit: ModelGroupUnit } | { deleted: true });
export type ParsedModelGroupDoc<T> = { status: 'ok'; value: T } | { status: 'unsupported' };

interface Place {
  providerId: string;
  agentDeviceId?: string;
  accountId?: string;
  allowCredits?: true;
}

export interface ModelGroupPlaces {
  self: string;
  bound(providerId: string): boolean;
}

const AUTO_FIELDS = {
  name: 'autoName',
  strategy: 'autoStrategy',
  reservePercent: 'autoReservePercent',
  effort: 'autoEffort',
  sources: 'autoSources',
  exceptions: 'autoExceptions',
  modelShown: 'autoModelShown',
} as const;
const AUTO_FLAGS = { hidden: 'hiddenAuto', switchOff: 'autoSwitchOff' } as const;
const KNOWN_FIELDS: Record<ModelGroupUnitKind, ReadonlySet<string>> = {
  route: new Set(['id', 'name', 'note', 'strategy', 'pick', 'candidates', 'exceptions', 'effort', 'autoSwitch', 'reservePercent', 'hidden', 'shown', 'parent']),
  source: new Set(['id', 'name', 'note', 'strategy', 'pick', 'sources', 'accountSettings', 'sourceOrder', 'effort', 'autoSwitch', 'reservePercent',
    'exceptions', 'modelShown', 'stoppedModels', 'auto', 'customName', 'hidden']),
  auto: new Set([...Object.keys(AUTO_FIELDS), ...Object.keys(AUTO_FLAGS)]),
};

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function modelGroupUnitRef(kind: ModelGroupUnitKind, id: string): string {
  return `${kind}:${createHash('sha256').update(`cindy:model-group-unit:v1:${kind}\n${id}`).digest('hex').slice(0, 32)}`;
}

export function modelGroupUnitKey(ref: string): string {
  return `${UNIT_KEY_PREFIX}${ref}`;
}

export function isNewerModelGroupStamp(a: ModelGroupSyncStamp, b: ModelGroupSyncStamp): boolean {
  return a.at !== b.at ? a.at > b.at : a.by > b.by;
}

export function sameModelGroupStamp(a: ModelGroupSyncStamp, b: ModelGroupSyncStamp): boolean {
  return a.at === b.at && a.by === b.by;
}

function stampOf(raw: Fields): ModelGroupSyncStamp | null {
  return Number.isSafeInteger(raw.at) && (raw.at as number) > 0 && isProviderDeviceId(raw.by)
    ? { at: raw.at as number, by: raw.by } : null;
}

const EMPTY_STAMP: ModelGroupSyncStamp = { at: 0, by: '' };

export function emptyModelGroupIndex(): ModelGroupSyncIndex {
  return { units: new Map(), order: { ...EMPTY_STAMP, refs: [] } };
}

function refsOf(raw: unknown): string[] {
  return [...new Set((Array.isArray(raw) ? raw : []).filter((ref): ref is string => typeof ref === 'string' && UNIT_REF.test(ref)))]
    .slice(0, MAX_UNITS);
}

export function parseModelGroupIndex(raw: unknown): ParsedModelGroupDoc<ModelGroupSyncIndex> {
  if (raw === null || raw === undefined) return { status: 'ok', value: emptyModelGroupIndex() };
  if (!isRecord(raw) || raw.v !== 1) return { status: 'unsupported' };
  const index = emptyModelGroupIndex();
  for (const [ref, entry] of Object.entries(isRecord(raw.units) ? raw.units : {})) {
    const stamp = UNIT_REF.test(ref) && isRecord(entry) ? stampOf(entry) : null;
    if (stamp) index.units.set(ref, { ...stamp, ...((entry as Fields).deleted === true ? { deleted: true as const } : {}) });
  }
  const order = isRecord(raw.order) ? raw.order : {};
  index.order = { ...(stampOf(order) ?? EMPTY_STAMP), refs: refsOf(order.refs) };
  return { status: 'ok', value: index };
}

export function modelGroupIndexValue(index: ModelGroupSyncIndex): Fields {
  return {
    v: 1,
    units: Object.fromEntries([...index.units].sort(([a], [b]) => (a < b ? -1 : 1))),
    order: { at: index.order.at, by: index.order.by, refs: index.order.refs },
  };
}

function parseUnit(raw: unknown): ModelGroupUnit | null {
  if (!isRecord(raw) || (raw.kind !== 'route' && raw.kind !== 'source' && raw.kind !== 'auto')) return null;
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > MODEL_GROUP_LIMITS.id || !isRecord(raw.value)) return null;
  if ((raw.kind === 'auto') !== isAutoModelGroupId(raw.id)) return null;
  return { kind: raw.kind, id: raw.id, value: raw.value };
}

export function parseModelGroupUnitDoc(ref: string, raw: unknown): ParsedModelGroupDoc<ModelGroupUnitDoc | null> {
  if (raw === null || raw === undefined) return { status: 'ok', value: null };
  if (!isRecord(raw) || raw.v !== 1) return { status: 'unsupported' };
  const stamp = stampOf(raw);
  if (!stamp) return { status: 'ok', value: null };
  if (raw.deleted === true) return { status: 'ok', value: { ...stamp, deleted: true } };
  const unit = parseUnit(raw);
  return { status: 'ok', value: unit && modelGroupUnitRef(unit.kind, unit.id) === ref ? { ...stamp, unit } : null };
}

export function modelGroupUnitDocValue(doc: ModelGroupUnitDoc): Fields {
  const stamp = { v: 1, at: doc.at, by: doc.by };
  return 'deleted' in doc ? { ...stamp, deleted: true } : { ...stamp, ...doc.unit };
}

export function splitModelGroups(config: ModelGroupsConfig): ModelGroupUnits {
  const units = new Map<string, ModelGroupUnit>();
  const order: string[] = [];
  const add = (kind: ModelGroupUnitKind, id: string, value: Fields) => {
    const ref = modelGroupUnitRef(kind, id);
    units.set(ref, { kind, id, value: plain(value) });
    if (kind !== 'auto') order.push(ref);
  };
  for (const route of config.routes) if (!route.parent) add('route', route.id, { ...route });
  for (const route of config.sourceRoutes ?? []) if (!route.auto && !isAutoModelGroupId(route.id)) add('source', route.id, { ...route });
  const autos = new Map<string, Fields>();
  const auto = (id: string) => {
    const found = autos.get(id) ?? {};
    autos.set(id, found);
    return found;
  };
  for (const [flag, field] of Object.entries(AUTO_FLAGS)) for (const id of config[field] ?? []) auto(id)[flag] = true;
  for (const [name, field] of Object.entries(AUTO_FIELDS)) {
    for (const [id, value] of Object.entries(config[field] ?? {})) auto(id)[name] = value;
  }
  for (const [id, value] of autos) add('auto', id, value);
  return { units, order };
}

export function orderedModelGroupRefs(units: ReadonlyMap<string, ModelGroupUnit>, order: readonly string[]): string[] {
  const listed = order.filter((ref) => units.has(ref) && units.get(ref)!.kind !== 'auto');
  const known = new Set(listed);
  return [...listed, ...[...units].filter(([ref, unit]) => unit.kind !== 'auto' && !known.has(ref)).map(([ref]) => ref).sort()];
}

function assemble(units: ReadonlyMap<string, ModelGroupUnit>, order: readonly string[]): ModelGroupsConfig {
  const raw: Record<string, Fields[] | string[] | Fields> = { routes: [], sourceRoutes: [], hiddenAuto: [], autoSwitchOff: [] };
  for (const ref of orderedModelGroupRefs(units, order)) {
    const unit = units.get(ref)!;
    (raw[unit.kind === 'route' ? 'routes' : 'sourceRoutes'] as Fields[]).push({ ...unit.value, id: unit.id });
  }
  for (const [, unit] of [...units].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (unit.kind !== 'auto') continue;
    for (const [flag, field] of Object.entries(AUTO_FLAGS)) if (unit.value[flag] === true) (raw[field] as string[]).push(unit.id);
    for (const [name, field] of Object.entries(AUTO_FIELDS)) {
      if (unit.value[name] !== undefined) raw[field] = { ...(raw[field] as Fields | undefined), [unit.id]: unit.value[name] };
    }
  }
  return normalizeModelGroupsConfig(raw);
}

function shownPlace<T extends Place>(item: T, self: string): T {
  if (!item.agentDeviceId) return item;
  const { agentDeviceId, ...here } = item;
  if (agentDeviceId === self) return here as T;
  const { accountId: _account, allowCredits: _credits, ...there } = item;
  return there as T;
}

function storedPlace<T extends Place>(item: T, places: ModelGroupPlaces): T {
  return !item.agentDeviceId && (item.accountId || places.bound(item.providerId)) ? { ...item, agentDeviceId: places.self } : item;
}

function sourceOfOrderKey(key: string): Place | null {
  const [agentDeviceId, providerId, accountId, ...rest] = key.split('\u0000');
  if (!providerId || rest.length > 0) return null;
  return { providerId, ...(agentDeviceId ? { agentDeviceId } : {}), ...(accountId ? { accountId } : {}) };
}

function mapOrder(raw: unknown, map: (place: Place) => Place): string[] {
  return [...new Set((Array.isArray(raw) ? raw : []).flatMap((key) => {
    const place = typeof key === 'string' ? sourceOfOrderKey(key) : null;
    return place ? [modelGroupSourceKey(map(place))] : [];
  }))];
}

const listOf = <T>(raw: unknown): T[] => (Array.isArray(raw) ? raw.filter(isRecord) as T[] : []);

function shownValue(unit: ModelGroupUnit, self: string): Fields {
  const value = { ...unit.value };
  if (unit.kind === 'route') value.candidates = listOf<ModelGroupCandidate>(value.candidates).map((item) => shownPlace(item, self));
  if (value.sources !== undefined) value.sources = listOf<ModelGroupSource>(value.sources).map((item) => shownPlace(item, self));
  if (value.accountSettings !== undefined) {
    value.accountSettings = listOf<Place>(value.accountSettings)
      .filter((item) => !item.agentDeviceId || item.agentDeviceId === self).map((item) => shownPlace(item, self));
  }
  if (value.sourceOrder !== undefined) value.sourceOrder = mapOrder(value.sourceOrder, (item) => shownPlace(item, self));
  return value;
}

export function showModelGroups(units: ReadonlyMap<string, ModelGroupUnit>, order: readonly string[], self: string): ModelGroupsConfig {
  return assemble(new Map([...units].map(([ref, unit]) => [ref, { ...unit, value: shownValue(unit, self) }])), order);
}

function storedList<T extends Place>(
  local: readonly T[],
  shown: readonly T[],
  base: readonly T[],
  keyOf: (item: T) => string,
  places: ModelGroupPlaces,
): T[] {
  if (isDeepStrictEqual(local, shown)) return [...base];
  const visible = new Map(shown.map((item) => [keyOf(item), item]));
  const origins = new Map<string, T[]>();
  const unseen: T[] = [];
  for (const item of base) {
    const projected = shownPlace(item, places.self);
    const key = keyOf(projected);
    const hiddenHere = !visible.has(key);
    if (hiddenHere) unseen.push(item);
    else origins.set(key, [...(origins.get(key) ?? []), item]);
  }
  const stored = local.flatMap((item) => {
    const key = keyOf(item);
    const from = origins.get(key);
    if (!from) return [storedPlace(item, places)];
    if (isDeepStrictEqual(item, visible.get(key))) return from;
    return from.map((origin) => {
      const { agentDeviceId: _device, accountId: _account, ...settings } = item;
      return {
        ...settings,
        providerId: origin.providerId,
        ...(origin.agentDeviceId ? { agentDeviceId: origin.agentDeviceId } : {}),
        ...(origin.accountId ? { accountId: origin.accountId } : {}),
        ...(origin.allowCredits && item.agentDeviceId ? { allowCredits: true as const } : {}),
      } as T;
    });
  });
  return [...stored, ...unseen];
}

export function storeModelGroupUnit(
  local: ModelGroupUnit,
  shown: ModelGroupUnit | undefined,
  base: ModelGroupUnit | undefined,
  places: ModelGroupPlaces,
): ModelGroupUnit {
  const value: Fields = { ...local.value };
  const before = base?.value ?? {};
  const was = shown?.value ?? {};
  if (local.kind === 'route') {
    value.candidates = storedList(
      listOf<ModelGroupCandidate>(value.candidates), listOf(was.candidates), listOf(before.candidates), modelGroupCandidateKey, places,
    );
  }
  const sources = storedList(listOf<ModelGroupSource>(value.sources), listOf(was.sources), listOf(before.sources), modelGroupSourceKey, places);
  if (local.kind === 'source' || sources.length > 0) value.sources = sources;
  if (local.kind === 'source') {
    const elsewhere = listOf<Place>(before.accountSettings).filter((item) => item.agentDeviceId && item.agentDeviceId !== places.self);
    const settings = [...listOf<Place>(value.accountSettings).map((item) => storedPlace(item, places)), ...elsewhere];
    if (settings.length > 0) value.accountSettings = settings;
    const order = isDeepStrictEqual(value.sourceOrder, was.sourceOrder)
      ? before.sourceOrder : mapOrder(value.sourceOrder, (item) => storedPlace(item, places));
    delete value.sourceOrder;
    if (Array.isArray(order) && order.length > 0) value.sourceOrder = order;
  }
  if (local.kind === 'route') delete value.sources;
  for (const [field, kept] of Object.entries(before)) {
    if (!KNOWN_FIELDS[local.kind].has(field)) value[field] = kept;
  }
  return { kind: local.kind, id: local.id, value: plain(value) };
}

export function joinAutoModelGroup(account: ModelGroupUnit, here: ModelGroupUnit): ModelGroupUnit {
  const union = (field: string) => {
    const kept = listOf<ModelGroupSource>(account.value[field]);
    const known = new Set(kept.map(modelGroupSourceKey));
    return [...kept, ...listOf<ModelGroupSource>(here.value[field]).filter((item) => !known.has(modelGroupSourceKey(item)))]
      .slice(0, MODEL_GROUP_LIMITS.candidates);
  };
  const sources = union('sources');
  const modelShown = {
    ...(isRecord(here.value.modelShown) ? here.value.modelShown : {}),
    ...(isRecord(account.value.modelShown) ? account.value.modelShown : {}),
  };
  return {
    ...account,
    value: plain({
      ...here.value,
      ...account.value,
      ...(sources.length > 0 ? { sources } : {}),
      ...(Object.keys(modelShown).length > 0 ? { modelShown } : {}),
    }),
  };
}

export function modelGroupNameHere(name: string, device: string, taken: ReadonlySet<string>): string {
  const label = [...device.trim()].slice(0, 18).join('').trim();
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const suffix = `${label ? ` · ${label}` : ''}${attempt > 1 || !label ? ` ${attempt + (label ? 0 : 1)}` : ''}`;
    const next = `${name.slice(0, MODEL_GROUP_LIMITS.name - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(next)) return next;
  }
  return name;
}
