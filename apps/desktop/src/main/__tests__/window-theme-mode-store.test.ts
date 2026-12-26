import { describe, expect, it, vi } from 'vitest';

const fallback = vi.hoisted(() => vi.fn());
vi.mock('../attachedClientDataCore.js', () => ({ readAttachedFallbackJson: fallback }));
vi.mock('electron', () => ({
  app: { getPath: () => '/client-data' },
  nativeTheme: { shouldUseDarkColors: false },
}));

import { __testing, parseWindowThemeVibrancyPayload, readWindowThemeSnapshot } from '../window-theme-mode-store';

describe('window theme mode store', () => {
  it.each(['dark', 'light'])('passes an explicit %s fallback to the attached window', mode => {
    fallback.mockReturnValueOnce({ mode });
    expect(readWindowThemeSnapshot()).toMatchObject({ mode, attachedMode: mode });
  });

  it('does not turn the resolved backing of a system theme into an explicit choice', () => {
    fallback.mockReturnValueOnce({ mode: 'system', resolvedIsDark: true, systemIsDark: false });
    const snapshot = readWindowThemeSnapshot();
    expect(snapshot.mode).toBe('dark');
    expect(snapshot).not.toHaveProperty('attachedMode');
  });

  it('normalizes supported modes and falls back to system', () => {
    expect(__testing.normalize({
      mode: 'light',
      resolvedIsDark: false,
      systemIsDark: true,
      familyId: 'cindy',
      systemModeFollowsSystem: true,
    })).toEqual({
      mode: 'light',
      resolvedIsDark: false,
      systemIsDark: true,
      familyId: 'cindy',
      systemModeFollowsSystem: true,
    });
    expect(__testing.normalize({ mode: 'dark', resolvedIsDark: true })).toEqual({
      mode: 'dark',
      resolvedIsDark: true,
    });
    expect(__testing.normalize({ mode: 'system' })).toEqual({ mode: 'system' });
    expect(__testing.normalize({ mode: 'auto', resolvedIsDark: 'dark' })).toEqual({
      mode: 'system',
    });
    expect(__testing.normalize(null)).toEqual({ mode: 'system' });
  });

  it('keeps the remembered transparent-window need and drops malformed values', () => {
    expect(__testing.normalize({ mode: 'dark', needsTransparentWindow: true })).toEqual({
      mode: 'dark',
      needsTransparentWindow: true,
    });
    expect(__testing.normalize({ mode: 'dark', needsTransparentWindow: false })).toEqual({
      mode: 'dark',
      needsTransparentWindow: false,
    });
    expect(__testing.normalize({ mode: 'dark', needsTransparentWindow: 'yes' })).toEqual({
      mode: 'dark',
    });
    expect(
      __testing.resolveSnapshotForSystem(
        { mode: 'system', resolvedIsDark: true, systemIsDark: true, needsTransparentWindow: true },
        true,
      ).needsTransparentWindow,
    ).toBe(true);
  });

  it('runtime-validates the complete vibrancy payload before any theme side effect', () => {
    expect(parseWindowThemeVibrancyPayload({
      familyId: 'eclipse',
      isDark: true,
      mode: 'system',
      systemModeFollowsSystem: false,
    })).toEqual({
      familyId: 'eclipse',
      isDark: true,
      mode: 'system',
      systemModeFollowsSystem: false,
    });
    expect(parseWindowThemeVibrancyPayload({ familyId: 'cindy', isDark: false })).toEqual({
      familyId: 'cindy',
      isDark: false,
    });
    for (const wallpaperCovered of [true, false]) {
      expect(
        parseWindowThemeVibrancyPayload({ familyId: 'cindy', isDark: false, wallpaperCovered }),
      ).toEqual({ familyId: 'cindy', isDark: false, wallpaperCovered });
    }

    for (const desktopBlur of [0, 5, 17, 20, null]) {
      expect(parseWindowThemeVibrancyPayload({ familyId: 'cindy', isDark: false, desktopBlur }))
        .toEqual({ familyId: 'cindy', isDark: false, desktopBlur });
    }

    for (const invalid of [
      null,
      [],
      { familyId: '', isDark: false },
      { familyId: 'x'.repeat(513), isDark: false },
      { familyId: 'cindy', isDark: 'false' },
      { familyId: 'cindy', isDark: false, mode: 'auto' },
      { familyId: 'cindy', isDark: false, wallpaperCovered: 'true' },
      { familyId: 'cindy', isDark: false, desktopBlur: true },
      ...[-1, 21, 1.5, NaN, Infinity, '5'].map(desktopBlur => ({ familyId: 'cindy', isDark: false, desktopBlur })),
      { familyId: 'cindy', isDark: false, systemModeFollowsSystem: 'yes' },
    ]) {
      expect(parseWindowThemeVibrancyPayload(invalid)).toBeNull();
    }
  });

  it('reuses a system-mode fallback only while the system preference still matches', () => {
    const snapshot = { mode: 'system' as const, resolvedIsDark: true, systemIsDark: false };

    expect(__testing.resolveSnapshotForSystem(snapshot, false)).toEqual({
      mode: 'dark',
      resolvedIsDark: true,
      systemIsDark: false,
    });
    expect(__testing.resolveSnapshotForSystem(snapshot, true)).toEqual({
      mode: 'system',
      systemIsDark: false,
    });
    expect(__testing.resolveSnapshotForSystem({ mode: 'system', resolvedIsDark: true }, true))
      .toEqual({ mode: 'system' });
  });

  it('keeps a single-variant family resolved across a system preference change', () => {
    const snapshot = {
      mode: 'system' as const,
      resolvedIsDark: true,
      systemIsDark: true,
      familyId: 'eclipse',
      systemModeFollowsSystem: false,
    };

    expect(__testing.resolveSnapshotForSystem(snapshot, false)).toEqual({
      ...snapshot,
      mode: 'dark',
    });
  });
});
