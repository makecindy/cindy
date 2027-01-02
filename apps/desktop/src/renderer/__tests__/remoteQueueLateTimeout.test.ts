// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PEER_OFFLINE_UNCONFIRMED_MESSAGE, sharedTaskHostPeer } from '@cindy/device-link';

import type { AgentInputProjection, AgentInputQueuedMessage } from '../../shared/agentInputQueue';
import type { Session } from '@/lib/ccAgent.types';
import type { AttachedFile } from '@/lib/fileTypes';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({})),
  updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => {
    throw new Error('[NOT_FOUND] missing');
  }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/features/device-link/mirrorCacheClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/device-link/mirrorCacheClient')>()),
  readCachedMessages: vi.fn(async () => []),
  clearCachedMessages: vi.fn(),
}));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((content: string) => ({ text: content, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (text: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  }),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useRemoteSessionSync } from '@/features/cc-agent/hooks/useRemoteSessionSync';

vi.mock('@/features/device-link/refreshRemoteSessions', () => ({ refreshRemoteDeviceSessions: vi.fn() }));

const owner = { dataOwnerId: 'owner', ownerGeneration: 3 };
let device = 'remote';
type Listener<T> = (event: T, stamp: typeof owner) => void;
const status = new Set<Listener<{ status: string; directDataDeviceIds?: string[] }>>();
const presence = new Set<Listener<{ deviceId: string; online: boolean; remoteControlEnabled: boolean }>>();
const subscribe =
  <T>(listeners: Set<T>) =>
  (fn: T) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
const timeout = () => new Error('[DEVICE_LINK_INVOKE_TIMEOUT] projection');
let persisting: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let stopReply: ReturnType<typeof Promise.withResolvers<AgentInputProjection>> | undefined;
let nextEnqueue: { gate: Promise<void>; error?: Error } | undefined;
let held = false;
let failUpsert = false;
let savingNew: ReturnType<typeof Promise.withResolvers<void>> | undefined;
let releaseOnEnqueue = false;
let sessionId: string;
let serial = 0;
let first: ReturnType<typeof Promise.withResolvers<unknown>>;
let online: boolean, direct: boolean, available: boolean, paused: boolean;
let reads: number, sequence: number;
let second: ReturnType<typeof Promise.withResolvers<unknown>> | undefined;
const host: AgentInputQueuedMessage[] = [];
const requests: string[] = [];
const logged: string[] = [];
let enqueueForeignPathLogCounts: number[] = [];
const foreignPathLogs = () => logged.filter((message) => message.startsWith('attachment path from another device'));
const foreignFile: AttachedFile = {
  id: 'pdf', name: 'private-name.pdf', path: '/stored-on-b/private-name.pdf', ext: '.pdf', size: 512,
  category: 'pdf', mimeType: 'application/pdf', remoteTargetDeviceId: 'computer-b',
  remoteStagedPath: '/stored-on-b/private-name.pdf', remoteMaterializedSourcePath: '/stored-on-b/private-name.pdf',
};
function projection(): AgentInputProjection {
  return {
    sessionId,
    pendingQueue: [...host],
    clearBoundaryMs: null,
    inputDeliveryVersion: 1,
    queueSnapshot: { host: 'instance', sequence: ++sequence, dispatchClientId: null },
    steeringQueueClientIds: [],
    queuePaused: paused,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
    credentialSwitchWait: null,
  };
}

const reachable = () => available && (online || direct || device !== 'remote');

async function invoke(target: string, channel: string, args: unknown[]) {
  if (channel.startsWith('maker:input:')) {
    if (channel === 'maker:input:get-projection') {
      if (++reads === 1) return first.promise;
      if (reads === 2 && second) return second.promise;
      if (!reachable()) throw new Error(offlineError);
      return projection();
    }
    requests.push([target, args[0], channel, (args[1] as AgentInputQueuedMessage)?.text].join('/'));
    if (!reachable()) throw new Error(offlineError);
    if (channel === 'maker:input:stop' && stopReply) return stopReply.promise;
    if (channel === 'maker:input:enqueue') {
      enqueueForeignPathLogCounts.push(foreignPathLogs().length);
      const heldEnqueue = nextEnqueue;
      if (heldEnqueue) {
        nextEnqueue = undefined;
        await heldEnqueue.gate;
        if (heldEnqueue.error) throw heldEnqueue.error;
      }
      host.push(args[1] as AgentInputQueuedMessage);
      if (releaseOnEnqueue) paused = false;
    }
    return projection();
  }
  if (channel === 'maker:session-in-turn') return false;
  if (channel === 'local-db:sessions:get') return { agentKind: 'cc', remoteHostId: null, sdkSessionId: null };
  if (channel === 'local-db:messages:view') return { version: 1, items: [], hasMore: false, nextCursor: null };
  if (channel.startsWith('local-db:messages:')) return [];
  return null;
}

let offlineError = '';

beforeEach(async () => {
  vi.useFakeTimers();
  offlineError = '[DEVICE_LINK_DEVICE_OFFLINE] offline';
  dataOwnerTesting.reset();
  setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
  sessionId = 'late-query-' + ++serial;
  first = Promise.withResolvers<unknown>();
  reads = sequence = 0;
  second = persisting = stopReply = savingNew = undefined;
  nextEnqueue = undefined;
  held = releaseOnEnqueue = failUpsert = false;
  host.length = requests.length = 0;
  logged.length = 0;
  enqueueForeignPathLogCounts = [];
  online = available = true;
  direct = false;
  paused = false;
  const off = () => () => {};
  vi.stubGlobal('electronAPI', {
    logToMain: (_level: string, _scope: string, message: string) => { logged.push(message); },
    remoteOutbox: {
      list: async () => [],
      upsert: async (entry: { state: string; queued?: { content: string } }) => {
        if (failUpsert) throw new Error('disk full');
        if (entry.queued?.content === 'three') await savingNew?.promise;
        if (persisting && entry.state === 'confirming' && !held) {
          held = true;
          await persisting.promise;
        }
      },
      remove: async () => {},
      removeSession: async () => {},
    },
    maker: {
      onEvent: off,
      onStatusChanged: off,
      onInputProjection: off,
      onInteractionRequest: off,
      onInteractionDismissed: off,
      input: { getProjection: async () => projection() },
    },
    localDb: { messages: { onCreated: off, onDeleted: off, onErrorPersisted: off } },
    onUsageMessageTurnCost: off,
    deviceLink: {
      invoke,
      subscribe: async () => {},
      unsubscribe: async () => {},
      onStatusChanged: subscribe(status),
      onPresenceChanged: subscribe(presence),
      onControlTargetChanged: off,
      onPeerLinkReset: off,
      onPeerLinkReopened: off,
      onUntrustedTransportChanged: off,
      onResponsivenessChanged: off,
      onRemotePush: off,
    },
  });
  makerChatStore.initGlobalListeners();
  remoteProjectsStore.setDeviceSessions(device, device, [{ id: 'other', clearedAt: null } as Session]);
  remoteProjectsStore.pinSessionOrigin(device, sessionId);
  makerChatStore.ensureInitialMessages(sessionId);
  await advance(20);
  renderHook(() => useRemoteSessionSync(sessionId, device));
  await advance(200);
  expect(reads).toBe(1);
});

afterEach(() => {
  cleanup();
  makerChatStore.purgeSession(sessionId);
  makerChatStore.__teardownGlobalListeners();
  remoteProjectsStore.clear();
  status.clear();
  presence.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  dataOwnerTesting.reset();
  vi.useRealTimers();
});

async function link(up: boolean) {
  online = up;
  act(() => status.forEach((fn) => fn({ status: up ? 'online' : 'offline' }, owner)));
  await advance(20);
}

async function peer(up: boolean, deviceId = device) {
  if (deviceId === device) available = up;
  act(() => presence.forEach((fn) => fn({ deviceId, online: up, remoteControlEnabled: true }, owner)));
  await advance(100);
}

async function queueTwo(files?: AttachedFile[]) {
  for (const text of ['one', 'two']) {
    await act(async () => {
      await makerChatStore.sendMessage(sessionId, text, 'claude', '', 'default', '/synthetic', text === 'one' ? files : undefined);
    });
    await advance(20);
  }
  await advance(3000);
  expect(requests).toEqual([]);
  expect(reads).toBe(1);
}

async function expectDelivered() {
  await advance(60_000);
  expect(requests).toEqual(
    ['one', 'two'].map((text) => [device, sessionId, 'maker:input:enqueue', text].join('/')),
  );
  expect(host.map((row) => row.text)).toEqual(['one', 'two']);
  expect(new Set(host.map((row) => row.clientId)).size).toBe(2);
  expect(host.every((row) => row.durableDelivery === true)).toBe(true);
}

it.each(['both', 'relay', 'peer'] as const)(
  'sends in order when the old read times out after %s reconnect',
  async (mode) => {
    if (mode !== 'peer') await link(false);
    if (mode !== 'relay') await peer(false);
    await queueTwo();
    if (mode !== 'peer') await link(true);
    if (mode !== 'relay') await peer(true);
    await advance(1200);
    expect(reads).toBe(1);
    first.reject(mode === 'relay' ? new Error('[DEVICE_LINK_TIMEOUT] timeout') : timeout());
    await expectDelivered();
    expect(reads).toBe(2);
  },
);

it.each(['success', 'early timeout'] as const)('keeps the existing path for %s', async (mode) => {
  await link(false);
  await queueTwo();
  const refresh = vi.spyOn(makerChatStore, 'refreshRemoteQueue');
  if (mode === 'early timeout') {
    first.reject(timeout());
    await advance(30);
  }
  await link(true);
  if (mode === 'success') first.resolve(projection());
  await expectDelivered();
  const reconnectReads = mode === 'success' ? [] : ['retry of the timed-out read before sending', 'queue refresh after reconnect'];
  expect(refresh).toHaveBeenCalledExactlyOnceWith(sessionId, device);
  expect(reads).toBe(1 + reconnectReads.length);
});

it('does not retry a current timeout on repeated online events or another device reconnect', async () => {
  await queueTwo();
  await link(true);
  await peer(false, 'another');
  await peer(true, 'another');
  first.reject(timeout());
  await advance(60_000);
  expect(reads).toBe(1);
  expect(requests).toEqual([]);
});

it.each(['offline again', 'peer still offline', 'account', 'closed'] as const)(
  'does not send after %s',
  async (mode) => {
    await link(false);
    await peer(false);
    await queueTwo();
    await link(true);
    if (mode !== 'peer still offline') await peer(true);
    if (mode === 'offline again') await link(false);
    if (mode === 'account') {
      act(() => {
        setDataOwnerGeneration('other', 4);
        makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary();
      });
    }
    if (mode === 'closed') act(() => makerChatStore.purgeSession(sessionId));
    first.reject(timeout());
    await advance(60_000);
    expect(requests).toEqual([]);
    if (mode === 'offline again' || mode === 'peer still offline') {
      if (mode === 'offline again') await link(true);
      else await peer(true);
      await expectDelivered();
    }
  },
);

it.each(['paused', 'lost again', 'real timeout'] as const)(
  'respects the new connection when it is %s',
  async (mode) => {
    await link(false);
    await queueTwo();
    await link(true);
    second = Promise.withResolvers<unknown>();
    first.reject(timeout());
    await advance(5000);
    expect(reads).toBe(2);
    if (mode === 'lost again') await link(false);
    paused = mode === 'paused';
    if (mode === 'real timeout') second.reject(timeout());
    else second.resolve(projection());
    await advance(60_000);
    expect(requests).toEqual([]);
    expect(reads).toBe(2);
    if (mode === 'paused') {
      expect(makerChatStore.getSnapshot(sessionId).queuePaused).toBe(true);
      paused = false;
      act(() => makerChatStore.__applyInputProjectionForTest(projection()));
    } else if (mode === 'lost again') {
      await link(true);
    } else {
      return;
    }
    await expectDelivered();
  },
);

it.each(['paused before recovery', 'paused while saving the dispatch'] as const)(
  'records an attachment path from another computer only when a held recovered message is really enqueued (%s)',
  async (mode) => {
    await link(false);
    await queueTwo([foreignFile]);
    await link(true);
    let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    if (mode === 'paused before recovery') {
      paused = true;
    } else {
      gate = Promise.withResolvers<void>();
      persisting = gate;
    }
    first.reject(timeout());
    await advance(5000);
    if (gate) {
      expect(held).toBe(true);
      paused = true;
      act(() => makerChatStore.__applyInputProjectionForTest(projection()));
      gate.resolve();
    }
    await advance(60_000);
    expect(requests).toEqual([]);
    expect(foreignPathLogs()).toEqual([]);
    paused = false;
    act(() => makerChatStore.__applyInputProjectionForTest(projection()));
    await expectDelivered();
    const logs = foreignPathLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^attachment path from another device \{"entry":"(send|queue)","count":1\}$/);
    expect(enqueueForeignPathLogCounts).toEqual([1, 1]);
  },
);

