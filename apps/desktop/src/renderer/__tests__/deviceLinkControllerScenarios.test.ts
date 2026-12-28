import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message, Session } from '@/lib/ccAgent.types';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => {
    throw new Error('[NOT_FOUND] Session 不存在');
  }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/features/device-link/mirrorCacheClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/mirrorCacheClient')>(),
  readCachedMessages: vi.fn(async () => []),
  clearCachedMessages: vi.fn(),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] }),
}));

import { makerChatStore, getRemoteHistoryView, type HistoryChatMessage } from '@/lib/makerChatStore';
import { projectHistoryView, HistoryViewHandoff } from '@cindy/maker-shared/message-window';
import { getLatestMessageTodoState } from '@cindy/maker-shared/message-render';
import { remoteProjectsStore, setRemoteReseedImpl, setRemoteSessionBootstrapRetryImpl } from '@/features/device-link/remoteProjectsStore';
import { clearRemoteSessionActivity, getRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { aggregateDeviceLamps } from '@/features/cc-agent/sidebar/deviceChips';
import { remoteLampOf } from '@/features/cc-agent/lib/sessionLampAggregation';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { readCachedMessages, clearCachedMessages } from '@/features/device-link/mirrorCacheClient';
import { clearSystemSessionAttention, setRemoteReceiptDisplayReady } from '@/lib/sessionAttentionStore';
import { createRemoteContentRecovery } from '@/features/cc-agent/hooks/remoteContentRecovery';

const TEST_OWNER_STAMP = { dataOwnerId: 'test-owner', ownerGeneration: 0 } as const;
type RemotePush = {
  deviceId: string;
  channel: string;
  payload: unknown;
  ownerStamp?: typeof TEST_OWNER_STAMP;
};

function emptyProjection(sessionId: string) {
  return {
    sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false,
    queueExpanded: false, queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false,
    error: null, recovery: null, errorRetryText: null,
  };
}

function dbMessage(sessionId: string, id: string, content: string, ts: string, role: Message['role'] = 'assistant'): Message {
  return { id, clientId: `client-${id}`, sessionId, role, content, toolUseId: null, agentMeta: null, createdAt: ts };
}

function makeFakeHost(deviceId: string, deviceName: string) {
  const sessionsMeta = new Map<string, Record<string, unknown>>();
  const messages = new Map<string, Message[]>();
  let pushCb: ((p: RemotePush) => void) | null = null;
  let historyViewEnabled = false;
  let historyViewStreaming = false;
  let activeListIds: ReadonlySet<string> | null = null;

  function meta(sid: string): Record<string, unknown> {
    return {
      agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false,
      contextTokens: 0, contextWindow: 0, totalCostUsd: 0,
      ...(sessionsMeta.get(sid) ?? {}),
    };
  }

  const invoke = vi.fn(async (_d: string, channel: string, args: unknown[]) => {
    switch (channel) {
      case 'local-db:messages:view': {
        if (!historyViewEnabled) return null;
        const rows = messages.get(args[0] as string) ?? [];
        const before = (args[1] as { before?: string })?.before;
        const projected = projectHistoryView(before ? rows.slice(0, rows.findIndex((row) => row.id === before)) : rows, !before && historyViewStreaming);
        const items = projected.slice(-20);
        const first = items[0];
        const hasMore = projected.length > items.length;
        return { version: 1, items, hasMore,
          nextCursor: hasMore ? (first.type === 'work' ? first.summary.firstMessageId : first.messages[0].id) : null };
      }
      case 'local-db:messages:work-details': {
        const rows = messages.get(args[0] as string) ?? [];
        const ref = args[1] as { firstMessageId: string; lastMessageId: string };
        return { version: 1, messages: rows.slice(rows.findIndex((row) => row.id === ref.firstMessageId), rows.findIndex((row) => row.id === ref.lastMessageId) + 1), hasMore: false, nextCursor: null };
      }
      case 'local-db:messages:list': {
        const sid = args[0] as string;
        const opts = (args[1] ?? {}) as { limit?: number };
        const all = messages.get(sid) ?? [];
        return opts.limit ? all.slice(-opts.limit) : all;
      }
      case 'local-db:sessions:get':
        return meta(args[0] as string);
      case 'local-db:sessions:list':
        return [...sessionsMeta.keys()].filter(id => !activeListIds || activeListIds.has(id))
          .map((id) => ({ id, ...meta(id) }) as unknown as Session);
      case 'maker:create-session': {
        const opts = (args[0] ?? {}) as Record<string, unknown>;
        const id = `remote-sess-${sessionsMeta.size + 1}`;
        sessionsMeta.set(id, { ...opts });
        messages.set(id, []);
        return { sessionId: id };
      }
      case 'maker:input:get-projection':
        return emptyProjection(args[0] as string);
      default:
        return null;
    }
  });

  return {
    deviceId,
    deviceName,
    setActiveList: (ids: string[]) => { activeListIds = new Set(ids); },
    enableHistoryView: (streaming = false) => { historyViewEnabled = true; historyViewStreaming = streaming; },
    disableHistoryView: () => { historyViewEnabled = false; },
    invoke,
    registerPush(cb: (p: RemotePush) => void): () => void {
      pushCb = (push) => cb({ ...push, ownerStamp: push.ownerStamp ?? TEST_OWNER_STAMP });
      return () => {
        pushCb = null;
      };
    },
    push(channel: string, payload: unknown, sourceDeviceId = deviceId): void {
      pushCb?.({ deviceId: sourceDeviceId, channel, payload });
    },
    seedSession(sid: string, m: Record<string, unknown> = {}, history: Message[] = []): void {
      sessionsMeta.set(sid, m);
      messages.set(sid, [...history]);
    },
    hostMessage(sid: string, msg: Message, opts?: { lossy?: boolean }): void {
      const arr = messages.get(sid) ?? [];
      arr.push(msg);
      messages.set(sid, arr);
      if (!opts?.lossy) pushCb?.({ deviceId, channel: 'local-db:messages:created', payload: { sessionId: sid, message: msg } });
    },
    hostDelete(sid: string, clientIds: string[]): void {
      messages.set(sid, (messages.get(sid) ?? []).filter((row) => !clientIds.includes(row.clientId)));
      pushCb?.({ deviceId, channel: 'local-db:messages:deleted', payload: { sessionId: sid, clientIds } });
    },
    hostPatch(sid: string, patch: Record<string, unknown>): void {
      sessionsMeta.set(sid, { ...(sessionsMeta.get(sid) ?? {}), ...patch });
      pushCb?.({ deviceId, channel: 'local-db:sessions:patched', payload: { sessionId: sid, patch } });
    },
    hostSessionSpend(sid: string, totalCostUsd: number): void {
      sessionsMeta.set(sid, { ...(sessionsMeta.get(sid) ?? {}), totalCostUsd });
      pushCb?.({ deviceId, channel: 'usage:session-spend-changed', payload: { sessionId: sid, totalCostUsd } });
    },
    hostSessionTokens(sid: string, totalTokens: number): void {
      sessionsMeta.set(sid, { ...(sessionsMeta.get(sid) ?? {}), totalTokenUsage: totalTokens });
      pushCb?.({ deviceId, channel: 'usage:session-tokens-changed', payload: { sessionId: sid, totalTokens } });
    },
  };
}

type FakeHost = ReturnType<typeof makeFakeHost>;

function stubElectronApi(host: FakeHost): void {
  const fanOut = () => () => () => {};
  (globalThis as { window?: unknown }).window = {
    electronAPI: {
      remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
      maker: {
        onEvent: fanOut(),
        onStatusChanged: fanOut(),
        onInputProjection: fanOut(),
        onInteractionRequest: fanOut(),
        onInteractionDismissed: fanOut(),
        input: { getProjection: vi.fn(async (s: string) => emptyProjection(s)) },
      },
      localDb: { messages: { onCreated: fanOut() } },
      onUsageMessageTurnCost: fanOut(),
      deviceLink: {
        invoke: host.invoke,
        onRemotePush: (cb: (p: RemotePush) => void) => host.registerPush(cb),
        onStatusChanged: fanOut(),
        onPresenceChanged: fanOut(),
      },
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

const DEVICE_ID = 'dev-ctrl-scn';
let n = 0;
const sid = () => `ctrl-scn-${n++}`;

let host: FakeHost;

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration(TEST_OWNER_STAMP.dataOwnerId, TEST_OWNER_STAMP.ownerGeneration);
  host = makeFakeHost(DEVICE_ID, 'Mac A');
  stubElectronApi(host);
  makerChatStore.initGlobalListeners();
});

afterEach(() => {
  setRemoteReseedImpl(null);
  setRemoteSessionBootstrapRetryImpl(null);
  clearRemoteSessionActivity();
  makerChatStore.__resetRemoteTerminalTombstonesForTest();
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  delete (globalThis as { window?: unknown }).window;
  vi.clearAllMocks();
  dataOwnerTesting.reset();
});

describe('device-link controller mirror — end-to-end scenarios', () => {
  it.each(['rollback', 'rearchived', 'deleted', 'owner', 'removed device', 'other device'])(
    'does not recover a blocked completion across %s',
    (boundary) => {
      const sessionId = sid();
      const active = { id: sessionId, status: 'active' } as Session;
      const replay = vi.fn();
      setRemoteSessionBootstrapRetryImpl(replay);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, host.deviceName, [active]);
      host.hostPatch(sessionId, { status: 'archived' });
      host.hostPatch(sessionId, { status: 'active' });
      host.push('local-db:sessions:activity', { sessionId, phase: 'completed', attention: true, completionToken: 'old' });
      if (boundary === 'rollback') {
        const token = remoteProjectsStore.beginPendingStatus(DEVICE_ID, sessionId, 'active');
        remoteProjectsStore.rollbackPendingStatus(token);
      } else if (boundary === 'other device') {
        remoteProjectsStore.setDeviceSessions('other', 'Other', [active]);
        makerChatStore.releaseRemoteArchivedTombstone(sessionId, 'other');
      } else {
        if (boundary === 'owner') setDataOwnerGeneration('next-owner');
        if (boundary === 'removed device') remoteProjectsStore.removeDevice(DEVICE_ID);
        if (boundary === 'rearchived') host.hostPatch(sessionId, { status: 'archived' });
        if (boundary === 'deleted') host.hostPatch(sessionId, { status: 'deleted' });
        remoteProjectsStore.setDeviceSessions(DEVICE_ID, host.deviceName, [active]);
      }
      expect(replay).not.toHaveBeenCalled();
      expect(getRemoteSessionActivity(sessionId, DEVICE_ID)).toBeUndefined();
      expect(getRemoteSessionActivity(sessionId, 'other')).toBeUndefined();
    },
  );

  it('requests one current snapshot per restored device and never reuses a dropped completion already read there', () => {
    const rows = [sid(), sid()].map(id => ({ id, status: 'active' } as Session));
    const replay = vi.fn(() => {
      for (const { id } of rows) host.push('local-db:sessions:activity', { sessionId: id, phase: 'completed', attention: false });
    });
    setRemoteSessionBootstrapRetryImpl(replay);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, host.deviceName, rows);
    for (const { id } of rows) {
      host.hostPatch(id, { status: 'archived' });
      host.hostPatch(id, { status: 'active' });
      host.push('local-db:sessions:activity', { sessionId: id, phase: 'completed', attention: true, completionToken: 'old' });
    }
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, host.deviceName, rows);
    expect(replay).toHaveBeenCalledTimes(1);
    for (const { id } of rows) expect(getRemoteSessionActivity(id, DEVICE_ID)).toBeUndefined();
  });

  it('keeps a deletion on another device independent of the confirmed restore of the same id', () => {
    const sessionId = sid();
    const replay = vi.fn();
    setRemoteSessionBootstrapRetryImpl(replay);
    host.hostPatch(sessionId, { status: 'archived' });
    const completion = { sessionId, phase: 'completed', attention: true, completionToken: 'new' };
    host.push('local-db:sessions:activity', completion);
    host.push('local-db:sessions:patched', { sessionId, patch: { status: 'deleted' } }, 'other');
    makerChatStore.releaseRemoteArchivedTombstone(sessionId, DEVICE_ID);
    makerChatStore.releaseRemoteArchivedTombstone(sessionId, 'other');
    host.push('local-db:sessions:activity', completion, 'other');
    expect(replay.mock.calls).toEqual([[DEVICE_ID, 'resubscribe']]);
    expect(getRemoteSessionActivity(sessionId, 'other')).toBeUndefined();
  });

  it.each(['before', 'after'])('shows a background completion arriving %s the restored list and clears it on read', async (order) => {
    const sessionId = sid();
    host.seedSession(sessionId, {
      title: 'Restored task', model: 'fixture', workingDir: null, status: 'active', parentSessionId: 'parent',
      createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z',
    }, [dbMessage(sessionId, 'answer', 'answer', '2026-12-11T00:00:01Z')]);
    host.enableHistoryView();
    const refresh = () => refreshRemoteDeviceSessions(DEVICE_ID, host.deviceName, { scope: 'sessions' });
    expect(await refresh()).toBe('ok');
    let pending: Promise<unknown> | undefined;
    setRemoteReseedImpl(() => { pending = refresh(); });
    const complete = (completionToken: string) => host.push('local-db:sessions:activity', {
      sessionId, phase: 'completed', attention: true, completionToken,
    });
    const replay = vi.fn(() => complete('new'));
    setRemoteSessionBootstrapRetryImpl(replay);
    host.hostPatch(sessionId, { status: 'archived' });
    host.hostPatch(sessionId, { status: 'active' });
    if (order === 'before') {
      complete('new');
      complete('stale');
    }
    expect(replay).not.toHaveBeenCalled();
    expect(getRemoteSessionActivity(sessionId, DEVICE_ID)).toBeUndefined();
    expect(await pending).toBe('ok');
    if (order === 'after') complete('new');
    const deviceDot = () => aggregateDeviceLamps(remoteProjectsStore.getMergedRemoteSessions(), {
      runningSessionIds: new Set(), notifications: new Set(), attentionKinds: new Map(), urgentSessionIds: new Set(),
    }).get(DEVICE_ID)?.dotTone;
    expect(getRemoteSessionActivity(sessionId, DEVICE_ID)?.completionToken).toBe('new');
    expect(remoteLampOf(sessionId, DEVICE_ID)?.tone).toBe('done');
    expect(deviceDot()).toBe('done');
    expect(replay).toHaveBeenCalledTimes(order === 'before' ? 1 : 0);
    if (order === 'before') expect(replay).toHaveBeenCalledWith(DEVICE_ID, 'resubscribe');
    await makerChatStore.ensureInitialMessages(sessionId);
    await flush();
    clearSystemSessionAttention(sessionId);
    setRemoteReceiptDisplayReady(sessionId, true);
    await makerChatStore.reconcileRemoteMessages(sessionId);
    await flush();
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'notification:clear-session-attention', [sessionId, 'passive', 'new']);
    complete('new');
    expect(remoteLampOf(sessionId, DEVICE_ID)).toBeNull();
    expect(deviceDot()).toBeNull();
    setRemoteReceiptDisplayReady(sessionId, false);
    makerChatStore.purgeSession(sessionId);
  });

  it.each(['error', 'needs-interaction'] as const)('recovers a background %s attention arriving during restore', (phase) => {
    const sessionId = sid();
    const active = { id: sessionId, status: 'active' } as Session;
    const activity = phase === 'error'
      ? { sessionId, phase, attention: true, errorOccurredAtMs: Date.now(), lastActivityAtMs: Date.now() }
      : { sessionId, phase, attention: true, interactionKind: 'permission' };
    const replay = vi.fn(() => host.push('local-db:sessions:activity', activity));
    setRemoteSessionBootstrapRetryImpl(replay);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, host.deviceName, [active]);
    host.hostPatch(sessionId, { status: 'archived' });
    host.hostPatch(sessionId, { status: 'active' });
    host.push('local-db:sessions:activity', activity);
    expect(getRemoteSessionActivity(sessionId, DEVICE_ID)).toBeUndefined();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, host.deviceName, [active]);
    expect(replay).toHaveBeenCalledWith(DEVICE_ID, 'resubscribe');
    expect(getRemoteSessionActivity(sessionId, DEVICE_ID)?.phase).toBe(phase);
  });

  it('consumes identity-free list invalidation without overriding a verified home or deleting old companion history', async () => {
    const canonical = sid();
    const ordinary = sid();
    const row = { title: 'Fixture', model: 'fixture', workingDir: null, status: 'active',
      createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z' };
    host.seedSession(canonical, { ...row, id: canonical, source: 'bot' });
    host.seedSession(ordinary, { ...row, id: ordinary, source: 'desktop' });
    const original = await host.invoke(DEVICE_ID, 'local-db:sessions:list', []) as Session[];
    remoteProjectsStore.setDeviceSessions('new-home', 'New home', [original[0]]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, host.deviceName, original);
    expect(remoteProjectsStore.getSessionDeviceId(canonical)).toBe(DEVICE_ID);
    remoteProjectsStore.pinSessionOrigin('new-home', canonical);
    host.setActiveList([ordinary]);
    let pending: Promise<unknown> | undefined;
    setRemoteReseedImpl((deviceId, status) => {
      pending = refreshRemoteDeviceSessions(deviceId, host.deviceName, { status });
    });
    host.push('local-db:sessions:created', {});
    expect(pending).toBeDefined();
    expect(await pending).toBe('ok');
    expect(remoteProjectsStore.getSessionDeviceId(canonical)).toBe('new-home');
    expect(remoteProjectsStore.getDeviceSessions(DEVICE_ID).map(session => session.id)).toEqual([ordinary, canonical]);
    expect(await host.invoke(DEVICE_ID, 'local-db:sessions:get', [canonical])).toMatchObject({ id: canonical, status: 'active' });
    host.setActiveList([canonical, ordinary]);
    host.push('local-db:sessions:created', {});
    await pending;
    expect(remoteProjectsStore.getDeviceSessions(DEVICE_ID).map(session => session.id)).toEqual([canonical, ordinary]);
    expect(remoteProjectsStore.getSessionDeviceId(canonical)).toBe('new-home');
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    host.setActiveList([ordinary]);
    remoteProjectsStore.setDeviceSessions('new-home', 'New home', [original[0]]);
    expect(await refreshRemoteDeviceSessions(DEVICE_ID, host.deviceName)).toBe('ok');
    expect(remoteProjectsStore.getSessionDeviceId(canonical)).toBe('new-home');
    expect(remoteProjectsStore.getDeviceSessions(DEVICE_ID).map(session => session.id)).toEqual([ordinary]);
  });

  it.each(['success', 'force', 'hidden', 'page-failed', 'interaction-failed', 'replaced'])(
    'releases history-view read receipts only after visible successful reconciliation: %s',
    async (scenario) => {
      const s = sid();
      host.enableHistoryView();
      host.seedSession(s, {}, [dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:00Z')]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      await makerChatStore.ensureInitialMessages(s);
      await flush();
      const view = getRemoteHistoryView(s)!;
      expect(view.getSnapshot().ready).toBe(true);
      const original = host.invoke.getMockImplementation()!;
      let finish!: () => void;
      host.invoke.mockImplementation(async (device, channel, args) => {
        if (channel === 'local-db:messages:view') {
          await new Promise<void>((done) => { finish = done; });
          if (scenario === 'page-failed') throw new Error('history unavailable');
        }
        if (channel === 'maker:get-pending-interactions' && scenario === 'interaction-failed') {
          throw new Error('interactions unavailable');
        }
        return original(device, channel, args);
      });
      const receipts = () => host.invoke.mock.calls.filter(([, channel]) => channel === 'notification:clear-session-attention');
      clearSystemSessionAttention(s);
      setRemoteReceiptDisplayReady(s, scenario !== 'hidden');
      const sync = makerChatStore.reconcileRemoteMessages(s, { force: scenario === 'force' });
      const settled = sync.catch(() => false);
      await flush();
      expect(receipts()).toHaveLength(0);
      if (scenario === 'replaced') view.setActive(false);
      finish();
      await settled;
      await flush();
      if (scenario === 'success' || scenario === 'force') {
        expect(receipts()).toEqual([[DEVICE_ID, 'notification:clear-session-attention', [s, 'passive']]]);
      } else {
        expect(receipts()).toHaveLength(0);
      }
      setRemoteReceiptDisplayReady(s, false);
      view.setActive(false);
    },
  );

  it('defers the history-view mirror write out of the publish stack', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'first', 'first', '2026-06-15T00:00:00Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    const leave = makerChatStore.enterView(s);
    let off = () => {};
    let offView = () => {};
    try {
      makerChatStore.ensureInitialMessages(s);
      await flush();
      const view = getRemoteHistoryView(s)!;
      expect(view.getSnapshot().ready).toBe(true);
      const notify = vi.fn();
      const publishNotified: boolean[] = [];
      off = makerChatStore.subscribe(s, notify);
      offView = view.subscribe(() => publishNotified.push(notify.mock.calls.length > 0));
      host.seedSession(s, {}, [
        dbMessage(s, 'first', 'first', '2026-06-15T00:00:00Z'),
        dbMessage(s, 'second', 'second', '2026-06-15T00:00:01Z'),
      ]);
      const read = view.refresh();
      expect(notify).not.toHaveBeenCalled();
      await read;
      expect(publishNotified.length).toBeGreaterThanOrEqual(2);
      expect(publishNotified.every((notified) => notified === false)).toBe(true);
      expect(notify).toHaveBeenCalled();
      expect(makerChatStore.getSnapshot(s).messages.map((message) => message.clientId))
        .toEqual(['client-first', 'client-second']);
      notify.mockClear();
      await view.refresh();
      await flush();
      expect(notify).not.toHaveBeenCalled();
    } finally {
      offView();
      off();
      leave();
    }
  });

  it('keeps the pending-error leave cleanup when a mirror was already queued', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'question', 'question', '2026-06-15T00:00:00Z', 'user')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    const leave = makerChatStore.enterView(s);
    try {
      makerChatStore.ensureInitialMessages(s);
      await flush();
      expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);
      host.push('maker:input:projection', { ...emptyProjection(s), error: 'remote failure' });
      host.push('maker:event', {
        sessionId: s,
        persistId: 'err-1',
        event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message: 'remote failure' } },
      });
      host.push('local-db:session:error-persisted', { sessionId: s, persistId: 'err-1' });
      expect(makerChatStore.getSnapshot(s).error).toBe('remote failure');
      leave();
      await flush();
      expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(false);
      expect(makerChatStore.getSnapshot(s).error).toBeNull();
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  it('releases the raw pagination lock when the history view falls back', async () => {
    const s = sid();
    host.enableHistoryView();
    const rows = Array.from({ length: 30 }, (_, index) => dbMessage(s, String(index), 'visible',
      new Date(1_750_000_000_000 + index * 1000).toISOString(), 'user'));
    host.seedSession(s, {}, rows);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const view = getRemoteHistoryView(s)!;
    expect(view.getSnapshot().hasMore).toBe(true);
    const invoke = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (channel === 'local-db:messages:view' && (args[1] as { before?: string })?.before) {
        throw new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
      }
      return invoke(device, channel, args);
    });
    try {
      await makerChatStore.loadOlderMessages(s).catch(() => false);
      await flush();
      expect(getRemoteHistoryView(s)).not.toBe(view);
      expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(false);
    } finally {
      host.invoke.mockImplementation(invoke);
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['covered', 'uncovered'])('reads the latest page once per durable push (%s)', async (scenario) => {
    vi.useFakeTimers();
    const s = sid();
    let leave: (() => void) | undefined;
    try {
      host.enableHistoryView();
      host.seedSession(s, {}, [dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:00Z')]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      leave = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(getRemoteHistoryView(s)!.getSnapshot().ready).toBe(true);
      const reads = () => host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
      const interactions = () => host.invoke.mock.calls.filter(([, channel]) => channel === 'maker:get-pending-interactions').length;
      await vi.advanceTimersByTimeAsync(10);
      const readsBefore = reads();
      const interactionsBefore = interactions();
      const next = dbMessage(s, 'next', 'next answer', '2026-06-15T00:00:01Z');
      if (scenario === 'covered') {
        host.hostMessage(s, next);
        await vi.advanceTimersByTimeAsync(600);
        expect(reads()).toBe(readsBefore + 1);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reads()).toBe(readsBefore + 1);
        expect(interactions()).toBe(interactionsBefore);
      } else {
        host.hostMessage(s, next, { lossy: true });
        host.push('maker:event', { sessionId: s, persistId: 'client-next',
          event: { type: 'text', source: 'claude-code', data: { text: 'next answer', isFinal: true } } });
        await vi.advanceTimersByTimeAsync(600);
        expect(reads()).toBe(readsBefore);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reads()).toBe(readsBefore + 1);
        expect(interactions()).toBe(interactionsBefore + 1);
      }
      expect(getRemoteHistoryView(s)!.getSnapshot().items.flatMap((item) => item.type === 'messages' ? item.messages : [])
        .map((row) => row.content)).toContain('next answer');
    } finally {
      leave?.();
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it.each(['read-failed', 'later-push'])('repairs when the covering read cannot certify the push (%s)', async (scenario) => {
    vi.useFakeTimers();
    const s = sid();
    let leave: (() => void) | undefined;
    try {
      host.enableHistoryView();
      host.seedSession(s, {}, [dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:00Z')]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      leave = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(getRemoteHistoryView(s)!.getSnapshot().ready).toBe(true);
      const reads = () => host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
      await vi.advanceTimersByTimeAsync(10);
      const readsBefore = reads();
      const next = dbMessage(s, 'next', 'next answer', '2026-06-15T00:00:01Z');
      if (scenario === 'read-failed') {
        const original = host.invoke.getMockImplementation()!;
        let failNext = true;
        host.invoke.mockImplementation(async (device, channel, args) => {
          if (channel === 'local-db:messages:view' && failNext) { failNext = false; throw new Error('link hiccup'); }
          return original(device, channel, args);
        });
        host.hostMessage(s, next);
        await vi.advanceTimersByTimeAsync(599);
        expect(reads()).toBe(readsBefore + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(reads()).toBe(readsBefore + 2);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reads()).toBe(readsBefore + 2);
      } else {
        host.hostMessage(s, dbMessage(s, 'early', 'early answer', '2026-06-15T00:00:00.500Z'));
        await vi.advanceTimersByTimeAsync(600);
        expect(reads()).toBe(readsBefore + 1);
        host.hostMessage(s, next, { lossy: true });
        host.push('maker:event', { sessionId: s, persistId: 'client-next',
          event: { type: 'text', source: 'claude-code', data: { text: 'next answer', isFinal: true } } });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(reads()).toBe(readsBefore + 2);
      }
      expect(getRemoteHistoryView(s)!.getSnapshot().items.flatMap((item) => item.type === 'messages' ? item.messages : [])
        .map((row) => row.content)).toContain('next answer');
    } finally {
      leave?.();
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it.each(['success', 'failed', 'hidden', 'collapsed'])(
    'waits for refreshed expanded details before releasing a read receipt: %s', async (scenario) => {
      const s = sid();
      host.enableHistoryView(true);
      const user = dbMessage(s, 'question', 'question', '2026-09-08T00:00:00Z', 'user');
      const thought = (text: string) => ({
        ...dbMessage(s, 'thought', '', '2026-09-08T00:00:01Z', 'thinking'),
        content: { kind: 'thinking', text, durationMs: 2000, finishedAt: Date.parse('2026-09-08T00:00:03Z') },
      });
      host.seedSession(s, {}, [user, thought('old thought')]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      await makerChatStore.ensureInitialMessages(s);
      await flush();
      const view = getRemoteHistoryView(s)!;
      const group = view.getSnapshot().items.find((item) => item.type === 'work')!;
      view.setExpanded(group.key, true);
      await flush();
      expect(view.getSnapshot().details.get(group.key)?.complete).toBe(true);
      host.seedSession(s, {}, [user, thought('updated thought')]);
      const original = host.invoke.getMockImplementation()!;
      let finish!: () => void;
      host.invoke.mockImplementation(async (...args) => {
        if (args[1] === 'local-db:messages:work-details') {
          await new Promise<void>((resolve) => { finish = resolve; });
          if (scenario === 'failed') throw new Error('details unavailable');
        }
        return original(...args);
      });
      clearSystemSessionAttention(s);
      setRemoteReceiptDisplayReady(s, true);
      const receipts = () => host.invoke.mock.calls.filter(([, channel]) => channel === 'notification:clear-session-attention');
      const sync = makerChatStore.reconcileRemoteMessages(s);
      await flush();
      expect(finish).toBeTypeOf('function');
      expect(receipts()).toHaveLength(0);
      if (scenario === 'hidden') view.setActive(false);
      if (scenario === 'collapsed') view.setExpanded(group.key, false);
      finish();
      await sync;
      expect(receipts()).toHaveLength(scenario === 'success' || scenario === 'collapsed' ? 1 : 0);
      setRemoteReceiptDisplayReady(s, false);
      makerChatStore.purgeSession(s);
    },
  );

  it('does not certify a history page that was already in flight before the read receipt', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:00Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    await makerChatStore.ensureInitialMessages(s);
    await flush();
    const view = getRemoteHistoryView(s)!;
    const original = host.invoke.getMockImplementation()!;
    const finishes: Array<() => void> = [];
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (channel === 'local-db:messages:view') await new Promise<void>((done) => { finishes.push(done); });
      return original(device, channel, args);
    });
    const oldPage = view.refresh();
    await flush();
    clearSystemSessionAttention(s);
    setRemoteReceiptDisplayReady(s, true);
    const sync = makerChatStore.reconcileRemoteMessages(s);
    const receipts = () => host.invoke.mock.calls.filter(([, channel]) => channel === 'notification:clear-session-attention');
    finishes[0]();
    await oldPage;
    await flush();
    expect(receipts()).toHaveLength(0);
    expect(finishes).toHaveLength(2);
    finishes[1]();
    await sync;
    expect(receipts()).toEqual([[DEVICE_ID, 'notification:clear-session-attention', [s, 'passive']]]);
    setRemoteReceiptDisplayReady(s, false);
    view.setActive(false);
  });

  it('keeps the existing mirror when an old Host rejects history-view and raw fallback fails', async () => {
    const s = sid();
    const cached = dbMessage(s, 'cached', 'usable offline history', '2026-09-08T00:00:00Z');
    vi.mocked(readCachedMessages).mockResolvedValue([cached]);
    host.seedSession(s);
    const original = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation((...args) => {
      if (args[1] === 'local-db:messages:list') return Promise.reject(new Error('raw fallback timed out'));
      return original(...args);
    });
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await vi.waitFor(() => expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything()));
    await flush();
    expect(clearCachedMessages).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(s).messages.map((row) => row.content)).toContain('usable offline history');
    makerChatStore.purgeSession(s);
    vi.mocked(readCachedMessages).mockResolvedValue([]);
  });

  it('keeps the real sent row reserved through DB echo until history takes ownership', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const original = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation((...args) => args[1] === 'maker:input:enqueue'
      ? Promise.resolve(emptyProjection(s)) : original(...args));
    await makerChatStore.sendMessage(s, 'keep my message', 'claude', '', 'default', '/remote/project');
    const sent = makerChatStore.getSnapshot(s).messages.find((row) => row.content === 'keep my message')!;
    expect(sent.localSendPrecedingClientIds).toBeDefined();
    host.hostMessage(s, { ...dbMessage(s, 'sent-db', 'keep my message', '2026-09-17T00:00:00Z', 'user'), clientId: sent.clientId });
    await flush();
    const echoed = makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === sent.clientId)!;
    expect(echoed.isPendingPersist).toBeUndefined();
    expect(echoed.localSendPrecedingClientIds).toBeDefined();
    await getRemoteHistoryView(s)!.refresh();
    const final = makerChatStore.getSnapshot(s).messages.filter((row) => row.clientId === sent.clientId);
    expect(final).toHaveLength(1);
    expect(final[0].localSendPrecedingClientIds).toBeUndefined();
    makerChatStore.purgeSession(s);
  });

  it.each([false, true])('reconciles an external queue departure without a local pending bubble (persisted=%s)', async (persisted) => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const queued = {
      clientId: 'scheduled-input', text: 'Check the PR', persistedContent: 'Check the PR',
      chatMessage: { clientId: 'scheduled-input', role: 'user', content: 'Check the PR', createdAt: '2026-09-17T00:00:00Z' },
    };
    host.push('maker:input:projection', { ...emptyProjection(s), pendingQueue: [queued] });
    expect(makerChatStore.getSnapshot(s).pendingQueue).toHaveLength(1);
    const origin = { kind: 'scheduler' as const, scheduleId: 'schedule', scheduleName: 'PR check', runId: 'run' };
    if (persisted) host.hostMessage(s, {
      ...dbMessage(s, 'scheduled-db', 'Check the PR', '2026-09-17T00:00:00Z', 'user'),
      clientId: queued.clientId, agentMeta: { origin },
    }, { lossy: true });
    host.push('maker:input:projection', emptyProjection(s));
    expect(makerChatStore.getSnapshot(s).messages).toEqual([]);
    await flush(); await flush();
    const rows = makerChatStore.getSnapshot(s).messages;
    if (!persisted) {
      expect(rows).toEqual([]);
      makerChatStore.purgeSession(s);
      return;
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ automationOrigin: origin });
    expect(rows[0].isPendingPersist).toBeUndefined();
    expect(rows[0].localSendPrecedingClientIds).toBeUndefined();
    makerChatStore.purgeSession(s);
  });

  it('reserves a queued send whose DB echo beats the dispatch projection', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const original = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation((...args) => args[1] === 'maker:input:enqueue'
      ? Promise.resolve({ ...emptyProjection(s), pendingQueue: [(args[2] as unknown[])[1]] })
      : original(...args));
    await makerChatStore.sendMessage(s, 'queued on host', 'claude', '', 'default', '/remote/project');
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(s).pendingQueue.filter((item) => !item.isPendingEnqueue)).toHaveLength(1));
    const queued = makerChatStore.getSnapshot(s).pendingQueue[0];
    host.hostMessage(s, { ...dbMessage(s, 'queued-db', 'queued on host', '2026-09-17T00:00:00Z', 'user'), clientId: queued.clientId });
    await flush();
    const echoed = makerChatStore.getSnapshot(s);
    expect(echoed.pendingQueue).toEqual([]);
    expect(echoed.messages.find((row) => row.clientId === queued.clientId)?.localSendPrecedingClientIds).toBeDefined();
    await getRemoteHistoryView(s)!.refresh();
    const final = makerChatStore.getSnapshot(s).messages.filter((row) => row.clientId === queued.clientId);
    expect(final).toHaveLength(1);
    expect(final[0].localSendPrecedingClientIds).toBeUndefined();
    makerChatStore.purgeSession(s);
  });

  it('does not lose repair signals received while the first historical page is in flight', async () => {
    const s = sid();
    const old = dbMessage(s, 'h1', 'old page', '2026-09-08T00:00:00Z');
    host.seedSession(s, {}, [old]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    let resolveFirst!: (rows: Message[]) => void;
    const first = new Promise<Message[]>((resolve) => { resolveFirst = resolve; });
    const original = host.invoke.getMockImplementation()!;
    let hold = true;
    host.invoke.mockImplementation((...args) => {
      if (args[1] === 'local-db:messages:list' && hold) { hold = false; return first; }
      return original(...args);
    });
    makerChatStore.ensureInitialMessages(s);
    await flush();
    host.hostMessage(s, dbMessage(s, 'missed', 'new history', '2026-09-08T00:00:01Z'), { lossy: true });
    host.push('maker:session-sync', { sessionId: s, event: { type: 'text' }, resyncRequired: true });
    host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    resolveFirst([old]);
    await flush();
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.map((message) => message.content)).toEqual(['old page', 'new history']);
    expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list')).toHaveLength(2);
  });

  it.each([[false, false, false], [false, true, false], [true, false, false], [true, true, false], [true, false, true], [true, true, true], [true, false, 'during'], [true, true, 'during']])('hands lost terminal text to history (projected=%s, concurrent=%s, inactive=%s)', async (projected, concurrent, inactive) => {
    const s = sid();
    if (projected) host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'h1', 'history', '2026-09-08T00:00:00Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    host.push('maker:event', { sessionId: s, event: { type: 'status', data: { status: 'Running', isRunning: true } } });
    host.push('maker:session-sync', { sessionId: s, persistId: 'live', event: {
      type: 'text', data: { text: 'prefix', isFinal: false, isFullText: true },
    } });
    const durable = { ...dbMessage(s, 'live-db', 'prefix complete', '2026-09-08T00:00:02Z'), clientId: 'live' };
    let finish!: (rows: Message[]) => void;
    const pending = new Promise<Message[]>((resolve) => { finish = resolve; });
    const original = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation((...args) => {
      if (args[1] === 'local-db:messages:list') return pending;
      if (args[1] === 'local-db:messages:view') return pending.then((rows) => ({
        version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null,
      }));
      return original(...args);
    });
    if (inactive === true) makerChatStore.leaveView(s);
    host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    if (inactive) {
      await flush();
      if (inactive === 'during') makerChatStore.leaveView(s);
      expect(getRemoteHistoryView(s)?.isActive()).toBe(false);
      makerChatStore.enterView(s);
    }
    await flush();
    if (concurrent) {
      host.push('maker:event', { sessionId: s, persistId: 'live', event: {
        type: 'text', data: { text: ' newer', isFinal: false },
      } });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    finish([durable]);
    await flush();
    await flush();
    await flush();
    await flush();
    const row = makerChatStore.getSnapshot(s).messages.find((message) => message.clientId === 'live');
    expect(row?.content).toBe(concurrent ? 'prefix newer' : 'prefix complete');
    expect(row?.isStreaming).toBe(concurrent);
    if (projected) {
      const view = getRemoteHistoryView(s)!;
      const handoff = new HistoryViewHandoff<HistoryChatMessage>((message) => message.isStreaming === true);
      const raw = makerChatStore.getSnapshot(s).messages.map((message) => ({ ...message, id: message.id ?? message.clientId, createdAt: message.createdAt ?? '' }));
      const rendered = handoff.reconcile(view.getSnapshot(), raw);
      expect(rendered.messages.find((message) => message?.clientId === 'live')?.content).toBe(concurrent ? 'prefix newer' : 'prefix complete');
    }
  });

  it.each(['resume', 'force', 'resync'] as const)('keeps live thinking receptive to deltas after HistoryView recovery (%s)', async (recovery) => {
    const s = sid();
    const startedAt = Date.parse('2026-09-08T00:00:01Z');
    const user = dbMessage(s, 'question', 'question', '2026-09-08T00:00:00Z', 'user');
    host.enableHistoryView(true);
    host.seedSession(s, {}, [user]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    const leave = makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const thinking = (data: Record<string, unknown>) => host.push('maker:event', {
      sessionId: s, event: { type: 'thinking', source: 'claude-code', agentMeta: { parentUuid: 'toolu_worker' }, data: { blockId: 'live-thought', ...data } },
    });
    host.push('maker:event', { sessionId: s, event: { type: 'status', data: { status: 'Running', isRunning: true } } });
    thinking({ stage: 'start', startedAt });
    thinking({ stage: 'delta', text: 'current thought' });
    const current = () => makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'live-thought');
    await vi.waitFor(() => {
      expect(current()).toMatchObject({ content: 'current thought', isStreaming: true, thinkingStartedAt: startedAt });
    });
    const liveSnapshot: Message = {
      ...dbMessage(s, 'history-live:live-thought', '', new Date(startedAt).toISOString(), 'thinking'),
      clientId: 'live-thought', agentMeta: { parentUuid: 'toolu_worker' },
      content: { kind: 'thinking', text: 'current thought', durationMs: 0 },
    };
    host.seedSession(s, {}, [user, liveSnapshot]);
    if (recovery === 'resume') { leave(); makerChatStore.enterView(s); }
    else if (recovery === 'force') await makerChatStore.reconcileRemoteMessages(s, { force: true });
    else host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    await flush(); await flush();
    expect(JSON.stringify(getRemoteHistoryView(s)!.getSnapshot().items)).toContain('history-live:live-thought');
    expect(current()).toMatchObject({ content: 'current thought', isStreaming: true, thinkingStartedAt: startedAt });
    thinking({ stage: 'delta', text: ' continues' });
    await vi.waitFor(() => {
      expect(current()).toMatchObject({ content: 'current thought continues', isStreaming: true });
    });
    expect(makerChatStore.getSnapshot(s).messages.filter(row => row.clientId === 'live-thought')).toHaveLength(1);

    host.seedSession(s, {}, [user, { ...liveSnapshot, id: 'stored-thought',
      content: { kind: 'thinking', text: 'completed thought', durationMs: 2000, finishedAt: startedAt + 2000 } }]);
    await makerChatStore.reconcileRemoteMessages(s, { force: true });
    expect(current()).toMatchObject({ content: 'completed thought', isStreaming: false, thinkingDurationMs: 2000 });
    makerChatStore.purgeSession(s);
  });

  it.each(['force', 'resync', 'snapshot-resync', 'newer-live'] as const)(
    'waits for expanded work details to heal a lost terminal row (%s)', async (recovery) => {
    const s = sid();
    host.enableHistoryView(true);
    const startedAt = Date.parse('2026-09-08T00:00:01Z');
    const user = dbMessage(s, 'question', 'question', '2026-09-08T00:00:00Z', 'user');
    host.seedSession(s, {}, [user]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    host.push('maker:event', { sessionId: s, event: { type: 'status', data: { status: 'Running', isRunning: true } } });
    const thinking = (data: Record<string, unknown>) => host.push('maker:event', {
      sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', ...data } },
    });
    thinking({ stage: 'start', startedAt });
    thinking({ stage: 'delta', text: 'stale thought' });
    const thought = () => makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'client-thought');
    const durable = { ...dbMessage(s, 'thought', '', new Date(startedAt).toISOString(), 'thinking'),
      content: { kind: 'thinking', text: 'sealed thought', durationMs: 2000, finishedAt: startedAt + 2000 } };
    host.seedSession(s, {}, [user, durable, dbMessage(s, 'current', '# Current answer\nold text', '2026-09-08T00:00:04Z')]);
    const snapshot = (resyncRequired: boolean) => host.push('maker:session-sync', {
      sessionId: s, persistId: 'client-current', resyncRequired,
      event: { type: 'text', data: { text: 'current live snapshot', isFullText: true, isFinal: false } },
    });
    snapshot(false);
    const view = getRemoteHistoryView(s)!;
    await view.refresh();
    const group = view.getSnapshot().items.find((item) => item.type === 'work');
    if (!group) throw new Error('Expected an expanded work group');
    const original = host.invoke.getMockImplementation()!;
    let finish!: () => void;
    host.invoke.mockImplementation(async (...args) => {
      const value = await original(...args);
      if (args[1] === 'local-db:messages:work-details') await new Promise<void>(resolve => { finish = resolve; });
      return value;
    });
    view.setExpanded(group.key, true);
    await flush();
    expect(finish).toBeTypeOf('function');
    expect(thought()).toMatchObject({ content: 'stale thought', isStreaming: true });
    let completed = false;
    let pending: Promise<unknown> | undefined;
    if (recovery === 'force') pending = makerChatStore.reconcileRemoteMessages(s, { force: true }).then(() => { completed = true; });
    else if (recovery === 'resync') host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    else snapshot(true);
    await flush(); await flush();
    expect(completed).toBe(false);
    expect(thought()).toMatchObject({ content: 'stale thought', isStreaming: true });
    if (recovery === 'newer-live') thinking({ stage: 'delta', text: ' updated during fetch' });
    finish();
    await pending;
    await flush(); await flush();
    expect(view.getSnapshot().details.get(group.key)?.messages[0]).toMatchObject({ clientId: 'client-thought', content: 'sealed thought' });
    expect(thought()).toMatchObject(recovery === 'newer-live'
      ? { content: 'stale thought updated during fetch', isStreaming: true }
      : { content: 'sealed thought', isStreaming: false, thinkingDurationMs: 2000 });
    if (recovery === 'snapshot-resync' || recovery === 'newer-live') expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === 'client-current')).toMatchObject({
      content: 'current live snapshot', isStreaming: true,
    });
    expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:work-details')).toHaveLength(1);
    expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    makerChatStore.purgeSession(s);
  });

  it('falls back to the authoritative raw window when expanded details fail during force repair', async () => {
    const s = sid();
    host.enableHistoryView(true);
    const user = dbMessage(s, 'question', 'question', '2026-09-08T00:00:00Z', 'user');
    host.seedSession(s, {}, [user]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    host.push('maker:event', { sessionId: s, event: { type: 'status', data: { status: 'Running', isRunning: true } } });
    host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'start', startedAt: Date.now() } } });
    host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'delta', text: 'stale thought' } } });
    const durable = { ...dbMessage(s, 'thought', '', '2026-09-08T00:00:01Z', 'thinking'),
      content: { kind: 'thinking', text: 'sealed thought', durationMs: 2000, finishedAt: Date.parse('2026-09-08T00:00:03Z') } };
    host.seedSession(s, {}, [user, durable]);
    const view = getRemoteHistoryView(s)!;
    await view.refresh();
    const group = view.getSnapshot().items.find((item) => item.type === 'work');
    if (!group) throw new Error('Expected an expanded work group');
    const original = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation(async (...args) => {
      if (args[1] === 'local-db:messages:work-details') throw new Error('transient details timeout');
      return original(...args);
    });
    view.setExpanded(group.key, true);
    await flush();
    await expect(makerChatStore.reconcileRemoteMessages(s, { force: true })).resolves.toBe(true);
    expect(makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'client-thought'))
      .toMatchObject({ content: 'sealed thought', isStreaming: false, thinkingDurationMs: 2000 });
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    makerChatStore.purgeSession(s);
  });

  it.each([false, true])('recovers cancelled work details without reporting incomplete force success (rawFails=%s)', async (rawFails) => {
    const s = sid();
    host.enableHistoryView(true);
    const user = dbMessage(s, 'question', 'question', '2026-09-08T00:00:00Z', 'user');
    host.seedSession(s, {}, [user]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'start', startedAt: Date.parse('2026-09-08T00:00:01Z') } } });
    host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'delta', text: 'stale thought' } } });
    const durable = { ...dbMessage(s, 'thought', '', '2026-09-08T00:00:01Z', 'thinking'),
      content: { kind: 'thinking', text: 'sealed thought', durationMs: 2000, finishedAt: Date.parse('2026-09-08T00:00:03Z') } };
    host.seedSession(s, {}, [user, durable]);
    const view = getRemoteHistoryView(s)!;
    await view.refresh();
    const group = view.getSnapshot().items.find((item) => item.type === 'work')!;
    const original = host.invoke.getMockImplementation()!;
    let finish!: () => void;
    const pendingDetails = new Promise<void>(resolve => { finish = resolve; });
    const detailReads = vi.spyOn(view, 'loadDetails');
    host.invoke.mockImplementation(async (...args) => {
      if (rawFails && args[1] === 'local-db:messages:list') throw new Error('raw history unavailable');
      const value = await original(...args);
      if (args[1] === 'local-db:messages:work-details') await pendingDetails;
      return value;
    });
    view.setExpanded(group.key, true);
    await flush();
    const force = makerChatStore.reconcileRemoteMessages(s, { force: true });
    const result = rawFails ? expect(force).rejects.toThrow('raw history unavailable') : expect(force).resolves.toBe(true);
    await vi.waitFor(() => expect(detailReads).toHaveBeenCalledWith(expect.objectContaining({ key: group.key }), { allowCollapsed: true }));
    view.setExpanded(group.key, false);
    finish();
    await result;
    expect(view.getSnapshot().expanded.has(group.key)).toBe(false);
    expect(view.getSnapshot().details.get(group.key)?.complete).toBe(false);
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    const thought = () => makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'client-thought');
    if (rawFails) {
      expect(thought()).toMatchObject({ content: 'stale thought', isStreaming: true });
      host.invoke.mockImplementation(original);
      await expect(makerChatStore.reconcileRemoteMessages(s, { force: true })).resolves.toBe(true);
    }
    expect(thought()).toMatchObject({ content: 'sealed thought', isStreaming: false });
    detailReads.mockRestore();
    makerChatStore.purgeSession(s);
  });

  it('resumes terminal handoff when the first projected page was not ready before leaving', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, []);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    let finish!: (value: Record<string, unknown>) => void;
    const pending = new Promise<Record<string, unknown>>((resolve) => { finish = resolve; });
    const original = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation((...args) => args[1] === 'local-db:messages:view' ? pending : original(...args));
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(getRemoteHistoryView(s)?.getSnapshot().ready).toBe(false);
    host.push('maker:session-sync', { sessionId: s, persistId: 'live', event: {
      type: 'text', data: { text: 'prefix', isFinal: false, isFullText: true },
    } });
    makerChatStore.leaveView(s);
    const reads = host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
    host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    await flush();
    expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(reads);
    makerChatStore.enterView(s);
    const durable = { ...dbMessage(s, 'live-db', 'prefix complete', '2026-09-08T00:00:02Z'), clientId: 'live' };
    finish({ version: 1, items: projectHistoryView([durable], false), hasMore: false, nextCursor: null });
    await flush();
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === 'live')).toMatchObject({
      content: 'prefix complete', isStreaming: false,
    });
  });

  it.each([true, false])('repairs missing history during a live stream without replacing its newer text (overlap=%s)', async (overlap) => {
    const s = sid();
    host.seedSession(s, {}, [dbMessage(s, 'h1', 'history', '2026-09-08T00:00:00Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    host.push('maker:event', { sessionId: s, event: { type: 'status', data: { status: 'Running', isRunning: true } } });
    host.push('maker:session-sync', { sessionId: s, persistId: 'live', event: {
      type: 'text', data: { text: 'live prefix', isFinal: false, isFullText: true, createdAt: '2026-09-08T00:00:02Z' },
    } });
    expect(makerChatStore.getSnapshot(s).messages.at(-1)?.content).toBe('live prefix');
    expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);
    if (!overlap) host.seedSession(s, {}, []);
    host.hostMessage(s, dbMessage(s, 'missed', 'missed history', '2026-09-08T00:00:01Z'), { lossy: true });
    const before = host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list').length;
    host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    await flush();
    await flush();
    expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:list').length).toBeGreaterThan(before);
    expect(makerChatStore.getSnapshot(s).messages.map((message) => message.content)).toEqual([
      ...(overlap ? ['history'] : []), 'missed history', 'live prefix',
    ]);
    host.push('maker:event', { sessionId: s, persistId: 'live', event: {
      type: 'text', data: { text: ' tail', isFinal: false },
    } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(makerChatStore.getSnapshot(s).messages.at(-1)?.content).toBe('live prefix tail');
    const durable = { ...dbMessage(s, 'live-db', 'persisted', '2026-09-08T00:00:02Z'), clientId: 'live' };
    host.hostMessage(s, durable);
    expect(makerChatStore.getSnapshot(s).streamingClientId).toBe('live');
    expect(makerChatStore.getSnapshot(s).messages.at(-1)?.isStreaming).toBe(false);
    host.seedSession(s, {}, [{ ...durable, content: 'corrected durable' }]);
    host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    await flush();
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.at(-1)?.content).toBe('corrected durable');
  });

  it.each(['migration', 'purge', 'failed-intent'])('orders old release before a replacement same-Host expansion (%s)', async (transition) => {
    const s = sid();
    const other = makeFakeHost('dev-B', 'Mac B');
    host.enableHistoryView();
    other.enableHistoryView();
    const rows = [dbMessage(s, 'user', 'Work', '2026-06-15T00:00:00.000Z', 'user'),
      dbMessage(s, 'work', 'Thinking', '2026-06-15T00:00:01.000Z', 'thinking'),
      dbMessage(s, 'answer', 'Done', '2026-06-15T00:00:02.000Z')];
    host.seedSession(s, {}, rows);
    other.seedSession(s, {}, rows);
    const original = host.invoke.getMockImplementation()!;
    const applied: unknown[][] = [];
    let finish = () => {};
    let pause = true;
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (device === other.deviceId) return other.invoke(device, channel, args);
      if (channel === 'local-db:messages:view-intent') {
        if (pause && (args[1] as unknown[]).length) {
          pause = false;
          await new Promise<void>((resolve) => { finish = resolve; });
          if (transition === 'failed-intent') throw new Error('late intent failure');
        }
        applied.push(args[1] as unknown[]);
      }
      return original(device, channel, args);
    });
    try {
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.ensureInitialMessages(s);
      await flush();
      const oldView = getRemoteHistoryView(s)!;
      oldView.setExpanded(oldView.getSnapshot().items.find((item) => item.type === 'work')!.key, true);
      await flush();
      if (transition === 'purge') {
        makerChatStore.purgeSession(s);
        makerChatStore.ensureInitialMessages(s);
      } else {
        remoteProjectsStore.setDeviceSessions(other.deviceId, 'Mac B', [{ id: s } as Session]);
        await flush();
        expect(getRemoteHistoryView(s)?.getSnapshot().ready).toBe(true);
        remoteProjectsStore.removeDevice(other.deviceId);
        remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      }
      await flush();
      const current = getRemoteHistoryView(s)!;
      expect(remoteProjectsStore.getSessionDeviceId(s)).toBe(DEVICE_ID);
      expect(current).not.toBe(oldView);
      expect(current.getSnapshot().ready).toBe(true);
      const work = current.getSnapshot().items.find((item) => item.type === 'work')!;
      current.setExpanded(work.key, true);
      await flush();
      finish();
      await flush();
      await flush();
      expect(applied.at(-1)).toEqual([{ key: work.key, firstMessageId: 'work', lastMessageId: 'work' }]);
      expect(getRemoteHistoryView(s)).toBe(current);
    } finally {
      finish();
      makerChatStore.purgeSession(s);
      await flush();
    }
  });

  it.each(['initial', 'older', 'reconcile', 'details', 'intent', 'aba'])('retires every old-source history path before replacement (%s)', async (scenario) => {
    const s = sid();
    const other = makeFakeHost('dev-B', 'Mac B');
    host.enableHistoryView();
    other.enableHistoryView();
    const oldRows = [
      dbMessage(s, 'old-user', 'old user', '2026-06-15T00:00:00.000Z', 'user'),
      dbMessage(s, 'old-work', 'old thinking', '2026-06-15T00:00:01.000Z', 'thinking'),
      dbMessage(s, 'old-answer', 'old answer', '2026-06-15T00:00:02.000Z'),
    ];
    const newRows = [dbMessage(s, 'new-user', 'new source', '2026-06-15T00:01:00.000Z', 'user')];
    host.seedSession(s, {}, oldRows);
    other.seedSession(s, {}, newRows);
    const original = host.invoke.getMockImplementation()!;
    let pause = scenario === 'initial';
    let finish: () => void = () => {};
    const channelToPause = scenario === 'details' ? 'local-db:messages:work-details'
      : scenario === 'intent' ? 'local-db:messages:view-intent' : 'local-db:messages:view';
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (device === other.deviceId) return other.invoke(device, channel, args);
      const value = await original(device, channel, args);
      if (pause && channel === channelToPause && (scenario !== 'intent' || (args[1] as unknown[]).length)) {
        pause = false;
        await new Promise<void>((resolve) => { finish = resolve; });
        if (scenario === 'older' || scenario === 'reconcile') throw new Error('[CHANNEL_NOT_ALLOWED] No handler');
      }
      return value;
    });
    try {
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.ensureInitialMessages(s);
      await flush();
      const oldView = getRemoteHistoryView(s)!;
      let pending: Promise<unknown> | undefined;
      if (scenario !== 'initial') {
        const work = oldView.getSnapshot().items.find((item) => item.type === 'work')!;
        if (scenario === 'older') {
          host.seedSession(s, {}, Array.from({ length: 25 }, (_, index) =>
            dbMessage(s, `past-${index}`, `past ${index}`, new Date(Date.UTC(2026, 5, 14) + index * 1000).toISOString(), 'user')));
          await oldView.refresh();
          pause = true;
          pending = makerChatStore.loadOlderMessages(s);
        } else if (scenario === 'reconcile' || scenario === 'aba') {
          pause = true;
          pending = makerChatStore.reconcileRemoteMessages(s);
        } else {
          pause = true;
          oldView.setExpanded(work.key, true);
        }
        await flush();
      }
      if (scenario === 'aba') {
        remoteProjectsStore.removeDevice(DEVICE_ID);
        expect(getRemoteHistoryView(s)).toBeUndefined();
        expect(oldView.isActive()).toBe(false);
        host.seedSession(s, {}, newRows);
        remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      } else {
        remoteProjectsStore.setDeviceSessions(other.deviceId, 'Mac B', [{ id: s } as Session]);
      }
      await flush();
      const newView = getRemoteHistoryView(s)!;
      expect(newView).toBeDefined();
      expect(newView).not.toBe(oldView);
      expect(oldView.isActive()).toBe(false);
      expect(makerChatStore.getSnapshot(s).messages.map((row) => row.content)).toEqual(['new source']);
      finish();
      await pending;
      await flush();
      expect(getRemoteHistoryView(s)).toBe(newView);
      expect(newView.getSnapshot().error).toBeNull();
      expect(makerChatStore.getSnapshot(s).messages.map((row) => row.content)).toEqual(['new source']);
      const reads = host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
      await oldView.refresh();
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(reads);
      if (scenario === 'intent') {
        const oldIntents = host.invoke.mock.calls.filter(([device, channel]) => device === DEVICE_ID && channel === 'local-db:messages:view-intent');
        expect(oldIntents.at(-1)?.[2]).toEqual([s, []]);
      }
    } finally {
      finish();
      makerChatStore.purgeSession(s);
      await flush();
    }
  });

  it('keeps a same-source controller on ordinary mirror updates', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'one', 'same source', '2026-06-15T00:00:00.000Z')]);
    try {
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.ensureInitialMessages(s);
      await flush();
      const view = getRemoteHistoryView(s);
      const reads = host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s, title: 'new title' } as Session]);
      await flush();
      expect(getRemoteHistoryView(s)).toBe(view);
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(reads);
    } finally {
      makerChatStore.purgeSession(s);
      await flush();
    }
  });

  it.each(['empty', 'rewound', 'failure', 'late-cache'])('hands off cold cache to authoritative history (%s)', async (scenario) => {
    const s = sid();
    const create = { ...dbMessage(s, 'create', '', '2026-06-15T00:00:00.000Z', 'tool_use'),
      content: { toolName: 'TodoWrite', input: { todos: [{ content: 'Deleted plan', status: 'pending', activeForm: 'Working' }] } } } as unknown as Message;
    const cached = [create, dbMessage(s, 'same', 'stale text', '2026-06-15T00:00:01.000Z', 'user')];
    let finishCache: (rows: Message[]) => void = () => {};
    vi.mocked(readCachedMessages).mockImplementationOnce(() => scenario === 'late-cache'
      ? new Promise((resolve) => { finishCache = resolve; }) : Promise.resolve(cached));
    host.enableHistoryView();
    host.seedSession(s, {}, scenario === 'rewound'
      ? [dbMessage(s, 'same', 'current text', '2026-06-15T00:00:01.000Z', 'user')] : []);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    const invoke = host.invoke.getMockImplementation()!;
    let finishPage: () => void = () => {};
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (channel === 'local-db:messages:view') {
        await new Promise<void>((resolve) => { finishPage = resolve; });
        if (scenario === 'failure') throw new Error('timeout');
      }
      return invoke(device, channel, args);
    });
    try {
      makerChatStore.ensureInitialMessages(s);
      await flush();
      if (scenario !== 'late-cache') {
        expect(getLatestMessageTodoState(makerChatStore.getSnapshot(s).messages).hasPlanEvent).toBe(true);
        expect(makerChatStore.getSnapshot(s).messages.every((row) => row.cacheHydrated)).toBe(true);
      }
      if (scenario === 'rewound') host.hostMessage(s, dbMessage(s, 'live', 'live output', '2026-06-15T00:00:02.000Z'));
      finishPage();
      await flush();
      finishCache(cached);
      await flush();
      const state = makerChatStore.getSnapshot(s);
      if (scenario === 'failure') {
        expect(state.messages).toHaveLength(2);
        expect(state.historyLoaded).toBe(false);
        expect(clearCachedMessages).not.toHaveBeenCalled();
      } else {
        expect(state.historyLoaded).toBe(true);
        expect(state.messages.some((row) => row.cacheHydrated)).toBe(false);
        expect(getLatestMessageTodoState(state.messages).hasPlanEvent).toBe(false);
        expect(clearCachedMessages).not.toHaveBeenCalled();
        if (scenario === 'rewound') {
          expect(state.messages.map((row) => row.content)).toEqual(['current text', 'live output']);
        } else expect(state.messages).toHaveLength(0);
      }
    } finally {
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['evict', 'in-flight-evict', 'purge'])('releases unmounted prefetch without starting another read (%s)', async (mode) => {
    vi.useFakeTimers();
    const s = sid();
    let finishPage: () => void = () => {};
    try {
      host.enableHistoryView();
      host.seedSession(s, {}, [dbMessage(s, 'old', 'old text', '2026-06-15T00:00:00.000Z')]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      const view = getRemoteHistoryView(s)!;
      const invoke = host.invoke.getMockImplementation()!;
      if (mode === 'in-flight-evict') {
        host.invoke.mockImplementation(async (device, channel, args) => {
          if (channel === 'local-db:messages:view') await new Promise<void>((resolve) => { finishPage = resolve; });
          return invoke(device, channel, args);
        });
        void view.refresh();
      }
      const reads = host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
      if (mode === 'purge') makerChatStore.purgeSession(s);
      else {
        makerChatStore.__activeViewTest.setSoftEvictionBudget({ messages: 0, characters: 0 });
        await vi.advanceTimersByTimeAsync(30_000);
      }
      expect(view.isActive()).toBe(false);
      expect(getRemoteHistoryView(s)).toBeUndefined();
      finishPage();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(reads);
      expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
      host.invoke.mockImplementation(invoke);
      host.seedSession(s, {}, [dbMessage(s, 'new', 'new text', '2026-06-15T00:00:01.000Z')]);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).messages.map((row) => row.content)).toEqual(['new text']);
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(reads + 1);
    } finally {
      makerChatStore.__activeViewTest.setSoftEvictionBudget(null);
      finishPage();
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it.each(['mounted', 'prefetched', 'resumed', 'discovered', 'stalled'])('discovers plans through visible pages and stops without progress (%s)', async (entry) => {
    vi.useFakeTimers();
    const s = sid();
    let leave: (() => void) | undefined;
    const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
    try {
      const row = (index: number, content: string, role: Message['role'] = 'assistant') =>
        dbMessage(s, String(index), content, new Date(Date.UTC(2026, 5, 15) + index * 1000).toISOString(), role);
      const create = { ...row(1, '', 'tool_use'), toolUseId: 'create',
        content: { toolName: 'TaskCreate', input: { subject: 'Collect logs' }, toolUseId: 'create' } } as unknown as Message;
      const result = { ...row(2, 'Task #abc created successfully: Collect logs', 'tool_result'), toolUseId: 'create' };
      const update = { ...row(44, '', 'tool_use'), toolUseId: 'update',
        ...(entry === 'discovered' ? { createdAt: row(23.5, '').createdAt } : {}),
        content: { toolName: 'TaskUpdate', input: { taskId: 'abc', status: 'in_progress' }, toolUseId: 'update' } } as unknown as Message;
      host.enableHistoryView();
      host.seedSession(s, {}, [row(0, 'Investigate', 'user'), create, result, row(3, 'hidden', 'thinking'),
        ...Array.from({ length: 40 }, (_, i) => row(i + 4, `# Result ${i}\nUseful output`)), update]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      if (entry !== 'prefetched') leave = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await settle();
      const view = getRemoteHistoryView(s)!;
      expect(view.getSnapshot().items).toHaveLength(20);
      expect(getLatestMessageTodoState(makerChatStore.getSnapshot(s).messages, { taskHistoryMayBeIncomplete: true }).hasPlanEvent).toBe(entry !== 'discovered');
      if (entry === 'stalled') {
        const invoke = host.invoke.getMockImplementation()!;
        host.invoke.mockImplementation((device, channel, args) => invoke(device, channel,
          channel === 'local-db:messages:view' ? [args[0], {}] : args));
      }
      if (entry === 'resumed') { leave!(); leave = undefined; }
      if (entry === 'prefetched' || entry === 'resumed') {
        await vi.advanceTimersByTimeAsync(200);
        expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(1);
        leave = makerChatStore.enterView(s);
        await settle();
      }
      await vi.advanceTimersByTimeAsync(200);
      await settle();
      const state = makerChatStore.getSnapshot(s);
      const plan = getLatestMessageTodoState(state.messages, { taskHistoryMayBeIncomplete: state.hasMoreMessages });
      if (entry === 'stalled') {
        expect(plan.isResolved).toBe(false);
        expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(2);
        return;
      }
      expect(plan).toMatchObject({ hasPlanEvent: true, isResolved: true });
      expect(JSON.stringify(plan.insertion)).toContain('Collect logs');
      expect(view.getSnapshot().hasMore).toBe(false);
      expect(view.getSnapshot().details.size).toBe(0);
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(entry === 'resumed' ? 4 : 3);
      expect(host.invoke.mock.calls.some(([, channel]) => channel === 'local-db:messages:list' || channel === 'local-db:messages:work-details')).toBe(false);
    } finally {
      leave?.();
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it.each([false, true])('bounds idle discovery without a plan, including a failed page (fails=%s)', async (fails) => {
    vi.useFakeTimers();
    const s = sid();
    let leave: (() => void) | undefined;
    try {
      host.enableHistoryView();
      host.seedSession(s, {}, Array.from({ length: 60 }, (_, i) => dbMessage(s, String(i), `# Result ${i}\nUseful output`, new Date(Date.UTC(2026, 5, 15) + i * 1000).toISOString())));
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      leave = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      const invoke = host.invoke.getMockImplementation()!;
      if (fails) host.invoke.mockImplementation(async (device, channel, args) => {
        if (channel === 'local-db:messages:view' && (args[1] as { before?: string })?.before) throw new Error('timeout');
        return invoke(device, channel, args);
      });
      await vi.advanceTimersByTimeAsync(2000);
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(2);
      const snapshot = getRemoteHistoryView(s)!.getSnapshot();
      expect(snapshot.items).toHaveLength(fails ? 20 : 40);
      expect(snapshot.hasMore).toBe(true);
      expect(snapshot.error ? String(snapshot.error) : null).toBe(fails ? 'Error: timeout' : null);
      host.invoke.mockImplementation(invoke);
      for (let visit = 0; visit < 3; visit++) {
        leave();
        leave = makerChatStore.enterView(s);
        await vi.advanceTimersByTimeAsync(300);
        expect(getRemoteHistoryView(s)!.getSnapshot().items).toHaveLength(40);
      }
      const olderCalls = () => host.invoke.mock.calls.filter(([, channel, args]) =>
        channel === 'local-db:messages:view' && (args[1] as { before?: string })?.before);
      expect(olderCalls()).toHaveLength(fails ? 2 : 1);
      await expect(makerChatStore.loadOlderMessages(s)).resolves.toBe(true);
      expect(getRemoteHistoryView(s)!.getSnapshot().items).toHaveLength(60);
      expect(olderCalls()).toHaveLength(fails ? 3 : 2);
    } finally {
      leave?.();
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it('allows one more idle lookup when the latest message changes across visits', async () => {
    vi.useFakeTimers();
    const sessionId = sid();
    const row = (index: number) => dbMessage(sessionId, String(index), 'hello',
      new Date(1_750_000_000_000 + index * 1000).toISOString(), 'user');
    host.enableHistoryView();
    host.seedSession(sessionId, {}, Array.from({ length: 100 }, (_, index) => row(index)));
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: sessionId } as Session]);
    async function visit() {
      const leave = makerChatStore.enterView(sessionId);
      try {
        makerChatStore.ensureInitialMessages(sessionId);
        await vi.advanceTimersByTimeAsync(300);
        return getRemoteHistoryView(sessionId)!.getSnapshot().items.length;
      } finally {
        leave();
      }
    }
    try {
      expect(await visit()).toBe(40);
      expect(await visit()).toBe(40);
      host.hostMessage(sessionId, row(100), { lossy: true });
      expect(await visit()).toBe(61);
      expect(await visit()).toBe(61);
      makerChatStore.purgeSession(sessionId);
      expect(await visit()).toBe(40);
    } finally {
      makerChatStore.purgeSession(sessionId);
      vi.useRealTimers();
    }
  });

  it.each([
    { older: true, fails: false }, { older: true, fails: true },
    { older: false, fails: false }, { older: false, fails: true },
  ])('only propagates pagination loading to the rendered light state (older=$older, fails=$fails)', async ({ older, fails }) => {
    const s = sid();
    host.enableHistoryView();
    const rows = Array.from({ length: 30 }, (_, index) => dbMessage(s, String(index), 'visible',
      new Date(1_750_000_000_000 + index * 1000).toISOString(), 'user'));
    host.seedSession(s, {}, rows);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const view = getRemoteHistoryView(s)!;
    const previousItems = view.getSnapshot().items;
    expect(view.getSnapshot()).toMatchObject({ ready: true, loading: false, hasMore: true });
    const invoke = host.invoke.getMockImplementation()!;
    let release!: () => void;
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (channel === 'local-db:messages:view') {
        await new Promise<void>((resolve) => { release = resolve; });
        if (fails) throw new Error('page unavailable');
      }
      return invoke(device, channel, args);
    });
    const observed: boolean[] = [];
    const unsubscribe = view.subscribe(() => {
      const loading = view.getSnapshot().loading && older;
      expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(loading);
      expect(makerChatStore.getLightSnapshot(s).isLoadingMore).toBe(loading);
      observed.push(loading);
    });
    try {
      const result = (older ? makerChatStore.loadOlderMessages(s) : view.refresh()).then(
        (advanced) => ({ advanced }),
        (error: Error) => ({ error: error.message }),
      );
      expect(view.getSnapshot().loading).toBe(true);
      expect(observed).toEqual([older]);
      expect(view.getSnapshot().items).toBe(previousItems);
      expect(makerChatStore.getLightSnapshot(s).isLoadingMore).toBe(older);
      release();
      expect(await result).toEqual(!older ? { advanced: undefined } : fails ? { error: 'page unavailable' } : { advanced: true });
      expect(observed).toEqual([older, false]);
      expect(view.getSnapshot().items).toHaveLength(fails || !older ? 20 : 30);
      expect(makerChatStore.getLightSnapshot(s).isLoadingMore).toBe(false);
    } finally {
      unsubscribe();
      makerChatStore.purgeSession(s);
    }
  });

  it.each(['delete', 'clear'])('retires loaded older projection pages after a remote %s', async (operation) => {
    const s = sid();
    host.enableHistoryView();
    const rows = Array.from({ length: 30 }, (_, index) => dbMessage(s, String(index), 'visible',
      new Date(1_750_000_000_000 + index * 1000).toISOString(), 'user'));
    host.seedSession(s, { clearedAt: null }, rows);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const view = getRemoteHistoryView(s)!;
    await view.refresh(true);
    expect(view.getSnapshot().items).toHaveLength(30);
    host.hostPatch(s, { title: 'ordinary metadata' });
    expect(view.getSnapshot().items).toHaveLength(30);
    if (operation === 'delete') host.hostDelete(s, [rows[0].clientId]);
    else {
      host.seedSession(s, {}, []);
      host.hostPatch(s, { clearedAt: '2026-09-08T10:00:00Z' });
    }
    expect(view.getSnapshot().items).toEqual([]);
    expect(makerChatStore.getSnapshot(s).messages.some((row) => row.clientId === rows[0].clientId)).toBe(false);
    await flush(); await flush();
    expect(view.getSnapshot().ready).toBe(true);
    expect(view.getSnapshot().items).toHaveLength(operation === 'delete' ? 20 : 0);
    view.setActive(false);
  });

  it('returns to raw history when a previously capable Host is downgraded', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'old', 'old', '2026-06-15T00:00:00.000Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    const view = getRemoteHistoryView(s)!;
    expect(view.getSnapshot().ready).toBe(true);
    host.disableHistoryView();
    host.hostMessage(s, dbMessage(s, 'new', 'new', '2026-06-15T00:00:01.000Z'), { lossy: true });
    await makerChatStore.reconcileRemoteMessages(s, { force: true });
    expect(view.getSnapshot().ready).toBe(false);
    expect(getRemoteHistoryView(s)).toBeUndefined();
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    expect(makerChatStore.getSnapshot(s).messages.map((row) => row.clientId)).toEqual(['client-old', 'client-new']);
  });
  it.each(['resync', 'queued-resync', 'stall', 'newer-live', 'snapshot-repair'] as const)(
    'recovers HistoryView rows without losing expanded history (%s)', async (scenario) => {
      const s = sid();
      host.enableHistoryView();
      const history = [
        dbMessage(s, 'u', 'previous question', '2026-06-15T00:00:00.000Z', 'user'),
        { ...dbMessage(s, 'thought', '', '2026-06-15T00:00:01.000Z', 'thinking'),
          content: { kind: 'thinking', text: 'expanded history', durationMs: 500, isRedacted: false } },
        dbMessage(s, 'previous', 'previous answer', '2026-06-15T00:00:02.000Z'),
        dbMessage(s, 'question', 'current question', '2026-06-15T00:00:03.000Z', 'user'),
      ];
      host.seedSession(s, {}, history);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.ensureInitialMessages(s);
      await flush(); await flush();
      const view = getRemoteHistoryView(s)!;
      expect(view.getSnapshot().ready).toBe(true);
      const group = view.getSnapshot().items.find((item) => item.type === 'work')!;
      view.setExpanded(group.key, true);
      await flush();
      expect(view.getSnapshot().details.get(group.key)?.messages[0].content).toBe('expanded history');

      host.push('maker:event', { sessionId: s, event: { type: 'status', source: 'claude-code',
        data: { status: 'thinking', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0 } } });
      const snapshot = (text: string, resyncRequired = false) => host.push('maker:session-sync', {
        sessionId: s, persistId: 'client-answer', resyncRequired,
        event: { type: 'text', source: 'claude-code', data: { text, isFullText: true, isFinal: false } },
      });
      snapshot('stale prefix');
      const raw = () => makerChatStore.getSnapshot(s).messages;
      expect(makerChatStore.getSnapshot(s).isStreaming).toBe(true);
      expect(raw().find((row) => row.clientId === 'client-answer')).toMatchObject({ content: 'stale prefix', isStreaming: true });
      const handoff = new HistoryViewHandoff<HistoryChatMessage>((row) => !!row.isStreaming);
      const visible = () => handoff.reconcile(view.getSnapshot(), raw().map(row => ({
        ...row, id: row.id ?? row.clientId, createdAt: row.createdAt ?? '',
      })));
      expect(visible().pending.has('client-answer')).toBe(true);

      const original = host.invoke.getMockImplementation()!;
      let finish: (() => void) | undefined;
      let delayNextPage = scenario === 'queued-resync' || scenario === 'newer-live';
      host.invoke.mockImplementation(async (device, channel, args) => {
        const value = await original(device, channel, args);
        if (channel === 'local-db:messages:view' && delayNextPage) {
          delayNextPage = false;
          await new Promise<void>(resolve => { finish = resolve; });
        }
        return value;
      });
      let repair: Promise<boolean> | undefined;
      if (scenario === 'queued-resync') {
        repair = makerChatStore.reconcileRemoteMessages(s, { repair: true });
        await flush();
        expect(finish).toBeTypeOf('function');
      }
      host.hostMessage(s, dbMessage(s, 'answer', 'authoritative sealed answer', '2026-06-15T00:00:04.000Z'), { lossy: true });
      const readsBeforeRecovery = host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;
      let forced: Promise<boolean> | undefined;
      if (scenario === 'stall') forced = makerChatStore.reconcileRemoteMessages(s, { force: true });
      else if (scenario === 'snapshot-repair') snapshot('current live snapshot', true);
      else host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
      await flush();
      if (scenario === 'newer-live') {
        expect(finish).toBeTypeOf('function');
        snapshot('newer live text received during recovery');
      }
      finish?.();
      await repair; await forced;
      await flush(); await flush();

      const stillLive = scenario === 'newer-live' || scenario === 'snapshot-repair';
      const expected = scenario === 'newer-live' ? 'newer live text received during recovery'
        : scenario === 'snapshot-repair' ? 'current live snapshot' : 'authoritative sealed answer';
      expect(raw().filter((row) => row.clientId === 'client-answer')).toEqual([
        expect.objectContaining({ content: expected, isStreaming: stillLive }),
      ]);
      expect(getRemoteHistoryView(s)).toBe(view);
      expect(view.isActive()).toBe(true);
      expect(view.getSnapshot().expanded.has(group.key)).toBe(true);
      expect(view.getSnapshot().details.get(group.key)?.messages[0].content).toBe('expanded history');
      expect(visible().messages.find((row) => row.clientId === 'client-answer')?.content).toBe(expected);
      expect(visible().pending.has('client-answer')).toBe(stillLive);
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view')).toHaveLength(readsBeforeRecovery + 1);
      expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
      makerChatStore.purgeSession(s);
    },
  );

  it.each([false, true])('registers a fresh history page after ACK; reset during wait=%s', async (reset) => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:00.000Z')]);
    const original = host.invoke.getMockImplementation()!;
    let finish!: () => void;
    let finishReset!: () => void;
    let pageReads = 0;
    host.invoke.mockImplementation(async (device, channel, args) => {
      const value = await original(device, channel, args);
      if (channel === 'local-db:messages:view' && ++pageReads === 1) await new Promise<void>(done => { finish = done; });
      else if (reset && channel === 'local-db:messages:view') await new Promise<void>(done => { finishReset = done; });
      return value;
    });
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    const view = getRemoteHistoryView(s)!;
    expect(view.getSnapshot().ready).toBe(false);
    const recovered = makerChatStore.reconcileRemoteMessages(s, { freshHistory: true });
    if (reset) { view.reset(); await flush(); }
    finish();
    expect(await recovered).toBe(!reset);
    expect(pageReads).toBe(2);
    expect(view.getSnapshot().ready).toBe(!reset);
    if (reset) { finishReset(); await flush(); }
    view.setActive(false);
  });
  it('marks an incoming remote tool as newer than the history read it overtook', async () => {
    const s = sid();
    host.enableHistoryView(true);
    host.seedSession(s, {}, [dbMessage(s, 'user', 'question', '2026-06-15T00:00:00Z', 'user')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    try {
      makerChatStore.ensureInitialMessages(s);
      await flush();
      const view = getRemoteHistoryView(s)!;
      const read = view.refresh();
      host.push('maker:event', { sessionId: s, persistId: 'current', event: {
        type: 'tool_use', data: { toolName: 'exec', toolUseId: 'call', input: null },
      } });
      await read;
      const tool = makerChatStore.getSnapshot(s).messages.at(-1);
      expect(tool).toMatchObject({ role: 'tool_use', clientId: 'current', isStreaming: false });
      expect(tool?.remoteToolReceipt?.order).toBeGreaterThan(view.getSnapshot().readReceipt!.order);
    } finally {
      makerChatStore.leaveView(s);
      makerChatStore.purgeSession(s);
    }
  });

  it('reads visible history first and fetches a collapsed work range only after expansion', async () => {
    const s = sid();
    host.enableHistoryView();
    const history = [dbMessage(s, 'u', 'question', '2026-06-15T00:00:00.000Z', 'user'),
      { ...dbMessage(s, 'thought', '', '2026-06-15T00:00:01.000Z', 'thinking'), content: { kind: 'thinking', text: 'hidden body', durationMs: 500, isRedacted: false } },
      dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:02.000Z')];
    host.seedSession(s, {}, history);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    expect(makerChatStore.getSnapshot(s).messages.map((row) => row.clientId)).toEqual(['client-u', 'client-answer']);
    const view = getRemoteHistoryView(s)!;
    const group = view.getSnapshot().items.find((item) => item.type === 'work')!;
    expect(view.getSnapshot().details.size).toBe(0);
    view.setExpanded(group.key, true);
    await flush();
    expect(view.getSnapshot().details.get(group.key)?.messages[0].content).toBe('hidden body');
    expect(makerChatStore.getSnapshot(s).messages.some((row) => row.clientId === 'client-thought')).toBe(true);
    view.setActive(false);
  });

  it('seals a displayed live row without fetching an older collapsed work range', async () => {
    const s = sid();
    host.enableHistoryView();
    const older = [dbMessage(s, 'old-u', 'old question', '2026-09-08T00:00:00Z', 'user'),
      { ...dbMessage(s, 'old-thought', '', '2026-09-08T00:00:01Z', 'thinking'), content: { text: 'old hidden body', durationMs: 500 } },
      dbMessage(s, 'old-answer', 'old answer', '2026-09-08T00:00:02Z'),
      dbMessage(s, 'question', 'new question', '2026-09-08T00:00:03Z', 'user')];
    host.seedSession(s, {}, older);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const startedAt = Date.parse('2026-09-08T00:00:04Z');
    host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'start', startedAt } } });
    host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'delta', text: 'live prefix' } } });
    const terminal = { ...dbMessage(s, 'thought', '', new Date(startedAt).toISOString(), 'thinking'),
      content: { text: 'sealed thought', durationMs: 1000, finishedAt: startedAt + 1000 } };
    host.seedSession(s, {}, [...older, terminal, dbMessage(s, 'answer', 'final answer', '2026-09-08T00:00:06Z')]);
    host.invoke.mockClear();
    await expect(makerChatStore.reconcileRemoteMessages(s, { force: true })).resolves.toBe(true);
    const state = makerChatStore.getSnapshot(s);
    expect(state.messages.find((row) => row.clientId === 'client-thought')).toMatchObject({ content: 'sealed thought', isStreaming: false });
    expect(state.messages.some((row) => row.clientId === 'client-old-thought')).toBe(false);
    const view = getRemoteHistoryView(s)!;
    expect(view.getSnapshot().expanded.size).toBe(0);
    expect([...view.getSnapshot().details.values()].flatMap((detail) => detail.messages.map((row) => row.clientId))).toEqual(['client-thought']);
    expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:work-details')).toHaveLength(1);
    expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    makerChatStore.purgeSession(s);
  });

  it('force reconciliation leaves completed historical work folded until expansion', async () => {
    const s = sid();
    host.enableHistoryView();
    const history = [dbMessage(s, 'u', 'question', '2026-06-15T00:00:00.000Z', 'user'),
      { ...dbMessage(s, 'thought', '', '2026-06-15T00:00:01.000Z', 'thinking'), content: { kind: 'thinking', text: 'terminal body', durationMs: 500, isRedacted: false } },
      dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:02.000Z')];
    host.seedSession(s, {}, history);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);

    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    const view = getRemoteHistoryView(s)!;
    const group = view.getSnapshot().items.find((item) => item.type === 'work')!;
    expect(view.getSnapshot().expanded.has(group.key)).toBe(false);
    expect(makerChatStore.getSnapshot(s).messages.map((row) => row.clientId)).toEqual([
      'client-u', 'client-answer',
    ]);

    host.invoke.mockClear();
    await makerChatStore.reconcileRemoteMessages(s, { force: true });

    expect(makerChatStore.getSnapshot(s).messages.map((row) => row.clientId)).toEqual([
      'client-u', 'client-answer',
    ]);
    expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:work-details', expect.anything());
    expect(view.getSnapshot().expanded.has(group.key)).toBe(false);
    view.setExpanded(group.key, true);
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === 'client-thought'))
      .toMatchObject({ content: 'terminal body', isStreaming: false });
    view.setActive(false);
  });

  it('coalesces concurrent force reconciliation while HistoryView reads its page', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:00.000Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);

    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();

    const original = host.invoke.getMockImplementation()!;
    let releaseFirstPage!: () => void;
    let pageCalls = 0;
    let activePages = 0;
    let maxActivePages = 0;
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (channel !== 'local-db:messages:view') return original(device, channel, args);
      pageCalls += 1;
      activePages += 1;
      maxActivePages = Math.max(maxActivePages, activePages);
      try {
        const result = await original(device, channel, args);
        if (pageCalls === 1) await new Promise<void>((done) => { releaseFirstPage = done; });
        return result;
      } finally {
        activePages -= 1;
      }
    });

    const first = makerChatStore.reconcileRemoteMessages(s, { force: true });
    await flush();
    const second = makerChatStore.reconcileRemoteMessages(s, { force: true });
    expect(second).toBe(first);
    releaseFirstPage();
    await first;
    await flush();

    expect(pageCalls).toBe(2);
    expect(maxActivePages).toBe(1);
    getRemoteHistoryView(s)?.setActive(false);
  });

  it.each([
    ['view', 'none'], ['view', 'first'], ['view', 'second'],
    ['raw-fallback', 'none'], ['raw-fallback', 'first'], ['raw-fallback', 'second'],
  ] as const)('refreshes its own force hydration while protecting live updates (%s, live=%s)', async (path, live) => {
    const s = sid();
    host.enableHistoryView(path === 'raw-fallback');
    const user = dbMessage(s, 'question', 'question', '2026-09-08T00:00:00Z', 'user');
    const thought = { ...dbMessage(s, 'thought', '', '2026-09-08T00:00:01Z', 'thinking'),
      content: { kind: 'thinking', text: 'sealed thought', durationMs: 2000, finishedAt: Date.parse('2026-09-08T00:00:03Z') } };
    host.seedSession(s, {}, [user]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.enterView(s);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const pushLive = (text: string) => host.push('maker:session-sync', { sessionId: s, persistId: 'client-answer',
      event: { type: 'text', data: { text, isFullText: true, isFinal: false } } });
    pushLive('initial live prefix');
    const answer = (text: string) => dbMessage(s, 'answer', text, '2026-09-08T00:00:04Z');
    host.seedSession(s, {}, [user, thought, answer('first persisted answer')]);
    const original = host.invoke.getMockImplementation()!;
    const releases: (() => void)[] = [];
    const channelToHold = path === 'view' ? 'local-db:messages:view' : 'local-db:messages:list';
    host.invoke.mockImplementation(async (...args) => {
      if (path === 'raw-fallback' && args[1] === 'local-db:messages:work-details') throw new Error('details unavailable');
      const value = await original(...args);
      if (args[1] === channelToHold) await new Promise<void>(resolve => { releases.push(resolve); });
      return value;
    });
    if (path === 'raw-fallback') {
      const view = getRemoteHistoryView(s)!;
      await view.refresh();
      const group = view.getSnapshot().items.find((item) => item.type === 'work')!;
      view.setExpanded(group.key, true);
      await flush();
    }
    const first = makerChatStore.reconcileRemoteMessages(s, { force: true });
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const second = makerChatStore.reconcileRemoteMessages(s, { force: true });
    expect(second).toBe(first);
    if (live === 'first') pushLive('live during first read');
    host.seedSession(s, {}, [user, thought, answer('latest persisted answer')]);
    releases[0]();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    const current = () => makerChatStore.getSnapshot(s).messages.find(row => row.clientId === 'client-answer');
    expect(current()?.content).toBe(live === 'first' ? 'live during first read' : 'first persisted answer');
    if (live === 'second') host.push('local-db:messages:created', { sessionId: s, message: answer('live during second read') });
    releases[1]();
    await first;
    expect(current()).toMatchObject({
      content: live === 'none' ? 'latest persisted answer' : `live during ${live} read`,
      isStreaming: live === 'first',
    });
    expect(releases).toHaveLength(2);
    makerChatStore.purgeSession(s);
  });

  it('完整镜像回路:开会话见历史 → live push 追加 → 丢帧 reconcile heal → 设置变更镜像', async () => {
    const s = sid();
    host.seedSession(s, { model: 'claude-sonnet-4-6' }, [dbMessage(s, 'h1', '历史', '2026-06-15T00:00:00.000Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);

    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-h1']);

    host.hostMessage(s, dbMessage(s, 'a1', '你好', '2026-06-15T00:00:01.000Z'));
    host.hostMessage(s, dbMessage(s, 'a2', '在', '2026-06-15T00:00:02.000Z'));
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-h1', 'client-a1', 'client-a2']);

    host.hostMessage(s, dbMessage(s, 'a3', '丢了的回复', '2026-06-15T00:00:03.000Z'), { lossy: true });
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual(['client-h1', 'client-a1', 'client-a2']);

    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.map((m) => m.clientId)).toEqual([
      'client-h1', 'client-a1', 'client-a2', 'client-a3',
    ]);

    host.hostPatch(s, { model: 'claude-opus-4-8' });
    await flush();
    const mirrored = remoteProjectsStore.getMergedRemoteSessions().find((x) => x.id === s);
    expect(mirrored?.model).toBe('claude-opus-4-8');
  });

  it('被控端累计 cost / token 推送 → 控制端远程会话行镜像(底部 $ chip 数据源)', async () => {
    const s = sid();
    host.seedSession(s, {});
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);

    host.hostSessionSpend(s, 1.23);
    host.hostSessionTokens(s, 45_000);
    await flush();
    const mirrored = remoteProjectsStore.getMergedRemoteSessions().find((x) => x.id === s);
    expect(mirrored?.totalCostUsd).toBe(1.23);
    expect(mirrored?.totalTokenUsage).toBe(45_000);
  });

  it('丢帧后 reconcile 是合并而非替换:本机已有的不被清、in-flight 顺序不乱', async () => {
    const s = sid();
    host.seedSession(s, {}, [
      dbMessage(s, 'u1', 'hi', '2026-06-15T00:00:00.000Z', 'user'),
      dbMessage(s, 'a1', '在', '2026-06-15T00:00:01.000Z'),
    ]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();

    host.hostMessage(s, dbMessage(s, 'a2', '收到', '2026-06-15T00:00:02.000Z'));
    host.hostMessage(s, dbMessage(s, 'a3', '继续', '2026-06-15T00:00:03.000Z'), { lossy: true });
    await flush();

    makerChatStore.reconcileRemoteMessages(s);
    await flush();
    const ids = makerChatStore.getSnapshot(s).messages.map((m) => m.clientId);
    expect(ids).toEqual(['client-u1', 'client-a1', 'client-a2', 'client-a3']);
  });

  it('经隧道 maker:create-session 建会话 → 拿回 sessionId、出现在该设备会话列表', async () => {
    const opts = { agentKind: 'claude-code', workingDir: '/host/proj', workspaceKind: 'project', model: 'claude-sonnet-4-6' };
    const res = (await host.invoke(DEVICE_ID, 'maker:create-session', [opts])) as { sessionId?: string };
    expect(res.sessionId).toBeTruthy();
    const list = (await host.invoke(DEVICE_ID, 'local-db:sessions:list', [])) as Session[];
    expect(list.map((x) => x.id)).toContain(res.sessionId);

    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', list.map((x) => ({ id: x.id }) as Session));
    expect(remoteProjectsStore.getSessionDeviceId(res.sessionId!)).toBe(DEVICE_ID);
  });

  it('本机会话零回归:未注册 origin → 读写不经隧道', async () => {
    const s = sid();
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'local-db:messages:list', expect.anything());
    expect(makerChatStore.getSnapshot(s).messages).toHaveLength(0);
  });

  it.each([
    ['tail already holds B', true],
    ['tail still holds A', false],
  ] as const)('dismisses only the persisted tail row that matches a reconnected live error: %s', async (_label, tailIsB) => {
    const s = sid();
    const errorRow = (id: string, message: string, ts: string): Message => ({
      ...dbMessage(s, id, '', ts, 'error'),
      clientId: `err-${id}`,
      content: { message },
    });
    host.seedSession(s, {}, [
      dbMessage(s, 'question', 'question', '2026-10-16T00:00:00Z', 'user'),
      errorRow('a', 'remote error A', '2026-10-16T00:00:01Z'),
    ]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    await makerChatStore.ensureInitialMessages(s);
    await flush();

    host.push('maker:input:projection', { ...emptyProjection(s), error: 'remote error A' });
    host.push('maker:event', {
      sessionId: s,
      persistId: 'err-a',
      event: { type: 'error', source: 'claude-code', data: { isTerminal: true, message: 'remote error A' } },
    });
    host.push('local-db:session:error-persisted', { sessionId: s, persistId: 'err-a' });
    expect(makerChatStore.getSnapshot(s).error).toBeNull();
    expect(makerChatStore.getSnapshot(s).errorPersistId).toBeNull();

    if (tailIsB) {
      host.hostMessage(s, errorRow('b', 'remote error B', '2026-10-16T00:00:02Z'), { lossy: true });
    }
    await makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).historyLoaded).toBe(true);
    expect(makerChatStore.getSnapshot(s).messages.at(-1)?.clientId).toBe(tailIsB ? 'err-b' : 'err-a');
    host.push('maker:input:projection', { ...emptyProjection(s), error: 'remote error B' });
    expect(makerChatStore.getSnapshot(s).error).toBe('remote error B');

    makerChatStore.clearError(s);
    await flush();
    const dismissed = host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:dismiss-error');
    expect(dismissed).toEqual(tailIsB ? [[DEVICE_ID, 'local-db:messages:dismiss-error', [s, 'err-b']]] : []);
  });

  it('dismisses a same-text remote error row through the tunnel once it persists after close', async () => {
    const s = sid();
    const errorRow = (id: string, ts: string): Message => ({
      ...dbMessage(s, id, '', ts, 'error'),
      clientId: `err-${id}`,
      content: { message: 'remote turn failed' },
    });
    host.seedSession(s, {}, [
      dbMessage(s, 'question', 'question', '2026-10-16T00:00:00Z', 'user'),
      errorRow('a', '2026-10-16T00:00:01Z'),
    ]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    await makerChatStore.ensureInitialMessages(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.at(-1)?.clientId).toBe('err-a');

    host.push('maker:input:projection', { ...emptyProjection(s), error: 'remote turn failed' });
    makerChatStore.clearError(s);
    await flush();
    const dismissCalls = () =>
      host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:dismiss-error');
    expect(dismissCalls()).toEqual([[DEVICE_ID, 'local-db:messages:dismiss-error', [s, 'err-a']]]);

    host.hostMessage(s, errorRow('b', '2026-10-16T00:00:02Z'), { lossy: true });
    host.push('local-db:session:error-persisted', { sessionId: s, persistId: 'err-b' });
    await flush();
    await flush();
    expect(dismissCalls()).toEqual([
      [DEVICE_ID, 'local-db:messages:dismiss-error', [s, 'err-a']],
      [DEVICE_ID, 'local-db:messages:dismiss-error', [s, 'err-b']],
    ]);
    expect(makerChatStore.getSnapshot(s).disposedErrorPersistId).toBe('err-b');
  });

  it('skips background repair RPCs on an inactive left HistoryView and reconciles on resume', async () => {
    vi.useFakeTimers();
    const s = sid();
    const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    let leave: (() => void) | undefined;
    try {
      host.enableHistoryView();
      host.seedSession(s, {}, [dbMessage(s, 'h1', 'initial', '2026-10-16T00:00:00Z')]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      leave = makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await settle();

      const viewCallsBeforeLeave = host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:view').length;
      const interactionCallsBeforeLeave = host.invoke.mock.calls.filter(([, ch]) => ch === 'maker:get-pending-interactions').length;

      leave();
      leave = undefined;
      expect(getRemoteHistoryView(s)?.isActive()).toBe(false);

      host.hostMessage(s, dbMessage(s, 'h2', 'while away', '2026-10-16T00:00:05Z'));
      await vi.advanceTimersByTimeAsync(2_000);
      await settle();

      expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:view').length).toBe(viewCallsBeforeLeave);
      expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'maker:get-pending-interactions').length).toBe(interactionCallsBeforeLeave);

      leave = makerChatStore.enterView(s);
      await settle();
      expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:view').length).toBeGreaterThan(viewCallsBeforeLeave);
    } finally {
      leave?.();
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it('does not promote an unopened background remote session into ensureInitialMessages on session-sync resyncRequired', async () => {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, [dbMessage(s, 'h1', 'history', '2026-10-16T00:00:00Z')]);
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);

    host.push('maker:event', {
      sessionId: s,
      event: { type: 'status', data: { status: 'Running', isRunning: true } },
    });
    host.push('maker:session-sync', { sessionId: s, resyncRequired: true });
    await flush();
    await flush();

    expect(getRemoteHistoryView(s)).toBeUndefined();
    expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:view' || ch === 'local-db:sessions:get')).toEqual([]);
    makerChatStore.purgeSession(s);
  });
});

