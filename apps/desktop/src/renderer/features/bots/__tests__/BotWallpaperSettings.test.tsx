// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_APPEARANCE_SETTINGS,
  type AppearanceSettings,
} from '@/../shared/appearanceSettings';
import {
  applyCompanionWallpaperPatch,
  type CompanionWallpaperMap,
  type CompanionWallpaperPatch,
} from '@/../shared/companionWallpapers';
import { WallpaperSettingsProvider } from '@/hooks/useWallpaperSettings';
import { getBuiltinWallpaperBackground } from '@/lib/wallpaper';
import { BotWallpaperSettings } from '../BotWallpaperSettings';
import {
  companionWallpaperKey,
  companionWallpaperKeyFromLocation,
} from '../companionWallpaperKey';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

let appSettings: AppearanceSettings;
let buddyMap: CompanionWallpaperMap;
let companionListeners: Set<(map: CompanionWallpaperMap) => void>;
let setPatch: ReturnType<typeof vi.fn>;
let reset: ReturnType<typeof vi.fn>;

function pointer(target: Element, type: string, x: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, button: 0 });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  fireEvent(target, event);
}

beforeEach(() => {
  appSettings = { ...DEFAULT_APPEARANCE_SETTINGS, wallpaperId: 'cindy-whisper' };
  buddyMap = {};
  companionListeners = new Set();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    width: 100,
  } as DOMRect);
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => true);
  Element.prototype.releasePointerCapture = vi.fn();

  const emit = () => {
    for (const listener of companionListeners) listener(buddyMap);
  };

  setPatch = vi.fn(async (key: string, patch: CompanionWallpaperPatch) => {
    const updated = applyCompanionWallpaperPatch(buddyMap[key], patch);
    const next = { ...buddyMap };
    if (updated) next[key] = updated;
    else delete next[key];
    buddyMap = next;
    emit();
    return buddyMap;
  });
  reset = vi.fn(async (key: string) => {
    const next = { ...buddyMap };
    delete next[key];
    buddyMap = next;
    emit();
    return buddyMap;
  });

  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    appearanceSettings: {
      getSync: () => appSettings,
      onChanged: () => () => {},
    },
    companionWallpapers: {
      getSync: () => buddyMap,
      get: async () => buddyMap,
      onChanged: (listener: (map: CompanionWallpaperMap) => void) => {
        companionListeners.add(listener);
        return () => companionListeners.delete(listener);
      },
      setPatch,
      reset,
      importWallpaper: vi.fn(async () => null),
      removeWallpaper: vi.fn(async () => buddyMap),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('companionWallpaperKey resolution', () => {
  const cloud = {
    enabled: true,
    actors: [{ externalId: 'cloud-bot-1' }],
  };

  it('resolves local, remote, and cloud companion keys consistently across chat routes', () => {
    expect(companionWallpaperKey('bot-1', undefined, cloud)).toBe('bot-1');
    expect(companionWallpaperKey('bot-1', 'mac-2', cloud)).toBe('remote:mac-2:bot-1');
    expect(companionWallpaperKey('cloud-bot-1', 'mac-2', cloud)).toBe('cloud-bot-1');

    expect(companionWallpaperKeyFromLocation({ pathname: '/bots/bot-1' }, cloud)).toBe('bot-1');
    expect(companionWallpaperKeyFromLocation({ pathname: '/bots/bot-1/session/s-1' }, cloud)).toBe('bot-1');
    expect(companionWallpaperKeyFromLocation({ pathname: '/bots/bot-1/direct/t-1' }, cloud)).toBe('bot-1');
    expect(companionWallpaperKeyFromLocation({ pathname: '/bots/remote/mac-2/bot-1' }, cloud)).toBe('remote:mac-2:bot-1');
    expect(companionWallpaperKeyFromLocation({ pathname: '/bots/remote/mac-2/bot-1/session/s-1' }, cloud)).toBe('remote:mac-2:bot-1');
    expect(companionWallpaperKeyFromLocation({ pathname: '/bots/remote/mac-2/cloud-bot-1' }, cloud)).toBe('cloud-bot-1');
  });

  // Unit regression for #14288: the route resolver drives the window wallpaper.
  // Path-only coverage missed /bots/cindy-default/direct/t-1?deviceId=mac-2,
  // which showed the local Cindy wallpaper when the remote companion shared its ID.
  it('uses the direct thread device for the wallpaper key and preserves cloud identity', () => {
    const pathname = '/bots/cindy-default/direct/t-1';
    expect(
      companionWallpaperKeyFromLocation({ pathname, search: '?deviceId=mac-2' }, cloud),
    ).toBe('remote:mac-2:cindy-default');
    expect(
      companionWallpaperKeyFromLocation({ pathname, search: '?deviceId=mac-3' }, cloud),
    ).toBe('remote:mac-3:cindy-default');
    expect(companionWallpaperKeyFromLocation({ pathname, search: '' }, cloud)).toBe('cindy-default');
    expect(
      companionWallpaperKeyFromLocation(
        { pathname: '/bots/cloud-bot-1/direct/t-1', search: '?deviceId=mac-2' },
        cloud,
      ),
    ).toBe('cloud-bot-1');
    expect(
      companionWallpaperKeyFromLocation(
        { pathname: '/bots/cindy-default/session/s-1', search: '?deviceId=mac-2' },
        cloud,
      ),
    ).toBe('cindy-default');
  });

  it('returns null for group chats, roster/list/market, ordinary tasks, and settings', () => {
    for (const pathname of [
      '/',
      '/cc-agent/session-1',
      '/settings',
      '/bots',
      '/bots/list',
      '/bots/roster',
      '/bots/market',
      '/bots/groups/group-1',
      '/bots/groups/group-1/thread/t-1',
    ]) {
      expect(companionWallpaperKeyFromLocation({ pathname }, cloud)).toBeNull();
    }
  });
});

describe('BotWallpaperSettings interaction flow', () => {
  it('defaults to follow-app, switches the whole app wallpaper on selection, supports sliders, and resets cleanly', async () => {
    render(
      <WallpaperSettingsProvider>
        <BotWallpaperSettings companionKey="bot-1" />
      </WallpaperSettingsProvider>,
    );

    const grid = screen.getByRole('radiogroup', { name: 'bots.wallpaper.aria' });
    const followTile = within(grid).getByRole('radio', { name: 'bots.wallpaper.followApp' });
    const resetBtn = screen.getByRole('button', { name: 'settings.appearance.wallpaper.reset' }) as HTMLButtonElement;

    // Default: follows app wallpaper, Reset disabled, visibility/blur sliders hidden.
    expect(followTile.getAttribute('aria-checked')).toBe('true');
    expect(resetBtn.disabled).toBe(true);
    expect(screen.queryByRole('slider')).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('cindy-whisper'),
    );

    // Choose a buddy wallpaper -> whole document updates immediately and sliders appear.
    const neonTile = within(grid).getByRole('radio', {
      name: 'settings.appearance.wallpaper.options.cindy-neon',
    });
    fireEvent.click(neonTile);
    await waitFor(() =>
      expect(setPatch).toHaveBeenCalledWith('bot-1', { wallpaperId: 'cindy-neon' }),
    );
    expect(neonTile.getAttribute('aria-checked')).toBe('true');
    expect(resetBtn.disabled).toBe(false);
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('cindy-neon'),
    );

    // Drag visibility slider -> live preview without writing until pointerup.
    const visSlider = screen
      .getByRole('slider', { name: 'settings.appearance.wallpaper.visibilityLabel' })
      .closest('.cindy-slider')!;
    pointer(visSlider, 'pointerdown', 60);
    pointer(visSlider, 'pointermove', 80);
    expect(document.documentElement.style.getPropertyValue('--background-visibility')).toBe('0.8');
    expect(setPatch).toHaveBeenCalledTimes(1);
    pointer(visSlider, 'pointerup', 80);
    await waitFor(() =>
      expect(setPatch).toHaveBeenLastCalledWith('bot-1', { wallpaperVisibility: 0.8 }),
    );

    // Drag blur slider -> live preview without writing until pointerup.
    const blurSlider = screen
      .getByRole('slider', { name: 'settings.appearance.wallpaper.blurLabel' })
      .closest('.cindy-slider')!;
    pointer(blurSlider, 'pointerdown', 50);
    pointer(blurSlider, 'pointermove', 60);
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-blur')).toBe('12px');
    expect(setPatch).toHaveBeenCalledTimes(2);
    pointer(blurSlider, 'pointerup', 60);
    await waitFor(() =>
      expect(setPatch).toHaveBeenLastCalledWith('bot-1', { wallpaperBlur: 12 }),
    );

    // Reset button returns buddy to follow-app and restores the app's wallpaper on the document.
    fireEvent.click(resetBtn);
    await waitFor(() => expect(reset).toHaveBeenCalledExactlyOnceWith('bot-1'));
    expect(followTile.getAttribute('aria-checked')).toBe('true');
    expect(resetBtn.disabled).toBe(true);
    expect(screen.queryByRole('slider')).toBeNull();
    expect(document.documentElement.style.getPropertyValue('--app-wallpaper-image')).toBe(
      getBuiltinWallpaperBackground('cindy-whisper'),
    );
  });

  it('supports keyboard navigation across follow-app and wallpaper tiles', async () => {
    const user = userEvent.setup();
    render(
      <WallpaperSettingsProvider>
        <BotWallpaperSettings companionKey="bot-1" />
      </WallpaperSettingsProvider>,
    );
    const grid = screen.getByRole('radiogroup', { name: 'bots.wallpaper.aria' });
    const followTile = within(grid).getByRole('radio', { name: 'bots.wallpaper.followApp' });
    act(() => followTile.focus());
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(setPatch).toHaveBeenCalledWith('bot-1', { wallpaperId: 'none' }));
    await user.keyboard('{ArrowRight}');
    await waitFor(() =>
      expect(setPatch).toHaveBeenCalledWith('bot-1', { wallpaperId: 'cindy-whisper' }),
    );
    await user.keyboard('{Home}');
    await waitFor(() => expect(reset).toHaveBeenCalledWith('bot-1'));
    expect(followTile.getAttribute('aria-checked')).toBe('true');
  });
});
