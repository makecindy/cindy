// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  remoteSave: vi.fn(),
  remoteReady: true,
  remoteError: null as unknown,
  remoteItems: [] as any[],
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: (...args: unknown[]) => h.getItem(...args),
    setItem: (...args: unknown[]) => h.setItem(...args),
    removeItem: (...args: unknown[]) => h.removeItem(...args),
  },
}));

vi.mock('@/session/useRemoteMobileFavorites', () => ({
  useRemoteMobileFavorites: () => ({
    ready: h.remoteReady,
    error: h.remoteError,
    items: h.remoteItems,
    save: (...args: unknown[]) => h.remoteSave(...args),
  }),
}));

import { __testing as authOwnerTesting, getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { useMobileModelPreferences } from '@/session/mobileModelPreferences';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let latest: ReturnType<typeof useMobileModelPreferences>;

function Probe({ scope, visible = true, transient = false }: { scope: string; visible?: boolean; transient?: boolean }) {
  latest = useMobileModelPreferences(scope, visible, transient);
  return null;
}

describe('useMobileModelPreferences', () => {
  beforeEach(() => {
    authOwnerTesting.reset();
    h.store.clear();
    h.remoteReady = true;
    h.remoteError = null;
    h.remoteItems = [];
    h.remoteSave.mockReset().mockResolvedValue(undefined);
    h.getItem.mockReset().mockImplementation(async (key: string) => h.store.get(key) ?? null);
    h.setItem.mockReset().mockImplementation(async (key: string, value: string) => {
      h.store.set(key, value);
    });
    h.removeItem.mockReset().mockImplementation(async (key: string) => {
      h.store.delete(key);
    });
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
    authOwnerTesting.reset();
  });

  it('guards save() state write with scopeRef so switching scope mid-save never deadlocks ready', async () => {
    let finishWrite!: () => void;
    h.setItem.mockImplementationOnce(
      async (key: string, value: string) =>
        new Promise<void>((resolve) => {
          finishWrite = () => {
            h.store.set(key, value);
            resolve();
          };
        }),
    );

    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devA"]' }));
    });
    expect(latest.ready).toBe(true);

    const pendingSave = latest.save({ favorites: [], engines: { 'openai:gpt-5': 'codex' } });
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devB"]' }));
    });
    expect(latest.ready).toBe(true);

    await act(async () => {
      finishWrite();
      await pendingSave;
    });

    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({});
  });

  it('recovers to empty defaults with ready=true and exposes storageError on AsyncStorage or JSON parse failure', async () => {
    const readError = new Error('storage read failed');
    h.getItem.mockRejectedValueOnce(readError);
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devA"]' }));
    });
    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({});
    expect(latest.storageError).toBe(readError);
    expect(latest.error).toBe(readError);

    h.getItem.mockResolvedValueOnce('{corrupted-json');
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devB"]' }));
    });
    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({});
    expect(latest.storageError).toBeInstanceOf(Error);
  });

  it('is immediately ready in transient mode without waiting for AsyncStorage', async () => {
    h.getItem.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devA"]', transient: true }));
    });
    expect(latest.ready).toBe(true);
    expect(h.getItem).not.toHaveBeenCalled();

    await act(async () => {
      await latest.save({ favorites: [], engines: { 'openai:gpt-5': 'pi' } });
    });
    expect(latest.value.engines).toEqual({ 'openai:gpt-5': 'pi' });
    expect(h.setItem).not.toHaveBeenCalled();
  });

  it('scopes preferences by accountKey (account + region) even when raw scope uses bare user id', async () => {
    setMobileAuthOwner('u1', 'global');
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devA"]' }));
    });
    await act(async () => {
      await latest.save({ favorites: [], engines: { 'openai:gpt-5': 'codex' } });
    });
    expect(latest.value.engines).toEqual({ 'openai:gpt-5': 'codex' });

    await act(async () => {
      setMobileAuthOwner('u1', 'cn');
    });
    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({});

    await act(async () => {
      setMobileAuthOwner('u1', 'global');
    });
    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({ 'openai:gpt-5': 'codex' });
  });

  it('migrates matching legacy unscoped key once on upgrade without leaking to other regions or accounts', async () => {
    const legacyKey = 'cindy:mobileModelPicker:v1:["u1","devA"]';
    h.store.set(legacyKey, JSON.stringify({ favorites: [], engines: { 'openai:gpt-5': 'pi' } }));
    setMobileAuthOwner('u1', 'global');

    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devA"]' }));
    });
    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({ 'openai:gpt-5': 'pi' });
    expect(h.store.has(legacyKey)).toBe(false);

    // Switching to another region after migration must not inherit the migrated legacy key.
    await act(async () => {
      setMobileAuthOwner('u1', 'cn');
    });
    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({});

    // A legacy key belonging to another account must never be migrated.
    const otherLegacyKey = 'cindy:mobileModelPicker:v1:["u2","devA"]';
    h.store.set(otherLegacyKey, JSON.stringify({ favorites: [], engines: { 'openai:gpt-5': 'codex' } }));
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u2","devA"]' }));
    });
    expect(latest.value.engines).toEqual({});
    expect(h.store.has(otherLegacyKey)).toBe(true);
  });

  it('preserves unrelated persisted engines after a transient read failure instead of overwriting disk with empty state', async () => {
    setMobileAuthOwner('u1', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    const scopedKey = `cindy:mobileModelPicker:v1:${accountKey}:["u1","devA"]`;
    h.store.set(scopedKey, JSON.stringify({ favorites: [], engines: { 'existing:model': 'pi' } }));

    // Initial read transiently fails.
    h.getItem.mockRejectedValueOnce(new Error('transient io failure'));
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devA"]' }));
    });
    expect(latest.ready).toBe(true);
    expect(latest.storageError).toBeInstanceOf(Error);
    expect(latest.value.engines).toEqual({});

    // While storage is still unreadable, save() must NOT overwrite the existing disk key.
    h.getItem.mockRejectedValueOnce(new Error('still unreadable'));
    await act(async () => {
      await expect(latest.save({ favorites: [], engines: { 'new:model': 'codex' } })).rejects.toThrow('still unreadable');
    });
    expect(h.setItem).not.toHaveBeenCalled();
    expect(JSON.parse(h.store.get(scopedKey)!).engines).toEqual({ 'existing:model': 'pi' });

    // Once storage recovers, save() re-reads disk and merges the new choice without losing existing:model.
    await act(async () => {
      await latest.save({ favorites: [], engines: { 'new:model': 'codex' } });
    });
    expect(latest.storageError).toBeNull();
    expect(latest.value.engines).toEqual({ 'existing:model': 'pi', 'new:model': 'codex' });
    expect(JSON.parse(h.store.get(scopedKey)!).engines).toEqual({ 'existing:model': 'pi', 'new:model': 'codex' });
  });

  it('applies explicit reset deletion during unhydrated recovery while preserving unrelated persisted engines', async () => {
    setMobileAuthOwner('u1', 'global');
    const accountKey = getMobileAuthOwner().accountKey;
    const scopedKey = `cindy:mobileModelPicker:v1:${accountKey}:["u1","devA"]`;
    h.store.set(
      scopedKey,
      JSON.stringify({ favorites: [], engines: { 'reset:model': 'pi', 'keep:model': 'codex' } }),
    );

    h.getItem.mockRejectedValueOnce(new Error('transient io failure'));
    await act(async () => {
      root.render(createElement(Probe, { scope: '["u1","devA"]' }));
    });
    expect(latest.ready).toBe(true);
    expect(latest.value.engines).toEqual({});

    // Explicit reset passes empty engines map plus removeEngineKey: must delete reset:model on disk and keep keep:model.
    await act(async () => {
      await latest.save({ favorites: [], engines: {} }, { removeEngineKey: 'reset:model' });
    });
    expect(latest.storageError).toBeNull();
    expect(latest.value.engines).toEqual({ 'keep:model': 'codex' });
    expect(JSON.parse(h.store.get(scopedKey)!).engines).toEqual({ 'keep:model': 'codex' });
  });
});
