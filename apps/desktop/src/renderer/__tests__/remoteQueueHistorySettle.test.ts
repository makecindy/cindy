import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message, Session } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] missing'); }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/features/device-link/mirrorCacheClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/mirrorCacheClient')>(),
  readCachedMessages: vi.fn(async () => []),
  clearCachedMessages: vi.fn(),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((content: string) => ({ text: content, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { projectHistoryView } from '@cindy/maker-shared/message-window';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';

const DEVICE = 'device-a';
const AROUND = 'local-db:messages:around-client-id';
const OWNER = { dataOwnerId: 'test-owner', ownerGeneration: 0 };
let sequence = 0;
let rows: Message[] = [];
let linkUp = true;
let sent: string[] = [];
let aroundReads = 0;
let failEnqueues = 0;
let projectionVersion = false;
let historyViewUnsupported = false;
let deliveryProjection: Promise<unknown> | undefined;
let remotePush: (push: unknown, stamp: typeof OWNER) => void;
let around: (row: Message | undefined) => Promise<Message[]>;
let statusChanged: (change: { status: string; directDataDeviceIds?: string[] }, stamp: typeof OWNER) => void;
let presenceChanged: (presence: { deviceId: string; online: boolean }, stamp: typeof OWNER) => void;

function projection(sessionId: string) {
  return {
    sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false,
    queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
    error: null, recovery: null, errorRetryText: null,
  };
}

const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]): Promise<unknown> => {
  const sessionId = args[0] as string;
  if (channel === 'maker:input:enqueue') {
    const item = args[1] as { clientId: string };
    sent.push(item.clientId);
    if (failEnqueues > 0) {
      failEnqueues -= 1;
      throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] reply lost');
    }
    if (sent.length === 1) {
      linkUp = false;
      throw new Error('[TIMEOUT] reply lost');
    }
    return { ...projection(sessionId), pendingQueue: [item] };
  }
  if (!linkUp && (channel.startsWith('local-db:messages') || channel === 'maker:input:get-projection')) {
    throw new Error('[NOT_CONNECTED] offline');
  }
  if (channel === 'local-db:messages:view' && historyViewUnsupported) {
    throw new Error('[CHANNEL_NOT_ALLOWED] history view unsupported');
  }
  if (channel === 'maker:input:get-projection' && args[1] && deliveryProjection) return deliveryProjection;
  if (channel === 'maker:input:get-projection') {
    return projectionVersion
      ? { ...projection(sessionId), inputDeliveryVersion: 1, deliveryReceipts: [] }
      : projection(sessionId);
  }
  if (channel === 'local-db:messages:view') {
    const items = projectHistoryView(rows, false);
    return { version: 1, items, hasMore: false, nextCursor: null };
  }
  if (channel === 'local-db:messages:list') return rows;
  if (channel === AROUND) {
    aroundReads += 1;
    return around(rows.find((row) => row.clientId === args[1]));
  }
  if (channel === 'local-db:sessions:get') {
    return {
      agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false,
      contextTokens: 0, contextWindow: 0, totalCostUsd: 0,
    };
  }
  return null;
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  rows = [];
  linkUp = true;
  sent = [];
  aroundReads = 0;
  deliveryProjection = undefined;
  failEnqueues = 0;
  projectionVersion = false;
  historyViewUnsupported = false;
  around = async (row) => (row ? [row] : []);
  dataOwnerTesting.reset();
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
  const off = () => () => () => {};
  vi.stubGlobal('window', {
    electronAPI: {
      remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
      maker: {
        onEvent: off(), onStatusChanged: off(), onInputProjection: off(),
        onInteractionRequest: off(), onInteractionDismissed: off(),
        input: { getProjection: async (sessionId: string) => projection(sessionId) },
      },
      localDb: { messages: { onCreated: off() } },
      onUsageMessageTurnCost: off(),
      deviceLink: {
        invoke,
        onRemotePush: (callback: typeof remotePush) => { remotePush = callback; return () => {}; },
        onStatusChanged: (callback: typeof statusChanged) => { statusChanged = callback; return () => {}; },
        onPresenceChanged: (callback: typeof presenceChanged) => { presenceChanged = callback; return () => {}; },
      },
    },
  });
  makerChatStore.initGlobalListeners();
});

afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  vi.useRealTimers();
  remoteProjectsStore.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  invoke.mockClear();
  dataOwnerTesting.reset();
});

function userRow(sessionId: string, clientId: string): Message {
  return {
    id: 'confirmed-row', clientId, sessionId, role: 'user', content: 'first',
    toolUseId: null, agentMeta: null, createdAt: '2026-09-17T00:00:00Z',
  };
}

async function unconfirmedHeadWithFollower() {
  const sessionId = `history-settle-${sequence++}`;
  remoteProjectsStore.setDeviceSessions(DEVICE, 'Device A', [{ id: sessionId } as Session]);
  makerChatStore.enterView(sessionId);
  makerChatStore.ensureInitialMessages(sessionId);
  await flush(); await flush();
  const queue = () => makerChatStore.getSnapshot(sessionId).pendingQueue;
  const send = (text: string) => makerChatStore.sendMessage(sessionId, text, 'claude', '', 'default', '/project');
  await send('first');
  await vi.waitFor(() => expect(queue()[0]?.remoteDelivery?.state).toBe('unconfirmed'));
  const later = Date.now() + 6 * 60_000;
  vi.spyOn(Date, 'now').mockReturnValue(later);
  await send('second');
  await flush();
  expect(sent).toHaveLength(1);
  const [head, follower] = queue().map((item) => item.clientId);
  const catchUp = async () => {
    await makerChatStore.reconcileRemoteMessages(sessionId, { freshHistory: true });
    await flush(); await flush();
  };
  return { sessionId, queue, head, follower, catchUp };
}

