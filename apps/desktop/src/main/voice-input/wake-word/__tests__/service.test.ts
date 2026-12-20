import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  dbClient: null as unknown,
  isNotReady: (error: unknown) => /not ready/i.test(String(error)),
  engineStarts: [] as Array<{ keywordsPath: string; threshold: number }>,
  engineStops: [] as string[],
  sent: [] as Array<{ channel: string; payload: unknown }>,
}));

vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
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
  focusMainWindow: vi.fn(),
  getDeepLinkMainWindow: () => null,
  sendMainWindowMessage: (channel: string, payload: unknown) => {
    m.sent.push({ channel, payload });
    return true;
  },
}));
vi.mock('../../../maker-ipc/botCanonicalSessionEnsure.js', () => ({
  ensureBotCanonicalSession: vi.fn(async () => ({ ok: true, sessionId: 'session-1' })),
}));
vi.mock('../../../voice-conversation/lease.js', () => ({
  hasVoiceConversationLease: () => false,
}));
vi.mock('../engine.js', () => ({
  WakeWordEngine: class {
    start(_spec: unknown, keywordsPath: string, threshold: number) {
      m.engineStarts.push({ keywordsPath, threshold });
      return Promise.resolve();
    }
    stop(reason?: string) {
      m.engineStops.push(reason ?? 'stop');
    }
    feed() {}
  },
}));
vi.mock('../model.js', () => ({
  resolveWakeWordModelSpec: () => ({
    encoder: '/model/encoder.onnx',
    decoder: '/model/decoder.onnx',
    joiner: '/model/joiner.onnx',
    tokens: '/model/tokens.txt',
    lexicon: '/model/en.phone',
  }),
  wakeWordModelDir: () => '/model',
}));
vi.mock('../keywords.js', () => ({
  loadWakeWordLexicon: () => ({ tokens: new Set(), english: new Map() }),
  buildWakeWordKeywords: (sources: Array<{ botId: string; phrase: string }>) => {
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
import { WakeWordService } from '../service.js';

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

describe('WakeWordService', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    m.dbClient = null;
    m.engineStarts.length = 0;
    m.engineStops.length = 0;
    m.sent.length = 0;
    setHostClientMode(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    setHostClientMode(false);
  });

  it('waits for the database client instead of latching no_hotwords', async () => {
    const service = new WakeWordService();
    const settings = { ...getDefaultVoiceInputSettings(), wakeWordEnabled: true };

    service.applySettings(settings);
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus()).toMatchObject({
      enabled: false,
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

  it('treats a not-ready database query as pending instead of no hotwords', async () => {
    const service = new WakeWordService();
    m.dbClient = fakeDbClient(async () => {
      throw new Error('DbClient not ready');
    });

    service.applySettings({ ...getDefaultVoiceInputSettings(), wakeWordEnabled: true });
    await vi.advanceTimersByTimeAsync(250);

    expect(service.getStatus()).toMatchObject({ enabled: false, error: null });
    expect(m.engineStarts).toHaveLength(0);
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
});
