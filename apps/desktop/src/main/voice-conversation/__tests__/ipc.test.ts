import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, providerPresetOAuth, type Catalog } from '@cindy/model-providers';

import type { XdGatewayModelInfo } from '../../maker-host/active-catalog.js';

type Handler = (...args: unknown[]) => unknown;
const h = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  listeners: new Map<string, Handler>(),
  trusted: vi.fn(),
  emit: vi.fn(),
  append: vi.fn(),
  queryOne: vi.fn(),
  warn: vi.fn(),
  boundary: false,
  gatewayBaseUrl: 'https://gateway.test/v1',
  catalog: undefined as Catalog | undefined,
  gatewayModels: [] as XdGatewayModelInfo[],
  realtimeVoiceDefaults: null as { standard?: string; pro?: string } | null,
  oauthToken: vi.fn<() => string | null>(),
  oauthRequestToken: vi.fn<() => Promise<string | null>>(),
  readKey: vi.fn<() => string | null>(),
}));
vi.mock('../../utility-model/remoteText.js', () => ({
  probeRemoteText: vi.fn(),
  requestRemoteText: vi.fn(),
}));
vi.mock('../../localDb/client/current.js', () => {
  const snapshot = { client: { queryOne: h.queryOne } };
  return { getDbClient: () => snapshot.client, getCurrentDbClientSnapshot: () => snapshot };
});
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: Handler) => h.handlers.set(name, fn),
    on: (name: string, fn: Handler) => h.listeners.set(name, fn),
  },
  webContents: { fromId: () => ({ isDestroyed: () => false, send: h.emit }) },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: h.trusted,
  guardTrustedAppRendererIpcOnEvent: (event: unknown) => {
    try {
      h.trusted(event);
      return true;
    } catch {
      return false;
    }
  },
}));
vi.mock('../../cindy-brain/index.js', () => ({ hasEnabledGhostAssistantHook: () => false }));
vi.mock('../../model-access/index.js', () => ({
  loadGatewayRealtimeGuide: async () => undefined,
  peekGatewayRealtimeGuide: () => undefined,
}));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getXdGatewayModels: () => h.gatewayModels,
  getXdRealtimeVoiceDefaults: () => h.realtimeVoiceDefaults,
  getActiveCatalog: () => h.catalog ?? ({
    providers: [
      {
        id: 'xd',
        audioModels: [
          { id: 'voice-test', name: 'Speech', mode: 'audio_speech', availability: 'available' },
        ],
      },
    ],
  }),
}));
vi.mock('../../secrets/providerSecretStore.js', () => ({
  readCustomProviderKey: h.readKey,
  getProviderSecretStore: () => ({ get: () => 'test-key' }),
}));
vi.mock('../../maker-host/generic-oauth.desktop.js', () => ({
  readCachedGenericOAuthAccessToken: h.oauthToken,
  readGenericOAuthAccessToken: h.oauthRequestToken,
}));
vi.mock('../../model-access/effectiveEndpoint.js', () => ({
  effectiveXdGatewayBaseUrl: () => h.gatewayBaseUrl,
}));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({
  outboundFetch: vi.fn(),
  createOutboundHttpAgent: async () => undefined,
}));
vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'test-owner',
  isAppSessionBoundaryPending: () => h.boundary,
  onAppSessionInvalidated: vi.fn(() => () => {}),
}));
vi.mock('../../voice-input/wake-word/service.js', () => ({
  getWakeWordService: () => ({ isWakeResumeAuthorized: (epoch: number) => epoch === 7 }),
}));
vi.mock('../../localDb/ipc/bots.js', () => ({
  getBotRemoteResourceSource: async () => ({ hiddenAt: null, canonicalSessionId: 'canonical' }),
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  isProviderModelRouteDisabled: () => false,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() }),
}));
vi.mock('../semanticExit.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../semanticExit.js')>(),
  classifyVoiceExit: vi.fn(async () => false),
}));

vi.mock('../dialogue.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dialogue.js')>(),
  CompanionCallDialogue: vi.fn().mockImplementation(() => ({
    async start() {},
    async end() {},
    async submit() { return true; },
    async promote() { return true; },
    nativeContext() { return 'Cindy'; },
    beginNativeTurn() {},
    nativeTurn() { return true; },
    async nativeHandoff() { return true; },
    nativeInterrupt() {},
  })),
}));

import { createGenericOAuthService } from '../../maker-host/generic-oauth.js';
import { normalizeVoiceInputSettings } from '../../../shared/voiceInputData.js';
import { runAssistantReplyHook, type AssistantReplyHookDeps } from '../../cindy-brain/assistantReplyHook.js';
import { VoiceConversationService } from '../service.js';
import { CompanionCallDialogue } from '../dialogue.js';
import { hasVoiceConversationLease } from '../lease.js';
import {
  configureDesktopRemoteVoiceTransport,
  getRemoteVoiceCallBridge,
  getVoiceSettingsHostApi,
  registerVoiceConversationIpc,
} from '../index.js';
import type { DesktopRemoteVoiceTransport } from '../remoteClient.js';
import {
  DL_VOICE_CALL_CHANNEL,
  sharedTaskHostPeer,
} from '@cindy/device-link';
import { voiceCallCoordinator } from '../callCoordinator.js';
import { outboundFetch } from '../../maker-host/outbound-fetch.desktop.js';
import { clearModelVisibilityMirror, setModelVisibilityMirror } from '../../maker-host/model-visibility-mirror.js';
const sender = (id = 1) => ({ sender: Object.assign(new EventEmitter(), { id }) });
const call = (name: string, ...args: unknown[]) =>
  h.handlers.get(`voice-conversation:${name}`)!(sender(), ...args);
beforeEach(() => {
  h.handlers.clear();
  h.listeners.clear();
  h.trusted.mockReset();
  h.append.mockReset();
  h.warn.mockReset();
  h.queryOne.mockReset();
  h.boundary = false;
  h.gatewayBaseUrl = 'https://gateway.test/v1';
  h.catalog = undefined;
  h.gatewayModels = [];
  h.oauthToken.mockReset().mockReturnValue(null);
  h.oauthRequestToken.mockReset().mockImplementation(async () => h.oauthToken());
  h.readKey.mockReset().mockReturnValue(null);
  setModelVisibilityMirror({});
  vi.mocked(outboundFetch).mockReset();
  let settings = normalizeVoiceInputSettings({});
  registerVoiceConversationIpc({
    createAudioGate: () => undefined,
    getSettings: () => settings,
    updateSettings: (patch) => {
      settings = normalizeVoiceInputSettings({ ...settings, ...patch });
      return settings;
    },
    hasDictation: () => false,
    createProvider: async () => ({
      start: async () => {},
      stop: async () => {},
      appendAudio: h.append,
      flushAudio: async () => {},
      onEvent: () => {},
      onSegment: () => {},
    }),
  });
});
afterEach(async () => {
  configureDesktopRemoteVoiceTransport(null);
  clearModelVisibilityMirror();
  h.trusted.mockReset();
  await call('end', 'call');
  await call('stop-preview', 'preview');
});
const startInput = () => ({
  callId: 'call',
  botId: 'bot',
  sessionId: 'canonical',
  modelId: 'voice-test',
  voice: 'alloy',
});
const start = () => call('start', startInput());

