import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, PROVIDER_SHARE_GROUP_STATUS_REQUEST, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { StructuredDiagnosticsReporter } from '@cindy/maker-shared/diagnostic-events';
import { setStructuredDiagnosticRecorder } from '../../log-upload/diagnosticSink';
import { CONTROLLED_MODEL_CATALOG_RETRY_SHARE, LIVE_SHARE_CATALOG_REQUEST, modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { invokeModelCatalog } from '../../../renderer/lib/invokeModelCatalog';
import type { DeviceLinkIpcDeps } from '../ipc';
import { createDeviceLinkIpcDiagnostics } from '../ipcDiagnostics';
import { noteMetadataScopeChange } from '../metadataScopeChange';
import { createDeviceUnresponsiveError } from '../responsivenessTracker';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function harness() {
  const emit = vi.fn();
  const diagnostics = createDeviceLinkIpcDiagnostics(emit);
  const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({ ok: true, result: [] });
  const subscribe = vi
    .fn<DeviceLinkIpcDeps['subscribe']>()
    .mockResolvedValue({ ok: true, result: null });
  const unsubscribe = vi
    .fn<DeviceLinkIpcDeps['unsubscribe']>()
    .mockResolvedValue({ ok: true, result: null });
  const openLink = vi.fn<DeviceLinkIpcDeps['openLink']>();
  const deps = { invoke, subscribe, unsubscribe, openLink } as unknown as DeviceLinkIpcDeps;
  return {
    emit,
    diagnostics,
    invoke,
    subscribe,
    unsubscribe,
    openLink,
    deps,
    observed: diagnostics.forWindow(deps, 10),
  };
}

const CHANNEL = 'local-db:sessions:list';

describe('device-link IPC diagnostics', () => {
  it('preserves local background admission hints through the diagnostic wrapper', async () => {
    const h = harness();
    await h.observed.invoke('peer', CHANNEL, [], { background: true });
    expect(h.invoke).toHaveBeenCalledExactlyOnceWith('peer', CHANNEL, [], { background: true, diagnosticSource: 'renderer' });
    h.diagnostics.flush();
  });
  it('aggregates a failure storm and successes without changing transport calls or errors', async () => {
    const h = harness();
    const error = new DeviceLinkError('BACKPRESSURE', 'private error');
    h.invoke.mockRejectedValue(error);
    for (let i = 0; i < 1000; i++) {
      await expect(h.observed.invoke('private-peer', CHANNEL, [])).rejects.toBe(error);
    }
    expect(h.emit).toHaveBeenCalledTimes(1);
    expect(h.emit).toHaveBeenCalledWith(
      'transport first failure',
      expect.objectContaining({ code: 'BACKPRESSURE', completed: 1 }),
    );
    const result = { ok: true as const, result: ['private response'] };
    h.invoke.mockResolvedValue(result);
    await expect(h.observed.invoke('private-peer', CHANNEL, ['private argument'])).resolves.toBe(
      result,
    );
    expect(h.invoke).toHaveBeenCalledTimes(1001);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.emit).toHaveBeenCalledTimes(3);
    expect(h.emit).toHaveBeenCalledWith(
      'transport summary',
      expect.objectContaining({ code: 'BACKPRESSURE', completed: 1000, elapsedMs: 30_000 }),
    );
    expect(h.emit).toHaveBeenCalledWith(
      'transport summary ok',
      expect.objectContaining({ buckets: 1, completed: 1, channels: { [CHANNEL]: 1 } }),
    );
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain('private');
    expect(vi.getTimerCount()).toBe(0);
    h.invoke.mockRejectedValue(error);
    await expect(h.observed.invoke('private-peer', CHANNEL, [])).rejects.toBe(error);
    expect(h.emit).toHaveBeenCalledTimes(4);
    h.diagnostics.flush();
  });

  it('folds a healthy interval into one debug baseline line', async () => {
    const h = harness();
    for (const peer of ['peer-a', 'peer-b', 'peer-c']) {
      await h.observed.invoke(peer, CHANNEL, []);
      await h.observed.invoke(peer, 'maker:list-active', []);
      await h.observed.subscribe(peer, ['private-topic']);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.emit).toHaveBeenCalledExactlyOnceWith(
      'transport summary ok',
      { buckets: 9, completed: 9, channels: { [CHANNEL]: 3, 'maker:list-active': 3, subscribe: 3 }, elapsedMs: 30_000 },
      'debug',
    );
  });

  it('distinguishes raw causes, peers, windows and subscription operations', async () => {
    const h = harness();
    for (const code of ['NOT_CONNECTED', 'LINK_NOT_OPEN', 'PEER_RESET', 'BACKPRESSURE'] as const) {
      h.invoke.mockRejectedValueOnce(new DeviceLinkError(code, 'private'));
      await expect(h.observed.invoke('peer-a', CHANNEL, [])).rejects.toMatchObject({ code });
    }
    h.subscribe.mockResolvedValue({
      ok: false,
      error: { code: 'DEVICE_OFFLINE', message: 'private' },
    });
    await h.observed.subscribe('peer-a', ['private-topic']);
    await h.diagnostics.forWindow(h.deps, 20).subscribe('peer-a', ['private-topic']);
    await h.observed.unsubscribe('peer-b', ['private-topic']);
    h.openLink.mockRejectedValue(new DeviceLinkError('REMOTE_DISABLED', 'private'));
    await expect(h.observed.openLink('peer-a')).rejects.toMatchObject({ code: 'REMOTE_DISABLED' });
    h.diagnostics.flush();
    const rows = h.emit.mock.calls
      .filter(([event]) => event === 'transport summary')
      .map(([, row]) => row);
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map((row) => row.peer)).size).toBe(1);
    expect(h.emit).toHaveBeenCalledWith(
      'transport summary ok',
      expect.objectContaining({ buckets: 1, completed: 1, channels: { unsubscribe: 1 } }),
    );
    expect(rows.filter((row) => row.operation === 'subscribe').map((row) => row.windowId)).toEqual([
      10, 20,
    ]);
    expect(rows.filter((row) => row.operation === 'invoke').map((row) => row.code)).toEqual([
      'NOT_CONNECTED',
      'LINK_NOT_OPEN',
      'PEER_RESET',
      'BACKPRESSURE',
    ]);
    expect(JSON.stringify(rows)).not.toMatch(/private|peer-a|peer-b/);
  });

  it.each(['invoke', 'subscribe'] as const)(
    'records %s circuit-breaker rejection under its actual local code',
    async (operation) => {
      const h = harness();
      const error = createDeviceUnresponsiveError('private-peer');
      h[operation].mockRejectedValue(error);
      const run = () =>
        operation === 'invoke'
          ? h.observed.invoke('private-peer', CHANNEL, [])
          : h.observed.subscribe('private-peer', ['private-topic']);
      await expect(run()).rejects.toBe(error);
      await expect(run()).rejects.toBe(error);
      expect(h.emit).toHaveBeenCalledTimes(1);
      expect(h.emit).toHaveBeenCalledWith(
        'transport first failure',
        expect.objectContaining({
          operation,
          code: 'DEVICE_UNRESPONSIVE',
          completed: 1,
        }),
      );
      h.diagnostics.flush();
      expect(h.emit).toHaveBeenCalledWith(
        'transport summary',
        expect.objectContaining({
          operation,
          code: 'DEVICE_UNRESPONSIVE',
          completed: 2,
        }),
      );
      expect(JSON.stringify(h.emit.mock.calls)).not.toMatch(/private|circuit open|UNKNOWN/);
    },
  );

  it('preserves unknown failures while redacting unknown channels and codes', async () => {
    const h = harness();
    const unknown = Object.assign(new Error('private body'), { code: 'private-code' });
    h.invoke.mockRejectedValueOnce(unknown);
    await expect(h.observed.invoke('private-peer', 'private-channel', [])).rejects.toBe(unknown);
    expect(h.emit).toHaveBeenCalledWith(
      'transport first failure',
      expect.objectContaining({ code: 'UNKNOWN', channel: 'UNKNOWN' }),
    );
    h.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] client not initialized'));
    await expect(h.observed.invoke('private-peer', CHANNEL, [])).rejects.toThrow(
      'client not initialized',
    );
    expect(h.emit).toHaveBeenCalledWith(
      'transport first failure',
      expect.objectContaining({ code: 'MAPPED_NOT_CONNECTED' }),
    );
    expect(JSON.stringify(h.emit.mock.calls)).not.toContain('private');
    h.diagnostics.flush();
  });

  it('bounds cardinality and reports overflow without flooding first-failure logs', async () => {
    const h = harness();
    h.invoke.mockRejectedValue(new DeviceLinkError('NOT_CONNECTED', 'private'));
    for (let i = 0; i < 1000; i++) {
      await expect(h.observed.invoke(`peer-${i}`, CHANNEL, [])).rejects.toMatchObject({
        code: 'NOT_CONNECTED',
      });
    }
    expect(h.emit).toHaveBeenCalledTimes(64);
    h.diagnostics.flush();
    expect(h.emit).toHaveBeenCalledTimes(129);
    expect(h.emit).toHaveBeenLastCalledWith(
      'transport summary overflow',
      expect.objectContaining({ overflowCompleted: 936, overflowFailures: 936 }),
    );
  });

  it('does not let a logging failure alter the result or thrown error', async () => {
    const h = harness();
    h.emit.mockImplementation(() => {
      throw new Error('log unavailable');
    });
    const error = new DeviceLinkError('NOT_CONNECTED', 'original');
    h.invoke.mockRejectedValueOnce(error);
    await expect(h.observed.invoke('peer', CHANNEL, [])).rejects.toBe(error);
    await expect(h.observed.invoke('peer', CHANNEL, [])).resolves.toEqual({ ok: true, result: [] });
    expect(() => h.diagnostics.flush()).not.toThrow();
  });

  it('reports the first failure per bucket to structured diagnostics with a hashed peer', async () => {
    const onFailure = vi.fn();
    const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn(), onFailure);
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>();
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const observed = diagnostics.forWindow(deps, 3);
    const error = new DeviceLinkError('BACKPRESSURE', 'request timed out');
    invoke.mockRejectedValue(error);
    for (let i = 0; i < 5; i++) {
      await expect(observed.invoke('private-peer-id', CHANNEL, [])).rejects.toBe(error);
    }
    invoke.mockResolvedValue({ ok: true, result: [] });
    await observed.invoke('private-peer-id', CHANNEL, []);

    expect(onFailure).toHaveBeenCalledTimes(1);
    const failure = onFailure.mock.calls[0]?.[0];
    expect(failure).toMatchObject({ operation: 'invoke', channel: CHANNEL, code: 'BACKPRESSURE', rawError: 'request timed out' });
    expect(failure.peer).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(failure)).not.toContain('private-peer-id');
    diagnostics.flush();
  });

  it('separates remote resource failures by static collection without leaking request content', async () => {
    const onFailure = vi.fn();
    const emit = vi.fn();
    const diagnostics = createDeviceLinkIpcDiagnostics(emit, onFailure);
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({
      ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] SERVICE_ERROR' },
    });
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const observed = diagnostics.forWindow(deps, 5);
    const list = 'maker:remote-resources:list';
    for (const collectionId of ['bot-groups', 'teammates', 'bot-groups', 'private@example.com']) {
      await observed.invoke('private-peer', list, [{ collectionId, query: 'private query' }]);
    }
    await observed.invoke('private-peer', 'maker:remote-resources:get', [{ ref: { collectionId: 'plugins', id: 'private-id' } }]);
    await observed.invoke('private-peer', CHANNEL, [{ collectionId: 'bot-groups' }]);

    expect(onFailure.mock.calls.map(([failure]) => [failure.channel, failure.kind])).toEqual([
      [list, 'bot-groups'],
      [list, 'teammates'],
      [list, 'other'],
      ['maker:remote-resources:get', 'plugins'],
      [CHANNEL, undefined],
    ]);
    expect(onFailure.mock.calls[0]?.[0]).toMatchObject({ code: 'IPC_ERROR', rawError: '[INVALID_PARAMS] SERVICE_ERROR' });
    diagnostics.flush();
    expect(emit).toHaveBeenCalledWith('transport summary', expect.objectContaining({ channel: list, kind: 'bot-groups', completed: 2 }));
    expect(JSON.stringify([emit.mock.calls, onFailure.mock.calls])).not.toMatch(/private/);
  });

  it('keeps registered resource collections out of other on failures', async () => {
    const onFailure = vi.fn();
    const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn(), onFailure);
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({
      ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] resource unavailable' },
    });
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const observed = diagnostics.forWindow(deps, 1);
    await observed.invoke('peer', 'maker:remote-resources:get', [{ ref: { collectionId: 'mail-messages', kind: 'message', id: 'm1' } }]);
    await observed.invoke('peer', 'maker:remote-resources:get', [{ ref: { collectionId: 'plugin-identities', kind: 'plugin', id: 'p1' } }]);
    await observed.invoke('peer', 'maker:remote-resources:list', [{ collectionId: 'session-import' }]);
    expect(onFailure.mock.calls.map(([failure]) => failure.kind)).toEqual([
      'mail-messages', 'plugin-identities', 'session-import',
    ]);
    diagnostics.flush();
  });

  it('keeps successful collection reads from crowding out the next failure report', async () => {
    const onFailure = vi.fn();
    const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn(), onFailure);
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({ ok: true, result: [] });
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const collections = ['teammates', 'bot-groups', 'plugins', 'plugin-results', 'mail', 'cindy-make',
      'companion-import', 'pi-kernel', 'maker-memory', 'skills'];
    for (let windowId = 1; windowId <= 7; windowId++) {
      for (const collectionId of collections) {
        await diagnostics.forWindow(deps, windowId).invoke('peer', 'maker:remote-resources:list', [{ collectionId }]);
      }
    }
    invoke.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message: 'CINDY_UPSTREAM_DISCONNECTED' } });
    await diagnostics.forWindow(deps, 1).invoke('peer', 'maker:remote-resources:list', [{ collectionId: 'bot-groups' }]);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'bot-groups', code: 'IPC_ERROR' }));
    diagnostics.flush();
  });

  it('uploads one structured event per failing collection through the default sink', async () => {
    const reporter = new StructuredDiagnosticsReporter({
      storage: { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() },
      sendBatch: async () => ({ ok: true }), getAuthScope: () => 'account', getOnline: () => true,
      getBuildVersion: () => '1.0', getRoute: () => null, getLocale: () => null, getPlatformMeta: () => null,
      now: () => 1, randomId: () => 'batch', scheduleTimer: () => () => {}, enabled: true,
    });
    await reporter.start();
    setStructuredDiagnosticRecorder(input => reporter.record(input));
    try {
      const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn());
      const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({
        ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] SERVICE_ERROR private detail' },
      });
      const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
      const observed = diagnostics.forWindow(deps, 1);
      for (const collectionId of ['bot-groups', 'teammates', 'bot-groups']) {
        await observed.invoke('private-peer', 'maker:remote-resources:list', [{ collectionId }]);
      }
      diagnostics.flush();
      expect(reporter.peekQueue().map(({ event }) => event.meta)).toEqual([
        expect.objectContaining({ channel: 'maker:remote-resources:list', kind: 'bot-groups', reason: 'INVALID_PARAMS', code: 'SERVICE_ERROR' }),
        expect.objectContaining({ channel: 'maker:remote-resources:list', kind: 'teammates', reason: 'INVALID_PARAMS', code: 'SERVICE_ERROR' }),
      ]);
      expect(JSON.stringify(reporter.peekQueue())).not.toMatch(/private/);
    } finally {
      setStructuredDiagnosticRecorder(null);
    }
  });

  it('reports each model catalog item that fails for one peer without leaking the source', async () => {
    const onFailure = vi.fn();
    const emit = vi.fn();
    const diagnostics = createDeviceLinkIpcDiagnostics(emit, onFailure);
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({
      ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] Model source is currently unavailable' },
    });
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const observed = diagnostics.forWindow(deps, 1);
    const catalog = 'maker:model-catalog:read';
    const read = (item: string, args: unknown[], source = 'share:private-share') =>
      invokeModelCatalog({ invoke: (peer, channel, request) => observed.invoke(peer, channel, request) },
        modelCatalogKey(source, 'private-peer')!, item, args);
    const items: Array<[string, unknown[], string]> = [
      ['maker:provider:list', [{ capabilities: ['private-capability'] }], 'providers'],
      ['maker:provider:list', [LIVE_SHARE_CATALOG_REQUEST], 'providers-live'],
      ['maker:provider:list', [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true }], 'providers-group-status'],
      ['maker:get-capabilities', ['claude-code'], 'capabilities-claude-code'],
      ['maker:get-capabilities', ['codex'], 'capabilities-codex'],
      ['maker:get-capabilities', ['pi'], 'capabilities-pi'],
      ['maker:get-capabilities', ['private-agent'], 'capabilities-other'],
      ['maker:agent:status', ['pi'], 'agent-status'],
      ['maker:list-available-agents', [], 'available-agents'],
      ['maker:list-plugin-engines', [], 'plugin-engines'],
      ['private-channel', ['private-args'], 'other'],
    ];
    for (const [item, args] of items) await read(item, args);
    for (const [item, args] of items) await read(item, args, 'private-device');
    await read('maker:provider:list', []);
    await observed.invoke('private-peer', catalog, [{ op: 'locations' }]);
    await observed.invoke('private-peer', catalog, [{ op: CONTROLLED_MODEL_CATALOG_RETRY_SHARE, agentDeviceId: 'share:private-share' }]);
    await observed.invoke('private-peer', catalog, [{ op: 'private-op' }]);
    await observed.invoke('private-peer', catalog, []);
    await observed.invoke('private-peer', CHANNEL, [{ op: 'locations' }]);

    expect(onFailure.mock.calls.map(([failure]) => [failure.channel, failure.kind])).toEqual([
      ...items.map(([, , kind]) => [catalog, `share-${kind}`]),
      ...items.map(([, , kind]) => [catalog, `device-${kind}`]),
      [catalog, 'locations'],
      [catalog, 'retry-share'],
      [catalog, 'other'],
      [CHANNEL, undefined],
    ]);
    diagnostics.flush();
    expect(JSON.stringify([emit.mock.calls, onFailure.mock.calls])).not.toMatch(/private/);
  });

  it('keeps a rejected group status flag from hiding a real group status failure', async () => {
    const onFailure = vi.fn();
    const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn(), onFailure);
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({
      ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] Invalid model catalog arguments' },
    });
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const observed = diagnostics.forWindow(deps, 1);
    for (const flag of [false, true]) {
      await invokeModelCatalog({ invoke: (peer, channel, request) => observed.invoke(peer, channel, request) },
        modelCatalogKey('share:private-share', 'private-peer')!, 'maker:provider:list', [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: flag }]);
    }
    expect(onFailure.mock.calls.map(([failure]) => failure.kind)).toEqual(['share-providers', 'share-providers-group-status']);
    diagnostics.flush();
  });

  it('separates remote desktop probes from user actions and names the refusal without its text', async () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    try {
      const h = harness();
      const read = (request: unknown, message: string) => {
        h.invoke.mockResolvedValueOnce({ ok: false, error: { code: 'IPC_ERROR', message } });
        return h.observed.invoke('private-peer', REMOTE_DESKTOP_CHANNEL, [request]);
      };
      const refused = '[NOT_SUPPORTED] requestRemoteDesktop is not available on this Host';
      await read({ op: 'capabilities' }, refused);
      await read({ op: 'capabilities' }, refused);
      await read({ op: 'screens' }, 'DESKTOP_SCREEN_UNAVAILABLE');
      await read({ op: 'sessions' }, 'DESKTOP_UNAVAILABLE');
      await read({ op: 'forceStop', lease: 'private-lease' }, 'DESKTOP_LEASE_EXPIRED');
      await read({ op: 'lockScreen' }, 'DESKTOP_LOCK_UNAVAILABLE');
      await read({ op: 'private-op' }, 'private failure');
      await read(null, 'private failure');
      expect(h.invoke).toHaveBeenCalledTimes(8);
      expect(recorder.mock.calls.map(([event]) => [event.meta.kind, event.meta.code])).toEqual([
        ['capabilities', 'HOST_NOT_SUPPORTED'],
        ['screens', 'DESKTOP_SCREEN_UNAVAILABLE'],
        ['sessions', 'DESKTOP_UNAVAILABLE'],
        ['forceStop', 'DESKTOP_LEASE_EXPIRED'],
        ['lockScreen', 'DESKTOP_LOCK_UNAVAILABLE'],
        ['other', 'OTHER'],
      ]);
      h.diagnostics.flush();
      expect(JSON.stringify([h.emit.mock.calls, recorder.mock.calls.map(([event]) => event.meta)])).not.toMatch(/private/);
    } finally {
      setStructuredDiagnosticRecorder(null);
    }
  });

  it('gives every uncoded local failure a closed-set reason, still once per bucket and without its text', async () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    try {
      const emit = vi.fn();
      const diagnostics = createDeviceLinkIpcDiagnostics(emit);
      const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>();
      const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
      const fenced = new Error('Metadata scope changed');
      noteMetadataScopeChange(fenced, 'SOURCE');
      const thrown: Array<[unknown, Record<string, string>]> = [
        [fenced, { reason: 'METADATA_SCOPE_CHANGED', code: 'SOURCE' }],
        [new Error('Metadata scope changed'), { reason: 'METADATA_SCOPE_CHANGED', code: 'UNKNOWN' }],
        [Object.assign(new Error('private-host expired'), { code: 'MODEL_VISIBILITY_NOT_READY' }), { reason: 'MODEL_VISIBILITY_NOT_READY' }],
        [new Error('[REMOTE_AGENT_UNAVAILABLE] private-host'), { reason: 'REMOTE_AGENT_UNAVAILABLE' }],
        [new Error('[DEVICE_LINK_CONTROL_DISABLED] private-host'), { reason: 'DEVICE_LINK_CONTROL_DISABLED' }],
        [new Error('[DEVICE_LINK_STANDBY] private-host'), { reason: 'DEVICE_LINK_STANDBY' }],
        [Object.assign(new Error('private-host'), { code: 'PERMISSION_DENIED' }), { reason: 'PERMISSION_DENIED' }],
        [new Error('FILE_PEER_CANCELLED'), { reason: 'FILE_PEER_CANCELLED' }],
        [new Error('REMOTE_DAEMON_OUTBOUND_FAILED'), { reason: 'REMOTE_DAEMON_OUTBOUND_FAILED' }],
        [new DOMException('private-host', 'AbortError'), { reason: 'ABORTED' }],
        [new TypeError('private-host is not a function'), { reason: 'UNCLASSIFIED' }],
        [Object.assign(new Error('[PRIVATE_HOST] x'), { code: 'PRIVATE_HOST' }), { reason: 'UNCLASSIFIED' }],
        ['private-host', { reason: 'UNCLASSIFIED' }],
      ];
      const base = { service: 'device-link', action: 'invoke', channel: 'maker:get-capabilities', source: 'main' };
      for (const [windowId, [error, expected]] of thrown.entries()) {
        const observed = diagnostics.forWindow(deps, windowId);
        invoke.mockRejectedValue(error);
        for (let count = 0; count < 2; count++) {
          await expect(observed.invoke('private-peer', 'maker:get-capabilities', [])).rejects.toBe(error);
        }
        expect(recorder).toHaveBeenCalledTimes(windowId + 1);
        expect(recorder.mock.calls[windowId]?.[0]).toMatchObject({ code: 'SYNC_FAILED' });
        expect(recorder.mock.calls[windowId]?.[0].meta).toEqual({ ...base, ...expected });
      }
      expect(new Set(emit.mock.calls.map(([, fields]) => fields.code))).toEqual(new Set(['UNKNOWN']));
      diagnostics.flush();
      expect(JSON.stringify(recorder.mock.calls)).not.toMatch(/private/i);
    } finally {
      setStructuredDiagnosticRecorder(null);
    }
  });

  it.each(['MODEL_VISIBILITY_NOT_READY', 'REMOTE_AGENT_UNAVAILABLE'])('names %s when the peer returns it inside an IPC_ERROR envelope', async (reason) => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    try {
      const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn());
      const result = { ok: false as const, error: { code: 'IPC_ERROR' as const, message: `[${reason}] private-host` } };
      const deps = {
        invoke: vi.fn().mockResolvedValue(result), subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn(),
      } as unknown as DeviceLinkIpcDeps;
      await expect(diagnostics.forWindow(deps, 1).invoke('private-peer', 'maker:get-capabilities', [])).resolves.toBe(result);
      expect(recorder).toHaveBeenCalledTimes(1);
      expect(recorder.mock.calls[0]?.[0].meta).toEqual({
        service: 'device-link', action: 'invoke', channel: 'maker:get-capabilities', source: 'main', reason, code: 'OTHER',
      });
      expect(JSON.stringify(recorder.mock.calls)).not.toMatch(/private/i);
    } finally {
      setStructuredDiagnosticRecorder(null);
    }
  });

  it('keeps transport results intact when the structured sink throws', async () => {
    const diagnostics = createDeviceLinkIpcDiagnostics(vi.fn(), () => {
      throw new Error('sink down');
    });
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>();
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const error = new DeviceLinkError('NOT_CONNECTED', 'offline');
    invoke.mockRejectedValueOnce(error);
    await expect(diagnostics.forWindow(deps, 4).invoke('peer', CHANNEL, [])).rejects.toBe(error);
    diagnostics.flush();
  });

  it('attaches dial evidence only to unconnected failures and survives a failing lookup', async () => {
    const onFailure = vi.fn();
    const dial = { reason: 'NATIVE_CONNECT_TIMEOUT', attempt: 3, relay: 'udp', otherPeerLinked: true } as const;
    const lookup = vi.fn().mockReturnValueOnce(dial).mockImplementation(() => { throw new Error('lookup failed'); });
    const emit = vi.fn();
    const diagnostics = createDeviceLinkIpcDiagnostics(emit, onFailure, lookup);
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>();
    const deps = { invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), openLink: vi.fn() } as unknown as DeviceLinkIpcDeps;
    const observed = diagnostics.forWindow(deps, 5);
    const error = new DeviceLinkError('NOT_CONNECTED', 'peer is listed online but could not be reached yet');
    invoke.mockRejectedValueOnce(error).mockRejectedValueOnce(error)
      .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
    await expect(observed.invoke('peer-a', CHANNEL, [])).rejects.toBe(error);
    await expect(observed.invoke('peer-b', CHANNEL, [])).rejects.toBe(error);
    await expect(observed.invoke('peer-c', CHANNEL, [])).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
    diagnostics.flush();
    expect(lookup.mock.calls).toEqual([['peer-a'], ['peer-b']]);
    expect(emit.mock.calls.filter(([event]) => event === 'dial evidence unavailable'))
      .toEqual([['dial evidence unavailable', { code: 'NOT_CONNECTED' }]]);
    expect(onFailure).toHaveBeenCalledTimes(3);
    expect(onFailure.mock.calls[0]?.[0]).toMatchObject({ dial });
    expect(onFailure.mock.calls[1]?.[0]).not.toHaveProperty('dial');
    expect(onFailure.mock.calls[2]?.[0]).not.toHaveProperty('dial');
    expect(JSON.stringify(onFailure.mock.calls)).not.toMatch(/peer-[abc]/);
  });
});
