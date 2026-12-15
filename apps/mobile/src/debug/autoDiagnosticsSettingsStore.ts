import { resolveAutoDiagnosticsDefault } from '@cindy/maker-shared/diagnostic-events';

export const AUTO_DIAGNOSTICS_PREFERENCE_KEY = 'cindy.mobile.autoDiagnostics.v1';

export interface AutoDiagnosticsPreferenceStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export type AutoDiagnosticsPreference =
  | { readable: true; override: boolean | null }
  | { readable: false; override: null };

export async function readAutoDiagnosticsPreference(
  storage: AutoDiagnosticsPreferenceStorage,
): Promise<AutoDiagnosticsPreference> {
  let raw: string | null;
  try {
    raw = await storage.getItem(AUTO_DIAGNOSTICS_PREFERENCE_KEY);
  } catch {
    return { readable: false, override: null };
  }
  if (raw === null || raw === undefined) return { readable: true, override: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    const enabled = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { enabled?: unknown }).enabled
      : undefined;
    return { readable: true, override: typeof enabled === 'boolean' ? enabled : null };
  } catch {
    return { readable: true, override: null };
  }
}

export async function writeAutoDiagnosticsPreference(
  storage: AutoDiagnosticsPreferenceStorage,
  enabled: boolean,
): Promise<void> {
  await storage.setItem(AUTO_DIAGNOSTICS_PREFERENCE_KEY, JSON.stringify({ enabled }));
}

export interface MobileAutoDiagnosticsChannel {
  isTestFlight: boolean;
  isBeta: boolean;
  isCanary: boolean;
  appVersion: string | null;
}

export function resolveMobileAutoDiagnosticsDefault(channel: MobileAutoDiagnosticsChannel): boolean {
  return resolveAutoDiagnosticsDefault({
    isTestFlight: channel.isTestFlight === true,
    isBeta: channel.isBeta === true,
    isCanary: channel.isCanary === true,
    appVersion: channel.appVersion,
  });
}
