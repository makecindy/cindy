// @vitest-environment jsdom
/**
 * Unit: production ProjectIcon automatic icon cache TTL & auth-owner eviction.
 * Gap: 60s TTL caused repeated 200KB base64 PNG fetches across remounts; owner switches
 * must clear cached icons immediately. Fake timers + injected DeviceLink invoke.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { PROJECT_AUTO_ICON_CHANNEL, type AutomaticProjectIcon } from '@cindy/maker-shared/project-alias-sync';
import { clearProjectIconCache, useAutomaticProjectIcon } from '@/session/ProjectIcon';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ invoke: invokeMock }),
}));
vi.mock('react-native', () => ({ Image: 'img', View: 'div', Text: 'span' }));
vi.mock('lucide-react-native', () => ({ Folder: 'span' }));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: {}, mode: 'light' }),
  typeScale: {},
  lineHeight: {},
  radius: {},
  fontWeight: {},
  iconStroke: {},
}));
vi.mock('@/session/projectSymbolIcons', () => ({ projectSymbolIcon: () => 'span' }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('useAutomaticProjectIcon caching', () => {
  let roots: Root[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T00:00:00.000Z'));
    invokeMock.mockReset();
    clearProjectIconCache();
    setMobileAuthOwner('account-a', 'global');
  });

  afterEach(async () => {
    await act(async () => {
      for (const root of roots) root.unmount();
    });
    roots = [];
    clearProjectIconCache();
    setMobileAuthOwner(null);
    vi.useRealTimers();
  });

  function mountHook(projectKey = 'local:/repo/cindy', deviceId = 'mac-1') {
    let latest: ReturnType<typeof useAutomaticProjectIcon> | null = null;
    function Probe() {
      latest = useAutomaticProjectIcon(projectKey, deviceId, true);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    return {
      render: () => act(async () => { root.render(createElement(Probe)); }),
      unmount: () => act(async () => { root.unmount(); }),
      latest: () => latest,
    };
  }

  it('retains a resolved automatic project icon for 15 minutes across remounts and clears on owner change', async () => {
    const icon: AutomaticProjectIcon = {
      image: 'data:image/webp;base64,UklGRg==',
      source: 'local',
      kind: 'local',
      candidate: false,
    };
    invokeMock.mockResolvedValue(icon);

    const first = mountHook();
    await first.render();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('mac-1', PROJECT_AUTO_ICON_CHANNEL, [
      { projectKey: 'local:/repo/cindy', format: 'webp', maxSize: 96 },
    ]);
    expect(first.latest()?.result).toEqual(icon);
    await first.unmount();

    // After 5 minutes (> old 60s TTL, < new 15m TTL): remount reuses cached icon with zero RPCs.
    vi.advanceTimersByTime(5 * 60_000);
    const second = mountHook();
    await second.render();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(second.latest()?.result).toEqual(icon);
    await second.unmount();

    // After 15 minutes: TTL expires and re-fetches once.
    vi.advanceTimersByTime(10 * 60_000 + 1);
    const third = mountHook();
    await third.render();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    await third.unmount();

    // Switching auth owner evicts the cache immediately.
    setMobileAuthOwner('account-b', 'global');
    const fourth = mountHook();
    await fourth.render();
    expect(invokeMock).toHaveBeenCalledTimes(3);
  });

  it.each(['rejected', 'missing'] as const)('retries %s automatic project icons after 60 seconds', async (outcome) => {
    if (outcome === 'rejected') invokeMock.mockRejectedValueOnce(new Error('temporary offline'));
    else invokeMock.mockResolvedValueOnce({ image: null, source: 'local', kind: 'local', candidate: true });
    const first = mountHook('local:/repo/fail');
    await first.render();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    await first.unmount();

    vi.advanceTimersByTime(60_001);
    invokeMock.mockResolvedValueOnce({
      image: 'data:image/png;base64,BBBB',
      source: 'local',
      kind: 'local',
      candidate: false,
    });
    const second = mountHook('local:/repo/fail');
    await second.render();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(second.latest()?.result?.image).toBe('data:image/png;base64,BBBB');
  });
});
