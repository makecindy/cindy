// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';

import { activatePrivacyScreenFromUi } from '@/lib/activatePrivacyScreen';
import { getToastSnapshot, toast } from '@/lib/toast';

const t = ((key: string) => key) as unknown as TFunction;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  toast.dismissAll();
  vi.advanceTimersByTime(500);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('activatePrivacyScreenFromUi', () => {
  it('shows a starting toast, deduplicates concurrent clicks, and dismisses it on success', async () => {
    let resolveActivate!: (value: { ok: true }) => void;
    const activateAwayGuard = vi.fn(
      () => new Promise<{ ok: true }>((resolve) => { resolveActivate = resolve; }),
    );
    vi.stubGlobal('electronAPI', { windowBehavior: { activateAwayGuard } });

    const states: boolean[] = [];
    const first = activatePrivacyScreenFromUi({ t, onStartingChange: (v) => states.push(v) });
    const second = activatePrivacyScreenFromUi({ t, onStartingChange: (v) => states.push(v) });

    expect(await second).toBe(false);
    expect(activateAwayGuard).toHaveBeenCalledTimes(1);
    expect(getToastSnapshot().some((item) => item.message === 'awayGuard.quickAction.starting')).toBe(true);

    resolveActivate({ ok: true });
    expect(await first).toBe(true);
    expect(states).toEqual([true, false]);
    expect(getToastSnapshot().every((item) => item.exiting || item.message !== 'awayGuard.quickAction.starting')).toBe(true);
  });

  it('surfaces permission guidance with an open-settings action when accessibility permission is missing', async () => {
    const openPermission = vi.fn(async () => {});
    const onOpenSettings = vi.fn();
    vi.stubGlobal('electronAPI', {
      windowBehavior: { activateAwayGuard: vi.fn(async () => ({ ok: false as const, reason: 'permission' as const })) },
      remoteDesktop: { openPermission },
    });

    const ok = await activatePrivacyScreenFromUi({ t, onOpenSettings });
    expect(ok).toBe(false);
    const alertToast = getToastSnapshot().find(
      (item) => !item.exiting && item.message === 'settings.windowBehavior.awayGuard.permissionMissing',
    );
    expect(alertToast?.variant).toBe('error');
    expect(alertToast?.action?.label).toBe('regionScreenshot.permission.openSettings');
    alertToast?.action?.onClick();
    expect(openPermission).toHaveBeenCalledWith('accessibility');
  });

  it('reports checkFailed and unavailable failures clearly', async () => {
    vi.stubGlobal('electronAPI', {
      windowBehavior: { activateAwayGuard: vi.fn(async () => ({ ok: false as const, reason: 'checkFailed' as const })) },
    });
    expect(await activatePrivacyScreenFromUi({ t })).toBe(false);
    expect(
      getToastSnapshot().some((item) => !item.exiting && item.message === 'settings.windowBehavior.awayGuard.checkFailed'),
    ).toBe(true);

    toast.dismissAll();
    vi.advanceTimersByTime(500);
    vi.stubGlobal('electronAPI', {
      windowBehavior: { activateAwayGuard: vi.fn(async () => { throw new Error('ipc failed'); }) },
    });
    expect(await activatePrivacyScreenFromUi({ t })).toBe(false);
    expect(
      getToastSnapshot().some((item) => !item.exiting && item.message === 'settings.windowBehavior.awayGuard.previewUnavailable'),
    ).toBe(true);
  });
});
