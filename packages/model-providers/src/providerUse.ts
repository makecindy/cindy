/**
 * providerUse —— 账号级「供应商清单」与「供应商 × 电脑」使用方式表的格式与规则(纯逻辑,跨端共享)。
 *
 * 这些记录存在聊天服务器上账号私有的设置项里,同账号的电脑和手机都能读写,不含任何秘密
 * (没有密钥、令牌、邮箱、额度):
 *   - `providers.index.v1`             清单索引:有哪些供应商、名字、左栏顺序、删除记录
 *   - `providers.def.v1:<EntryKey>`    一个供应商去掉凭证后的定义(格式由写入方定,这里只管键)
 *   - `providers.use.v1`               使用方式表的表头:登记过的电脑、每台电脑的默认用法
 *   - `providers.use.v1:<DeviceId>`    一台电脑的那一列:它对每个供应商明确选过的用法
 *   - `providers.status.v1:<DeviceId>` 一台电脑自己报的状态码,只有它自己写
 *
 * 表按电脑拆成一列一条:设备 ID 现在是 64 个字符,一个格子约 190 字节,整张表放在一条里时
 * 「几十个供应商 × 十来台电脑」就会超过服务器单条 65536 字节的上限。
 *
 * 三条约定,各端的同步层都要守:
 *   1. 读:`parse*` 给出本版本看得懂的部分。更新的版本写的整条记录(`v` 更大)读不了,
 *      返回 `unsupported`,这台设备不显示也不改写它。
 *   2. 写:一次修改是一个「意图」(`ProviderSyncIntent`),用 `applyProviderSyncIntent` 套到
 *      服务器上最新的原始值上,只换它那一格/那一条里本版本负责的字段。其余内容原样保留——别的格子
 *      和条目,以及它要改的那一格/那一条里本版本不认识的字段(更新的版本加的)。唯一的例外:重新
 *      添加一个已删除的供应商是一条新的条目,不带回删除前的任何内容。
 *      带版本号写入冲突时重读、重套即可,同一个意图套两次结果不变。
 *   3. 同一格被两台设备改:后改的为准(`at` 更大);在看到对方的值之后改的(`base` 对得上)总是生效,
 *      不受两台电脑时钟差的影响。清单里的条目、左栏顺序、电脑的名字、每台的默认和每个格子都按这
 *      一条来,没有哪种修改会不看先后就盖掉现有的值。输了的修改返回 `superseded`,不写、也不算成功。
 */

// ─── 键 ──────────────────────────────────────────────────────────────────────

export const PROVIDER_LIST_INDEX_KEY = 'providers.index.v1';
export const PROVIDER_USE_HEADER_KEY = 'providers.use.v1';
const DEFINITION_KEY_PREFIX = 'providers.def.v1:';
const USE_COLUMN_KEY_PREFIX = 'providers.use.v1:';
const DEVICE_STATUS_KEY_PREFIX = 'providers.status.v1:';

/** 单条设置项能放多大(JSON 的 UTF-8 字节数)。服务器上限是 65536,留出余量,与伙伴同步一致。 */
export const PROVIDER_SYNC_VALUE_MAX_BYTES = 60 * 1024;
/** 删除记录保留多久:离线不超过这么久的电脑带着旧副本回来,不会把删掉的供应商写回清单。 */
export const PROVIDER_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const ENTRY_KEY_PATTERN = /^[A-Za-z0-9._:~@-]{1,120}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_NAME_LENGTH = 128;
const MAX_VIA_DEVICES = 16;

/** 清单里一个供应商的键(§3.1:内置编号、自定义编号、`sub:<身份摘要>`、`plugin:<插件>:<引擎>`)。 */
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

/** 一个设置项的键是不是这里的记录;不是(别的功能的键、格式不对)返回 null。 */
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

