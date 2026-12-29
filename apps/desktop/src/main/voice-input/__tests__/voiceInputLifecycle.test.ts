import { EventEmitter } from 'node:events';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceInputCustomAsrConfig } from '../../../shared/voiceInputCustomAsr.js';
import type { AsrEvent } from '@cindy/voice-input-core';
import { DictationRefiner } from '@cindy/voice-input-core';

const m = vi.hoisted(() => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  const deferred = () => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  };
  const plans: ReturnType<typeof plan>[] = [];
  function plan() { return { connect: deferred(), disposing: deferred(), disposed: deferred(), started: deferred(), flushing: deferred(), flush: Promise.resolve() }; }
  const providers: Provider[] = [];
  class Provider {
    readonly plan = plans.shift()!;
    readonly activeProviderKind = 'litellm-volcengine-sauc-asr';
    listener?: (event: AsrEvent) => void;
    constructor(readonly candidates?: Array<{ kind: string; lastResort?: boolean }>) { providers.push(this); }
    start = vi.fn(async () => { this.plan.started.resolve(); await this.plan.connect.promise; });
    stop = vi.fn(async () => {});
    flushAudio = vi.fn(async () => { this.plan.flushing.resolve(); await this.plan.flush; this.listener?.({ type: 'stable', text: 'spoken', at: 0 }); });
    appendAudio = vi.fn();
    onEvent(callback: (event: AsrEvent) => void) { this.listener = callback; }
    dispose = vi.fn(async () => { this.plan.disposing.resolve(); await this.plan.disposed.promise; });
  }
  return {
    deferred, plan, plans, providers, Provider, owner: 'owner-a', boundary: false, muted: false,
    offlineEnabled: false, offlineAlwaysLocal: false, offlineReady: false, offlineSupported: true, cloud: true, serviceReady: true,
    localEngine: null as null | { warm: ReturnType<typeof vi.fn>; transcribe: ReturnType<typeof vi.fn> },
    warmOffline: vi.fn(async () => {}),
    refinerReadinessGate: null as null | { entered: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> },
    cancelOfflineDownload: vi.fn(), releaseOfflineEngine: vi.fn(),
    settingsUpdated: null as null | ((before: { offlineAsrEnabled: boolean; offlineAsrAlwaysLocal: boolean }, after: { offlineAsrEnabled: boolean; offlineAsrAlwaysLocal: boolean }) => void),
    supportedContextFields: [] as string[],
    outboundFetch: vi.fn(),
    gatewayUrl: 'https://example.invalid',
    gatewayKey: null as string | null,
    standaloneKey: null as string | null,
    providerKey: null as string | null,
    providerUpstream: 'https://relay.example.invalid/v1',
    selectCustomAsr: false,
    customAsr: undefined as VoiceInputCustomAsrConfig | undefined,
    isOverlaySender: false,
    isTrustedTopLevelSender: false,
    assertTrustedApp: vi.fn(),
    setPaused: vi.fn(),
    overlayTarget: null as { processName: string; bundleId?: string } | null,
    overlayContext: null as { selectionBefore: string; selectedText: string; selectionAfter: string } | null,
    voiceConversationLease: false,
    canSuspendVoiceCall: false,
    suspendVoiceCall: vi.fn(async () => true),
    resumeVoiceCall: vi.fn(async () => {}),
    logDebug: vi.fn(),
    logInfo: vi.fn(),
    logWarn: vi.fn(),
    handlers: new Map<string, (...args: any[]) => any>(),
    listeners: new Map<string, (...args: any[]) => any>(),
    restore: vi.fn(async (_id: number | symbol | 'remote-desktop') => {}), unregister: vi.fn(),
    setMuted: vi.fn(async (_value: boolean) => {}),
  };
});
vi.mock('electron', () => ({ app: { isPackaged: true, once: vi.fn(), on: vi.fn(),
  getPreferredSystemLanguages: () => ['en'], getLocale: () => 'en', getSystemLocale: () => 'en' },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => m.handlers.set(name, fn),
    on: (name: string, fn: (...args: any[]) => any) => m.listeners.set(name, fn) },
  shell: {}, systemPreferences: { getMediaAccessStatus: () => 'granted' } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: m.logDebug, info: m.logInfo, warn: m.logWarn }) }));
vi.mock('../../voice-conversation/index.js', () => ({
  registerVoiceConversationIpc: vi.fn(() => ({
    canSuspendForDictation: () => m.canSuspendVoiceCall,
    suspendForDictation: m.suspendVoiceCall,
    resumeFromDictation: m.resumeVoiceCall,
  })),
}));
vi.mock('../../voice-conversation/lease.js', () => ({ hasVoiceConversationLease: () => m.voiceConversationLease }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => m.owner, getPersistedAppSessionMode: () => m.cloud ? 'cloud' : 'local',
  getActiveAppSession: () => ({ dataOwnerId: m.owner }), isAppSessionBoundaryPending: () => m.boundary }));
vi.mock('../../utility-model/resolveAuxiliaryModelChain.js', () => ({ getEffectiveAuxiliaryModelChainSnapshot: () => 'chain' }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ isProviderModelRouteDisabled: () => false,
  isUtilityRouteDisabled: () => false, isUtilityRoutePaymentRequired: () => false, requestUtilityText: vi.fn() }));
vi.mock('../../maker-host/index.js', () => ({ getMaker: vi.fn() }));
vi.mock('../../maker-host/auth-adapters.js', () => ({ desktopCodexAuthAdapter: {
  getState: async () => {
    if (m.refinerReadinessGate) {
      m.refinerReadinessGate.entered.resolve();
      await m.refinerReadinessGate.release.promise;
    }
    return { authenticated: true };
  },
}, readOwnerScopedXdGatewayKey: () => m.gatewayKey }));
vi.mock('../../maker-host/runtime-configs.js', () => ({ claudeUpstreamEndpoint: () => m.gatewayUrl }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyAccountServices: m.cloud }) }));
vi.mock('../../secrets/providerSecretStore.js', () => ({ getProviderSecretStore: () => ({ get: () => m.standaloneKey }), readCustomProviderKey: () => m.providerKey }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: m.outboundFetch }));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({
    providers: [{
      id: 'configured-relay',
      source: 'user',
      auth: { method: 'apiKey' },
      routing: {
        codex: {
          upstream: m.providerUpstream,
          wireProtocol: 'openai-responses',
          authStrategy: 'api-key-header',
        },
      },
    }],
  }),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: m.assertTrustedApp,
  isTrustedTopLevelCindyRendererEvent: () => m.isTrustedTopLevelSender,
}));
vi.mock('../../model-access/gatewayKeyRejection.js', () => ({ reportCindyGatewayKeyRejected: vi.fn() }));
vi.mock('../FallbackAsrProvider.js', async (importOriginal) => {
  const { FallbackAsrProvider } = await importOriginal<typeof import('../FallbackAsrProvider.js')>();
  return {
    FallbackAsrProvider: function (...args: ConstructorParameters<typeof FallbackAsrProvider>) {
      return m.selectCustomAsr ? new FallbackAsrProvider(...args) : new m.Provider(args[0]);
    },
  };
});
vi.mock('../CindyVoiceSessionClient.js', () => ({ CINDY_MANAGED_REFINER_PROVIDER: 'auto',
  CindyVoiceRunContext: class {
    refineRequestBudget() { return 1; }
    supportsRefinementContextField(field: string) { return m.supportedContextFields.includes(field); }
  }, isCindyVoiceServiceReady: () => m.serviceReady }));
vi.mock('../VoiceInputModelSelection.js', () => ({
  getVoiceInputModelSelection: () => ({ asrProvider: m.selectCustomAsr ? 'custom-realtime-asr' : 'litellm-volcengine-sauc-asr', refinerProvider: 'codex-gpt-5.4-mini', refinerProviderChain: ['codex-gpt-5.4-mini'], serviceMode: 'cindy', customAsr: m.customAsr }),
  voiceInputModelSelectionSignature: () => 'fixed', effectiveVoiceInputServiceMode: () => m.cloud ? 'cindy' : 'byok',
  voiceInputAsrChainForServiceMode: () => m.selectCustomAsr
    ? ['custom-realtime-asr', 'litellm-batch'] : ['litellm-volcengine-sauc-asr'],
  getVoiceInputModelSelectionConfigPath: () => 'in-memory', reloadVoiceInputModelSelection: vi.fn(),
  setVoiceInputModelSelection: vi.fn(), validateVoiceInputCustomAsrConfig: vi.fn(),
}));
vi.mock('../VoiceInputDataStore.js', () => ({ registerVoiceInputDataStoreIpc: vi.fn(),
  voiceInputDataStore: { getSettings: () => ({ speakerFilterEnabled: false, offlineAsrEnabled: m.offlineEnabled, offlineAsrAlwaysLocal: m.offlineAlwaysLocal }), updateSettings: vi.fn(), onSettingsUpdated: (callback: typeof m.settingsUpdated) => { m.settingsUpdated = callback; } } }));
