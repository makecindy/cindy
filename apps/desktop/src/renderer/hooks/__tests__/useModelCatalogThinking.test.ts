// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ModelSettingsSourceContext,
  type ModelSettingsSource,
} from '@/components/settings/modelSettingsSource';
import { useModelCatalogThinking } from '../useModelCatalogThinking';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const get = vi.fn();
const set = vi.fn();
const ownerState = { current: true };
let subscriptions = 0;
let unsubscribes = 0;
let broadcast: (() => void) | undefined;

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
  isDataOwnerGenerationCurrent: () => ownerState.current,
}));

beforeEach(() => {
  vi.clearAllMocks();
  ownerState.current = true;
  subscriptions = 0;
  unsubscribes = 0;
  broadcast = undefined;
  Object.assign(window, {
    electronAPI: {
      maker: {
        getModelCatalogThinking: get,
        setModelCatalogThinking: set,
        onProvidersChanged: (callback: () => void) => {
          subscriptions += 1;
          broadcast = callback;
          return () => {
            unsubscribes += 1;
          };
        },
      },
    },
  });
});

const target = { agent: 'pi' as const, providerId: 'p', modelId: 'm' };
type Props = { target: typeof target | null };

describe('model catalog thinking override hook', () => {
  it('returns the cleanup on the empty-target cycle too, so open/close cycles do not leak subscriptions', async () => {
    get.mockResolvedValue({ tiers: ['low'], defaultEffort: 'low', isCustomized: false });
    const hook = renderHook((props: Props) => useModelCatalogThinking(props.target), {
      initialProps: { target } as Props,
    });
    await act(async () => {});
    expect(subscriptions).toBe(1);

    hook.rerender({ target: null });
    await act(async () => {});
    hook.rerender({ target });
    await act(async () => {});
    expect(subscriptions).toBe(3);
    expect(unsubscribes).toBe(2);

    hook.unmount();
    expect(unsubscribes).toBe(subscriptions);
  });

  it('a broadcast after reopen reads through exactly once instead of being clobbered by a stale callback', async () => {
    get.mockResolvedValue({ tiers: ['low'], defaultEffort: 'low', isCustomized: false });
    const hook = renderHook((props: Props) => useModelCatalogThinking(props.target), {
      initialProps: { target } as Props,
    });
    await act(async () => {});
    hook.rerender({ target: null });
    await act(async () => {});
    hook.rerender({ target });
    await act(async () => {});
    get.mockClear();

    await act(async () => {
      broadcast?.();
    });
    expect(get).toHaveBeenCalledTimes(1);
    expect(hook.result.current).toMatchObject({ tiers: ['low'], loading: false, error: false });
  });

  it('keeps the committed defaultEffort in optimistic state so a consecutive checkbox write does not null it', async () => {
    get.mockResolvedValue({ tiers: ['low'], defaultEffort: 'low', isCustomized: false });
    const firstWrite = deferred<void>();
    let firstSettled = false;
    set.mockImplementationOnce(() => {
      firstSettled = true;
      void firstWrite;
      return firstWrite.promise as Promise<unknown>;
    });
    const hook = renderHook((props: Props) => useModelCatalogThinking(props.target), {
      initialProps: { target } as Props,
    });
    await act(async () => {});

    let second: Promise<{ ok: boolean }> | undefined;
    await act(async () => {
      void hook.result.current.setTiers(['low', 'high'], 'low');
    });
    const keptDefault = hook.result.current.defaultEffort;
    set.mockResolvedValue({ tiers: ['low', 'high', 'max'], defaultEffort: 'low', isCustomized: true });
    await act(async () => {
      second = hook.result.current.setTiers(['low', 'high', 'max'], keptDefault);
      await second;
    });
    await act(async () => {
      firstWrite.resolve();
    });
    expect(firstSettled).toBe(true);

    expect(keptDefault).toBe('low');
    expect(set.mock.calls[1]).toEqual([target, ['low', 'high', 'max'], 'low']);
  });

  it('does not fall back to local IPC when the remote device has no thinking override', async () => {
    const remote = { maker: {} } as unknown as ModelSettingsSource;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(ModelSettingsSourceContext.Provider, { value: remote }, children);
    const hook = renderHook((props: Props) => useModelCatalogThinking(props.target), {
      initialProps: { target } as Props,
      wrapper,
    });
    await act(async () => {});
    expect(hook.result.current.unavailable).toBe(true);
    expect(get).not.toHaveBeenCalled();
    let result: { ok: boolean } | undefined;
    await act(async () => {
      result = await hook.result.current.setTiers(['high'], null);
    });
    expect(result).toMatchObject({ ok: false });
    expect(set).not.toHaveBeenCalled();
  });
});
