import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createHostFrameDecoder, startHostEventStream, type HostConnectionState, createHostWallpaperProgressFrame,
  createHostMarketInstallProgressFrame, parseHostMarketInstallProgress, type HostMarketInstallProgressFrame,
  hostWallpaperProgressHeaders, parseHostWallpaperProgress, type HostWallpaperStream,
} from '../hostEventStream';

const encode = new TextEncoder();
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
let stop: (() => void) | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(async () => { stop?.(); await tick(); vi.useRealTimers(); });
function harness(confirmations = false, onEvent?: () => void,
  wallpaperProgress?: Parameters<typeof startHostEventStream>[0]['wallpaperProgress'], ack = true, versioned = true) {
  const states: HostConnectionState[] = [];
  const events: Record<string, unknown>[] = [];
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const open = vi.fn(async (_query: string, _signal: AbortSignal) => new Response(new ReadableStream<Uint8Array>({
    start(controller) { streams.push(controller); },
  }), { headers: {
    ...(versioned && { 'x-cindy-event-protocol': '2' }), ...(ack && { 'x-cindy-wallpaper-progress': '1' }),
  } }));
  const client = startHostEventStream({ confirmations, wallpaperProgress, open, onEvent: e => { events.push(e); onEvent?.(); }, onState: s => states.push(s) });
  stop = client.stop;
  const frame = (data: object) => streams.at(-1)!.enqueue(encode.encode(`data: ${JSON.stringify(data)}\n\n`));
  const control = (runtime: string, seq: number, reason: string | null, phase = 'start') =>
    frame({ type: 'host_stream', runtime, seq, reason, phase });
  const ready = (runtime: string, seq: number, reason: string | null) => control(runtime, seq, reason, 'ready');
  return { client, open, streams, states, events, frame, control, ready };
}