vi.mock('../speaker/index.js', () => ({ registerVoiceSpeakerFilterIpc: vi.fn(), getSpeakerFilterService: () => ({ createGate: () => undefined }) }));
vi.mock('../wake-word/index.js', () => ({
  registerWakeWordIpc: vi.fn(),
  getWakeWordService: () => ({ setPaused: m.setPaused, applySettings: vi.fn() }),
}));
vi.mock('../local-asr/index.js', () => ({
  registerVoiceLocalAsrIpc: vi.fn(),
  getLocalAsrService: () => ({
    supported: m.offlineSupported,
    isReady: () => m.offlineSupported && m.offlineReady,
    warm: m.warmOffline,
    cancelDownload: m.cancelOfflineDownload,
    releaseEngine: m.releaseOfflineEngine,
    ...(m.localEngine ? { getEngine: () => m.localEngine } : {}),
  }),
}));
vi.mock('../../windowsTaskbarNative.js', () => ({
  getSystemOutputMuted: async () => m.muted,
  setSystemOutputMuted: async (value: boolean) => { await m.setMuted(value); m.muted = value; },
  muteSystemOutputAndReadPrevious: async () => {
    const wasMuted = m.muted;
    if (!wasMuted) { await m.setMuted(true); m.muted = true; }
    return wasMuted;
  },
}));
vi.mock('../SystemAudioMuteGuard.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../SystemAudioMuteGuard.js')>();
  const guard = new actual.SystemAudioMuteGuard();
  m.restore.mockImplementation(guard.restore.bind(guard));
  return { ...actual, systemAudioMuteGuard: {
    mute: guard.mute.bind(guard), restore: m.restore, restoreAll: guard.restoreAll.bind(guard),
    get hasPendingOrActiveMute() { return guard.hasPendingOrActiveMute; },
  } };
});
vi.mock('../global.js', () => ({ isGlobalVoiceInputOverlaySender: () => m.isOverlaySender,
  registerActiveInlineVoiceInputWebContents: vi.fn(), unregisterActiveInlineVoiceInputWebContents: m.unregister,
  refreshVoiceInputInputMonitoringPermissionSnapshot: async () => ({ ok: true }),
  getVoiceInputInputMonitoringPermissionCachedSnapshot: () => ({ ok: true }),
  getVoiceInputAccessibilityPermissionSnapshot: () => ({ ok: true }),
  getGlobalOverlayPasteTarget: () => m.overlayTarget,
  awaitGlobalOverlayPasteContext: vi.fn(async () => m.overlayContext),
  awaitGlobalOverlayPasteSnapshot: vi.fn(async () => ({ target: m.overlayTarget, context: m.overlayContext })),
  showVoiceInputDictionaryToast: vi.fn(), takeOverlayDictionaryToastAnchor: vi.fn(),
}));
vi.mock('../CodexResponsesTextModelClient.js', () => ({ CodexResponsesTextModelClient: class {}, prewarmCodexResponsesEndpoint: vi.fn() }));
vi.mock('../ElevenLabsScribeProvider.js', () => ({ ElevenLabsScribeProvider: class {} }));
vi.mock('../DictionaryLearningTextModelClient.js', () => ({ DictionaryLearningTextModelClient: class {} }));
vi.mock('../LiteLlmTranscriptionProvider.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../LiteLlmTranscriptionProvider.js')>(),
  LiteLlmTranscriptionProvider: class {},
}));
vi.mock('../LiteLlmTextModelClient.js', () => ({ LiteLlmTextModelClient: class {}, makeRefinerPromptCacheKey: vi.fn(), prewarmLiteLlmRefinerEndpoint: vi.fn() }));
vi.mock('../RealtimeAsrWebSocketProvider.js', () => ({ RealtimeAsrWebSocketProvider: class {},
  invalidatePrewarmedRealtimeAsrWebSocketSession: vi.fn(), prewarmRealtimeAsrWebSocketSession: vi.fn() }));
vi.mock('../VolcengineSaucAsrProvider.js', () => ({ VolcengineSaucAsrProvider: class {} }));
vi.mock('../VoiceInputProviderHealth.js', () => ({ orderVoiceInputProvidersByHealth: (_kind: string, chain: string[]) => chain,
  markVoiceInputProviderSuccess: vi.fn(), markVoiceInputProviderFailure: vi.fn() }));

import { canGlobalVoiceInputOverlayStartDictation, onVoiceInputReadinessChanged, prewarmVoiceInputProvider, registerVoiceInputIpc, transcribeVoiceInputAudioFile } from '../index.js';
import { systemAudioMuteGuard } from '../SystemAudioMuteGuard.js';
import { prewarmLiteLlmRefinerEndpoint } from '../LiteLlmTextModelClient.js';
import { prewarmCodexResponsesEndpoint } from '../CodexResponsesTextModelClient.js';
import { prewarmRealtimeAsrWebSocketSession } from '../RealtimeAsrWebSocketProvider.js';
import { VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE } from '../../../shared/voiceInputErrors.js';

let nextId = 100;
let windows: ReturnType<typeof createWindowEvent>[];
function createWindowEvent() {
  const sender = { id: nextId++, isDestroyed: vi.fn(() => false), send: vi.fn(), once: vi.fn() };
  return { sender };
}
function windowEvent() {
  const event = createWindowEvent();
  windows.push(event);
  return event;
}
const invoke = (name: string, event: ReturnType<typeof windowEvent>, payload?: unknown) => m.handlers.get('voice-input:' + name)!(event, payload);
const start = (event: ReturnType<typeof windowEvent>) => invoke('start', event, { refinementEnabled: false });
function plan() { const p = m.plan(); m.plans.push(p); return p; }
beforeAll(() => registerVoiceInputIpc());
beforeEach(() => {
  vi.useFakeTimers();
  windows = [];
  m.providers.length = 0;
  m.owner = 'owner-a';
  m.boundary = false;
  m.cloud = true;
  m.serviceReady = true;
  m.offlineEnabled = false;
  m.offlineAlwaysLocal = false;
  m.offlineReady = false;
  m.offlineSupported = true;
  m.localEngine = null;
  m.warmOffline.mockClear();
  m.refinerReadinessGate = null;
  m.cancelOfflineDownload.mockClear();
  m.releaseOfflineEngine.mockClear();
  m.supportedContextFields = [];
  m.customAsr = undefined;
  m.selectCustomAsr = false;
  m.gatewayUrl = 'https://example.invalid';
  m.gatewayKey = null;
  m.standaloneKey = null;
  m.outboundFetch.mockReset();
  m.providerKey = null;
  m.providerUpstream = 'https://relay.example.invalid/v1';
  m.isOverlaySender = false;
  m.isTrustedTopLevelSender = false;
  m.assertTrustedApp.mockReset();
  m.setPaused.mockClear();
  m.overlayTarget = null;
  m.overlayContext = null;
  m.voiceConversationLease = false;
  m.canSuspendVoiceCall = false;
  m.suspendVoiceCall.mockClear().mockResolvedValue(true);
  m.resumeVoiceCall.mockClear().mockResolvedValue(undefined);
  m.logDebug.mockClear();
  m.logInfo.mockClear();
  m.logWarn.mockClear();
  m.restore.mockClear();
  m.unregister.mockClear();
});
afterEach(async () => {
  for (const p of [...m.providers.map(provider => provider.plan), ...m.plans]) { p.connect.resolve(); p.disposed.resolve(); }
  for (const event of windows) {
    await invoke('discard-press-prewarm', event);
    await invoke('cancel', event);
  }
  await systemAudioMuteGuard.restoreAll();
  m.plans.length = 0;
  vi.clearAllTimers(); vi.useRealTimers();
});

