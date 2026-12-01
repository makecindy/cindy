/**
 * modelPickerView —— 模型选择器「上次停在哪一格」的记忆(2026-11-30 用户裁决，取代 2026-09-08 的「默认打开『全部』」，
 * 规则见 docs/product-rules/model-selector-unified.md §1.6)：
 *   - 记的是左栏停在哪一格，以及每一格里二级菜单(PickerSubTabs)选的是哪一项；
 *   - 按账号全局一份：这台电脑上的对话入口(新建页、各个任务)共用，重启后还在；
 *   - 只记这台电脑自己目录里的格(最近、收藏、全部、智能路由、本机的供应商与插件引擎)。别的电脑上的格不记：
 *     那一格由调用方决定去读哪台电脑的目录，恢复它等于一打开选择器就向那台电脑发请求。
 * 只是界面偏好：存 localStorage，按账号分区，不同步、不含凭证；存的是格子的标识(供应商 id、厂商的键)。
 * 写得很少(用户点一次左栏或二级菜单写一次)，同步写；读写失败静默——最坏只是这次不记得。
 * 多窗口之间不调和：各窗口每次打开选择器时读一次，后写的那一次算数，这对「上次停在哪」正好就是想要的。
 */
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const STORAGE_KEY = 'xdt:modelPickerView:v1';
/** 记多少格各自的二级菜单选择；超过时丢掉最早记的。 */
const SUBS_LIMIT = 24;

/** 记得住的那几种格(形状与面板的 UnifiedRailFilter 里对应的几种一致)。 */
export type RememberedRail =
  | { kind: 'recent' }
  | { kind: 'favorites' }
  | { kind: 'all' }
  | { kind: 'model-groups' }
  | { kind: 'plugin-engine'; providerId: string }
  | { kind: 'provider'; providerId: string };

export interface ModelPickerViewMemory {
  /** 上次停在哪一格；没记过(或记的那种格不再认识)为 null，按「全部」打开。 */
  rail: RememberedRail | null;
  /** 格的键(railItemKey) → 那一格里二级菜单选的那一项。 */
  subs: Readonly<Record<string, string>>;
}

const EMPTY: ModelPickerViewMemory = { rail: null, subs: {} };

function storageKey(): string {
  const owner = getDataOwnerGeneration().dataOwnerId;
  return owner ? `${STORAGE_KEY}:${encodeURIComponent(owner)}` : STORAGE_KEY;
}

/** 只留认识的形状：别的版本写的、手改坏的，都按没记过处理。 */
function sanitizeRail(value: unknown): RememberedRail | null {
  if (!value || typeof value !== 'object') return null;
  const { kind, providerId, deviceId } = value as { kind?: unknown; providerId?: unknown; deviceId?: unknown };
  // 带着 deviceId 的是别的电脑上的格：不记。
  if (deviceId !== undefined && deviceId !== null) return null;
  if (kind === 'recent' || kind === 'favorites' || kind === 'all' || kind === 'model-groups') return { kind };
  if ((kind === 'plugin-engine' || kind === 'provider') && typeof providerId === 'string' && providerId) return { kind, providerId };
  return null;
}

export function readModelPickerView(): ModelPickerViewMemory {
  try {
    const raw = JSON.parse(window.localStorage.getItem(storageKey()) ?? 'null') as { rail?: unknown; subs?: unknown } | null;
    if (!raw || typeof raw !== 'object') return EMPTY;
    const subs = raw.subs && typeof raw.subs === 'object' && !Array.isArray(raw.subs)
      ? Object.fromEntries(Object.entries(raw.subs as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '').slice(-SUBS_LIMIT))
      : {};
    return { rail: sanitizeRail(raw.rail), subs };
  } catch {
    return EMPTY;
  }
}

function write(next: ModelPickerViewMemory): void {
  try {
    window.localStorage.setItem(storageKey(), JSON.stringify(next));
  } catch { /* 存不下只影响下次打开时是否记得。 */ }
}

/** 记下用户点到的这一格。别的电脑上的格不记，原来记着的保持不变。 */
export function rememberModelPickerRail(rail: unknown): void {
  const next = sanitizeRail(rail);
  if (!next) return;
  write({ ...readModelPickerView(), rail: next });
}

/** 记下一格里二级菜单选的那一项；`sub` 为 null = 回到「全部」，不留记录。 */
export function rememberModelPickerSub(railKey: string, sub: string | null): void {
  const current = readModelPickerView();
  // 重新放到最后：超过上限时先丢的是最久没动过的那一格。
  const rest = Object.entries(current.subs).filter(([key]) => key !== railKey);
  write({ ...current, subs: Object.fromEntries((sub ? [...rest, [railKey, sub] as [string, string]] : rest).slice(-SUBS_LIMIT)) });
}

/** 测试用：清掉当前账号的记忆。 */
export function __resetForTest(): void {
  try { window.localStorage.removeItem(storageKey()); } catch { /* 没有可清的。 */ }
}