it.each(['paused', 'offline'])('rechecks before enqueue if %s while saving the dispatch', async (mode) => {
  await link(false);
  await queueTwo();
  await link(true);
  persisting = Promise.withResolvers<void>();
  first.reject(timeout());
  await advance(5000);
  expect(held).toBe(true);
  if (mode === 'paused') {
    paused = true;
    act(() => makerChatStore.__applyInputProjectionForTest(projection()));
  } else {
    await peer(false);
  }
  persisting.resolve();
  await advance(60_000);
  expect(requests).toEqual([]);
  if (mode === 'paused') {
    paused = false;
    act(() => makerChatStore.__applyInputProjectionForTest(projection()));
  } else {
    await peer(true);
  }
  await expectDelivered();
});

it.each(['earlier online listener', 'offline read'])('keeps a real timeout blocked for an %s', async (mode) => {
  await link(false);
  await queueTwo();
  first.reject(timeout());
  await advance(50);
  second = Promise.withResolvers<unknown>();
  const query = () => makerChatStore.ensureInitialMessages(sessionId);
  if (mode === 'earlier online listener') {
    const listeners = [...status];
    status.clear();
    status.add(({ status }) => { if (status === 'online') query(); });
    listeners.forEach((fn) => status.add(fn));
  } else {
    act(query);
  }
  await link(true);
  expect(reads).toBe(2);
  second.reject(timeout());
  await advance(60_000);
  expect.soft(reads).toBe(2);
  expect(requests).toEqual([]);
});

