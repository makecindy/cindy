// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import {
  _resetLinkOpenPreferenceForTests,
  getLinkOpenPreference,
  getLinkOpenPreferenceForUrl,
  isLocalOpenUrl,
  useLinkOpenPreference,
} from '../useLinkOpenPreference';

const LEGACY_KEY = 'chat.linkOpenPreference';
const WEB_KEY = 'chat.webLinkOpenPreference';
const LOCAL_KEY = 'chat.localLinkOpenPreference';

function changeFromAnotherWindow(key: string | null, newValue: string | null = null) {
  if (key === null) localStorage.clear();
  else if (newValue === null) localStorage.removeItem(key);
  else localStorage.setItem(key, newValue);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea: localStorage }));
}

describe('isLocalOpenUrl', () => {
  it.each([
    ['https://example.com/path', false],
    ['http://192.168.1.8/admin', false],
    ['http://10.0.0.1/', false],
    ['http://localhost.example.com/', false],
    ['not a url', false],
    ['file:///tmp/report.html', true],
    ['http://localhost:3000/app', true],
    ['https://127.0.0.1:5173/', true],
    ['http://127.0.0.2/', true],
    ['http://[::1]/', true],
    ['http://foo.localhost/dev', true],
  ])('%s → %s', (url, expected) => {
    expect(isLocalOpenUrl(url)).toBe(expected);
  });
});