describe('Host event transport', () => {
  it('negotiates live confirmations without advancing or weakening the task cursor', async () => {
    const h = harness(true);
    h.control('run-a', 4, 'initial'); h.ready('run-a', 4, 'initial');
    h.frame({ type: 'host_prompt', channel: 'ghosts:confirm-request', payload: { requestId: 'owner-request' } });
    h.frame({ seq: 5, type: 'done' }); await tick();
    expect(h.events).toEqual([{ type: 'plugin_push', channel: 'ghosts:confirm-request', payload: { requestId: 'owner-request' } },
      { seq: 5, type: 'done' }]);
    h.streams[0].close(); await tick(); await vi.advanceTimersByTimeAsync(1_000);
    expect(h.open.mock.calls[1][0]).toBe('?protocol=2&confirmations=1&since=5&runtime=run-a');
    h.control('run-a', 5, null); h.ready('run-a', 5, null);
    h.frame({ seq: 7, type: 'done' }); await tick();
    expect(h.events).toHaveLength(2);
    expect(h.states.at(-1)?.status).toBe('disconnected');
  });

  it('forwards form, model-picker and plugin-publisher host_prompt frames without advancing seq and rejects malformed prompts', async () => {
    const h = harness(true);
    h.control('run-a', 10, 'initial'); h.ready('run-a', 10, 'initial');
    h.frame({ type: 'host_prompt', channel: 'ghosts:form-request', payload: { requestId: 'form-1', document: 'doc-1' } });
    h.frame({ type: 'host_prompt', channel: 'ghosts:form-dismissed', payload: { requestId: 'form-1', document: 'doc-1' } });
    h.frame({ type: 'host_prompt', channel: 'ghosts:model-picker:request', payload: { requestId: 'picker-1', document: 'doc-1' } });
    h.frame({ type: 'host_prompt', channel: 'ghosts:model-picker:dismissed', payload: { requestId: 'picker-1', document: 'doc-1' } });
    h.frame({ type: 'host_prompt', channel: 'forge-oidc-install:confirm-request', payload: { requestId: 'forge-1', document: 'doc-1' } });
    h.frame({ type: 'host_prompt', channel: 'forge-oidc-install:confirm-dismissed', payload: { requestId: 'forge-1', document: 'doc-1' } });
    h.frame({ type: 'host_prompt', channel: 'plugin-publisher:confirm', payload: { requestId: 'pub-1', document: 'doc-1' } });
    h.frame({ type: 'host_prompt', channel: 'plugin-publisher:confirm', payload: { dismissed: 'pub-1', document: 'doc-1' } });
    h.frame({ seq: 11, type: 'done' });
    await tick();
    expect(h.events).toEqual([
      { type: 'plugin_push', channel: 'ghosts:form-request', payload: { requestId: 'form-1', document: 'doc-1' } },
      { type: 'plugin_push', channel: 'ghosts:form-dismissed', payload: { requestId: 'form-1', document: 'doc-1' } },
      { type: 'plugin_push', channel: 'ghosts:model-picker:request', payload: { requestId: 'picker-1', document: 'doc-1' } },
      { type: 'plugin_push', channel: 'ghosts:model-picker:dismissed', payload: { requestId: 'picker-1', document: 'doc-1' } },
      { type: 'plugin_push', channel: 'forge-oidc-install:confirm-request', payload: { requestId: 'forge-1', document: 'doc-1' } },
      { type: 'plugin_push', channel: 'forge-oidc-install:confirm-dismissed', payload: { requestId: 'forge-1', document: 'doc-1' } },
      { type: 'plugin_push', channel: 'plugin-publisher:confirm', payload: { requestId: 'pub-1', document: 'doc-1' } },
      { type: 'plugin_push', channel: 'plugin-publisher:confirm', payload: { dismissed: 'pub-1', document: 'doc-1' } },
      { seq: 11, type: 'done' },
    ]);
    h.frame({ type: 'host_prompt', channel: 'plugin-publisher:confirm', payload: { document: 'doc-1' } });
    await tick();
    expect(h.events).toHaveLength(9);
    expect(h.states.at(-1)?.status).toBe('disconnected');
  });
  it('forwards document-bound publisher progress prompts and rejects progress without a transfer stage', async () => {
    const h = harness(true);
    h.control('run-a', 10, 'initial'); h.ready('run-a', 10, 'initial');
    const progress = { transferId: 'transfer-1', uploadId: null, stage: 'confirming', document: 'doc-1' };
    h.frame({ type: 'host_prompt', channel: 'plugin-publisher:progress', payload: progress });
    h.frame({ seq: 11, type: 'done' });
    await tick();
    expect(h.events).toEqual([
      { type: 'plugin_push', channel: 'plugin-publisher:progress', payload: progress },
      { seq: 11, type: 'done' },
    ]);
    h.frame({ type: 'host_prompt', channel: 'plugin-publisher:progress', payload: { transferId: 'transfer-1', document: 'doc-1' } });
    await tick();
    expect(h.events).toHaveLength(2);
    expect(h.states.at(-1)?.status).toBe('disconnected');
  });

  it('forwards document-bound GitHub release progress prompts and drops malformed progress frames', async () => {
    const h = harness(true);
    h.control('run-a', 10, 'initial'); h.ready('run-a', 10, 'initial');
    const progress = {
      instanceId: 'install:11111111-1111-1111-1111-111111111111',
      progress: { phase: 'downloading', loaded: 10, total: 100, percent: 10 },
      document: 'doc-1',
    };
    h.frame({ type: 'host_prompt', channel: 'ghosts:github-release:progress', payload: progress });
    h.frame({ seq: 11, type: 'done' });
    await tick();
    expect(h.events).toEqual([
      { type: 'plugin_push', channel: 'ghosts:github-release:progress', payload: progress },
      { seq: 11, type: 'done' },
    ]);
    h.frame({ type: 'host_prompt', channel: 'ghosts:github-release:progress', payload: { instanceId: 'local:demo', document: 'doc-1' } });
    await tick();
    expect(h.events).toHaveLength(2);
    expect(h.states.at(-1)?.status).toBe('disconnected');
  });

  it('forwards document-bound plugin window opens and drops the stream on an open without its original window', async () => {
    const h = harness(true);
    h.control('run-a', 10, 'initial'); h.ready('run-a', 10, 'initial');
    const draft = { requestId: 'draft-1', ghostId: 'ask-demo', name: 'n', prompt: 'p', document: 'doc-1' };
    const view = { instanceId: 'ask-demo', sessionId: 'session-1', document: 'doc-1' };
    const preview = { ghostId: 'ask-demo', name: 'Ask', sessionId: 'session-1', url: 'https://example.test/', document: 'doc-1' };
    h.frame({ type: 'host_prompt', channel: 'ghosts:schedule-draft', payload: draft });
    h.frame({ type: 'host_prompt', channel: 'ghosts:task-view-open', payload: view });
    h.frame({ type: 'host_prompt', channel: 'plugin-ui:action', payload: view });
    h.frame({ type: 'host_prompt', channel: 'ghosts:preview-open', payload: preview });
    const screen = { document: 'doc-1', key: 'session', requestId: 'id', request: { op: 'screens' } };
    h.frame({ type: 'host_prompt', channel: 'ghosts:live-screen-view', payload: screen });
    h.frame({ seq: 11, type: 'done' });
    await tick();
    expect(h.events).toEqual([
      { type: 'plugin_push', channel: 'ghosts:schedule-draft', payload: draft },
      { type: 'plugin_push', channel: 'ghosts:task-view-open', payload: view },
      { type: 'plugin_push', channel: 'plugin-ui:action', payload: view },
      { type: 'plugin_push', channel: 'ghosts:preview-open', payload: preview },
      { type: 'plugin_push', channel: 'ghosts:live-screen-view', payload: screen },
      { seq: 11, type: 'done' },
    ]);
    h.frame({ type: 'host_prompt', channel: 'ghosts:task-view-open', payload: { instanceId: 'ask-demo', sessionId: 'session-1' } });
    await tick();
    expect(h.events).toHaveLength(6);
    expect(h.states.at(-1)?.status).toBe('disconnected');
  });

  it('decodes split UTF-8, CRLF and multiline SSE data', () => {
    const got: unknown[] = [];
    const decode = createHostFrameDecoder(frame => got.push(frame));
    const bytes = encode.encode(': keepalive\r\n\r\ndata: {"text": "任务",\r\ndata: "seq": 1}\r\n\r\n');
    for (const byte of bytes) decode(Uint8Array.of(byte));
    expect(got).toEqual([{ text: '任务', seq: 1 }]);
  });

  it('replays a short interruption exactly once without requesting snapshots again', async () => {
    const h = harness();
    h.control('run-a', 4, 'initial'); h.ready('run-a', 4, 'initial');
    h.frame({ seq: 5, type: 'message', text: 'saved' });
    await tick();
    h.streams[0].close(); await tick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.open.mock.calls[1][0]).toBe('?protocol=2&since=5&runtime=run-a');
    h.control('run-a', 7, null);
    h.frame({ seq: 5, type: 'message', text: 'duplicate' });
    h.frame({ seq: 6, type: 'host_event_hidden' });
    h.frame({ seq: 7, type: 'done' }); h.ready('run-a', 7, null);
    await tick();
    expect(h.events.map(e => e.seq)).toEqual([5, 7]);
    expect(h.states.at(-1)).toMatchObject({ status: 'connected', recovery: 1 });
  });

  it('does not commit frames buffered after a callback reconnects the stream', async () => {
    const h = harness(false, () => h.client.reconnect());
    h.control('run-a', 4, 'initial'); h.ready('run-a', 4, 'initial');
    h.streams[0].enqueue(encode.encode('data: {"seq":5,"type":"auth_changed"}\n\ndata: {"seq":6,"type":"host_event_hidden"}\n\n'));
    await tick(); await vi.advanceTimersByTimeAsync(0);
    expect(h.open.mock.calls[1][0]).toBe('?protocol=2&since=5&runtime=run-a');
  });

  it.each(['restarted', 'history-lost', 'invalid-cursor'])(
    'requests reconciliation after %s even when the new sequence is higher', async reason => {
      const h = harness();
      h.control('run-a', 8, 'initial'); h.ready('run-a', 8, 'initial'); await tick();
      h.streams[0].close(); await tick(); await vi.advanceTimersByTimeAsync(1_000);
      h.control('run-b', 90, reason); h.ready('run-b', 90, reason); await tick();
      expect(h.states.at(-1)).toMatchObject({ status: 'connected', recovery: 2, reason });
      expect(h.events).toEqual([]);
    },
  );

  it('does not certify a reset whose ready frame was lost', async () => {
    const h = harness();
    h.control('run-a', 20, 'initial'); await tick();
    h.streams[0].error(new Error('connection lost')); await tick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.open.mock.calls[1][0]).toBe('?protocol=2');
    h.control('run-a', 21, 'initial'); h.ready('run-a', 21, 'initial'); await tick();
    expect(h.states.at(-1)?.recovery).toBe(1);
  });

  it('a sequence gap forces snapshots instead of accepting a partial history', async () => {
    const h = harness();
    h.control('run-a', 1, 'initial'); h.ready('run-a', 1, 'initial');
    h.frame({ seq: 3, type: 'done' }); await tick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.events).toEqual([]);
    expect(h.open.mock.calls[1][0]).toBe('?protocol=2');
  });

  it('401 pauses automatic retries; explicit retry resumes without losing the cursor', async () => {
    const h = harness();
    h.control('run-a', 7, 'initial'); h.ready('run-a', 7, 'initial'); await tick();
    h.open.mockResolvedValueOnce(new Response(null, { status: 401 }));
    h.streams[0].close(); await tick(); await vi.advanceTimersByTimeAsync(1_000);
    expect(h.states.at(-1)?.status).toBe('authorization-required');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.open).toHaveBeenCalledTimes(2);
    h.client.reconnect(); await tick();
    expect(h.open.mock.calls[2][0]).toContain('since=7');
    h.control('run-b', 0, 'restarted'); h.ready('run-b', 0, 'restarted'); await tick();
    expect(h.states.at(-1)?.recovery).toBe(2);
  });

  it('reconnects a half-open stream while heartbeats keep a healthy idle stream alive', async () => {
    const h = harness();
    h.control('run-a', 4, 'initial'); h.ready('run-a', 4, 'initial'); await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    h.streams[0].enqueue(encode.encode(': ping\n\n')); await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.open).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(h.open).toHaveBeenCalledTimes(2);
    expect(h.open.mock.calls[1][0]).toContain('since=4');
  });

  it('legacy Hosts reconcile on each reconnect; stop cancels readers and timers', async () => {
    const h = harness();
    h.control('run-a', 0, 'initial'); h.ready('run-a', 0, 'initial'); await tick();
    h.open.mockResolvedValueOnce(new Response(new ReadableStream(), { headers: {} }));
    h.client.reconnect(); await tick(); await vi.advanceTimersByTimeAsync(0); await tick();
    expect(h.states.at(-1)).toMatchObject({ status: 'connected', reason: 'legacy', recovery: 2 });
    h.client.stop(); await tick(); await vi.advanceTimersByTimeAsync(60_000);
    expect(h.open).toHaveBeenCalledTimes(2);
  });
});