/** `JSON.stringify(value)` 的 UTF-8 字节数(不依赖 Buffer / TextEncoder,手机端也能用)。 */
export function providerSyncValueBytes(value: unknown): number {
  const json = JSON.stringify(value) ?? '';
  let bytes = 0;
  for (let i = 0; i < json.length; i += 1) {
    const unit = json.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      // JSON.stringify 不会留下落单的代理项,高位后面一定跟着低位:这一对共 4 字节。
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

// ─── 清单 ────────────────────────────────────────────────────────────────────

export type ProviderEntryKind = 'builtin' | 'api' | 'subscription' | 'local-model' | 'plugin-engine';

const ENTRY_KINDS: ReadonlySet<string> = new Set<ProviderEntryKind>([
  'builtin', 'api', 'subscription', 'local-model', 'plugin-engine',
]);

/** 清单里一条供应商能由用户改的部分。 */
export interface ProviderListEntryFields {
  kind: ProviderEntryKind;
  /** 用户看到的名字,不含邮箱。 */
  name: string;
  /** anthropic / openai / xai …,用于图标与合并。 */
  family?: string;
  /** 订阅连接:已核实身份的摘要(不是邮箱)。 */
  identity?: string;
  /** 本地模型:装在哪台电脑上(必填;回环地址只在那台有意义)。 */
  homeDeviceId?: string;
  /** 编号相同但配置不同时并存的另一条。 */
  conflictWith?: string;
}

export interface ProviderListEntry extends ProviderListEntryFields {
  /** 谁加进来的;`migrated` = 升级时从那台电脑现有的供应商合并进来的。 */
  origin: { deviceId: string; migrated?: true };
  updatedAt: number;
  /** 已删除。记录留 `PROVIDER_TOMBSTONE_TTL_MS`,期间旧副本不能把它加回来。 */
  deleted?: { at: number };
}

export interface ProviderListIndex {
  v: 1;
  /** 含删除记录;只要还在用的,用 `liveProviderEntryKeys`。 */
  entries: Record<string, ProviderListEntry>;
  /** 左栏顺序:恰好是全部未删除的条目,各出现一次。 */
  order: string[];
  orderUpdatedAt?: number;
}

/** 读到的一条记录。`unsupported`:更新的版本写的,这个版本读不了,不显示也不改写。 */
export type ParsedProviderDoc<T> = { status: 'ok'; value: T } | { status: 'unsupported' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 只认自己的属性:键来自服务器,不能让 `constructor` 这类名字读到原型上的东西。 */
function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max ? value : undefined;
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 没写过或内容不成形 → null(当作空的);`v` 更大 → `unsupported`。 */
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

/** 清单里还在用的条目,按左栏顺序。 */
export function liveProviderEntryKeys(index: ProviderListIndex): string[] {
  return index.order.filter((key) => own(index.entries, key)?.deleted === undefined);
}

// ─── 使用方式表 ──────────────────────────────────────────────────────────────

/** 一台电脑对一个供应商:直接用、经另一台电脑用、不用。 */
export type ProviderUseMode = 'direct' | 'via' | 'off';

export interface ProviderUseChoice {
  mode: ProviderUseMode;
  /** `via` 时的候选电脑,按先后;省略 = 自动(所有直接用这个供应商的电脑,按登记先后)。 */
  via?: string[];
}

export interface ProviderUseCell extends ProviderUseChoice {
  updatedAt: number;
  /** 在哪台设备上改的。 */
  updatedBy: string;
  /** 更新的版本写了这个版本不认识的用法:按「不用」处理,界面提示需要更新。 */
  unsupported?: true;
}

export interface ProviderUseDevice {
  name: string;
  platform: string;
  /** 登记进表的时间;「自动」候选按它排先后。 */
  addedAt: number;
  /** 名字最近一次改动的时间(登记之后没改过就没有);旧的登记晚到时靠它不盖掉新名字。 */
  updatedAt?: number;
  /** 升级前就在用的电脑:别的电脑带进来的供应商在它上面先「待确认」。 */
  legacy?: true;
  migratedAt?: number;
}

/** `providers.use.v1`:表头。 */
export interface ProviderUseHeader {
  v: 1;
  devices: Record<string, ProviderUseDevice>;
  deviceDefaults: Record<string, ProviderUseCell>;
}

/** `providers.use.v1:<DeviceId>`:一台电脑的那一列,只存明确选过的格子。 */
export interface ProviderUseColumn {
  v: 1;
  cells: Record<string, ProviderUseCell>;
}

/** 表头加各列拼起来的整张表:`cells[EntryKey][DeviceId]`。 */
export interface ProviderUseTable {
  devices: Record<string, ProviderUseDevice>;
  deviceDefaults: Record<string, ProviderUseCell>;
  cells: Record<string, Record<string, ProviderUseCell>>;
}

/** 候选电脑:去掉自己、重复和格式不对的,保持先后。 */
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

/** 只收登记过的电脑的列:没登记的那台还没完成升级,别的电脑不该按它的半成品算。 */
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

// ─── 每台电脑自己报的状态 ────────────────────────────────────────────────────

export type ProviderDeviceStatusCode =
  | 'ready'
  | 'needs-login'
  | 'needs-key'
  | 'not-installed'
  | 'unreachable'
  /** 这台自己能用,但没有允许别的电脑调用。 */
  | 'serving-closed';

const STATUS_CODES: ReadonlySet<string> = new Set<ProviderDeviceStatusCode>([
  'ready', 'needs-login', 'needs-key', 'not-installed', 'unreachable', 'serving-closed',
]);

export interface ProviderDeviceStatus {
  v: 1;
  appVersion: string;
  /** 只有状态码,没有账号、邮箱或地址。 */
  entries: Record<string, ProviderDeviceStatusCode>;
  updatedAt: number;
}

/** 没报过、读不了或不成形都返回 null(界面按「不知道」显示)。 */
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

// ─── 一个格子最终怎么用 ──────────────────────────────────────────────────────

export interface ProviderUseFacts {
  index: ProviderListIndex;
  table: ProviderUseTable;
  /** 每台电脑自己报的状态;没有 = 不知道(按没登录算)。本机的那份由调用方用本机事实填。 */
  statuses?: Readonly<Record<string, ProviderDeviceStatus | null | undefined>>;
}

/**
 * 这个结果是按哪条规则得出的:
 *   `cell` 明确选过 · `pending` 待确认 · `device-default` 这台电脑的默认 ·
 *   `kind-default` 按供应商类型 · `removed` 供应商已从清单删除。
 */
export type ProviderUseSource = 'cell' | 'pending' | 'device-default' | 'kind-default' | 'removed';

export type ProviderUseIssue =
  /** 更新的版本写的用法,这个版本不认识。 */
  | 'unsupported'
  /** 选了经别的电脑用,但候选里没有一台直接用这个供应商。 */
  | 'via-unavailable'
  /** 本地模型在没装它的电脑上被设成了直接用。 */
  | 'local-model-elsewhere';

export interface EffectiveProviderUse {
  mode: ProviderUseMode;
  /** `via` 时的候选电脑,按先后,只含直接用这个供应商的;其余情况为空。 */
  via: string[];
  source: ProviderUseSource;
  /** 待确认:升级时别的电脑带进来、这台原来没有的供应商。表现同「不用」,等用户确认。 */
  pending: boolean;
  /** 明确的选择不成立时的原因;`unsupported` 和 `local-model-elsewhere` 按「不用」处理。 */
  issue?: ProviderUseIssue;
}

interface BaseUse {
  mode: ProviderUseMode;
  /** 明确排的候选;空且 `mode` 为 `via` = 自动。 */
  listed: readonly string[];
  source: ProviderUseSource;
  pending?: true;
  issue?: ProviderUseIssue;
}

function statusReady(facts: ProviderUseFacts, entryKey: string, deviceId: string): boolean {
  const code = own(own(facts.statuses, deviceId)?.entries, entryKey);
  return code === 'ready' || code === 'serving-closed';
}

function localModelElsewhere(entry: ProviderListEntry | undefined, deviceId: string): boolean {
  return entry?.kind === 'local-model' && entry.homeDeviceId !== deviceId;
}

/** 这台电脑按规则该怎么用,还没核对候选电脑。不看别的电脑的格子,所以不会互相绕。 */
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

  // 升级时别的电脑带进来的供应商,在升级前就在用的电脑上先不启用(这台自己升级时
  // 已经给它原有的每个供应商都写了格子,所以没有格子 = 原来没有)。
  if (entry?.origin.migrated && entry.origin.deviceId !== deviceId && own(facts.table.devices, deviceId)?.legacy) {
    return { mode: 'off', listed: [], source: 'pending', pending: true };
  }

  const fallback = own(facts.table.deviceDefaults, deviceId);
  // 整台默认「直接用」对装在别处的本地模型不成立,那一个按类型走。
  if (fallback && !(fallback.mode === 'direct' && localModelElsewhere(entry, deviceId))) {
    return explicit(fallback, 'device-default');
  }

  // 不在清单里的(Cindy AI、企业发放的、分享来的)各有账号级通道,默认直接用。
  if (!entry || entry.kind === 'api') return { mode: 'direct', listed: [], source: 'kind-default' };
  if (entry.kind === 'local-model') {
    return entry.homeDeviceId === deviceId
      ? { mode: 'direct', listed: [], source: 'kind-default' }
      : { mode: 'via', listed: [entry.homeDeviceId!], source: 'kind-default' };
  }
  // 要登录的(内置、订阅、插件引擎):这台已登录则直接用,否则经已登录的电脑用。
  return statusReady(facts, entryKey, deviceId)
    ? { mode: 'direct', listed: [], source: 'kind-default' }
    : { mode: 'via', listed: [], source: 'kind-default' };
}

function byRegistration(table: ProviderUseTable): (a: string, b: string) => number {
  return (a, b) => {
    const delta = (own(table.devices, a)?.addedAt ?? 0) - (own(table.devices, b)?.addedAt ?? 0);
    return delta !== 0 ? delta : a < b ? -1 : a > b ? 1 : 0;
  };
}

/** 这台电脑想经别的电脑用时,真正可选的候选:登记过、不是自己、对这个供应商是直接用。 */
function viaCandidates(facts: ProviderUseFacts, entryKey: string, deviceId: string, listed: readonly string[]): string[] {
  const usable = (candidate: string): boolean =>
    candidate !== deviceId &&
    own(facts.table.devices, candidate) !== undefined &&
    baseUse(facts, entryKey, candidate).mode === 'direct';
  if (listed.length > 0) return listed.filter((candidate, at) => listed.indexOf(candidate) === at && usable(candidate));
  return Object.keys(facts.table.devices).filter(usable).sort(byRegistration(facts.table));
}

/**
 * 一台电脑对一个供应商最终怎么用(顺序即优先级):
 *   1. 明确选过的格子
 *   2. 升级时别的电脑带进来、这台原来没有 → 待确认(表现同「不用」)
 *   3. 这台电脑的默认
 *   4. 按类型:API Key → 直接用;要登录的 → 这台已登录则直接用,否则经已登录的电脑用;
 *      本地模型 → 装在这台则直接用,否则经那台用
 *
 * 「经别的电脑用」的候选只能是直接用的电脑,不允许 A 经 B、B 又经 C。明确选了却一台候选都
 * 没有时保持 `via` 并标出 `via-unavailable`,不自动改成直接用,也不去找候选之外的电脑。
 */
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
      pending: base.pending === true,
      ...(base.issue ? { issue: base.issue } : {}),
    };
  }
  const via = viaCandidates(facts, entryKey, deviceId, base.listed);
  if (via.length > 0) return { mode: 'via', via, source: base.source, pending: false };
  // 没有任何一台登录过:不是「经别的电脑用却用不了」,而是这台需要登录。
  if (base.source === 'kind-default' && base.listed.length === 0) {
    return { mode: 'direct', via: [], source: 'kind-default', pending: false };
  }
  return { mode: 'via', via: [], source: base.source, pending: false, issue: 'via-unavailable' };
}

