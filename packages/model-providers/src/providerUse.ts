export const PROVIDER_LIST_INDEX_KEY = 'providers.index.v1';
export const PROVIDER_USE_HEADER_KEY = 'providers.use.v1';
export const PROVIDER_SYNC_SWITCH_KEY = 'providers.sync.v1';
const DEFINITION_KEY_PREFIX = 'providers.def.v1:';
const USE_COLUMN_KEY_PREFIX = 'providers.use.v1:';
const DEVICE_STATUS_KEY_PREFIX = 'providers.status.v1:';

export const PROVIDER_SYNC_VALUE_MAX_BYTES = 60 * 1024;
export const PROVIDER_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const ENTRY_KEY_PATTERN = /^[A-Za-z0-9._:~@-]{1,120}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_NAME_LENGTH = 128;
const MAX_VIA_DEVICES = 16;

export function isProviderEntryKey(value: unknown): value is string {
  return typeof value === 'string' && ENTRY_KEY_PATTERN.test(value) && !(value in Object.prototype);
}

export function isProviderDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID_PATTERN.test(value) && !(value in Object.prototype);
}

export function providerDefinitionKey(entryKey: string): string {
  return `${DEFINITION_KEY_PREFIX}${entryKey}`;
}

export function providerUseColumnKey(deviceId: string): string {
  return `${USE_COLUMN_KEY_PREFIX}${deviceId}`;
}

export function providerDeviceStatusKey(deviceId: string): string {
  return `${DEVICE_STATUS_KEY_PREFIX}${deviceId}`;
}

export type ProviderSyncKey =
  | { kind: 'index' }
  | { kind: 'use-header' }
  | { kind: 'use-column'; deviceId: string }
  | { kind: 'definition'; entryKey: string }
  | { kind: 'status'; deviceId: string };

export function parseProviderSyncKey(key: string): ProviderSyncKey | null {
  if (key === PROVIDER_LIST_INDEX_KEY) return { kind: 'index' };
  if (key === PROVIDER_USE_HEADER_KEY) return { kind: 'use-header' };
  if (key.startsWith(USE_COLUMN_KEY_PREFIX)) {
    const deviceId = key.slice(USE_COLUMN_KEY_PREFIX.length);
    return isProviderDeviceId(deviceId) ? { kind: 'use-column', deviceId } : null;
  }
  if (key.startsWith(DEVICE_STATUS_KEY_PREFIX)) {
    const deviceId = key.slice(DEVICE_STATUS_KEY_PREFIX.length);
    return isProviderDeviceId(deviceId) ? { kind: 'status', deviceId } : null;
  }
  if (key.startsWith(DEFINITION_KEY_PREFIX)) {
    const entryKey = key.slice(DEFINITION_KEY_PREFIX.length);
    return isProviderEntryKey(entryKey) ? { kind: 'definition', entryKey } : null;
  }
  return null;
}