describe('wake word pause during local dictation capture', () => {
  function captureWindow() {
    const sender = Object.assign(new EventEmitter(), createWindowEvent().sender);
    const event = { sender };
    windows.push(event);
    const capture = (captureId: string, active: boolean) =>
      invoke('set-dictation-capture', event, { captureId, active });
    return { event, sender, capture };
  }

  it('only lets trusted app windows or the trusted top-level overlay change capture state', () => {
    const { event, capture } = captureWindow();
    m.assertTrustedApp.mockImplementationOnce(() => { throw new Error('untrusted app'); });
    expect(() => capture('one', true)).toThrow('untrusted app');
    expect(m.assertTrustedApp).toHaveBeenCalledWith(event);
    m.isOverlaySender = true;
    expect(() => capture('one', true)).toThrow('PERMISSION_DENIED');
    expect(m.setPaused).not.toHaveBeenCalled();
    m.isTrustedTopLevelSender = true;
    capture('one', true);
    m.isTrustedTopLevelSender = false;
    expect(() => capture('one', false)).toThrow('PERMISSION_DENIED');
    expect(m.setPaused).toHaveBeenCalledExactlyOnceWith('dictation', true);
    m.isTrustedTopLevelSender = true;
    capture('one', false);
    expect(m.setPaused).toHaveBeenLastCalledWith('dictation', false);
    expect(m.assertTrustedApp).toHaveBeenCalledOnce();
  });

  it('rejects malformed capture boundaries before changing the pause', () => {
    const { event } = captureWindow();
    for (const payload of [null, [], { active: true }, { captureId: ' ', active: true },
      { captureId: 'x'.repeat(129), active: true }, { captureId: 'a', active: 1 }]) {
      expect(() => invoke('set-dictation-capture', event, payload)).toThrow('INVALID_PARAMS');
    }
    expect(m.setPaused).not.toHaveBeenCalled();
  });

  it('keeps overlapping captures separate by window and ID without suspending manual calls', () => {
    const first = captureWindow();
    const second = captureWindow();
    m.voiceConversationLease = true;
    first.capture('old', true);
    first.capture('old', true);
    first.capture('new', true);
    second.capture('old', true);
    first.capture('old', false);
    first.capture('old', false);
    second.capture('new', false);
    second.capture('old', false);
    expect(m.setPaused).not.toHaveBeenCalledWith('dictation', false);
    expect(first.sender.listenerCount('did-navigate')).toBe(1);
    first.capture('new', false);
    expect(m.setPaused).toHaveBeenLastCalledWith('dictation', false);
    expect(first.sender.listenerCount('did-navigate')).toBe(0);
    expect(m.suspendVoiceCall).not.toHaveBeenCalled();
    expect(m.resumeVoiceCall).not.toHaveBeenCalled();
  });

  it.each(['did-navigate', 'render-process-gone', 'destroyed'])(
    'releases only the affected document on %s', (signal) => {
      const first = captureWindow();
      const second = captureWindow();
      first.capture('a', true);
      first.capture('b', true);
      first.sender.emit('did-navigate-in-page');
      first.sender.emit('did-frame-navigate');
      expect(m.setPaused).toHaveBeenCalledExactlyOnceWith('dictation', true);
      second.capture('a', true);
      first.sender.emit(signal);
      for (const name of ['did-navigate', 'render-process-gone', 'destroyed']) {
        expect(first.sender.listenerCount(name)).toBe(0);
      }
      expect(m.setPaused).not.toHaveBeenCalledWith('dictation', false);
      second.capture('a', false);
      expect(m.setPaused).toHaveBeenLastCalledWith('dictation', false);
    },
  );

  it.each(['capture', 'recognition'])('keeps wake paused when %s ends first', async (endFirst) => {
    const { event, capture } = captureWindow();
    const provider = plan();
    provider.disposed.resolve();
    capture('a', true);
    const starting = start(event);
    await provider.started.promise;
    if (endFirst === 'capture') capture('a', false);
    provider.connect.resolve();
    expect(await starting).toMatchObject({ ok: true });
    if (endFirst === 'recognition') await invoke('cancel', event);
    expect(m.setPaused).not.toHaveBeenCalledWith('dictation', false);
    if (endFirst === 'capture') await invoke('cancel', event);
    else capture('a', false);
    expect(m.setPaused).toHaveBeenLastCalledWith('dictation', false);
  });

  it('keeps wake paused across a pending mute, active mute and a replacement capture', async () => {
    const { event, capture } = captureWindow();
    const gate = m.deferred();
    const entered = m.deferred();
    m.setMuted.mockImplementationOnce(async () => { entered.resolve(); await gate.promise; });
    capture('a', true);
    const muting = invoke('mute-system-audio', event);
    await entered.promise;
    capture('a', false);
    gate.resolve();
    expect(await muting).toEqual({ ok: true });
    capture('b', true);
    expect(await invoke('restore-system-audio', event)).toEqual({ ok: true });
    expect(m.setPaused).not.toHaveBeenCalledWith('dictation', false);
    capture('b', false);
    expect(m.setPaused).toHaveBeenLastCalledWith('dictation', false);
  });
});

