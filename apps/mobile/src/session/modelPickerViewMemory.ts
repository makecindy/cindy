import AsyncStorage from '@react-native-async-storage/async-storage';

const STORAGE_KEY = 'xdtm:modelPickerView:v1';
const MAX_SUBS = 32;
const MAX_SCOPES = 16;

export interface ModelPickerView {
  filter?: string;
  subs: Readonly<Record<string, string>>;
}
type Stored = Record<string, { filter?: string; subs?: Record<string, string> }>;

let cache: Stored = {};
let hydrated = false;
let hydrating: Promise<void> | null = null;
const listeners = new Set<() => void>();

const text = (value: unknown, max: number): string | undefined =>
  (typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined);

function parse(raw: string | null): Stored {
  let data: unknown;
  try { data = raw ? JSON.parse(raw) : null; } catch { return {}; }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return {};
  const out: Stored = {};
  for (const [scope, value] of Object.entries(data as Record<string, unknown>).slice(-MAX_SCOPES)) {
    if (value === null || typeof value !== 'object') continue;
    const entry = value as { filter?: unknown; subs?: unknown };
    const subs = entry.subs !== null && typeof entry.subs === 'object' && !Array.isArray(entry.subs)
      ? Object.fromEntries(Object.entries(entry.subs as Record<string, unknown>).slice(-MAX_SUBS)
          .flatMap(([key, brand]) => (text(key, 512) && text(brand, 128) ? [[key, brand as string]] : [])))
      : {};
    const filter = text(entry.filter, 512);
    out[scope] = { ...(filter ? { filter } : {}), subs };
  }
  return out;
}

export function hydrateModelPickerView(): Promise<void> {
  hydrating ??= AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      cache = { ...parse(raw), ...cache };
    })
    .catch(() => undefined)
    .then(() => {
      hydrated = true;
      for (const listener of listeners) listener();
    });
  return hydrating;
}

export function subscribeModelPickerView(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const modelPickerViewHydrated = (): boolean => hydrated;

export function readModelPickerView(scope: string): ModelPickerView {
  const entry = cache[scope];
  return { ...(entry?.filter ? { filter: entry.filter } : {}), subs: entry?.subs ?? {} };
}

function write(scope: string, next: { filter?: string; subs?: Record<string, string> }): void {
  const { [scope]: _previous, ...rest } = cache;
  cache = Object.fromEntries([...Object.entries(rest), [scope, next]].slice(-MAX_SCOPES));
  void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(cache)).catch(() => undefined);
}

export function rememberModelPickerFilter(scope: string, filter: string): void {
  if (!scope || cache[scope]?.filter === filter) return;
  write(scope, { ...cache[scope], filter });
}

export function rememberModelPickerSub(scope: string, filter: string, brand: string | null): void {
  if (!scope) return;
  const subs = Object.entries(cache[scope]?.subs ?? {}).filter(([key]) => key !== filter);
  if (brand) subs.push([filter, brand]);
  write(scope, { ...cache[scope], subs: Object.fromEntries(subs.slice(-MAX_SUBS)) });
}

export function modelPickerViewScope(pickerScope: string): string {
  try {
    const [owner, device] = JSON.parse(pickerScope) as unknown[];
    return typeof owner === 'string' && owner && typeof device === 'string' && device ? `${owner}\u0000${device}` : '';
  } catch {
    return '';
  }
}

export function resetModelPickerViewForTests(): void {
  cache = {};
  hydrated = false;
  hydrating = null;
  listeners.clear();
}