export function providerSyncValueBytes(value: unknown): number {
  const json = JSON.stringify(value) ?? '';
  let bytes = 0;
  for (let i = 0; i < json.length; i += 1) {
    const unit = json.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export interface ProviderSyncSwitch {
  on: boolean;
  updatedAt: number;
  updatedBy?: string;
}

export function parseProviderSyncSwitch(raw: unknown): ProviderSyncSwitch | null {
  const doc = openVersioned(raw);
  if (!doc || doc === 'unsupported' || typeof doc.on !== 'boolean') return null;
  const updatedAt = time(doc.updatedAt);
  if (!updatedAt) return null;
  return { on: doc.on, updatedAt, ...(isProviderDeviceId(doc.updatedBy) ? { updatedBy: doc.updatedBy } : {}) };
}

export function providerSyncSwitchValue(on: boolean, at: number, by: string | null): Record<string, unknown> {
  return { v: 1, on, updatedAt: at, ...(by && isProviderDeviceId(by) ? { updatedBy: by } : {}) };
}

export type ProviderEntryKind = 'builtin' | 'api' | 'subscription' | 'local-model' | 'plugin-engine';

const ENTRY_KINDS: ReadonlySet<string> = new Set<ProviderEntryKind>([
  'builtin', 'api', 'subscription', 'local-model', 'plugin-engine',
]);

export interface ProviderListEntryFields {
  kind: ProviderEntryKind;
  name: string;
  family?: string;
  identity?: string;
  homeDeviceId?: string;
  conflictWith?: string;
}

export interface ProviderListEntry extends ProviderListEntryFields {
  origin: { deviceId: string; migrated?: true };
  updatedAt: number;
  deleted?: { at: number };
}

export interface ProviderListIndex {
  v: 1;
  entries: Record<string, ProviderListEntry>;
  order: string[];
  orderUpdatedAt?: number;
}

export type ParsedProviderDoc<T> = { status: 'ok'; value: T } | { status: 'unsupported' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max ? value : undefined;
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function openVersioned(raw: unknown): Record<string, unknown> | 'unsupported' | null {
  if (!isRecord(raw)) return null;
  if (raw.v === 1) return raw;
  return typeof raw.v === 'number' && raw.v > 1 ? 'unsupported' : null;
}

function parseEntry(raw: unknown): ProviderListEntry | null {
  if (!isRecord(raw)) return null;
  const kind = typeof raw.kind === 'string' && ENTRY_KINDS.has(raw.kind) ? (raw.kind as ProviderEntryKind) : undefined;
  const name = text(raw.name, MAX_NAME_LENGTH);
  const updatedAt = time(raw.updatedAt);
  const originDeviceId = isRecord(raw.origin) && isProviderDeviceId(raw.origin.deviceId) ? raw.origin.deviceId : undefined;
  if (!kind || !name || !updatedAt || !originDeviceId) return null;
  const homeDeviceId = isProviderDeviceId(raw.homeDeviceId) ? raw.homeDeviceId : undefined;
  if (kind === 'local-model' && !homeDeviceId) return null;
  const family = text(raw.family, 64);
  const identity = text(raw.identity, 128);
  const deletedAt = isRecord(raw.deleted) ? time(raw.deleted.at) : undefined;
  return {
    kind,
    name,
    ...(family ? { family } : {}),
    ...(identity ? { identity } : {}),
    ...(homeDeviceId ? { homeDeviceId } : {}),
    origin: { deviceId: originDeviceId, ...((raw.origin as Record<string, unknown>).migrated === true ? { migrated: true as const } : {}) },
    ...(isProviderEntryKey(raw.conflictWith) ? { conflictWith: raw.conflictWith } : {}),
    updatedAt,
    ...(deletedAt ? { deleted: { at: deletedAt } } : {}),
  };
}

export function parseProviderListIndex(raw: unknown): ParsedProviderDoc<ProviderListIndex> {
  const doc = openVersioned(raw);
  if (doc === 'unsupported') return { status: 'unsupported' };
  const entries: Record<string, ProviderListEntry> = {};
  if (doc && isRecord(doc.entries)) {
    for (const [key, value] of Object.entries(doc.entries)) {
      const entry = isProviderEntryKey(key) ? parseEntry(value) : null;
      if (entry) entries[key] = entry;
    }
  }
  const live = new Set(Object.keys(entries).filter((key) => !entries[key]!.deleted));
  const order: string[] = [];
  if (doc && Array.isArray(doc.order)) {
    for (const key of doc.order) {
      if (typeof key === 'string' && live.delete(key)) order.push(key);
    }
  }
  order.push(...[...live].sort());
  const orderUpdatedAt = doc ? time(doc.orderUpdatedAt) : undefined;
  return { status: 'ok', value: { v: 1, entries, order, ...(orderUpdatedAt ? { orderUpdatedAt } : {}) } };
}

export function liveProviderEntryKeys(index: ProviderListIndex): string[] {
  return index.order.filter((key) => own(index.entries, key)?.deleted === undefined);
}

export type ProviderUseMode = 'direct' | 'via' | 'off';

export interface ProviderUseChoice {
  mode: ProviderUseMode;
  via?: string[];
}

export interface ProviderUseCell extends ProviderUseChoice {
  updatedAt: number;
  updatedBy: string;
  unsupported?: true;
}

export interface ProviderUseDevice {
  name: string;
  platform: string;
  addedAt: number;
  updatedAt?: number;
  legacy?: true;
  migratedAt?: number;
}

export interface ProviderUseHeader {
  v: 1;
  devices: Record<string, ProviderUseDevice>;
  deviceDefaults: Record<string, ProviderUseCell>;
}

export interface ProviderUseColumn {
  v: 1;
  cells: Record<string, ProviderUseCell>;
}

export interface ProviderUseTable {
  devices: Record<string, ProviderUseDevice>;
  deviceDefaults: Record<string, ProviderUseCell>;
  cells: Record<string, Record<string, ProviderUseCell>>;
}

function viaDevices(selfDeviceId: string, raw: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (out.length >= MAX_VIA_DEVICES) break;
    if (isProviderDeviceId(item) && item !== selfDeviceId && !out.includes(item)) out.push(item);
  }
  return out;
}

function parseCell(deviceId: string, raw: unknown): ProviderUseCell | null {
  if (!isRecord(raw) || typeof raw.mode !== 'string') return null;
  const updatedAt = time(raw.updatedAt);
  if (!updatedAt) return null;
  const updatedBy = isProviderDeviceId(raw.updatedBy) ? raw.updatedBy : deviceId;
  if (raw.mode === 'direct' || raw.mode === 'off') return { mode: raw.mode, updatedAt, updatedBy };
  if (raw.mode === 'via') {
    const via = viaDevices(deviceId, raw.via);
    return { mode: 'via', ...(via.length > 0 ? { via } : {}), updatedAt, updatedBy };
  }
  return { mode: 'off', updatedAt, updatedBy, unsupported: true };
}

function parseDevice(raw: unknown): ProviderUseDevice | null {
  if (!isRecord(raw)) return null;
  const name = text(raw.name, MAX_NAME_LENGTH);
  const platform = text(raw.platform, 32);
  const addedAt = time(raw.addedAt);
  if (!name || !platform || !addedAt) return null;
  const updatedAt = time(raw.updatedAt);
  const migratedAt = time(raw.migratedAt);
  return {
    name, platform, addedAt,
    ...(updatedAt ? { updatedAt } : {}),
    ...(raw.legacy === true ? { legacy: true as const } : {}),
    ...(migratedAt ? { migratedAt } : {}),
  };
}

export function parseProviderUseHeader(raw: unknown): ParsedProviderDoc<ProviderUseHeader> {
  const doc = openVersioned(raw);
  if (doc === 'unsupported') return { status: 'unsupported' };
  const devices: Record<string, ProviderUseDevice> = {};
  const deviceDefaults: Record<string, ProviderUseCell> = {};
  if (doc && isRecord(doc.devices)) {
    for (const [deviceId, value] of Object.entries(doc.devices)) {
      const device = isProviderDeviceId(deviceId) ? parseDevice(value) : null;
      if (device) devices[deviceId] = device;
    }
  }
  if (doc && isRecord(doc.deviceDefaults)) {
    for (const [deviceId, value] of Object.entries(doc.deviceDefaults)) {
      const cell = isProviderDeviceId(deviceId) ? parseCell(deviceId, value) : null;
      if (cell) deviceDefaults[deviceId] = cell;
    }
  }
  return { status: 'ok', value: { v: 1, devices, deviceDefaults } };
}

export function parseProviderUseColumn(deviceId: string, raw: unknown): ParsedProviderDoc<ProviderUseColumn> {
  const doc = openVersioned(raw);
  if (doc === 'unsupported') return { status: 'unsupported' };
  const cells: Record<string, ProviderUseCell> = {};
  if (doc && isRecord(doc.cells)) {
    for (const [entryKey, value] of Object.entries(doc.cells)) {
      const cell = isProviderEntryKey(entryKey) ? parseCell(deviceId, value) : null;
      if (cell) cells[entryKey] = cell;
    }
  }
  return { status: 'ok', value: { v: 1, cells } };
}

export function assembleProviderUseTable(
  header: ProviderUseHeader,
  columns: Readonly<Record<string, ProviderUseColumn | undefined>>,
): ProviderUseTable {
  const cells: Record<string, Record<string, ProviderUseCell>> = {};
  for (const deviceId of Object.keys(header.devices)) {
    const column = own(columns, deviceId);
    if (!column) continue;
    for (const [entryKey, cell] of Object.entries(column.cells)) {
      (cells[entryKey] ??= {})[deviceId] = cell;
    }
  }
  return { devices: header.devices, deviceDefaults: header.deviceDefaults, cells };
}

export type ProviderDeviceStatusCode =
  | 'ready'
  | 'needs-login'
  | 'needs-key'
  | 'not-installed'
  | 'unreachable'
  | 'serving-closed';

const STATUS_CODES: ReadonlySet<string> = new Set<ProviderDeviceStatusCode>([
  'ready', 'needs-login', 'needs-key', 'not-installed', 'unreachable', 'serving-closed',
]);

export interface ProviderDeviceStatus {
  v: 1;
  appVersion: string;
  entries: Record<string, ProviderDeviceStatusCode>;
  updatedAt: number;
}

export function parseProviderDeviceStatus(raw: unknown): ProviderDeviceStatus | null {
  const doc = openVersioned(raw);
  if (!doc || doc === 'unsupported') return null;
  const updatedAt = time(doc.updatedAt);
  if (!updatedAt) return null;
  const entries: Record<string, ProviderDeviceStatusCode> = {};
  if (isRecord(doc.entries)) {
    for (const [entryKey, code] of Object.entries(doc.entries)) {
      if (isProviderEntryKey(entryKey) && typeof code === 'string' && STATUS_CODES.has(code)) {
        entries[entryKey] = code as ProviderDeviceStatusCode;
      }
    }
  }
  return { v: 1, appVersion: text(doc.appVersion, 64) ?? '', entries, updatedAt };
}

export interface ProviderUseFacts {
  index: ProviderListIndex;
  table: ProviderUseTable;
  statuses?: Readonly<Record<string, ProviderDeviceStatus | null | undefined>>;
}

export type ProviderUseSource = 'cell' | 'device-default' | 'kind-default' | 'removed';

export type ProviderUseIssue =
  | 'unsupported'
  | 'via-unavailable'
  | 'local-model-elsewhere';

export interface EffectiveProviderUse {
  mode: ProviderUseMode;
  via: string[];
  source: ProviderUseSource;
  issue?: ProviderUseIssue;
}

interface BaseUse {
  mode: ProviderUseMode;
  listed: readonly string[];
  source: ProviderUseSource;
  otherwise?: 'direct' | 'off';
  issue?: ProviderUseIssue;
}

function statusCode(facts: ProviderUseFacts, entryKey: string, deviceId: string): ProviderDeviceStatusCode | undefined {
  return own(own(facts.statuses, deviceId)?.entries, entryKey);
}


function openOn(facts: ProviderUseFacts, entryKey: string, deviceId: string): boolean {
  return statusCode(facts, entryKey, deviceId) === 'ready';
}

function localModelElsewhere(entry: ProviderListEntry | undefined, deviceId: string): boolean {
  return entry?.kind === 'local-model' && entry.homeDeviceId !== deviceId;
}

function baseUse(facts: ProviderUseFacts, entryKey: string, deviceId: string): BaseUse {
  const entry = own(facts.index.entries, entryKey);
  if (entry?.deleted) return { mode: 'off', listed: [], source: 'removed' };

  const explicit = (cell: ProviderUseCell, source: ProviderUseSource): BaseUse => {
    if (cell.unsupported) return { mode: 'off', listed: [], source, issue: 'unsupported' };
    return { mode: cell.mode, listed: cell.mode === 'via' ? (cell.via ?? []) : [], source };
  };

  const cell = own(own(facts.table.cells, entryKey), deviceId);
  if (cell) {
    if (cell.mode === 'direct' && localModelElsewhere(entry, deviceId)) {
      return { mode: 'off', listed: [], source: 'cell', issue: 'local-model-elsewhere' };
    }
    return explicit(cell, 'cell');
  }

  const fallback = own(facts.table.deviceDefaults, deviceId);
  if (fallback && !(fallback.mode === 'direct' && localModelElsewhere(entry, deviceId))) {
    return explicit(fallback, 'device-default');
  }

  if (entry?.kind === 'local-model') {
    return entry.homeDeviceId === deviceId
      ? { mode: 'direct', listed: [], source: 'kind-default' }
      : { mode: 'via', listed: [entry.homeDeviceId!], source: 'kind-default' };
  }
  const code = statusCode(facts, entryKey, deviceId);
  if (code === undefined || code === 'not-installed') return { mode: 'via', listed: [], source: 'kind-default', otherwise: 'off' };
  if (code === 'needs-login') return { mode: 'via', listed: [], source: 'kind-default', otherwise: 'direct' };
  return { mode: 'direct', listed: [], source: 'kind-default' };
}

function byRegistration(table: ProviderUseTable): (a: string, b: string) => number {
  return (a, b) => {
    const delta = (own(table.devices, a)?.addedAt ?? 0) - (own(table.devices, b)?.addedAt ?? 0);
    return delta !== 0 ? delta : a < b ? -1 : a > b ? 1 : 0;
  };
}

function viaCandidates(
  facts: ProviderUseFacts,
  entryKey: string,
  deviceId: string,
  listed: readonly string[],
  open = false,
): string[] {
  const usable = (candidate: string): boolean =>
    candidate !== deviceId &&
    own(facts.table.devices, candidate) !== undefined &&
    baseUse(facts, entryKey, candidate).mode === 'direct' &&
    (!open || openOn(facts, entryKey, candidate));
  if (listed.length > 0) return listed.filter((candidate, at) => listed.indexOf(candidate) === at && usable(candidate));
  return Object.keys(facts.table.devices).filter(usable).sort(byRegistration(facts.table));
}

export function effectiveProviderUse(
  facts: ProviderUseFacts,
  entryKey: string,
  deviceId: string,
): EffectiveProviderUse {
  const base = baseUse(facts, entryKey, deviceId);
  if (base.mode !== 'via') {
    return {
      mode: base.mode,
      via: [],
      source: base.source,
      ...(base.issue ? { issue: base.issue } : {}),
    };
  }
  const fallback = base.source === 'kind-default';
  const via = viaCandidates(facts, entryKey, deviceId, base.listed, fallback);
  if (via.length > 0) return { mode: 'via', via, source: base.source };
  if (fallback) return { mode: base.otherwise ?? 'off', via: [], source: 'kind-default' };
  return { mode: 'via', via: [], source: base.source, issue: 'via-unavailable' };
}

export function providerUseViaDemand(
  facts: ProviderUseFacts,
  entryKey: string,
  deviceId: string,
): { deviceIds: string[]; latest: number } {
  const deviceIds: string[] = [];
  let latest = 0;
  for (const [other, cell] of Object.entries(own(facts.table.cells, entryKey) ?? {})) {
    if (other === deviceId || cell.unsupported || cell.mode !== 'via' || !(cell.via ?? []).includes(deviceId)) continue;
    if (own(facts.table.devices, other) === undefined) continue;
    deviceIds.push(other);
    latest = Math.max(latest, cell.updatedAt);
  }
  return { deviceIds: deviceIds.sort(byRegistration(facts.table)), latest };
}

export type ProviderViaBlock = 'offline' | 'closed' | 'not-ready' | 'outdated';

export function pickProviderViaDevice(
  candidates: readonly string[],
  blockOf: (deviceId: string) => ProviderViaBlock | null | undefined,
): { deviceId: string | null; blocked: Array<{ deviceId: string; reason: ProviderViaBlock }> } {
  const blocked: Array<{ deviceId: string; reason: ProviderViaBlock }> = [];
  for (const deviceId of candidates) {
    const reason = blockOf(deviceId);
    if (!reason) return { deviceId, blocked };
    blocked.push({ deviceId, reason });
  }
  return { deviceId: null, blocked };
}

export function providerUseDependents(
  facts: ProviderUseFacts,
  entryKey: string,
  deviceId: string,
): Array<{ deviceId: string; others: string[] }> {
  const out: Array<{ deviceId: string; others: string[] }> = [];
  for (const other of Object.keys(facts.table.devices).sort(byRegistration(facts.table))) {
    if (other === deviceId) continue;
    const effective = effectiveProviderUse(facts, entryKey, other);
    if (effective.mode === 'via' && effective.via.includes(deviceId)) {
      out.push({ deviceId: other, others: effective.via.filter((candidate) => candidate !== deviceId) });
    }
  }
  return out;
}

export type ProviderUseChangeProblem =
  | { code: 'removed' }
  | { code: 'via-self' }
  | { code: 'via-not-direct'; deviceIds: string[] }
  | { code: 'via-unavailable' }
  | { code: 'local-model-elsewhere' }
  | { code: 'has-dependents'; deviceIds: string[]; stranded: string[] };

export function checkProviderUseChange(
  facts: ProviderUseFacts,
  change: { entryKey: string; deviceId: string; choice: ProviderUseChoice },
): ProviderUseChangeProblem[] {
  const { entryKey, deviceId, choice } = change;
  const problems: ProviderUseChangeProblem[] = [];
  const entry = own(facts.index.entries, entryKey);
  if (entry?.deleted) return [{ code: 'removed' }];
  if (choice.mode === 'via') {
    const listed = choice.via ?? [];
    if (listed.includes(deviceId)) problems.push({ code: 'via-self' });
    const others = listed.filter((candidate, at) => candidate !== deviceId && listed.indexOf(candidate) === at);
    const direct = new Set(viaCandidates(facts, entryKey, deviceId, others));
    const notDirect = others.filter((candidate) => !direct.has(candidate));
    if (notDirect.length > 0) problems.push({ code: 'via-not-direct', deviceIds: notDirect });
    if (listed.length === 0 && viaCandidates(facts, entryKey, deviceId, []).length === 0) {
      problems.push({ code: 'via-unavailable' });
    }
  }
  if (choice.mode === 'direct' && localModelElsewhere(entry, deviceId)) {
    problems.push({ code: 'local-model-elsewhere' });
  }
  if (choice.mode !== 'direct') {
    const dependents = providerUseDependents(facts, entryKey, deviceId);
    if (dependents.length > 0) {
      problems.push({
        code: 'has-dependents',
        deviceIds: dependents.map((item) => item.deviceId),
        stranded: dependents.filter((item) => item.others.length === 0).map((item) => item.deviceId),
      });
    }
  }
  return problems;
}

interface IntentStamp {
  at: number;
  base?: number;
}

export type ProviderSyncIntent =
  | ({ type: 'entry.add'; entryKey: string; entry: ProviderListEntryFields; origin: { deviceId: string; migrated?: true } } & IntentStamp)
  | ({ type: 'entry.update'; entryKey: string; patch: { name?: string; family?: string | null; identity?: string | null; conflictWith?: string | null } } & IntentStamp)
  | ({ type: 'entry.remove'; entryKey: string } & IntentStamp)
  | ({ type: 'order.set'; order: string[] } & IntentStamp)
  | ({ type: 'device.register'; deviceId: string; name: string; platform: string; legacy?: true; migratedAt?: number } & IntentStamp)
  | ({ type: 'deviceDefault.set'; deviceId: string; choice: ProviderUseChoice; by: string } & IntentStamp)
  | ({ type: 'cell.set'; entryKey: string; deviceId: string; choice: ProviderUseChoice; by: string } & IntentStamp)
  | ({ type: 'cells.prune'; deviceId: string; entryKeys: string[] } & IntentStamp);

export type ProviderSyncChange =
  | { type: 'entry.add'; entryKey: string; entry: ProviderListEntryFields; migrated?: true }
  | { type: 'entry.update'; entryKey: string; patch: { name?: string; family?: string | null; identity?: string | null; conflictWith?: string | null } }
  | { type: 'entry.remove'; entryKey: string }
  | { type: 'order.set'; order: string[] }
  | { type: 'device.register'; deviceId: string; name: string; platform: string; legacy?: true; migratedAt?: number }
  | { type: 'deviceDefault.set'; deviceId: string; choice: ProviderUseChoice }
  | { type: 'cell.set'; entryKey: string; deviceId: string; choice: ProviderUseChoice }
  | { type: 'cells.prune'; deviceId: string; entryKeys: string[] };

export function providerSyncIntentKey(intent: ProviderSyncIntent | ProviderSyncChange): string {
  switch (intent.type) {
    case 'entry.add':
    case 'entry.update':
    case 'entry.remove':
    case 'order.set':
      return PROVIDER_LIST_INDEX_KEY;
    case 'device.register':
    case 'deviceDefault.set':
      return PROVIDER_USE_HEADER_KEY;
    case 'cell.set':
    case 'cells.prune':
      return providerUseColumnKey(intent.deviceId);
  }
}

function parseChoice(deviceId: string, raw: unknown): ProviderUseChoice | null {
  if (!isRecord(raw)) return null;
  if (raw.mode === 'direct' || raw.mode === 'off') return { mode: raw.mode };
  if (raw.mode !== 'via') return null;
  const via = viaDevices(deviceId, raw.via);
  return { mode: 'via', ...(via.length > 0 ? { via } : {}) };
}

function parseEntryFields(raw: unknown): ProviderListEntryFields | null {
  if (!isRecord(raw)) return null;
  const kind = typeof raw.kind === 'string' && ENTRY_KINDS.has(raw.kind) ? (raw.kind as ProviderEntryKind) : undefined;
  const name = text(raw.name, MAX_NAME_LENGTH);
  if (!kind || !name) return null;
  const homeDeviceId = isProviderDeviceId(raw.homeDeviceId) ? raw.homeDeviceId : undefined;
  if (kind === 'local-model' && !homeDeviceId) return null;
  const family = text(raw.family, 64);
  const identity = text(raw.identity, 128);
  return {
    kind,
    name,
    ...(family ? { family } : {}),
    ...(identity ? { identity } : {}),
    ...(homeDeviceId ? { homeDeviceId } : {}),
    ...(isProviderEntryKey(raw.conflictWith) ? { conflictWith: raw.conflictWith } : {}),
  };
}

function parsePatchField(raw: unknown, valid: (value: unknown) => boolean): string | null | undefined | false {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return valid(raw) ? (raw as string) : false;
}

export function parseProviderSyncIntent(raw: unknown): ProviderSyncIntent | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  const at = time(raw.at);
  if (!at) return null;
  const base = time(raw.base);
  const stamp: IntentStamp = { at, ...(base ? { base } : {}) };
  switch (raw.type) {
    case 'entry.add': {
      const entry = parseEntryFields(raw.entry);
      if (!isProviderEntryKey(raw.entryKey) || !entry || !isRecord(raw.origin) || !isProviderDeviceId(raw.origin.deviceId)) return null;
      const origin = { deviceId: raw.origin.deviceId, ...(raw.origin.migrated === true ? { migrated: true as const } : {}) };
      return { type: 'entry.add', entryKey: raw.entryKey, entry, origin, ...stamp };
    }
    case 'entry.update': {
      if (!isProviderEntryKey(raw.entryKey) || !isRecord(raw.patch)) return null;
      const name = raw.patch.name === undefined ? undefined : (text(raw.patch.name, MAX_NAME_LENGTH) ?? false);
      const family = parsePatchField(raw.patch.family, (value) => text(value, 64) !== undefined);
      const identity = parsePatchField(raw.patch.identity, (value) => text(value, 128) !== undefined);
      const conflictWith = parsePatchField(raw.patch.conflictWith, isProviderEntryKey);
      if (name === false || family === false || identity === false || conflictWith === false) return null;
      const patch = {
        ...(name !== undefined ? { name } : {}),
        ...(family !== undefined ? { family } : {}),
        ...(identity !== undefined ? { identity } : {}),
        ...(conflictWith !== undefined ? { conflictWith } : {}),
      };
      return Object.keys(patch).length > 0 ? { type: 'entry.update', entryKey: raw.entryKey, patch, ...stamp } : null;
    }
    case 'entry.remove':
      return isProviderEntryKey(raw.entryKey) ? { type: 'entry.remove', entryKey: raw.entryKey, ...stamp } : null;
    case 'order.set': {
      if (!Array.isArray(raw.order)) return null;
      return { type: 'order.set', order: [...new Set(raw.order.filter(isProviderEntryKey))], ...stamp };
    }
    case 'device.register': {
      const name = text(raw.name, MAX_NAME_LENGTH);
      const platform = text(raw.platform, 32);
      if (!isProviderDeviceId(raw.deviceId) || !name || !platform) return null;
      const migratedAt = time(raw.migratedAt);
      return {
        type: 'device.register', deviceId: raw.deviceId, name, platform,
        ...(raw.legacy === true ? { legacy: true as const } : {}),
        ...(migratedAt ? { migratedAt } : {}),
        ...stamp,
      };
    }
    case 'deviceDefault.set': {
      const choice = isProviderDeviceId(raw.deviceId) ? parseChoice(raw.deviceId, raw.choice) : null;
      if (!choice || !isProviderDeviceId(raw.deviceId) || !isProviderDeviceId(raw.by)) return null;
      return { type: 'deviceDefault.set', deviceId: raw.deviceId, choice, by: raw.by, ...stamp };
    }
    case 'cell.set': {
      const choice = isProviderDeviceId(raw.deviceId) ? parseChoice(raw.deviceId, raw.choice) : null;
      if (!choice || !isProviderDeviceId(raw.deviceId) || !isProviderEntryKey(raw.entryKey) || !isProviderDeviceId(raw.by)) return null;
      return { type: 'cell.set', entryKey: raw.entryKey, deviceId: raw.deviceId, choice, by: raw.by, ...stamp };
    }
    case 'cells.prune': {
      if (!isProviderDeviceId(raw.deviceId) || !Array.isArray(raw.entryKeys)) return null;
      const entryKeys = [...new Set(raw.entryKeys.filter(isProviderEntryKey))];
      return entryKeys.length > 0 ? { type: 'cells.prune', deviceId: raw.deviceId, entryKeys, ...stamp } : null;
    }
    default:
      return null;
  }
}

export function stampProviderSyncChange(
  change: ProviderSyncChange,
  context: { at: number; deviceId: string; raw: unknown },
): ProviderSyncIntent | null {
  const doc = openVersioned(context.raw);
  const stampOf = (part: unknown, key: string): number | undefined => {
    const member = own(records(part), key);
    return isRecord(member) ? time(member.updatedAt) : undefined;
  };
  let base: number | undefined;
  if (doc && doc !== 'unsupported') {
    if (change.type === 'entry.add' || change.type === 'entry.update' || change.type === 'entry.remove') base = stampOf(doc.entries, change.entryKey);
    else if (change.type === 'order.set') base = time(doc.orderUpdatedAt);
    else if (change.type === 'device.register') base = deviceStamp(own(records(doc.devices), change.deviceId));
    else if (change.type === 'deviceDefault.set') base = stampOf(doc.deviceDefaults, change.deviceId);
    else if (change.type === 'cell.set') base = stampOf(doc.cells, change.entryKey);
  }
  const stamp = { at: context.at, ...(base ? { base } : {}) };
  if (change.type === 'entry.add') {
    const { migrated, ...rest } = change;
    const origin = { deviceId: context.deviceId, ...(migrated ? { migrated: true } : {}) };
    return parseProviderSyncIntent({ ...rest, origin, ...stamp });
  }
  if (change.type === 'deviceDefault.set' || change.type === 'cell.set') {
    return parseProviderSyncIntent({ ...change, by: context.deviceId, ...stamp });
  }
  return parseProviderSyncIntent({ ...change, ...stamp });
}

export type ProviderSyncApplyResult =
  | { status: 'changed'; value: Record<string, unknown> }
  | { status: 'unchanged' }
  | { status: 'superseded' }
  | { status: 'unsupported' }
  | { status: 'invalid' };

const UNCHANGED: ProviderSyncApplyResult = { status: 'unchanged' };
const SUPERSEDED: ProviderSyncApplyResult = { status: 'superseded' };

function supersedes(stamp: IntentStamp, current: number | undefined): boolean {
  return current === undefined || stamp.base === current || stamp.at > current;
}

function nextStamp(stamp: IntentStamp, current: number | undefined): number {
  return Math.max(stamp.at, (current ?? 0) + 1, (stamp.base ?? 0) + 1);
}

function records(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function withoutKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const { [key]: _removed, ...rest } = record;
  return rest;
}

function cellValue(choice: ProviderUseChoice, updatedAt: number, updatedBy: string): Record<string, unknown> {
  return {
    mode: choice.mode,
    ...(choice.mode === 'via' && choice.via && choice.via.length > 0 ? { via: choice.via } : {}),
    updatedAt,
    updatedBy,
  };
}

function setCell(
  cells: Record<string, unknown>,
  key: string,
  intent: { choice: ProviderUseChoice; by: string } & IntentStamp,
): Record<string, unknown> | null {
  const existing = own(cells, key);
  const current = isRecord(existing) ? time(existing.updatedAt) : undefined;
  if (!supersedes(intent, current)) return null;
  const kept = isRecord(existing) ? withoutKey(existing, 'via') : {};
  return { ...cells, [key]: { ...kept, ...cellValue(intent.choice, nextStamp(intent, current), intent.by) } };
}

function liveKeysOf(entries: Record<string, unknown>): string[] {
  return Object.keys(entries).filter((key) => {
    const entry = entries[key];
    return isProviderEntryKey(key) && isRecord(entry) && !isRecord(entry.deleted);
  });
}

function reorder(entries: Record<string, unknown>, order: readonly string[], wanted: readonly string[]): string[] {
  const live = new Set(liveKeysOf(entries));
  const next = wanted.filter((key) => live.delete(key));
  next.push(...order.filter((key) => live.delete(key)), ...[...live].sort());
  return next;
}

function deviceStamp(device: unknown): number | undefined {
  if (!isRecord(device) || time(device.addedAt) === undefined) return undefined;
  return time(device.updatedAt) ?? time(device.addedAt);
}

function applyToIndex(
  doc: Record<string, unknown>,
  intent: Extract<ProviderSyncIntent, { type: 'entry.add' | 'entry.update' | 'entry.remove' | 'order.set' }>,
  now: number,
): Record<string, unknown> | null {
  const entries = records(doc.entries);
  const order = Array.isArray(doc.order) ? doc.order.filter((key): key is string => typeof key === 'string') : [];
  const finish = (nextEntries: Record<string, unknown>, nextOrder: string[], extra: Record<string, unknown> = {}) => {
    const kept: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(nextEntries)) {
      const deletedAt = isRecord(entry) && isRecord(entry.deleted) ? time(entry.deleted.at) : undefined;
      if (deletedAt === undefined || deletedAt + PROVIDER_TOMBSTONE_TTL_MS > now) kept[key] = entry;
    }
    return { ...doc, v: 1, entries: kept, order: nextOrder, ...extra };
  };

  if (intent.type === 'order.set') {
    if (!supersedes(intent, time(doc.orderUpdatedAt))) return null;
    return finish(entries, reorder(entries, order, intent.order), { orderUpdatedAt: nextStamp(intent, time(doc.orderUpdatedAt)) });
  }

  const existing = own(entries, intent.entryKey);
  const current = isRecord(existing) ? time(existing.updatedAt) : undefined;
  const deletedAt = isRecord(existing) && isRecord(existing.deleted) ? (time(existing.deleted.at) ?? current ?? 0) : undefined;

  if (intent.type === 'entry.add') {
    if (isRecord(existing) && current !== undefined) {
      if (deletedAt === undefined) return null;
      if (intent.origin.migrated || !(intent.base === current || intent.at > deletedAt)) return null;
    }
    const entry = { ...intent.entry, origin: intent.origin, updatedAt: nextStamp(intent, current) };
    return finish({ ...entries, [intent.entryKey]: entry }, [...order.filter((key) => key !== intent.entryKey), intent.entryKey]);
  }

  if (!isRecord(existing) || current === undefined || deletedAt !== undefined) return null;
  if (!supersedes(intent, current)) return null;

  if (intent.type === 'entry.remove') {
    const at = nextStamp(intent, current);
    return finish(
      { ...entries, [intent.entryKey]: { ...existing, updatedAt: at, deleted: { at } } },
      order.filter((key) => key !== intent.entryKey),
    );
  }

  let next: Record<string, unknown> = existing;
  for (const [field, value] of Object.entries(intent.patch)) {
    if (value === undefined) continue;
    next = value === null ? withoutKey(next, field) : { ...next, [field]: value };
  }
  return finish({ ...entries, [intent.entryKey]: { ...next, updatedAt: nextStamp(intent, current) } }, order);
}

