import { EventEmitter } from 'node:events';
import sharp from 'sharp';
import { beforeEach, expect, it, vi } from 'vitest';
import { createLiveVisionRun, isLiveVisionRoute, listLiveVisionModels } from '../liveVision.js';

const app = vi.hoisted(() => ({
  connect: vi.fn(),
  pending: false,
  disabled: false,
  upstream: '',
  key: '',
}));
vi.mock('../../appSessionState.js', () => ({ isAppSessionBoundaryPending: () => app.pending }));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({
  getModelVisibilityOverride: () => undefined,
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({ readCustomProviderKey: () => app.key }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  isProviderModelRouteDisabled: () => app.disabled,
}));
vi.mock('../../voice-conversation/realtimeSocket.js', () => ({
  connectRealtimeSocket: app.connect,
}));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog() {
    const models = ['gemini-4-live', 'gemini-3.8-live', 'gemini-4-live-translate'].map((id) => ({
      id,
      name: id,
      mode: 'realtime',
      sourceAgent: 'codex',
      defaultEnabled: true,
    }));
    return {
      providers: [
        {
          id: 'own',
          name: 'Own',
          source: 'user',
          auth: { method: 'apiKey' },
          agents: ['codex'],
          audioModels: models,
          models: { codex: models },
          routing: { codex: { upstream: app.upstream, authStrategy: 'api-key-header' } },
        },
      ],
    };
  },
}));

const route = { model: 'cindy-live:gemini-4-live', providerId: 'own', agentKind: 'codex' } as const;
let frame: Buffer;

class LiveSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  terminate = vi.fn();
  request = Promise.withResolvers<{ requestId: string; frameId: string }>();
  video = Promise.withResolvers<Buffer>();
  send = vi.fn((raw: string) => {
    const event = JSON.parse(raw);
    if (event.setup) this.deliver({ setupComplete: {} });
    if (event.clientContent)
      this.request.resolve(JSON.parse(event.clientContent.turns[0].parts[0].text));
    if (event.realtimeInput)
      this.video.resolve(Buffer.from(event.realtimeInput.video.data, 'base64'));
  });
  deliver(event: object) {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }
  reply(ids: { requestId: string; frameId: string }, answer = '{"action":"stop"}') {
    this.deliver({
      toolCall: {
        functionCalls: [
          {
            id: 'one',
            name: 'report_test_proposal',
            args: { requestId: ids.requestId, frameId: ids.frameId, answer },
          },
        ],
      },
    });
  }
}
let socket: LiveSocket;
beforeEach(async () => {
  vi.clearAllMocks();
  app.pending = false;
  app.disabled = false;
  app.upstream = 'https://generativelanguage.googleapis.com/v1beta';
  app.key = 'fixture';
  frame = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
  socket = new LiveSocket();
  socket.on('newListener', (name) => {
    if (name === 'open') queueMicrotask(() => socket.emit('open'));
  });
  app.connect.mockResolvedValue(socket);
});

it('requires explicit pinned own live video support and never exposes route credentials', () => {
  expect(isLiveVisionRoute(route)).toBe(true);
  expect(isLiveVisionRoute({ ...route, model: 'gemini-4-live' })).toBe(false);
  expect(listLiveVisionModels()).toEqual([
    { ...route, name: 'gemini-4-live' },
    { ...route, name: 'gemini-3.8-live', model: 'cindy-live:gemini-3.8-live' },
  ]);
  app.disabled = true;
  expect(listLiveVisionModels()).toEqual([]);
  app.disabled = false;
  app.key = '';
  expect(listLiveVisionModels()).toEqual([]);
  app.key = 'fixture';
  app.upstream = 'https://unrelated.invalid/v1beta';
  expect(listLiveVisionModels()).toEqual([]);
  expect(app.connect).not.toHaveBeenCalled();
});