it('only reports a valid realtime-only binding as incompatible with speech at startup', async () => {
  const actual = await vi.importActual<typeof import('../dialogue.js')>('../dialogue.js');
  const binding = {
    role: 'canonical', source: 'bot', hiddenAt: null, archivedAt: null, botStatus: 'active',
    agentKind: 'acp', providerId: 'plugin-engine:test', model: 'chosen',
  };
  for (const [row, code] of [
    [binding, 'VOICE_MODEL_UNAVAILABLE'],
    [{ ...binding, remoteHostId: 'other' }, 'PRECONDITION_FAILED'],
    [{ ...binding, providerId: ' ' }, 'PRECONDITION_FAILED'],
    [{ ...binding, role: 'task' }, 'PRECONDITION_FAILED'],
    [{ ...binding, agentDeviceId: 'other' }, 'VOICE_MODEL_UNAVAILABLE'],
    [{ ...binding, agentDeviceId: 'share:other' }, 'PRECONDITION_FAILED'],
    [{ ...binding, agentKind: 'codex', model: '' }, 'PRECONDITION_FAILED'],
    [null, 'PRECONDITION_FAILED'],
  ] as const) {
    vi.mocked(CompanionCallDialogue).mockImplementationOnce(input => new actual.CompanionCallDialogue(input));
    h.queryOne.mockResolvedValueOnce(row);
    await expect(start()).rejects.toThrow(`[${code}]`);
    if (code === 'VOICE_MODEL_UNAVAILABLE') {
      expect(h.warn).toHaveBeenLastCalledWith('IPC operation failed', {
        operation: 'start', reason: 'call_model_unavailable',
      });
    }
    expect(hasVoiceConversationLease()).toBe(false);
  }
  vi.mocked(CompanionCallDialogue).mockImplementationOnce(input => new actual.CompanionCallDialogue(input));
  h.queryOne.mockRejectedValueOnce(new Error('call_model_unavailable'));
  await expect(start()).rejects.toThrow('[PRECONDITION_FAILED]');
  await expect(start()).resolves.toMatchObject({ callId: 'call' });
});

it('reports a speech turn refused by a realtime-only companion with the model-unavailable code', async () => {
  const actual = await vi.importActual<typeof import('../dialogue.js')>('../dialogue.js');
  const submit = vi.fn(async () => {
    throw new actual.CompanionSpeechUnsupportedError();
  });
  vi.mocked(CompanionCallDialogue).mockImplementationOnce(() => ({
    async start() {},
    async end() {},
    submit,
  }) as never);
  await expect(start()).resolves.toMatchObject({ callId: 'call' });
  await expect(call('submit-turn', 'call', 'u1', '你好', false)).rejects.toThrow('[VOICE_MODEL_UNAVAILABLE]');
  expect(submit).toHaveBeenCalledWith('u1', '你好', false, true);
  expect(hasVoiceConversationLease()).toBe(true);
});

it('opens a usage-only rich reply but excludes failed sampling attempts', async () => {
  await call('set-preference', 'bot', { modelId: 'voice-test', voice: 'alloy' });
  const bridge = getRemoteVoiceCallBridge()!;
  const open = { op: 'open-reply', callId: 'read', botId: 'bot', sessionId: 'canonical', messageId: 'history' };
  const rich = ['```cindy-ui', JSON.stringify({
    version: 1, seq: 1, op: 'create', id: 'reply', kind: 'text', props: { text: 'A saved answer' },
  }), '```'].join('\n');
  const usage = { turnUsageDetails: { totalTokens: 12 }, parentUuid: 'preceding-user-uuid' };
  const row = { content: rich + '\n{"goal_status":"complete","reason":"ok"}', agentMeta: JSON.stringify(usage) };
  h.queryOne.mockResolvedValueOnce({ ...row, agentMeta: JSON.stringify({ ...usage, failedSamplingAttempt: true }) })
    .mockResolvedValueOnce({ ...row, agentMeta: JSON.stringify({ ...usage, parentUuid: 'toolu_child' }) })
    .mockResolvedValueOnce(row);
  const push = vi.fn();
  await expect(bridge.handleInvoke('phone', open, push)).rejects.toThrow();
  await expect(bridge.handleInvoke('phone', open, push)).rejects.toThrow('invalid_reply');
  const speak = vi.spyOn(VoiceConversationService.prototype, 'speak').mockRejectedValueOnce(new Error('mock synthesis'));
  try {
    await expect(bridge.handleInvoke('phone', open, push)).resolves.toEqual({ count: 1 });
    await expect(bridge.handleInvoke('phone', { op: 'read-segment', callId: 'read', index: 0 }, push))
      .rejects.toThrow('mock synthesis');
    expect(speak).toHaveBeenCalledWith('remote:phone', 'read', '0', 'A saved answer');
  } finally {
    speak.mockRestore();
    await bridge.handleInvoke('phone', { op: 'end', callId: 'read' }, push);
  }
  expect(outboundFetch).not.toHaveBeenCalled();
});

