// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message } from '@/lib/ccAgent.types';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0 })),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));
vi.mock('@/lib/memorySettingsStore', () => ({ getMakerMemoryEnabled: () => true }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }] }),
}));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({ refreshRemoteDeviceSessions: vi.fn() }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRemoteSessionSync } from '@/features/cc-agent/hooks/useRemoteSessionSync';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';

const DEVICE = 'dev-A';
let n = 0;

type Queued = { clientId: string; text: string; chatMessage: { clientId: string; role: 'user'; content: string; createdAt: string } };

function emitter<T>() {
  const listeners = new Set<(payload: T) => void>();
  return {
    on: (cb: (payload: T) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    emit: (payload: T) => listeners.forEach((cb) => cb(payload)),
  };
}

function queued(clientId: string): Queued {
  return { clientId, text: clientId, chatMessage: { clientId, role: 'user', content: clientId, createdAt: '2026-06-15T00:00:02.000Z' } };
}

function row(sessionId: string, clientId: string, role: Message['role'], createdAt: string): Message {
  return { id: `row-${clientId}`, clientId, sessionId, role, content: clientId, toolUseId: null, agentMeta: null, createdAt };
}

type Path = 'host' | 'relay';

function setup() {
  const failures = { refresh: false, enqueue: false, historyLookup: false };
  const sessionId = `queue-${n++}`;
  const host = { connected: true, queue: [] as Queued[], history: [row(sessionId, `a-${sessionId}`, 'assistant', '2026-06-15T00:00:01.000Z')] };
  const calls: Array<{ deviceId: string; channel: string; args: unknown[] }> = [];
  const projection = () => ({
    sessionId, pendingQueue: [...host.queue], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
    inputDeliveryVersion: 1 as const, clearBoundaryMs: null,
  });
  const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[] = []) => {
    if (!host.connected) throw new Error('[DEVICE_LINK_NOT_CONNECTED] offline');
    calls.push({ deviceId, channel, args });
    if (channel === 'maker:session-in-turn') return false;
    if (channel === 'maker:input:get-projection' && !args[1] && failures.refresh) {
      failures.refresh = false;
      throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] projection');
    }
    if (channel === 'local-db:messages:around-client-id' && failures.historyLookup) {
      throw new Error('[DEVICE_LINK_TIMEOUT] history');
    }
    if (channel === 'maker:input:enqueue') {
      if (failures.enqueue) {
        failures.enqueue = false;
        throw new Error('[DEVICE_LINK_INVOKE_TIMEOUT] input');
      }
      host.queue.push(args[1] as Queued);
      return projection();
    }
    if (channel.startsWith('maker:input:')) return projection();
    if (channel === 'local-db:messages:list') return host.history;
    if (channel === 'local-db:sessions:get') {
      return { agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false, contextTokens: 0, contextWindow: 0, totalCostUsd: 0 };
    }
    return null;
  });
  const presence = emitter<{ deviceId: string; online: boolean; remoteControlEnabled: boolean }>();
  const status = emitter<{ status: string }>();
  const push = emitter<unknown>();
  const noop = () => () => {};
  vi.stubGlobal('electronAPI', {
    maker: {
      onInputProjection: push.on,
      input: { getProjection: vi.fn(async () => null) },
      onEvent: noop, onStatusChanged: noop, onInteractionRequest: noop, onInteractionDismissed: noop,
    },
    localDb: { messages: { onCreated: noop } },
    deviceLink: {
      invoke, onRemotePush: noop, subscribe: vi.fn(async () => {}), unsubscribe: vi.fn(async () => {}),
      onPresenceChanged: presence.on, onStatusChanged: status.on, onResponsivenessChanged: noop,
      onControlTargetChanged: noop, onPeerLinkReset: noop, onPeerLinkReopened: noop, onUntrustedTransportChanged: noop,
    },
    remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
  });
  makerChatStore.__teardownGlobalListeners();
  makerChatStore.initGlobalListeners();
  remoteProjectsStore.setDeviceSessions(DEVICE, 'Host', [{ id: sessionId }] as never);

  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const open = async () => {
    makerChatStore.ensureInitialMessages(sessionId);
    renderHook(() => useRemoteSessionSync(sessionId, DEVICE));
    await advance(2_000);
  };
  const link = (online: boolean, path: Path) => act(() => {
    if (path === 'host') presence.emit({ deviceId: DEVICE, online, remoteControlEnabled: online });
    else status.emit({ status: online ? 'online' : 'offline' });
  });
  const disconnect = async (path: Path = 'host') => {
    host.connected = false;
    link(false, path);
    await advance(10 * 60_000);
  };
  const reconnect = async (path: Path = 'host') => {
    host.connected = true;
    calls.length = 0;
    link(true, path);
    await advance(10_000);
  };
  const dispatchOnHost = (clientId: string) => {
    host.queue = host.queue.filter((item) => item.clientId !== clientId);
    host.history = [...host.history, row(sessionId, clientId, 'user', '2026-06-15T00:00:03.000Z')];
  };
  return {
    sessionId, host, calls, open, disconnect, reconnect, advance, dispatchOnHost, failures,
    send: (text: string) => act(async () => {
      await makerChatStore.sendMessage(sessionId, text, 'm', 'medium' as never, 'default' as never, '/w');
      await vi.advanceTimersByTimeAsync(400);
    }),
    pushProjection: () => act(() => push.emit(projection())),
    queueIds: () => makerChatStore.getSnapshot(sessionId).pendingQueue.map((item) => item.clientId),
    messageIds: () => makerChatStore.getSnapshot(sessionId).messages.map((message) => message.clientId),
    mutations: () => calls.filter((call) => /^maker:input:(enqueue|steer|remove|clear|stop|send)/.test(call.channel)),
  };
}

