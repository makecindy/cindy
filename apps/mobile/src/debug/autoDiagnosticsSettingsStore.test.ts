import { describe, expect, it } from 'vitest';
import {
  AUTO_DIAGNOSTICS_PREFERENCE_KEY,
  readAutoDiagnosticsPreference,
  resolveMobileAutoDiagnosticsDefault,
  writeAutoDiagnosticsPreference,
} from './autoDiagnosticsSettingsStore';

function storage(raw: string | null, failRead = false) {
  const values = new Map<string, string>();
  if (raw !== null) values.set(AUTO_DIAGNOSTICS_PREFERENCE_KEY, raw);
  return {
    values,
    getItem: async (key: string) => {
      if (failRead) throw new Error('unreadable');
      return values.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

describe('auto diagnostics preference', () => {
  it('reads an unset, explicit or corrupt preference', async () => {
    expect(await readAutoDiagnosticsPreference(storage(null))).toEqual({ readable: true, override: null });
    expect(await readAutoDiagnosticsPreference(storage('{"enabled":true}'))).toEqual({ readable: true, override: true });
    expect(await readAutoDiagnosticsPreference(storage('{"enabled":false}'))).toEqual({ readable: true, override: false });
    expect(await readAutoDiagnosticsPreference(storage('{oops'))).toEqual({ readable: true, override: null });
    expect(await readAutoDiagnosticsPreference(storage('{"enabled":"yes"}'))).toEqual({ readable: true, override: null });
  });

  it('distinguishes a storage read failure from an unset preference', async () => {
    expect(await readAutoDiagnosticsPreference(storage(null, true))).toEqual({ readable: false, override: null });
  });

  it('persists the explicit choice', async () => {
    const store = storage(null);
    await writeAutoDiagnosticsPreference(store, false);
    expect(store.values.get(AUTO_DIAGNOSTICS_PREFERENCE_KEY)).toBe('{"enabled":false}');
    expect(await readAutoDiagnosticsPreference(store)).toEqual({ readable: true, override: false });
  });

  it('defaults on only for TestFlight, Beta, Canary or prerelease builds', () => {
    const base = { isTestFlight: false, isBeta: false, isCanary: false, appVersion: '1.20.0' };
    expect(resolveMobileAutoDiagnosticsDefault(base)).toBe(false);
    expect(resolveMobileAutoDiagnosticsDefault({ ...base, isTestFlight: true })).toBe(true);
    expect(resolveMobileAutoDiagnosticsDefault({ ...base, isBeta: true })).toBe(true);
    expect(resolveMobileAutoDiagnosticsDefault({ ...base, isCanary: true })).toBe(true);
    expect(resolveMobileAutoDiagnosticsDefault({ ...base, appVersion: '1.21.0-rc.1' })).toBe(true);
    expect(resolveMobileAutoDiagnosticsDefault({ ...base, appVersion: null })).toBe(false);
  });
});