describe('directed wallpaper progress', () => {
  const streamId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const documentId = '019c1234-5678-7abc-8def-000000000001';
  const ownerStamp = { dataOwnerId: 'owner', ownerGeneration: 4 };
  const download = { phase: 'downloading' as const, loaded: 20, total: 80, percent: 25, speedBps: 1.5, etaSeconds: 40 };
  const progress = { wallpaperId: 'night-launch', kind: 'video' as const, loaded: 20, total: 80, download };
  const frame = createHostWallpaperProgressFrame({ streamId, documentId, ownerStamp, downloadId: 'asset', progress });
  function port() {
    const connection = { id: streamId, owner: ownerStamp, signal: new AbortController().signal };
    const receive = vi.fn();
    const onReady = vi.fn((stream: HostWallpaperStream) => stream.subscribe(documentId, 'asset', connection.signal, receive));
    return { connection: () => connection, owner: () => ownerStamp, onReady, receive };
  }

  it('requires authenticated v2 opt-in and exactly one supported version', () => {
    const query = new URLSearchParams('protocol=2&wallpaperProgress=1');
    expect(hostWallpaperProgressHeaders(query, true)).toEqual({ 'x-cindy-wallpaper-progress': '1' });
    expect(hostWallpaperProgressHeaders(query, false)).toEqual({});
    for (const params of ['protocol=2', 'wallpaperProgress=1', 'protocol=2&wallpaperProgress=2',
      'protocol=2&wallpaperProgress=1&wallpaperProgress=1']) {
      expect(hostWallpaperProgressHeaders(new URLSearchParams(params), true)).toEqual({});
    }
  });

  it('rejects malformed identities, out-of-range progress and additional payload on both sides', () => {
    expect(parseHostWallpaperProgress(JSON.parse(JSON.stringify(frame)))).toEqual(frame);
    expect(parseHostWallpaperProgress({ ...frame, progress: { ...progress, kind: 'image', download: undefined } })).toBeTruthy();
    for (const field of ['streamId', 'documentId', 'downloadId', 'ownerStamp', 'progress']) {
      expect(parseHostWallpaperProgress({ ...frame, [field]: undefined })).toBeNull();
    }
    const invalid = [
      { streamId: documentId }, { documentId: streamId }, { downloadId: ' ' }, { seq: 1 },
      { ownerStamp: { ...ownerStamp, dataOwnerId: null } }, { ownerStamp: { ...ownerStamp, ownerGeneration: -1 } },
      ...[{ kind: 'audio' }, { wallpaperId: '../path' }, { loaded: 81 }, { loaded: NaN }, { total: Infinity },
        { loaded: 1.5 }, { total: 2 ** 53 }, { loaded: -1 }, { loaded: 0, total: 0 }]
        .map(fields => ({ progress: { ...progress, ...fields } })),
      ...[{ phase: 'other' }, { retryReason: 'other' }, { speedBps: Infinity }, { percent: 101 }, { percent: -1 },
        { attempt: -1 }, { etaSeconds: NaN }, { loaded: 81 }, { total: -1 }, { url: 'private' }]
        .map(fields => ({ progress: { ...progress, download: { ...download, ...fields } } })),
    ];
    for (const change of invalid) {
      const bad = { ...frame, ...change };
      expect(parseHostWallpaperProgress(bad)).toBeNull();
      expect(() => createHostWallpaperProgressFrame(bad as typeof frame)).toThrow();
    }
  });

  it('drops legacy, unrequested and unacknowledged frames without affecting ordinary events', async () => {
    const receiver = port();
    for (const [options, ack, versioned] of [[undefined, true, true], [receiver, false, true], [receiver, true, false]] as const) {
      const h = harness(false, undefined, options, ack, versioned);
      if (versioned) { h.control('host', 2, 'initial'); h.ready('host', 2, 'initial'); }
      h.frame(frame);
      h.frame({ type: 'done', seq: 3 }); await tick();
      expect(h.events).toEqual([{ type: 'done', seq: 3 }]);
      expect(h.open.mock.calls[0][0].includes('wallpaperProgress=1')).toBe(!!options);
      h.client.stop(); await tick();
    }
    expect(receiver.onReady).not.toHaveBeenCalled();
  });

  it('isolates callback failures and never grants a wallpaper prompt channel', async () => {
    const receiver = port();
    receiver.receive.mockImplementation(() => { throw new Error('retired window'); });
    const h = harness(true, undefined, receiver);
    h.control('host', 2, 'initial'); h.ready('host', 2, 'initial');
    h.frame(frame); h.frame({ type: 'done', seq: 3 }); await tick();
    expect(receiver.receive).toHaveBeenCalledOnce();
    expect(h.events).toEqual([{ type: 'done', seq: 3 }]);
    h.frame({ type: 'host_prompt', channel: frame.type, payload: { requestId: 'asset' } });
    await tick();
    expect(h.states.at(-1)?.status).toBe('disconnected');
    expect(h.events).toHaveLength(1);
  });

  it('excludes replay and bad frames, preserves the cursor and retires the stream on EOF', async () => {
    const receiver = port();
    const h = harness(false, undefined, receiver);
    h.frame(frame); h.control('host', 2, 'initial'); h.frame(frame); h.ready('host', 2, 'initial');
    h.frame({ ...frame, seq: 90 }); h.frame(frame); h.frame({ type: 'done', seq: 3 });
    await tick();
    expect(receiver.receive.mock.calls).toEqual([[progress]]);
    expect(h.events).toEqual([{ type: 'done', seq: 3 }]);
    const stream = receiver.onReady.mock.calls[0][0];
    h.streams[0].close(); await tick();
    expect(stream.signal.aborted).toBe(true);
    expect(() => stream.subscribe(documentId, 'asset', new AbortController().signal, vi.fn())).toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.open.mock.calls[1][0]).toContain('since=3');
  });

  it('validates and forwards per-document market install progress frames only when ready with confirmations enabled', async () => {
    const marketProgress = {
      pluginId: 'custom:team-market:helper',
      download,
      awaitingConsent: true as const,
    };
    const marketFrame = createHostMarketInstallProgressFrame({
      streamId,
      documentId,
      ownerStamp,
      progress: marketProgress,
    });
    expect(parseHostMarketInstallProgress(marketFrame)).toEqual(marketFrame);
    const deferredFrame = createHostMarketInstallProgressFrame({
      streamId,
      documentId,
      ownerStamp,
      progress: { pluginId: 'helper', download, deferredFailurePluginName: 'Helper' },
    });
    expect(parseHostMarketInstallProgress(deferredFrame)).toEqual(deferredFrame);
    for (const bad of [
      { ...marketFrame, streamId: documentId },
      { ...marketFrame, documentId: streamId },
      { ...marketFrame, seq: 1 },
      { ...marketFrame, progress: { ...marketProgress, pluginId: ' ' } },
      { ...marketFrame, progress: { ...marketProgress, awaitingConsent: false } },
      { ...marketFrame, progress: { ...marketProgress, deferredFailurePluginName: '' } },
      { ...marketFrame, progress: { ...marketProgress, extra: true } },
    ]) {
      expect(parseHostMarketInstallProgress(bad)).toBeNull();
      expect(() => createHostMarketInstallProgressFrame(bad as HostMarketInstallProgressFrame)).toThrow();
    }

    const received: HostMarketInstallProgressFrame[] = [];
    const streams: Array<{ push(chunk: string): void; close(): void }> = [];
    const client = startHostEventStream({
      confirmations: true,
      open: async () => {
        const encoder = new TextEncoder();
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        streams.push({
          push: chunk => ctrl.enqueue(encoder.encode(chunk)),
          close: () => ctrl.close(),
        });
        return { ok: true, status: 200, headers: new Headers({ 'x-cindy-event-protocol': '2' }), body };
      },
      onEvent: () => {},
      onMarketInstallProgress: f => { received.push(f); },
      onState: () => {},
    });
    await tick();
    streams[0].push(`data: ${JSON.stringify(marketFrame)}\n\n`);
    streams[0].push(`data: ${JSON.stringify({ type: 'host_stream', phase: 'start', runtime: 'host', seq: 2, reason: 'initial' })}\n\n`);
    streams[0].push(`data: ${JSON.stringify(marketFrame)}\n\n`);
    streams[0].push(`data: ${JSON.stringify({ type: 'host_stream', phase: 'ready', runtime: 'host', seq: 2, reason: 'initial' })}\n\n`);
    streams[0].push(`data: ${JSON.stringify({ ...marketFrame, seq: 9 })}\n\n`);
    streams[0].push(`data: ${JSON.stringify(marketFrame)}\n\n`);
    streams[0].push(`data: ${JSON.stringify(deferredFrame)}\n\n`);
    await tick();
    expect(received).toEqual([marketFrame, deferredFrame]);
    client.stop();
    await tick();
  });
});
