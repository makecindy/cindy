import { afterEach, describe, expect, it, vi } from 'vitest';
import zhCNMessage from '@/i18n/locales/zh-CN/message.json';
import { createDurableOutbox, type DurableOutboxRecord, type OutboxStorage } from '@/session/durableOutbox';
import { createDurableOutboxDelivery, type DeliveryProjection } from '@/session/durableOutboxDelivery';
import { buildQueuedTextMessage, normalizeInputProjection } from '@/session/inputProjection';
import {
  clearOutboxSessionHandoffs,
  createOutboxSessionAccess,
  peekOutboxSessionClearBoundary,
  seedOutboxSessionHandoff,
  takeOutboxSessionHandoff,
} from '@/session/mobileOutboxSessionAdapter';
import { buildPendingSendItems, pendingSendSpins } from '@/session/pendingSendItems';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { QueuedRemoteMessage, RemoteSession } from '@/session/types';

const BASE_SESSION = {
  id: 'session-existing',
  title: 'Test',
  workingDir: '/workspace/demo',
  agentKind: 'claude-code',
  model: 'claude-sonnet-4-6',
  permissionMode: 'ask',
  status: 'active',
  source: null,
  clearedAt: null,
  deviceLinkDeviceId: 'mac-pro',
  createdAt: '2026-12-11T06:00:00.000Z',
  updatedAt: '2026-12-11T06:30:00.000Z',
} as unknown as RemoteSession;

function makeQueued(clientId: string, text = 'hello'): QueuedRemoteMessage {
  return buildQueuedTextMessage(BASE_SESSION, text, new Date('2026-12-11T06:36:20.000Z'), clientId);
}

function makeMemoryStorage(): OutboxStorage {
  const data = new Map<string, string>();
  return {
    getAllKeys: async () => [...data.keys()],
    getItem: async (key) => data.get(key) ?? null,
    setItem: async (key, value) => { data.set(key, value); },
    removeItem: async (key) => { data.delete(key); },
  };
}