function applyToHeader(
  doc: Record<string, unknown>,
  intent: Extract<ProviderSyncIntent, { type: 'device.register' | 'deviceDefault.set' }>,
): Record<string, unknown> | null {
  if (intent.type === 'deviceDefault.set') {
    const deviceDefaults = setCell(records(doc.deviceDefaults), intent.deviceId, intent);
    return deviceDefaults ? { ...doc, v: 1, devices: records(doc.devices), deviceDefaults } : null;
  }
  const devices = records(doc.devices);
  const existing = own(devices, intent.deviceId);
  const current = deviceStamp(existing);
  let device: Record<string, unknown>;
  if (isRecord(existing) && current !== undefined) {
    if (existing.name === intent.name && existing.platform === intent.platform) return null;
    if (!supersedes(intent, current)) return null;
    device = { ...existing, name: intent.name, platform: intent.platform, updatedAt: nextStamp(intent, current) };
  } else {
    device = {
      name: intent.name,
      platform: intent.platform,
      addedAt: intent.at,
      ...(intent.legacy ? { legacy: true } : {}),
      ...(intent.migratedAt ? { migratedAt: intent.migratedAt } : {}),
    };
  }
  return { ...doc, v: 1, devices: { ...devices, [intent.deviceId]: device }, deviceDefaults: records(doc.deviceDefaults) };
}

