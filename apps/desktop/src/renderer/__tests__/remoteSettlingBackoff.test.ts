// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message } from '@/lib/ccAgent.types';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ agentKind: 'cc', remoteHostId: null, sdkSessionId: null })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/memorySettingsStore', () => ({ getMakerMemoryEnabled: () => true }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((content: string) => ({ text: content, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] }),
}));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({ refreshRemoteDeviceSessions: vi.fn() }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';

const DEVICE = 'remote-device';
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
let serial = 0;

type Queued = { clientId: string; text: string };

function emitter<T>() {
  const listeners = new Set<(payload: T) => void>();
  return {
    on: (cb: (payload: T) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    emit: (payload: T) => listeners.forEach((cb) => cb(payload)),
  };
}

async function setup({ firstEnqueue, steer }: { firstEnqueue?: () => Promise<void>; steer?: Promise<boolean> } = {}) {
  const sessionId = `settling-${serial++}`;
  const start = Date.now();
  const host = {
    reachable: true,
    queue: [] as Queued[],
    persisted: undefined as Message | undefined,
    dispatchClientId: undefined as string | null | undefined,
    readGate: undefined as Promise<void> | undefined,
    enqueue: firstEnqueue,
  };
  let sequence = 0;
  const checks: number[] = [];
  const targets: unknown[][] = [];
  const sent: string[] = [];
  let item!: Queued;
  const projection = () => ({
    sessionId, pendingQueue: [...host.queue], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null,
    errorRetryText: null, clearBoundaryMs: null,
    ...(host.dispatchClientId === undefined ? {} : {
      queueSnapshot: { host: 'host', sequence: ++sequence, dispatchClientId: host.dispatchClientId },
    }),
  });
  const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[] = []) => {
    if (channel === 'local-db:messages:around-client-id') {
      checks.push((Date.now() - start) / SECOND);
      targets.push([deviceId, ...args]);
      const answer = host.persisted;
      if (host.readGate) await host.readGate;
      if (!host.reachable) throw new Error('[DEVICE_LINK_NOT_CONNECTED] offline');
      if (!answer) throw new Error('[NOT_FOUND] Message not found');
      return [answer];
    }
    if (!host.reachable) throw new Error('[DEVICE_LINK_NOT_CONNECTED] offline');
    if (channel === 'maker:input:steer' || channel === 'maker:input:enqueue') {
      item = args[1] as Queued;
      sent.push(item.clientId);
      if (channel === 'maker:input:steer') return steer;
      await host.enqueue?.();
      host.queue.push(item);
      return projection();
    }
    if (channel.startsWith('maker:input:')) return projection();
    if (channel === 'local-db:messages:list') return host.persisted ? [host.persisted] : [];
    return null;
  });
  const presence = emitter<{ deviceId: string; online: boolean }>();
  const status = emitter<{ status: string; directDataDeviceIds?: string[]; dataPathChangedDeviceId?: string }>();
  const push = emitter<unknown>();
  const noop = () => () => {};
  vi.stubGlobal('electronAPI', {
    maker: {
      onInputProjection: noop, input: { getProjection: vi.fn(async () => null) },
      onEvent: noop, onStatusChanged: noop, onInteractionRequest: noop, onInteractionDismissed: noop,
    },
    localDb: { messages: { onCreated: noop } },
    deviceLink: { invoke, onRemotePush: push.on, onPresenceChanged: presence.on, onStatusChanged: status.on },
    remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
  });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  remoteProjectsStore.setDeviceSessions(DEVICE, 'Host', [{ id: sessionId }] as never);
  presence.emit({ deviceId: DEVICE, online: true });
  makerChatStore.ensureInitialMessages(sessionId);
  await vi.advanceTimersByTimeAsync(0);

  const send = steer ? makerChatStore.steerMessage : makerChatStore.sendMessage;
  const sending = send(sessionId, 'hello', 'm', 'medium' as never, 'default' as never, '/w');
  await vi.advanceTimersByTimeAsync(0);
  await sending;
  const pushProjection = () => push.emit({ deviceId: DEVICE, channel: 'maker:input:projection', payload: projection() });
  const leaveQueue = () => { host.queue = []; pushProjection(); };
  return {
    sessionId, host, status, presence, sent, get item() { return item; }, pushProjection, leaveQueue,
    returnToQueue: () => { host.queue = [item]; pushProjection(); },
    persist: () => {
      host.persisted = { id: 'row', clientId: item.clientId, sessionId, role: 'user', content: 'hello', toolUseId: null,
        agentMeta: null, createdAt: '2026-06-15T00:00:03.000Z' };
    },
    advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    targets,
    trackChecks: () => {
      const from = checks.length;
      const at = (Date.now() - start) / SECOND;
      return () => checks.slice(from).map((time) => time - at);
    },
    retry: () => makerChatStore.retryRemotePendingMessage(sessionId, item.clientId),
    queued: () => makerChatStore.getSnapshot(sessionId).pendingQueue
      .map(({ clientId, remoteDelivery }) => ({ clientId, delivery: remoteDelivery?.state })),
    rows: () => makerChatStore.getSnapshot(sessionId).messages
      .map(({ clientId, isPendingPersist }) => ({ clientId, pending: isPendingPersist === true })),
  };
}