describe('unconfirmed remote queue head confirmed by device history', () => {
  async function lostReceipt() {
    const sessionId = 'direct-check-' + sequence++;
    remoteProjectsStore.setDeviceSessions(DEVICE, 'Device A', [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flush(); await flush();
    failEnqueues = 1;
    around = async () => { throw new Error('[DEVICE_LINK_TIMEOUT] timed out'); };
    vi.useFakeTimers();
    await makerChatStore.sendMessage(sessionId, 'first', 'claude', '', 'default', '/project');
    await vi.advanceTimersByTimeAsync(0);
    const queue = () => makerChatStore.getSnapshot(sessionId).pendingQueue;
    expect(queue()[0]?.remoteDelivery?.state).toBe('unconfirmed');
    const head = queue()[0]!.clientId;
    rows = [userRow(sessionId, head)];
    around = async row => row ? [row] : [];
    return { sessionId, queue, head, before: aroundReads };
  }

  const directOnly = (...directDataDeviceIds: string[]) => statusChanged({ status: 'connecting', directDataDeviceIds }, OWNER);

  it.each(['direct', 'relay', 'restored direct'] as const)('checks a lost receipt over %s without resending', async route => {
    const t = await lostReceipt();
    const calls = invoke.mock.calls.length;
    if (route === 'direct') directOnly(DEVICE);
    else directOnly('other');
    await vi.advanceTimersByTimeAsync(1_500);
    if (route !== 'direct') {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(invoke.mock.calls).toHaveLength(calls);
      if (route === 'relay') statusChanged({ status: 'online' }, OWNER);
      else directOnly(DEVICE);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect.soft(aroundReads - t.before).toBe(1);
    expect.soft(t.queue().some(item => item.clientId === t.head)).toBe(false);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    statusChanged({ status: 'online' }, OWNER);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.queue().some(item => item.clientId === t.head)).toBe(false);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('does not resend on a direct-only check even when the host supports durable retries', async () => {
    const t = await lostReceipt();
    projectionVersion = true;
    around = async () => { throw new Error('[NOT_FOUND] missing'); };
    directOnly(DEVICE);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(aroundReads).toBe(t.before + 1);
    directOnly();
    const calls = invoke.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke.mock.calls).toHaveLength(calls);
    expect(sent).toEqual([t.head]);
    expect(t.queue()[0]?.remoteDelivery?.state).toBe('unconfirmed');
    makerChatStore.purgeSession(t.sessionId);
  });

  it('does not grant durable retry permission from a direct read before relay recovery', async () => {
    const t = await lostReceipt();
    const first = invoke.mock.calls.find(([, channel]) => channel === 'maker:input:enqueue');
    expect(first?.[2][1]).not.toHaveProperty('durableDelivery');
    projectionVersion = true;
    around = async () => { throw new Error('[NOT_FOUND] missing'); };
    directOnly(DEVICE);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(aroundReads).toBe(t.before + 1);
    around = async () => { throw new Error('[DEVICE_LINK_TIMEOUT] timed out'); };
    statusChanged({ status: 'online' }, OWNER);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(aroundReads).toBeGreaterThan(t.before + 1);
    expect(sent).toEqual([t.head]);
    expect(t.queue()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed' });
    makerChatStore.purgeSession(t.sessionId);
  });

  it('rechecks on relay recovery without a path hint and ignores the old direct hit', async () => {
    const t = await lostReceipt();
    const direct = Promise.withResolvers<Message[]>();
    around = () => direct.promise;
    directOnly(DEVICE);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(t.queue()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed', checking: true });
    around = async () => { throw new Error('[DEVICE_LINK_TIMEOUT] timed out'); };
    statusChanged({ status: 'online' }, OWNER);
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(aroundReads).toBe(t.before + 2);
    expect.soft(t.queue()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed' });
    direct.resolve(rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.queue()[0]?.clientId).toBe(t.head);
    around = async () => rows;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(t.queue()).toHaveLength(0);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('resumes an interrupted direct check with backoff on repeated status events', async () => {
    const t = await lostReceipt();
    const gate = Promise.withResolvers<Message[]>();
    around = () => gate.promise;
    directOnly(DEVICE);
    await vi.advanceTimersByTimeAsync(1_500);
    directOnly(DEVICE);
    directOnly(DEVICE);
    gate.resolve(rows);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(aroundReads).toBe(t.before + 1);
    expect(t.queue()[0]?.clientId).toBe(t.head);
    await vi.advanceTimersByTimeAsync(1);
    expect(aroundReads).toBe(t.before + 2);
    expect(t.queue()).toHaveLength(0);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it.each(['account', 'device'])('ignores a late direct confirmation after changing %s', async change => {
    const t = await lostReceipt();
    const gate = Promise.withResolvers<Message[]>();
    around = () => gate.promise;
    directOnly(DEVICE);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(aroundReads).toBe(t.before + 1);
    if (change === 'account') setDataOwnerGeneration('other-owner', 1);
    else {
      remoteProjectsStore.setDeviceSessions(DEVICE, 'Device A', []);
      remoteProjectsStore.pinSessionOrigin('device-b', t.sessionId);
    }
    gate.resolve(rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.queue()[0]?.clientId).toBe(t.head);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('settles the head from an exact read and dispatches the follower exactly once', async () => {
    const t = await unconfirmedHeadWithFollower();
    linkUp = true;
    rows = [userRow(t.sessionId, t.head)];
    await t.catchUp();
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    await t.catchUp();
    rows = [...rows, { ...userRow(t.sessionId, 'other'), id: 'other-row', role: 'assistant' }];
    await t.catchUp();
    expect(sent).toEqual([t.head, t.follower]);
    expect(t.queue().map((item) => item.clientId)).not.toContain(t.head);
    expect(makerChatStore.getSnapshot(t.sessionId).messages.filter((row) => row.clientId === t.head)).toHaveLength(1);
    makerChatStore.purgeSession(t.sessionId);
  });

  it.each([
    ['is empty', async () => [] as Message[]],
    ['misses', async () => { throw new Error('[NOT_FOUND] missing'); }],
    ['fails', async () => { throw new Error('[NOT_CONNECTED] offline'); }],
    ['returns another role', async (row?: Message) => [{ ...row!, role: 'assistant' as const }]],
    ['returns another task', async (row?: Message) => [{ ...row!, sessionId: 'another-task' }]],
    ['returns another input', async (row?: Message) => [{ ...row!, clientId: 'another-input' }]],
    ['returns a row without id', async (row?: Message) => [{ ...row!, id: '' }]],
  ])('keeps the head unconfirmed when the exact read %s', async (_name, read) => {
    const t = await unconfirmedHeadWithFollower();
    linkUp = true;
    rows = [userRow(t.sessionId, t.head)];
    around = read;
    await t.catchUp();
    expect(aroundReads).toBeGreaterThan(0);
    expect(t.queue()[0]).toMatchObject({ clientId: t.head, remoteDelivery: { state: 'unconfirmed' } });
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('does not read or settle for history that lacks this input', async () => {
    const t = await unconfirmedHeadWithFollower();
    linkUp = true;
    const before = aroundReads;
    rows = [userRow(t.sessionId, 'someone-else')];
    await t.catchUp();
    expect(aroundReads).toBe(before);
    expect(t.queue()[0]?.clientId).toBe(t.head);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  async function failedRead() {
    const t = await unconfirmedHeadWithFollower();
    linkUp = true;
    rows = [userRow(t.sessionId, t.head)];
    around = async () => { throw new Error('[NOT_CONNECTED] private-detail'); };
    const before = aroundReads;
    let extra = 0;
    const mirror = async () => {
      rows = [...rows, { ...userRow(t.sessionId, `other-${extra}`), id: `other-row-${extra++}`, role: 'assistant' }];
      await t.catchUp();
    };
    await mirror();
    expect(aroundReads).toBe(before + 1);
    return { ...t, before, mirror };
  }

  it('does not repeat a failed read on later snapshots', async () => {
    const t = await failedRead();
    await t.mirror();
    await t.mirror();
    await t.mirror();
    expect(aroundReads).toBe(t.before + 1);
    expect(t.queue()[0]).toMatchObject({ clientId: t.head, remoteDelivery: { state: 'unconfirmed' } });
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it.each([
    ['relay', () => statusChanged({ status: 'connecting' }, OWNER), () => statusChanged({ status: 'online' }, OWNER)],
    ['device', () => presenceChanged({ deviceId: DEVICE, online: false }, OWNER), () => presenceChanged({ deviceId: DEVICE, online: true }, OWNER)],
  ])('reads once more after a %s reconnect and dispatches the follower once', async (_name, disconnect, reconnect) => {
    const t = await failedRead();
    disconnect();
    await t.mirror();
    await t.mirror();
    expect(aroundReads).toBe(t.before + 2);
    around = async (row) => (row ? [row] : []);
    reconnect();
    await flush();
    await t.mirror();
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    await t.mirror();
    expect(aroundReads).toBe(t.before + 3);
    expect(sent).toEqual([t.head, t.follower]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('keeps manual retry available after a failed automatic read', async () => {
    const t = await failedRead();
    await makerChatStore.retryRemotePendingMessage(t.sessionId, t.head);
    expect(aroundReads).toBe(t.before + 2);
    expect(t.queue()[0]).toMatchObject({ clientId: t.head, remoteDelivery: { state: 'unconfirmed' } });
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('ignores a late read and reads nothing more after the account changed', async () => {
    const t = await holdRead();
    setDataOwnerGeneration('other-owner', 1);
    await t.release();
    rows = [...rows, { ...userRow(t.sessionId, 'other'), id: 'other-row', role: 'assistant' }];
    await t.catchUp();
    expect(aroundReads).toBe(t.before + 1);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  async function holdRead() {
    const t = await unconfirmedHeadWithFollower();
    linkUp = true;
    rows = [userRow(t.sessionId, t.head)];
    let release!: () => void;
    around = (row) => new Promise((resolve) => { release = () => resolve(row ? [row] : []); });
    const before = aroundReads;
    await t.catchUp();
    expect(aroundReads).toBe(before + 1);
    return { ...t, before, release: async () => { release(); await flush(); await flush(); } };
  }

  it('shares one read across repeated snapshots', async () => {
    const t = await holdRead();
    rows = [...rows, { ...userRow(t.sessionId, 'other'), id: 'other-row', role: 'assistant' }];
    await t.catchUp();
    expect(aroundReads).toBe(t.before + 1);
    await t.release();
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    makerChatStore.purgeSession(t.sessionId);
  });

  it('ignores a late read after the connection changed', async () => {
    const t = await holdRead();
    statusChanged({ status: 'connecting' }, OWNER);
    await t.release();
    expect(t.queue()[0]).toMatchObject({ clientId: t.head, remoteDelivery: { state: 'unconfirmed' } });
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('ignores a late read after the task moved to another device', async () => {
    const t = await holdRead();
    remoteProjectsStore.setDeviceSessions(DEVICE, 'Device A', []);
    remoteProjectsStore.pinSessionOrigin('device-b', t.sessionId);
    expect(remoteProjectsStore.getSessionDeviceId(t.sessionId)).toBe('device-b');
    await t.release();
    expect(t.queue()[0]?.clientId).toBe(t.head);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('does not revive a discarded input when the read returns late', async () => {
    const t = await holdRead();
    const delivery = t.queue()[0]?.remoteDelivery;
    if (delivery?.state !== 'unconfirmed') throw new Error('expected unconfirmed queue head');
    makerChatStore.discardRemotePendingMessage(t.sessionId, t.head, delivery);
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    await t.release();
    expect(t.queue().map((item) => item.clientId)).not.toContain(t.head);
    expect(sent).toEqual([t.head, t.follower]);
    makerChatStore.purgeSession(t.sessionId);
  });

  const remove = (sessionId: string, clientId: string) => makerChatStore.removeMessagesByClientIds(sessionId, [clientId]);
  const shown = (sessionId: string, clientId: string) =>
    makerChatStore.getSnapshot(sessionId).messages.filter((row) => row.clientId === clientId);

  it('does not restore a deleted message when the read returns late', async () => {
    const t = await holdRead();
    expect(shown(t.sessionId, t.head)).toHaveLength(1);
    rows = [];
    remove(t.sessionId, t.head);
    await t.release();
    expect(shown(t.sessionId, t.head)).toHaveLength(0);
    await t.catchUp();
    expect(shown(t.sessionId, t.head)).toHaveLength(0);
    expect(aroundReads).toBe(t.before + 1);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('reads again after another message was deleted during the read, one at a time', async () => {
    const t = await holdRead();
    remove(t.sessionId, 'other-a');
    await t.catchUp();
    remove(t.sessionId, 'other-b');
    await t.catchUp();
    expect(aroundReads).toBe(t.before + 1);
    around = async (row) => (row ? [row] : []);
    await t.release();
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    expect(aroundReads).toBe(t.before + 2);
    expect(shown(t.sessionId, t.head)).toHaveLength(1);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('keeps a failed read cooled down across a later deletion', async () => {
    const t = await failedRead();
    remove(t.sessionId, 'other-0');
    await t.mirror();
    await t.mirror();
    expect(aroundReads).toBe(t.before + 1);
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('waits for fresh history before reading after an invalidation', async () => {
    const t = await holdRead();
    const before = invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
    rows = [];
    remove(t.sessionId, 'another-row');
    around = async (row) => (row ? [row] : []);
    await t.release();
    expect(aroundReads).toBe(t.before + 1);
    expect(sent).toEqual([t.head]);
    expect(invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length).toBeGreaterThan(before);
    rows = [userRow(t.sessionId, t.head)];
    await t.catchUp();
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    expect(aroundReads).toBe(t.before + 2);
    makerChatStore.purgeSession(t.sessionId);
  });

  async function holdManualRead() {
    const t = await failedRead();
    let resolve!: () => void;
    around = (row) => new Promise((done) => { resolve = () => done(row ? [row] : []); });
    const retry = makerChatStore.retryRemotePendingMessage(t.sessionId, t.head);
    await vi.waitFor(() => expect(aroundReads).toBe(t.before + 2));
    return { ...t, release: async () => { resolve(); await retry; await flush(); } };
  }

  it('does not restore the deleted head from an in-flight manual retry', async () => {
    const t = await holdManualRead();
    rows = [];
    remove(t.sessionId, t.head);
    await t.release();
    expect(shown(t.sessionId, t.head)).toHaveLength(0);
    expect(t.queue()[0]).toMatchObject({ clientId: t.head, remoteDelivery: { state: 'unconfirmed' } });
    expect(t.queue()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed' });
    expect(sent).toEqual([t.head]);
    makerChatStore.purgeSession(t.sessionId);
  });

  async function holdManualReceipt() {
    const t = await failedRead();
    around = async () => { throw new Error('[TIMEOUT] exact read'); };
    let release!: () => void;
    deliveryProjection = new Promise((resolve) => {
      release = () => resolve({
        ...projection(t.sessionId), inputDeliveryVersion: 1,
        deliveryReceipts: [{ clientId: t.head, state: 'accepted' }],
      });
    });
    const retry = makerChatStore.retryRemotePendingMessage(t.sessionId, t.head);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      DEVICE, 'maker:input:get-projection', [t.sessionId, { deliveryClientIds: [t.head] }],
    ));
    expect(aroundReads).toBe(t.before + 2);
    expect(t.queue()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed', checking: true });
    return { ...t, release: async () => { release(); await retry; await flush(); } };
  }

  it.each(['user', 'host'])('ignores a late accepted receipt after the %s deleted the head', async (source) => {
    const t = await holdManualReceipt();
    expect(shown(t.sessionId, t.head)).toHaveLength(1);
    rows = rows.filter(row => row.clientId !== t.head);
    if (source === 'user') makerChatStore.removeMessageByClientId(t.sessionId, t.head);
    else remotePush({
      deviceId: DEVICE, channel: 'local-db:messages:deleted',
      payload: { sessionId: t.sessionId, clientIds: [t.head] },
    }, OWNER);
    expect(shown(t.sessionId, t.head)).toHaveLength(0);
    await t.release();
    expect(shown(t.sessionId, t.head)).toHaveLength(0);
    expect(shown(t.sessionId, 'other-0')).toHaveLength(1);
    expect(t.queue().map(item => item.clientId)).toEqual([t.head, t.follower]);
    expect(t.queue()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed' });
    expect(aroundReads).toBe(t.before + 2);
    expect(sent).toEqual([t.head]);

    deliveryProjection = undefined;
    await makerChatStore.retryRemotePendingMessage(t.sessionId, t.head);
    expect(aroundReads).toBe(t.before + 3);
    expect(t.queue()[0]?.remoteDelivery).toEqual({ state: 'unconfirmed' });
    expect(shown(t.sessionId, t.head)).toHaveLength(0);
    expect(sent).toEqual([t.head]);

    rows.push({ ...userRow(t.sessionId, t.head), id: 'fresh-row', content: 'fresh text' });
    around = async (row) => row ? [row] : [];
    await makerChatStore.retryRemotePendingMessage(t.sessionId, t.head);
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    expect(aroundReads).toBe(t.before + 4);
    expect(shown(t.sessionId, t.head)).toMatchObject([{ id: 'fresh-row', content: 'fresh text' }]);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('accepts the receipt when only a different message was deleted', async () => {
    const t = await holdManualReceipt();
    rows = rows.filter(row => row.clientId !== 'other-0');
    remove(t.sessionId, 'other-0');
    await t.release();
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    expect(shown(t.sessionId, t.head)).toHaveLength(1);
    expect(shown(t.sessionId, 'other-0')).toHaveLength(0);
    expect(aroundReads).toBe(t.before + 2);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('still accepts a current manual read and dispatches its follower once', async () => {
    const t = await holdManualRead();
    await t.release();
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    expect(shown(t.sessionId, t.head)).toHaveLength(1);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('settles a failed head that still awaits delivery proof once history confirms it', async () => {
    const sessionId = `history-failed-${sequence++}`;
    remoteProjectsStore.setDeviceSessions(DEVICE, 'Device A', [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flush(); await flush();
    const queue = () => makerChatStore.getSnapshot(sessionId).pendingQueue;
    const send = (text: string) => makerChatStore.sendMessage(sessionId, text, 'claude', '', 'default', '/project');
    failEnqueues = 2;
    projectionVersion = true;
    around = async () => { throw new Error('[NOT_FOUND] missing'); };
    await send('first');
    await vi.waitFor(() => expect(queue()[0]?.remoteDelivery).toEqual({ state: 'failed' }));
    expect(sent).toHaveLength(2);
    const later = Date.now() + 6 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await send('second');
    await flush();
    const [head, follower] = queue().map((item) => item.clientId);
    expect(queue().map((item) => item.remoteDelivery)).toEqual([{ state: 'failed' }, { state: 'waiting' }]);
    rows = [userRow(sessionId, head)];
    around = async (row) => (row ? [row] : []);
    await makerChatStore.reconcileRemoteMessages(sessionId, { freshHistory: true });
    await vi.waitFor(() => expect(sent).toEqual([head, head, follower]));
    await flush();
    expect(queue().map((item) => item.clientId)).not.toContain(head);
    expect(makerChatStore.getSnapshot(sessionId).messages.filter((row) => row.clientId === head)).toHaveLength(1);
    makerChatStore.purgeSession(sessionId);
  });

  async function unconfirmedHeadForRawHistory() {
    const sessionId = `history-raw-${sequence++}`;
    remoteProjectsStore.setDeviceSessions(DEVICE, 'Device A', [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await flush(); await flush();
    const queue = () => makerChatStore.getSnapshot(sessionId).pendingQueue;
    const send = (text: string) => makerChatStore.sendMessage(sessionId, text, 'claude', '', 'default', '/project');
    await send('first');
    await vi.waitFor(() => expect(queue()[0]?.remoteDelivery?.state).toBe('unconfirmed'));
    const later = Date.now() + 6 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await send('second');
    await flush();
    const [head, follower] = queue().map((item) => item.clientId);
    expect(sent).toEqual([head]);
    linkUp = true;
    rows = [userRow(sessionId, head)];
    historyViewUnsupported = true;
    return { sessionId, queue, head, follower };
  }

  it('settles the head when an older peer reloads history through the raw list', async () => {
    const t = await unconfirmedHeadForRawHistory();
    makerChatStore.reloadMessages(t.sessionId);
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    expect(t.queue().map((item) => item.clientId)).not.toContain(t.head);
    expect(makerChatStore.getSnapshot(t.sessionId).messages.filter((row) => row.clientId === t.head)).toHaveLength(1);
    makerChatStore.purgeSession(t.sessionId);
  });

  it('settles the head when an older peer reconciles history through the raw list', async () => {
    const t = await unconfirmedHeadForRawHistory();
    await makerChatStore.reconcileRemoteMessages(t.sessionId, { freshHistory: true });
    await vi.waitFor(() => expect(sent).toEqual([t.head, t.follower]));
    expect(t.queue().map((item) => item.clientId)).not.toContain(t.head);
    expect(makerChatStore.getSnapshot(t.sessionId).messages.filter((row) => row.clientId === t.head)).toHaveLength(1);
    makerChatStore.purgeSession(t.sessionId);
  });
});
