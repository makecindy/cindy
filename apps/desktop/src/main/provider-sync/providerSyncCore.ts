/**
 * Electron-free core for 供应商清单与使用方式表的同步(格式与规则见 `@cindy/model-providers` 的
 * providerUse.ts,读写通道见 account-preferences/)。
 *
 * 这台设备上它负责三件事:
 *   - 读:启动后把清单、表头和每台已登记电脑的那一列各读一次;之后只在服务器推送变更时重读
 *     变化的那一条(2 秒内的多次推送合成一次,同一条同时只有一个请求)。不轮询,失败不自动重试。
 *     另有一种读:排队的修改不用写就能了结之前,向服务器读一次它指向的那一条(见 `flushKey`)。
 *   - 写:一次修改先记进本机队列并立刻反映在 `snapshot()` 里,再带版本号写到服务器;别的设备先写了
 *     就重读、把修改重新套上去(最多 4 次)。没发出去的留在队列里,下次提交、`sync()` 或收到推送时再发。
 *     套上去时输给了别处更晚的修改的,不写,也不说成「已保存」:`submit()` 回 `superseded`。
 *     「已保存」只在服务器这一次点了头时才说:它收下了写入,或者专门向它读回来的值已经是这次修改
 *     要的结果。手头的值是早先读的、或者只是上次存在本机的,都不算数:看上去不用写的修改也照常
 *     排队,问过服务器再定。
 *   - 存:服务器上的值和还没发出去的修改按账号存在本机,离线时照常可读,重启后队列还在。
 *     `submit()` 说「排上了队」,指的是这次修改已经存进了这份文件;发不出去、本机又存不上的修改
 *     如实拒绝,不留在内存里。这份文件由同一台电脑上的几个进程共用:存进去的修改只有发掉(或确定
 *     用不上)才会从里面去掉,放不下时挡在外面的只会是新修改;文件读不了时原样留着,不删也不往上写。
 *
 * 换账号(或换了连的服务)时,上一个账号的内容整个丢掉:`snapshot()` 不会给出另一个账号的数据,
 * 还在路上的请求回来后作废,排队的修改也不会用新账号的身份发出去。
 *
 * `start()` 之前、以及没登录账号时,它不发请求也不读写本机文件。Desktop 与 Node Host 各自
 * 提供请求、设备 ID 和账号,共用这里的规则。
 */
import { randomUUID } from 'node:crypto';
import {
  PROVIDER_LIST_INDEX_KEY,
  PROVIDER_SYNC_VALUE_MAX_BYTES,
  PROVIDER_USE_HEADER_KEY,
  applyProviderSyncIntent,
  assembleProviderUseTable,
  parseProviderListIndex,
  parseProviderSyncIntent,
  parseProviderSyncKey,
  parseProviderUseColumn,
  parseProviderUseHeader,
  providerSyncIntentKey,
  providerSyncValueBytes,
  providerUseColumnKey,
  stampProviderSyncChange,
  type ProviderListIndex,
  type ProviderSyncChange,
  type ProviderSyncIntent,
  type ProviderUseColumn,
  type ProviderUseTable,
} from '@cindy/model-providers/provider-use';
import {
  AccountPreferenceError,
  isAccountPreferenceConflict,
  type AccountPreferenceRow,
  type AccountPreferences,
} from '../account-preferences/accountPreferencesCore.js';

/** 变更推送后等这么久再读:一次修改常常连着推几条。 */
export const PROVIDER_SYNC_CHANGE_DEBOUNCE_MS = 2_000;
/** 本机最多攒这么多条没发出去的修改(这台电脑上共用同一份文件的进程合起来算)。 */
export const PROVIDER_SYNC_MAX_QUEUED_CHANGES = 256;
const MAX_WRITE_ATTEMPTS = 4;
const MAX_TRACKED_DEVICES = 64;
const READ_BATCH = 4;

export interface ProviderSyncStorage {
  /**
   * 这个账号存在本机的内容;没有时返回 null。当前账号不是 `account` 时必须拒绝。有但读不了时
   * 抛错,不能当成没有,也不能动那份文件:里面可能有已经答应「排上了队」的修改。
   */
  load(account: string): Promise<unknown>;
  /**
   * 基于盘上最新的内容改写(同一台电脑上可能还有另一个进程在写)。当前账号不是 `account` 时
   * 必须拒绝,不能把一个账号的内容写进另一个账号的文件。没写成(包括 `change` 抛错)时要
   * 抛出来,盘上的内容保持原样。盘上的文件读不了时同样拒绝,不能当成空的改写。
   */
  update(account: string, change: (current: unknown) => unknown): Promise<void>;
}