it('streams bounded video during a pending explicit request and accepts only the bound proposal on turn end', async () => {
  const signal = new AbortController().signal;
  const run = createLiveVisionRun(route, signal, () => true);
  run.pushFrame(frame);
  expect(app.connect).not.toHaveBeenCalled();
  const response = run.invoke('inspect', frame, signal);
  const ids = await socket.request.promise;
  expect(JSON.parse(socket.send.mock.calls[0][0]).setup.model).toBe('models/gemini-4-live');
  const image = JSON.parse(socket.send.mock.calls[1][0]).clientContent.turns[0].parts[1].inlineData;
  expect(Buffer.from(image.data, 'base64')).toEqual(frame);
  await expect(run.invoke('overlap', frame, signal)).rejects.toThrow('CINDY_TEST_VISION_BUSY');
  run.pushFrame(frame);
  run.pushFrame(frame);
  expect(await sharp(await socket.video.promise).metadata()).toMatchObject({ format: 'jpeg' });
  run.pushFrame(frame);
  socket.reply(ids);
  socket.deliver({ serverContent: { turnComplete: true } });
  expect(await response).toBe('{"action":"stop"}');
  expect(socket.send).toHaveBeenCalledTimes(4);
  socket.request = Promise.withResolvers();
  const next = run.invoke('verify', frame, signal);
  const nextIds = await socket.request.promise;
  expect(nextIds.requestId).not.toEqual(ids.requestId);
  socket.reply(nextIds, '{"action":"done","observation":"ok"}');
  socket.deliver({ serverContent: { turnComplete: true } });
  expect(await next).toContain('"done"');
  expect(app.connect).toHaveBeenCalledTimes(1);
  await run.close();
  await run.close();
  expect(socket.terminate).toHaveBeenCalledTimes(1);
});

it.each(['frame', 'request', 'interrupted', 'duplicate', 'invalid', 'owner', 'revoked', 'empty'])(
  'discards %s responses and never replays the input',
  async (mode) => {
    const signal = new AbortController().signal;
    let active = true;
    const run = createLiveVisionRun(route, signal, () => active);
    const pending = run.invoke('inspect', frame, signal);
    const ids = await socket.request.promise;
    if (mode === 'owner') active = false;
    if (mode === 'revoked') app.disabled = true;
    if (mode === 'frame') ids.frameId = 'other';
    if (mode === 'request') ids.requestId = 'old';
    if (mode !== 'empty')
      socket.reply(ids, mode === 'invalid' ? '{"action":"unknown"}' : undefined);
    if (mode === 'duplicate') socket.reply(ids);
    socket.deliver({ serverContent: { turnComplete: true, interrupted: mode === 'interrupted' } });
    await expect(pending).rejects.toThrow(
      mode === 'owner' ? 'SESSION_CHANGED' : 'CINDY_TEST_VISION_FAILED',
    );
    expect(app.connect).toHaveBeenCalledTimes(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  },
);

it('aborts the socket immediately and blocks further frames', async () => {
  const controller = new AbortController();
  const run = createLiveVisionRun(route, controller.signal, () => true);
  const pending = run.invoke('inspect', frame, controller.signal);
  await socket.request.promise;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  run.pushFrame(frame);
  expect(socket.send).toHaveBeenCalledTimes(2);
  expect(socket.terminate).toHaveBeenCalledTimes(1);
});

it('rejects an unselected model, borrowed provider or account change before opening a socket', async () => {
  const signal = new AbortController().signal;
  for (const other of [
    { model: 'gemini-4-live' },
    { agentDeviceId: 'share:other' },
    { providerId: 'xd' },
  ]) {
    const run = createLiveVisionRun({ ...route, ...other }, signal, () => true);
    await expect(run.invoke('inspect', frame, signal)).rejects.toThrow('CINDY_TEST_VISION_FAILED');
  }
  app.pending = true;
  const run = createLiveVisionRun(route, signal, () => true);
  await expect(run.invoke('inspect', frame, signal)).rejects.toThrow('CINDY_TEST_VISION_FAILED');
  expect(app.connect).not.toHaveBeenCalled();
});
