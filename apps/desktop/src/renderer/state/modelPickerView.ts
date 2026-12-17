import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const STORAGE_KEY = 'xdt:modelPickerView:v1';
const SUBS_LIMIT = 24;

export type RememberedRail =
  | { kind: 'recent' }
  | { kind: 'favorites' }
  | { kind: 'all' }
  | { kind: 'model-groups' }
  | { kind: 'plugin-engine'; providerId: string }
  | { kind: 'provider'; providerId: string };

export interface ModelPickerViewMemory {
  showRecommendedTab: boolean;
  rail: RememberedRail | null;
  subs: Readonly<Record<string, string>>;
}

const EMPTY: ModelPickerViewMemory = { showRecommendedTab: true, rail: null, subs: {} };

function storageKey(): string {
  const owner = getDataOwnerGeneration().dataOwnerId;
  return owner ? `${STORAGE_KEY}:${encodeURIComponent(owner)}` : STORAGE_KEY;
}

function sanitizeRail(value: unknown): RememberedRail | null {
  if (!value || typeof value !== 'object') return null;
  const { kind, providerId, deviceId } = value as { kind?: unknown; providerId?: unknown; deviceId?: unknown };
  if (deviceId !== undefined && deviceId !== null) return null;
  if (kind === 'recent' || kind === 'favorites' || kind === 'all' || kind === 'model-groups') return { kind };
  if ((kind === 'plugin-engine' || kind === 'provider') && typeof providerId === 'string' && providerId) return { kind, providerId };
  return null;
}

export function readModelPickerView(): ModelPickerViewMemory {
  try {
    const raw = JSON.parse(window.localStorage.getItem(storageKey()) ?? 'null') as { showRecommendedTab?: unknown; rail?: unknown; subs?: unknown } | null;
    if (!raw || typeof raw !== 'object') return EMPTY;
    const subs = raw.subs && typeof raw.subs === 'object' && !Array.isArray(raw.subs)
      ? Object.fromEntries(Object.entries(raw.subs as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '').slice(-SUBS_LIMIT))
      : {};
    return { showRecommendedTab: raw.showRecommendedTab !== false, rail: sanitizeRail(raw.rail), subs };
  } catch {
    return EMPTY;
  }
}

function write(next: ModelPickerViewMemory): void {
  try {
    window.localStorage.setItem(storageKey(), JSON.stringify(next));
  } catch { }
}

export function rememberRecommendedTab(showRecommendedTab: boolean): void {
  write({ ...readModelPickerView(), showRecommendedTab });
}

export function rememberModelPickerRail(rail: unknown): void {
  const next = sanitizeRail(rail);
  if (!next) return;
  write({ ...readModelPickerView(), rail: next });
}

export function rememberModelPickerSub(railKey: string, sub: string | null): void {
  const current = readModelPickerView();
  const rest = Object.entries(current.subs).filter(([key]) => key !== railKey);
  write({ ...current, subs: Object.fromEntries((sub ? [...rest, [railKey, sub] as [string, string]] : rest).slice(-SUBS_LIMIT)) });
}

export function __resetForTest(): void {
  try { window.localStorage.removeItem(storageKey()); } catch { }
}
