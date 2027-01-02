// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  invalidateControlledPluginEnginesCache,
  invalidatePluginEnginesCache,
  loadControlledPluginEngines,
  loadPluginEngines,
  MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS,
  usePluginEngineCacheVersion,
  type PluginEngineReader,
} from '../session/pluginEngines';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const cleanups: Array<() => void> = [];

beforeEach(() => { vi.useFakeTimers(); act(() => { setMobileAuthOwner('notify-owner'); }); });
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup());
  act(() => { setMobileAuthOwner(null); });
  vi.useRealTimers();
});

async function flushInvalidationNotify() {
  await act(async () => { await vi.advanceTimersByTimeAsync(MOBILE_PLUGIN_ENGINES_PUSH_COALESCE_MS + 10); });
}

async function renderVersion() {
  const root = createRoot(document.createElement('div'));
  const result = { current: -1 };
  function Harness() { result.current = usePluginEngineCacheVersion(); return null; }
  await act(async () => { root.render(<Harness />); });
  cleanups.push(() => act(() => root.unmount()));
  return result;
}

function localReader(): PluginEngineReader & { listPluginEngines: ReturnType<typeof vi.fn> } {
  return {
    listPluginEngines: vi.fn(async () => []),
    refreshPluginEngines: vi.fn(async () => {}),
  };
}

describe('plugin engine catalogue notifications', () => {
  it('settles an invalidated local catalogue even when the list is unchanged', async () => {
    const device = 'notify-desk';
    await act(async () => { await loadPluginEngines(device, localReader(), { isActive: () => true }); });
    invalidatePluginEnginesCache(device);
    await flushInvalidationNotify();
    const version = await renderVersion();
    const settledAt = version.current;
    const reader = localReader();
    await act(async () => { await loadPluginEngines(device, reader, { isActive: () => true }); });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(1);
    expect(version.current).toBeGreaterThan(settledAt);
  });

  it('stays silent for an ordinary identical local refresh', async () => {
    const device = 'notify-desk-quiet';
    await act(async () => { await loadPluginEngines(device, localReader(), { isActive: () => true }); });
    const version = await renderVersion();
    const quietAt = version.current;
    const reader = localReader();
    await act(async () => { await loadPluginEngines(device, reader, { isActive: () => true }); });
    expect(reader.listPluginEngines).toHaveBeenCalledTimes(1);
    expect(version.current).toBe(quietAt);
  });

  it('settles an invalidated controlled catalogue even when the list is unchanged', async () => {
    await act(async () => {
      await loadControlledPluginEngines('notify-host', 'notify-studio', vi.fn(async () => []) as unknown as RemoteInvoke, { force: true });
    });
    invalidateControlledPluginEnginesCache('notify-host', 'notify-studio');
    await flushInvalidationNotify();
    const version = await renderVersion();
    const settledAt = version.current;
    const invoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await act(async () => {
      await loadControlledPluginEngines('notify-host', 'notify-studio', invoke, { force: true });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(version.current).toBeGreaterThan(settledAt);
  });

  it('stays silent for an ordinary identical controlled refresh', async () => {
    await act(async () => {
      await loadControlledPluginEngines('notify-host-quiet', 'notify-studio', vi.fn(async () => []) as unknown as RemoteInvoke, { force: true });
    });
    const version = await renderVersion();
    const quietAt = version.current;
    const invoke = vi.fn(async () => []) as unknown as RemoteInvoke;
    await act(async () => {
      await loadControlledPluginEngines('notify-host-quiet', 'notify-studio', invoke, { force: true });
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(version.current).toBe(quietAt);
  });
});