/** 候选电脑当前为什么用不了。 */
export type ProviderViaBlock = 'offline' | 'closed' | 'not-ready' | 'outdated';

/**
 * 按先后取第一台能用的候选(只做备用,不轮流、不分摊)。`blocked` 是排在它前面被跳过的;
 * 一台都不行时 `deviceId` 为 null,`blocked` 是全部候选,界面据此写明原因。
 */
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

/** 正经这台电脑用这个供应商的其他电脑;`others` 是它们除这台之外还剩的候选。 */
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
  /** 这个供应商已经从清单里删除。 */
  | { code: 'removed' }
  /** 候选里有自己。 */
  | { code: 'via-self' }
  /** 这些候选不是直接用这个供应商的电脑。 */
  | { code: 'via-not-direct'; deviceIds: string[] }
  /** 选了自动,但没有任何一台电脑直接用这个供应商。 */
  | { code: 'via-unavailable' }
  /** 本地模型只能在装它的那台电脑上直接用。 */
  | { code: 'local-model-elsewhere' }
  /** 这些电脑正经这台用;`stranded` 是改完之后没有别的候选可用的,要一并处理。 */
  | { code: 'has-dependents'; deviceIds: string[]; stranded: string[] };

/** 写入一个格子之前的检查;返回空数组 = 可以写。 */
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