function applyToColumn(
  doc: Record<string, unknown>,
  intent: Extract<ProviderSyncIntent, { type: 'cell.set' | 'cells.prune' }>,
): Record<string, unknown> | null {
  const cells = records(doc.cells);
  if (intent.type === 'cell.set') {
    const next = setCell(cells, intent.entryKey, intent);
    return next ? { ...doc, v: 1, cells: next } : null;
  }
  const drop = intent.entryKeys.filter((key) => {
    const cell = own(cells, key);
    if (cell === undefined) return false;
    const current = isRecord(cell) ? time(cell.updatedAt) : undefined;
    return current === undefined || intent.at > current;
  });
  if (drop.length === 0) return null;
  let next = cells;
  for (const key of drop) next = withoutKey(next, key);
  return { ...doc, v: 1, cells: next };
}

function sameChoice(cell: unknown, choice: ProviderUseChoice): boolean {
  if (!isRecord(cell) || cell.mode !== choice.mode) return false;
  if (choice.mode !== 'via') return true;
  const wanted = choice.via ?? [];
  const listed = Array.isArray(cell.via) ? cell.via : [];
  return listed.length === wanted.length && wanted.every((deviceId, at) => listed[at] === deviceId);
}

function intentHolds(doc: Record<string, unknown>, intent: ProviderSyncIntent): boolean {
  switch (intent.type) {
    case 'entry.add': {
      const entry = own(records(doc.entries), intent.entryKey);
      return isRecord(entry) && !isRecord(entry.deleted);
    }
    case 'entry.update': {
      const entry = own(records(doc.entries), intent.entryKey);
      if (!isRecord(entry) || isRecord(entry.deleted)) return false;
      return Object.entries(intent.patch).every(([field, value]) =>
        value === undefined || (value === null ? own(entry, field) === undefined : own(entry, field) === value));
    }
    case 'entry.remove': {
      const entry = own(records(doc.entries), intent.entryKey);
      return !isRecord(entry) || isRecord(entry.deleted);
    }
    case 'order.set': {
      const order = Array.isArray(doc.order) ? doc.order : [];
      const wanted = reorder(records(doc.entries), order.filter((key): key is string => typeof key === 'string'), intent.order);
      return wanted.length === order.length && wanted.every((key, at) => order[at] === key);
    }
    case 'device.register': {
      const device = own(records(doc.devices), intent.deviceId);
      return isRecord(device) && device.name === intent.name && device.platform === intent.platform;
    }
    case 'deviceDefault.set':
      return sameChoice(own(records(doc.deviceDefaults), intent.deviceId), intent.choice);
    case 'cell.set':
      return sameChoice(own(records(doc.cells), intent.entryKey), intent.choice);
    case 'cells.prune':
      return true;
  }
}