describe('iPhone send bubble spinner & single-RTT outbox regression', () => {
  afterEach(() => {
    clearOutboxSessionHandoffs();
    remoteSessionStore.clear();
  });

  it('stops spinning immediately once host authoritatively queues the message, while keeping local unconfirmed & steering sends spinning', () => {
    const queuedItem = makeQueued('cid-queued', 'queued message');
    const unconfirmedItem = makeQueued('cid-unconfirmed', 'optimistic local');
    const steeredItem = makeQueued('cid-steered', 'steered message');

    const beforeAuthoritative = buildPendingSendItems({
      queue: [queuedItem, unconfirmedItem, steeredItem],
      settling: [],
      outbox: [{
        clientId: 'cid-queued',
        text: 'queued message',
        quotesEncoded: false,
        attachmentCount: 0,
        uploadedCount: 0,
        thumbnails: [],
        fileCount: 0,
        failed: false,
        dispatching: true,
        deliveryAccepted: false,
        errorText: null,
      }],
      hiddenClientIds: new Set(),
      sendingClientIds: new Set(['cid-queued', 'cid-unconfirmed', 'cid-steered']),
      authoritativeQueuedClientIds: new Set(['cid-queued', 'cid-steered']),
      editingClientId: null,
      steeringClientIds: new Set(['cid-steered']),
      presentationByClientId: new Map(),
    });

    const byId = new Map(beforeAuthoritative.map((item) => [item.clientId, item]));
    expect(byId.get('cid-queued')?.phase).toBe('queued');
    expect(pendingSendSpins(byId.get('cid-queued')!.phase)).toBe(false);

    expect(byId.get('cid-unconfirmed')?.phase).toBe('sending');
    expect(pendingSendSpins(byId.get('cid-unconfirmed')!.phase)).toBe(true);

    expect(byId.get('cid-steered')?.phase).toBe('sending');
    expect(pendingSendSpins(byId.get('cid-steered')!.phase)).toBe(true);
  });

  it('does not resume spinning when an authoritatively queued message moves into settling before messages:created arrives', () => {
    const dispatched = makeQueued('cid-dispatched', 'now running');
    const items = buildPendingSendItems({
      queue: [],
      settling: [dispatched],
      outbox: [],
      hiddenClientIds: new Set(),
      sendingClientIds: new Set(),
      authoritativeQueuedClientIds: new Set(['cid-dispatched']),
      editingClientId: null,
      steeringClientIds: new Set(),
      presentationByClientId: new Map(),
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.phase).toBe('accepted');
    expect(pendingSendSpins(items[0]!.phase)).toBe(false);
  });

  it('preserves failure UI and clientId dedup when enqueue fails before host receipt', () => {
    const items = buildPendingSendItems({
      queue: [],
      settling: [],
      outbox: [{
        clientId: 'cid-failed',
        text: 'failed message',
        quotesEncoded: false,
        attachmentCount: 0,
        uploadedCount: 0,
        thumbnails: [],
        fileCount: 0,
        failed: true,
        dispatching: false,
        deliveryAccepted: false,
        errorText: 'network timeout',
      }],
      hiddenClientIds: new Set(),
      sendingClientIds: new Set(['cid-failed']),
      authoritativeQueuedClientIds: new Set(),
      editingClientId: null,
      steeringClientIds: new Set(),
      presentationByClientId: new Map(),
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.phase).toBe('failed');
    expect(items[0]?.errorText).toBe('network timeout');
    expect(pendingSendSpins(items[0]!.phase)).toBe(false);
  });

  it('tracks authoritative remote projection receipt separately from optimistic local projection and preserves inputDeliveryVersion', () => {
    const sessionId = 'session-authoritative';
    const item = makeQueued('cid-remote', 'from phone');

    remoteSessionStore.setInputProjectionOptimistically(sessionId, {
      sessionId,
      pendingQueue: [item],
    });
    expect(remoteSessionStore.hasAuthoritativeQueuedItem(sessionId, 'cid-remote')).toBe(false);

    remoteSessionStore.setInputProjection(sessionId, {
      sessionId,
      pendingQueue: [item],
      inputDeliveryVersion: 1,
      clearBoundaryMs: null,
    });
    expect(remoteSessionStore.hasAuthoritativeQueuedItem(sessionId, 'cid-remote')).toBe(true);
    const stored = remoteSessionStore.getInputProjection(sessionId);
    expect(stored.inputDeliveryVersion).toBe(1);
    expect(stored.clearBoundaryMs).toBeNull();

    const normalized = normalizeInputProjection({
      sessionId,
      pendingQueue: [],
      inputDeliveryVersion: 1,
      clearBoundaryMs: 1796970000000,
    }, sessionId);
    expect(normalized.inputDeliveryVersion).toBe(1);
    expect(normalized.clearBoundaryMs).toBe(1796970000000);
  });

  it('delivers an existing-session message in a single maker:input:enqueue RTT without extra get-projection or sessions:get RPCs', async () => {
    const store = createDurableOutbox(makeMemoryStorage());
    await store.activate('acct-1');
    const sessionId = 'session-existing';
    const deviceId = 'mac-pro';
    const clientId = 'cid-single-rtt';
    const epoch = 4;

    const existingSession = {
      id: sessionId,
      title: 'Test',
      workingDir: '/workspace/demo',
      agentKind: 'acp',
      permissionMode: 'ask',
      status: 'active',
      source: null,
      clearedAt: null,
      deviceLinkDeviceId: deviceId,
      createdAt: '2026-12-11T06:00:00.000Z',
      updatedAt: '2026-12-11T06:30:00.000Z',
    } as unknown as RemoteSession;

    seedOutboxSessionHandoff({
      accountKey: 'acct-1',
      deviceId,
      sessionId,
      clientId,
      connectionEpoch: epoch,
      session: existingSession,
    });

    const record = {
      version: 1,
      accountId: 'acct-1',
      deviceId,
      createdAt: Date.now(),
      state: 'queued',
      uploads: [],
      clearBoundaryMs: null,
      item: {
        clientId,
        sessionId,
        text: 'fast send',
        quotesEncoded: false,
        agentReferences: [],
        pastedTextRanges: [],
        slashCommandRanges: [],
        permissionModeAtSend: 'ask',
        attachmentSlots: [],
        slotMeta: [],
        slotByLocalId: {},
        waitingIds: [],
        failedIds: [],
        enqueueError: null,
        phase: 'dispatching',
      },
    } as unknown as DurableOutboxRecord;

    await store.add(record);

    const invoke = vi.fn(async () => {
      throw new Error('unexpected RPC');
    });
    const sessionAccess = createOutboxSessionAccess({
      getSessions: () => [existingSession],
      getRecords: () => store.getSnapshot(),
      guard: () => undefined,
      isCurrent: () => true,
      isForeground: () => true,
      canConnect: () => true,
      isCreationHeld: () => false,
      hasCreationTask: () => false,
      needsReconciliation: () => true,
      invoke,
      readSession: (r) => sessionAccess.invokeOwned(r)(r.deviceId, 'local-db:sessions:get', [r.item.sessionId]),
      takeSeededSession: (r) => takeOutboxSessionHandoff({
        accountKey: 'acct-1',
        deviceId: r.deviceId,
        sessionId: r.item.sessionId,
        clientId: r.item.clientId,
        connectionEpoch: epoch,
      }),
    });

    const projectionRpc = vi.fn<() => Promise<DeliveryProjection>>(async () => {
      throw new Error('should not call maker:input:get-projection');
    });
    const enqueueRpc = vi.fn(async (r: DurableOutboxRecord) => ({
      ...normalizeInputProjection({ sessionId, pendingQueue: [r.prepared!], inputDeliveryVersion: 1 }, sessionId),
    }));

    const delivery = createDurableOutboxDelivery({
      store,
      isCurrent: () => true,
      canRun: () => true,
      connectionEpoch: () => epoch,
      projection: projectionRpc,
      knownProjection: (r) => {
        const boundary = peekOutboxSessionClearBoundary({
          accountKey: 'acct-1',
          deviceId: r.deviceId,
          sessionId: r.item.sessionId,
          clientId: r.item.clientId,
          connectionEpoch: epoch,
        });
        if (boundary === undefined) return undefined;
        return {
          ...normalizeInputProjection({ sessionId, pendingQueue: [] }, sessionId),
          inputDeliveryVersion: 1,
          clearBoundaryMs: boundary,
        };
      },
      session: async () => existingSession,
      readSessionForPreparation: sessionAccess.readSessionOnce,
      prepare: async (r, prefetched) => {
        const session = prefetched ?? await sessionAccess.readSessionOnce(r);
        expect(session.workingDir).toBe('/workspace/demo');
        return makeQueued(r.item.clientId, r.item.text);
      },
      upload: async () => { throw new Error('unused'); },
      enqueue: enqueueRpc,
      cancel: async () => false,
      history: async () => false,
      bindProjection: () => () => undefined,
      cleanup: async () => undefined,
      discardUploads: () => undefined,
      retryable: () => true,
      describe: (e) => String(e),
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    await delivery.run();
    delivery.stop();

    expect(enqueueRpc).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()[0]?.state).toBe('host-owned');
    expect(projectionRpc).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(store.getSnapshot()[0]?.retrySafe).toBe(true);
  });

  it('uses 已排队 for zh-CN confirmed queued status label', () => {
    expect(zhCNMessage.queue.queued).toBe('已排队');
  });
});