// ─── 修改(意图) ──────────────────────────────────────────────────────────────

/** 一次修改发生的时间,以及它是在看到哪个版本之后改的(见头注第 3 条)。 */
interface IntentStamp {
  /** 用户做这次修改的时间(这台设备的时钟,毫秒)。 */
  at: number;
  /** 修改时看到的那一格/那一条的 `updatedAt`;没有 = 当时还不存在或不知道。 */
  base?: number;
}

export type ProviderSyncIntent =
  /** 往清单里加一条。已经有同键的条目时不覆盖;删除记录还在时,只有用户明确重新添加才恢复。 */
  | ({ type: 'entry.add'; entryKey: string; entry: ProviderListEntryFields; origin: { deviceId: string; migrated?: true } } & IntentStamp)
  /** 改一条的名字等;`null` = 去掉这个字段。 */
  | ({ type: 'entry.update'; entryKey: string; patch: { name?: string; family?: string | null; identity?: string | null; conflictWith?: string | null } } & IntentStamp)
  | ({ type: 'entry.remove'; entryKey: string } & IntentStamp)
  | ({ type: 'order.set'; order: string[] } & IntentStamp)
  /** 登记一台电脑(或更新它的名字)。登记时间和 `legacy` 只在第一次登记时写。 */
  | ({ type: 'device.register'; deviceId: string; name: string; platform: string; legacy?: true; migratedAt?: number } & IntentStamp)
  | ({ type: 'deviceDefault.set'; deviceId: string; choice: ProviderUseChoice; by: string } & IntentStamp)
  | ({ type: 'cell.set'; entryKey: string; deviceId: string; choice: ProviderUseChoice; by: string } & IntentStamp)
  /** 清掉这台电脑那一列里已删除供应商留下的格子;这次清理发出之后才选的格子不动。 */
  | ({ type: 'cells.prune'; deviceId: string; entryKeys: string[] } & IntentStamp);