it.each(['saving', 'probe', 'early reply', 'resume', 'new message', 'account', 'closed'] as const)(
  'keeps recovered inputs stopped until explicit continuation: %s',
  async (mode) => {
    await link(false);
    await queueTwo();
    await link(true);
    stopReply = Promise.withResolvers<AgentInputProjection>();
    if (mode === 'probe') second = Promise.withResolvers<unknown>();
    else persisting = Promise.withResolvers<void>();
    first.reject(timeout());
    await advance(5000);
    const reachedRecovery = reads === 2 && held === (mode !== 'probe');
    act(() => {
      makerChatStore.__applyStatusUpdateForTest(sessionId, {
        sessionId, status: 'Generating...', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0,
      });
      makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
    });
    const stop = [device, sessionId, 'maker:input:stop', ''].join('/');
    if (mode === 'early reply') stopReply.resolve(projection());
    await advance(10);
    if (mode === 'account') {
      act(() => {
        setDataOwnerGeneration('other', 4);
        makerChatStore.cancelRemoteOptimisticSendsForDataOwnerBoundary();
      });
    }
    if (mode === 'closed') act(() => makerChatStore.purgeSession(sessionId));
    persisting?.resolve();
    second?.resolve(projection());
    await advance(300);
    expect(requests).toEqual([stop]);
    stopReply.resolve(projection());
    await advance(60_000);
    expect(requests).toEqual([stop]);
    expect(reachedRecovery, 'reached the new probe or confirming write').toBe(true);
    if (mode === 'account' || mode === 'closed') return;
    const snapshot = makerChatStore.getLightSnapshot(sessionId);
    expect(snapshot.turnStoppedByUser).toBe(true);
    expect(snapshot.queuePaused).toBe(true);
    expect(snapshot.pendingQueue.map((entry) => entry.text)).toEqual(['one', 'two']);
    if (mode !== 'resume' && mode !== 'new message') return;
    const expected = ['one', 'two'];
    if (mode === 'resume') {
      act(() => makerChatStore.resumeQueue(sessionId));
    } else {
      expected.push('three');
      await act(async () => {
        await makerChatStore.sendMessage(sessionId, 'three', 'claude', '', 'default', '/synthetic');
      });
    }
    await advance(60_000);
    expect(host.map((row) => row.text)).toEqual(expected);
    expect(new Set(host.map((row) => row.clientId)).size).toBe(expected.length);
    expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(false);
  },
);