describe('registered main dictation lifecycle (#6656)', () => {
  it.each([
    'https://gateway.example.invalid',
    'https://gateway.example.invalid/',
    'https://gateway.example.invalid/v1',
    'https://gateway.example.invalid/v1/audio/transcriptions/',
    'https://GATEWAY.example.invalid:443/v1/audio/transcriptions',
  ])('blocks standalone HTTP ASR at the current gateway (%s)', async (websocketUrl) => {
    const event = windowEvent();
    m.cloud = false;
    m.selectCustomAsr = true;
    m.customAsr = { protocol: 'openai-http-batch', websocketUrl, model: 'whisper-1' };
    m.standaloneKey = 'standalone-test-key';
    m.gatewayKey = 'gateway-test-key';
    m.outboundFetch.mockImplementation(async () => Response.json({ text: 'spoken' }));

    await expect(invoke('test-connection', event)).resolves.toMatchObject({ ok: true });
    expect(m.outboundFetch).toHaveBeenCalledExactlyOnceWith(
      'https://gateway.example.invalid/v1/audio/transcriptions',
      expect.objectContaining({ headers: { Authorization: 'Bearer standalone-test-key' }, redirect: 'error' }),
    );
    m.outboundFetch.mockClear();

    m.gatewayUrl = 'https://gateway.example.invalid/';
    const connection = await invoke('test-connection', event);
    const dictation = await start(event);
    expect(connection).toMatchObject({ ok: false });
    expect(dictation).toMatchObject({ ok: false, error: expect.stringContaining('gateway') });
    expect(m.outboundFetch).not.toHaveBeenCalled();
  });

  it('checks the live gateway again before uploading a recording', async () => {
    const event = windowEvent();
    m.cloud = false;
    m.selectCustomAsr = true;
    m.customAsr = {
      protocol: 'openai-http-batch',
      websocketUrl: 'https://relay.example.invalid/v1',
      model: 'whisper-1',
    };
    m.standaloneKey = 'standalone-test-key';
    m.outboundFetch.mockImplementation(async () => Response.json({ text: 'spoken' }));

    await expect(start(event)).resolves.toMatchObject({ ok: true });
    m.listeners.get('voice-input:audio')!(event, { pcm16k: new ArrayBuffer(320) });
    m.gatewayUrl = 'https://relay.example.invalid/';
    await invoke('stop', event);
    expect(m.outboundFetch).not.toHaveBeenCalled();
    expect(event.sender.send).toHaveBeenCalledWith('voice-input:event', expect.objectContaining({
      type: 'error', message: expect.stringContaining('gateway'),
    }));
  });

  it('keeps a reused provider base path that already has its own version prefix', async () => {
    const event = windowEvent();
    m.cloud = false;
    m.selectCustomAsr = true;
    m.providerUpstream = 'https://open.bigmodel.cn/api/paas/v4';
    m.providerKey = 'provider-test-key';
    m.customAsr = {
      protocol: 'openai-http-batch',
      websocketUrl: '',
      model: 'glm-asr-2512',
      providerId: 'configured-relay',
    };
    m.outboundFetch.mockImplementation(async () => Response.json({ text: 'spoken' }));

    await expect(invoke('test-connection', event)).resolves.toMatchObject({ ok: true });
    expect(m.outboundFetch).toHaveBeenLastCalledWith(
      'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions',
      expect.objectContaining({ headers: { Authorization: 'Bearer provider-test-key' } }),
    );

    m.outboundFetch.mockClear();
    await expect(start(event)).resolves.toMatchObject({ ok: true });
    m.listeners.get('voice-input:audio')!(event, { pcm16k: new ArrayBuffer(320) });
    await invoke('stop', event);
    expect(m.outboundFetch).toHaveBeenCalledExactlyOnceWith(
      'https://open.bigmodel.cn/api/paas/v4/audio/transcriptions',
      expect.objectContaining({ headers: { Authorization: 'Bearer provider-test-key' } }),
    );
  });

  it('uses the gateway credential for built-in HTTP transcription', async () => {
    m.gatewayKey = 'gateway-test-key';
    m.standaloneKey = 'standalone-test-key';
    m.outboundFetch.mockImplementation(async () => Response.json({ text: 'spoken' }));

    await expect(transcribeVoiceInputAudioFile({ bytes: Buffer.from([1, 2]) }))
      .resolves.toMatchObject({ text: 'spoken', provider: 'litellm-batch' });
    expect(m.outboundFetch).toHaveBeenCalledExactlyOnceWith(
      'https://example.invalid/v1/audio/transcriptions',
      expect.objectContaining({ headers: { Authorization: 'Bearer gateway-test-key' } }),
    );
  });

  it('does not share a successful connection probe after the model provider key changes', async () => {
    const event = windowEvent();
    m.cloud = false;
    m.selectCustomAsr = true;
    m.customAsr = {
      protocol: 'openai-http-batch',
      websocketUrl: '',
      model: 'whisper-1',
      providerId: 'configured-relay',
    };
    m.providerKey = 'valid-test-key';
    const started = m.deferred();
    const release = m.deferred();
    const fetchMock = m.outboundFetch.mockImplementation(async (_url: string, options: RequestInit) => {
      if (new Headers(options.headers).get('Authorization') === 'Bearer valid-test-key') {
        started.resolve();
        await release.promise;
        return Response.json({ text: 'test' });
      }
      return new Response(null, { status: 401 });
    });
    const first = invoke('test-connection', event);
    try {
      await Promise.race([
        started.promise,
        first.then(() => { throw new Error('Connection test ended before the configured credential was sent'); }),
      ]);
      const sameCredential = invoke('test-connection', event);
      m.providerKey = 'invalid-test-key';
      const newCredential = invoke('test-connection', event);
      release.resolve();
      await expect(first).resolves.toMatchObject({ ok: true });
      await expect(sameCredential).resolves.toMatchObject({ ok: true });
      await expect(newCredential).resolves.toMatchObject({ ok: false, reason: 'service-error' });
      expect(fetchMock).toHaveBeenCalledOnce();
      await expect(invoke('test-connection', event)).resolves.toMatchObject({
        ok: false,
        reason: 'authentication-failed',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await first;
      fetchMock.mockReset();
    }
  });

  it('rejects a standalone key update while using a model provider', async () => {
    m.customAsr = {
      protocol: 'openai-http-batch',
      websocketUrl: '',
      model: 'whisper-1',
      providerId: 'configured-relay',
    };
    await expect(invoke('model-selection:set', windowEvent(), { customAsrApiKey: 'test-key' }))
      .rejects.toThrow('customAsrApiKey must not be saved when reusing a configured model provider');
  });

  it('serves live start checks only to the trusted top-level voice overlay and current owner', async () => {
    const event = windowEvent();
    m.isTrustedTopLevelSender = true;
    expect(() => invoke('get-overlay-start-checks', event)).toThrow('PERMISSION_DENIED');
    m.isOverlaySender = true;
    m.isTrustedTopLevelSender = false;
    expect(() => invoke('get-overlay-start-checks', event)).toThrow('PERMISSION_DENIED');
    m.isTrustedTopLevelSender = true;
    await invoke('get-readiness', event);
    expect(invoke('get-overlay-start-checks', event)).toMatchObject({
      accessibility: { ok: true },
      readiness: { ok: true, provider: 'litellm-volcengine-sauc-asr' },
    });
    m.owner = 'owner-b';
    expect(invoke('get-overlay-start-checks', event)).toMatchObject({ readiness: null });
  });

  it.each([false, true])('updates the overlay gate after disabling offline recognition with cloud=%s', async (cloud) => {
    m.cloud = cloud;
    m.serviceReady = false;
    m.offlineEnabled = true;
    m.offlineReady = true;
    const event = windowEvent();
    const listener = vi.fn();
    const unsubscribe = onVoiceInputReadinessChanged(listener);
    try {
      expect(await invoke('get-readiness', event)).toMatchObject({ ok: true });
      listener.mockClear();
      m.offlineEnabled = false;
      m.settingsUpdated!({ offlineAsrEnabled: true, offlineAsrAlwaysLocal: false }, { offlineAsrEnabled: false, offlineAsrAlwaysLocal: false });
      expect(await invoke('get-readiness', event)).toMatchObject({ ok: false });
      expect(listener).toHaveBeenCalledWith(cloud);
    } finally {
      unsubscribe();
    }
  });

  it('does not reuse a pending offline check after the local path is disabled', async () => {
    m.cloud = false;
    m.offlineEnabled = true;
    m.offlineReady = true;
    const pending = canGlobalVoiceInputOverlayStartDictation();
    m.offlineEnabled = false;
    m.settingsUpdated!({ offlineAsrEnabled: true, offlineAsrAlwaysLocal: false }, { offlineAsrEnabled: false, offlineAsrAlwaysLocal: false });
    expect(await invoke('get-readiness', windowEvent())).toMatchObject({ ok: false });
    expect(await pending).toBe(false);
  });

  it('cancels the model transfer when offline recognition is switched off', () => {
    m.settingsUpdated!({ offlineAsrEnabled: true, offlineAsrAlwaysLocal: false }, { offlineAsrEnabled: false, offlineAsrAlwaysLocal: false });
    expect(m.cancelOfflineDownload).toHaveBeenCalledOnce();
    expect(m.releaseOfflineEngine).toHaveBeenCalledOnce();
  });
  it('drops a press discarded while its provider chain is resolving', async () => {
    const event = windowEvent();
    const unused = plan();
    unused.connect.resolve();
    unused.disposed.resolve();
    const pressing = invoke('press-prewarm', event, { refinementEnabled: false });
    await invoke('discard-press-prewarm', event);
    await pressing;
    await vi.advanceTimersByTimeAsync(0);
    expect(m.providers).toHaveLength(0);
  });

  it('suppresses a repeated press while the claimed provider is still connecting', async () => {
    const event = windowEvent();
    const first = plan();
    const spare = plan();
    first.disposed.resolve();
    spare.connect.resolve();
    spare.disposed.resolve();
    await invoke('press-prewarm', event, { refinementEnabled: false });
    await first.started.promise;
    const starting = start(event);
    await vi.advanceTimersByTimeAsync(0);
    await invoke('press-prewarm', event, { refinementEnabled: false });
    await vi.advanceTimersByTimeAsync(0);
    first.connect.resolve();
    expect((await starting).ok).toBe(true);
    expect(m.providers).toHaveLength(1);
  });

  it('only opens the latest press configuration when resolutions overlap', async () => {
    const event = windowEvent();
    for (const provider of [plan(), plan()]) {
      provider.connect.resolve();
      provider.disposed.resolve();
    }
    await Promise.all([
      invoke('press-prewarm', event, { refinementEnabled: true }),
      invoke('press-prewarm', event, { refinementEnabled: false }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect((await start(event)).ok).toBe(true);
    expect(m.providers).toHaveLength(1);
  });

  it('claims a prewarmed chain with the ready on-device fallback', async () => {
    m.offlineEnabled = true;
    m.offlineReady = true;
    const warmup = plan();
    warmup.disposed.resolve();
    await prewarmVoiceInputProvider({ pressTriggered: true, refinementEnabled: false });
    await warmup.started.promise;
    expect(m.providers[0]?.candidates?.at(-1)).toMatchObject({ kind: 'local-sherpa-onnx', lastResort: true });

    const event = windowEvent();
    const starting = start(event);
    warmup.connect.resolve();
    expect((await starting).ok).toBe(true);
    expect(m.providers).toHaveLength(1);
  });
  it('runs ready local SenseVoice in parallel with a claimed prewarmed cloud chain', async () => {
    m.offlineEnabled = true;
    m.offlineReady = true;
    m.localEngine = {
      warm: vi.fn(async () => {}),
      transcribe: vi.fn(async () => '本地实时兜底文本'),
    };
    const warmup = plan();
    warmup.disposed.resolve();
    await prewarmVoiceInputProvider({ pressTriggered: true, refinementEnabled: false });
    await warmup.started.promise;
    expect(m.providers[0]?.candidates?.map((candidate) => candidate.kind)).toEqual([
      'litellm-volcengine-sauc-asr',
    ]);

    const event = windowEvent();
    const result = await start(event);
    expect(result.ok).toBe(true);
    expect(m.providers).toHaveLength(1);
    expect(m.localEngine.warm).toHaveBeenCalledOnce();

    warmup.connect.resolve();
    await invoke('cancel', event);
    expect(m.providers[0]?.dispose).toHaveBeenCalledOnce();
  });
  it.each([false, true])('dispatches refinement after delayed flush only when not cancelled (%s)', async cancelled => {
    const refine = vi.spyOn(DictationRefiner.prototype, 'refine').mockResolvedValue({
      accepted: false, sourceSegmentIds: [], basedOnText: 'spoken', elapsedMs: 0,
    });
    const event = windowEvent(); const provider = plan(); const flush = m.deferred();
    provider.connect.resolve(); provider.disposed.resolve(); provider.flush = flush.promise;
    try {
      const run = await invoke('start', event, { refinementEnabled: true });
      expect(run.ok).toBe(true);
      const stopping = invoke('stop', event); await provider.flushing.promise;
      await vi.advanceTimersByTimeAsync(175);
      const cancelling = cancelled ? invoke('cancel', event, { runId: run.runId }) : Promise.resolve();
      flush.resolve(); await stopping; await cancelling;
      expect(refine).toHaveBeenCalledTimes(cancelled ? 0 : 1);
      const latency = m.logInfo.mock.calls.find(([message]) => message === 'latency summary');
      if (cancelled) {
        expect(latency).toBeUndefined();
        const ended = m.logInfo.mock.calls.filter(([key]) => key === 'ended without submission summary');
        expect(ended).toHaveLength(1);
        expect(ended[0][1]).toMatchObject({ outcome: 'cancelled', stopped: true });
      } else {
        expect(latency?.[1]).toMatchObject({ stopToSubmittedMs: 175 });
        expect(m.logInfo.mock.calls.some(([key]) => key === 'ended without submission summary')).toBe(false);
        expect(JSON.stringify(latency?.[1])).not.toContain('spoken');
      }
      expect(m.providers.at(-1)!.dispose).toHaveBeenCalledOnce();
    } finally { flush.resolve(); refine.mockRestore(); }
  });
  it('keeps streaming progress off the desktop IPC and logs only lengths even in debug mode', async () => {
    const finish = m.deferred();
    let push: ((text: string) => void) | undefined;
    const refine = vi.spyOn(DictationRefiner.prototype, 'refine').mockImplementation(async input => {
      push = input.onPartial;
      await finish.promise;
      return {
        accepted: true, sourceSegmentIds: input.segmentIds, basedOnText: input.text,
        refinedText: 'Polished private phrase', elapsedMs: 245,
      };
    });
    const event = windowEvent();
    const provider = plan();
    provider.connect.resolve();
    provider.disposed.resolve();
    try {
      await invoke('start', event, { refinementEnabled: true });
      const asr = m.providers.at(-1)!;
      asr.listener?.({ type: 'connected', at: Date.now() });
      await vi.advanceTimersByTimeAsync(25);
      asr.listener?.({ type: 'connected', at: Date.now() });
      await invoke('stop', event);
      expect(push).toBeDefined();
      for (const partial of ['P', 'Polished', 'Polished private']) push!(partial);
      await vi.advanceTimersByTimeAsync(245);
      finish.resolve();
      await vi.advanceTimersByTimeAsync(0);
      const sent = event.sender.send.mock.calls.map(([, message]) => message.type);
      expect(sent).toContain('refined');
      expect(sent).not.toContain('refinement-preview');
      const meta = m.logInfo.mock.calls.find(([k]) => k === 'latency summary')?.[1];
      expect(meta).toMatchObject({ asrConnectionCount: 2, pressPrewarmed: false });
      expect(meta.firstAsrConnectedMs).toBeLessThan(meta.asrConnectedMs);
      expect(m.logInfo.mock.calls.find(([k]) => k === 'refinement latency summary')?.[1])
        .toMatchObject({ submittedToRefineMs: 245, outcome: 'accepted' });
      expect(JSON.stringify(m.logDebug.mock.calls)).not.toMatch(/spoken|Polished private/);
    } finally { finish.resolve(); refine.mockRestore(); }
  });
  it('classifies idle refinement timeouts without exposing the original failure', async () => {
    const refine = vi.spyOn(DictationRefiner.prototype, 'refine').mockRejectedValue(
      new Error('Refinement stopped producing text'),
    );
    const event = windowEvent();
    const provider = plan();
    provider.connect.resolve();
    provider.disposed.resolve();
    try {
      await invoke('start', event, { refinementEnabled: true });
      await invoke('stop', event);
      await vi.advanceTimersByTimeAsync(0);
      expect(m.logInfo.mock.calls.find(([k]) => k === 'refinement latency summary')?.[1])
        .toMatchObject({ reason: 'timeout', outcome: 'rejected' });
      expect(JSON.stringify(m.logDebug.mock.calls)).not.toContain('Refinement stopped producing text');
    } finally { refine.mockRestore(); }
  });
  it('releases the recording lease and provider when cancellation rejects', async () => {
    const event = windowEvent(); const provider = plan();
    provider.connect.resolve(); provider.disposed.resolve();
    await invoke('mute-system-audio', event, { recordingId: 'cancel-error' });
    await invoke('start', event, { recordingId: 'cancel-error', refinementEnabled: false });
    m.providers.at(-1)!.stop.mockRejectedValueOnce(new Error('ASR stop failed'));
    await expect(invoke('cancel', event)).rejects.toThrow('ASR stop failed');
    expect(m.muted).toBe(false);
    expect(m.providers.at(-1)!.dispose).toHaveBeenCalledOnce();
  });
  it('releases recording leases after a destroyed window encounters an ASR stop error', async () => {
    const event = windowEvent(); const provider = plan();
    provider.connect.resolve(); provider.disposed.resolve();
    await invoke('mute-system-audio', event, { recordingId: 'window-error' });
    await invoke('start', event, { recordingId: 'window-error', refinementEnabled: false });
    m.providers.at(-1)!.stop.mockRejectedValueOnce(new Error('ASR stop failed'));
    event.sender.isDestroyed.mockReturnValue(true);
    event.sender.once.mock.calls.find(([name]) => name === 'destroyed')![1]();
    await vi.waitFor(() => expect(m.muted).toBe(false));
    expect(m.providers.at(-1)!.dispose).toHaveBeenCalledOnce();
  });
  it('returns the original fallback error without duplicate IPC warnings', async () => {
    const event = windowEvent();
    const failure = new Error('SYSTEM_AUDIO_UNAVAILABLE', {
      cause: Object.assign(new Error('private path'), { code: 'ERR_DLOPEN_FAILED' }),
    });
    m.setMuted.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    for (const recordingId of ['load-a', 'load-b']) {
      expect(await invoke('mute-system-audio', event, { recordingId }))
        .toEqual({ ok: false, error: 'SYSTEM_AUDIO_UNAVAILABLE' });
    }
    expect(m.logWarn.mock.calls).toEqual([
      ['Windows host mute failed', { operation: 'hostMute', stage: 'fallback_load', code: 'DLOPEN_FAILED' }],
    ]);
  });
  it('does not log the detailed Windows helper failure a second time at the IPC boundary', async () => {
    const { WindowsMuteError } = await import('../../../../../remote-daemon/src/platform/windowsMute.js');
    m.restore.mockRejectedValueOnce(new WindowsMuteError());
    const result = await invoke('restore-system-audio', windowEvent(), { recordingId: 'restore-fault' });
    expect(result).toEqual({ ok: false, error: 'DESKTOP_HOST_MUTE_UNAVAILABLE' });
    expect(m.logWarn).not.toHaveBeenCalledWith('system audio restore failed', expect.anything());
  });
  it('reports failed scoped restoration and retains the lease for retry', async () => {
    const event = windowEvent();
    await invoke('mute-system-audio', event, { recordingId: 'retry' });
    m.restore.mockRejectedValueOnce(new Error('OS restore failed'));
    expect((await invoke('restore-system-audio', event, { recordingId: 'retry' })).ok).toBe(false);
    expect(m.muted).toBe(true);
    expect((await invoke('restore-system-audio', event, { recordingId: 'retry' })).ok).toBe(true);
    expect(m.muted).toBe(false);
  });
  it('scopes identical renderer recording IDs to distinct sender windows', async () => {
    const first = windowEvent(); const second = windowEvent();
    await invoke('mute-system-audio', first, { recordingId: 'same' });
    await invoke('mute-system-audio', second, { recordingId: 'same' });
    await invoke('restore-system-audio', first, { recordingId: 'same' });
    expect(m.muted).toBe(true);
    await invoke('restore-system-audio', second, { recordingId: 'same' });
    expect(m.muted).toBe(false);
  });
  it('releases a recording lease when provider startup fails', async () => {
    const event = windowEvent(); const provider = plan(); provider.disposed.resolve();
    await invoke('mute-system-audio', event, { recordingId: 'failed-start' });
    const starting = invoke('start', event, { recordingId: 'failed-start', refinementEnabled: false });
    await provider.started.promise; provider.connect.reject(new Error('connection failed'));
    expect((await starting).ok).toBe(false);
    expect(m.muted).toBe(false);
  });

  it.each(['renderer', 'destroyed'])('releases a late mute after failed startup via %s cleanup', async cleanup => {
    const event = windowEvent();
    await invoke('mute-system-audio', event, { recordingId: 'closed-topic' });
    const restoring = m.deferred(); const enteredRestore = m.deferred();
    m.setMuted.mockImplementationOnce(async () => { enteredRestore.resolve(); await restoring.promise; });
    const oldRestore = invoke('restore-system-audio', event, { recordingId: 'closed-topic' });
    await enteredRestore.promise;
    const provider = plan(); provider.disposed.resolve();
    const starting = invoke('start', event, { recordingId: 'failed-main', refinementEnabled: false });
    await provider.started.promise;
    provider.connect.reject(new Error('connection failed'));
    try {
      await vi.waitFor(() => expect(m.restore).toHaveBeenCalledTimes(2));
      const lateMute = invoke('mute-system-audio', event, { recordingId: 'failed-main' });
      restoring.resolve();
      await oldRestore;
      expect((await starting).ok).toBe(false);
      expect((await lateMute).ok).toBe(true);
      expect(m.muted).toBe(true);
      if (cleanup === 'renderer') {
        expect((await invoke('restore-system-audio', event, { recordingId: 'failed-main' })).ok).toBe(true);
      } else {
        event.sender.isDestroyed.mockReturnValue(true);
        event.sender.once.mock.calls.find(([name]) => name === 'destroyed')![1]();
        await vi.waitFor(() => expect(m.muted).toBe(false));
      }
      expect(m.muted).toBe(false);
      expect(systemAudioMuteGuard.hasPendingOrActiveMute).toBe(false);
    } finally { restoring.resolve(); await oldRestore; await starting; }
  });

  it('rejects malformed recording IDs without muting the OS', async () => {
    const event = windowEvent();
    expect((await invoke('mute-system-audio', event, { recordingId: 'x'.repeat(129) })).ok).toBe(false);
    expect(m.muted).toBe(false);
  });
  it('revokes events before a queued cancel while the real controller is flushing stop', async () => {
    const event = windowEvent(); const provider = plan(); const flush = m.deferred();
    provider.connect.resolve(); provider.disposed.resolve(); provider.flush = flush.promise;
    const run = await start(event);
    event.sender.send.mockClear();
    const stopping = invoke('stop', event); await provider.flushing.promise;
    const cancelling = invoke('cancel', event, { runId: run.runId });
    flush.resolve(); await stopping; await cancelling;
    expect(event.sender.send.mock.calls.some(([, message]) => message.type === 'submitted')).toBe(false);
  });

  it('releases a mute owned by a window destroyed before any start', async () => {
    const event = windowEvent();
    await invoke('mute-system-audio', event, { recordingId: 'pending' });
    expect(m.muted).toBe(true);
    event.sender.isDestroyed.mockReturnValue(true);
    event.sender.once.mock.calls.find(([name]) => name === 'destroyed')![1]();
    await vi.waitFor(() => expect(m.muted).toBe(false));
  });
  it('retains the replacement mute while old cancellation is disposing', async () => {
    const event = windowEvent(); const old = plan(); old.connect.resolve();
    await invoke('mute-system-audio', event, { recordingId: 'old' });
    await invoke('start', event, { recordingId: 'old', refinementEnabled: false });
    const cancelling = invoke('cancel', event);
    await old.disposing.promise;
    const next = plan(); next.connect.resolve(); next.disposed.resolve();
    await invoke('mute-system-audio', event, { recordingId: 'next' });
    const replacement = invoke('start', event, { recordingId: 'next', refinementEnabled: false });
    old.disposed.resolve(); await cancelling; await replacement;
    expect(m.muted).toBe(true);
    await invoke('cancel', event);
    expect(m.muted).toBe(false);
  });
  it.each(['owner', 'destroyed', 'boundary'])('rechecks %s after replacement disposal, before allocating another provider', async boundary => {
    const event = windowEvent(); const old = plan(); old.connect.resolve(); await start(event);
    const unused = plan(); unused.connect.resolve(); unused.disposed.resolve();
    const replacement = start(event); await old.disposing.promise;
    if (boundary === 'owner') m.owner = 'owner-b';
    else if (boundary === 'boundary') m.boundary = true;
    else event.sender.isDestroyed.mockReturnValue(true);
    old.disposed.resolve();
    expect((await replacement).ok).toBe(false);
    expect(m.providers).toHaveLength(1);
  });

  it('releases a pending topic provider before replacement, and stale cancel preserves the new audio route and lease', async () => {
    const event = windowEvent(); const old = plan(); const replacement = plan();
    const first = start(event); await old.started.promise;
    const second = start(event);
    old.connect.resolve(); const a = await first;
    await old.disposing.promise;
    expect(m.providers).toHaveLength(1);
    old.disposed.resolve(); await replacement.started.promise;
    replacement.connect.resolve(); const b = await second;
    expect(a.ok && b.ok && a.runId !== b.runId).toBe(true);
    await invoke('cancel', event, { runId: a.runId });
    expect(m.restore).not.toHaveBeenCalled();
    expect(m.providers[1].stop).not.toHaveBeenCalled();
    const chunk = new ArrayBuffer(32);
    m.listeners.get('voice-input:audio')!(event, { pcm16k: chunk });
    expect(m.providers[1].appendAudio).toHaveBeenCalledWith(chunk, undefined);
    expect(m.providers[0].dispose).toHaveBeenCalledOnce();
  });

  it.each(['stop', 'cancel'])('keeps %s provider disposal and audio restoration ahead of a queued replacement', async operation => {
    const event = windowEvent(); const old = plan(); old.connect.resolve(); await start(event);
    const finish = invoke(operation, event); await old.disposing.promise;
    const replacement = plan(); const second = start(event);
    await Promise.resolve(); expect(m.providers).toHaveLength(1);
    old.disposed.resolve(); await replacement.started.promise;
    expect(m.restore).toHaveBeenCalledExactlyOnceWith(event.sender.id);
    replacement.connect.resolve(); await second; await finish;
    expect(m.providers[0].dispose).toHaveBeenCalledOnce();
  });

  it.each(['owner', 'destroyed'])('rejects an invalid queued %s without allocating a provider', async boundary => {
    const event = windowEvent(); const old = plan();
    const first = start(event); await old.started.promise;
    const second = start(event);
    if (boundary === 'owner') m.owner = 'owner-b'; else event.sender.isDestroyed.mockReturnValue(true);
    old.connect.resolve(); old.disposed.resolve(); await first;
    expect((await second).ok).toBe(false);
    expect(m.providers).toHaveLength(1);
  });

  it.each([false, true])('gates overlay activeApp context by managed voice-server capability (%s)', async serverSupportsActiveApp => {
    m.isOverlaySender = true;
    m.overlayTarget = { processName: 'Cursor', bundleId: 'com.todesktop.230313mzl4w4u92' };
    m.supportedContextFields = serverSupportsActiveApp ? ['activeApp'] : [];
    let capturedContext: Record<string, unknown> | undefined;
    const refine = vi.spyOn(DictationRefiner.prototype, 'refine').mockImplementation(async function (this: DictationRefiner) {
      const warmup = this.buildWarmupRequest();
      capturedContext = (warmup.user as { context: Record<string, unknown> }).context;
      return { accepted: false, sourceSegmentIds: [], basedOnText: 'spoken', elapsedMs: 0 };
    });
    const event = windowEvent(); const provider = plan();
    provider.connect.resolve(); provider.disposed.resolve();
    try {
      const run = await invoke('start', event, { refinementEnabled: true });
      expect(run.ok).toBe(true);
      await invoke('stop', event);
      expect(capturedContext).toBeDefined();
      if (serverSupportsActiveApp) {
        expect(capturedContext?.activeApp).toBe('Cursor (code_editor)');
      } else {
        expect(capturedContext).not.toHaveProperty('activeApp');
      }
    } finally {
      refine.mockRestore();
    }
  });

  it('suspends a suspendable local voice call during dictation and rejects when another voice lease is non-suspendable', async () => {
    const event = windowEvent();
    m.voiceConversationLease = true;
    m.canSuspendVoiceCall = false;

    const blocked = await invoke('start', event, { refinementEnabled: false });
    expect(blocked.ok).toBe(false);
    expect(m.providers).toHaveLength(0);
    expect(m.suspendVoiceCall).not.toHaveBeenCalled();

    m.canSuspendVoiceCall = true;
    const p = plan();
    p.connect.resolve();
    p.disposed.resolve();
    const muteRes = await invoke('mute-system-audio', event);
    expect(muteRes).toEqual({ ok: true });
    expect(m.suspendVoiceCall).toHaveBeenCalledTimes(1);

    const started = await invoke('start', event, { refinementEnabled: false });
    expect(started.ok).toBe(true);
    expect(m.suspendVoiceCall).toHaveBeenCalledTimes(2);
    expect(m.providers).toHaveLength(1);

    await invoke('stop', event);
    expect(m.resumeVoiceCall).toHaveBeenCalledTimes(1);
  });

  it('logs a classified safe reason without transcript text when refinement returns no_change', async () => {
    const refine = vi.spyOn(DictationRefiner.prototype, 'refine').mockResolvedValue({
      accepted: false,
      rejectionReason: 'no_change',
      sourceSegmentIds: [],
      basedOnText: 'secret-spoken-phrase',
      elapsedMs: 12,
    });
    const event = windowEvent();
    const p = plan();
    p.connect.resolve();
    p.disposed.resolve();
    try {
      const started = await invoke('start', event, { refinementEnabled: true });
      expect(started.ok).toBe(true);
      await invoke('stop', event);
      const summaryCall = m.logInfo.mock.calls.find(
        ([message]) => message === 'refinement latency summary',
      );
      expect(summaryCall).toBeDefined();
      expect(summaryCall![1]).toMatchObject({
        outcome: 'rejected',
        reason: 'no_change',
        basedOnChars: 'secret-spoken-phrase'.length,
      });
      expect(summaryCall![1]).not.toHaveProperty('refinedChars');
      expect(JSON.stringify(summaryCall![1])).not.toContain('secret-spoken-phrase');
    } finally {
      refine.mockRestore();
    }
  });

  it('warns on ASR stall with sanitized timeline fields only', async () => {
    const event = windowEvent();
    const provider = plan();
    provider.connect.resolve();
    provider.disposed.resolve();
    const started = await invoke('start', event, { refinementEnabled: false });
    expect(started.ok).toBe(true);
    const asr = m.providers.at(-1)!;
    asr.listener?.({ type: 'partial', text: 'secret spoken phrase', at: Date.now() });
    const audio = m.listeners.get('voice-input:audio')!;
    const voiced = new Int16Array(640).fill(1_000).buffer;
    for (let i = 0; i < 50; i += 1) {
      audio(event, {
        pcm16k: voiced,
        trace: {
          capturedAt: Date.now(),
          convertedAt: Date.now(),
          chunkIndex: i,
          sampleRate: 16_000,
          durationMs: 40,
        },
      });
    }
    await vi.advanceTimersByTimeAsync(5_000);
    const stallCall = m.logWarn.mock.calls.find(([message]) => message === 'asr stall warning');
    expect(stallCall).toBeDefined();
    expect(stallCall![1]).toEqual({
      type: 'asr_stall_warning',
      runId: started.runId,
      at: expect.any(Number),
      audioMsSinceLastSignal: 2_000,
      voicedAudioMsSinceLastSignal: 2_000,
      wallMsSinceLastSignal: expect.any(Number),
      everSawSignal: true,
    });
    expect(Object.keys(stallCall![1] as Record<string, unknown>).sort()).toEqual([
      'at',
      'audioMsSinceLastSignal',
      'everSawSignal',
      'runId',
      'type',
      'voicedAudioMsSinceLastSignal',
      'wallMsSinceLastSignal',
    ]);
    expect(JSON.stringify(stallCall![1])).not.toContain('secret spoken phrase');
    expect(m.logDebug).toHaveBeenCalledWith(
      'timeline',
      expect.objectContaining({ type: 'asr_stall_warning' }),
    );
    await invoke('cancel', event);
  });

  it('warns on ASR recovery failure with a controlled reason instead of the raw error', async () => {
    const event = windowEvent();
    const provider = plan();
    provider.connect.resolve();
    provider.disposed.resolve();
    const started = await invoke('start', event, { refinementEnabled: false });
    expect(started.ok).toBe(true);
    const asr = Object.assign(m.providers.at(-1)!, {
      recover: vi.fn(async () => {
        throw new Error('raw upstream socket error at https://relay.example.invalid');
      }),
    });
    asr.listener?.({ type: 'disconnected', at: Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    const attemptedCall = m.logWarn.mock.calls.find(([message]) => message === 'asr recovery attempted');
    expect(attemptedCall?.[1]).toMatchObject({
      type: 'asr_recovery_attempted',
      runId: started.runId,
      trigger: 'disconnected',
      attempt: 1,
      audioMsSinceLastSignal: 0,
      voicedAudioMsSinceLastSignal: 0,
      everSawSignal: false,
    });
    const failedCall = m.logWarn.mock.calls.find(([message]) => message === 'asr recovery failed');
    expect(failedCall?.[1]).toEqual({
      type: 'asr_recovery_failed',
      runId: started.runId,
      at: expect.any(Number),
      elapsedMs: expect.any(Number),
      reason: 'error',
    });
    expect(JSON.stringify(m.logWarn.mock.calls)).not.toContain('raw upstream socket error');
    await invoke('cancel', event);
  });
});

describe('dictation that must stay on this computer', () => {
  beforeEach(() => {
    m.offlineEnabled = true;
    m.offlineAlwaysLocal = true;
    vi.mocked(prewarmLiteLlmRefinerEndpoint).mockClear();
    vi.mocked(prewarmCodexResponsesEndpoint).mockClear();
    vi.mocked(prewarmRealtimeAsrWebSocketSession).mockClear();
  });

  it.each([true, false])('refuses to start without the local model (cloud=%s)', async (cloud) => {
    m.cloud = cloud;
    m.selectCustomAsr = !cloud;
    m.customAsr = cloud ? undefined : { protocol: 'openai-http-batch', websocketUrl: 'https://relay.example.invalid/v1', model: 'whisper-1' };
    m.standaloneKey = 'standalone-test-key';
    const event = windowEvent();
    plan().connect.resolve();

    await expect(invoke('start', event, { refinementEnabled: cloud })).resolves.toEqual({
      ok: false,
      error: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE,
      authErrorReason: undefined,
    });
    m.listeners.get('voice-input:audio')!(event, { pcm16k: new ArrayBuffer(320) });
    await invoke('stop', event);
    expect(m.providers).toHaveLength(0);
    expect(m.outboundFetch).not.toHaveBeenCalled();
    await expect(invoke('get-readiness', event)).resolves.toMatchObject({
      ok: false, provider: 'local-sherpa-onnx', failureReason: 'local-asr-model-unavailable',
    });
  });

  it.each([true, false])('opens no connection ahead of dictation without the local model (cloud=%s)', async (cloud) => {
    m.cloud = cloud;
    const event = windowEvent();
    plan().connect.resolve();
    await invoke('prewarm', event, { refinementEnabled: true });
    await invoke('press-prewarm', event, { refinementEnabled: true });
    await prewarmVoiceInputProvider({ pressTriggered: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(m.providers).toHaveLength(0);
    expect(prewarmLiteLlmRefinerEndpoint).not.toHaveBeenCalled();
    expect(prewarmCodexResponsesEndpoint).not.toHaveBeenCalled();
    expect(prewarmRealtimeAsrWebSocketSession).not.toHaveBeenCalled();
  });

  it('stops before connecting when the model disappears after a ready check', async () => {
    m.offlineReady = true;
    const event = windowEvent();
    await expect(invoke('get-readiness', event)).resolves.toMatchObject({ ok: true });
    m.offlineReady = false;
    plan().connect.resolve();
    await expect(start(event)).resolves.toMatchObject({ ok: false, error: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE });
    expect(m.providers).toHaveLength(0);
  });

  it('explains a model that disappears during dictation and keeps the audio local', async () => {
    m.offlineReady = true;
    const event = windowEvent();
    const local = plan();
    local.connect.resolve();
    local.disposed.resolve();
    await expect(start(event)).resolves.toMatchObject({ ok: true });
    expect(m.providers).toHaveLength(1);
    expect(m.providers[0].candidates?.map(({ kind }) => kind)).toEqual(['local-sherpa-onnx']);
    m.offlineReady = false;
    m.providers[0].flushAudio.mockRejectedValueOnce(new Error('The offline voice model is not downloaded yet.'));
    await invoke('stop', event);
    expect(event.sender.send).toHaveBeenCalledWith('voice-input:event', expect.objectContaining({
      type: 'error', message: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE,
    }));
    expect(m.providers).toHaveLength(1);
  });

  it('keeps the original error when the local model is ready', async () => {
    m.offlineReady = true;
    const event = windowEvent();
    const local = plan();
    local.connect.resolve();
    local.disposed.resolve();
    await expect(start(event)).resolves.toMatchObject({ ok: true });
    m.providers[0].flushAudio.mockRejectedValueOnce(new Error('local recognizer crashed'));
    await invoke('stop', event);
    expect(event.sender.send).toHaveBeenCalledWith('voice-input:event', expect.objectContaining({
      type: 'error', message: 'local recognizer crashed',
    }));
  });

  it('drops a cloud connection opened before the setting was switched on', async () => {
    m.offlineAlwaysLocal = false;
    const event = windowEvent();
    const warmup = plan();
    warmup.connect.resolve();
    warmup.disposed.resolve();
    await invoke('press-prewarm', event, { refinementEnabled: false });
    await warmup.started.promise;
    m.offlineAlwaysLocal = true;
    m.settingsUpdated!({ offlineAsrEnabled: true, offlineAsrAlwaysLocal: false }, { offlineAsrEnabled: true, offlineAsrAlwaysLocal: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(m.providers[0].dispose).toHaveBeenCalledOnce();
  });

  it('does not open a cloud connection when the setting is switched on while a press resolves', async () => {
    m.offlineAlwaysLocal = false;
    plan().connect.resolve();
    const pressing = invoke('press-prewarm', windowEvent(), { refinementEnabled: false });
    m.offlineAlwaysLocal = true;
    await pressing;
    await vi.advanceTimersByTimeAsync(0);
    expect(m.providers).toHaveLength(0);
  });

  it('uses only this computer while the model is ready', async () => {
    m.offlineReady = true;
    m.warmOffline = vi.fn(async () => {});
    const event = windowEvent();
    const local = plan();
    local.connect.resolve();
    local.disposed.resolve();
    await prewarmVoiceInputProvider({ pressTriggered: true });
    expect(m.warmOffline).toHaveBeenCalledOnce();
    expect(m.providers).toHaveLength(0);
    await expect(start(event)).resolves.toMatchObject({ ok: true });
    expect(m.providers[0].candidates?.map(({ kind }) => kind)).toEqual(['local-sherpa-onnx']);
  });

  it('keeps the cloud candidate in fallback mode while the local model is ready', async () => {
    m.offlineAlwaysLocal = false;
    m.offlineReady = true;
    const cloud = plan();
    cloud.connect.resolve();
    cloud.disposed.resolve();
    await expect(start(windowEvent())).resolves.toMatchObject({ ok: true });
    expect(m.providers[0].candidates?.map(({ kind }) => kind)).toEqual([
      'litellm-volcengine-sauc-asr',
      'local-sherpa-onnx',
    ]);
  });

  it.each([
    ['off', false, false],
    ['fallback', true, true],
  ] as const)('stops if %s changes to always-local while providers are preparing', async (_name, offlineEnabled, offlineReady) => {
    m.cloud = false;
    m.gatewayKey = 'gateway-test-key';
    m.offlineEnabled = offlineEnabled;
    m.offlineAlwaysLocal = false;
    m.offlineReady = offlineReady;
    m.refinerReadinessGate = { entered: m.deferred(), release: m.deferred() };
    const pending = invoke('start', windowEvent(), { refinementEnabled: true });
    let entered = false;
    await Promise.race([
      m.refinerReadinessGate.entered.promise.then(() => { entered = true; }),
      pending.then((result: unknown) => {
        if (!entered) throw new Error(`start finished before provider readiness: ${JSON.stringify(result)}`);
        return new Promise<never>(() => {});
      }),
    ]);
    try {
      m.offlineEnabled = true;
      m.offlineAlwaysLocal = true;
      m.offlineReady = true;
      m.settingsUpdated!({ offlineAsrEnabled: offlineEnabled, offlineAsrAlwaysLocal: false }, { offlineAsrEnabled: true, offlineAsrAlwaysLocal: true });
      m.refinerReadinessGate.release.resolve();
      await expect(pending).resolves.toEqual({ ok: false, error: 'Voice input mode changed while starting.' });
      expect(m.providers).toHaveLength(0);
      expect(m.outboundFetch).not.toHaveBeenCalled();
    } finally {
      m.refinerReadinessGate.release.resolve();
    }
  });

  it('stops with the local-model message if providers finish preparing after local-only becomes blocked', async () => {
    m.cloud = false;
    m.gatewayKey = 'gateway-test-key';
    m.offlineEnabled = false;
    m.offlineAlwaysLocal = false;
    m.refinerReadinessGate = { entered: m.deferred(), release: m.deferred() };
    const pending = invoke('start', windowEvent(), { refinementEnabled: true });
    let entered = false;
    await Promise.race([
      m.refinerReadinessGate.entered.promise.then(() => { entered = true; }),
      pending.then((result: unknown) => {
        if (!entered) throw new Error(`start finished before provider readiness: ${JSON.stringify(result)}`);
        return new Promise<never>(() => {});
      }),
    ]);
    try {
      m.offlineEnabled = true;
      m.offlineAlwaysLocal = true;
      m.offlineReady = false;
      m.settingsUpdated!({ offlineAsrEnabled: false, offlineAsrAlwaysLocal: false }, { offlineAsrEnabled: true, offlineAsrAlwaysLocal: true });
      m.refinerReadinessGate.release.resolve();
      await expect(pending).resolves.toEqual({ ok: false, error: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE });
      expect(m.providers).toHaveLength(0);
    } finally {
      m.refinerReadinessGate.release.resolve();
    }
  });

  it.each([
    ['only offline recognition is on', () => { m.offlineAlwaysLocal = false; }],
    ['offline recognition is off', () => { m.offlineEnabled = false; }],
    ['this system has no offline recognition', () => { m.offlineSupported = false; }],
  ])('keeps using the voice service when %s', async (_name, configure) => {
    configure();
    const cloud = plan();
    cloud.connect.resolve();
    cloud.disposed.resolve();
    await expect(start(windowEvent())).resolves.toMatchObject({ ok: true });
    expect(m.providers[0].candidates?.map(({ kind }) => kind)).toEqual(['litellm-volcengine-sauc-asr']);
  });
});