/**
 * 界面或后台要做的一次修改。发生时间、在哪台设备上改的、改之前看到的版本,由同步层在提交时
 * 用 `stampProviderSyncChange` 补上,变成可以排队和重放的意图。
 */
export type ProviderSyncChange =
  /** `migrated` = 升级时从这台电脑现有的供应商合并进来的。 */
  | { type: 'entry.add'; entryKey: string; entry: ProviderListEntryFields; migrated?: true }
  | { type: 'entry.update'; entryKey: string; patch: { name?: string; family?: string | null; identity?: string | null; conflictWith?: string | null } }
  | { type: 'entry.remove'; entryKey: string }
  | { type: 'order.set'; order: string[] }
  | { type: 'device.register'; deviceId: string; name: string; platform: string; legacy?: true; migratedAt?: number }
  | { type: 'deviceDefault.set'; deviceId: string; choice: ProviderUseChoice }
  | { type: 'cell.set'; entryKey: string; deviceId: string; choice: ProviderUseChoice }
  | { type: 'cells.prune'; deviceId: string; entryKeys: string[] };

/** 这个意图(或修改)要改哪一条设置项。 */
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

/** `undefined` = 没给;`null` = 去掉;格式不对时整个意图作废(返回 false)。 */
function parsePatchField(raw: unknown, valid: (value: unknown) => boolean): string | null | undefined | false {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return valid(raw) ? (raw as string) : false;
}

/**
 * 校验并规整一个意图(排在本机队列里的意图重启后要重新读回来)。格式不对,或是更新的版本
 * 才有的类型,返回 null:丢弃,不拦住后面的。
 */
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

/**
 * 把一次修改变成意图:补上时间 `at`、改动的设备,以及 `base`——`raw`(这条设置项当前的值,含本机
 * 还没发出去的修改)里要改的那一格/那一条的 `updatedAt`,表示「是在看到它之后改的」。
 * 修改不成形时返回 null。
 */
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
  /** 已经是这次修改要的结果:不用写。 */
  | { status: 'unchanged' }
  /**
   * 没有生效,记录保持原样:被更晚的修改盖过了,或者它要改的那一条已经不在了(比如升级合并带来
   * 的旧副本碰上已删除的供应商)。不用写,也不该算成功。
   */
  | { status: 'superseded' }
  /** 这条记录是更新的版本写的,这个版本不能改。 */
  | { status: 'unsupported' }
  /** 意图本身不成形,丢弃。 */
  | { status: 'invalid' };