it('sends after a reconnect although the session list refresh left the device marked disconnected', async () => {
  await link(false);
  await peer(false);
  act(() => remoteProjectsStore.markDeviceDisconnected(device));
  await queueTwo();
  await link(true);
  await peer(true);
  first.reject(timeout());
  await expectDelivered();
});

async function recoverIntoPausedHost() {
  await link(false);
  await queueTwo();
  await link(true);
  paused = true;
  first.reject(timeout());
  await advance(60_000);
  expect(requests).toEqual([]);
}

const send = async (text: string, via: 'sendMessage' | 'steerMessage' = 'sendMessage') => {
  await act(async () => {
    await makerChatStore[via](sessionId, text, 'claude', '', 'default', '/synthetic');
  });
  await advance(60_000);
};

it.each(['restore pause', 'user pause'] as const)(
  'hands recovered inputs to the Host in order when the user sends a new message into a %s',
  async (mode) => {
    await recoverIntoPausedHost();
    releaseOnEnqueue = mode === 'restore pause';
    await send('three');
    expect(host.map((row) => row.text)).toEqual(['one', 'two', 'three']);
    expect(requests).toHaveLength(3);
    expect(makerChatStore.getSnapshot(sessionId).queuePaused).toBe(mode === 'user pause');
  },
);

