import { sharedTaskGuestPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1, DL_SUBSCRIBE_CHANNEL, SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';

vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/cindy-test/app', getPath: () => '/tmp/cindy-test', getVersion: () => 'test' },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../settings-store.desktop', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }),
}));

import { __testing, setSessionsSubscribedListener, pushSessionActivityToController } from '../dispatch.desktop';
import {
  applyPersistedAttachments,
  persistedAttachmentError,
  resolveRestoredAttachmentRefs,
} from '../../maker-ipc/attachmentReplay.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import * as pluginEnginesIpc from '../../maker-ipc/pluginEnginesIpc';
import { isOrcaWorkerActivityPayload, SessionActivityRelay } from '../../agent-island/sessionActivityRelay';
import type { AgentIslandSessionActivity } from '../../../shared/agentIsland';
import * as subscriptions from '../subscriptions';
import { setSharedTaskDispatchHost } from '../sharedTaskDispatch';
import { rememberSharedTaskWatchScope } from '../sharedTaskPathScope';
import type { SharedTaskHost } from '../sharedTaskHost';

const guestA = sharedTaskGuestPeer('sharedTask-a', 'member-a', 'device-a');
const guestB = sharedTaskGuestPeer('sharedTask-b', 'member-b', 'device-b');
const grants = new Map<string, string>();
const metadata = [
  ['local-db:sessions:created', { sessionId: 'task-a' }],
  ['local-db:sessions:patched', { sessionId: 'task-a', patch: { title: 'Updated task' } }],
  ['local-db:sessions:activity', { sessionId: 'task-a', phase: 'completed', compactDetail: 'Done' }],
  ['local-db:session:error-persisted', { sessionId: 'task-a', clientId: 'error-row' }],
  ['usage:session-spend-changed', { sessionId: 'task-a', totalCost: 1 }],
  ['usage:session-tokens-changed', { sessionId: 'task-a', totalTokens: 100 }],
] as const;

function client() {
  return {
    getStatus: vi.fn(() => 'online'), getReliableSendQueueDepth: vi.fn(() => 0),
    canSendPush: vi.fn(() => true), sendPush: vi.fn(),
    sendInvokeResult: vi.fn(), sendLinkAccept: vi.fn(), closeLink: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  __testing.reset();
  grants.clear();
  grants.set(guestA, 'task-a'); grants.set(guestB, 'task-b');
  setSharedTaskDispatchHost({ peerStatus: (source: string) => grants.has(source) ? 'available' : 'revoked', capturePeer(source: string) {
    const sessionId = grants.get(source);
    if (!sessionId) return null;
    const current = () => grants.get(source) === sessionId;
    return {
      author: { sharedTaskId: 'sharedTask-a', sessionId, memberId: 'member-a', accountId: 'guest', displayName: 'Guest' },
      isCurrent: current, authorize: current,
    };
  } } as unknown as SharedTaskHost);
});
afterEach(() => {
  __testing.reset();
  setSharedTaskDispatchHost(null);
  vi.useRealTimers();
});