export interface ProviderSyncPorts {
  preferences: AccountPreferences;
  storage: ProviderSyncStorage;
  /**
   * 当前登录的是哪个账号、连的是哪个服务,合成一个不透明的字符串:任何一个变了,它就得变。
   * 没登录、正在切换账号、或还不知道服务地址时为 null。
   */
  account(): string | null;
  /** 这台设备的 ID;还没就绪时为 null。 */
  deviceId(): string | null;
  now(): number;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface ProviderSyncSnapshot {
  /**
   * `off`:没启动或没登录;`waiting`:还没有任何数据(第一次读还没回来,或没读成);
   * `ready`:有数据(可能只是本机上次存的,见 `fresh`)。
   */
  phase: 'off' | 'waiting' | 'ready';
  /** 本次运行里已经向服务器完整读过一遍;false 时数据来自本机上次存的。 */
  fresh: boolean;
  /** 清单或表头是更新的版本写的:这台设备要先更新,期间不显示也不改写。 */
  unsupported: boolean;
  index: ProviderListIndex;
  table: ProviderUseTable;
  /** 那一列是更新的版本写的、这台读不了的电脑。 */
  unsupportedDevices: string[];
  /** 还没写到服务器的修改数。 */
  pending: number;
}

export type ProviderSyncRejection =
  /** 没登录,或这台设备还没准备好。 */
  | 'signed-out'
  /** 修改本身不成形。 */
  | 'invalid'
  /** 要改的那条记录是更新的版本写的,这台设备得先更新。 */
  | 'unsupported'
  /** 那条记录放不下了。 */
  | 'too-large'
  /** 现在发不出去,而本机没发出去的修改已经攒满了(这台电脑上的进程合起来算):先等它们发完。 */
  | 'backlog'
  /** 现在发不出去,本机也没存上:这次修改没有留下来,可以再试。 */
  | 'storage-failed'
  /** 没有生效:别处有更晚的修改,或者要改的那一条已经不在了。这次修改没有写到服务器,也没有留在本机。 */
  | 'superseded';

export type ProviderSyncSubmitResult =
  /** 服务器在这次提交里确认了:它收下了写入,或者刚向它读回来的值本来就是这次修改要的结果。 */
  | { status: 'saved' }
  /** 没发出去,这次修改已经存进本机的文件,之后再发;重启后还在。 */
  | { status: 'queued' }
  /** 没有生效,也没有留在任何地方。原因是按这台设备手头的值、或者按服务器的回答给的。 */
  | { status: 'rejected'; reason: ProviderSyncRejection };

export interface ProviderSync {
  start(): void;
  stop(): void;
  snapshot(): ProviderSyncSnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * 提交一次修改:立刻反映在 `snapshot()` 里,返回它最后有没有写到服务器。每次提交都单独算数:
   * 连不上时重复提交同一个修改,每一次都会排进队列。
   */
  submit(change: ProviderSyncChange): Promise<ProviderSyncSubmitResult>;
  /** 服务器推来这个账号的某个设置项变了。 */
  notifyPreferenceChanged(key: string): void;
  /** 重新读一遍,并把排队的修改发出去(变更通道重连、打开相关界面时调用:断开期间的推送收不到)。 */
  sync(): Promise<void>;
}

interface QueuedChange {
  id: string;
  intent: ProviderSyncIntent;
}

interface StoredState {
  rows: Map<string, AccountPreferenceRow>;
  queue: QueuedChange[];
}

function emptySnapshot(): ProviderSyncSnapshot {
  return {
    phase: 'off',
    fresh: false,
    unsupported: false,
    index: { v: 1, entries: {}, order: [] },
    table: { devices: {}, deviceDefaults: {}, cells: {} },
    unsupportedDevices: [],
    pending: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 清单、表头、某台电脑的那一列:这三种是这里读写并缓存的。 */
function isTableKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  const kind = parseProviderSyncKey(key)?.kind;
  return kind === 'index' || kind === 'use-header' || kind === 'use-column';
}

/**
 * 先写各列,再写表头,最后写清单;前面的没写成,后面的这一轮就不写。这样别的电脑不会先看到
 * 一台电脑的登记或它带来的条目,却看不到它那一列里的选择。
 */
function writeRank(key: string): number {
  const kind = parseProviderSyncKey(key)?.kind;
  return kind === 'use-column' ? 0 : kind === 'use-header' ? 1 : 2;
}

/** 修改让这条记录超出上限,而且是变大了才超的(本来就超的记录,往小里改不拦)。 */
function outgrows(before: unknown, after: unknown): boolean {
  const size = providerSyncValueBytes(after);
  return size > PROVIDER_SYNC_VALUE_MAX_BYTES && size > providerSyncValueBytes(before);
}

function parseStored(raw: unknown): StoredState {
  const rows = new Map<string, AccountPreferenceRow>();
  const queue: QueuedChange[] = [];
  if (!isRecord(raw) || raw.v !== 1) return { rows, queue };
  if (isRecord(raw.rows)) {
    for (const [key, row] of Object.entries(raw.rows)) {
      if (rows.size >= MAX_TRACKED_DEVICES + 2) break;
      if (!isTableKey(key) || !isRecord(row) || typeof row.revision !== 'number') continue;
      rows.set(key, { value: row.value ?? null, revision: row.revision });
    }
  }
  if (Array.isArray(raw.queue)) {
    for (const item of raw.queue) {
      if (queue.length >= PROVIDER_SYNC_MAX_QUEUED_CHANGES) break;
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id) continue;
      const intent = parseProviderSyncIntent(item.intent);
      if (intent) queue.push({ id: item.id, intent });
    }
  }
  return { rows, queue };
}

/** 这份文件是更新的版本写的:这个版本读不了,也不改写它(里面可能有那个版本排队的修改)。 */
function isNewerStored(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.v === 'number' && raw.v > 1;
}

/** 盘上队列里一条修改的 ID。没有 ID 的认不出是谁排的,也没人能把它去掉,不算数。 */
function storedChangeId(item: unknown): string | null {
  return isRecord(item) && typeof item.id === 'string' && item.id !== '' ? item.id : null;
}

interface QueueMerge {
  /** 写回盘上的队列。 */
  queue: unknown[];
  /** 这个进程的修改里,这次写进了文件的。 */
  written: string[];
  /** 这个进程还没存过的新修改里,放不下、没有写的。 */
  refused: string[];
}

/**
 * 持有文件锁时,把这个进程的队列并进盘上的队列。规则只有一条:已经存进文件的修改,不为了腾地方
 * 去掉任何一条。
 *   - 别的进程排的修改原样留着,包括这个版本看不懂的(更新的版本排的);
 *   - 这个进程已经在盘上的照旧,发完了的(`finished`)去掉;
 *   - 这个进程不在盘上的,只在合起来不超过上限时才写进去。放不下的新修改交回去(`refused`);
 *     以前存过、现在不在盘上的,是别的进程替它发掉后去掉的,留在内存里由这个进程照常发完。
 */
function mergeStoredQueue(
  disk: readonly unknown[],
  mine: readonly QueuedChange[],
  finished: ReadonlySet<string>,
  stored: ReadonlySet<string>,
): QueueMerge {
  const own = new Set(mine.map((item) => item.id));
  const onDisk = new Set<string>();
  const others: unknown[] = [];
  for (const item of disk) {
    const id = storedChangeId(item);
    if (id === null || onDisk.has(id)) continue;
    onDisk.add(id);
    if (!own.has(id) && !finished.has(id)) others.push(item);
  }
  let room = PROVIDER_SYNC_MAX_QUEUED_CHANGES - others.length - mine.filter((item) => onDisk.has(item.id)).length;
  const kept: QueuedChange[] = [];
  const refused: string[] = [];
  for (const item of mine) {
    if (onDisk.has(item.id)) {
      kept.push(item);
    } else if (room > 0) {
      room -= 1;
      kept.push(item);
    } else if (!stored.has(item.id)) {
      refused.push(item.id);
    }
  }
  return { queue: [...others, ...kept], written: kept.map((item) => item.id), refused };
}

/** 只进日志:服务器的错误码,或者本机这边大致出了什么事。 */
function errorCode(error: unknown): string {
  if (error instanceof AccountPreferenceError) return error.code;
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError' ? 'REQUEST_TIMEOUT' : 'UNREACHABLE';
}

export function createProviderSync(ports: ProviderSyncPorts): ProviderSync {
  let started = false;
  /** 换账号或停止时加一;之前开始的操作对不上就作废,不会落到另一个账号上。 */
  let epoch = 0;
  let account: string | null = null;
  /** 服务器上的值:本次运行读到的,或本机上次存的(见 `fresh`)。 */
  let rows = new Map<string, AccountPreferenceRow>();
  /** 本次运行里向服务器读过或写成功过的键;只有它们的值可以拿来带版本号写。 */
  let fresh = new Set<string>();
  let fullyRead = false;
  let queue: QueuedChange[] = [];
  /** 队列里已经存进本机文件的修改(从文件里读回来的,或这个进程写成功的)。 */
  let stored = new Set<string>();
  /** 这个进程已经发完、还要从本机文件里去掉的修改。 */
  let finished = new Set<string>();
  let unsaved = false;
  let loaded: Promise<void> = Promise.resolve();
  let cached: ProviderSyncSnapshot | null = null;
  let refreshing: Promise<void> | null = null;
  let flushing: Promise<void> | null = null;
  let flushAgain = false;
  let persisting: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const reading = new Map<string, Promise<void>>();
  /** 正在等结果的 `submit`,以及它们当中被丢弃的修改和原因。 */
  const waiting = new Set<string>();
  const rejections = new Map<string, ProviderSyncRejection>();
  /** 正在等结果的 `submit` 里,最近一次存盘没存上的修改和原因(存上了就拿掉)。 */
  const unstored = new Map<string, 'backlog' | 'storage-failed'>();

  function emit(): void {
    cached = null;
    for (const listener of [...listeners]) {
      try { listener(); } catch { ports.log.warn('provider sync listener failed'); }
    }
  }

  function reset(): void {
    epoch += 1;
    rows = new Map();
    fresh = new Set();
    fullyRead = false;
    queue = [];
    stored = new Set();
    finished = new Set();
    unsaved = false;
    loaded = Promise.resolve();
    refreshing = null;
    flushing = null;
    flushAgain = false;
    persisting = null;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    reading.clear();
    rejections.clear();
    unstored.clear();
  }

  /** 认领当前账号。账号变了(登出、换账号、换了服务)就丢掉上一个账号的全部内容,重新读。 */
  function adopt(): boolean {
    const now = started ? ports.account() : null;
    if (now === account) return account !== null;
    reset();
    account = now;
    if (account !== null) {
      loaded = loadStored(account, epoch);
      void refresh().then(() => flush());
    }
    emit();
    return account !== null;
  }

  /** 这次操作开始时的账号还是不是当前账号。每次等待回来、每次发请求之前都要问一遍。 */
  function current(at: number): boolean {
    adopt();
    return at === epoch;
  }

  /** 交给请求层,在请求发出前的最后一刻核对账号。 */
  function guard(at: number): () => void {
    return () => {
      if (!current(at)) throw new AccountPreferenceError('ACCOUNT_CHANGED');
    };
  }

  async function loadStored(owner: string, at: number): Promise<void> {
    let raw: unknown = null;
    try {
      raw = await ports.storage.load(owner);
    } catch {
      // 读不了:这一次运行当作没有缓存。那份文件留在原处,在它能读之前存盘会被拒绝;里面排着的
      // 修改等它能读了、下次启动时照常发。
      if (at === epoch) ports.log.warn('provider sync cache unreadable');
    }
    if (!current(at)) return;
    const state = parseStored(raw);
    if (state.rows.size === 0 && state.queue.length === 0) return;
    // 读写都排在这次装载之后,这时内存里还是空的。
    rows = state.rows;
    queue = state.queue;
    stored = new Set(queue.map((item) => item.id));
    emit();
  }

  /** 这条设置项现在的值:服务器上的,加上本机还没发出去的修改。 */
  function mergedValue(key: string): unknown {
    let value = rows.get(key)?.value ?? null;
    for (const item of queue) {
      if (providerSyncIntentKey(item.intent) !== key) continue;
      const result = applyProviderSyncIntent(value, item.intent, ports.now());
      if (result.status === 'changed') value = result.value;
    }
    return value;
  }

  /** 要读写哪些电脑的列:这台自己、队列里有修改的,以及表头里登记过的。 */
  function trackedColumnKeys(): string[] {
    const keys = new Set<string>();
    const self = ports.deviceId();
    if (self) keys.add(providerUseColumnKey(self));
    for (const item of queue) {
      const key = providerSyncIntentKey(item.intent);
      if (parseProviderSyncKey(key)?.kind === 'use-column') keys.add(key);
    }
    const header = parseProviderUseHeader(mergedValue(PROVIDER_USE_HEADER_KEY));
    if (header.status === 'ok') {
      for (const deviceId of Object.keys(header.value.devices)) keys.add(providerUseColumnKey(deviceId));
    }
    return [...keys].filter(isTableKey).slice(0, MAX_TRACKED_DEVICES);
  }

  function buildSnapshot(): ProviderSyncSnapshot {
    if (account === null) return emptySnapshot();
    const pending = queue.length;
    const index = parseProviderListIndex(mergedValue(PROVIDER_LIST_INDEX_KEY));
    const header = parseProviderUseHeader(mergedValue(PROVIDER_USE_HEADER_KEY));
    if (index.status !== 'ok' || header.status !== 'ok') {
      return { ...emptySnapshot(), phase: 'ready', fresh: fullyRead, unsupported: true, pending };
    }
    const columns: Record<string, ProviderUseColumn> = {};
    const unsupportedDevices: string[] = [];
    for (const deviceId of Object.keys(header.value.devices)) {
      const column = parseProviderUseColumn(deviceId, mergedValue(providerUseColumnKey(deviceId)));
      if (column.status === 'ok') columns[deviceId] = column.value;
      else unsupportedDevices.push(deviceId);
    }
    return {
      phase: fullyRead || rows.size > 0 || pending > 0 ? 'ready' : 'waiting',
      fresh: fullyRead,
      unsupported: false,
      index: index.value,
      table: assembleProviderUseTable(header.value, columns),
      unsupportedDevices,
      pending,
    };
  }

  /**
   * 记下服务器上的值。本次运行里第一次读到(或冲突后重读)的以服务器为准,哪怕版本号比本机
   * 存的小;之后版本号只往前走,晚到的旧结果不算。返回值有没有变。
   */
  function acceptRow(key: string, row: AccountPreferenceRow): boolean {
    const known = rows.get(key);
    const newer = !known || (fresh.has(key) ? row.revision > known.revision : row.revision !== known.revision);
    fresh.add(key);
    if (!newer) return false;
    rows.set(key, row);
    unsaved = true;
    return true;
  }

  function readRow(key: string): Promise<void> {
    const running = reading.get(key);
    if (running) return running;
    const at = epoch;
    const task = (async () => {
      const row = await ports.preferences.read(key, guard(at));
      if (current(at) && acceptRow(key, row)) emit();
    })().finally(() => {
      if (reading.get(key) === task) reading.delete(key);
    });
    // 请求发出前的核对可能刚好发现换了账号:那样这次读已经作废,不登记给新账号用。
    if (at === epoch) reading.set(key, task);
    return task;
  }

  async function readRows(keys: readonly string[]): Promise<void> {
    for (let at = 0; at < keys.length; at += READ_BATCH) {
      await Promise.all(keys.slice(at, at + READ_BATCH).map((key) => readRow(key)));
    }
  }

  /** 向服务器要这一条现在的值。还在路上的那次读可能是更早发出的:等它回来,再读一次。 */
  async function readNow(key: string, at: number): Promise<void> {
    await reading.get(key)?.catch(() => undefined);
    if (current(at)) await readRow(key);
  }

  /** 完整读一遍:清单和表头,再读表头里每台电脑的列。同时只有一次在进行。 */
  function refresh(): Promise<void> {
    if (refreshing) return refreshing;
    const at = epoch;
    const task = (async () => {
      await loaded;
      if (!current(at)) return;
      try {
        await readRows([PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY]);
        if (!current(at)) return;
        const columns = trackedColumnKeys();
        await readRows(columns);
        if (!current(at)) return;
        // 不再跟踪的列(那台电脑已经不在表头里)不留在内存里。
        const tracked = new Set([PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY, ...columns, ...trackedColumnKeys()]);
        for (const key of [...rows.keys()]) {
          if (tracked.has(key)) continue;
          rows.delete(key);
          fresh.delete(key);
          unsaved = true;
        }
        if (!fullyRead) {
          fullyRead = true;
          emit();
        }
      } catch (error) {
        if (current(at)) ports.log.warn('provider sync read failed', { code: errorCode(error) });
      } finally {
        if (at === epoch) void persist();
      }
    })().finally(() => {
      if (refreshing === task) refreshing = null;
    });
    if (at === epoch) refreshing = task;
    return task;
  }

  async function rereadChanged(key: string, at: number): Promise<void> {
    try {
      await loaded;
      if (!current(at)) return;
      // 还在路上的那次读可能是在这次变更之前发出的。
      await readNow(key, at);
      if (!current(at)) return;
      // 表头里多了电脑:把它们的列也读进来。
      if (key === PROVIDER_USE_HEADER_KEY) await readRows(trackedColumnKeys().filter((column) => !fresh.has(column)));
    } catch (error) {
      if (current(at)) ports.log.warn('provider sync read failed', { code: errorCode(error) });
      if (at === epoch) void persist();
      return;
    }
    // 收得到推送说明连得上,顺便把排队的修改发出去(发完会存盘)。
    if (current(at)) await flush();
  }

  /**
   * 把排队的修改依次套到 `value` 上。`fit` 为 true 时逐个看大小,放不下的那一个跳过、其余照常;
   * 平时整批一起算,不用每一步都量一遍。没用上的(输给了更晚的修改、记录读不了、放不下)连同
   * 原因放在 `dropped` 里;`unchanged` 是 `value` 里已经是这个结果,不用写。
   */
  function applyQueued(value: unknown, items: readonly QueuedChange[], fit: boolean) {
    let next = value;
    let dirty = false;
    const dropped: Array<{ id: string; reason: ProviderSyncRejection }> = [];
    for (const item of items) {
      const result = applyProviderSyncIntent(next, item.intent, ports.now());
      if (result.status === 'unchanged') continue;
      if (result.status !== 'changed') {
        dropped.push({ id: item.id, reason: result.status });
      } else if (fit && outgrows(next, result.value)) {
        dropped.push({ id: item.id, reason: 'too-large' });
      } else {
        next = result.value;
        dirty = true;
      }
    }
    return { value: next, dirty, dropped };
  }

  /**
   * 把队列里指向这条设置项的修改发出去。返回 false = 没发成,这一轮到此为止(修改留在队列里)。
   *
   * 修改离开队列只有两种方式,都要服务器在这一次里点头:
   *   - 写成功了:带着版本号写的,服务器收下就说明手头那份值没有过时;
   *   - 不用写:对着专门向服务器要来的值,它要的结果已经在了,或者它用不上(输了、放不下、记录读不了)。
   * 「专门要来」指的是这条修改排进队列之后才发出去的读;手头那份值是早先读的,不够。
   */
  async function flushKey(key: string, at: number): Promise<boolean> {
    const record = parseProviderSyncKey(key)?.kind;
    /** 上一次专门向服务器要值时已经在排着的修改:只有它们可以不写就离开队列。 */
    const asked = new Set<string>();
    let conflicts = 0;
    while (conflicts < MAX_WRITE_ATTEMPTS) {
      try {
        if (!fresh.has(key)) await readRow(key);
        if (!current(at)) return false;
        const pending = queue.filter((item) => providerSyncIntentKey(item.intent) === key);
        if (pending.length === 0) return true;
        const row = rows.get(key) ?? { value: null, revision: 0 };
        let batch = applyQueued(row.value, pending, false);
        if (batch.dirty && outgrows(row.value, batch.value)) batch = applyQueued(row.value, pending, true);
        if (batch.dirty) {
          const revision = await ports.preferences.write(key, batch.value, row.revision, guard(at));
          if (!current(at)) return false;
          acceptRow(key, { value: batch.value, revision });
        } else if (pending.some((item) => !asked.has(item.id))) {
          // 没有要写的。这个结论是对着手头的值得出的,而它可能是早先读的:向服务器要一次现在的值,再套一遍。
          for (const item of pending) asked.add(item.id);
          await readNow(key, at);
          if (!current(at)) return false;
          continue;
        }
        if (batch.dropped.length > 0) {
          // 用不上的修改不留在队列里反复重试,等着结果的 `submit` 会被如实告知。输给别处更晚的修改
          // 是正常情况,不算出错;其余的是记录由更新的版本写的,或者放不下了。
          const failed = batch.dropped.filter(({ reason }) => reason !== 'superseded');
          const lost = batch.dropped.length - failed.length;
          if (failed.length > 0) ports.log.warn('provider sync changes dropped', { record, count: failed.length, reason: failed[0]?.reason });
          if (lost > 0) ports.log.info('provider sync changes superseded', { record, count: lost });
          for (const { id, reason } of batch.dropped) {
            if (waiting.has(id)) rejections.set(id, reason);
          }
        }
        const done = new Set(pending.map((item) => item.id));
        queue = queue.filter((item) => !done.has(item.id));
        for (const id of done) {
          finished.add(id);
          stored.delete(id);
        }
        unsaved = true;
        emit();
        return true;
      } catch (error) {
        if (!current(at)) return false;
        if (isAccountPreferenceConflict(error)) {
          // 别的设备先写了:下一轮重读,再把修改套上去。
          fresh.delete(key);
          conflicts += 1;
          continue;
        }
        ports.log.warn('provider sync send failed', { record, code: errorCode(error) });
        return false;
      }
    }
    ports.log.warn('provider sync send kept conflicting', { record });
    return false;
  }

  /** 把排队的修改发出去。同时只有一轮在进行;进行中又来了新的,这一轮结束后再走一轮。 */
  function flush(): Promise<void> {
    if (flushing) {
      flushAgain = true;
      return flushing;
    }
    const at = epoch;
    const task = (async () => {
      await loaded;
      // 等的这一下里换了账号:这一轮作废,不碰新账号的状态。
      if (!current(at)) return;
      try {
        do {
          flushAgain = false;
          const keys = [...new Set(queue.map((item) => providerSyncIntentKey(item.intent)))]
            .sort((a, b) => writeRank(a) - writeRank(b));
          for (const key of keys) {
            if (!current(at) || !(await flushKey(key, at))) return;
          }
        } while (flushAgain && current(at));
      } finally {
        if (at === epoch) void persist();
      }
    })().finally(() => {
      if (flushing === task) flushing = null;
    });
    if (at === epoch) flushing = task;
    return task;
  }

  /**
   * 把服务器上的值和队列存到本机。盘上可能有同一台电脑另一个进程写的内容,所以是合并而不是覆盖:
   * 只写这个进程自己向服务器核对过的值,队列按 `mergeStoredQueue` 的规则并进去。
   *
   * 存不成不在这里重试,但记着还有没存的:下次存盘(又有修改、`sync()`、收到推送)时一起存。
   * 哪些修改存上了记在 `stored` 里,没存上的原因记在 `unstored` 里,由 `submit()` 据此回话。
   */
  function persist(): Promise<void> {
    if (persisting) return persisting;
    if (!unsaved || account === null) return Promise.resolve();
    const at = epoch;
    const owner = account;
    const task = (async () => {
      while (unsaved && at === epoch) {
        unsaved = false;
        const tracked = new Set([PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY, ...trackedColumnKeys()]);
        // 只有读过表头,才知道哪些电脑的列已经不用留了。
        const prune = fresh.has(PROVIDER_USE_HEADER_KEY);
        const mine = {
          rows: [...rows].filter(([key]) => fresh.has(key)),
          queue: [...queue],
          finished: new Set(finished),
          stored: new Set(stored),
        };
        const result: { merge?: QueueMerge } = {};
        try {
          await ports.storage.update(owner, (raw) => {
            if (isNewerStored(raw)) throw new Error('provider sync cache was written by a newer version');
            const disk = parseStored(raw);
            for (const [key, row] of mine.rows) disk.rows.set(key, row);
            const merge = mergeStoredQueue(
              isRecord(raw) && Array.isArray(raw.queue) ? raw.queue : [], mine.queue, mine.finished, mine.stored,
            );
            result.merge = merge;
            return {
              v: 1,
              rows: Object.fromEntries([...disk.rows].filter(([key]) => !prune || tracked.has(key))),
              queue: merge.queue,
            };
          });
        } catch {
          if (at !== epoch) return;
          unsaved = true;
          for (const item of mine.queue) {
            if (waiting.has(item.id) && !stored.has(item.id)) unstored.set(item.id, 'storage-failed');
          }
          ports.log.warn('provider sync cache write failed');
          return;
        }
        if (at !== epoch || !result.merge) return;
        for (const id of mine.finished) finished.delete(id);
        // 写的这一会儿里已经发掉的,不再算作「存着」:下一圈会把它从文件里去掉。
        const live = new Set(queue.map((item) => item.id));
        for (const id of result.merge.written) {
          unstored.delete(id);
          if (live.has(id)) stored.add(id);
        }
        for (const id of result.merge.refused) {
          if (waiting.has(id)) unstored.set(id, 'backlog');
        }
      }
    })().finally(() => {
      if (persisting === task) persisting = null;
    });
    if (at === epoch) persisting = task;
    return task;
  }

  async function submit(change: ProviderSyncChange): Promise<ProviderSyncSubmitResult> {
    const rejected = (reason: ProviderSyncRejection): ProviderSyncSubmitResult => ({ status: 'rejected', reason });
    if (!adopt()) return rejected('signed-out');
    const at = epoch;
    await loaded;
    const deviceId = ports.deviceId();
    if (!current(at) || !deviceId) return rejected('signed-out');
    const key: unknown = providerSyncIntentKey(change);
    if (!isTableKey(key)) return rejected('invalid');
    const value = mergedValue(key);
    const intent = stampProviderSyncChange(change, { at: ports.now(), deviceId, raw: value });
    if (!intent) return rejected('invalid');
    const result = applyProviderSyncIntent(value, intent, ports.now());
    // 按这台设备手头的值,这次修改不成形、记录读不了、已经输了或者放不下:当场如实拒绝,什么都不留。
    if (result.status !== 'changed' && result.status !== 'unchanged') return rejected(result.status);
    if (result.status === 'changed' && outgrows(value, result.value)) return rejected('too-large');
    // 「看上去已经是这个结果」不在此列,照常排队:是不是真的已经是了,只有服务器说了算(见 `flushKey`)。
    // 手头的值可能是早先读的、只是上次存在本机的,或者是本机别的还没发出去的修改带来的。
    if (queue.length >= PROVIDER_SYNC_MAX_QUEUED_CHANGES) return rejected('backlog');
    const id = randomUUID();
    queue.push({ id, intent });
    unsaved = true;
    waiting.add(id);
    try {
      emit();
      // 先存盘再发:发到一半退出,重启后还能接着发。
      await persist();
      await flush();
      let retried = false;
      for (;;) {
        if (!current(at)) return rejected('signed-out');
        const reason = rejections.get(id);
        if (reason) return rejected(reason);
        if (!queue.some((item) => item.id === id)) return { status: 'saved' };
        // 没发出去:只有本机存上了,才算排上了队。
        if (stored.has(id)) return { status: 'queued' };
        if (flushing) {
          // 另一轮发送可能正带着它:等那一轮有了结果再看。
          await flushing;
        } else if (persisting) {
          // 正在存的那一次可能带着它。
          await persisting;
        } else if (!retried && unstored.get(id) !== 'backlog') {
          // 上一次没存上(或者没赶上那一次存盘):再存一次。队列满了是确定的答复,不用再问。
          retried = true;
          unsaved = true;
          await persist();
        } else {
          // 发不出去,本机也存不上:从内存里拿掉并如实拒绝。留着的话,退出后它就没了,而调用方
          // 以为它排着队。此刻没有在途的发送和存盘,不会有谁还带着它。
          queue = queue.filter((item) => item.id !== id);
          emit();
          return rejected(unstored.get(id) ?? 'storage-failed');
        }
      }
    } finally {
      waiting.delete(id);
      rejections.delete(id);
      unstored.delete(id);
    }
  }

  function notifyPreferenceChanged(key: string): void {
    // 先看是不是这里管的键:这个账号下别的功能的设置项变了,什么都不做。
    if (!isTableKey(key) || !adopt()) return;
    if (parseProviderSyncKey(key)?.kind === 'use-column' && !trackedColumnKeys().includes(key)) return;
    // 这一条已经排了一次重读:窗口内再来的推送并进去。
    if (timers.has(key)) return;
    const at = epoch;
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      if (current(at)) void rereadChanged(key, at);
    }, PROVIDER_SYNC_CHANGE_DEBOUNCE_MS));
  }

  return {
    start() {
      started = true;
      adopt();
    },
    stop() {
      started = false;
      adopt();
    },
    snapshot() {
      adopt();
      return (cached ??= buildSnapshot());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    submit,
    notifyPreferenceChanged,
    async sync() {
      if (!adopt()) return;
      await refresh();
      await flush();
    },
  };
}