beforeEach(() => { setDataOwnerGeneration('queue-owner'); vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('remote queue after a long disconnect', () => {
  it.each<Path>(['host', 'relay'])('drops what the Host already dispatched and keeps what still waits (%s offline)', async (path) => {
    const t = setup();
    await t.open();
    t.host.queue = [queued('dispatched'), queued('waiting')];
    t.pushProjection();
    await t.disconnect(path);
    t.dispatchOnHost('dispatched');
    await t.reconnect(path);
    expect(t.queueIds()).toEqual(['waiting']);
    expect(t.messageIds().filter((id) => id === 'dispatched')).toHaveLength(1);
    expect(t.mutations()).toEqual([]);
    expect(t.calls.filter((call) => call.channel.startsWith('maker:input:')).map((call) => [call.deviceId, call.args[0]]))
      .toEqual([[DEVICE, t.sessionId]]);
  });

  it('keeps durable delivery for the next send when only the reconnect refresh times out', async () => {
    const t = setup();
    await t.open();
    await t.disconnect();
    t.failures.refresh = true;
    await t.reconnect();
    expect(t.failures.refresh).toBe(false);
    await t.send('after reconnect');
    expect(t.mutations().map(call => call.args[1])).toEqual([
      expect.objectContaining({ durableDelivery: true, text: 'after reconnect' }),
    ]);
    expect(t.host.queue.map(item => item.text)).toEqual(['after reconnect']);
  });

  it('retries the same input before its follower when refresh, enqueue and history lookup time out', async () => {
    const t = setup();
    await t.open();
    await t.disconnect();
    t.failures.refresh = true;
    await t.reconnect();
    t.failures.enqueue = true;
    t.failures.historyLookup = true;
    await t.send('first');
    await t.send('second');
    await t.advance(120_000);
    expect(t.host.queue.map(item => item.text)).toEqual(['first', 'second']);
    const [first, second] = t.host.queue;
    expect(first.clientId).not.toBe(second.clientId);
    expect(t.mutations().map(call => (call.args[1] as Queued).clientId)).toEqual([
      first.clientId, first.clientId, second.clientId,
    ]);
    expect(t.queueIds()).toEqual([first.clientId, second.clientId]);
  });

  it('keeps a message sent while disconnected and hands it to the Host once', async () => {
    const t = setup();
    await t.open();
    await t.disconnect();
    await act(async () => {
      void makerChatStore.sendMessage(t.sessionId, 'sent offline', 'm', 'medium' as never, 'default' as never, '/w');
      await vi.advanceTimersByTimeAsync(5_000);
    });
    const offline = t.queueIds();
    expect(offline).toHaveLength(1);
    await t.reconnect();
    await t.advance(60_000);
    expect(t.queueIds()).toEqual(offline);
    expect(t.host.queue.map((item) => item.clientId)).toEqual(offline);
    expect(t.mutations().map((call) => call.channel)).toEqual(['maker:input:enqueue']);
  });
});