describe('shared task metadata uses only its authorized task subscription', () => {
  it('replays an idle clear after stale offline activity, only to the subscribing guest', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe(guestB, ['session:task-b']);
    subscriptions.subscribe('own-list', ['sessions']);
    subscriptions.clearController(guestA);
    __testing.forwardPush('local-db:sessions:activity', { sessionId: 'task-a', phase: 'running', attention: false });
    const relay = new SessionActivityRelay(() => {});
    setSessionsSubscribedListener((dst, sessionId) => {
      relay.replay([], payload => pushSessionActivityToController(dst, payload), sessionId);
    });
    const result = __testing.handleSubscriptionFrame(guestA, {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['session:task-a'] }],
    });
    expect(result.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    const frames = transport.sendPush.mock.calls.filter(call => call[0] === guestA && call[1] === 'local-db:sessions:activity');
    expect(frames.at(-1)?.[2]).toMatchObject({ sessionId: 'task-a', phase: 'completed', attention: false });
    expect(transport.sendPush.mock.calls.filter(call => call[0] === guestB)).toEqual([]);
    relay.dispose();
  });

  it('filters scoped replay and refuses other tasks and revoked guests', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestB, ['session:task-b']);
    const replay = vi.fn((dst: string) => {
      for (const sessionId of ['task-a', 'task-b']) {
        pushSessionActivityToController(dst, { sessionId, phase: 'running', attention: false });
      }
    });
    setSessionsSubscribedListener(replay);
    const subscribe = (sessionId: string) => __testing.handleSubscriptionFrame(guestA, {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: [`session:${sessionId}`] }],
    });
    expect(subscribe('task-b').ok).toBe(false);
    expect(replay).not.toHaveBeenCalled();
    expect(subscribe('task-a').ok).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(replay).toHaveBeenCalledExactlyOnceWith(guestA, 'task-a');
    expect(transport.sendPush.mock.calls.map(call => [call[0], call[2].sessionId])).toEqual([[guestA, 'task-a']]);
    grants.delete(guestA);
    expect(subscribe('task-a').ok).toBe(false);
    expect(replay).toHaveBeenCalledTimes(1);
  });

  it.each(metadata)('delivers %s to the matching guest and ordinary list subscriber only', async (channel, payload) => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe(guestB, ['session:task-b']);
    subscriptions.subscribe('own-list', ['sessions']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    __testing.forwardPush(channel, payload);
    await vi.advanceTimersByTimeAsync(300);
    expect(transport.sendPush.mock.calls.map((call) => call[0]).sort()).toEqual([guestA, 'own-list'].sort());
    expect(transport.sendPush.mock.calls.every((call) => call[1] === channel && call[2].sessionId === 'task-a')).toBe(true);
  });

  it.each(['online', 'reconnecting'])('keeps turn-change updates same-account only while %s', async (status) => {
    const transport = client();
    transport.getStatus.mockReturnValue(status);
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    const channel = 'maker:turn-change-set:updated';
    const payload = { sessionId: 'task-a', changeSetId: 'change-a' };
    __testing.forwardPush(channel, payload);
    await vi.advanceTimersByTimeAsync(300);
    expect(__testing.queuedPushesFor(guestA)).toEqual([]);
    if (status === 'online') {
      expect(transport.sendPush).toHaveBeenCalledWith('own-task', channel, payload);
      expect(transport.sendPush).toHaveBeenCalledTimes(1);
    } else {
      expect(transport.sendPush).not.toHaveBeenCalled();
      expect(__testing.queuedPushesFor('own-task')).toEqual([]);
    }
  });

  it('keeps copied Worker activity off legacy guests, including after offline admission and downgrade', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    const id = 'shared-worker-copy';
    grants.set(guestA, id);
    const topic = `session:${id}` as const;
    subscriptions.subscribe(guestA, [topic], 'legacy', []);
    const running = {
      sessionId: id, phase: 'running', compactDetail: 'Starting', recordStatus: 'active',
      startedAtMs: 1, lastActivityAtMs: 1, currentActionSummary: 'Starting', attention: false,
      workflow: null, turnGeneration: null, gracefulStopState: 'none', source: 'live',
    } satisfies AgentIslandSessionActivity;
    const relay = new SessionActivityRelay(payload => {
      __testing.forwardPush(SESSION_ACTIVITY_CHANNEL, structuredClone(payload));
    }, { isOrcaWorker: sessionId => sessionId === id });
    const ordinaryRelay = new SessionActivityRelay(() => {});
    try {
      relay.publish([running]);
      await vi.advanceTimersByTimeAsync(300);
      expect(transport.sendPush).not.toHaveBeenCalled();

      const capability = CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1;
      subscriptions.subscribe(guestA, [topic], 'modern', [capability]);
      subscriptions.clearController(guestA);
      relay.publish([]);
      const queued = __testing.queuedPushesFor(guestA);
      expect(queued).toEqual([{
        channel: SESSION_ACTIVITY_CHANNEL, topic, requiresOrcaWorkerActivity: true,
        payload: { sessionId: id, phase: 'completed', compactDetail: '', attention: false },
      }]);

      ordinaryRelay.publish([running]);
      expect(isOrcaWorkerActivityPayload(queued[0].payload)).toBe(false);
      const result = __testing.handleSubscriptionFrame(guestA, {
        channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: [topic], capabilities: [] }],
      });
      expect(result.ok).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(__testing.queuedPushesFor(guestA)).toEqual([]);
      expect(transport.sendPush).not.toHaveBeenCalled();
    } finally {
      relay.dispose();
      ordinaryRelay.dispose();
    }
  });

  it('keeps offline metadata under the task topic and replays it after that topic is restored', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe(guestB, ['session:task-b']);
    subscriptions.clearController(guestA);
    for (const [channel, payload] of metadata) __testing.forwardPush(channel, payload);
    expect(transport.sendPush).not.toHaveBeenCalled();
    expect(__testing.queuedPushesFor(guestA).map((item) => item.topic)).toEqual(metadata.map(() => 'session:task-a'));
    expect(__testing.queuedPushesFor(guestB)).toEqual([]);
    const result = __testing.handleSubscriptionFrame(guestA, {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['session:task-a'] }],
    });
    expect(result.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(transport.sendPush.mock.calls.filter((call) => metadata.some(([channel]) => channel === call[1]))).toHaveLength(metadata.length);
    expect(__testing.queuedPushesFor(guestA)).toEqual([]);
  });

  it('queues metadata while the relay is offline even if the guest subscription remains active', () => {
    const transport = client();
    transport.getStatus.mockReturnValue('reconnecting');
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    __testing.forwardPush(...metadata[1]);
    expect(transport.sendPush).not.toHaveBeenCalled();
    expect(__testing.queuedPushesFor(guestA)).toEqual([expect.objectContaining({ topic: 'session:task-a', channel: metadata[1][0] })]);
  });

  it.each(['revoke', 'unsubscribe'] as const)('does not deliver deferred patch/activity after %s', async (boundary) => {
    const transport = client();
    transport.getReliableSendQueueDepth.mockReturnValue(100);
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    __testing.forwardPush(...metadata[1]);
    __testing.forwardPush(...metadata[2]);
    expect(transport.sendPush).not.toHaveBeenCalled();
    if (boundary === 'revoke') grants.delete(guestA);
    else subscriptions.unsubscribe(guestA, ['session:task-a']);
    transport.getReliableSendQueueDepth.mockReturnValue(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(transport.sendPush).not.toHaveBeenCalled();
  });

  it('does not grant global metadata, another task, or a revoked remembered subscriber', () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    __testing.forwardPush('maker:provider:changed', { sessionId: 'task-a' });
    __testing.forwardPush('local-db:sessions:patched', { sessionId: 'other-task', patch: { title: 'Private' } });
    __testing.forwardPush('local-db:sessions:activity', { phase: 'completed' });
    subscriptions.clearController(guestA);
    grants.delete(guestA);
    for (const [channel, payload] of metadata) __testing.forwardPush(channel, payload);
    expect(transport.sendPush).not.toHaveBeenCalled();
    expect(__testing.queuedPushesFor(guestA)).toEqual([]);
  });
});

