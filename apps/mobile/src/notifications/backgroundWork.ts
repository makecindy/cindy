import { requireOptionalNativeModule } from 'expo-modules-core';
import { AppRegistry, Platform } from 'react-native';

export interface NativeForegroundState {
  appState: 'active' | 'inactive' | 'background' | 'unknown';
  windowSceneState: 'foregroundActive' | 'foregroundInactive' | 'background' | 'unattached' | 'none';
  hasVisibleWindow: boolean;
  hasKeyWindow: boolean;
}

export interface NativeBackgroundWork {
  begin(): Promise<{ id: number; remainingMs: number }>;
  end(id: number): Promise<void>;
  waitUntilEnded?(id: number): Promise<void>;
  getForegroundState?(): Promise<NativeForegroundState>;
}

const UNGRANTED_BUDGET_MS = 8_000;

export function createBackgroundWorkAdapter(deps: {
  platform: string;
  native: NativeBackgroundWork | null;
  registerHeadlessTask?: (taskKey: string, taskProvider: () => (data: { id: number }) => Promise<void>) => void;
}) {
  const native = deps.platform === 'ios' || deps.platform === 'android' ? deps.native : null;

  if (deps.platform === 'android' && native?.waitUntilEnded) {
    deps.registerHeadlessTask?.('CindyBackgroundWork', () => async ({ id }: { id: number }) => {
      await native.waitUntilEnded!(id).catch(() => undefined);
    });
  }

  const safetyMarginMs = deps.platform === 'ios' ? 3_000 : 0;

  async function beginBackgroundWork(maxMs: number): Promise<{ budgetMs: number; end(): void }> {
    const grant = await native?.begin().catch(() => null) ?? null;
    if (!grant || grant.id === 0) return { budgetMs: Math.min(maxMs, UNGRANTED_BUDGET_MS), end: () => {} };
    const granted = grant.remainingMs < 0 ? maxMs : Math.max(0, grant.remainingMs - safetyMarginMs);
    let ended = false;
    return {
      budgetMs: Math.min(maxMs, granted),
      end: () => {
        if (ended) return;
        ended = true;
        void native?.end(grant.id).catch(() => undefined);
      },
    };
  }

  async function getNativeForegroundState(): Promise<NativeForegroundState | null> {
    if (deps.platform !== 'ios' || typeof native?.getForegroundState !== 'function') {
      return null;
    }
    const snapshot = await native.getForegroundState().catch(() => null);
    if (!snapshot || typeof snapshot !== 'object') return null;
    if (typeof snapshot.appState !== 'string' || typeof snapshot.windowSceneState !== 'string') {
      return null;
    }
    return {
      appState: snapshot.appState,
      windowSceneState: snapshot.windowSceneState,
      hasVisibleWindow: snapshot.hasVisibleWindow === true,
      hasKeyWindow: snapshot.hasKeyWindow === true,
    };
  }

  return { beginBackgroundWork, getNativeForegroundState };
}

const currentPlatform = Platform?.OS ?? 'unknown';
const defaultAdapter = createBackgroundWorkAdapter({
  platform: currentPlatform,
  native: currentPlatform === 'ios' || currentPlatform === 'android'
    ? requireOptionalNativeModule<NativeBackgroundWork>('CindyBackgroundWork')
    : null,
  registerHeadlessTask: (taskKey, taskProvider) => AppRegistry?.registerHeadlessTask?.(taskKey, taskProvider),
});

export const beginBackgroundWork = defaultAdapter.beginBackgroundWork;

export const getNativeForegroundState = defaultAdapter.getNativeForegroundState;