it('holds a newly sent message behind recovered inputs while the peer is offline again', async () => {
  await recoverIntoPausedHost();
  await peer(false);
  await send('three');
  expect(requests).toEqual([]);
  releaseOnEnqueue = true;
  await peer(true);
  await advance(60_000);
  expect(host.map((row) => row.text)).toEqual(['one', 'two', 'three']);
  expect(requests).toHaveLength(3);
});

it('reports a stopped recovery as paused rather than queued', async () => {
  await link(false);
  await queueTwo();
  await link(true);
  persisting = Promise.withResolvers<void>();
  first.reject(timeout());
  await advance(5000);
  act(() => {
    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
  });
  persisting.resolve();
  await advance(60_000);
  expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(true);
  expect(makerChatStore.hasPausedQueue(sessionId)).toBe(true);
  expect(makerChatStore.hasQueuedInput(sessionId)).toBe(false);
  act(() => makerChatStore.resumeQueue(sessionId));
  expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(false);
  expect(makerChatStore.hasPausedQueue(sessionId)).toBe(false);
  expect(makerChatStore.hasQueuedInput(sessionId)).toBe(true);
});

it('releases recovered inputs for a steered new message too', async () => {
  await recoverIntoPausedHost();
  releaseOnEnqueue = true;
  await send('three', 'steerMessage');
  expect(requests).toEqual(
    [
      ['maker:input:enqueue', 'one'],
      ['maker:input:enqueue', 'two'],
      ['maker:input:steer', 'three'],
    ].map((request) => [device, sessionId, ...request].join('/')),
  );
});

it('holds everything again when the user stops after releasing recovered inputs', async () => {
  await recoverIntoPausedHost();
  await peer(false);
  await send('three');
  act(() => {
    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
  });
  await advance(60_000);
  requests.length = 0;
  releaseOnEnqueue = true;
  await peer(true);
  await advance(60_000);
  expect(requests).toEqual([]);
  expect(host).toEqual([]);
  expect(makerChatStore.hasPausedQueue(sessionId)).toBe(true);
});

async function relayDownKeepingDirect(directDataDeviceIds = [device]) {
  online = false;
  direct = directDataDeviceIds.includes(device);
  act(() => status.forEach((fn) => fn({ status: 'connecting', directDataDeviceIds }, owner)));
  await advance(20);
}

it('sends recovered inputs over a retained direct path after the relay drops again', async () => {
  await link(false);
  await queueTwo();
  await link(true);
  second = Promise.withResolvers<unknown>();
  first.reject(timeout());
  await advance(5000);
  expect(reads).toBe(2);
  await relayDownKeepingDirect();
  second.resolve(projection());
  await expectDelivered();
});

it('recovers when the old read times out while only the direct path is up', async () => {
  await link(false);
  await queueTwo();
  await relayDownKeepingDirect();
  first.reject(timeout());
  await expectDelivered();
});

it('keeps holding recovered inputs when the retained direct path belongs to another device', async () => {
  await link(false);
  await queueTwo();
  await link(true);
  second = Promise.withResolvers<unknown>();
  first.reject(timeout());
  await advance(5000);
  await relayDownKeepingDirect(['another']);
  second.resolve(projection());
  await advance(60_000);
  expect(requests).toEqual([]);
  await relayDownKeepingDirect();
  await expectDelivered();
});

it('recovers a read cut off when the direct path is lost while the relay is already down', async () => {
  await relayDownKeepingDirect();
  first.reject(timeout());
  await advance(50);
  second = Promise.withResolvers<unknown>();
  act(() => makerChatStore.ensureInitialMessages(sessionId));
  for (const text of ['one', 'two']) {
    await act(async () => {
      await makerChatStore.sendMessage(sessionId, text, 'claude', '', 'default', '/synthetic');
    });
  }
  await advance(3000);
  expect(reads).toBe(2);
  expect(requests).toEqual([]);
  await relayDownKeepingDirect([]);
  await link(true);
  second.reject(timeout());
  await expectDelivered();
});

