import AsyncStorage from '@react-native-async-storage/async-storage';

const STORAGE_KEY = 'cindy.mobile.update.reloadGuard';

export const MAX_OTA_RELOAD_ATTEMPTS = 2;

export interface OtaReloadGuardState {
  targetUpdateId: string | null;
  reloadCount: number;
}

const EMPTY_STATE: OtaReloadGuardState = { targetUpdateId: null, reloadCount: 0 };

function parseState(raw: string | null): OtaReloadGuardState {
  if (!raw) return EMPTY_STATE;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return EMPTY_STATE;
    const { targetUpdateId, reloadCount } = parsed as Record<string, unknown>;
    if (typeof targetUpdateId !== 'string' || !targetUpdateId) return EMPTY_STATE;
    const count =
      typeof reloadCount === 'number' && Number.isInteger(reloadCount) && reloadCount > 0
        ? reloadCount
        : 1;
    return { targetUpdateId, reloadCount: count };
  } catch {
    return EMPTY_STATE;
  }
}

export async function readOtaReloadGuard(): Promise<OtaReloadGuardState> {
  return parseState(await AsyncStorage.getItem(STORAGE_KEY));
}

export function shouldBlockOtaReload(
  state: OtaReloadGuardState,
  targetUpdateId: string,
): boolean {
  return (
    state.targetUpdateId === targetUpdateId && state.reloadCount >= MAX_OTA_RELOAD_ATTEMPTS
  );
}

export async function recordOtaReload(targetUpdateId: string): Promise<void> {
  const previous = await readOtaReloadGuard();
  const reloadCount =
    previous.targetUpdateId === targetUpdateId ? previous.reloadCount + 1 : 1;
  await AsyncStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ targetUpdateId, reloadCount } satisfies OtaReloadGuardState),
  );
}

export async function clearOtaReloadGuardIfLaunched(
  currentUpdateId: string | null,
): Promise<void> {
  if (!currentUpdateId) return;
  try {
    const state = await readOtaReloadGuard();
    if (state.targetUpdateId !== currentUpdateId) return;
    await AsyncStorage.removeItem(STORAGE_KEY);
  } catch {
  }
}

export const __testing = { storageKey: STORAGE_KEY };
