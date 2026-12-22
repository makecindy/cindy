import type { LoginFirstLaunchGateState } from './loginFirstLaunchGate';

export type StartupSystemTheme = 'light' | 'dark';

export interface StartupSplashHandoffDecision {
  showNativeBridge: boolean;
  targetTheme: StartupSystemTheme | null;
}

export function resolveStartupSplashHandoff(
  gate: LoginFirstLaunchGateState,
  systemTheme: StartupSystemTheme,
): StartupSplashHandoffDecision {
  if (gate === 'pending') {
    return { showNativeBridge: true, targetTheme: null };
  }
  return {
    showNativeBridge: false,
    targetTheme: gate === 'light' ? 'light' : systemTheme,
  };
}