const UNCHANGED: ProviderSyncApplyResult = { status: 'unchanged' };
const SUPERSEDED: ProviderSyncApplyResult = { status: 'superseded' };

/** 现有的值是否该让位给这次修改:还不存在、修改是在看到它之后做的,或者修改更晚。 */
function supersedes(stamp: IntentStamp, current: number | undefined): boolean {
  return current === undefined || stamp.base === current || stamp.at > current;
}

/**
 * 写入后的时间戳只往前走,并且一定晚于这次修改的 `at` 和 `base`:这样同一个意图再套一次时
 * 既不算「更晚」也不算「看到之后改的」,不会重复生效。
 */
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

/**
 * 写一个格子(某列里的一格,或表头里某台的默认)。值没变也照写:时间戳要跟着走,
 * 否则一个更早的修改晚到时会盖过这一次。
 *
 * 只换本版本负责的那几个字段(`mode`、`via`、`updatedAt`、`updatedBy`);格子里更新的版本加的
 * 字段原样留着,不因为这台设备改了一次用法就丢掉。
 */
function setCell(
  cells: Record<string, unknown>,
  key: string,
  intent: { choice: ProviderUseChoice; by: string } & IntentStamp,
): Record<string, unknown> | null {
  const existing = own(cells, key);
  const current = isRecord(existing) ? time(existing.updatedAt) : undefined;
  if (!supersedes(intent, current)) return null;
  // 新的选择不带候选时,原来的 `via` 要去掉,所以先拿掉再放。
  const kept = isRecord(existing) ? withoutKey(existing, 'via') : {};
  return { ...cells, [key]: { ...kept, ...cellValue(intent.choice, nextStamp(intent, current), intent.by) } };
}

function liveKeysOf(entries: Record<string, unknown>): string[] {
  return Object.keys(entries).filter((key) => {
    const entry = entries[key];
    return isProviderEntryKey(key) && isRecord(entry) && !isRecord(entry.deleted);
  });
}

/** 按 `wanted` 排左栏:它提到的排前面,没提到的保持原来的先后,顺序里漏掉的按键名排在最后。 */
function reorder(entries: Record<string, unknown>, order: readonly string[], wanted: readonly string[]): string[] {
  const live = new Set(liveKeysOf(entries));
  const next = wanted.filter((key) => live.delete(key));
  next.push(...order.filter((key) => live.delete(key)), ...[...live].sort());
  return next;
}

/** 一台电脑的名字是什么时候定的:改过名看改名时间,没改过看登记时间;没登记过为 undefined。 */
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
    // 顺带清掉过期的删除记录,清单不会只增不减。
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
      // 删除记录还在:升级合并带来的旧副本不能把它加回来;只有用户明确重新添加才恢复——
      // 是看到它被删之后加的,或者比删除晚。
      if (intent.origin.migrated || !(intent.base === current || intent.at > deletedAt)) return null;
    }
    // 重新添加的是一条新的条目:删除前的内容(包括更新的版本加在上面的字段)不带回来。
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
    // 改名和别的修改一样,后改的为准:排了很久才发出去的旧登记不能盖掉后来改的名字。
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
  // 只清这次清理发出之前就在的格子。之后才选的留着:那个供应商又被加回来了,这是新的选择。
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

/**
 * 这条记录现在是不是已经是这个意图要的结果(不看时间戳,也不看是谁改的)。意图没有写进去时用它
 * 分清两种情况:本来就是这个结果(`unchanged`),还是输给了别的修改、没有生效(`superseded`)。
 */
function intentHolds(doc: Record<string, unknown>, intent: ProviderSyncIntent): boolean {
  switch (intent.type) {
    case 'entry.add': {
      // 清单里有这一条就算:同键的条目已经在了不覆盖,这是约定好的结果。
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
      // 清理是顺手做的事:没有可清的,或者剩下的都是之后才选的,都算做完了。
      return true;
  }
}

/**
 * 把一个意图套到一条设置项的原始值上(`raw` 是服务器返回的值,没写过为 null)。只换意图指向的
 * 那一格/那一条里本版本负责的字段,其余内容(包括本版本不认识的字段和条目)原样保留,例外见
 * 头注第 2 条。写进去的意图再套一次,一定是 `unchanged`。没写进去时分两种:本来就是这个结果
 * (`unchanged`),或者输给了别的修改、没有生效(`superseded`)。`now` 用来清理过期的删除记录。
 */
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