describe('shared task guests never see the owner private message sources', () => {
  const privateOrigin = {
    kind: 'session',
    senderSessionId: 'owner-private-task',
    senderSessionTitle: 'Owner private plan',
    senderBotId: 'bot-1',
    senderBotName: 'Cindy',
    displayText: 'please review',
  };
  const message = {
    clientId: 'm1', sessionId: 'task-a', role: 'user', content: 'please review',
    agentMeta: {
      origin: privateOrigin,
      agentFacingWireContent: { type: 'user', content: '[来自 Cindy 的补充]\n\nplease review' },
    },
  };
  const privateText = /Cindy|owner-private-task|Owner private plan|bot-1/;

  it('redacts new-message pushes for the guest but keeps them for same-account controllers', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    __testing.forwardPush('local-db:messages:created', { sessionId: 'task-a', message });
    await vi.advanceTimersByTimeAsync(300);
    const sent = new Map(transport.sendPush.mock.calls.map((call) => [call[0], call[2]]));
    expect(sent.get(guestA).message.agentMeta.origin).toEqual({ kind: 'session' });
    expect(JSON.stringify(sent.get(guestA))).not.toMatch(privateText);
    expect(sent.get('own-task').message.agentMeta).toEqual(message.agentMeta);
  });

  it('redacts an auto-bridge batch for the guest: keeps count, drops senderSessionId and worker_id', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    const batchBody = '[Auto-bridged batch: 2 worker reports]\n\n[From Orca Worker backend]\n[Auto-bridged: worker 已完成，系统自动回传结果]\n\nAPI ready\n\n---\n\n[From Orca Worker frontend]\n[Auto-bridged: worker 异常终止]\n\nUI ready';
    const batchMessage = {
      clientId: 'mb1', sessionId: 'task-a', role: 'user',
      content: JSON.stringify({ orcaSource: 'worker', content: batchBody }),
      agentMeta: { origin: { kind: 'orca', senderLabel: '', senderSessionId: 'backend-session', displayText: batchBody, autoBridge: true, autoBridgeBatchCount: 2 } },
    };
    __testing.forwardPush('local-db:messages:created', { sessionId: 'task-a', message: batchMessage });
    await vi.advanceTimersByTimeAsync(300);
    const sent = new Map(transport.sendPush.mock.calls.map((call) => [call[0], call[2]]));
    const guestMessage = sent.get(guestA).message;
    expect(guestMessage.agentMeta.origin).toEqual({ kind: 'orca', senderLabel: '', displayText: batchBody, autoBridge: true, autoBridgeBatchCount: 2 });
    expect(guestMessage.content).toContain('API ready');
    expect(JSON.stringify(sent.get(guestA))).not.toMatch(/backend-session|worker_id/);
    expect(sent.get('own-task').message.agentMeta).toEqual(batchMessage.agentMeta);
  });

  it('redacts queued-message sources in input projection pushes for the guest', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    const interjection = {
      clientId: 'q1',
      text: '[来自 Cindy 的补充]\n\nplease review',
      persistedContent: 'please review',
      origin: { ...privateOrigin, displayText: '[来自 Cindy 的补充]\n\nplease review' },
    };
    const projection = {
      sessionId: 'task-a',
      pendingQueue: [
        interjection,
        { clientId: 'q2', text: 'from lead', origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-task' } },
      ],
      recovery: { kind: 'active-turn', item: { ...interjection, clientId: 'q0' } },
    };
    __testing.forwardPush('maker:input:projection', projection);
    await vi.advanceTimersByTimeAsync(300);
    const sent = new Map(transport.sendPush.mock.calls.map((call) => [call[0], call[2]]));
    const guestView = sent.get(guestA);
    expect(guestView.pendingQueue.map((item: { text: string; origin: unknown }) => [item.text, item.origin])).toEqual([
      ['please review', { kind: 'session', senderSessionId: '', displayText: 'please review' }],
      ['from lead', { kind: 'orca', senderLabel: 'Lead' }],
    ]);
    expect(guestView.recovery.item.text).toBe('please review');
    expect(guestView.recovery.item.origin).toEqual({ kind: 'session', senderSessionId: '', displayText: 'please review' });
    expect(JSON.stringify(guestView)).not.toMatch(/Cindy|owner-private-task|Owner private plan|bot-1|lead-task/);
    expect(sent.get('own-task')).toEqual(projection);
  });

  it('redacts an auto-bridge batch in the guest queue projection: text drops worker_id', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    const cleanBody = '[From Orca Worker backend]\n[Auto-bridged: worker 已完成，系统自动回传结果]\n\nAPI ready\n\n---\n\n[From Orca Worker frontend]\n[Auto-bridged: worker 异常终止]\n\nUI ready';
    const agentText = `[Auto-bridged batch: 2 worker reports]\n\n[From Orca Worker backend (worker_id: backend)]\nAPI ready\n\n---\n\n[From Orca Worker frontend (worker_id: frontend)]\nUI ready`;
    const projection = {
      sessionId: 'task-a',
      pendingQueue: [{
        clientId: 'qb',
        text: agentText,
        persistedContent: JSON.stringify({ orcaSource: 'worker', content: cleanBody }),
        origin: { kind: 'orca', senderLabel: '', senderSessionId: 'backend-session', displayText: cleanBody, autoBridge: true, autoBridgeBatchCount: 2 },
      }],
    };
    __testing.forwardPush('maker:input:projection', projection);
    await vi.advanceTimersByTimeAsync(300);
    const sent = new Map(transport.sendPush.mock.calls.map((call) => [call[0], call[2]]));
    const guestItem = sent.get(guestA).pendingQueue[0];
    expect(guestItem.text).toBe(cleanBody);
    expect(guestItem.origin).toEqual({ kind: 'orca', senderLabel: '', displayText: cleanBody, autoBridge: true, autoBridgeBatchCount: 2 });
    expect(JSON.stringify(sent.get(guestA))).not.toMatch(/backend-session|worker_id/);
    expect(sent.get('own-task')).toEqual(projection);
  });

  it('keeps group private delivery visible in guest pushes without its source identity', () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    const message = { clientId: 'private-delivery', sessionId: 'task-a', role: 'assistant', content: 'Private reply',
      agentMeta: { sourceGroup: { groupId: 'secret-group', name: 'Secret group' } } };
    __testing.forwardPush('local-db:messages:created', { sessionId: 'task-a', message });
    const sent = new Map(transport.sendPush.mock.calls.map(call => [call[0], call[2]]));
    expect(sent.get(guestA).message.agentMeta).toEqual({ explicitDelivery: true });
    expect(JSON.stringify(sent.get(guestA))).not.toMatch(/secret-group|Secret group|sourceGroup/);
    expect(sent.get('own-task').message).toEqual(message);
  });

  it('hides owner devices, plugins and automation identities from the guest only', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);
    const sourceDevice = { deviceId: 'owner-phone', name: 'Owner iPhone', platform: 'mobile' };
    const sourcePlugin = { pluginId: 'owner-plugin', name: 'Owner Plugin', relay: { platform: 'wechat', chatType: 'group',
      chatName: 'Owner WeChat group', sender: { id: 'wxid_owner_friend', name: 'Owner friend', isOwner: false } } };
    const schedulerOrigin = { kind: 'scheduler', scheduleId: 'owner-schedule', scheduleName: 'Owner nightly', runId: 'run-1' };
    const deviceRow = { clientId: 'm2', sessionId: 'task-a', role: 'user', content: 'hi', agentMeta: { sourceDevice, sourceGroup: { groupId: 'owner-group', name: 'Private group' }, uuid: 'u2' } };
    const scheduledRow = {
      clientId: 'm3', sessionId: 'task-a', role: 'user', content: 'nightly',
      agentMeta: { origin: schedulerOrigin, sourcePlugin },
    };
    __testing.forwardPush('local-db:messages:created', { sessionId: 'task-a', message: deviceRow });
    __testing.forwardPush('local-db:messages:created', { sessionId: 'task-a', message: scheduledRow });
    const hookRow = {
      clientId: 'm4', sessionId: 'task-a', role: 'user', content: 'from slack',
      agentMeta: { origin: { kind: 'scheduler', scheduleId: 'hook:owner-conn', scheduleName: 'Hook · Owner Slack' } },
    };
    __testing.forwardPush('local-db:messages:created', { sessionId: 'task-a', message: hookRow });
    const projection = {
      sessionId: 'task-a',
      pendingQueue: [
        { clientId: 'q3', text: 'hi', persistedContent: 'hi', sourceDevice, sourcePlugin },
        {
          clientId: 'q4',
          text: 'nightly\n\n---\n[Scheduled run context]\nschedule: 「Owner nightly」(schedule_id: owner-schedule)',
          persistedContent: 'nightly',
          origin: schedulerOrigin,
        },
      ],
    };
    __testing.forwardPush('maker:input:projection', projection);
    await vi.advanceTimersByTimeAsync(300);
    const guestPushes = transport.sendPush.mock.calls.filter((call) => call[0] === guestA).map((call) => call[2]);
    const ownPushes = transport.sendPush.mock.calls.filter((call) => call[0] === 'own-task').map((call) => call[2]);
    const guestRows = guestPushes.filter((payload) => payload.message).map((payload) => payload.message.agentMeta);
    expect(guestRows).toEqual([
      { uuid: 'u2' },
      { origin: { kind: 'scheduler' } },
      { origin: { kind: 'scheduler', scheduleId: 'hook:' } },
    ]);
    const guestQueue = guestPushes.find((payload) => payload.pendingQueue).pendingQueue;
    expect(guestQueue[0]).toEqual({ clientId: 'q3', text: 'hi', persistedContent: 'hi' });
    expect(guestQueue[1].origin).toEqual({ kind: 'scheduler' });
    expect(guestQueue[1].text).toBe('nightly');
    expect(JSON.stringify(guestPushes)).not.toMatch(
      /owner-phone|Owner iPhone|owner-plugin|Owner Plugin|owner-group|Private group|owner-schedule|Owner nightly|run-1|owner-conn|Owner Slack|relay|wechat|Owner WeChat group|wxid_owner_friend|Owner friend/,
    );
    expect(ownPushes.filter((payload) => payload.message).map((payload) => payload.message.agentMeta))
      .toEqual([deviceRow.agentMeta, scheduledRow.agentMeta, hookRow.agentMeta]);
    expect(ownPushes.find((payload) => payload.pendingQueue)).toEqual(projection);
  });

  it('redacts message history and queue reads answered to the guest only', () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    __testing.sendInvokeResultSafe(transport as never, guestA, 'r1', { ok: true, result: [message] }, 'local-db:messages:list', ['task-a']);
    __testing.sendInvokeResultSafe(transport as never, 'own-task', 'r2', { ok: true, result: [message] }, 'local-db:messages:list', ['task-a']);
    __testing.sendInvokeResultSafe(transport as never, guestA, 'r3', {
      ok: true,
      result: {
        sessionId: 'task-a',
        pendingQueue: [{ clientId: 'q1', text: 'x', persistedContent: 'please review', origin: privateOrigin }],
      },
    }, 'maker:input:get-projection', ['task-a']);
    const results = new Map(transport.sendInvokeResult.mock.calls.map((call) => [call[1], call[2]]));
    expect(results.get('r1').result[0].agentMeta.origin).toEqual({ kind: 'session' });
    expect(JSON.stringify(results.get('r1'))).not.toMatch(privateText);
    expect(results.get('r2').result[0].agentMeta.origin).toEqual(privateOrigin);
    expect(results.get('r3').result.pendingQueue[0].origin).toEqual({ kind: 'session', senderSessionId: '', displayText: 'please review' });
  });

  it('restores sent OSS attachment refs for shared-task guests across projection pushes and all maker:input invoke replies without mutating host items', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    subscriptions.subscribe(guestA, ['session:task-a']);
    subscriptions.subscribe('own-task', ['session:task-a']);

    const pdfRef = 'cindy-oss-attach:pdf-object-key';
    const imageRef = 'xdt-oss-attach://img-object-key?name=screen.png';
    const hostPdfPath = '/Users/host-owner/Library/Application Support/Cindy/cindy-media/blobs/aaa.pdf';
    const hostPdfUrl = 'cindy-media://blobs/aaa.pdf';
    const hostImagePath = '/Users/host-owner/Library/Application Support/Cindy/image-cache/bbb.png';
    const hostImageUrl = 'xdt-image://bbb.png';
    const hostImagePath2 = '/Users/host-owner/Library/Application Support/Cindy/image-cache/ccc.png';
    const hostImageUrl2 = 'xdt-image://ccc.png';

    const originalPersisted = JSON.stringify({
      text: 'check attachments',
      files: [{ name: 'report.pdf', path: pdfRef, url: pdfRef }],
      images: [{ url: imageRef }],
    });
    const localizedPersisted = JSON.stringify({
      text: 'check attachments',
      files: [{ name: 'report.pdf', path: hostPdfPath, url: hostPdfUrl }],
      images: [{ url: hostImageUrl }],
    });
    const relocalizedPersisted = JSON.stringify({
      text: 'check attachments',
      files: [{ name: 'report.pdf', path: hostPdfPath, url: hostPdfUrl }],
      images: [{ url: hostImageUrl2 }],
    });

    const item: AgentInputQueuedMessage = {
      clientId: 'q-attach',
      text: 'check attachments',
      persistedContent: originalPersisted,
      model: 'model',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/workspace/project',
      files: [
        { id: 'f1', name: 'report.pdf', path: pdfRef, url: pdfRef, category: 'pdf', ext: '.pdf', size: 12, mimeType: 'application/pdf' },
        { id: 'i1', name: 'screen.png', path: imageRef, url: imageRef, category: 'image', ext: '.png', size: 24, mimeType: 'image/png' },
      ],
      chatMessage: {
        clientId: 'q-attach',
        role: 'user',
        content: originalPersisted,
        files: [{ name: 'report.pdf', path: pdfRef, url: pdfRef }],
        images: [{ url: imageRef, mimeType: 'image/png', originalName: 'screen.png' }],
      },
      createOpts: { agentKind: 'codex', model: 'model', workingDir: '/workspace/project' },
    };

    applyPersistedAttachments(item, localizedPersisted, new Map([
      [pdfRef, { absPath: hostPdfPath, url: hostPdfUrl }],
      [imageRef, { absPath: hostImagePath, url: hostImageUrl }],
    ]));
    applyPersistedAttachments(item, relocalizedPersisted, new Map([
      [hostImageUrl, { absPath: hostImagePath2, url: hostImageUrl2 }],
    ]));

    const projectedClone = { ...item };
    const recoveryClone = { ...item, clientId: 'q-attach-recovery', chatMessage: { ...item.chatMessage, clientId: 'q-attach-recovery' } };
    const projection = {
      sessionId: 'task-a',
      pendingQueue: [projectedClone],
      recovery: { kind: 'active-turn', item: recoveryClone },
      unsentInputs: [{ item: projectedClone, generation: 1, receivedAt: 1 }],
    };

    __testing.forwardPush('maker:input:projection', projection);
    await vi.advanceTimersByTimeAsync(300);

    const guestPush = transport.sendPush.mock.calls.find(
      (call) => call[0] === guestA && call[1] === 'maker:input:projection',
    )?.[2];
    const ownPush = transport.sendPush.mock.calls.find(
      (call) => call[0] === 'own-task' && call[1] === 'maker:input:projection',
    )?.[2];

    expect(guestPush).toBeDefined();
    expect(guestPush).not.toHaveProperty('unsentInputs');
    expect(JSON.stringify(guestPush)).not.toMatch(/host-owner|cindy-media:\/\/|xdt-image:\/\/|desktop-host/);
    expect(guestPush.pendingQueue[0].files).toEqual([
      expect.objectContaining({ id: 'f1', path: pdfRef, url: pdfRef }),
      expect.objectContaining({ id: 'i1', path: imageRef, url: imageRef }),
    ]);
    expect(guestPush.pendingQueue[0].files[1]).not.toHaveProperty('pathOrigin');
    expect(guestPush.pendingQueue[0].chatMessage.files).toEqual([{ name: 'report.pdf', path: pdfRef, url: pdfRef }]);
    expect(guestPush.pendingQueue[0].chatMessage.images).toEqual([{ url: imageRef, mimeType: 'image/png', originalName: 'screen.png' }]);
    expect(JSON.parse(guestPush.pendingQueue[0].persistedContent)).toEqual(JSON.parse(originalPersisted));
    expect(JSON.parse(guestPush.pendingQueue[0].chatMessage.content)).toEqual(JSON.parse(originalPersisted));
    expect(guestPush.recovery.item.files[0]).toMatchObject({ path: pdfRef, url: pdfRef });
    expect(guestPush.recovery.item.files[1]).toMatchObject({ path: imageRef, url: imageRef });
    expect(guestPush.recovery.item.files[1]).not.toHaveProperty('pathOrigin');
    expect(Object.keys(guestPush.pendingQueue[0]).sort()).toEqual(Object.keys(projectedClone).sort());

    expect(ownPush.pendingQueue[0].files[0]).toMatchObject({ path: hostPdfPath, url: hostPdfUrl });
    expect(ownPush.pendingQueue[0].files[1]).toMatchObject({ path: hostImagePath2, url: hostImageUrl2, pathOrigin: 'desktop-host' });
    expect(item.files?.[0]).toMatchObject({ path: hostPdfPath, url: hostPdfUrl });
    expect(item.files?.[1]).toMatchObject({ path: hostImagePath2, url: hostImageUrl2, pathOrigin: 'desktop-host' });

    const projectionChannels = [
      'maker:input:get-projection',
      'maker:input:enqueue',
      'maker:input:resume',
      'maker:input:set-expanded',
      'maker:input:stop',
      'maker:input:remove',
      'maker:input:update-text',
      'maker:input:update-content',
      'maker:input:set-edit-lock',
    ] as const;
    for (const channel of projectionChannels) {
      __testing.sendInvokeResultSafe(
        transport as never,
        guestA,
        `guest-${channel}`,
        { ok: true, result: projection },
        channel,
        ['task-a'],
      );
    }
    __testing.sendInvokeResultSafe(transport as never, guestA, 'guest-steer', { ok: true, result: true }, 'maker:input:steer', ['task-a']);
    __testing.sendInvokeResultSafe(transport as never, 'own-task', 'own-enqueue', { ok: true, result: projection }, 'maker:input:enqueue', ['task-a']);

    const replies = new Map(transport.sendInvokeResult.mock.calls.map((call) => [call[1], call[2]]));
    for (const channel of projectionChannels) {
      const reply = replies.get(`guest-${channel}`);
      expect(reply?.ok).toBe(true);
      expect(reply.result).not.toHaveProperty('unsentInputs');
      expect(JSON.stringify(reply.result)).not.toMatch(/host-owner|cindy-media:\/\/|xdt-image:\/\/|desktop-host/);
      expect(reply.result.recovery.item.files[0]).toMatchObject({ path: pdfRef, url: pdfRef });
    }
    expect(replies.get('guest-steer')).toEqual({ ok: true, result: true });
    expect(replies.get('own-enqueue').result.recovery.item.files[0]).toMatchObject({ path: hostPdfPath, url: hostPdfUrl });

    const newOssRef = 'xdt-oss-attach://new-image-key?name=extra.png';
    const guestEdited: AgentInputQueuedMessage = {
      ...guestPush.pendingQueue[0],
      text: 'edited attachments',
      persistedContent: JSON.stringify({
        text: 'edited attachments',
        files: [{ name: 'report.pdf', path: pdfRef, url: pdfRef }],
        images: [{ url: imageRef }, { url: newOssRef }],
      }),
      files: [
        ...guestPush.pendingQueue[0].files,
        { id: 'i2', name: 'extra.png', path: newOssRef, url: newOssRef, category: 'image', ext: '.png', size: 10, mimeType: 'image/png' },
      ],
    };
    const resolved = resolveRestoredAttachmentRefs(projectedClone, guestEdited);
    expect(resolved.files?.[0]).toMatchObject({ path: hostPdfPath, url: hostPdfUrl });
    expect(resolved.files?.[1]).toMatchObject({ path: hostImagePath2, url: hostImageUrl2, pathOrigin: 'desktop-host' });
    expect(resolved.files?.[2]).toMatchObject({ path: newOssRef, url: newOssRef });
    expect(resolved.files?.[2]).not.toHaveProperty('pathOrigin');
    expect(JSON.parse(resolved.persistedContent)).toEqual({
      text: 'edited attachments',
      files: [{ name: 'report.pdf', path: hostPdfPath, url: hostPdfUrl }],
      images: [{ url: hostImageUrl2 }, { url: newOssRef }],
    });
    expect(await persistedAttachmentError(resolved)).toContain('ATTACHMENT_SOURCE_UNAVAILABLE');
  });
});