it('only opens replies strictly after the session clear boundary', async () => {
  const db = new DatabaseSync(':memory:');
  const bridge = getRemoteVoiceCallBridge()!;
  const open = { op: 'open-reply', callId: 'read', botId: 'bot', sessionId: 'canonical', messageId: 'reply' };
  const desktop = () => call('start-playback', { ...startInput(), messageId: 'reply' });
  const mobile = () => bridge.handleInvoke('phone', open, vi.fn());
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, content TEXT,
                             agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);
      INSERT INTO sessions VALUES ('canonical', NULL);
      INSERT INTO messages VALUES ('canonical', 'reply', 'assistant', 'Visible answer',
                                   '{"turnCompleted":true}', 20, NULL);
    `);
    h.queryOne.mockImplementation((sql: string, params: string[]) => db.prepare(sql).get(...params));
    await call('set-preference', 'bot', { modelId: 'voice-test', voice: 'alloy' });
    for (const boundary of [null, 19]) {
      db.prepare('UPDATE sessions SET cleared_at = ?').run(boundary);
      await expect(desktop()).resolves.toMatchObject({ replyText: 'Visible answer' });
      await call('end', 'call');
      await expect(mobile()).resolves.toEqual({ count: 1 });
      await bridge.handleInvoke('phone', { op: 'end', callId: 'read' }, vi.fn());
    }
    for (const boundary of [20, 21]) {
      db.prepare('UPDATE sessions SET cleared_at = ?').run(boundary);
      await expect(desktop()).rejects.toThrow('Voice conversation is unavailable');
      await expect(mobile()).rejects.toThrow('invalid_reply');
    }
    expect(outboundFetch).not.toHaveBeenCalled();
  } finally {
    h.queryOne.mockReset();
    db.close();
  }
});

it('discards a reply read overlapping hook eligibility or rewrite persistence', async () => {
  await call('set-preference', 'bot', { modelId: 'voice-test', voice: 'alloy' });
  const bridge = getRemoteVoiceCallBridge()!;
  const invoke = (request: Record<string, unknown>) => bridge.handleInvoke('phone', { callId: 'read', ...request }, vi.fn());
  const open = () => invoke({ op: 'open-reply', botId: 'bot', sessionId: 'canonical', messageId: 'history' });
  const read = () => invoke({ op: 'read-segment', index: 0 });
  const speak = vi.spyOn(VoiceConversationService.prototype, 'speak').mockRejectedValue(new Error('mock synthesis'));
  const row = { content: 'Draft', agentMeta: '{"turnCompleted":true}' };
  const eligible = Promise.withResolvers<boolean>();
  const enteredRead = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const hook: AssistantReplyHookDeps = {
    ownerScope: () => 'test-owner', hasHook: () => true,
    isEligible: () => eligible.promise,
    screen: async () => ({ action: 'rewrite', ghostId: 'g', ghostName: 'G', text: 'Final answer' }),
    persistRewrite: async (_session, _client, text) => { row.content = text; },
    applyRenderCard: vi.fn(), broadcastRewritten: vi.fn(), setPending: vi.fn(),
  };
  const runHook = () => runAssistantReplyHook(hook, 'canonical', 'history', 'Draft');
  try {
    const checking = runHook();
    await expect(open()).rejects.toThrow('busy');
    expect(speak).not.toHaveBeenCalled();
    const desktop = () => call('start-playback', { ...startInput(), messageId: 'history' });
    await expect(desktop()).rejects.toThrow();
    expect(outboundFetch).not.toHaveBeenCalled();
    h.queryOne.mockResolvedValueOnce({ ...row, content: 'Earlier answer' });
    await invoke({ op: 'open-reply', botId: 'bot', sessionId: 'canonical', messageId: 'earlier' });
    await expect(read()).rejects.toThrow('mock synthesis');
    expect(speak).toHaveBeenCalledExactlyOnceWith('remote:phone', 'read', '0', 'Earlier answer');
    await invoke({ op: 'end' });
    speak.mockClear();
    eligible.resolve(false);
    await checking;
    h.queryOne.mockImplementationOnce(async () => {
      const snapshot = { ...row };
      enteredRead.resolve();
      await releaseRead.promise;
      return snapshot;
    });
    const stale = open();
    await enteredRead.promise;
    hook.isEligible = async () => true;
    await runHook();
    releaseRead.resolve();
    await expect(stale).rejects.toThrow('busy');
    await expect(read()).rejects.toThrow();
    expect(speak).not.toHaveBeenCalled();

    h.queryOne.mockResolvedValueOnce(row);
    await expect(open()).resolves.toEqual({ count: 1 });
    await expect(read()).rejects.toThrow('mock synthesis');
    expect(speak).toHaveBeenCalledExactlyOnceWith('remote:phone', 'read', '0', 'Final answer');
    await invoke({ op: 'end' });
    h.queryOne.mockResolvedValueOnce(row);
    await expect(desktop()).resolves.toMatchObject({ replyText: 'Final answer' });
    await runHook();
    speak.mockRestore();
    await expect(call('speak', { callId: 'call', requestId: 'next', text: 'Final answer' })).rejects.toThrow();
    expect(outboundFetch).not.toHaveBeenCalled();
  } finally {
    eligible.resolve(false);
    releaseRead.resolve();
    speak.mockRestore();
    await invoke({ op: 'end' });
  }
});

it('cancels only the matching window and realtime catalog request before fetching private voice details', async () => {
  const modelId = 'qwen-audio-3.1-realtime-flash';
  const provider = buildUserProvider({
    id: 'byok', name: 'Bailian',
    runtimes: { codex: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      wireProtocol: 'openai-chat', models: [{ id: modelId, name: modelId, mode: 'realtime' }] } },
  }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  h.catalog = { ...BUNDLED_CATALOG, providers: [provider] };
  h.readKey.mockReturnValue('test-key');
  const route = { providerId: provider.id, modelId, agent: 'codex' };
  const requests: { signal: AbortSignal; complete(): void }[] = [];
  vi.mocked(outboundFetch).mockImplementation((_url, init) => new Promise(resolve => {
    requests.push({ signal: init!.signal!, complete: () => resolve(Response.json({
      output: { voice_list: [{ voice_id: 'needs-details' }] },
    })) });
  }));
  const first = call('realtime-custom-voices', route, 'first');
  expect(requests).toHaveLength(1);
  const second = call('realtime-custom-voices', route, 'second');
  expect(requests[0].signal.aborted).toBe(true);
  requests[0].complete();
  await first;
  await call('cancel-realtime-custom-voices', 'first');
  await h.handlers.get('voice-conversation:cancel-realtime-custom-voices')!(sender(2), 'second');
  expect(requests[1].signal.aborted).toBe(false);
  await call('cancel-realtime-custom-voices', 'second');
  expect(requests[1].signal.aborted).toBe(true);
  requests[1].complete();
  await second;
  expect(outboundFetch).toHaveBeenCalledTimes(2);
});

it('uses the saved OpenRouter OAuth connection without exposing its credential to the renderer', async () => {
  const oauth = providerPresetOAuth('openrouter')!;
  const modelId = 'elevenlabs/eleven-v3';
  const provider = buildUserProvider({
    id: 'xai', name: 'My router', auth: { method: 'oauth', oauth },
    runtimes: { codex: { baseUrl: 'https://openrouter.ai/api/v1',
      models: [{ id: modelId, name: 'Speech', mode: 'audio_speech' }] } },
  });
  h.catalog = { ...BUNDLED_CATALOG, providers: [provider] };
  h.oauthToken.mockReturnValue('fake-saved-oauth-key');
  h.readKey.mockReturnValue('fake-unrelated-api-key');
  const models = await call('models');
  expect(models).toEqual([expect.objectContaining({ providerId: 'custom:xai', id: modelId })]);
  expect(h.oauthToken).toHaveBeenCalledWith('xai', oauth);
  expect(JSON.stringify(models)).not.toContain('fake-saved-oauth-key');
  const selection = { providerId: 'custom:xai', agent: 'codex', modelId, voice: 'sarah' };
  vi.mocked(outboundFetch).mockResolvedValueOnce(new Response(JSON.stringify({ data: [
    { id: modelId, supported_voices: ['sarah'] },
  ] })));
  expect(await call('voices', selection)).toMatchObject({ voices: [{ id: 'sarah' }] });
  await call('start', { ...selection, callId: 'call', botId: 'bot', sessionId: 'canonical' });
  vi.mocked(outboundFetch).mockResolvedValueOnce(new Response(new Uint8Array([1, 0]), {
    headers: { 'Content-Type': 'audio/pcm' },
  }));
  await call('speak', { callId: 'call', requestId: 'oauth-speech', text: 'Hello' });
  expect(vi.mocked(outboundFetch).mock.calls.map(([url]) => String(url))).toEqual([
    'https://openrouter.ai/api/v1/models?output_modalities=speech',
    'https://openrouter.ai/api/v1/audio/speech',
  ]);
  for (const [, init] of vi.mocked(outboundFetch).mock.calls)
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fake-saved-oauth-key');
  expect(h.readKey).not.toHaveBeenCalled();
  expect(h.oauthRequestToken).toHaveBeenCalledWith('xai', oauth);
  h.oauthToken.mockReturnValue(null);
  expect(await call('models')).toEqual([]);
  await expect(call('voices', selection)).rejects.toThrow('Voice conversation is unavailable');
  expect(outboundFetch).toHaveBeenCalledTimes(2);
});

it('waits for display preferences before returning the speech picker catalog', async () => {
  clearModelVisibilityMirror();
  const ready = vi.fn();
  const pending = call('models') as Promise<unknown>;
  void pending.then(ready);
  await Promise.resolve();
  expect(ready).not.toHaveBeenCalled();
  setModelVisibilityMirror({});
  await expect(pending).resolves.toEqual([expect.objectContaining({ id: 'voice-test' })]);
});

it.each(['headers', 'read'] as const)(
  'exposes only a safe timeout code for stalled speech %s',
  async (stage) => {
    vi.useFakeTimers();
    try {
      await start();
      if (stage === 'headers') {
        vi.mocked(outboundFetch).mockImplementation(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new Error('private network detail')),
                { once: true },
              );
            }),
        );
      } else {
        vi.mocked(outboundFetch).mockResolvedValue(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array([1, 2]));
              },
            }),
            { headers: { 'Content-Type': 'audio/pcm' } },
          ),
        );
      }
      const speech = call('speak', { callId: 'call', requestId: 'one', text: 'hello' });
      let pending = speech;
      if (stage === 'read') {
        await speech;
        await call('read-speech', 'call', 'one');
        pending = call('read-speech', 'call', 'one');
      }
      const result = expect(pending).rejects.toThrow(
        '[VOICE_SPEECH_TIMEOUT] Speech response timed out.',
      );
      await vi.advanceTimersByTimeAsync(stage === 'headers' ? 30_000 : 15_000);
      await result;
      expect(outboundFetch).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('keeps untrusted upstream errors generic rather than forwarding their text or claimed timeout code', async () => {
  await start();
  vi.mocked(outboundFetch).mockRejectedValue(
    new Error('[VOICE_SPEECH_TIMEOUT] private upstream detail'),
  );
  await expect(call('speak', { callId: 'call', requestId: 'one', text: 'hello' })).rejects.toThrow(
    '[PRECONDITION_FAILED] Voice conversation is unavailable.',
  );
  expect(h.warn).toHaveBeenCalledWith('IPC operation failed', { operation: 'speak', reason: 'request' });
  expect(JSON.stringify(h.warn.mock.calls)).not.toContain('private upstream detail');
});

it('maps gateway 429 quota refusals on realtime start and preview to VOICE_QUOTA_EXCEEDED without leaking body text', async () => {
  const quotaBody = JSON.stringify({
    error: {
      message: 'Quota exceeded: this request exceeds the available budget. private-key-hint',
      type: 'budget_exceeded',
      param: null,
      code: '429',
    },
  });
  const server = createServer();
  server.on('upgrade', (_req, socket) => {
    const body = Buffer.from(quotaBody, 'utf8');
    socket.write(
      'HTTP/1.1 429 Too Many Requests\r\n' +
        'Content-Type: application/json\r\n' +
        'x-should-retry: false\r\n' +
        `Content-Length: ${body.length}\r\n` +
        'Connection: close\r\n\r\n',
    );
    socket.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener');
  h.gatewayBaseUrl = `http://127.0.0.1:${address.port}/v1`;
  h.gatewayModels = [
    {
      id: 'cindy/realtime',
      name: 'Cindy Realtime',
      mode: 'realtime',
      availability: 'available',
      modalities: { input: ['audio'], output: ['audio'] },
    },
  ];
  try {
    const realtimeSelection = {
      mode: 'realtime',
      providerId: 'xd',
      modelId: 'cindy/realtime',
      protocol: 'openai-realtime',
      voice: 'marin',
      botId: 'bot',
      sessionId: 'canonical',
    };
    await expect(
      call('start', { ...realtimeSelection, callId: 'quota-ipc-call' }),
    ).rejects.toThrow('[VOICE_QUOTA_EXCEEDED] Voice conversation quota exhausted.');
    await expect(
      call('preview', { ...realtimeSelection, previewId: 'quota-ipc-preview', text: 'Hi' }),
    ).rejects.toThrow('[VOICE_QUOTA_EXCEEDED] Voice conversation quota exhausted.');
    const task = { ...realtimeSelection, botId: undefined, sessionId: 'ordinary-task', callId: 'shared-model-ipc-call' };
    const row = { source: 'desktop', status: 'active', hiddenAt: null, remoteHostId: null, orcaRole: null };
    h.queryOne.mockResolvedValueOnce({ ...row, agentDeviceId: 'share:received-model' });
    await expect(call('start', task)).rejects.toThrow('[VOICE_QUOTA_EXCEEDED]');
    h.queryOne.mockResolvedValueOnce({ ...row, agentDeviceId: 'other-device' });
    await expect(call('start', task)).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(h.warn).toHaveBeenCalledWith('IPC operation failed', { operation: 'start', reason: 'invalid_session' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('patches playback without replacing the saved route and validates boolean overrides', async () => {
  const choice = { modelId: 'voice-test', voice: 'alloy', speed: 1.15 };
  const host = getVoiceSettingsHostApi()!;
  const initial = await host.selfPreference('bot-a');
  expect(initial.sources).toEqual({ selection: 'device', sentencePlayback: 'device' });
  await host.setPreference('bot-a', choice, undefined, initial.revision);
  await call('set-preference', 'bot-a', undefined, false);
  await expect(host.setPreference('bot-a', null, null, initial.revision)).rejects.toThrow('VOICE_PREFERENCE_CHANGED');
  expect((await host.selfPreference('bot-a')).sources).toEqual({ selection: 'teammate', sentencePlayback: 'teammate' });
  expect(await call('preference', 'bot-a')).toEqual({
    selection: choice,
    customized: true,
    sentencePlayback: false,
  });
  await expect(call('set-preference', 'bot-a', undefined, 'false')).rejects.toThrow();
  expect(await call('preference', 'bot-a')).toMatchObject({ sentencePlayback: false });
  await call('set-preference', 'bot-a', null, null);
  expect(await call('preference', 'bot-a')).toEqual({
    selection: null,
    customized: false,
    sentencePlayback: true,
  });
  await start();
  await expect(
    call('speak', { callId: 'call', requestId: 'a', text: 'hi', streaming: 'true' }),
  ).rejects.toThrow();
});

it('keeps realtime preferences behind the trusted owner and separate from TTS settings', async () => {
  const provider = buildUserProvider({ id: 'native-api', name: 'OpenAI API', runtimes: { codex: {
    baseUrl: 'https://api.openai.com/v1', models: [{ id: 'gpt-realtime-2', name: 'Realtime', mode: 'realtime' }],
  } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
  h.catalog = { ...BUNDLED_CATALOG, providers: [provider] };
  h.readKey.mockReturnValue('fixture-native-key');
  const selection = { mode: 'realtime', providerId: 'native-api', agent: 'codex', modelId: 'gpt-realtime-2', protocol: 'openai-realtime', voice: 'marin' };
  expect(JSON.stringify(await call('realtime-models'))).not.toContain('fixture-native-key');
  await call('set-realtime-preference', 'buddy', selection);
  expect(await call('preference', 'buddy')).toMatchObject({ selection: null, realtimeSelection: selection });
  await expect(call('set-realtime-preference', 'buddy', { ...selection, modelId: 'unknown' })).rejects.toThrow();
  expect(await call('preference', 'buddy')).toMatchObject({ realtimeSelection: selection });
  h.boundary = true;
  await expect(call('set-realtime-preference', 'buddy', null)).rejects.toThrow();
  h.boundary = false;
  h.trusted.mockImplementationOnce(() => { throw new Error('untrusted'); });
  await expect(call('realtime-models')).rejects.toThrow('untrusted');
  await call('set-realtime-preference', 'buddy', null);
  expect(await call('preference', 'buddy')).not.toHaveProperty('realtimeSelection');
});

it('lists, validates and persists Cindy AI Gateway realtime selections over IPC without leaking keys', async () => {
  h.catalog = {
    ...BUNDLED_CATALOG,
    providers: [
      {
        id: 'xd',
        name: 'Cindy AI',
        audioModels: [],
      } as unknown as Catalog['providers'][number],
    ],
  };
  expect(await call('realtime-models')).toEqual([]);
  const row = (id: string): XdGatewayModelInfo => ({
    id, mode: 'realtime', availability: 'available',
    modalities: { input: ['audio'], output: ['audio'] },
  });
  h.gatewayModels = ['cindy/realtime', 'cindy/realtime-pro'].map(row);
  const aliasOnly = await call('realtime-models');
  expect(aliasOnly).toEqual([
    expect.objectContaining({
      id: 'cindy/realtime',
      providerId: 'xd',
      protocol: 'openai-realtime',
      protocolLocked: true,
    }),
    expect.objectContaining({
      id: 'cindy/realtime-pro',
      providerId: 'xd',
      protocol: 'openai-realtime',
      protocolLocked: true,
    }),
  ]);
  const aliasSelection = {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime',
    protocol: 'openai-realtime',
    voice: 'marin',
  };
  await call('set-realtime-preference', 'buddy', aliasSelection);
  expect(await call('preference', 'buddy')).toMatchObject({
    selection: null,
    realtimeSelection: aliasSelection,
  });
  const proSelection = {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'cindy/realtime-pro',
    protocol: 'openai-realtime',
    voice: 'cedar',
  };
  await call('set-realtime-preference', 'buddy', proSelection);
  expect(await call('preference', 'buddy')).toMatchObject({
    selection: null,
    realtimeSelection: proSelection,
  });

  h.gatewayModels = [row('gpt-realtime-mini')];
  h.realtimeVoiceDefaults = { standard: 'gpt-realtime-mini' };
  const listed = await call('realtime-models');
  expect(listed).toEqual([
    expect.objectContaining({
      id: 'gpt-realtime-mini',
      providerId: 'xd',
      protocol: 'openai-realtime',
      protocolLocked: true,
      recommendedTier: 'standard',
    }),
  ]);
  const tierPref = await call('set-global-realtime-tier', 'pro', { voice: 'cedar', speed: 1.15 });
  expect(tierPref).toMatchObject({
    realtimeTier: 'pro',
    realtimeTierCustomized: true,
    realtimeSelection: null,
    realtimeTierVoicePreferences: { pro: { voice: 'cedar', speed: 1.15 } },
  });
  await expect(call('set-global-realtime-tier', 'invalid')).rejects.toThrow('PRECONDITION_FAILED');
  await expect(call('set-global-realtime-tier', 'pro', { speed: 99 })).rejects.toThrow('PRECONDITION_FAILED');
  const resetTier = await call('set-global-realtime-tier', null);
  expect(resetTier).toMatchObject({
    realtimeTier: 'standard',
    realtimeTierCustomized: false,
    realtimeSelection: null,
  });
  h.realtimeVoiceDefaults = null;
  expect(JSON.stringify(listed)).not.toContain('test-key');
  const gatewaySelection = {
    mode: 'realtime',
    providerId: 'xd',
    modelId: 'gpt-realtime-mini',
    protocol: 'openai-realtime',
    voice: 'marin',
  };
  await call('set-realtime-preference', 'buddy', gatewaySelection);
  expect(await call('preference', 'buddy')).toMatchObject({
    selection: null,
    realtimeSelection: gatewaySelection,
  });
  await expect(
    call('set-realtime-preference', 'buddy', { ...gatewaySelection, agent: 'codex' }),
  ).rejects.toThrow();
  await expect(
    call('set-realtime-preference', 'buddy', { ...gatewaySelection, protocol: 'qwen-audio-realtime' }),
  ).rejects.toThrow();
  await expect(
    call('realtime-custom-voices', { providerId: 'xd', modelId: 'cindy/realtime' }, 'req-1'),
  ).rejects.toThrow();
});

it.each([NaN, Infinity, '1.2', 0.1, 4.1])('rejects invalid speed %s without replacing the saved preference', async (speed) => {
  const choice = { modelId: 'voice-test', voice: 'alloy', speed: 1.15 };
  await call('set-preference', 'bot', choice);
  await expect(call('set-preference', 'bot', { ...choice, speed })).rejects.toThrow();
  expect(await call('preference', 'bot')).toMatchObject({ selection: choice });
});

it('rejects an untrusted sender before returning models or opening a connection', async () => {
  h.trusted.mockImplementation(() => {
    throw new Error('untrusted frame');
  });
  await expect(call('models')).rejects.toThrow('untrusted frame');
  await expect(start()).rejects.toThrow('untrusted frame');
  for (const name of ['voices', 'realtime-custom-voices', 'cancel-realtime-custom-voices', 'preview', 'read-preview', 'stop-preview', 'start-playback']) {
    await expect(call(name, {})).rejects.toThrow('untrusted frame');
  }
});

it('validates playback-only starts with the same canonical, account and selection boundaries', async () => {
  const input = {
    callId: 'call',
    botId: 'bot',
    sessionId: 'canonical',
    modelId: 'voice-test',
    voice: 'alloy',
  };
  await expect(call('start-playback', { ...input, voice: 'bad\nvoice' })).rejects.toThrow();
  await expect(call('start-playback', { ...input, sessionId: 'not-canonical' })).rejects.toThrow();
  await expect(call('start-playback', { ...input, callId: 'x'.repeat(65) })).rejects.toThrow();
  h.boundary = true;
  await expect(call('start-playback', input)).rejects.toThrow();
  h.boundary = false;
  expect(await call('start-playback', input)).toEqual({ callId: 'call' });
  await expect(call('set-input-muted', 'call', false)).rejects.toThrow();
  expect(outboundFetch).not.toHaveBeenCalled();
});

it('validates preview boundaries before synthesis and cleans up when its sender is destroyed', async () => {
  const input = {
    previewId: 'preview',
    botId: 'bot',
    sessionId: 'canonical',
    modelId: 'voice-test',
    voice: 'alloy',
    text: 'sample',
  };
  await expect(call('preview', { ...input, voice: 'bad\nvoice' })).rejects.toThrow();
  await expect(call('preview', { ...input, text: 'x'.repeat(257) })).rejects.toThrow();
  await expect(call('preview', { ...input, sessionId: 'another-task' })).rejects.toThrow();
  h.boundary = true;
  await expect(call('voices', { modelId: 'voice-test' })).rejects.toThrow();
  await expect(call('preview', input)).rejects.toThrow();
  h.boundary = false;
  expect(outboundFetch).not.toHaveBeenCalled();
  vi.mocked(outboundFetch).mockResolvedValue(
    new Response(new Uint8Array([1, 2]), { headers: { 'Content-Type': 'audio/pcm' } }),
  );
  const event = sender(3);
  await h.handlers.get('voice-conversation:preview')!(event, input);
  expect(h.append).not.toHaveBeenCalled();
  expect(event.sender.emit('destroyed')).toBe(true);
  expect(event.sender.listenerCount('destroyed')).toBe(0);
  await expect(
    h.handlers.get('voice-conversation:read-preview')!(event, 'preview'),
  ).rejects.toThrow();
  await expect(start()).resolves.toEqual({ callId: 'call' });
});

it('reports a held voice lease distinctly and releases it when the owner window reloads', async () => {
  const event = sender();
  const input = await h.handlers.get('voice-conversation:start')!(event, startInput());
  expect(input).toEqual({ callId: 'call' });
  await expect(h.handlers.get('voice-conversation:start')!(sender(2), startInput())).rejects.toThrow(
    '[VOICE_CONVERSATION_BUSY]',
  );
  expect(event.sender.emit('did-navigate')).toBe(true);
  await vi.waitFor(async () => {
    await expect(h.handlers.get('voice-conversation:start')!(sender(2), startInput())).resolves.toEqual({
      callId: 'call',
    });
  });
  await h.handlers.get('voice-conversation:end')!(sender(2), 'call');
});

it('enforces sender ownership and PCM size/alignment on the non-awaitable capture channel', async () => {
  await start();
  const audio = h.listeners.get('voice-conversation:audio')!;
  audio(sender(2), { callId: 'call', pcm: new ArrayBuffer(2) });
  audio(sender(), { callId: 'call', pcm: new ArrayBuffer(16_002) });
  audio(sender(), { callId: 'call', pcm: new ArrayBuffer(3) });
  audio(sender(), { callId: 'call', pcm: 'invalid' });
  expect(h.append).not.toHaveBeenCalled();
  audio(sender(), { callId: 'call', pcm: new ArrayBuffer(1280) });
  expect(h.append).toHaveBeenCalledOnce();
});

it('refuses a start during an account transition, malformed voice parameters and oversized TTS text', async () => {
  h.boundary = true;
  await expect(start()).rejects.toThrow();
  h.boundary = false;
  await expect(
    call('start', {
      callId: 'call',
      botId: 'bot',
      sessionId: 'canonical',
      modelId: 'voice-test',
      voice: '../bad',
    }),
  ).rejects.toThrow();
  await start();
  await expect(
    call('speak', { callId: 'call', requestId: 'x', text: 'x'.repeat(4097) }),
  ).rejects.toThrow();
});

it('saves and resets one companion without overwriting another, and guards settings IPC', async () => {
  const choice = {
    providerId: 'byok',
    agent: 'codex',
    modelId: 'tts',
    voice: 'nova',
    protocol: 'openai',
  };
  await call('set-preference', 'bot-a', choice);
  await call('set-preference', 'bot-b', { ...choice, voice: 'alloy' });
  expect(await call('preference', 'bot-a')).toEqual({
    selection: choice,
    customized: true,
    sentencePlayback: true,
  });
  await call('set-preference', 'bot-a', null);
  expect(await call('preference', 'bot-a')).toEqual({
    selection: null,
    customized: false,
    sentencePlayback: true,
  });
  expect(await call('preference', 'bot-b')).toMatchObject({ selection: { voice: 'alloy' } });
  h.boundary = true;
  await expect(call('preference', 'bot-b')).rejects.toThrow();
  await expect(call('set-preference', 'bot-b', null)).rejects.toThrow();
  h.boundary = false;
  h.trusted.mockImplementation(() => {
    throw new Error('untrusted');
  });
  await expect(call('preference', 'bot-b')).rejects.toThrow('untrusted');
  await expect(call('set-preference', 'bot-b', null)).rejects.toThrow('untrusted');
});

it('validates microphone mute ownership and drops PCM from previous input generations', async () => {
  await start();
  await expect(call('set-input-muted', 'call', 'true')).rejects.toThrow();
  await expect(
    h.handlers.get('voice-conversation:set-input-muted')!(sender(2), 'call', true),
  ).rejects.toThrow();
  expect(await call('set-input-muted', 'call', true)).toEqual({ inputGeneration: 1 });
  h.boundary = true;
  await expect(call('set-input-muted', 'call', false)).rejects.toThrow();
  h.boundary = false;
  expect(await call('set-input-muted', 'call', false)).toEqual({ inputGeneration: 2 });
  const audio = h.listeners.get('voice-conversation:audio')!;
  for (const inputGeneration of [undefined, 0, -1, 0.5, '2', NaN, Infinity])
    audio(sender(), { callId: 'call', inputGeneration, pcm: new ArrayBuffer(2) });
  expect(h.append).not.toHaveBeenCalled();
  audio(sender(), { callId: 'call', inputGeneration: 2, pcm: new ArrayBuffer(2) });
  expect(h.append).toHaveBeenCalledOnce();
  h.trusted.mockImplementation(() => {
    throw new Error('untrusted frame');
  });
  await expect(call('set-input-muted', 'call', true)).rejects.toThrow('untrusted frame');
});

it('validates call sleep ownership, account transitions and trusted senders', async () => {
  await start();
  await expect(call('set-call-sleeping', 'call', 'true')).rejects.toThrow();
  await expect(
    h.handlers.get('voice-conversation:set-call-sleeping')!(sender(2), 'call', true),
  ).rejects.toThrow();
  const slept = (await call('set-call-sleeping', 'call', true)) as {
    inputGeneration: number;
  };
  expect(slept.inputGeneration).toBeGreaterThan(0);
  h.boundary = true;
  await expect(call('set-call-sleeping', 'call', false)).rejects.toThrow();
  h.boundary = false;
  const woke = (await call('set-call-sleeping', 'call', false)) as {
    inputGeneration: number;
  };
  expect(woke.inputGeneration).toBeGreaterThan(slept.inputGeneration);
  h.trusted.mockImplementation(() => {
    throw new Error('untrusted frame');
  });
  await expect(call('set-call-sleeping', 'call', true)).rejects.toThrow('untrusted frame');
});

it('bounds semantic exit IPC to trusted local call/final/generation references', async () => {
  await start();
  expect(await call('classify-exit', 'call', 'unknown-final', 0)).toBe(false);
  for (const generation of [-1, 0.5, '0', NaN, Infinity])
    await expect(call('classify-exit', 'call', '1', generation)).rejects.toThrow();
  await expect(call('classify-exit', 'call', 'x'.repeat(129), 0)).rejects.toThrow();
  await expect(
    h.handlers.get('voice-conversation:classify-exit')!(sender(2), 'call', '1', 0),
  ).rejects.toThrow();
  h.trusted.mockImplementation(() => {
    throw new Error('untrusted frame');
  });
  await expect(call('classify-exit', 'call', '1', 0)).rejects.toThrow('untrusted frame');
});

it.each([
  ...(['voices', 'preview', 'speak'] as const).flatMap(entry =>
    (['refresh-success', 'refresh-failed', 'logout'] as const).map(outcome => ({ entry, outcome }))),
  { entry: 'speak' as const, outcome: 'cancel' as const },
  { entry: 'speak' as const, outcome: 'route-changed' as const },
])('waits for OAuth before voice dispatch: $entry / $outcome', async ({ entry, outcome }) => {
  const oauth = providerPresetOAuth('openrouter')!;
  const modelId = 'elevenlabs/eleven-v3';
  const provider = buildUserProvider({ id: 'voice-router', name: 'Router', auth: { method: 'oauth', oauth },
    runtimes: { codex: { baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: modelId, name: 'Speech', mode: 'audio_speech' }] } },
  });
  h.catalog = { ...BUNDLED_CATALOG, providers: [provider] };
  let now = 1_000_000;
  let blob: string | null = JSON.stringify({ access_token: 'fake-expired-voice', refresh_token: 'fake-refresh', expires_at: now - 1 });
  let entered!: () => void;
  const refreshing = new Promise<void>(resolve => { entered = resolve; });
  let release!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { release = resolve; });
  const refreshFetch = vi.fn<typeof fetch>(async () => { entered(); return response; });
  const runner = createGenericOAuthService({ fetchImpl: refreshFetch });
  runner.configureGenericOAuth({ now: () => now, storage: {
    read: () => blob, readStrict: () => blob, write: (_id, value) => { blob = value; return true; },
    remove: () => { blob = null; return true; },
  } });
  h.oauthToken.mockImplementation(() => runner.readCachedGenericOAuthAccessToken(provider.id, oauth));
  h.oauthRequestToken.mockImplementation(() => runner.readGenericOAuthAccessToken(provider.id, oauth));
  const selection = { providerId: provider.id, agent: 'codex', modelId, voice: 'sarah' };
  vi.mocked(outboundFetch).mockImplementation(async () => entry === 'voices'
    ? new Response(JSON.stringify({ data: [{ id: modelId, supported_voices: ['sarah'] }] }))
    : new Response(new Uint8Array([1, 0]), { headers: { 'content-type': 'audio/pcm' } }));
  expect(await call('models')).toHaveLength(1);
  expect(refreshFetch).not.toHaveBeenCalled();
  if (entry === 'speak') await call('start', { ...selection, callId: 'call', botId: 'bot', sessionId: 'canonical' });
  const pending = Promise.resolve(entry === 'voices' ? call('voices', selection)
    : entry === 'preview' ? call('preview', { ...selection, previewId: 'preview', botId: 'bot', sessionId: 'canonical', text: 'Hello' })
    : call('speak', { callId: 'call', requestId: 'speech-1', text: 'Hello' }))
    .then(value => ({ value, failed: false }), () => ({ failed: true }));
  try {
    expect(await Promise.race([refreshing.then(() => true), pending.then(() => false)])).toBe(true);
    expect(outboundFetch).not.toHaveBeenCalled();
    if (outcome === 'logout') runner.logoutGenericOAuth(provider.id);
    if (outcome === 'cancel') await call('end', 'call');
    if (outcome === 'route-changed') h.catalog = { ...h.catalog!, providers: [] };
    release(outcome === 'refresh-failed' ? new Response('{}', { status: 503 })
      : new Response(JSON.stringify({ access_token: 'fake-fresh-voice', expires_in: 3600 })));
    expect((await pending).failed).toBe(outcome !== 'refresh-success');
    expect(outboundFetch).toHaveBeenCalledTimes(outcome === 'refresh-success' ? 1 : 0);
    if (outcome === 'refresh-success' && entry === 'speak') {
      now += 3_600_000;
      refreshFetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: 'fake-next-voice', expires_in: 3600 })));
      await call('speak', { callId: 'call', requestId: 'speech-2', text: 'Again' });
      expect(refreshFetch).toHaveBeenCalledTimes(2);
      expect(new Headers(vi.mocked(outboundFetch).mock.calls.at(-1)![1]?.headers).get('authorization')).toBe('Bearer fake-next-voice');
    }
    for (const [, init] of vi.mocked(outboundFetch).mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).not.toBe('Bearer fake-expired-voice');
    }
  } finally {
    release(new Response('{}', { status: 503 }));
    await pending;
  }
});

