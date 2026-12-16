import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PluginUiEntry } from '../PluginUiContributions';
import {
  cancelModelPickerRowAction,
  modelPickerRowActionKey,
  parseModelPickerRowActionResult,
  readModelPickerRowActionState,
  resetModelPickerRowActionCacheForTests,
  runModelPickerRowAction,
} from '../pluginUiModelRowAction';

const mockReadPluginUiEntries = vi.fn();

vi.mock('../PluginUiContributions', () => ({
  readPluginUiEntries: (...args: unknown[]) => mockReadPluginUiEntries(...args),
}));

function makeEntry(): PluginUiEntry {
  return {
    instanceId: 'root:model-connection-test',
    ghost: {
      dir: '/plugins/model-connection-test',
      enabled: true,
      approval: {
        state: 'approved',
        revision: 'rev-1',
      },
      manifest: { id: 'model-connection-test', name: 'Model Connection Test' },
    } as unknown as PluginUiEntry['ghost'],
    contribution: {
      id: 'test-model',
      title: 'Test connection',
      position: 'model-picker.row-action',
      icon: 'plug',
      tool: 'test_model_connection',
    },
  };
}

describe('pluginUiModelRowAction', () => {
  const mcpApps = vi.fn();
  const target = {
    providerId: 'api-tokenrhythm',
    modelId: 'minimax-m2.7',
    agent: 'pi' as const,
    providerName: 'Token Rhythm',
    modelName: 'MiniMax M2.7',
  };

  beforeEach(() => {
    mcpApps.mockReset();
    mockReadPluginUiEntries.mockReset();
    mockReadPluginUiEntries.mockReturnValue([makeEntry()]);
    (globalThis as unknown as { window?: unknown }).window = {
      electronAPI: { maker: { mcpApps } },
    };
  });

  afterEach(() => {
    resetModelPickerRowActionCacheForTests();
    dataOwnerTesting.reset();
  });

  it('drops cached results on provider changes and ignores an older response', async () => {
    let changed: (() => void) | undefined;
    Object.assign(window.electronAPI.maker, {
      onProvidersChanged: (listener: () => void) => {
        changed = listener;
        return () => { changed = undefined; };
      },
    });
    const entry = makeEntry();
    const key = modelPickerRowActionKey(entry, target);
    mcpApps.mockResolvedValueOnce({ status: 'ok' });
    await runModelPickerRowAction(entry, target, 'Failed');
    expect(readModelPickerRowActionState(key)?.status).toBe('ok');
    changed?.();
    expect(readModelPickerRowActionState(key)).toBeUndefined();

    let finish!: (value: unknown) => void;
    mcpApps.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mcpApps.mockResolvedValueOnce({});
    const pending = runModelPickerRowAction(entry, target, 'Failed');
    changed?.();
    finish({ status: 'ok' });
    await pending;
    expect(readModelPickerRowActionState(key)).toBeUndefined();
    expect(changed).toBeUndefined();
  });

  it('invalidates results on a current remote provider configuration push', async () => {
    const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    setDataOwnerGeneration(stamp.dataOwnerId, stamp.ownerGeneration);
    let push: ((event: { deviceId: string; channel: string }, localStamp: typeof stamp) => void) | undefined;
    Object.assign(window.electronAPI, { deviceLink: { onRemotePush: (listener: typeof push) => {
      push = listener;
      return () => { push = undefined; };
    } } });
    const entry = makeEntry();
    const remote = { ...target, agentDeviceId: 'model-probe-remote-fixture' };
    const key = modelPickerRowActionKey(entry, remote);
    mcpApps.mockResolvedValueOnce({ status: 'ok' });
    await runModelPickerRowAction(entry, remote, 'Failed');
    const event = { deviceId: remote.agentDeviceId, channel: 'maker:provider:changed' };
    push?.(event, { ...stamp, dataOwnerId: 'stale-owner' });
    expect(readModelPickerRowActionState(key)?.status).toBe('ok');
    push?.(event, stamp);
    expect(readModelPickerRowActionState(key)).toBeUndefined();
    expect(push).toBeUndefined();
  });

  it('bounds completed results and expires them while the selector remains open', async () => {
    vi.useFakeTimers();
    try {
      const entry = makeEntry();
      mcpApps.mockResolvedValue({ status: 'ok' });
      for (let i = 0; i <= 100; i++) {
        await runModelPickerRowAction(entry, { ...target, modelId: String(i) }, 'Failed');
      }
      expect(readModelPickerRowActionState(modelPickerRowActionKey(entry, { ...target, modelId: '0' }))).toBeUndefined();
      const latest = modelPickerRowActionKey(entry, { ...target, modelId: '100' });
      expect(readModelPickerRowActionState(latest)?.status).toBe('ok');
      vi.advanceTimersByTime(5 * 60_000);
      expect(readModelPickerRowActionState(latest)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('parses structuredContent and JSON text content payloads', () => {
    expect(
      parseModelPickerRowActionResult({
        structuredContent: { status: 'ok', latencyMs: 286.4, summary: 'Connected · 286 ms' },
      }),
    ).toEqual({
      status: 'ok',
      latencyMs: 286,
      summary: 'Connected · 286 ms',
    });

    expect(
      parseModelPickerRowActionResult({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              status: 'error',
              summary: 'Connection failed',
              detail: 'Model permission denied',
            }),
          },
        ],
      }),
    ).toEqual({
      status: 'error',
      summary: 'Connection failed',
      detail: 'Model permission denied',
    });

    expect(parseModelPickerRowActionResult({ status: 'unknown' })).toBeNull();
  });

  it.each([
    null,
    {},
    { content: [{ type: 'text', text: 'broken' }] },
    { isError: true, structuredContent: { status: 'ok' } },
    { structuredContent: {}, content: [{ type: 'text', text: '{"status":"ok"}' }] },
  ])('never marks a malformed or failed response as connected (%j)', async (raw) => {
    const entry = makeEntry();
    mcpApps.mockResolvedValueOnce(raw);
    await runModelPickerRowAction(entry, target, 'Failed');
    expect(readModelPickerRowActionState(modelPickerRowActionKey(entry, target))).toMatchObject({ status: 'error' });
  });

  it('invokes plugin-action with model context and cancels cleanly', async () => {
    let resolveCall!: (value: unknown) => void;
    mcpApps.mockImplementation((_sessionId: unknown, payload: { op: string }) => {
      if (payload.op === 'plugin-action') {
        return new Promise((resolve) => {
          resolveCall = resolve;
        });
      }
      return Promise.resolve({});
    });

    const entry = makeEntry();
    const key = modelPickerRowActionKey(entry, target);
    const pending = runModelPickerRowAction(entry, target, 'Failed');

    expect(mcpApps).toHaveBeenCalledWith(
      null,
      expect.objectContaining({
        op: 'plugin-action',
        instanceId: entry.instanceId,
        id: entry.contribution.id,
        input: { model: target },
      }),
    );

    cancelModelPickerRowAction(key);
    expect(mcpApps).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ op: 'plugin-action-cancel' }),
    );

    resolveCall({ structuredContent: { status: 'ok', latencyMs: 100 } });
    await pending;
  });

  it('clears cached results and ignores stale in-flight responses across data owner switches', async () => {
    setDataOwnerGeneration('account-a', 1);
    let resolveCall!: (value: unknown) => void;
    mcpApps.mockResolvedValue({}).mockImplementationOnce(() => new Promise((resolve) => {
      resolveCall = resolve;
    }));

    const entry = makeEntry();
    const key = modelPickerRowActionKey(entry, target);
    const pending = runModelPickerRowAction(entry, target, 'Failed');
    expect(readModelPickerRowActionState(key)).toMatchObject({ status: 'running' });

    setDataOwnerGeneration('account-b', 2);
    expect(mcpApps).toHaveBeenCalledWith(null, { op: 'plugin-action-cancel', requestId: mcpApps.mock.calls[0]![1].requestId });
    expect(readModelPickerRowActionState(key)).toBeUndefined();

    resolveCall({ structuredContent: { status: 'ok', latencyMs: 120, summary: 'Connected' } });
    await pending;
    expect(readModelPickerRowActionState(key)).toBeUndefined();
  });
});