describe('shared task MCP App data stays at the owner boundary', () => {
  const message = {
    clientId: 'app-card',
    sessionId: 'task-a',
    role: 'assistant',
    agentMeta: { mcpApp: true },
    content: {
      mcpApp: {
        version: 1,
        serverId: 'private-server',
        serverRevision: 'private-revision',
        resourceUri: 'ui://private/app',
        connectionId: 'private-connection',
        tool: {
          name: 'draft',
          title: 'Draft form',
          inputSchema: { type: 'object', description: 'private-schema' },
          _meta: { private: 'tool' },
        },
        arguments: { private: 'input' },
        result: {
          content: [
            { type: 'text', text: 'Saved result', _meta: { private: 'block' } },
            { type: 'resource', resource: { text: 'private-html' } },
            { type: 'image', data: 'private-image' },
            { type: 'text', text: 'Second paragraph' },
          ],
          structuredContent: { private: 'structured' },
          _meta: { private: 'view-only' },
        },
        future: 'private-future',
      },
      future: 'private-envelope',
    },
  };
  const expected = {
    mcpAppHistory: { version: 1, customMcp: true, title: 'Draft form', text: 'Saved result\n\nSecond paragraph' },
  };

  it.each(['online', 'reconnecting'])(
    'redacts %s pushes before delivery or offline queueing',
    async (status) => {
      const transport = client();
      transport.getStatus.mockReturnValue(status);
      __testing.setActiveClient(transport as never);
      subscriptions.subscribe(guestA, ['session:task-a']);
      subscriptions.subscribe('own-task', ['session:task-a']);
      __testing.forwardPush('local-db:messages:created', { sessionId: 'task-a', message });
      await vi.advanceTimersByTimeAsync(300);
      const payload = (peer: string) =>
        status === 'online'
          ? transport.sendPush.mock.calls.find((call) => call[0] === peer)![2]
          : __testing.queuedPushesFor(peer)[0].payload;
      expect(payload(guestA).message.content).toEqual(expected);
      expect(JSON.stringify(payload(guestA))).not.toMatch(
        /private-|structuredContent|arguments|_meta/,
      );
      expect(payload('own-task').message.content).toEqual(message.content);
      expect(message.content.mcpApp.arguments).toEqual({ private: 'input' });
    },
  );

  it.each(['local-db:messages:list', 'local-db:messages:view', 'local-db:messages:work-details'])(
    'redacts %s history while preserving same-account results',
    (channel) => {
      const transport = client();
      __testing.setActiveClient(transport as never);
      const page =
        channel === 'local-db:messages:list'
          ? [message]
          : {
              messages: [message],
              items: [
                {
                  type: 'work',
                  key: 'work',
                  summary: {},
                  children: [{ type: 'messages', key: 'prose', messages: [message] }],
                },
              ],
            };
      __testing.sendInvokeResultSafe(
        transport as never,
        guestA,
        'guest',
        { ok: true, result: page },
        channel,
        ['task-a'],
      );
      __testing.sendInvokeResultSafe(
        transport as never,
        'own-task',
        'owner',
        { ok: true, result: page },
        channel,
        ['task-a'],
      );
      const results = new Map(
        transport.sendInvokeResult.mock.calls.map((call) => [call[1], call[2].result]),
      );
      const guest = results.get('guest');
      expect(
        channel === 'local-db:messages:list' ? guest[0].content : guest.messages[0].content,
      ).toEqual(expected);
      if (channel !== 'local-db:messages:list')
        expect(guest.items[0].children[0].messages[0].content).toEqual(expected);
      expect(JSON.stringify(guest)).not.toMatch(/private-|structuredContent|arguments|_meta/);
      expect(results.get('owner')).toEqual(page);
    },
  );
});