it('routes remote voice calls, typed IPC errors, audio/readSpeech, dictation suspend, and call-command deviceId validation', async () => {
  const eventListeners = new Set<(deviceId: string, payload: unknown) => void>();
  const invoke = vi.fn<DesktopRemoteVoiceTransport['invoke']>(async () => ({
    ok: true,
    result: {
      callId: 'remote-1',
      inputGeneration: 4,
      mode: 'speech',
      protocol: 'openai',
      modelName: 'TTS',
      voice: 'alloy',
      openingGreeting: true,
      playInteractionSound: true,
      submitRetainedText: true,
    },
  }));
  const transport: DesktopRemoteVoiceTransport = {
    invoke,
    subscribeEvent: (listener) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    subscribePushChannel: () => () => {},
  };
  let settings = normalizeVoiceInputSettings({});
  const dictation = registerVoiceConversationIpc({
    createAudioGate: () => undefined,
    getSettings: () => settings,
    updateSettings: (patch) => {
      settings = normalizeVoiceInputSettings({ ...settings, ...patch });
      return settings;
    },
    hasDictation: () => false,
    getRemoteTransport: () => transport,
    createProvider: async () => ({
      start: async () => {},
      stop: async () => {},
      appendAudio: h.append,
      flushAudio: async () => {},
      onEvent: () => {},
      onSegment: () => {},
    }),
  });

  await expect(
    call('start', {
      remote: true,
      deviceId: sharedTaskHostPeer('share-1', 'host-1'),
      callId: 'bad-scope',
      sessionId: 'sess-1',
    }),
  ).rejects.toThrow('[VOICE_UNSUPPORTED_HOST]');

  invoke.mockResolvedValueOnce({
    ok: false,
    error: { code: 'IPC_ERROR', message: 'VOICE_MODEL_UNAVAILABLE' },
  });
  await expect(
    call('start', { remote: true, deviceId: 'mac-studio', callId: 'no-model', sessionId: 'sess-1' }),
  ).rejects.toThrow('[VOICE_MODEL_UNAVAILABLE]');

  invoke.mockResolvedValueOnce({
    ok: false,
    error: { code: 'DEVICE_OFFLINE', message: 'offline' },
  });
  await expect(
    call('start', { remote: true, deviceId: 'mac-studio', callId: 'offline', sessionId: 'sess-1' }),
  ).rejects.toThrow('[VOICE_HOST_OFFLINE]');

  const started = await call('start', {
    remote: true,
    deviceId: 'mac-studio',
    callId: 'remote-1',
    sessionId: 'sess-remote',
    locale: 'zh-CN',
  });
  expect(started).toEqual({
    callId: 'remote-1',
    inputGeneration: 4,
    mode: 'speech',
    openingGreeting: true,
    playInteractionSound: true,
    submitRetainedText: true,
  });

  invoke.mockResolvedValueOnce({ ok: true, result: true });
  await expect(call('submit-turn', 'remote-1', 'retained-1', '恢复保留文字', false)).resolves.toBe(true);
  expect(invoke).toHaveBeenLastCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
    { op: 'submit-turn', callId: 'remote-1', inputId: 'retained-1', text: '恢复保留文字' },
  ]);

  for (const listener of eventListeners) {
    listener('mac-studio', {
      callId: 'remote-1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'seg-1',
        seq: 0,
        pcmBase64: Buffer.from([1, 2, 3, 4]).toString('base64'),
        sampleRate: 22_050,
        done: true,
      },
    });
  }
  expect(h.emit).toHaveBeenCalledWith('voice-conversation:event', {
    callId: 'remote-1',
    inputGeneration: 4,
    event: { type: 'realtime-audio', itemId: 'seg-1', sampleRate: 22_050 },
  });
  const pcmChunk = (await call('read-speech', 'remote-1', 'seg-1')) as {
    pcm: ArrayBuffer;
    done: boolean;
  };
  expect(Array.from(new Uint8Array(pcmChunk.pcm))).toEqual([1, 2, 3, 4]);
  expect(pcmChunk.done).toBe(true);

  invoke.mockResolvedValueOnce({ ok: true, result: { inputGeneration: 5 } });
  expect(dictation.canSuspendForDictation()).toBe(true);
  expect(await dictation.suspendForDictation()).toBe(true);
  invoke.mockResolvedValueOnce({ ok: true, result: { inputGeneration: 6 } });
  await dictation.resumeFromDictation();

  invoke.mockResolvedValue({ ok: true, result: { ok: true } });
  await expect(call('set-call-sleeping', 'remote-1', true)).rejects.toThrow();
  await call('realtime-question', 'remote-1', true);
  await call('interrupt', 'remote-1', { itemId: 'seg-1', playedMs: 120 }, 1);
  await call('finish-utterance', 'remote-1');
  await call('end', 'remote-1');
  expect(invoke).toHaveBeenCalledWith('mac-studio', DL_VOICE_CALL_CHANNEL, [
    { op: 'end', callId: 'remote-1' },
  ]);

  const receivedCommands: unknown[] = [];
  voiceCallCoordinator.configure({
    hostSender: () => 99,
    send: (_sender, channel, payload) => {
      if (channel === 'voice-conversation:call-command') receivedCommands.push(payload);
    },
    onActiveChange: () => {},
    leaseHeld: () => false,
  });
  voiceCallCoordinator.publish(99, { ready: true });
  expect(
    await call('call-command', {
      type: 'start',
      sessionId: 'sess-remote',
      bot: {
        id: '',
        kind: 'session',
        name: 'Remote Task',
        deviceId: 'mac-studio',
        deviceName: 'Dash Mac Studio',
      },
    }),
  ).toEqual({ ok: true });
  expect(receivedCommands.at(-1)).toEqual({
    type: 'start',
    sessionId: 'sess-remote',
    bot: {
      id: '',
      kind: 'session',
      name: 'Remote Task',
      deviceId: 'mac-studio',
      deviceName: 'Dash Mac Studio',
    },
  });
  await expect(
    call('call-command', {
      type: 'start',
      sessionId: 'sess-shared',
      bot: {
        id: '',
        kind: 'session',
        name: 'Shared Task',
        deviceId: sharedTaskHostPeer('share-1', 'host-1'),
      },
    }),
  ).rejects.toThrow('Voice conversation is unavailable');

  expect(await call('call-command', { type: 'resume', sessionId: 'sess-remote', wakeEpoch: 6 })).toEqual({
    ok: false,
  });
  expect(receivedCommands.at(-1)).toEqual({
    type: 'start',
    sessionId: 'sess-remote',
    bot: expect.objectContaining({ name: 'Remote Task' }),
  });
  expect(await call('call-command', { type: 'resume', sessionId: 'sess-remote', wakeEpoch: 7 })).toEqual({
    ok: true,
  });
  expect(receivedCommands.at(-1)).toEqual({ type: 'resume', sessionId: 'sess-remote', wakeEpoch: 7 });
  expect(await call('call-command', { type: 'resume', sessionId: 'sess-remote' })).toEqual({ ok: true });
  expect(receivedCommands.at(-1)).toEqual({ type: 'resume', sessionId: 'sess-remote' });

  const hotwordStart = {
    type: 'start',
    sessionId: 'sess-hot',
    bot: { id: 'buddy', name: 'Buddy' },
  };
  const callsBefore = receivedCommands.length;
  expect(await call('call-command', { ...hotwordStart, wakeEpoch: 6 })).toEqual({ ok: false });
  expect(receivedCommands).toHaveLength(callsBefore);
  voiceCallCoordinator.publish(99, { status: null });
  expect(await call('call-command', { ...hotwordStart, wakeEpoch: 7 })).toEqual({ ok: true });
  expect(receivedCommands.at(-1)).toEqual({ ...hotwordStart, wakeEpoch: 7 });

  const callsBeforeEnd = receivedCommands.length;
  expect(await call('call-command', { type: 'end', sessionId: 'sess-sleeping', wakeEpoch: 6 })).toEqual({
    ok: false,
  });
  expect(receivedCommands).toHaveLength(callsBeforeEnd);
  expect(await call('call-command', { type: 'end', sessionId: 'sess-sleeping', wakeEpoch: 7 })).toEqual({
    ok: true,
  });
  expect(receivedCommands.at(-1)).toEqual({ type: 'end', sessionId: 'sess-sleeping', wakeEpoch: 7 });

  const hotwordCall = {
    callId: 'call-hot',
    sessionId: 'sess-hot',
    botId: 'buddy',
    mode: 'realtime' as const,
    providerId: 'xd',
    modelId: 'realtime',
    voice: 'v',
    protocol: 'openai-realtime' as const,
  };
  await expect(call('start', { ...hotwordCall, wakeEpoch: 6 })).rejects.toThrow('VOICE_WAKE_REVOKED');
  await expect(call('set-call-sleeping', 'call-hot', false, 6)).rejects.toThrow('VOICE_WAKE_REVOKED');

  await expect(call('end', 'call-sleeping', 6)).rejects.toThrow('VOICE_WAKE_REVOKED');
});