describe('remote history reads against a busy peer', () => {
  const busyPeer = () => new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_BUSY] request expired before socket write within 10000ms");
  const historyReads = () => host.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:messages:view').length;

  async function openHistoryThenFailReads(): Promise<{ s: string; restore: () => void }> {
    const s = sid();
    host.enableHistoryView();
    host.seedSession(s, {}, Array.from({ length: 30 }, (_, index) => dbMessage(s, String(index), 'visible',
      new Date(1_750_000_000_000 + index * 1000).toISOString(), 'user')));
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
    makerChatStore.ensureInitialMessages(s);
    await flush(); await flush();
    const snapshot = getRemoteHistoryView(s)!.getSnapshot();
    expect(snapshot.ready).toBe(true);
    expect(snapshot.hasMore).toBe(true);
    const healthy = host.invoke.getMockImplementation()!;
    host.invoke.mockImplementation(async (device, channel, args) => {
      if (channel === 'local-db:messages:view') throw busyPeer();
      return healthy(device, channel, args);
    });
    return { s, restore: () => host.invoke.mockImplementation(healthy) };
  }

  it.each(['reconcile', 'older'] as const)('keeps an unawaited %s read from leaking a rejection while awaiting callers still see the failure', async (read) => {
    const { s, restore } = await openHistoryThenFailReads();
    const unhandled: unknown[] = [];
    const track = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', track);
    try {
      const start = () => read === 'reconcile'
        ? makerChatStore.reconcileRemoteMessages(s)
        : makerChatStore.loadOlderMessages(s);
      const readsBefore = historyReads();
      void start();
      await flush(); await flush();
      expect(historyReads()).toBe(readsBefore + 1);
      expect(unhandled).toEqual([]);
      await expect(start()).rejects.toThrow('[DEVICE_LINK_BUSY]');
      expect(makerChatStore.getSnapshot(s).isLoadingMore).toBe(false);
    } finally {
      process.off('unhandledRejection', track);
      restore();
      makerChatStore.purgeSession(s);
    }
  });

  it('lets content recovery back off after a busy history read and recover once the peer answers', async () => {
    vi.useFakeTimers();
    const s = sid();
    const healthy = host.invoke.getMockImplementation()!;
    let recovery: ReturnType<typeof createRemoteContentRecovery> | undefined;
    try {
      host.enableHistoryView();
      host.seedSession(s, {}, [dbMessage(s, 'answer', 'answer', '2026-06-15T00:00:00Z')]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      expect(getRemoteHistoryView(s)!.getSnapshot().ready).toBe(true);
      host.invoke.mockImplementation(async (device, channel, args) => {
        if (channel === 'local-db:messages:view') throw busyPeer();
        return healthy(device, channel, args);
      });
      const changed = vi.fn();
      recovery = createRemoteContentRecovery({
        subscribe: async () => undefined,
        reconcile: () => makerChatStore.reconcileRemoteMessages(s, { freshHistory: true }),
        changed,
        completed: vi.fn(),
        retryMs: 1_000,
      });
      const readsBefore = historyReads();
      recovery.request(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(historyReads()).toBe(readsBefore + 1);
      expect(recovery.isReady()).toBe(false);
      host.invoke.mockImplementation(healthy);
      await vi.advanceTimersByTimeAsync(999);
      expect(historyReads()).toBe(readsBefore + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(historyReads()).toBe(readsBefore + 2);
      expect(recovery.isReady()).toBe(true);
      expect(changed).toHaveBeenLastCalledWith('ready');
    } finally {
      recovery?.dispose();
      host.invoke.mockImplementation(healthy);
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it('halts content recovery on terminal history rejection even when an expanded work group has incomplete details', async () => {
    vi.useFakeTimers();
    const s = sid();
    const healthy = host.invoke.getMockImplementation()!;
    let recovery: ReturnType<typeof createRemoteContentRecovery> | undefined;
    try {
      host.enableHistoryView(true);
      const user = dbMessage(s, 'question', 'question', '2026-06-15T00:00:00Z', 'user');
      const thought = {
        ...dbMessage(s, 'thought', '', '2026-06-15T00:00:01Z', 'thinking'),
        content: { kind: 'thinking', text: 'sealed thought', durationMs: 2000, finishedAt: Date.parse('2026-06-15T00:00:03Z') },
      };
      host.seedSession(s, {}, [user, thought]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await vi.advanceTimersByTimeAsync(0);
      const view = getRemoteHistoryView(s)!;
      expect(view.getSnapshot().ready).toBe(true);
      const group = view.getSnapshot().items.find((item) => item.type === 'work')!;
      expect(group).toBeDefined();

      host.invoke.mockImplementation(async (device, channel, args) => {
        if (channel === 'local-db:messages:view' || channel === 'local-db:messages:work-details') {
          throw new Error('[NOT_FOUND] Session does not exist');
        }
        return healthy(device, channel, args);
      });
      view.setExpanded(group.key, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(view.getSnapshot().details.get(group.key)?.complete).toBe(false);

      const subscribe = vi.fn(async () => undefined);
      const onHalted = vi.fn();
      recovery = createRemoteContentRecovery({
        subscribe,
        reconcile: () => makerChatStore.reconcileRemoteMessages(s, { freshHistory: true }),
        changed: vi.fn(),
        completed: vi.fn(),
        onHalted,
        retryMs: 1_000,
      });
      const readsBefore = historyReads();
      const detailCallsBefore = host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:work-details').length;
      const listCallsBefore = host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:list').length;
      recovery.request(true);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(recovery.isHalted()).toBe(true);
      expect(onHalted).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(historyReads()).toBe(readsBefore + 1);
      expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:work-details').length).toBe(detailCallsBefore);

      await expect(makerChatStore.reconcileRemoteMessages(s)).rejects.toThrow('[NOT_FOUND] Session does not exist');
      await expect(makerChatStore.reconcileRemoteMessages(s, { force: true })).rejects.toThrow('[NOT_FOUND] Session does not exist');
      expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:work-details').length).toBe(detailCallsBefore);
      expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:list').length).toBe(listCallsBefore);
    } finally {
      recovery?.dispose();
      host.invoke.mockImplementation(healthy);
      makerChatStore.purgeSession(s);
      vi.useRealTimers();
    }
  });

  it.each([
    { error: '[TIMEOUT] peer busy', expanded: true },
    { error: '[TIMEOUT] peer busy', expanded: false },
    { error: '[INTERNAL] History view scan budget exceeded', expanded: true },
    { error: '[NOT_FOUND] History range changed', expanded: true },
  ])('keeps force raw-window fallback when view and details fail with non-terminal error ($error, expanded=$expanded)', async ({ error, expanded }) => {
    const s = sid();
    const healthy = host.invoke.getMockImplementation()!;
    try {
      host.enableHistoryView(true);
      const user = dbMessage(s, 'question', 'question', '2026-09-08T00:00:00Z', 'user');
      host.seedSession(s, {}, [user]);
      remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
      makerChatStore.enterView(s);
      makerChatStore.ensureInitialMessages(s);
      await flush(); await flush();
      host.push('maker:event', { sessionId: s, event: { type: 'status', data: { status: 'Running', isRunning: true } } });
      host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'start', startedAt: Date.now() } } });
      host.push('maker:event', { sessionId: s, event: { type: 'thinking', data: { blockId: 'client-thought', stage: 'delta', text: 'stale thought' } } });
      const durable = {
        ...dbMessage(s, 'thought', '', '2026-09-08T00:00:01Z', 'thinking'),
        content: { kind: 'thinking', text: 'sealed thought', durationMs: 2000, finishedAt: Date.parse('2026-09-08T00:00:03Z') },
      };
      host.seedSession(s, {}, [user, durable]);
      const view = getRemoteHistoryView(s)!;
      await view.refresh();
      const group = view.getSnapshot().items.find((item) => item.type === 'work');
      if (!group) throw new Error('Expected a work group');
      host.invoke.mockImplementation(async (device, channel, args) => {
        if (channel === 'local-db:messages:view' || channel === 'local-db:messages:work-details') {
          throw new Error(error);
        }
        return healthy(device, channel, args);
      });
      if (expanded) {
        view.setExpanded(group.key, true);
        await flush();
      }

      const listCallsBefore = host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:list').length;
      await expect(makerChatStore.reconcileRemoteMessages(s, { force: true })).resolves.toBe(true);
      expect(makerChatStore.getSnapshot(s).messages.find((row) => row.clientId === 'client-thought'))
        .toMatchObject({ content: 'sealed thought', isStreaming: false, thinkingDurationMs: 2000 });
      expect(host.invoke.mock.calls.filter(([, ch]) => ch === 'local-db:messages:list').length).toBeGreaterThan(listCallsBefore);
    } finally {
      host.invoke.mockImplementation(healthy);
      makerChatStore.purgeSession(s);
    }
  });
});
