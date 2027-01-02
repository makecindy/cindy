import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  dbClient: null as unknown,
  isNotReady: (error: unknown) => /not ready/i.test(String(error)),
  engineStarts: [] as Array<{ keywordsPath: string; threshold: number }>,
  fedPcm: [] as ArrayBuffer[],
  keywordSources: [] as Array<Array<{ botId: string; phrase: string }>>,
  engineStops: [] as string[],
  engineResets: 0,
  engineSignature: 'sig' as string | null,
  sent: [] as Array<{ channel: string; payload: unknown }>,
  unresolved: [] as string[],
  ensure: null as
    | null
    | ((
        botId: string,
      ) => Promise<{ ok: true; sessionId: string } | { ok: false; errorCode: string }>),
  sendResults: [] as boolean[],
  detected: null as ((label: string) => void) | null,
  focus: vi.fn(),
  mainWindow: null as {
    isDestroyed?: () => boolean;
    webContents: {
      isDestroyed?: () => boolean;
      isLoading?: () => boolean;
      send?: (channel: string, payload: unknown) => void;
      once?: (event: string, listener: () => void) => void;
      removeListener?: (event: string) => void;
    };
  } | null,
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  engineStartError: null as Error | null,
  shadowed: new Set<string>(),
  conversationLease: false,
  conversationSleeping: false,
  prepare: vi.fn(),
}));

vi.mock('../../../logger.js', () => ({
  createLogger: () => ({
    info: m.logInfo,
    warn: m.logWarn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));
vi.mock('drizzle-orm', () => ({ asc: (value: unknown) => value }));
vi.mock('../../../localDb/client/current.js', () => ({
  tryGetDbClient: () => m.dbClient,
  isDbClientNotReadyError: (error: unknown) => m.isNotReady(error),
}));
vi.mock('../../../localDb/schema.js', () => ({
  botProfiles: {
    id: 'id',
    displayName: 'displayName',
    avatar: 'avatar',
    avatarColor: 'avatarColor',
    status: 'status',
    hiddenAt: 'hiddenAt',
    canonicalSessionId: 'canonicalSessionId',
    createdAt: 'createdAt',
  },
}));
vi.mock('../../../deepLink.js', () => ({
  focusMainWindow: (...args: unknown[]) => m.focus(...args),
  getDeepLinkMainWindow: () => m.mainWindow,
  sendMainWindowMessage: (channel: string, payload: unknown) => {
    if (m.mainWindow?.webContents.isLoading?.()) return false;
    const delivered = m.sendResults.length > 0 ? m.sendResults.shift()! : true;
    if (delivered) m.sent.push({ channel, payload });
    return delivered;
  },
}));
vi.mock('../../../maker-ipc/botCanonicalSessionEnsure.js', () => ({
  ensureBotCanonicalSession: (botId: string) =>
    m.ensure ? m.ensure(botId) : Promise.resolve({ ok: true, sessionId: 'session-1' }),
}));
vi.mock('../../../voice-conversation/lease.js', () => ({
  hasVoiceConversationLease: () => m.conversationLease,
  isVoiceConversationSleeping: () => m.conversationSleeping,
}));
vi.mock('../../../companion-cloud/homes.js', () => ({
  companionHomes: {
    isShadowed: (botId: string) => m.shadowed.has(botId),
  },
}));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  isTrustedAppRendererWindow: (win: { trusted?: boolean } | null | undefined) =>
    Boolean(win?.trusted),
}));
vi.mock('../engine.js', () => ({
  WakeWordEngine: class {
    constructor(onDetected: (keyword: string) => void) {
      m.detected = onDetected;
    }
    start(_spec: unknown, keywordsPath: string, threshold: number) {
      m.engineStarts.push({ keywordsPath, threshold });
      if (m.engineStartError) return Promise.reject(m.engineStartError);
      return Promise.resolve();
    }
    signatureOf() {
      return m.engineSignature;
    }
    stop(reason?: string) {
      m.engineStops.push(reason ?? 'stop');
    }
    reset() {
      m.engineResets += 1;
    }
    feed(pcm: ArrayBuffer) {
      m.fedPcm.push(pcm);
    }
  },
}));
vi.mock('../modelCore.js', () => ({
  ensureWakeWordModel: m.prepare,
}));
vi.mock('../keywords.js', () => ({
  loadWakeWordLexicon: () => ({ tokens: new Set(), english: new Map() }),
  buildWakeWordKeywords: (sources: Array<{ botId: string; phrase: string }>) => {
    m.keywordSources.push(sources);
    if (m.unresolved.length > 0) {
      return { lines: [], labels: new Map<string, string>(), unresolved: [...m.unresolved] };
    }
    const labels = new Map<string, string>();
    const lines = sources.map((source) => {
      const label = `wake_${source.botId}`;
      labels.set(label, source.botId);
      return `tokens @${label}`;
    });
    return { lines, labels, unresolved: [] };
  },
}));

import { setHostClientMode } from '../../../host-client-mode.js';
import { getDefaultVoiceInputSettings } from '../../../../shared/voiceInputData';
import { WAKE_WORD_CHANNELS } from '../../../../shared/wakeWordIpc';
import {
  isWakeWordPlatformSupported,
  parseCaptureErrorPayload,
  WakeWordService,
} from '../service.js';
import { BrowserWindow, powerMonitor } from 'electron';

const botRows = [
  {
    id: 'bot-1',
    displayName: '小明',
    avatar: '',
    avatarColor: '',
    status: 'active',
    hiddenAt: null,
    canonicalSessionId: 'session-1',
  },
];