export function applyProviderSyncIntent(raw: unknown, input: ProviderSyncIntent, now: number): ProviderSyncApplyResult {
  const intent = parseProviderSyncIntent(input);
  if (!intent) return { status: 'invalid' };
  const opened = openVersioned(raw);
  if (opened === 'unsupported') return { status: 'unsupported' };
  const doc = opened ?? {};
  let next: Record<string, unknown> | null;
  switch (intent.type) {
    case 'entry.add':
    case 'entry.update':
    case 'entry.remove':
    case 'order.set':
      next = applyToIndex(doc, intent, now);
      break;
    case 'device.register':
    case 'deviceDefault.set':
      next = applyToHeader(doc, intent);
      break;
    case 'cell.set':
    case 'cells.prune':
      next = applyToColumn(doc, intent);
      break;
  }
  if (next) return { status: 'changed', value: next };
  return intentHolds(doc, intent) ? UNCHANGED : SUPERSEDED;
}

const DEFINITION_FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/;

export function isProviderDefinitionFingerprint(value: unknown): value is string {
  return typeof value === 'string' && DEFINITION_FINGERPRINT_PATTERN.test(value);
}

export interface ProviderDefinition {
  v: 1;
  fingerprint: string;
  updatedAt: number;
  updatedBy?: string;
}

