/**
 * 模型选择器「上次停在哪」(2026-11-30 用户裁决，2026-12-01 要求手机同样支持；规则见
 * docs/product-rules/model-selector-unified.md §1.6)：打开时停在上次停的那个来源，以及每个来源里上次筛的那一家厂商。
 * 只存在手机上，不同步；按账号 + 被控电脑各记一份(不同电脑的目录不一样)，新建页与各个任务共用。
 * 只记被控电脑自己目录里的来源：别的电脑上的来源不记(恢复它等于一打开选择器就向那台电脑发请求)。
 *
 * 读是同步内存缓存(hydrate 之后可用)，写是同步改缓存再落盘；落盘失败只影响下次冷启动。
 * **除 AsyncStorage 外零 react-native**，node 可测。
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const STORAGE_KEY = 'xdtm:modelPickerView:v1';
/** 一台电脑最多记这么多个来源的厂商选择；账号 + 电脑的组合最多记这么多份(旧的先丢)。 */
const MAX_SUBS = 32;
const MAX_SCOPES = 16;

export interface ModelPickerView {
  /** 上次停的来源(选择器的来源筛选 id)；没记过为 undefined。 */
  filter?: string;
  /** 来源 id → 上次在它里面筛的厂商。 */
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

/** 幂等：首次调用从磁盘灌入内存，灌完通知订阅者(打开着的选择器据此停到上次的来源)。 */
export function hydrateModelPickerView(): Promise<void> {
  hydrating ??= AsyncStorage.getItem(STORAGE_KEY)
    .then((raw) => {
      // 灌入前这次打开里已经记下的更新，盖在磁盘上的旧值之上。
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
/** 灌入完成了没有(订阅用的快照)。 */
export const modelPickerViewHydrated = (): boolean => hydrated;

/** `scope`：账号 + 被控电脑(modelPickerViewScope)。还没灌入或没记过时来源为 undefined。 */
export function readModelPickerView(scope: string): ModelPickerView {
  const entry = cache[scope];
  return { ...(entry?.filter ? { filter: entry.filter } : {}), subs: entry?.subs ?? {} };
}

function write(scope: string, next: { filter?: string; subs?: Record<string, string> }): void {
  // 重新插入让它排到最后：超出上限时先丢最久没动的那一份。
  const { [scope]: _previous, ...rest } = cache;
  cache = Object.fromEntries([...Object.entries(rest), [scope, next]].slice(-MAX_SCOPES));
  void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(cache)).catch(() => undefined);
}

export function rememberModelPickerFilter(scope: string, filter: string): void {
  if (!scope || cache[scope]?.filter === filter) return;
  write(scope, { ...cache[scope], filter });
}

/** `brand` 为 null = 回到「全部」，不再记这一个来源的厂商。 */
export function rememberModelPickerSub(scope: string, filter: string, brand: string | null): void {
  if (!scope) return;
  const subs = Object.entries(cache[scope]?.subs ?? {}).filter(([key]) => key !== filter);
  if (brand) subs.push([filter, brand]);
  write(scope, { ...cache[scope], subs: Object.fromEntries(subs.slice(-MAX_SUBS)) });
}

/** 选择器的范围(`[账号, 被控电脑, …]`)里取出记忆用的键；写法不对或没有账号时为空串(不记)。 */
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
