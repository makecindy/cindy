import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { TASK_LIST_WIDTH } from './taskListWidth';

const STORAGE_KEY = 'cindy.mobile.session-sidebar.v1';

export interface SessionSidebarPreferences {
  width: number | null;
  collapsed: boolean;
}

let writeChain = Promise.resolve();
let storageWarningLogged = false;

function reportStorageFailure(stage: 'read' | 'write', error: unknown) {
  if (storageWarningLogged) return;
  storageWarningLogged = true;
  mobileDebugLog('warn', 'lifecycle', 'session sidebar preferences', {
    stage,
    reason: error instanceof Error ? error.name : 'unknown',
  });
}

function normalizeWidth(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < TASK_LIST_WIDTH.min || value > TASK_LIST_WIDTH.max) return null;
  return Math.round(value);
}

export function parseSessionSidebarPreferences(raw: string | null | undefined): SessionSidebarPreferences | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { width?: unknown; collapsed?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      width: normalizeWidth(parsed.width),
      collapsed: parsed.collapsed === true,
    };
  } catch {
    return null;
  }
}

export async function readSessionSidebarPreferences(): Promise<SessionSidebarPreferences | null> {
  try {
    await writeChain;
    const { default: AsyncStorage } = await import('@react-native-async-storage/async-storage');
    const raw = await AsyncStorage?.getItem?.(STORAGE_KEY);
    return parseSessionSidebarPreferences(raw);
  } catch (error) {
    reportStorageFailure('read', error);
    return null;
  }
}

export function writeSessionSidebarPreferences(preferences: Partial<SessionSidebarPreferences>): Promise<void> {
  const width = preferences.width === undefined ? undefined : normalizeWidth(preferences.width);
  const collapsed = preferences.collapsed;
  const next = writeChain
    .catch(() => undefined)
    .then(() => import('@react-native-async-storage/async-storage'))
    .then(async ({ default: AsyncStorage }) => {
      const stored = width === undefined || collapsed === undefined
        ? parseSessionSidebarPreferences(await AsyncStorage?.getItem?.(STORAGE_KEY))
        : null;
      const serialized = JSON.stringify({
        width: width === undefined ? stored?.width ?? null : width,
        collapsed: collapsed ?? stored?.collapsed ?? false,
      });
      await AsyncStorage?.setItem?.(STORAGE_KEY, serialized);
    })
    .catch(error => {
      reportStorageFailure('write', error);
    });
  writeChain = next;
  return next;
}