export function parseProviderDefinition(raw: unknown): ParsedProviderDoc<ProviderDefinition | null> {
  const doc = openVersioned(raw);
  if (doc === 'unsupported') return { status: 'unsupported' };
  const updatedAt = doc ? time(doc.updatedAt) : undefined;
  if (!doc || !isProviderDefinitionFingerprint(doc.fingerprint) || !updatedAt) return { status: 'ok', value: null };
  return {
    status: 'ok',
    value: {
      v: 1,
      fingerprint: doc.fingerprint,
      updatedAt,
      ...(isProviderDeviceId(doc.updatedBy) ? { updatedBy: doc.updatedBy } : {}),
    },
  };
}

export interface ProviderDefinitionChange {
  fingerprint: string;
  by: string;
  at: number;
  base?: number;
  ifAbsent?: true;
}

export function applyProviderDefinitionChange(raw: unknown, change: ProviderDefinitionChange): ProviderSyncApplyResult {
  const at = time(change.at);
  if (!isProviderDefinitionFingerprint(change.fingerprint) || !at || !isProviderDeviceId(change.by)) return { status: 'invalid' };
  const base = time(change.base);
  const stamp: IntentStamp = { at, ...(base ? { base } : {}) };
  const opened = openVersioned(raw);
  if (opened === 'unsupported') return { status: 'unsupported' };
  const existing = opened && isProviderDefinitionFingerprint(opened.fingerprint) ? opened.fingerprint : undefined;
  const current = opened && existing !== undefined ? time(opened.updatedAt) : undefined;
  if (existing !== undefined && current !== undefined) {
    if (existing === change.fingerprint) return UNCHANGED;
    if (change.ifAbsent === true || !supersedes(stamp, current)) return SUPERSEDED;
  }
  return {
    status: 'changed',
    value: { ...opened, v: 1, fingerprint: change.fingerprint, updatedAt: nextStamp(stamp, current), updatedBy: change.by },
  };
}