describe('useLinkOpenPreference', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetLinkOpenPreferenceForTests();
  });

  it('defaults web to external and local to sidebar with no stored override', () => {
    expect(getLinkOpenPreference('web')).toBe('external');
    expect(getLinkOpenPreference('local')).toBe('sidebar');
    const web = renderHook(() => useLinkOpenPreference('web'));
    const local = renderHook(() => useLinkOpenPreference('local'));
    expect(web.result.current.preference).toBe('external');
    expect(web.result.current.isCustomized).toBe(false);
    expect(local.result.current.preference).toBe('sidebar');
    expect(local.result.current.isCustomized).toBe(false);
  });

  it('reads a stored web sidebar override without touching local', () => {
    localStorage.setItem(WEB_KEY, 'sidebar');
    expect(getLinkOpenPreference('web')).toBe('sidebar');
    expect(getLinkOpenPreference('local')).toBe('sidebar');
    const { result } = renderHook(() => useLinkOpenPreference('web'));
    expect(result.current.isCustomized).toBe(true);
    expect(localStorage.getItem(LOCAL_KEY)).toBeNull();
  });

  it('falls back to each kind default on garbage stored value', () => {
    localStorage.setItem(WEB_KEY, 'whatever');
    localStorage.setItem(LOCAL_KEY, 'whatever');
    expect(getLinkOpenPreference('web')).toBe('external');
    expect(getLinkOpenPreference('local')).toBe('sidebar');
  });

  it('setting web to sidebar persists; setting back to external removes the key', () => {
    const { result } = renderHook(() => useLinkOpenPreference('web'));
    act(() => result.current.setPreference('sidebar'));
    expect(localStorage.getItem(WEB_KEY)).toBe('sidebar');
    expect(getLinkOpenPreference('web')).toBe('sidebar');

    act(() => result.current.setPreference('external'));
    expect(localStorage.getItem(WEB_KEY)).toBeNull();
    expect(getLinkOpenPreference('web')).toBe('external');
    expect(result.current.isCustomized).toBe(false);
  });

  it('setting local to external persists; setting back to sidebar removes the key', () => {
    const { result } = renderHook(() => useLinkOpenPreference('local'));
    act(() => result.current.setPreference('external'));
    expect(localStorage.getItem(LOCAL_KEY)).toBe('external');
    expect(getLinkOpenPreference('local')).toBe('external');

    act(() => result.current.setPreference('sidebar'));
    expect(localStorage.getItem(LOCAL_KEY)).toBeNull();
    expect(getLinkOpenPreference('local')).toBe('sidebar');
    expect(result.current.isCustomized).toBe(false);
  });

  it('clears a stored value that equals the new default', () => {
    localStorage.setItem(WEB_KEY, 'external');
    expect(getLinkOpenPreference('web')).toBe('external');
    expect(localStorage.getItem(WEB_KEY)).toBeNull();
  });

  it('migrates a legacy external override onto local only', () => {
    localStorage.setItem(LEGACY_KEY, 'external');
    expect(getLinkOpenPreference('web')).toBe('external');
    expect(getLinkOpenPreference('local')).toBe('external');
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
    expect(localStorage.getItem(WEB_KEY)).toBeNull();
    expect(localStorage.getItem(LOCAL_KEY)).toBe('external');
  });

  it('migrates a legacy sidebar override onto web only', () => {
    localStorage.setItem(LEGACY_KEY, 'sidebar');
    expect(getLinkOpenPreference('web')).toBe('sidebar');
    expect(getLinkOpenPreference('local')).toBe('sidebar');
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
    expect(localStorage.getItem(WEB_KEY)).toBe('sidebar');
    expect(localStorage.getItem(LOCAL_KEY)).toBeNull();
  });

  it('does not overwrite an already-split custom key while dropping the legacy key', () => {
    localStorage.setItem(LEGACY_KEY, 'sidebar');
    localStorage.setItem(LOCAL_KEY, 'external');
    expect(getLinkOpenPreference('local')).toBe('external');
    expect(getLinkOpenPreference('web')).toBe('sidebar');
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
    expect(localStorage.getItem(LOCAL_KEY)).toBe('external');
    expect(localStorage.getItem(WEB_KEY)).toBe('sidebar');
  });

  it('picks the matching preference for a URL', () => {
    localStorage.setItem(WEB_KEY, 'sidebar');
    localStorage.setItem(LOCAL_KEY, 'external');
    expect(getLinkOpenPreferenceForUrl('https://example.com')).toBe('sidebar');
    expect(getLinkOpenPreferenceForUrl('http://localhost:3000')).toBe('external');
    expect(getLinkOpenPreferenceForUrl('file:///tmp/a.html')).toBe('external');
  });

  it('updates each cached destination independently when no settings row is mounted', () => {
    localStorage.setItem(WEB_KEY, 'sidebar');
    localStorage.setItem(LOCAL_KEY, 'external');
    expect(getLinkOpenPreference('web')).toBe('sidebar');
    expect(getLinkOpenPreference('local')).toBe('external');

    changeFromAnotherWindow(WEB_KEY);
    expect(getLinkOpenPreference('web')).toBe('external');
    expect(getLinkOpenPreference('local')).toBe('external');

    changeFromAnotherWindow(WEB_KEY, 'sidebar');
    changeFromAnotherWindow(LOCAL_KEY);
    expect(getLinkOpenPreference('web')).toBe('sidebar');
    expect(getLinkOpenPreference('local')).toBe('sidebar');
  });

  it('updates both mounted settings when another window clears local storage', () => {
    localStorage.setItem(WEB_KEY, 'sidebar');
    localStorage.setItem(LOCAL_KEY, 'external');
    const web = renderHook(() => useLinkOpenPreference('web'));
    const local = renderHook(() => useLinkOpenPreference('local'));

    act(() => changeFromAnotherWindow(null));

    expect(web.result.current.preference).toBe('external');
    expect(local.result.current.preference).toBe('sidebar');
    expect(web.result.current.isCustomized).toBe(false);
    expect(local.result.current.isCustomized).toBe(false);
  });

  it('ignores session storage updates', () => {
    localStorage.setItem(WEB_KEY, 'sidebar');
    const web = renderHook(() => useLinkOpenPreference('web'));

    act(() => window.dispatchEvent(new StorageEvent('storage', { key: WEB_KEY, storageArea: sessionStorage })));

    expect(web.result.current.preference).toBe('sidebar');
  });

  it('shares one storage listener across settings rows and module reloads', async () => {
    const subscribe = vi.spyOn(window, 'addEventListener');
    try {
      const web = renderHook(() => useLinkOpenPreference('web'));
      const local = renderHook(() => useLinkOpenPreference('local'));
      web.unmount();
      local.unmount();

      // reset-modules: Re-evaluate the module while keeping the same renderer window.
      vi.resetModules();
      await import('../useLinkOpenPreference');
      // reset-modules: Re-evaluate again to check that the first reload also reused the listener.
      vi.resetModules();
      const reloaded = await import('../useLinkOpenPreference');
      expect(subscribe.mock.calls.filter(([type]) => type === 'storage')).toEqual([]);
      localStorage.setItem(WEB_KEY, 'sidebar');
      expect(reloaded.getLinkOpenPreference('web')).toBe('sidebar');
      changeFromAnotherWindow(WEB_KEY);
      expect(reloaded.getLinkOpenPreference('web')).toBe('external');
    } finally {
      subscribe.mockRestore();
    }
  });

  it.each([
    ['a removed web override', WEB_KEY],
    ['cleared local storage', null],
  ])('keeps old consumers live across re-evaluation after %s', async (_scenario, key) => {
    localStorage.setItem(WEB_KEY, 'sidebar');
    const mounted = renderHook(() => useLinkOpenPreference('web'));
    expect(getLinkOpenPreference('web')).toBe('sidebar');
    expect(mounted.result.current.preference).toBe('sidebar');

    // reset-modules: Re-evaluate the preference module while the previous consumer stays mounted.
    vi.resetModules();
    const reloaded = await import('../useLinkOpenPreference');
    expect(reloaded.getLinkOpenPreference('web')).toBe('sidebar');

    act(() => changeFromAnotherWindow(key));

    expect(reloaded.getLinkOpenPreference('web')).toBe('external');
    expect(getLinkOpenPreference('web')).toBe('external');
    expect(mounted.result.current.preference).toBe('external');
  });

  it('loads and gets default preferences without window or localStorage', async () => {
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('localStorage', undefined);
    try {
      // reset-modules: Exercise initial module evaluation without DOM globals.
      vi.resetModules();
      const preference = await import('../useLinkOpenPreference');
      expect(preference.getLinkOpenPreference('web')).toBe('external');
      expect(preference.getLinkOpenPreference('local')).toBe('sidebar');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