const FIRST_HOUR = [10, 20, 40, 80, 160, 320, 620, 920, 1220, 1520, 1820, 2120, 2420, 2720, 3020, 3320];

beforeEach(() => { setDataOwnerGeneration('settling-owner'); vi.useFakeTimers(); });
afterEach(() => {
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('delivery checks for an accepted remote message', () => {
  it('spaces out checks while the Host never reports the message, even when projections repeat', async () => {
    const t = await setup();
    const checks = t.trackChecks();
    t.leaveQueue();
    for (let minute = 0; minute < 60; minute += 1) {
      await t.advance(MINUTE);
      t.pushProjection();
    }
    expect(checks()).toEqual(FIRST_HOUR);
    expect(t.targets).toEqual(FIRST_HOUR.map(() => [DEVICE, t.sessionId, t.item.clientId, { radius: 0 }]));
    expect(t.rows()).toEqual([{ clientId: t.item.clientId, pending: true }]);
    expect(t.sent).toEqual([t.item.clientId]);
  });

  it('spaces out failed reads the same way', async () => {
    const t = await setup();
    const checks = t.trackChecks();
    t.leaveQueue();
    t.host.reachable = false;
    await t.advance(60 * MINUTE);
    expect(checks()).toEqual(FIRST_HOUR);
    expect(t.rows()).toHaveLength(1);
  });

  it('removes the bubble soon after the Host first reports the message gone', async () => {
    const t = await setup();
    t.host.dispatchClientId = t.item.clientId;
    t.leaveQueue();
    await t.advance(15 * MINUTE);
    expect(t.rows()).toHaveLength(1);
    const checksAfterReport = t.trackChecks();
    t.host.dispatchClientId = null;
    t.pushProjection();
    await t.advance(5 * SECOND);
    t.pushProjection();
    await t.advance(5 * SECOND);
    expect(checksAfterReport()).toEqual([10]);
    expect(t.rows()).toEqual([]);
    expect(t.sent).toEqual([t.item.clientId]);
  });

  it('starts over after the message returns to the Host queue and leaves again', async () => {
    const t = await setup();
    t.leaveQueue();
    await t.advance(15 * MINUTE);
    const checksWhileQueued = t.trackChecks();
    t.returnToQueue();
    await t.advance(60 * MINUTE);
    expect(checksWhileQueued()).toEqual([]);
    const checksAfterLeaving = t.trackChecks();
    t.leaveQueue();
    await t.advance(40 * SECOND);
    expect(checksAfterLeaving()).toEqual([10, 20, 40]);
  });

  it.each([20, 320])('restarts checks after a failed steer detects departure during the %is read', async (at) => {
    const steer = Promise.withResolvers<boolean>();
    const gate = Promise.withResolvers<void>();
    let sessionId: string | undefined;
    try {
      const t = await setup({ steer: steer.promise });
      sessionId = t.sessionId;
      t.returnToQueue();
      t.leaveQueue();
      const before = t.trackChecks();
      await t.advance((at - 1) * SECOND);
      t.host.readGate = gate.promise;
      await t.advance(SECOND);
      expect(before()).toEqual(FIRST_HOUR.filter(time => time <= at));
      t.returnToQueue();
      expect(t.queued()).toHaveLength(1);
      t.host.queue = [];
      steer.reject(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
      await t.advance(0);
      expect(t.queued()).toEqual([]);
      const checks = t.trackChecks();
      gate.resolve();
      t.host.readGate = undefined;
      await t.advance(0);
      expect(t.rows()).toEqual([{ clientId: t.item.clientId, pending: true }]);
      t.persist();
      t.pushProjection();
      await t.advance(10 * SECOND);
      expect(checks()).toEqual([10]);
      expect(t.rows()).toEqual([{ clientId: t.item.clientId, pending: false }]);
      await t.advance(60 * MINUTE);
      expect(checks()).toEqual([10]);
      expect(t.sent).toEqual([t.item.clientId]);
    } finally {
      steer.resolve(false);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      if (sessionId) makerChatStore.purgeSession(sessionId);
    }
  });

  it('starts over when the message was requeued during a check', async () => {
    const t = await setup();
    t.leaveQueue();
    await t.advance(315 * SECOND);
    const gate = Promise.withResolvers<void>();
    t.host.readGate = gate.promise;
    const checksBeforeRequeue = t.trackChecks();
    await t.advance(5 * SECOND);
    expect(checksBeforeRequeue()).toEqual([5]);
    t.returnToQueue();
    const checksWhileQueued = t.trackChecks();
    gate.resolve();
    t.host.readGate = undefined;
    await t.advance(60 * MINUTE);
    expect(checksWhileQueued()).toEqual([300, 600, 900, 1200, 1500, 1800, 2100, 2400, 2700, 3000, 3300, 3600]);
    const checksAfterLeaving = t.trackChecks();
    t.leaveQueue();
    await t.advance(20 * SECOND);
    expect(checksAfterLeaving()).toEqual([10, 20]);
  });

  it('confirms a message requeued during a check when its departure is never pushed', async () => {
    const t = await setup();
    const checks = t.trackChecks();
    t.leaveQueue();
    const gate = Promise.withResolvers<void>();
    t.host.readGate = gate.promise;
    await t.advance(10 * SECOND);
    expect(checks()).toEqual([10]);
    t.returnToQueue();
    gate.resolve();
    t.host.readGate = undefined;
    t.host.queue = [];
    t.persist();
    await t.advance(10 * SECOND);
    expect(checks()).toEqual([10, 20]);
    expect(t.queued()).toEqual([]);
    expect(t.rows()).toEqual([{ clientId: t.sent[0], pending: false }]);
    expect(t.sent).toHaveLength(1);
  });

  it('confirms a retried message the Host accepted before the retry reported a failure', async () => {
    const t = await setup({ firstEnqueue: async () => { throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] input'); } });
    expect(t.queued()).toEqual([{ clientId: t.sent[0], delivery: expect.stringMatching(/^(failed|unconfirmed)$/) }]);
    const retryReply = Promise.withResolvers<void>();
    t.host.enqueue = () => retryReply.promise;
    const retrying = t.retry();
    await t.advance(0);
    expect(t.sent).toEqual([t.sent[0], t.sent[0]]);
    t.returnToQueue();
    const checks = t.trackChecks();
    t.leaveQueue();
    retryReply.reject(new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline'));
    await retrying;
    const queuedAfterFailure = t.queued();
    await t.advance(10 * SECOND);
    t.persist();
    await t.advance(10 * SECOND);
    expect(checks()).toEqual([10, 20]);
    expect(t.rows()).toEqual([{ clientId: t.sent[0], pending: false }]);
    expect(t.queued()).toEqual([]);
    await t.advance(60 * MINUTE);
    expect(checks()).toEqual([10, 20]);
    expect(t.sent).toHaveLength(2);
    expect(queuedAfterFailure).toEqual([]);
  });

  it('keeps a prompt check that comes due while a slow one is still running', async () => {
    const t = await setup();
    t.host.dispatchClientId = t.item.clientId;
    t.leaveQueue();
    await t.advance(319 * SECOND);
    const checks = t.trackChecks();
    const gate = Promise.withResolvers<void>();
    t.host.readGate = gate.promise;
    await t.advance(2 * SECOND);
    t.host.dispatchClientId = null;
    t.pushProjection();
    await t.advance(12 * SECOND);
    gate.resolve();
    t.host.readGate = undefined;
    await t.advance(7 * SECOND);
    expect(checks()).toEqual([1]);
    expect(t.rows()).toHaveLength(1);
    await t.advance(1 * SECOND);
    expect(checks()).toEqual([1, 22]);
    expect(t.rows()).toEqual([]);
  });

  it('confirms a message that is saved late without sending it again', async () => {
    const t = await setup();
    t.leaveQueue();
    await t.advance(200 * SECOND);
    t.persist();
    await t.advance(119 * SECOND);
    expect(t.rows()).toEqual([{ clientId: t.item.clientId, pending: true }]);
    await t.advance(1 * SECOND);
    expect(t.rows()).toEqual([{ clientId: t.item.clientId, pending: false }]);
    const checks = t.trackChecks();
    await t.advance(60 * MINUTE);
    expect(checks()).toEqual([]);
    expect(t.sent).toEqual([t.item.clientId]);
  });

  it.each(['device', 'relay', 'direct'] as const)('checks once soon after the %s connection returns', async (path) => {
    const t = await setup();
    t.leaveQueue();
    t.host.reachable = false;
    if (path === 'device') t.presence.emit({ deviceId: DEVICE, online: false });
    else t.status.emit({ status: 'offline' });
    await t.advance(15 * MINUTE);
    t.host.reachable = true;
    const checksAfterReturn = t.trackChecks();
    if (path === 'device') t.presence.emit({ deviceId: DEVICE, online: true });
    else if (path === 'relay') t.status.emit({ status: 'online' });
    else t.status.emit({ status: 'offline', directDataDeviceIds: [DEVICE], dataPathChangedDeviceId: DEVICE });
    await t.advance(5 * MINUTE);
    expect(checksAfterReturn()).toEqual([10]);
    await t.advance(10 * SECOND);
    expect(checksAfterReturn()).toEqual([10, 310]);
  });

  it('ignores another device returning and path changes while this device stays reachable', async () => {
    const t = await setup();
    const checks = t.trackChecks();
    t.leaveQueue();
    t.status.emit({ status: 'online', directDataDeviceIds: [DEVICE] });
    for (let minute = 0; minute < 60; minute += 1) {
      t.status.emit({ status: 'offline', directDataDeviceIds: [DEVICE] });
      t.presence.emit({ deviceId: 'other', online: minute % 2 === 0 });
      await t.advance(MINUTE / 2);
      t.status.emit({ status: 'online', directDataDeviceIds: [DEVICE], dataPathChangedDeviceId: DEVICE });
      await t.advance(MINUTE / 2);
    }
    expect(checks()).toEqual(FIRST_HOUR);
  });
});
