import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));

vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({
    agentKind: 'cc',
    remoteHostId: null,
    sdkSessionId: null,
    contextTokens: 0,
    contextWindow: 0,
    totalCostUsd: 0,
  })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));

vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => '',
  getUserPromptRevision: () => undefined,
}));

vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { formatTurnCostUsd } from '@/lib/usageFormat';
import { legacyUsdMoney } from '../../shared/regionalMoney';
import { buildTurnUsageDetails } from '../../shared/turnUsageDetails';
import { makerChatStore } from '@/lib/makerChatStore';
import * as messageService from '@/lib/messageService';
import type { Message } from '@/lib/ccAgent.types';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

describe('formatTurnCostUsd', () => {
  it('始终保留两位小数，小于一美分显示下限', () => {
    expect(formatTurnCostUsd(0.15)).toBe('$0.15');
    expect(formatTurnCostUsd(0.7)).toBe('$0.70');
    expect(formatTurnCostUsd(0.01)).toBe('$0.01');
    expect(formatTurnCostUsd(0.003)).toBe('<$0.01');
    expect(formatTurnCostUsd(0.0004)).toBe('<$0.01');
    expect(formatTurnCostUsd(9.99)).toBe('$9.99');
    expect(formatTurnCostUsd(12)).toBe('$12.00');
    expect(formatTurnCostUsd(52.22922325)).toBe('$52.23');
  });
});

type FanOutCb = (data: unknown) => void;
const TEST_OWNER_STAMP = { dataOwnerId: 'test-owner', ownerGeneration: 0 } as const;

function makeElectronApiStub() {
  let turnCostCb: FanOutCb | null = null;
  let remotePushCb: FanOutCb | null = null;
  const fanOut = () => () => () => {};
  const stub = {
    maker: {
      onEvent: fanOut(),
      onStatusChanged: fanOut(),
      onInputProjection: fanOut(),
      onInteractionRequest: fanOut(),
      onInteractionDismissed: fanOut(),
      input: {
        getProjection: vi.fn(async () => Promise.reject(new Error('n/a in test'))),
      },
    },
    localDb: { messages: { onCreated: fanOut() } },
    deviceLink: {
      onRemotePush: (cb: FanOutCb) => {
        remotePushCb = (data) => {
          if (data && typeof data === 'object' && !Array.isArray(data)) {
            cb({ ...(data as Record<string, unknown>), ownerStamp: TEST_OWNER_STAMP });
          } else {
            cb(data);
          }
        };
        return () => {
          remotePushCb = null;
        };
      },
    },
    onUsageMessageTurnCost: (cb: FanOutCb) => {
      turnCostCb = cb;
      return () => {
        turnCostCb = null;
      };
    },
  };
  return { stub, getRemotePushCb: () => remotePushCb, getTurnCostCb: () => turnCostCb };
}