async function stopDuringRecoveredEnqueue() {
  await link(false);
  await queueTwo();
  await link(true);
  const gate = Promise.withResolvers<void>();
  nextEnqueue = { gate: gate.promise, error: new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline') };
  first.reject(timeout());
  await advance(5000);
  expect(nextEnqueue).toBeUndefined();
  stopReply = Promise.withResolvers<AgentInputProjection>();
  act(() => {
    makerChatStore.__applyStatusUpdateForTest(sessionId, {
      sessionId, status: 'Generating...', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0,
    });
    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
  });
  const stopRequest = [device, sessionId, 'maker:input:stop', ''].join('/');
  await advance(10);
  expect(requests).toContain(stopRequest);
  stopReply.resolve(projection());
  await advance(10);
  gate.resolve();
  await advance(20);
  expect(host).toEqual([]);
}

it('keeps a recovered message stopped after enqueue fails, reconnect, and another stop', async () => {
  await stopDuringRecoveredEnqueue();
  await link(false);
  await link(true);
  act(() => makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true }));
  await advance(60_000);
  expect(host).toEqual([]);
  expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(true);
});

it('delivers a stopped recovered message once after explicit resume', async () => {
  await stopDuringRecoveredEnqueue();
  act(() => makerChatStore.resumeQueue(sessionId));
  await advance(60_000);
  expect(host.map((row) => row.text)).toEqual(['one', 'two']);
  expect(new Set(host.map((row) => row.clientId)).size).toBe(2);
  await advance(60_000);
  expect(host.map((row) => row.text)).toEqual(['one', 'two']);
});