const fakeDbClient = (resolveRows: () => Promise<unknown[]>) => ({
  drizzle: {
    select: () => ({
      from: () => ({
        orderBy: resolveRows,
      }),
    }),
  },
});

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');

describe('WakeWordService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true });
    m.dbClient = null;
    m.engineStarts.length = 0;
    m.fedPcm.length = 0;
    m.keywordSources.length = 0;
    m.engineStops.length = 0;
    m.engineResets = 0;
    m.engineSignature = 'sig';
    m.sent.length = 0;
    m.unresolved.length = 0;
    m.ensure = null;
    m.sendResults.length = 0;
    m.detected = null;
    m.focus.mockClear();
    m.mainWindow = null;
    m.conversationLease = false;
    m.conversationSleeping = false;
    m.logInfo.mockClear();
    m.logWarn.mockClear();
    m.engineStartError = null;
    m.shadowed.clear();
    m.prepare.mockReset().mockResolvedValue({
      encoder: '/model/encoder.onnx',
      decoder: '/model/decoder.onnx',
      joiner: '/model/joiner.onnx',
      tokens: '/model/tokens.txt',
      lexicon: '/model/en.phone',
    });
    powerMonitor.removeAllListeners();
    setHostClientMode(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    if (originalArch) Object.defineProperty(process, 'arch', originalArch);
    setHostClientMode(false);
  });

  it('limits wake word support to platforms with lock-screen events', () => {
    expect(isWakeWordPlatformSupported('darwin', 'arm64')).toBe(true);
    expect(isWakeWordPlatformSupported('darwin', 'x64')).toBe(true);
    expect(isWakeWordPlatformSupported('win32', 'x64')).toBe(true);
    expect(isWakeWordPlatformSupported('linux', 'x64')).toBe(false);
    expect(isWakeWordPlatformSupported('linux', 'arm64')).toBe(false);
  });

  it('leaves the model untouched until enabled on a supported host', async () => {
    m.dbClient = fakeDbClient(async () => botRows);
    const service = new WakeWordService();
    service.applySettings(getDefaultVoiceInputSettings());
    await vi.advanceTimersByTimeAsync(250);
    setHostClientMode(true);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(m.prepare).not.toHaveBeenCalled();
  });

  async function startDownload() {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    let complete!: () => void;
    m.prepare.mockImplementationOnce((_root, _signal, onDownload) => {
      onDownload();
      return new Promise<void>(resolve => { complete = resolve; });
    });
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus()).toMatchObject({ downloading: true, listening: false });
    return { service, settings, complete };
  }

  it.each(['disable', 'account', 'quit'])('cancels model preparation on %s and ignores late completion', async (action) => {
    const { service, settings, complete } = await startDownload();
    if (action === 'disable') service.applySettings(getDefaultVoiceInputSettings());
    if (action === 'account') service.setPaused('account', true);
    if (action === 'quit') service.shutdown();
    expect(m.prepare.mock.calls[0][1].aborted).toBe(true);
    complete();
    await vi.advanceTimersByTimeAsync(250);
    expect(m.engineStarts).toHaveLength(0);
    expect(service.getStatus()).toMatchObject({ downloading: false, listening: false });
    if (action === 'account') {
      service.applySettings(settings, { resumeAccount: true });
      await vi.advanceTimersByTimeAsync(250);
      expect(service.getStatus().listening).toBe(true);
    }
  });

  it('shares a download across refreshes and waits for both unlock and dictation release', async () => {
    const { service, settings, complete } = await startDownload();
    service.setPaused('dictation', true);
    service.setPaused('dictation', false);
    expect(service.getStatus().listening).toBe(false);
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    expect(m.prepare).toHaveBeenCalledTimes(1);
    service.setPaused('screen-lock', true);
    service.setPaused('dictation', true);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(m.engineStarts).toHaveLength(1);
    service.setPaused('screen-lock', false);
    expect(service.getStatus()).toMatchObject({ downloading: false, listening: false });
    service.setPaused('dictation', false);
    expect(service.getStatus().listening).toBe(true);
  });

  it('waits for the database if it becomes unavailable during a download', async () => {
    const { service, settings, complete } = await startDownload();
    m.dbClient = null;
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.getStatus()).toMatchObject({ downloading: false, listening: false });
    expect(m.engineStarts).toHaveLength(0);
    m.dbClient = fakeDbClient(async () => botRows);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(m.prepare).toHaveBeenCalledOnce();
    expect(service.getStatus().listening).toBe(true);
  });

  it('waits for the database client instead of latching no_hotwords', async () => {
    const service = new WakeWordService();
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };

    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus()).toMatchObject({
      enabled: true,
      listening: false,
      phraseCount: 0,
      error: null,
    });
    expect(m.engineStarts).toHaveLength(0);

    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);

    expect(m.engineStarts).toHaveLength(1);
    expect(service.getStatus()).toMatchObject({
      enabled: true,
      listening: true,
      phraseCount: 1,
      error: null,
    });
  });

  it('treats a not-ready database query as pending and resumes listening once it recovers', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus()).toMatchObject({ listening: true, phraseCount: 1 });
    const oldEpoch = service.getStatus().epoch;
    const oldResets = m.engineResets;
    service.authorizeWakeResume(oldEpoch);
    const engineStopsBefore = m.engineStops.length;

    m.dbClient = fakeDbClient(async () => {
      throw new Error('DbClient not ready');
    });
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus()).toMatchObject({ enabled: true, listening: false, error: null });
    expect(m.engineStops.length).toBe(engineStopsBefore);

    m.dbClient = fakeDbClient(async () => botRows);
    await vi.advanceTimersByTimeAsync(2000);

    expect(service.getStatus()).toMatchObject({ enabled: true, listening: true, phraseCount: 1 });
    expect(m.engineStarts).toHaveLength(2);
    expect(m.engineStarts[1]).toEqual(m.engineStarts[0]);
    expect(m.engineStops).toHaveLength(engineStopsBefore);
    expect(m.engineResets).toBe(oldResets + 1);
    const epoch = service.getStatus().epoch;
    expect(epoch).toBeGreaterThan(oldEpoch);
    expect(service.isWakeResumeAuthorized(oldEpoch)).toBe(false);
    service.feed({ pcm: new ArrayBuffer(4), epoch: oldEpoch });
    expect(m.fedPcm).toHaveLength(0);
    service.feed({ pcm: new ArrayBuffer(4), epoch });
    expect(m.fedPcm).toHaveLength(1);
  });

  it('publishes unresolved phrases and zero phrase count before reporting no hotwords', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };

    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus()).toMatchObject({ phraseCount: 1, unresolved: [] });

    m.unresolved.push('bot-1');
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus()).toMatchObject({
      enabled: true,
      listening: false,
      phraseCount: 0,
      unresolved: ['bot-1'],
      error: 'no_hotwords',
    });
  });

  it('keeps the account pause until refreshed settings and targets are loaded', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };

    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().listening).toBe(true);

    service.setPaused('account', true);
    expect(service.getStatus().listening).toBe(false);
    m.sent.length = 0;

    service.applySettings(settings, { resumeAccount: true });
    expect(service.getStatus().listening).toBe(false);
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().listening).toBe(true);
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(true);
  });

  it('marks wake word unsupported in attached host-client mode', async () => {
    setHostClientMode(true);
    const service = new WakeWordService();
    expect(service.getStatus().supported).toBe(false);

    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus()).toMatchObject({
      supported: false,
      enabled: false,
      error: 'unsupported',
    });
    expect(m.engineStarts).toHaveLength(0);
  });

  it('drops a canonical-session detection after capture is paused and resumed', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () =>
      botRows.map((row) => ({ ...row, canonicalSessionId: null })),
    );
    let resolveEnsure: ((value: { ok: true; sessionId: string }) => void) | undefined;
    const ensure = vi.fn(
      () =>
        new Promise<{ ok: true; sessionId: string }>((resolve) => {
          resolveEnsure = resolve;
        }),
    );
    m.ensure = ensure;
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().listening).toBe(true);

    m.detected?.('wake_bot-1');
    expect(ensure).toHaveBeenCalledOnce();
    service.setPaused('screen-lock', true);
    service.setPaused('screen-lock', false);
    resolveEnsure?.({ ok: true, sessionId: 'session-new' });
    await vi.advanceTimersByTimeAsync(0);

    expect(m.focus).not.toHaveBeenCalled();
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);
  });

  it('drops a canonical-session detection when listening is disabled before it resolves', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () =>
      botRows.map((row) => ({ ...row, canonicalSessionId: null })),
    );
    let resolveEnsure: ((value: { ok: true; sessionId: string }) => void) | undefined;
    m.ensure = () =>
      new Promise<{ ok: true; sessionId: string }>((resolve) => {
        resolveEnsure = resolve;
      });
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().listening).toBe(true);

    m.detected?.('wake_bot-1');
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: false });
    await vi.advanceTimersByTimeAsync(250);
    resolveEnsure?.({ ok: true, sessionId: 'session-new' });
    await vi.advanceTimersByTimeAsync(0);

    expect(m.focus).not.toHaveBeenCalled();
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);
  });

  it('blocks hotwords during an active call but allows local detection while that call sleeps', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().listening).toBe(true);

    m.conversationLease = true;
    m.conversationSleeping = false;
    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);

    m.conversationSleeping = true;
    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(true);
  });

  it('cancels the delayed detection retry when capture pauses before the main window is ready', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.sent.length = 0;
    m.sendResults.push(false);

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.focus).toHaveBeenCalledOnce();
    expect(m.sendResults).toHaveLength(0);

    service.setPaused('screen-lock', true);
    await vi.advanceTimersByTimeAsync(250);

    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);
  });

  it('stays paused when the session starts with the screen locked', async () => {
    vi.spyOn(powerMonitor, 'getSystemIdleState').mockReturnValue('locked');
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus()).toMatchObject({ enabled: true, listening: false });
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(false);

    m.sent.length = 0;
    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);

    powerMonitor.emit('unlock-screen');
    expect(service.getStatus().listening).toBe(true);
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(true);
  });

  it.each(['resume', 'unlock-screen'])('keeps overlapping power and dictation pauses when %s arrives first', async (first) => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const epoch = service.getStatus().epoch;
    service.authorizeWakeResume(epoch);
    powerMonitor.emit('lock-screen');
    powerMonitor.emit('suspend');
    service.setPaused('dictation', true);
    m.sent.length = 0;
    powerMonitor.emit(first);
    expect(service.getStatus().listening).toBe(false);
    powerMonitor.emit(first === 'resume' ? 'unlock-screen' : 'resume');
    expect(service.getStatus().listening).toBe(false);
    service.setPaused('dictation', false);
    powerMonitor.emit(first);
    expect(service.getStatus().listening).toBe(true);
    expect(service.getStatus().epoch).toBeGreaterThan(epoch);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(false);
    expect(m.sent.filter((entry) => entry.channel === WAKE_WORD_CHANNELS.capture &&
      (entry.payload as { enabled: boolean }).enabled)).toHaveLength(1);
  });

  it('omits user-configured wake phrases from detection logs', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const phrase = 'hi secret phrase';
    service.applySettings({
      ...getDefaultVoiceInputSettings(),
      wakeWordEnabled: true,
      wakeWordPhrases: { 'bot-1': phrase },
    });
    await vi.advanceTimersByTimeAsync(250);
    m.logInfo.mockClear();

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    const detectedLog = m.logInfo.mock.calls.find(([message]) => message === 'wake word detected');
    expect(detectedLog?.[1]).toMatchObject({ botId: 'bot-1' });
    expect(detectedLog?.[1]).not.toHaveProperty('phrase');
    expect(JSON.stringify(detectedLog?.[1])).not.toContain(phrase);
  });

  it('resets the keyword stream when capture pauses and resumes', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.engineResets = 0;

    service.setPaused('dictation', true);
    expect(m.engineResets).toBe(1);
    service.setPaused('dictation', true);
    expect(m.engineResets).toBe(1);
    service.setPaused('dictation', false);
    expect(m.engineResets).toBe(1);
  });

  it('resolves the active canonical session even when the cached mirror differs', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () =>
      botRows.map((row) => ({ ...row, canonicalSessionId: 'stale-mirror' })),
    );
    const ensure = vi.fn(async () => ({ ok: true as const, sessionId: 'canonical-session' }));
    m.ensure = ensure;
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    expect(ensure).toHaveBeenCalledWith('bot-1');
    const detection = m.sent.find((entry) => entry.channel === WAKE_WORD_CHANNELS.detected);
    expect(detection?.payload).toMatchObject({ sessionId: 'canonical-session' });
  });

  it('broadcasts status to trusted app windows while keeping capture primary-only', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const trustedSend = vi.fn();
    const untrustedSend = vi.fn();
    vi.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([
      { trusted: true, webContents: { send: trustedSend } },
      { trusted: false, webContents: { send: untrustedSend } },
    ] as never);
    m.sent.length = 0;

    service.setPaused('dictation', true);

    expect(trustedSend).toHaveBeenCalledWith(
      WAKE_WORD_CHANNELS.status,
      expect.objectContaining({ listening: false, enabled: true }),
    );
    expect(untrustedSend).not.toHaveBeenCalled();
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === false,
      ),
    ).toBe(true);
  });

  it('excludes paused companions from hotword sources before deduplication', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => [
      { ...botRows[0], id: 'bot-paused', status: 'paused' },
      { ...botRows[0], id: 'bot-active', status: 'active' },
    ]);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(m.keywordSources).toEqual([[{ botId: 'bot-active', phrase: 'hi 小明' }]]);
  });

  it('ignores failures from superseded target refreshes', async () => {
    const service = new WakeWordService();
    let rejectFirst: ((error: Error) => void) | undefined;
    const firstRows = () => new Promise<unknown[]>((_, reject) => { rejectFirst = reject; });
    const secondRows = async () => botRows;
    m.dbClient = fakeDbClient(firstRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    m.dbClient = fakeDbClient(secondRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus()).toMatchObject({ enabled: true, listening: true, error: null });

    rejectFirst?.(new Error('stale query failed'));
    await vi.advanceTimersByTimeAsync(0);

    expect(service.getStatus()).toMatchObject({ enabled: true, listening: true, error: null });
    expect(m.engineStops).not.toContain('engine');
  });

  it('cancels queued refreshes once shutdown starts', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });

    service.shutdown();
    await vi.advanceTimersByTimeAsync(250);

    expect(m.engineStarts).toHaveLength(0);
    expect(service.getStatus().listening).toBe(false);
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(false);
  });

  it('sends a disabled capture command when shutting down an active listener', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const activeEpoch = service.getStatus().epoch;
    m.sent.length = 0;

    service.shutdown();

    expect(m.engineStops).toContain('quit');
    expect(m.sent).toContainEqual({
      channel: WAKE_WORD_CHANNELS.capture,
      payload: { enabled: false, epoch: activeEpoch + 1 },
    });
    expect(service.getStatus().listening).toBe(false);
  });

  it('keeps capture disabled after shutdown when pause reasons change', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.sent.length = 0;

    service.shutdown();
    service.setPaused('dictation', true);
    service.setPaused('dictation', false);

    expect(service.getStatus().listening).toBe(false);
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(false);
  });

  it('replays capture after the loading main window becomes ready', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const listeners = new Map<string, () => void>();
    let loading = true;
    const win = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        isLoading: () => loading,
        once: (event: string, listener: () => void) => {
          listeners.set(event, listener);
        },
        removeListener: (event: string) => {
          listeners.delete(event);
        },
      },
    };
    m.mainWindow = win;
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(listeners.has('did-stop-loading')).toBe(true);
    m.sent.length = 0;
    loading = false;
    listeners.get('did-stop-loading')?.();

    expect(m.sent).toContainEqual({
      channel: WAKE_WORD_CHANNELS.capture,
      payload: { enabled: true, epoch: expect.any(Number) },
    });
  });

  it('delivers capture-stop commands immediately while the main window is loading', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const send = vi.fn();
    const win = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        isLoading: () => true,
        send,
        once: vi.fn(),
        removeListener: vi.fn(),
      },
    };
    m.mainWindow = win;
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.sent.length = 0;

    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: false });

    expect(send).toHaveBeenCalledWith(WAKE_WORD_CHANNELS.capture, {
      enabled: false,
      epoch: service.getStatus().epoch,
    });
  });

  it('delivers wake detections immediately while the main window is loading', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const send = vi.fn();
    const win = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        isLoading: () => true,
        send,
        once: vi.fn(),
        removeListener: vi.fn(),
      },
    };
    m.mainWindow = win;
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.sent.length = 0;

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    expect(send).toHaveBeenCalledWith(WAKE_WORD_CHANNELS.detected, {
      bot: expect.objectContaining({ id: 'bot-1', name: '小明' }),
      sessionId: 'session-1',
      phrase: expect.any(String),
      detectedAt: expect.any(Number),
      epoch: expect.any(Number),
    });
  });

  it('keeps authorization across the call handoff pause and drops it on external revocation', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const epoch = service.getStatus().epoch;

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    service.setPaused('voice-call', true);
    expect(service.getStatus().epoch).toBeGreaterThan(epoch);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(true);

    service.setPaused('voice-call', false);
    await vi.advanceTimersByTimeAsync(250);
    const reactivated = service.getStatus().epoch;
    expect(reactivated).toBeGreaterThan(epoch);
    service.authorizeWakeResume(reactivated);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(false);
    expect(service.isWakeResumeAuthorized(reactivated)).toBe(true);
    expect(service.isWakeResumeAuthorized(reactivated)).toBe(true);

    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: false });
    expect(service.isWakeResumeAuthorized(reactivated)).toBe(false);
  });

  it('keeps wake authorization across a refresh that does not change the hotwords', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const epoch = service.getStatus().epoch;

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(true);

    const resets = m.engineResets;
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().epoch).toBe(epoch);
    expect(m.engineResets).toBe(resets);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(true);

    m.engineSignature = null;
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().epoch).toBeGreaterThan(epoch);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(false);
  });

  it('delivers an in-flight detection across an unchanged hotword refresh', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.sent = [];

    let releaseSession: (value: { ok: true; sessionId: string }) => void = () => {};
    m.ensure = () => new Promise((resolve) => { releaseSession = resolve; });
    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);

    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    releaseSession({ ok: true, sessionId: 'session-1' });
    await vi.advanceTimersByTimeAsync(300);
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(true);
  });

  it('revokes authorization when an external pause is added and only exempts a lone call pause', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const epoch = service.getStatus().epoch;
    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    service.setPaused('voice-call', true);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(true);
    service.setPaused('screen-lock', true);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(false);
    service.setPaused('screen-lock', false);
    expect(service.isWakeResumeAuthorized(epoch)).toBe(false);
  });

  it('excludes cloud-shadowed companions from wake targets', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => [
      { ...botRows[0], id: 'bot-shadow', displayName: '小明' },
      botRows[0],
    ]);
    m.shadowed.add('bot-shadow');
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(m.keywordSources).toHaveLength(1);
    expect(m.keywordSources[0]).toEqual([{ botId: 'bot-1', phrase: expect.any(String) }]);
    expect(service.getStatus()).toMatchObject({ enabled: true, phraseCount: 1, error: null });
  });

  it('drops rendered PCM whose capture epoch is stale', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const capture = m.sent.find(
      (entry) => entry.channel === WAKE_WORD_CHANNELS.capture,
    )?.payload as { enabled: boolean; epoch: number };
    const stalePcm = new ArrayBuffer(4);

    service.setPaused('dictation', true);
    service.setPaused('dictation', false);
    const currentCapture = m.sent
      .filter((entry) => entry.channel === WAKE_WORD_CHANNELS.capture)
      .at(-1)?.payload as { enabled: boolean; epoch: number };

    service.feed({ pcm: stalePcm, epoch: capture.epoch });
    expect(m.fedPcm).toHaveLength(0);
    service.feed({ pcm: stalePcm, epoch: currentCapture.epoch });
    expect(m.fedPcm).toHaveLength(1);
  });

  it('publishes the current capture epoch in the listener status', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const initialCapture = m.sent
      .filter((entry) => entry.channel === WAKE_WORD_CHANNELS.capture)
      .at(-1)?.payload as { enabled: boolean; epoch: number };
    expect(service.getStatus()).toMatchObject({ listening: true, epoch: initialCapture.epoch });

    service.setPaused('dictation', true);
    service.setPaused('dictation', false);
    const resumedCapture = m.sent
      .filter((entry) => entry.channel === WAKE_WORD_CHANNELS.capture)
      .at(-1)?.payload as { enabled: boolean; epoch: number };
    expect(service.getStatus()).toMatchObject({ listening: true, epoch: resumedCapture.epoch });
    expect(resumedCapture.epoch).toBeGreaterThan(initialCapture.epoch);
  });

  it('logs a redacted error chain when canonical-session lookup rejects', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const cause = Object.assign(new Error('socket closed token=secret-value'), {
      code: 'ECONNRESET',
      errno: -54,
    });
    m.ensure = async () => {
      throw new Error('canonical lookup failed at /Volumes/ClientName/private-workspace/sessions.db', {
        cause,
      });
    };
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.logWarn.mockClear();

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    const warning = m.logWarn.mock.calls.find(([message]) => message === 'wake word trigger failed');
    const logged = (warning?.[1] as { error?: string } | undefined)?.error ?? '';
    expect(logged).toContain('canonical lookup failed at <path> <- socket closed');
    expect(logged).toContain('(ECONNRESET) (-54)');
    expect(logged).not.toContain('secret-value');
    expect(logged).not.toContain('/Volumes/ClientName/private-workspace');
    expect(logged).toContain('<path>');
    expect(m.sent).toContainEqual({
      channel: WAKE_WORD_CHANNELS.triggerError,
      payload: { botId: 'bot-1', reason: 'error' },
    });
  });

  it.each([
    'C:\\Client Alpha\\PrivateRepo\\sessions.db',
    'C:\\Client  Alpha\\PrivateRepo\\sessions.db',
    'C:\\Client\u00a0Alpha\\PrivateRepo\\sessions.db',
    '/data/客户甲/私有项目/sessions.db',
    '/data/客户甲  私有项目/sessions.db',
    '\\\\fileserver\\share dir\\sessions.db',
    '\\\\fileserver\\share  dir\\sessions.db',
  ])('masks the complete diagnostic path %s', async (location) => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    m.ensure = async () => {
      throw new Error(`canonical lookup failed at ${location}`);
    };
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.logWarn.mockClear();

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    const warning = m.logWarn.mock.calls.find(([message]) => message === 'wake word trigger failed');
    const logged = (warning?.[1] as { error?: string } | undefined)?.error ?? '';
    expect(logged).toContain('canonical lookup failed at <path>');
    for (const fragment of ['Alpha', 'PrivateRepo', '客户甲', '私有项目', 'share dir', 'sessions.db'])
      expect(logged).not.toContain(fragment);
  });

  it('masks a Windows home path before the username redaction splits it', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    m.ensure = async () => {
      throw new Error('canonical lookup failed at C:\\Users\\Alice\\Client Alpha\\PrivateRepo\\sessions.db');
    };
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.logWarn.mockClear();

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    const warning = m.logWarn.mock.calls.find(([message]) => message === 'wake word trigger failed');
    const logged = (warning?.[1] as { error?: string } | undefined)?.error ?? '';
    expect(logged).toContain('canonical lookup failed at <path>');
    for (const fragment of ['Alice', 'Client Alpha', 'PrivateRepo', 'sessions.db'])
      expect(logged).not.toContain(fragment);
  });

  it('notifies the renderer when a wake target has no canonical session', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    m.ensure = async () => ({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.sent.length = 0;

    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);

    expect(m.focus).not.toHaveBeenCalled();
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);
    expect(m.sent).toContainEqual({
      channel: WAKE_WORD_CHANNELS.triggerError,
      payload: { botId: 'bot-1', reason: 'no_target' },
    });
  });

  async function startPendingLookup() {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };
    const lookup = Promise.withResolvers<Awaited<ReturnType<NonNullable<typeof m.ensure>>>>();
    const ensure = vi.fn(() => lookup.promise);
    m.ensure = ensure;
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    const epoch = service.getStatus().epoch;
    m.detected?.('wake_bot-1');
    expect(ensure).toHaveBeenCalledExactlyOnceWith('bot-1');
    return { service, settings, lookup, epoch };
  }

  it.each(['dictation', 'screen-lock', 'suspend'])(
    'ignores a rejected lookup from before a %s pause even after capture resumes',
    async (reason) => {
      const { service, lookup, epoch } = await startPendingLookup();

      service.setPaused(reason, true);
      service.setPaused(reason, false);
      expect(service.getStatus().listening).toBe(true);
      expect(service.getStatus().epoch).toBeGreaterThan(epoch);
      m.sent.length = 0;
      lookup.reject(new Error('lookup interrupted'));
      await vi.advanceTimersByTimeAsync(0);

      expect(m.sent).toHaveLength(0);
      expect(m.focus).not.toHaveBeenCalled();
      expect(service.isWakeResumeAuthorized(epoch)).toBe(false);
    },
  );

  it.each(['success', 'no_target', 'error'] as const)(
    'ignores an old lookup settling with %s after a new wake is dispatched',
    async (result) => {
      const { service, settings, lookup, epoch: oldEpoch } = await startPendingLookup();

      m.engineSignature = null;
      service.applySettings({ ...settings, wakeWordPhrases: { 'bot-1': '你好小明' } });
      await vi.advanceTimersByTimeAsync(3000);
      const epoch = service.getStatus().epoch;
      expect(epoch).toBeGreaterThan(oldEpoch);
      m.ensure = null;
      m.sent.length = 0;
      m.detected?.('wake_bot-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(m.sent).toEqual([
        {
          channel: WAKE_WORD_CHANNELS.detected,
          payload: expect.objectContaining({ epoch, sessionId: 'session-1' }),
        },
      ]);

      if (result === 'success') lookup.resolve({ ok: true, sessionId: 'old-session' });
      else if (result === 'no_target') lookup.resolve({ ok: false, errorCode: 'UNAVAILABLE' });
      else lookup.reject(new Error('lookup interrupted'));
      await vi.advanceTimersByTimeAsync(0);
      expect(m.sent).toHaveLength(1);
      expect(m.focus).toHaveBeenCalledOnce();
      expect(service.isWakeResumeAuthorized(epoch)).toBe(true);
    },
  );

  it.each([false, true])(
    'checks the call lease on lookup rejection after an unchanged refresh (busy %s)',
    async (busy) => {
      const { service, settings, lookup, epoch } = await startPendingLookup();
      service.applySettings(settings);
      await vi.advanceTimersByTimeAsync(250);
      expect(service.getStatus().epoch).toBe(epoch);
      m.conversationLease = busy;
      m.sent.length = 0;
      lookup.reject(new Error('lookup failed'));
      await vi.advanceTimersByTimeAsync(0);

      const failure = {
        channel: WAKE_WORD_CHANNELS.triggerError,
        payload: { botId: 'bot-1', reason: 'error' },
      };
      expect(m.sent).toEqual(busy ? [] : [failure]);
    },
  );

  it('skips the trigger failure notification once capture is inactive', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    let resolveEnsure: ((value: { ok: false; errorCode: string }) => void) | undefined;
    m.ensure = () => new Promise((resolve) => { resolveEnsure = resolve; });
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    m.sent.length = 0;

    m.detected?.('wake_bot-1');
    service.setPaused('screen-lock', true);
    resolveEnsure?.({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    await vi.advanceTimersByTimeAsync(0);

    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.triggerError)).toBe(false);
  });

  it('stops capture immediately when wake word settings are disabled', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const staleCapture = m.sent
      .filter((entry) => entry.channel === WAKE_WORD_CHANNELS.capture)
      .at(-1)?.payload as { enabled: boolean; epoch: number };
    m.sent.length = 0;

    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: false });

    expect(service.getStatus()).toMatchObject({ enabled: false, listening: false, error: null });
    expect(m.engineStops).toContain('disabled');
    expect(m.sent).toContainEqual({
      channel: WAKE_WORD_CHANNELS.capture,
      payload: { enabled: false, epoch: expect.any(Number) },
    });
    m.detected?.('wake_bot-1');
    await vi.advanceTimersByTimeAsync(0);
    expect(m.focus).not.toHaveBeenCalled();
    expect(m.sent.some((entry) => entry.channel === WAKE_WORD_CHANNELS.detected)).toBe(false);
    service.feed({ pcm: new ArrayBuffer(4), epoch: staleCapture.epoch });
    expect(m.fedPcm).toHaveLength(0);
  });

  it('recovers a transient interruption without reopening during a lock or after disable', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    const epoch = service.getStatus().epoch;
    service.captureFailed('interrupted', epoch);
    service.setPaused('screen-lock', true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(service.getStatus().listening).toBe(false);
    service.setPaused('screen-lock', false);
    expect(service.getStatus()).toMatchObject({ listening: true, error: null });
    expect(service.getStatus().epoch).toBeGreaterThan(epoch);
    service.captureFailed('interrupted', service.getStatus().epoch);
    service.applySettings({ ...settings, wakeWordEnabled: false });
    await vi.advanceTimersByTimeAsync(10000);
    expect(service.getStatus()).toMatchObject({ listening: false, enabled: false });
  });

  it('ignores capture errors from an earlier capture epoch', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    const initialEpoch = service.getStatus().epoch;

    service.setPaused('screen-lock', true);
    service.setPaused('screen-lock', false);
    const currentEpoch = service.getStatus().epoch;
    expect(currentEpoch).toBeGreaterThan(initialEpoch);

    service.captureFailed('interrupted', initialEpoch);
    expect(service.getStatus()).toMatchObject({ listening: true, error: null });

    service.captureFailed('interrupted', currentEpoch);
    expect(service.getStatus()).toMatchObject({ listening: false, error: 'microphone' });
  });

  it('parses versioned capture error payloads and rejects unversioned ones', () => {
    expect(parseCaptureErrorPayload({ message: 'interrupted', epoch: 3 })).toEqual({
      message: 'interrupted',
      epoch: 3,
    });
    expect(parseCaptureErrorPayload({ message: 'x'.repeat(300), epoch: 1 })).toEqual({
      message: 'x'.repeat(200),
      epoch: 1,
    });
    expect(parseCaptureErrorPayload({ message: 'interrupted' })).toBeNull();
    expect(parseCaptureErrorPayload('interrupted')).toBeNull();
  });

  it('clears pending account resumes when account invalidates again', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);

    service.setPaused('account', true);
    service.applySettings(settings, { resumeAccount: true });
    service.setPaused('account', true);
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus().listening).toBe(false);
  });

  it.each([
    ["'/data/private/encoder.onnx' (EACCES) (-13)", "'<path>' (EACCES) (-13)"],
    [
      'C:\\Client  Alpha\\Private (Final)\\model.node (ERR_DLOPEN_FAILED)',
      '<path> (ERR_DLOPEN_FAILED)',
    ],
    ['\\\\server\\客户\u2003甲\\private (EIO, -5)', '<path> (EIO, -5)'],
    ['/data/客户\u00a0甲/device (NotAllowedError)', '<path> (NotAllowedError)'],
    ["/data/O'Brien (EIO)/private (copy) (-13)", '<path> (-13)'],
    ['"/data/private (EIO)" (ENOENT) (-2)', '"<path>" (ENOENT) (-2)'],
    ['/data/private (EACCES) (-13)/tail (CLIENT_NAME)', '<path>'],
    ['/data/private (token=do-not-log)', '<path>'],
    ['/data/first to C:\\Second Name\\private (EIO) (-5)', '<path> (EIO) (-5)'],
    ['C:\\first to D:\\private\\second (ENOENT)', '<path> (ENOENT)'],
    ['/data/private (2026) (EIO)', '<path> (EIO)'],
    ['/data/private (2026)', '<path>'],
    ['/data/private:project/model (NotFoundError, 8)', '<path> (NotFoundError, 8)'],
    ["'/data/private (EIO)' (EACCES) (-13)  ", "'<path>' (EACCES) (-13)"],
  ])(
    'retains only diagnostic suffixes when masking a capture path %s',
    async (source, expected) => {
      const service = new WakeWordService();
      m.dbClient = fakeDbClient(async () => botRows);
      service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
      await vi.advanceTimersByTimeAsync(250);
      const message = `Failed to open ${source}`;
      service.captureFailed(message, service.getStatus().epoch);

      expect(m.logWarn).toHaveBeenCalledWith('wake word unavailable', {
        error: 'microphone',
        detail: `Failed to open ${expected}`,
      });
      expect(service.getStatus()).not.toHaveProperty('detail');
      expect(JSON.stringify(m.sent)).not.toMatch(
        /private|EACCES|ERR_DLOPEN_FAILED|NotAllowedError/,
      );
    },
  );

  it('keeps engine codes on both sides of a masked cause chain', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    const cause = Object.assign(new Error("open '/data/private/file'"), {
      code: 'EACCES',
      errno: -13,
    });
    m.engineStartError = Object.assign(new Error('load C:\\Client Alpha\\model.node', { cause }), {
      code: 'ERR_DLOPEN_FAILED',
    });
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(m.logWarn).toHaveBeenCalledWith('wake word unavailable', {
      error: 'engine',
      detail: "load <path> (ERR_DLOPEN_FAILED) <- open '<path>' (EACCES) (-13)",
    });
    expect(service.getStatus()).not.toHaveProperty('detail');
    expect(JSON.stringify(m.sent)).not.toMatch(/Client Alpha|private|EACCES|ERR_DLOPEN_FAILED/);
  });

  it('retains system codes from aggregate engine failures without exposing file names', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    m.engineStartError = new AggregateError(
      [
        Object.assign(new Error("read '/data/private'"), { code: 'EIO', errno: -5 }),
        Object.assign(new Error('load C:\\Client Alpha\\model.node'), {
          code: 'ENOENT',
          errno: -2,
        }),
      ],
      'load failed',
    );
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    const warning = m.logWarn.mock.calls.find(([message]) => message === 'wake word unavailable');
    const detail = (warning?.[1] as { detail?: string } | undefined)?.detail ?? '';
    expect(detail).toContain('(EIO) (-5)');
    expect(detail).toContain('(ENOENT) (-2)');
    expect(detail).not.toMatch(/private|Client|Alpha|model\.node/);
  });

  it('masks a paused capture error without publishing a fault or leaking its cause', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    service.setPaused('dictation', true);
    const paused = service.getStatus();
    m.sent.length = 0;
    service.captureFailed(
      'open /data/private (NotReadableError) <- read token=do-not-log',
      paused.epoch,
    );

    expect(m.logInfo).toHaveBeenCalledWith('wake word capture interrupted while paused', {
      message: 'open <path> (NotReadableError) <- read token=<redacted:sensitive-field>',
      paused: ['dictation'],
    });
    expect(service.getStatus()).toEqual(paused);
    expect(m.sent).toHaveLength(0);
  });

  it('keeps diagnostics out of published wake word status', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    m.prepare.mockRejectedValueOnce(new Error('Missing /Users/alice/app/voice-models/wake-word'));
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    const status = service.getStatus();
    expect(status).toMatchObject({ error: 'model_missing' });
    expect(status).not.toHaveProperty('detail');
    expect(JSON.stringify(status)).not.toContain('alice');
    expect(JSON.stringify(m.sent)).not.toContain('alice');
    const logged = JSON.stringify(m.logWarn.mock.calls);
    expect(logged).not.toContain('alice');
    expect(logged).toContain('<path>');
    service.applySettings(getDefaultVoiceInputSettings());
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus()).toMatchObject({ listening: true, error: null });
    expect(m.prepare).toHaveBeenCalledTimes(2);
  });

  it('masks engine error paths in the local log without publishing them in status', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => botRows);
    m.engineStartError = new Error('failed to load /Users/alice/models/encoder.onnx');
    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    const status = service.getStatus();
    expect(status).toMatchObject({ error: 'engine' });
    expect(status).not.toHaveProperty('detail');
    expect(JSON.stringify(status)).not.toContain('/Users/alice');
    expect(JSON.stringify(m.sent)).not.toContain('/Users/alice');
    const logged = JSON.stringify(m.logWarn.mock.calls);
    expect(logged).not.toContain('/Users/alice');
    expect(logged).toContain('<path>');
  });

  it('does not let an outgoing refresh release the account pause before the replacement refresh runs', async () => {
    const service = new WakeWordService();
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };
    m.dbClient = fakeDbClient(async () => botRows);
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().listening).toBe(true);

    let resolveRows: ((rows: unknown[]) => void) | undefined;
    m.dbClient = fakeDbClient(
      () => new Promise<unknown[]>((resolve) => { resolveRows = resolve; }),
    );
    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);
    m.sent.length = 0;

    service.setPaused('account', true);
    service.applySettings(settings, { resumeAccount: true });
    m.dbClient = fakeDbClient(async () => botRows);
    resolveRows?.(botRows);
    await vi.advanceTimersByTimeAsync(0);

    expect(service.getStatus().listening).toBe(false);
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(250);
    expect(service.getStatus().listening).toBe(true);
    expect(
      m.sent.some(
        (entry) =>
          entry.channel === WAKE_WORD_CHANNELS.capture &&
          (entry.payload as { enabled?: boolean }).enabled === true,
      ),
    ).toBe(true);
  });
});
