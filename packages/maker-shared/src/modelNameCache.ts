/**
 * 模型展示名缓存:冷启动、新建远端任务或目录尚未返回的首帧,用上次权威目录查到的
 * 可读名代替原始模型 ID(slug)。Desktop(localStorage)与 Mobile(AsyncStorage)
 * 各自注入存储,共用这里的隔离、上限与失效规则。
 *
 * - 按账号(scope)分存储键,按执行设备 + 来源 + Agent + 模型 ID 分条目。
 * - 显式来源(providerId / pluginId)只精确命中,绝不借用其它供应商的同名模型。
 * - 条目与序列化体积都有上限,超出时按最近写入顺序淘汰最旧的条目。
 * - 存储读写失败(含 QuotaExceededError)只退化为内存态,不抛错;读失败时不回写,
 *   避免用残缺内容覆盖读不出来的旧数据。
 * - 换账号/登出时代次递增:旧代次的写入一律丢弃,在途的异步读取也不会回填。
 *
 * 只是展示缓存:路由、能力、可用性与失败态仍以实时目录为准,调用方只能在目录
 * 尚未就绪时读取,并且只能把权威目录真正查到的名字写进来。
 */

export interface ModelNameCacheStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface ModelNameCacheKey {
  /** 执行设备;缺省 = 本机。 */
  deviceId?: string | null;
  /** 显式选定的供应商;缺省 = 跟随默认路由。 */
  providerId?: string | null;
  /** 插件引擎的模型按插件归属,与 providerId 互斥(同时给出时以插件为准)。 */
  pluginId?: string | null;
  agentKind?: string | null;
  modelId: string;
}

export interface ModelNameCacheOptions {
  storage?: ModelNameCacheStorage | null;
  /** 存储键前缀,账号 scope 经 encodeURIComponent 后拼在后面。 */
  keyPrefix: string;
  maxEntries?: number;
  maxBytes?: number;
}

export interface ModelNameCache {
  /** 切换账号作用域(null = 未登录,不读不写)。同一 scope 重复调用不做任何事。 */
  setScope(scope: string | null): void;
  getScope(): string | null;
  /** 每次切换作用域或清理时递增;调用方在发起写入时捕获,用于丢弃旧代次的回写。 */
  getGeneration(): number;
  /** 订阅缓存内容变化(读取完成、写入、清理)。 */
  subscribe(listener: () => void): () => void;
  /** 变化计数,供 useSyncExternalStore 一类的快照比较。 */
  getVersion(): number;
  get(key: ModelNameCacheKey): string | undefined;
  /**
   * 记录权威目录查到的名字。传入 generation 时,只有与当前代次一致才写入。
   * 返回是否真的改变了缓存。
   */
  record(key: ModelNameCacheKey, name: string, generation?: number): boolean;
  /** 删除某账号的持久数据;若正是当前作用域,同时清空内存并递增代次。 */
  clearScope(scope: string): Promise<void>;
  /** 等待已排队的读写完成(测试与退到后台前使用)。 */
  flush(): Promise<void>;
}

export const MODEL_NAME_CACHE_MAX_ENTRIES = 200;
export const MODEL_NAME_CACHE_MAX_BYTES = 48 * 1024;
const MAX_ID_LENGTH = 256;
const MAX_NAME_LENGTH = 120;
const FORMAT_VERSION = 1;

function cleanId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_ID_LENGTH ? trimmed : null;
}

function source(key: ModelNameCacheKey): [kind: '' | 'p' | 'g', id: string] | null {
  if (key.pluginId != null) {
    const id = cleanId(key.pluginId);
    return id ? ['g', id] : null;
  }
  if (key.providerId != null) {
    const id = cleanId(key.providerId);
    return id ? ['p', id] : null;
  }
  return ['', ''];
}

/** 条目键:[设备, 来源类型, 来源 id, Agent, 模型 id]。非法输入返回 null(不读不写)。 */
function entryParts(key: ModelNameCacheKey): string[] | null {
  const modelId = cleanId(key.modelId);
  const origin = source(key);
  if (!modelId || !origin) return null;
  const device = key.deviceId == null ? '' : cleanId(key.deviceId);
  const agent = key.agentKind == null ? '' : cleanId(key.agentKind);
  if (device === null || agent === null) return null;
  return [device, origin[0], origin[1], agent, modelId];
}

function isEntryKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_ID_LENGTH * 6) return false;
  try {
    const parts: unknown = JSON.parse(value);
    return Array.isArray(parts) && parts.length === 5 && parts.every((part) => typeof part === 'string')
      && ['', 'p', 'g'].includes(parts[1] as string) && (parts[1] === '') === (parts[2] === '')
      && parts[4] !== '';
  } catch {
    return false;
  }
}

function cleanName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  return trimmed && trimmed.length <= MAX_NAME_LENGTH ? trimmed : null;
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

interface Scope {
  readonly id: string;
  readonly storageKey: string;
  readonly generation: number;
  /** 插入顺序 = 写入先后,第一个最旧。Map 不受 `__proto__` / `constructor` 一类键影响。 */
  readonly entries: Map<string, string>;
  readFailed: boolean;
  dirty: boolean;
  writeQueued: boolean;
}

export function createModelNameCache(options: ModelNameCacheOptions): ModelNameCache {
  const storage = options.storage ?? null;
  const maxEntries = Math.max(1, options.maxEntries ?? MODEL_NAME_CACHE_MAX_ENTRIES);
  const maxBytes = Math.max(256, options.maxBytes ?? MODEL_NAME_CACHE_MAX_BYTES);
  const listeners = new Set<() => void>();
  let active: Scope | null = null;
  let generation = 0;
  let version = 0;
  let queue: Promise<void> = Promise.resolve();

  const storageKeyOf = (scope: string) => options.keyPrefix + encodeURIComponent(scope);
  const notify = () => {
    version += 1;
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* 一个订阅者出错不影响其它订阅者。 */ }
    }
  };
  const enqueue = (work: () => void | Promise<void>) => {
    queue = queue.then(work).catch(() => undefined);
    return queue;
  };

  /** 从最旧开始淘汰,直到条目数与序列化体积都在上限内。返回要写入的文本。 */
  function bounded(scope: Scope): string {
    while (scope.entries.size > maxEntries) {
      scope.entries.delete(scope.entries.keys().next().value as string);
    }
    for (;;) {
      const text = JSON.stringify({ v: FORMAT_VERSION, entries: [...scope.entries] });
      if (text.length <= maxBytes || scope.entries.size === 0) return text;
      scope.entries.delete(scope.entries.keys().next().value as string);
    }
  }

  function scheduleWrite(scope: Scope): void {
    scope.dirty = true;
    if (!storage || scope.writeQueued || scope.readFailed) return;
    scope.writeQueued = true;
    void enqueue(async () => {
      scope.writeQueued = false;
      // 作用域已切走(换账号/登出)或内容未变:旧代次的内容不能落到任何账号下。
      if (active !== scope || !scope.dirty || scope.readFailed) return;
      scope.dirty = false;
      try {
        if (scope.entries.size === 0) await storage.removeItem(scope.storageKey);
        else await storage.setItem(scope.storageKey, bounded(scope));
      } catch {
        // QuotaExceededError 等:保留内存里的名字,下次写入时再试。
        scope.dirty = true;
      }
    });
  }

  function hydrate(scope: Scope, raw: string | null): void {
    if (active !== scope) return;
    let rewrite = false;
    // 读取完成前已经写入的名字更新,排在已保存条目之后、且不被旧值覆盖。
    const newer = [...scope.entries];
    if (raw) {
      try {
        if (raw.length > maxBytes * 2) throw new Error('oversized');
        const saved: unknown = JSON.parse(raw);
        const entries = (saved as { v?: unknown; entries?: unknown } | null);
        if (!entries || entries.v !== FORMAT_VERSION || !Array.isArray(entries.entries)) throw new Error('format');
        scope.entries.clear();
        for (const item of entries.entries.slice(-maxEntries)) {
          const [key, name] = Array.isArray(item) ? item as unknown[] : [];
          const clean = cleanName(name);
          if (!isEntryKey(key) || !clean) { rewrite = true; continue; }
          scope.entries.delete(key);
          scope.entries.set(key, clean);
        }
        if (newer.length > 0) rewrite = true;
      } catch {
        // 损坏或格式不认识:当作空缓存,下次写入覆盖。
        rewrite = true;
      }
      for (const [key, name] of newer) {
        scope.entries.delete(key);
        scope.entries.set(key, name);
      }
    }
    notify();
    if (rewrite || scope.dirty) scheduleWrite(scope);
  }

  function setScope(next: string | null): void {
    const id = typeof next === 'string' && next.trim() ? next.trim() : null;
    if ((active?.id ?? null) === id) return;
    generation += 1;
    if (!id) {
      active = null;
      notify();
      return;
    }
    const scope: Scope = {
      id,
      storageKey: storageKeyOf(id),
      generation,
      entries: new Map(),
      readFailed: false,
      dirty: false,
      writeQueued: false,
    };
    active = scope;
    if (!storage) { notify(); return; }
    let raw: string | null | Promise<string | null>;
    try {
      raw = storage.getItem(scope.storageKey);
    } catch {
      scope.readFailed = true;
      notify();
      return;
    }
    if (!isPromise(raw)) {
      // localStorage 同步可读:首帧就能拿到名字。
      hydrate(scope, raw);
      return;
    }
    notify();
    const pending = raw;
    void enqueue(async () => {
      let value: string | null;
      try {
        value = await pending;
      } catch {
        if (active === scope) {
          scope.readFailed = true;
          notify();
        }
        return;
      }
      hydrate(scope, value);
    });
  }

  function lookup(scope: Scope, parts: string[]): string | undefined {
    const exact = scope.entries.get(JSON.stringify(parts));
    if (exact !== undefined || parts[1] !== '') return exact;
    // 跟随默认路由时,同设备、同 Agent、同模型的所有来源名字一致才采用;
    // 有分歧就不猜(显式来源从不走这里)。
    let agreed: string | undefined;
    for (const [key, name] of scope.entries) {
      const other = JSON.parse(key) as string[];
      if (other[0] !== parts[0] || other[3] !== parts[3] || other[4] !== parts[4]) continue;
      if (agreed !== undefined && agreed !== name) return undefined;
      agreed = name;
    }
    return agreed;
  }

  return {
    setScope,
    getScope: () => active?.id ?? null,
    getGeneration: () => generation,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getVersion: () => version,
    get(key) {
      const scope = active;
      const parts = scope ? entryParts(key) : null;
      return scope && parts ? lookup(scope, parts) : undefined;
    },
    record(key, name, expectedGeneration) {
      const scope = active;
      if (!scope || (expectedGeneration !== undefined && expectedGeneration !== scope.generation)) return false;
      const parts = entryParts(key);
      const clean = cleanName(name);
      // 名字就是模型 ID 时没有可读信息,不占位置。
      if (!parts || !clean || clean === parts[4]) return false;
      const entryKey = JSON.stringify(parts);
      const previous = scope.entries.get(entryKey);
      if (previous === clean) {
        // 同名重复写入不落盘;只有快被淘汰(位于较旧的一半)时才挪到最新,限制写入次数。
        let index = 0;
        for (const key of scope.entries.keys()) {
          if (key === entryKey) break;
          index += 1;
        }
        if (index >= Math.floor(scope.entries.size / 2)) return false;
      }
      scope.entries.delete(entryKey);
      scope.entries.set(entryKey, clean);
      if (scope.entries.size > maxEntries) bounded(scope);
      if (previous !== clean) notify();
      scheduleWrite(scope);
      return previous !== clean;
    },
    clearScope(scope) {
      const id = scope.trim();
      if (!id) return queue;
      if (active?.id === id) {
        generation += 1;
        active = null;
        notify();
      }
      if (!storage) return queue;
      const key = storageKeyOf(id);
      return enqueue(async () => {
        try { await storage.removeItem(key); } catch { /* 清不掉时保留,账号隔离仍然有效。 */ }
      });
    },
    flush: () => queue,
  };
}