it('retries a failed recovered enqueue normally when the user did not stop', async () => {
  await link(false);
  await queueTwo();
  await link(true);
  const gate = Promise.withResolvers<void>();
  nextEnqueue = { gate: gate.promise, error: new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline') };
  first.reject(timeout());
  await advance(5000);
  expect(nextEnqueue).toBeUndefined();
  gate.resolve();
  await advance(60_000);
  expect(host.map((row) => row.text)).toEqual(['one', 'two']);
  expect(new Set(host.map((row) => row.clientId)).size).toBe(2);
  expect(requests.every((entry) => !entry.includes('maker:input:stop'))).toBe(true);
});

it('keeps a stopped recovered message held when leaving the task view', async () => {
  await stopDuringRecoveredEnqueue();
  cleanup();
  await advance(60_000);
  expect(host).toEqual([]);
});

const sentAfterStop = () => requests.filter((entry) => !entry.includes('maker:input:stop'));

function stopRunningTurn() {
  act(() => {
    makerChatStore.__applyStatusUpdateForTest(sessionId, {
      sessionId, status: 'Generating...', isRunning: true, tokenUsage: 0, contextTokens: 0, contextWindow: 0,
    });
    makerChatStore.stopSession(sessionId, { keepQueue: true, pauseQueue: true });
  });
}

it.each(['sendMessage', 'steerMessage'] as const)(
  'keeps stopped messages held when a later %s cannot be saved',
  async (via) => {
    await link(false);
    await queueTwo();
    await link(true);
    persisting = Promise.withResolvers<void>();
    first.reject(timeout());
    await advance(5000);
    expect(held).toBe(true);
    stopRunningTurn();
    persisting.resolve();
    await advance(60_000);
    expect(sentAfterStop()).toEqual([]);
    const reported = vi.spyOn(toast, 'error');
    failUpsert = true;
    let accepted: boolean | undefined;
    await act(async () => {
      accepted = await makerChatStore[via](sessionId, 'three', 'claude', '', 'default', '/synthetic');
    });
    failUpsert = false;
    expect(accepted).toBe(false);
    expect(reported).toHaveBeenCalledOnce();
    await advance(60_000);
    await link(false);
    await link(true);
    await advance(60_000);
    expect(sentAfterStop()).toHaveLength(0);
    expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(true);
    expect(makerChatStore.getLightSnapshot(sessionId).pendingQueue.map((entry) => entry.text)).toEqual(['one', 'two']);
    requests.length = 0;
    await send('three', via);
    expect(requests).toEqual(
      [
        ['maker:input:enqueue', 'one'],
        ['maker:input:enqueue', 'two'],
        [via === 'sendMessage' ? 'maker:input:enqueue' : 'maker:input:steer', 'three'],
      ].map((request) => [device, sessionId, ...request].join('/')),
    );
  },
);

it.each(['sendMessage', 'steerMessage'] as const)(
  'keeps a second stop that arrives while a %s is still being saved',
  async (via) => {
    await link(false);
    await queueTwo();
    await link(true);
    persisting = Promise.withResolvers<void>();
    first.reject(timeout());
    await advance(5000);
    stopRunningTurn();
    persisting.resolve();
    await advance(60_000);
    savingNew = Promise.withResolvers<void>();
    let settled = false;
    let sending: Promise<unknown> | undefined;
    act(() => {
      sending = Promise.resolve(makerChatStore[via](sessionId, 'three', 'claude', '', 'default', '/synthetic'))
        .then(() => { settled = true; });
    });
    await advance(20);
    expect(settled).toBe(false);
    stopRunningTurn();
    savingNew.resolve();
    await act(async () => { await sending; });
    await advance(60_000);
    await link(false);
    await link(true);
    await advance(60_000);
    expect(sentAfterStop()).toHaveLength(0);
    expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(true);
  },
);

it.each([
  ['after the reconnect', 'the late timeout'],
  ['after the reconnect', 'a late answer'],
  ['while still offline', 'the late timeout'],
] as const)('does not send queued messages when stop is pressed %s and before %s', async (when, reply) => {
  await link(false);
  await queueTwo();
  if (when === 'after the reconnect') await link(true);
  stopRunningTurn();
  await advance(20);
  if (when === 'while still offline') await link(true);
  if (reply === 'a late answer') first.resolve(projection());
  else first.reject(timeout());
  await advance(60_000);
  await link(false);
  await link(true);
  await advance(60_000);
  expect(sentAfterStop()).toHaveLength(0);
  expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(true);
  act(() => makerChatStore.resumeQueue(sessionId));
  await advance(60_000);
  expect(host.map((row) => row.text)).toEqual(['one', 'two']);
  expect(sentAfterStop().filter((entry) => entry.includes('maker:input:enqueue'))).toHaveLength(2);
});

it.each(['sendMessage', 'steerMessage'] as const)(
  'delivers a %s made after a stop that preceded the late timeout',
  async (via) => {
    await link(false);
    await queueTwo();
    await link(true);
    stopRunningTurn();
    first.reject(timeout());
    await advance(60_000);
    expect(sentAfterStop()).toEqual([]);
    await send('three', via);
    expect(sentAfterStop()).toEqual(
      [
        ['maker:input:enqueue', 'one'],
        ['maker:input:enqueue', 'two'],
        [via === 'sendMessage' ? 'maker:input:enqueue' : 'maker:input:steer', 'three'],
      ].map((request) => [device, sessionId, ...request].join('/')),
    );
  },
);

it('delivers a new message after a stop on a connection that never dropped', async () => {
  first.resolve(projection());
  await advance(20);
  stopRunningTurn();
  await advance(20);
  await send('one');
  expect(host.map((row) => row.text)).toEqual(['one']);
});

it('sends a stopped failed message when the user retries it by hand, and only that one', async () => {
  await link(false);
  await queueTwo();
  await link(true);
  const gate = Promise.withResolvers<void>();
  nextEnqueue = { gate: gate.promise, error: new Error('unexpected failure') };
  first.reject(timeout());
  await advance(5000);
  expect(nextEnqueue).toBeUndefined();
  stopRunningTurn();
  gate.resolve();
  await advance(60_000);
  const [head] = makerChatStore.getSnapshot(sessionId).pendingQueue;
  expect(head?.remoteDelivery?.state).toBe('unconfirmed');
  expect(host).toEqual([]);
  await act(async () => {
    await makerChatStore.retryRemotePendingMessage(sessionId, head!.clientId);
  });
  await advance(60_000);
  expect(host.map((row) => row.text)).toEqual(['one']);
  expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(true);
  act(() => makerChatStore.resumeQueue(sessionId));
  await advance(60_000);
  expect(host.map((row) => row.text)).toEqual(['one', 'two']);
});

const shownInputs = () => {
  const snapshot = makerChatStore.getSnapshot(sessionId);
  return [
    ...snapshot.pendingQueue.map((item) => item.text),
    ...snapshot.messages.map((message) => message.content),
  ];
};

const stopWhileSaving = async (via: 'sendMessage' | 'steerMessage') => {
  savingNew = Promise.withResolvers<void>();
  let sending: Promise<unknown> | undefined;
  act(() => {
    sending = Promise.resolve(makerChatStore[via](sessionId, 'three', 'claude', '', 'default', '/synthetic'));
  });
  await advance(20);
  stopRunningTurn();
  savingNew.resolve();
  await act(async () => { await sending; });
  await advance(20);
};

it.each([
  ['sendMessage', 'while still offline'],
  ['sendMessage', 'after the reconnect'],
  ['steerMessage', 'while still offline'],
  ['steerMessage', 'after the reconnect'],
] as const)(
  'shows and delivers a %s once when stop is pressed %s while it is being saved',
  async (via, when) => {
    await link(false);
    if (when === 'after the reconnect') await link(true);
    await stopWhileSaving(via);
    expect(shownInputs()).toEqual(['three']);
    if (when === 'while still offline') await link(true);
    first.reject(timeout());
    await advance(60_000);
    expect(shownInputs()).toEqual(['three']);
    expect(sentAfterStop()).toEqual([
      `${device}/${sessionId}/maker:input:${via === 'sendMessage' ? 'enqueue' : 'steer'}/three`,
    ]);
    expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(false);
  },
);

it.each(['sendMessage', 'steerMessage'] as const)(
  'keeps a %s behind the stopped messages when stop is pressed while it is being saved',
  async (via) => {
    await link(false);
    await queueTwo();
    await link(true);
    await stopWhileSaving(via);
    first.reject(timeout());
    await advance(60_000);
    expect(sentAfterStop()).toEqual([]);
    expect(shownInputs().sort()).toEqual(['one', 'three', 'two']);
    expect(makerChatStore.getLightSnapshot(sessionId).queuePaused).toBe(true);
    act(() => makerChatStore.resumeQueue(sessionId));
    await advance(60_000);
    expect(sentAfterStop().filter((request) => !request.includes('/maker:input:resume'))).toEqual(
      [
        ['maker:input:enqueue', 'one'],
        ['maker:input:enqueue', 'two'],
        [via === 'sendMessage' ? 'maker:input:enqueue' : 'maker:input:steer', 'three'],
      ].map((request) => [device, sessionId, ...request].join('/')),
    );
    expect(shownInputs().sort()).toEqual(['one', 'three', 'two']);
  },
);

describe('shared-task peer', () => {
  beforeAll(() => {
    device = sharedTaskHostPeer('shared-task', 'host-device');
  });
  afterAll(() => {
    device = 'remote';
  });

  it('sends recovered inputs although the account relay is down', async () => {
    await peer(false);
    await queueTwo();
    await link(false);
    await peer(true);
    first.reject(timeout());
    await expectDelivered();
  });

  const notReached = '[DEVICE_LINK_NOT_CONNECTED] peer is listed online but could not be reached yet';
  const throughWindow = (message: string) => `Error invoking remote method 'device-link:invoke': Error: ${message}`;

  it.each([
    ['sends once after reconnecting when the input never left this computer', `${notReached} (request not sent)`, ['one', 'two']],
    ['sends once when that error crossed the window boundary', throughWindow(`${notReached} (request not sent)`), ['one', 'two']],
    ['does not resend on its own when the input may have left this computer', notReached, []],
    ['does not resend on its own when the host went offline before confirming', `[DEVICE_LINK_NOT_CONNECTED] ${PEER_OFFLINE_UNCONFIRMED_MESSAGE}`, []],
    ['does not resend when that error crossed the window boundary', throughWindow(`[DEVICE_LINK_NOT_CONNECTED] ${PEER_OFFLINE_UNCONFIRMED_MESSAGE}`), []],
    ['is not misled by an attachment name', throughWindow('[DEVICE_LINK_MEDIA_TRANSFER_FAILED] upload failed: notes (request not sent).pdf'), []],
    ['is not misled by an attachment name in a connection error', throughWindow('[DEVICE_LINK_NOT_CONNECTED] upload failed: notes (request not sent)'), []],
    ['is not misled by text the host returned', throughWindow('Plugin stopped (request not sent)'), []],
    ['is not misled by the host quoting the sentence', throughWindow(`Plugin stopped: ${notReached} (request not sent)`), []],
  ] as const)('%s', async (_name, error, delivered) => {
    offlineError = error;
    first.resolve(projection());
    await advance(200);
    available = false;
    for (const text of ['one', 'two']) {
      await act(async () => { await makerChatStore.sendMessage(sessionId, text, 'claude', '', 'default', '/synthetic'); });
    }
    await advance(10 * 60_000);
    expect(host).toEqual([]);
    expect(requests.length).toBeLessThanOrEqual(delivered.length ? 30 : 4);
    available = true;
    await advance(60_000);
    expect(host.map((row) => row.text)).toEqual(delivered);
    if (!delivered.length) expect(makerChatStore.getSnapshot(sessionId).pendingQueue.map((row) => row.text)).toEqual(['one', 'two']);
  });
});