describe('shared task workdir watch', () => {
  it('delivers file tree events only to the guest whose admitted watch matches, and stops after revoke', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    const watch = 'fs-watch:/host/task-a';
    expect(__testing.handleSubscriptionFrame(guestA, { channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: [watch] }] }).ok).toBe(false);
    expect(__testing.handleSubscriptionFrame(guestA, {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['session:task-a', watch] }],
    }, new Set([watch])).ok).toBe(true);
    subscriptions.subscribe(guestB, ['session:task-b']);
    subscriptions.subscribe('own-task', [watch]);
    const event = { workdir: '/host/task-a', type: 'add', relPath: 'a.ts' };
    __testing.forwardPush('maker:file-browser:event', event);
    await vi.advanceTimersByTimeAsync(300);
    expect(transport.sendPush.mock.calls.map((call) => call[0])).toEqual(['own-task']);
    transport.sendPush.mockClear();
    rememberSharedTaskWatchScope('task-a', '/host/task-a', { accepts: (relPath: string) => relPath === 'a.ts' } as never);
    __testing.forwardPush('maker:file-browser:event', event);
    await vi.advanceTimersByTimeAsync(300);
    expect(transport.sendPush.mock.calls.map((call) => call[0]).sort()).toEqual([guestA, 'own-task'].sort());
    transport.sendPush.mockClear();
    __testing.forwardPush('maker:file-browser:event', { ...event, relPath: 'kept.ts' });
    await vi.advanceTimersByTimeAsync(300);
    expect(transport.sendPush.mock.calls.map((call) => call[0])).toEqual(['own-task']);
    transport.sendPush.mockClear();
    grants.delete(guestA);
    __testing.forwardPush('maker:file-browser:event', event);
    await vi.advanceTimersByTimeAsync(300);
    expect(transport.sendPush.mock.calls.map((call) => call[0])).toEqual(['own-task']);
  });

  it('releases a guest watch on the old workdir when the owner moves the task', async () => {
    const transport = client();
    __testing.setActiveClient(transport as never);
    const oldWatch = 'fs-watch:/host/task-a';
    expect(__testing.handleSubscriptionFrame(guestA, {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: ['session:task-a', oldWatch] }],
    }, new Set([oldWatch])).ok).toBe(true);
    subscriptions.subscribe(guestB, ['session:task-b', 'fs-watch:/host/task-b']);
    subscriptions.subscribe('own-task', [oldWatch]);
    __testing.forwardPush('local-db:sessions:patched', { sessionId: 'task-a', patch: { workingDir: '/host/task-a/' } });
    __testing.forwardPush('local-db:sessions:patched', { sessionId: 'task-a', patch: { title: 'Renamed' } });
    expect(subscriptions.controllerHasTopic(guestA, oldWatch)).toBe(true);
    __testing.forwardPush('local-db:sessions:patched', { sessionId: 'task-a', patch: { workingDir: '/host/moved' } });
    expect(subscriptions.controllerHasTopic(guestA, oldWatch)).toBe(false);
    expect(subscriptions.controllerHasTopic(guestA, 'session:task-a')).toBe(true);
    expect(subscriptions.controllerHasTopic(guestB, 'fs-watch:/host/task-b')).toBe(true);
    expect(subscriptions.controllerHasTopic('own-task', oldWatch)).toBe(true);
    transport.sendPush.mockClear();
    __testing.forwardPush('maker:file-browser:event', { workdir: '/host/task-a', type: 'add', relPath: 'a.ts' });
    await vi.advanceTimersByTimeAsync(300);
    expect(transport.sendPush.mock.calls.map((call) => call[0])).toEqual(['own-task']);
  });

  it('rejects an oversized topic frame without admitting it', async () => {
    const frame = await __testing.handleSubscriptionFrame(guestA, {
      channel: DL_SUBSCRIBE_CHANNEL, args: [{ topics: Array.from({ length: 50 }, (_, i) => `fs-watch:/host/x-${i}`) }],
    });
    expect(frame.ok).toBe(false);
    expect(subscriptions.getControllerTopics(guestA)).toEqual([]);
  });

  it('enriches pluginEngineDisplay on route patches for shared-task guests only', async () => {
    const spy = vi.spyOn(pluginEnginesIpc, 'listPluginEngineViewsForAdmission').mockResolvedValue([
      {
        key: 'cindy-antigravity-acp:agy',
        providerId: 'acp-plugin:cindy-antigravity-acp:agy',
        ghostId: 'cindy-antigravity-acp',
        harnessId: 'agy',
        name: 'Google Gemini',
        harnessBrand: 'antigravity',
        availability: { state: 'available' },
        models: [
          {
            id: 'gemini-neon',
            displayName: 'Gemini Neon',
            efforts: ['low', 'high'],
            defaultEffort: 'high',
          },
        ],
        permissionModes: [{ id: 'ask', displayName: 'Ask' }],
        defaultPermissionMode: 'ask',
      },
    ]);
    try {
      const transport = client();
      __testing.setActiveClient(transport as never);
      subscriptions.subscribe(guestA, ['session:task-a']);
      subscriptions.subscribe('own-task', ['sessions']);
      __testing.forwardPush('local-db:sessions:patched', {
        sessionId: 'task-a',
        patch: {
          agentKind: 'acp',
          providerId: 'acp-plugin:cindy-antigravity-acp:agy',
          model: 'gemini-neon',
          effort: 'high',
        },
      });
      await vi.advanceTimersByTimeAsync(100);
      const guestCall = transport.sendPush.mock.calls.find(
        (call) => call[0] === guestA && call[1] === 'local-db:sessions:patched',
      );
      const ownCall = transport.sendPush.mock.calls.find(
        (call) => call[0] === 'own-task' && call[1] === 'local-db:sessions:patched',
      );
      expect(spy).toHaveBeenCalledWith('acp-plugin:cindy-antigravity-acp:agy', 'gemini-neon');
      expect(guestCall?.[2]).toMatchObject({
        sessionId: 'task-a',
        patch: {
          model: 'gemini-neon',
          pluginEngineDisplay: {
            engineName: 'Google Gemini',
            modelName: 'Gemini Neon',
            effort: 'high',
            harnessBrand: 'antigravity',
          },
        },
      });
      expect((ownCall?.[2] as { patch?: Record<string, unknown> })?.patch).not.toHaveProperty('pluginEngineDisplay');
    } finally {
      spy.mockRestore();
    }
  });
});
