export interface ModelNameCacheStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export interface ModelNameCacheKey {
  deviceId?: string | null;
  providerId?: string | null;
  pluginId?: string | null;
  agentKind?: string | null;
  modelId: string;
}

export interface ModelNameCacheOptions {
  storage?: ModelNameCacheStorage | null;
  keyPrefix: string;
  maxEntries?: number;
  maxBytes?: number;
}

export interface ModelNameCache {
  setScope(scope: string | null): void;
  getScope(): string | null;
  getGeneration(): number;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
  get(key: ModelNameCacheKey): string | undefined;
  record(key: ModelNameCacheKey, name: string, generation?: number): boolean;
  clearScope(scope: string): Promise<void>;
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
      try { listener(); } catch { }
    }
  };
  const enqueue = (work: () => void | Promise<void>) => {
    queue = queue.then(work).catch(() => undefined);
    return queue;
  };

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
      if (active !== scope || !scope.dirty || scope.readFailed) return;
      scope.dirty = false;
      try {
        if (scope.entries.size === 0) await storage.removeItem(scope.storageKey);
        else await storage.setItem(scope.storageKey, bounded(scope));
      } catch {
        scope.dirty = true;
      }
    });
  }

  function hydrate(scope: Scope, raw: string | null): void {
    if (active !== scope) return;
    let rewrite = false;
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
    if (parts[1] !== '') return scope.entries.get(JSON.stringify(parts));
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
      if (!parts || !clean || clean === parts[4]) return false;
      const entryKey = JSON.stringify(parts);
      const previous = scope.entries.get(entryKey);
      if (previous === clean) {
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
        try { await storage.removeItem(key); } catch { }
      });
    },
    flush: () => queue,
  };
}