function serverMessage(over: Partial<Message>): Message {
  return {
    id: over.clientId ?? 'id',
    clientId: 'c1',
    sessionId: 'sess',
    role: 'assistant',
    content: 'hello',
    toolUseId: null,
    agentMeta: null,
    createdAt: '2026-06-12T00:00:00.000Z',
    ...over,
  } as Message;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const legacyMoney = (amountUsd: number) => legacyUsdMoney(amountUsd);
const legacyEstimate = (amount: number) => ({ ...legacyMoney(amount), approximate: true, kind: 'value-estimate' as const });
const DETAILS = buildTurnUsageDetails({
  inputTokens: 1200,
  outputTokens: 300,
  cacheReadTokens: 4800,
  cacheCreateTokens: 0,
  model: 'claude-sonnet-4-6',
});
if (!DETAILS) {
  throw new Error('expected test turn usage details to be buildable');
}
const GPT_DETAILS = buildTurnUsageDetails({
  inputTokens: 213_800,
  outputTokens: 6_400,
  cacheReadTokens: 1_500_000,
  cacheCreateTokens: 0,
  model: 'gpt-5.5',
});
if (!GPT_DETAILS) {
  throw new Error('expected test GPT turn usage details to be buildable');
}
const GPT_DETAILS_WITHOUT_MODEL = buildTurnUsageDetails({
  inputTokens: 213_800,
  outputTokens: 6_400,
  cacheReadTokens: 1_500_000,
  cacheCreateTokens: 0,
});
if (!GPT_DETAILS_WITHOUT_MODEL) {
  throw new Error('expected test GPT turn usage details without model to be buildable');
}

describe('makerChatStore per-turn 费用', () => {
  let getRemotePushCb: () => FanOutCb | null;
  let getTurnCostCb: () => FanOutCb | null;
  const SID = 'sess-turn-cost';

  beforeEach(() => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration(TEST_OWNER_STAMP.dataOwnerId, TEST_OWNER_STAMP.ownerGeneration);
    const { stub, getRemotePushCb: getRemote, getTurnCostCb: getTurn } = makeElectronApiStub();
    getRemotePushCb = getRemote;
    getTurnCostCb = getTurn;
    (globalThis as { window?: unknown }).window = { electronAPI: stub };
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    makerChatStore.purgeSession(SID);
    makerChatStore.__teardownGlobalListeners();
    delete (globalThis as { window?: unknown }).window;
    vi.clearAllMocks();
    dataOwnerTesting.reset();
  });

  it('历史加载:原始分段与用户轮累计成本分别映射;无值不映射', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        clientId: 'a-with-cost',
        agentMeta: {
          turnCostUsd: 0.05,
          turnCostIsEstimate: true,
          userTurnCostUsd: 12.34,
          userTurnCostIsEstimate: true,
          turnUsageDetails: DETAILS ?? undefined,
        },
      }),
      serverMessage({
        clientId: 'a-stale-estimate',
        agentMeta: { turnCostUsd: 8.76, turnCostIsEstimate: true, turnUsageDetails: GPT_DETAILS },
      }),
      serverMessage({
        clientId: 'a-stale-estimate-meta-model',
        agentMeta: {
          model: 'gpt-5.5',
          turnCostUsd: 8.76,
          turnCostIsEstimate: true,
          turnUsageDetails: GPT_DETAILS_WITHOUT_MODEL,
        },
      }),
      serverMessage({
        clientId: 'a-live-pricing-preserved',
        agentMeta: {
          model: 'gpt-5.5',
          turnCostUsd: 3.14,
          turnCostIsEstimate: true,
          turnUsageDetails: GPT_DETAILS_WITHOUT_MODEL,
        },
      }),
      serverMessage({ clientId: 'a-no-cost' }),
      serverMessage({
        clientId: 'a-usage-only',
        agentMeta: { turnUsageDetails: GPT_DETAILS },
      }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const snap = makerChatStore.getSnapshot(SID);
    const withCost = snap.messages.find((m) => m.clientId === 'a-with-cost');
    const staleEstimate = snap.messages.find((m) => m.clientId === 'a-stale-estimate');
    const staleEstimateMetaModel = snap.messages.find((m) => m.clientId === 'a-stale-estimate-meta-model');
    const livePricingPreserved = snap.messages.find((m) => m.clientId === 'a-live-pricing-preserved');
    const noCost = snap.messages.find((m) => m.clientId === 'a-no-cost');
    const usageOnly = snap.messages.find((m) => m.clientId === 'a-usage-only');
    expect(withCost?.turnMoney).toEqual(legacyEstimate(0.05));
    expect(withCost?.turnCostIsEstimate).toBe(true);
    expect(withCost?.userTurnMoney).toEqual(legacyMoney(12.34));
    expect(withCost?.userTurnCostUsd).toBe(12.34);
    expect(withCost?.userTurnCostIsEstimate).toBe(true);
    expect(withCost?.turnUsageDetails).toEqual(DETAILS);
    expect(staleEstimate?.turnMoney).toEqual(legacyEstimate(2.011));
    expect(staleEstimate?.turnCostIsEstimate).toBe(true);
    expect(staleEstimate?.turnUsageDetails).toEqual(GPT_DETAILS);
    expect(staleEstimateMetaModel?.turnMoney).toEqual(legacyEstimate(2.011));
    expect(livePricingPreserved?.turnMoney).toEqual(legacyEstimate(3.14));
    expect(noCost?.turnMoney).toBeUndefined();
    expect(usageOnly?.turnMoney).toBeUndefined();
    expect(usageOnly?.turnUsageDetails).toEqual(GPT_DETAILS);
    expect(usageOnly?.turnCompleted).toBe(true);
  });

  it('历史加载:明确失败 seal 优先于旧 usage 收尾兜底', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        clientId: 'failed-with-usage',
        agentMeta: {
          turnCompleted: false,
          turnUsageDetails: GPT_DETAILS,
        },
      }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const failed = makerChatStore
      .getSnapshot(SID)
      .messages.find((m) => m.clientId === 'failed-with-usage');
    expect(failed?.turnUsageDetails).toEqual(GPT_DETAILS);
    expect(failed?.turnCompleted).toBe(false);
  });

  it('device-link 旧历史:缺少持久化累计值时按完整用户轮投影', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        clientId: 'user',
        role: 'user',
        createdAt: '2026-06-12T00:00:00.000Z',
      }),
      serverMessage({
        clientId: 'segment-1',
        createdAt: '2026-06-12T00:00:01.000Z',
        agentMeta: { turnCostUsd: 14.8 },
      }),
      serverMessage({
        clientId: 'auto-resume',
        role: 'user',
        createdAt: '2026-06-12T00:00:02.000Z',
        agentMeta: { autoResume: true },
      }),
      serverMessage({
        clientId: 'final',
        createdAt: '2026-06-12T00:00:03.000Z',
        agentMeta: { turnCostUsd: 0.7, turnCostIsEstimate: true },
      }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const messages = makerChatStore.getSnapshot(SID).messages;
    expect(messages.find((m) => m.clientId === 'segment-1')?.userTurnMoney).toEqual(
      legacyMoney(14.8),
    );
    expect(messages.find((m) => m.clientId === 'segment-1')?.userTurnCostUsd).toBe(14.8);
    const final = messages.find((m) => m.clientId === 'final');
    expect(final?.userTurnMoney).toEqual(legacyMoney(15.5));
    expect(final?.userTurnCostUsd).toBe(15.5);
    expect(final?.userTurnCostIsEstimate).toBe(true);
  });

  it('实时推送:按 clientId 同时补原始分段与用户轮累计;未知 clientId → state 引用不变', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'a-live' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const cb = getTurnCostCb();
    expect(cb).toBeTruthy();
    cb!({
      sessionId: SID,
      clientId: 'a-live',
      turnCostUsd: 0.042,
      turnCostIsEstimate: false,
      userTurnCostUsd: 52.229224,
      userTurnCostIsEstimate: false,
      turnUsageDetails: DETAILS,
    });

    const snap = makerChatStore.getSnapshot(SID);
    const msg = snap.messages.find((m) => m.clientId === 'a-live');
    expect(msg?.turnMoney).toEqual(legacyMoney(0.042));
    expect(msg?.turnCostIsEstimate).toBe(false);
    expect(msg?.userTurnMoney).toEqual(legacyMoney(52.229224));
    expect(msg?.userTurnCostUsd).toBe(52.229224);
    expect(msg?.userTurnCostIsEstimate).toBe(false);
    expect(msg?.turnUsageDetails).toEqual(DETAILS);

    cb!({ sessionId: SID, clientId: 'ghost', turnCostUsd: 0.01, turnCostIsEstimate: false });
    cb!({ sessionId: SID, clientId: 'a-live', turnCostUsd: 0, turnCostIsEstimate: false });
    expect(makerChatStore.getSnapshot(SID)).toBe(snap);
  });

  it('企业媒体价值：历史加载从用户消息读取，实时推送只更新同一 clientId 的用户消息', async () => {
    const cny = (amount: number) => ({ amount, currency: 'CNY', approximate: true, kind: 'value-estimate' });
    const mediaMeta = (estimates: unknown[]) => ({ mediaValueEstimates: estimates }) as unknown as Message['agentMeta'];
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'u-media', role: 'user', content: '画一只猫', agentMeta: mediaMeta([cny(0.26), { amount: 1 }]) }),
      serverMessage({ clientId: 'u-plain', role: 'user', content: '再来一张' }),
      serverMessage({ clientId: 'a-media', agentMeta: mediaMeta([cny(9)]) }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();
    const loaded = makerChatStore.getSnapshot(SID).messages;
    expect(loaded.find((m) => m.clientId === 'u-media')?.mediaValueEstimates).toEqual([cny(0.26)]);
    expect(loaded.find((m) => m.clientId === 'u-plain')).not.toHaveProperty('mediaValueEstimates');

    const cb = getTurnCostCb()!;
    cb({ sessionId: SID, clientId: 'u-plain', mediaValueEstimates: [cny(3.18)] });
    const pushed = makerChatStore.getSnapshot(SID);
    expect(pushed.messages.find((m) => m.clientId === 'u-plain')?.mediaValueEstimates).toEqual([cny(3.18)]);
    expect(pushed.messages.find((m) => m.clientId === 'a-media')).not.toHaveProperty('turnMoney');

    cb({ sessionId: SID, clientId: 'a-media', mediaValueEstimates: [cny(5)] });
    cb({ sessionId: SID, clientId: 'ghost', mediaValueEstimates: [cny(5)] });
    expect(makerChatStore.getSnapshot(SID)).toBe(pushed);
    cb({ sessionId: SID, clientId: 'u-plain', mediaValueEstimates: [] });
    expect(makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'u-plain')).not.toHaveProperty('mediaValueEstimates');
  });

  it('实时推送:无当前分段金额但有用户轮累计时,累计金额照样写入', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'a-usage-only' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const cb = getTurnCostCb();
    cb!({
      sessionId: SID,
      clientId: 'a-usage-only',
      userTurnMoney: legacyMoney(1.25),
      userTurnCostUsd: 1.25,
      userTurnCostIsEstimate: true,
      turnUsageDetails: DETAILS,
    });

    const msg = makerChatStore
      .getSnapshot(SID)
      .messages.find((m) => m.clientId === 'a-usage-only');
    expect(msg?.turnMoney).toBeUndefined();
    expect(msg?.userTurnMoney).toEqual(legacyMoney(1.25));
    expect(msg?.userTurnCostUsd).toBe(1.25);
    expect(msg?.userTurnCostIsEstimate).toBe(true);
    expect(msg?.turnUsageDetails).toEqual(DETAILS);
  });

  it('历史加载:只落了用户轮累计的无价收尾轮,重开会话仍恢复累计金额', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({
        clientId: 'a-usage-only-history',
        agentMeta: {
          userTurnCost: legacyMoney(3.5),
          userTurnCostUsd: 3.5,
          userTurnCostIsEstimate: false,
          turnUsageDetails: DETAILS ?? undefined,
        },
      }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const msg = makerChatStore
      .getSnapshot(SID)
      .messages.find((m) => m.clientId === 'a-usage-only-history');
    expect(msg?.turnMoney).toBeUndefined();
    expect(msg?.userTurnMoney).toEqual(legacyMoney(3.5));
    expect(msg?.userTurnCostUsd).toBe(3.5);
    expect(msg?.userTurnCostIsEstimate).toBe(false);
    expect(msg?.turnCompleted).toBe(true);
  });

  it('实时推送:订阅估算值有 GPT token 明细时按 cache 口径重算', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'a-live-estimate' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const cb = getTurnCostCb();
    cb!({
      sessionId: SID,
      clientId: 'a-live-estimate',
      turnCostUsd: 8.76,
      turnCostIsEstimate: true,
      turnUsageDetails: GPT_DETAILS,
    });

    const msg = makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'a-live-estimate');
    expect(msg?.turnMoney).toEqual(legacyEstimate(2.011));
    expect(msg?.turnCostIsEstimate).toBe(true);
  });

  it('实时推送:没有价格时仍补 token/cache 明细', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'a-usage-only' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    getTurnCostCb()?.({
      sessionId: SID,
      clientId: 'a-usage-only',
      turnUsageDetails: DETAILS,
    });

    const msg = makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'a-usage-only');
    expect(msg?.turnUsageDetails).toEqual(DETAILS);
    expect(msg?.turnMoney).toBeUndefined();
  });

  it('实时推送:订阅估算值不像旧 full-cache 口径时保留原始 live pricing 值', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'a-live-pricing-preserved' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const cb = getTurnCostCb();
    cb!({
      sessionId: SID,
      clientId: 'a-live-pricing-preserved',
      turnCostUsd: 3.14,
      turnCostIsEstimate: true,
      turnUsageDetails: GPT_DETAILS,
    });

    const msg = makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'a-live-pricing-preserved');
    expect(msg?.turnMoney).toEqual(legacyEstimate(3.14));
    expect(msg?.turnCostIsEstimate).toBe(true);
  });

  it('device-link remote push:按 clientId 命中消息补用户轮累计成本', async () => {
    vi.mocked(messageService.list).mockResolvedValueOnce([
      serverMessage({ clientId: 'a-remote' }),
    ]);
    makerChatStore.ensureInitialMessages(SID);
    await flush();
    await flush();

    const cb = getRemotePushCb();
    expect(cb).toBeTruthy();
    cb!({
      deviceId: 'dev-1',
      channel: 'usage:message-turn-cost',
      payload: {
        sessionId: SID,
        clientId: 'a-remote',
        turnCostUsd: 0.08,
        turnCostIsEstimate: true,
        userTurnCostUsd: 2.08,
        userTurnCostIsEstimate: true,
      },
    });

    const msg = makerChatStore.getSnapshot(SID).messages.find((m) => m.clientId === 'a-remote');
    expect(msg?.turnMoney).toEqual(legacyEstimate(0.08));
    expect(msg?.turnCostIsEstimate).toBe(true);
    expect(msg?.userTurnMoney).toEqual(legacyMoney(2.08));
    expect(msg?.userTurnCostUsd).toBe(2.08);
    expect(msg?.userTurnCostIsEstimate).toBe(true);
  });
});
