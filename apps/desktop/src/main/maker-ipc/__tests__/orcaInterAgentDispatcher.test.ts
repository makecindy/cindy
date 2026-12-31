import { createOrcaTeamRosterNotes } from '../orcaTeamRosterNote.js';
import type { AgentSessionHandle, SendOptions, SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';
import type { AgentEvent, Logger, Maker } from '@cindy/maker-core';
import { createOrcaWorkerBridgeMcpProvider } from '@cindy/orca-workflow';
import { Session, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_DELEGATED_CONTINUATION, appendAutoReviewUserIntent, AUTO_REVIEW_USER_INTENT } from '@cindy/maker-core';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import * as schema from '../../localDb/schema.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { writeMessageRow } from '../../localDb/messageWrite.js';
import { listMessagesForAgentHandoff } from '../../localDb/agentHandoffHistory.js';
import { createOrcaLifecycleService, type OrcaLifecycleDeps } from '../orcaLifecycleService.js';
import { initialTaskState } from '../../../../../../packages/lizi-mcps/src/xdt-helper/create_worker.js';

import type { AgentInputQueuedMessage, AgentInputMakerMessage } from '../../../shared/agentInputQueue.js';
import {
  createOrcaInterAgentDispatcher,
  type OrcaInterAgentDispatcherDeps,
  type OrcaInterAgentDispatcher,
  rebuildQueuedOrcaWorkerMessage,
} from '../orcaInterAgentDispatcher.js';
import { AgentInputCoordinator, type AgentInputSendOpts } from '../agent-input-coordinator.js';
import type { AutoReviewHistoryMessage } from '../autoReviewUserIntent.js';
import { finalizeAppliedSessionModelChoice } from '../../localDb/sessionModelChoice.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore.js';
import { runModelGroupBeforeSend, type RunModelGroupBeforeSendPorts } from '../../model-groups/applyTurnRouting.js';
import * as sessionBindings from '../../model-groups/sessionBindings.js';
import { createOrcaWorkerReportQueue } from '../orcaWorkerReportQueue.js';
import { hasSendToSessionLock, withSendToSessionLock } from '../sendToSessionLock.js';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { QUEUED_TURN_BATCH, queuedSendClientIds, QUEUE_BATCH_MAX_CHARS as AUTO_BRIDGE_BATCH_MAX_CHARS, QUEUE_BATCH_MAX_ITEMS as AUTO_BRIDGE_BATCH_MAX_ITEMS } from '../queuedTurnBatch.js';

const mocks = vi.hoisted(() => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => mocks.logger,
}));

interface TestSessionMeta {
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
  workDir: string;
  model: string;
}

function createLiveSession(
  send: (message: UserMessage, opts?: SessionSendOptions) => Promise<SessionSendResult>,
  agentKind: TestSessionMeta['agentKind'] = 'codex',
) {
  return {
    id: 'target-session',
    agentKind,
    isTurnRunning: vi.fn(() => false),
    send: vi.fn(send),
  };
}

function createHarness(overrides: Partial<OrcaInterAgentDispatcherDeps<TestSessionMeta>> = {}) {
  const order: string[] = [];
  const queuedItems: AgentInputQueuedMessage[] = [];
  const createOpts = {
    agentKind: 'codex' as const,
    workingDir: 'C:\\repo',
    model: 'gpt-5.4',
    permissionMode: 'bypassPermissions',
  };
  const meta: TestSessionMeta = {
    agentKind: 'codex',
    workDir: 'C:\\repo',
    model: 'gpt-5.4',
  };
  const dbRow = {
    title: 'Target Session',
    status: 'active',
    userSendAt: Date.parse('2026-06-12T01:02:03.000Z'),
  };
  const liveSession = createLiveSession(async (_message, opts) => {
    order.push('send-called');
    await opts?.onAccepted?.();
    order.push('vendor-released');
    return { accepted: true };
  });
  const deps: OrcaInterAgentDispatcherDeps<TestSessionMeta> = {
    planOrcaRosterNote: async () => null,
    createId: vi.fn(() => 'client-1'),
    onDirectInputDispatched: vi.fn(async () => {}),
    getSessionMeta: vi.fn(async () => meta),
    getSessionRowSnapshot: vi.fn(async () => dbRow),
    getLiveSession: vi.fn(() => liveSession),
    shouldQueueNewTurn: vi.fn(() => false),
    hasSendToSessionLock: vi.fn(() => false),
    buildCreateOptsForQueuedSession: vi.fn(async () => createOpts),
    enqueueQueuedMessage: vi.fn((_sessionId, item) => {
      queuedItems.push(item);
    }),
    reserveNextQueuedMessage: vi.fn(async (_sessionId, item, onReserved) => {
      queuedItems.unshift(item);
      onReserved?.();
      return true;
    }),
    sendToSessionInternal: vi.fn(async () => ({
      ok: true,
      targetSessionId: 'target-session',
      agentKind: 'codex',
      wakeKind: 'resumed',
      targetTitle: dbRow.title,
      targetLastUserSendAt: new Date(dbRow.userSendAt).toISOString(),
    } as const)),
    createDbMessage: vi.fn(async () => {
      order.push('db');
    }),
    beginDirectTurnChangeSet: vi.fn(async () => {
      order.push('change-set');
    }),
    abortDirectTurnChangeSet: vi.fn(() => {
      order.push('abort-change-set');
    }),
    resolveWorkerSenderLabel: vi.fn(async (_workerId, fallback) => fallback),
    isSessionRunningError: vi.fn((err) =>
      err instanceof Error && (err as { code?: string }).code === 'SESSION_RUNNING'
    ),
    log: mocks.logger,
    ...overrides,
  };
  const dispatcher = createOrcaInterAgentDispatcher(deps);
  return { dispatcher, deps, order, queuedItems, liveSession };
}

function firstQueuedItem(items: AgentInputQueuedMessage[]): AgentInputQueuedMessage {
  const item = items[0];
  expect(item).toBeDefined();
  if (!item) throw new Error('expected a queued item');
  return item;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('batch first task delivery', () => {
  function createFirstTask(h: ReturnType<typeof createHarness>, images?: string[]) {
    const lifecycle: Partial<OrcaLifecycleDeps> = {
      getActiveTeamByLead: async () => ({ id: 'team', leadSessionId: 'lead', workerPermissionMode: 'auto' }),
      getWorkerPermissionMode: () => 'auto',
      createWorkerInTeam: async () => ({ ok: true, teamId: 'team', workerId: 'worker', workerSessionId: 'target-session',
        workingDir: '/fixture', resolved: { agent: 'codex', model: 'fixture', effort: null, fastMode: false,
          providerId: null, role: 'developer', label: 'worker' } }),
      broadcastSessionCreated: () => {}, broadcastOrcaWorkerChanged: () => {},
      dispatchWorkerTask: async ({ targetSessionId, message, initialTaskClientId, imagePaths, dispatchMeta }) => {
        const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId, rawContent: message, source: 'lead', senderLabel: 'Lead', initialTaskClientId, imagePaths, meta: dispatchMeta,
        });
        if (!result.ok) return { dispatched: false, dispatchOutcome: result.dispatchOutcome };
        return { dispatched: true, dispatchOutcome: result.dispatchOutcome, agentKind: 'codex', wakeKind: 'resumed',
          targetTitle: null, targetLastUserSendAt: null };
      },
    };
    return createOrcaLifecycleService(lifecycle as OrcaLifecycleDeps).createWorker({
      leadSessionId: 'lead', label: 'worker', agent: 'codex', role: 'developer',
      initialTask: 'Review changes', initialTaskImages: images, retryRejectedInitialTask: true,
    });
  }

  it('keeps one durable input for engine replay after a persisted first send is rejected and retried', async () => {
    const sqlite = new Database(':memory:');
    for (const table of [schema.sessions, schema.messages]) {
      const config = getTableConfig(table);
      sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
        `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(', ')})`);
    }
    const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
    setCurrentDbClient(client, 'fixture');
    try {
      const writes: boolean[] = [];
      const h = createHarness({
        createId: () => crypto.randomUUID(),
        createDbMessage: async (id, body) => { writes.push((await writeMessageRow(client, id, body)).created); },
      });
      h.liveSession.send.mockImplementationOnce(async (_message, opts) => {
        await opts?.onAccepted?.();
        expect(writes).toEqual([true]);
        return { accepted: false, reason: 'provider-rejected-before-dispatch' };
      });
      expect(await createFirstTask(h)).toMatchObject({ ok: true, dispatched: true });
      expect(writes).toEqual([true, false]);
      expect(h.liveSession.send).toHaveBeenCalledTimes(2);
      const replay = await listMessagesForAgentHandoff('target-session', null, undefined, 'replay');
      expect(replay).toMatchObject([{ role: 'user', content: { orcaSource: 'lead', content: 'Review changes' } }]);
    } finally {
      clearCurrentDbClient(client);
      await client.dispose();
      sqlite.close();
    }
  });

  it.each(['unreadable', 'SSH', 'lost receipt'])('preserves the first-task receipt for %s', async mode => {
    const h = createHarness({
      validateImageAttachments: async () => ({ ok: false, message: 'image not found or unreadable' }),
      getSessionRowSnapshot: async () => ({ title: null, status: 'active', userSendAt: null, remoteHostId: mode === 'SSH' ? 'remote' : null }),
    });
    h.liveSession.send.mockRejectedValue(new Error('adapter reply lost'));
    const result = await createFirstTask(h, mode === 'lost receipt' ? undefined : ['/fixture.png']);
    if (!result.ok) throw new Error(result.message);
    expect(initialTaskState(true, result)).toBe(mode === 'lost receipt' ? 'unknown' : 'not_delivered');
    expect(h.liveSession.send).toHaveBeenCalledTimes(mode === 'lost receipt' ? 1 : 0);
    if (mode !== 'lost receipt') {
      expect(result.dispatchOutcome).toMatchObject({ code: 'SEND_FAILED',
        message: expect.stringContaining(mode === 'SSH' ? 'SSH remote targets' : 'image not found or unreadable') });
      expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
      expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
    }
  });
});

describe('sender-chosen steering into an active turn', () => {
  const report = {
    targetSessionId: 'target-session', rawContent: 'Completed work', source: 'worker' as const,
    senderLabel: 'Worker', workerId: 'worker-1', meta: { source: 'orca', context: 'report-test' },
  };
  const assignment = { ...report, source: 'lead' as const, senderLabel: 'Lead' };

  it.each([report, assignment])('rejects manual Pi compact waiting behind a $source dispatch before agent_start', async input => {
    const sid = input.targetSessionId;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const prepare = vi.fn(async () => { await gate; return false; });
    let close!: () => void;
    const closed = new Promise<void>(resolve => { close = resolve; });
    const compactSession = vi.fn(async () => ({}));
    const handle = {
      id: 'native-thread', agentKind: 'pi', model: 'm',
      send: vi.fn(async () => {}), isTurnRunning: () => false, compactSession,
      async *events() { await closed; },
      async close() { close(); }, async abort() {}, setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
    const session = new Session({
      id: sid, agentKind: 'pi', workDir: '/fixture', handle,
      capabilities: { manualCompact: { supported: true } } as never,
      logger: { ...mocks.logger, trace() {}, fatal() {}, child: () => mocks.logger } as unknown as Logger,
      turnStallMs: 0,
    });
    onTestFinished(async () => { release(); await session.close(); });
    const h = createHarness({
      getLiveSession: () => session, withSendToSessionLock, hasSendToSessionLock,
      prepareUnhealthySession: prepare,
    });
    const dispatch = h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(input);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    expect(session.isTurnRunning()).toBe(false);
    const compact = withSendToSessionLock(sid, () => session.compactSession());
    release();
    await expect(dispatch).resolves.toMatchObject({ ok: true, mode: 'dispatched' });
    await expect(compact).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(compactSession).not.toHaveBeenCalled();
  });

  it.each(['idle', 'replacement', 'closed', 'pending'] as const)('prepares the idle Worker route before dispatch (%s)', async mode => {
    const replacement = createLiveSession(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    }, 'pi');
    let pending = false;
    const h = createHarness({
      hasPendingAgentSwitch: () => pending,
      prepareLiveModelGroupRoute: async () => {
        h.order.push('route');
        if (mode === 'replacement') vi.mocked(h.deps.getLiveSession).mockReturnValue(replacement);
        if (mode === 'closed') vi.mocked(h.deps.getLiveSession).mockReturnValue(null);
        pending = mode === 'pending';
      },
    });
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(assignment);
    expect(result).toMatchObject({ ok: true, mode: mode === 'pending' ? 'queued' : 'dispatched' });
    expect(h.order[0]).toBe('route');
    expect(h.liveSession.send).toHaveBeenCalledTimes(mode === 'idle' ? 1 : 0);
    expect(replacement.send).toHaveBeenCalledTimes(mode === 'replacement' ? 1 : 0);
    expect(h.deps.sendToSessionInternal).toHaveBeenCalledTimes(mode === 'closed' ? 1 : 0);
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledTimes(mode === 'pending' ? 1 : 0);
  });

  it('passes image detection to routing before a direct assignment', async () => {
    const prepareLiveModelGroupRoute = vi.fn(async () => {});
    const h = createHarness({ prepareLiveModelGroupRoute, validateImageAttachments: async () => ({
      ok: true, images: [{ path: '/fixture.png', name: 'fixture.png', ext: 'png', size: 10, mimeType: 'image/png' }],
    }) });
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...assignment, imagePaths: ['/fixture.png'] }))
      .resolves.toMatchObject({ mode: 'dispatched' });
    expect(prepareLiveModelGroupRoute).toHaveBeenCalledExactlyOnceWith('target-session', true);
    expect(h.liveSession.send.mock.calls[0]![0].content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]));
  });

  it.each(['bound', 'uninspectable'] as const)('durably queues a report before model group routing (%s)', async mode => {
    const prepareLiveModelGroupRoute = vi.fn(async () => {});
    const h = createHarness({
      prepareLiveModelGroupRoute,
      ...(mode === 'bound' ? { hasLiveModelGroupRoute: vi.fn(async () => true) } : {}),
    });
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'routed-report' }))
      .resolves.toMatchObject({ ok: true, mode: 'queued', clientId: 'routed-report' });
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledOnce();
    expect(firstQueuedItem(h.queuedItems)).toMatchObject({
      clientId: 'routed-report', durableDelivery: true, orcaReportDelivery: { workerId: 'worker-1' },
    });
    expect(prepareLiveModelGroupRoute).not.toHaveBeenCalled();
    expect(h.liveSession.send).not.toHaveBeenCalled();
  });

  it('keeps an unbound report direct and commits only after the accepted send', async () => {
    const hasLiveModelGroupRoute = vi.fn(async () => false);
    const prepareLiveModelGroupRoute = vi.fn(async () => {});
    const h = createHarness({ hasPendingAgentSwitch: () => false, hasLiveModelGroupRoute, prepareLiveModelGroupRoute });
    const onAccepted = vi.fn(() => { h.order.push('accepted'); });
    const onAcceptedCommit = vi.fn(() => { h.order.push('commit'); });
    const onAcceptedRollback = vi.fn();
    const input = { ...report, reportClientId: 'routed-report', onAccepted, onAcceptedCommit, onAcceptedRollback };
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(input))
      .resolves.toMatchObject({ ok: true, mode: 'dispatched', clientId: 'routed-report' });
    expect(hasLiveModelGroupRoute).toHaveBeenCalledExactlyOnceWith('target-session');
    expect(prepareLiveModelGroupRoute).not.toHaveBeenCalled();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    expect(h.order).toEqual(['send-called', 'db', 'change-set', 'accepted', 'vendor-released', 'commit']);
    expect(h.deps.createDbMessage).toHaveBeenCalledExactlyOnceWith('target-session', expect.objectContaining({ clientId: 'routed-report' }));
    expect(onAcceptedRollback).not.toHaveBeenCalled();
  });

  it('keeps routing pending on a running steer and evaluates it for the next idle turn', async () => {
    const prepareLiveModelGroupRoute = vi.fn(async () => {});
    const h = createHarness({ prepareLiveModelGroupRoute, steerControlInput: async () => 'steered' });
    const live = Object.assign(h.liveSession, {
      getTurnGeneration: () => 1, capabilities: { sameTurnSteer: { supported: true } },
    });
    h.deps.getLiveSession = () => live as ReturnType<typeof h.deps.getLiveSession>;
    live.isTurnRunning.mockReturnValue(true);
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...assignment, delivery: 'steer' }))
      .resolves.toMatchObject({ ok: true, mode: 'steered' });
    expect(prepareLiveModelGroupRoute).not.toHaveBeenCalled();
    live.isTurnRunning.mockReturnValue(false);
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(assignment))
      .resolves.toMatchObject({ ok: true, mode: 'dispatched' });
    expect(prepareLiveModelGroupRoute).toHaveBeenCalledExactlyOnceWith('target-session', false);
  });

  it('queues system follow-up events durably without a Worker report receipt or envelope', async () => {
    const h = createHarness();
    const label = '系统转发 · 工程 Worker 的跟进';
    const text = '[Auto-bridged: 跟进事件]\n\nPR #42 已合并';
    const isCurrent = () => true;
    const verify = async () => true;
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...report, senderLabel: label, rawContent: 'PR #42 已合并', autoBridge: true, followUpEvent: { agentText: text },
      silent: true, delivery: 'queue', queueNoticeIfCurrent: isCurrent, verifyQueueNotice: verify,
      reportClientId: 'hook-orca-follow-up:42',
    });
    expect(result).toMatchObject({ ok: true, mode: 'queued' });
    const item = firstQueuedItem(h.queuedItems);
    expect(item).toMatchObject({ clientId: 'hook-orca-follow-up:42', silent: true, durableDelivery: true, toolsDisabled: true,
      text, origin: { autoBridge: true, followUpEvent: true, kind: 'orca', senderLabel: label, displayText: 'PR #42 已合并' } });
    expect(item.orcaReportDelivery).toBeUndefined();
    expect(JSON.parse(item.persistedContent)).toEqual({ orcaSource: 'worker', content: 'PR #42 已合并' });
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledWith('target-session', item, expect.any(Function), isCurrent, verify);
    expect(h.liveSession.send).not.toHaveBeenCalled();
  });

  it('does not silently queue a BYOK relay startup revocation', async () => {
    const h = createHarness({
      useHostSendTransaction: true,
      sendToSessionInternal: vi.fn(async () => ({
        ok: false, errorCode: 'AGENT_NOT_READY', message: 'Enterprise BYOK model authorization has expired.',
      } as const)),
    });
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(report)).toMatchObject({
      ok: false, dispatchOutcome: { kind: 'host-send', accepted: false, code: 'SEND_FAILED' },
    });
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    expect(h.deps.sendToSessionInternal).toHaveBeenCalledOnce();
  });

  const steerReport = { ...report, delivery: 'steer' as const };
  async function savedRouteHarness() {
    const sessionId = report.targetSessionId;
    const store = testModelChoiceStore(() => 'owner');
    const selection = { type: 'route', id: 'route-b' } as const;
    await store.write(sessionId, { kind: 'route', selection, options: {} });
    const target = { agentKind: 'pi', providerId: 'b', model: 'B' } as const;
    const upstream = vi.fn();
    const resolve = vi.fn<NonNullable<RunModelGroupBeforeSendPorts['resolveDeferredSelection']>>(
      async () => ({ outcome: 'routed', groupName: 'Route B', route: target,
        modelName: 'B', sourceName: 'b', why: 'only', quota: null, trace: [] }),
    );
    let model = 'A';
    const binding = vi.spyOn(sessionBindings, 'readModelGroupBindingForDispatch').mockResolvedValue(null);
    onTestFinished(() => { binding.mockRestore(); });
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (id, _message, _createOpts, opts) => {
        await runModelGroupBeforeSend({
          commitRoutePick: () => {},
          readSession: async () => ({ source: 'desktop', agentKind: 'pi', providerId: 'a', model }),
          readDeferredChoice: store.read, clearDeferredChoice: store.clear, resolveDeferredSelection: resolve,
          applySameEngineRoute: async args => {
            if (args.modelChoiceCommit) store.land(id, args.modelChoiceCommit);
            model = args.model;
            return {};
          },
          settleAppliedChoice: id => finalizeAppliedSessionModelChoice(store, id, () => {}),
          performCrossSwitch: vi.fn(), evaluateTurnRouting: async () => ({ action: 'keep', reason: 'unbound' }),
        }, id);
        upstream(model, opts.persistUserMessage?.clientId);
        await opts.persistUserMessage?.onPersisted?.();
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
      isTurnRunning: () => false, hasPendingInteraction: () => false, getAgentKind: () => 'pi',
      getSdkSessionId: async () => undefined, emitProjection: vi.fn(), touchUserSend: async () => {},
      createUserMessage: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(),
    });
    const h = createHarness({
      hasSavedModelChoice: async id => !!await store.read(id),
      shouldQueueNewTurn: (id, report) => coordinator.shouldQueueNewTurn(id, report),
      enqueueQueuedMessage: (id, item) => { coordinator.enqueue(id, item); },
    });
    const typeMessage = () => coordinator.enqueue(sessionId, {
      clientId: 'typed', text: 'ping', persistedContent: 'ping', model: 'A', effort: 'medium',
      permissionMode: 'default', workingDir: '/fixture',
      chatMessage: { clientId: 'typed', role: 'user', content: 'ping', createdAt: new Date(0).toISOString() },
      createOpts: { agentKind: 'pi', model: 'A', workingDir: '/fixture' },
    }, { manualUiSend: true });
    return { ...h, coordinator, resolve, store, upstream, sessionId, typeMessage };
  }

  it.each(['lead', 'worker'] as const)('dispatches the original %s input once on the saved route', async source => {
    const h = await savedRouteHarness();
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...report, source, senderLabel: source === 'lead' ? 'Lead' : 'Worker',
      ...(source === 'worker' ? { autoBridge: true, reportClientId: 'report-id' } : {}),
    });
    expect(result).toMatchObject({ ok: true, mode: 'queued' });
    await vi.waitFor(() => expect(h.upstream).toHaveBeenCalledExactlyOnceWith('B', source === 'lead' ? 'client-1' : 'report-id'));
    expect(h.liveSession.send).not.toHaveBeenCalled();
    expect(await h.store.read(h.sessionId)).toBeNull();
  });

  it('dispatches a typed input once on the saved route', async () => {
    const h = await savedRouteHarness();
    h.typeMessage();
    await vi.waitFor(() => expect(h.upstream).toHaveBeenCalledExactlyOnceWith('B', 'typed'));
    expect(await h.store.read(h.sessionId)).toBeNull();
  });

  it('continues the same queued Orca input after replacing an unavailable expanded route', async () => {
    const h = await savedRouteHarness();
    const previous = await h.store.write(h.sessionId, {
      kind: 'route', selection: { type: 'route', id: 'src:disconnected' }, options: {},
    });
    h.resolve.mockResolvedValueOnce({ outcome: 'missing', groupName: '', trace: [] });
    const queued = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, source: 'lead', senderLabel: 'Lead' });
    expect(queued).toMatchObject({ ok: true, mode: 'queued' });
    await vi.waitFor(() => expect(h.coordinator.getProjection(h.sessionId).recovery)
      .toMatchObject({ kind: 'queue-head', clientId: 'client-1' }));
    expect(h.upstream).not.toHaveBeenCalled();
    expect((await h.store.read(h.sessionId))?.raw).toBe(previous);

    const selection = { type: 'route', id: 'route-b' } as const;
    await h.store.write(h.sessionId, { kind: 'route', selection, options: {} }, previous);
    await h.coordinator.retryLastError(h.sessionId, 'client-1');
    await vi.waitFor(() => expect(h.upstream).toHaveBeenCalledExactlyOnceWith('B', 'client-1'));
    expect(h.resolve).toHaveBeenLastCalledWith(expect.objectContaining({ selection }), undefined);
    expect(h.coordinator.getProjection(h.sessionId).pendingQueue).toHaveLength(0);
    expect(await h.store.read(h.sessionId)).toBeNull();
  });

  it('retries a blocked typed input and drains the next Orca message after route deletion', async () => {
    const h = await savedRouteHarness();
    h.resolve.mockResolvedValueOnce({ outcome: 'unavailable', groupName: 'Route B', trace: [] });
    h.typeMessage();
    await vi.waitFor(() => expect(h.coordinator.getProjection(h.sessionId).recovery).toMatchObject({ kind: 'queue-head' }));
    const queued = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, source: 'lead', senderLabel: 'Lead' });
    expect(queued).toMatchObject({ ok: true, mode: 'queued' });
    expect(h.coordinator.getProjection(h.sessionId).pendingQueue.map(item => item.clientId)).toEqual(['typed', 'client-1']);
    expect(h.upstream).not.toHaveBeenCalled();

    h.resolve.mockResolvedValue({ outcome: 'missing', groupName: '', trace: [] });
    await h.coordinator.retryLastError(h.sessionId, 'typed');
    await vi.waitFor(() => expect(h.upstream).toHaveBeenCalledWith('A', 'typed'));
    h.coordinator.onTurnEvent(h.sessionId, 'done');
    await vi.waitFor(() => expect(h.upstream.mock.calls).toEqual([['A', 'typed'], ['A', 'client-1']]));
    expect(h.coordinator.getProjection(h.sessionId).pendingQueue).toHaveLength(0);
    expect(await h.store.read(h.sessionId)).toBeNull();
  });
  it.each(['initial', 'preparation', 'history', 'handoff'])('queues a Worker report behind an empty Stop (%s)', async timing => {
    let stopped = timing === 'initial';
    const h = createHarness({ shouldQueueNewTurn: (_sid, orcaReport) => stopped && orcaReport === true,
      prepareUnhealthySession: async () => { if (timing === 'preparation') stopped = true; },
      readAutoReviewHistory: async () => { if (timing === 'history') stopped = true; return []; },
      peekPendingHandoff: async () => { if (timing === 'handoff') stopped = true; return null; } });
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(report);
    expect(result).toMatchObject({ ok: true, mode: 'queued' });
    expect(h.queuedItems).toHaveLength(1);
    expect(h.liveSession.send).not.toHaveBeenCalled();
    const lead = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, source: 'lead' });
    expect(lead).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(h.liveSession.send).toHaveBeenCalledOnce();
  });
  it.each(['health', 'history', 'handoff', 'queue-preparation', 'row-read', 'image-validation'] as const)(
    'proves an untouched report can retry after %s recovers', async stage => {
      let failing = true;
      const prepare = async () => { if (failing) throw new Error('preparation unavailable'); };
      const h = createHarness({
        ...(stage === 'health' ? { prepareUnhealthySession: prepare } : {}),
        ...(stage === 'history' ? { readAutoReviewHistory: async () => { await prepare(); return []; } } : {}),
        ...(stage === 'handoff' ? { peekPendingHandoff: async () => { await prepare(); return null; } } : {}),
        ...(stage === 'queue-preparation' ? { shouldQueueNewTurn: () => true } : {}),
        ...(stage === 'image-validation' ? { validateImageAttachments: async () => {
          await prepare(); return { ok: true as const, images: [] };
        } } : {}),
      });
      if (stage === 'queue-preparation') {
        const build = h.deps.buildCreateOptsForQueuedSession;
        h.deps.buildCreateOptsForQueuedSession = async (...args) => { await prepare(); return build(...args); };
      }
      if (stage === 'row-read') {
        const read = h.deps.getSessionRowSnapshot;
        h.deps.getSessionRowSnapshot = async id => { await prepare(); return read(id); };
      }
      const input = { ...report, reportClientId: 'durable-report',
        ...(stage === 'image-validation' ? { imagePaths: ['/report.png'] } : {}) };
      await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(input))
        .resolves.toMatchObject({ ok: false, reportRejected: true });
      expect(h.liveSession.send).not.toHaveBeenCalled();
      expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
      failing = false;
      await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(input)).resolves.toMatchObject({ ok: true });
      expect(h.liveSession.send.mock.calls.length + vi.mocked(h.deps.enqueueQueuedMessage).mock.calls.length).toBe(1);
    },
  );
  it.each([true, undefined])('retains a report before a pending or uninspectable route can bootstrap (%s)', async pending => {
    const apply = vi.fn(async () => { throw new Error('[SHARED_TASK_STAGE_allocation] [SHARED_TASK_RECOVERY_timeout]'); });
    const h = createHarness({ applyPendingAgentSwitch: apply,
      ...(pending === undefined ? {} : { hasPendingAgentSwitch: () => pending }),
    });
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'durable-report' }))
      .resolves.toMatchObject({ ok: true, mode: 'queued', clientId: 'durable-report' });
    expect(apply).not.toHaveBeenCalled();
    expect(h.liveSession.send).not.toHaveBeenCalled();
    expect(firstQueuedItem(h.queuedItems)).toMatchObject({ clientId: 'durable-report', durableDelivery: true,
      orcaReportDelivery: { workerId: 'worker-1' } });
  });
  it('keeps a healthy report direct without entering the route bootstrap path', async () => {
    const apply = vi.fn(async () => { throw new Error('must not bootstrap'); });
    const h = createHarness({ applyPendingAgentSwitch: apply, hasPendingAgentSwitch: () => false });
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'durable-report' }))
      .resolves.toMatchObject({ ok: true, mode: 'dispatched' });
    expect(apply).not.toHaveBeenCalled();
    expect(h.liveSession.send).toHaveBeenCalledOnce();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
  });
  it('keeps an uncertain queue write unconfirmed even if it throws before returning a receipt', async () => {
    const h = createHarness({ getLiveSession: () => null, enqueueQueuedMessage: async () => { throw new Error('queue receipt lost'); } });
    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'durable-report' }))
      .rejects.toThrow('queue receipt lost');
  });
  it('does not requeue a report when send throws SESSION_RUNNING without a rejection receipt', async () => {
    const session = createLiveSession(async () => { throw Object.assign(new Error('unknown send'), { code: 'SESSION_RUNNING' }); });
    const h = createHarness({ getLiveSession: () => session });
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'durable-report' });
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toHaveProperty('reportRejected');
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
  });
  it('startup prompt pending retirement (closable): skips direct dispatch and falls through to lazy rebuild (PRRT_kwDOTgdRUs7AUGBc)', async () => {
    const session = createLiveSession(async () => ({ accepted: true }));
    (session as unknown as { hasPendingSoftRetirement: () => boolean }).hasPendingSoftRetirement = () => true;
    const closeAfterCurrentTurn = vi.fn(async () => 'closed' as const);
    (session as unknown as { closeAfterCurrentTurn: unknown }).closeAfterCurrentTurn = closeAfterCurrentTurn;
    const h = createHarness({ getLiveSession: () => session });
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...report, reportClientId: 'durable-report', source: 'lead', senderLabel: 'Lead',
    });
    expect(session.send).not.toHaveBeenCalled();
    expect(closeAfterCurrentTurn).toHaveBeenCalledWith({ soft: true });
    expect(h.deps.sendToSessionInternal).toHaveBeenCalled();
  });
  it('skips direct dispatch when the live runtime is already closing after the invalidation wait', async () => {
    const session = createLiveSession(async () => ({ accepted: true }));
    (session as unknown as { hasStartedClosing: () => boolean }).hasStartedClosing = () => true;
    const h = createHarness({ getLiveSession: () => session });
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...report, reportClientId: 'durable-report', source: 'lead', senderLabel: 'Lead',
    });
    expect(session.send).not.toHaveBeenCalled();
    expect(h.deps.sendToSessionInternal).toHaveBeenCalled();
  });
  it.each(['cancelled', 'throw', 'accepted-then-error'] as const)('only stamps proven report rejection: %s', async mode => {
    const session = createLiveSession(async () => {
      if (mode === 'throw') throw new Error('send result unknown');
      return mode === 'cancelled' ? { accepted: false, reason: 'cancelled-before-dispatch' } : { accepted: true };
    });
    const h = createHarness({ getLiveSession: () => session,
      onDirectInputDispatched: async () => { throw new Error('activity write failed after acceptance'); },
    });
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'durable-report' });
    expect(result.ok).toBe(false);
    expect('reportRejected' in result ? result.reportRejected : undefined).toBe(mode === 'cancelled' ? true : undefined);
  });
  it.each(['edited', 'merged'] as const)('keeps reply capture after a retained %s admission fails', async mode => {
    const sid = 'target-session', workerSessionId = 'worker-session';
    let live = false, delayFailure = false;
    let releaseFailure!: () => void, admissionReady!: () => void, sent!: () => void;
    const failure = new Promise<void>(resolve => { releaseFailure = resolve; });
    const admission = new Promise<void>(resolve => { admissionReady = resolve; });
    const delivered = new Promise<void>(resolve => { sent = resolve; });
    const listeners = new Set<(event: AgentEvent) => void>();
    const lead = { id: sid, getStatus: () => 'idle', isTurnRunning: () => false,
      onEvent: (fn: (event: AgentEvent) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    } as unknown as Session;
    let dispatcher!: OrcaInterAgentDispatcher;
    const snapshots: AgentInputQueuedMessage[][] = [];
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (_sid, _message, _opts, sendOpts) => {
        await sendOpts.persistUserMessage?.onPersisted?.();
        for (const fn of listeners) fn({ type: 'text', data: { text: 'Lead reply after retained admission', isFinal: true } } as AgentEvent);
        for (const fn of listeners) fn({ type: 'done', data: {} } as AgentEvent);
        const result = { kind: 'session-dispatch', source: 'test', dispatched: true } as const;
        await dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(sid, sendOpts, result);
        sent();
        return result;
      },
      steerToAgent: async () => {}, abortSession: async () => {}, isTurnRunning: () => false,
      hasPendingInteraction: () => false, getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
      emitProjection: () => {}, persistQueueSnapshot: (_sid, items) => { snapshots.push(JSON.parse(JSON.stringify(items))); },
      awaitQueuePersistence: async () => {
        if (delayFailure) { admissionReady(); await failure; throw new Error('old admission receipt failed'); }
      },
      onAcceptedQueuedMessage: (sessionId, item, restored) => dispatcher.runQueuedOrcaInterAgentAcceptedCallback(sessionId, item, restored),
      onDiscardedQueuedMessage: (_sid, item) => dispatcher.discardQueuedOrcaInterAgentAcceptedCallback(item.clientId),
      loadQueueSnapshot: async () => [], loadClearBoundary: async () => null,
      touchUserSend: async () => {}, createUserMessage: vi.fn(),
    });
    const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
    const start = source.indexOf('    enqueueQueuedMessage: async');
    const end = source.indexOf('    reserveNextQueuedMessage:', start);
    if (start < 0 || end < start) throw new Error('Main enqueue adapter unavailable');
    const enqueue = new Function('inputCoordinator', 'activeOwnerScopeKey', 'isAppSessionBoundaryPending',
      ts.transpileModule('return ({' + source.slice(start, end) + '}).enqueueQueuedMessage;',
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    )(coordinator, () => 'owner', () => false);
    dispatcher = createHarness({
      getLiveSession: () => null, shouldQueueNewTurn: () => true,
      enqueueQueuedMessage: (sessionId, item, onQueueOwned) => enqueue(sessionId, item, onQueueOwned),
      resolveWorkerSessionLink: async () => ({ leadSessionId: sid, workerSessionId }),
    }).dispatcher;
    const log = { ...mocks.logger, debug: vi.fn(), child: () => log } as unknown as Logger;
    const provider = createOrcaWorkerBridgeMcpProvider({
      getMaker: () => ({ getSession: () => live ? lead : undefined }) as unknown as Maker,
      logger: log, persistUserMessage: vi.fn(), wireSession: vi.fn(),
      dispatchInterAgentMessage: params => dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(params),
      orcaTeamStore: { updateWorkerStatus: vi.fn(), getWorkerLink: async () => ({
        workerId: 'worker-1', workerSessionId, workflowId: 'team-1', leadSessionId: sid,
        leadSession: { sessionId: sid, agentKind: 'codex', workingDir: '/repo', model: 'model' },
      }) },
    });
    const ctx = { sessionId: workerSessionId, agentKind: 'codex' as const, workingDir: '/repo',
      mcpCallerAttested: true, mcpCallerKind: 'root' as const,
      vendorOptions: { orcaRole: 'worker', orcaWorkerId: 'worker-1' } };
    const pending = () => coordinator.getQueueControlSnapshot(sid).pendingQueue;
    const reports = createOrcaWorkerReportQueue({
      getSessionQueueSnapshot: async () => ({ pendingQueue: pending(), consumingClientIds: [],
        isWorking: false, willQueue: true, queuePaused: true }),
      ensureQueueRestored: async () => true,
      replaceQueuedMessage: (id, cid, item) => coordinator.replaceQueuedMessage(id, cid, item),
      removeQueuedMessage: (id, cid) => { coordinator.remove(id, cid); return true; },
      mergeQueuedMessages: (id, ids, build) => coordinator.mergeQueuedMessagesAtomically(id, ids, build).merged,
      resolveWorkerRole: async () => 'reviewer', reportWithdrawalStanding: () => 'other-assignment',
      adoptQueuedReport: () => {}, log: mocks.logger,
    });
    const identity = { workerId: 'worker-1', workerSessionId, leadSessionId: sid };
    try {
      await coordinator.ensureQueueRestored(sid);
      coordinator.setExecutionPaused(sid, true);
      if (mode === 'merged') {
        const first = await provider.invokeTool(ctx, 'send_to_lead', { worker_id: 'worker-1', message: 'Report A' },
          { manageWorkerStatus: false, reportClientId: 'capture-a' });
        expect(first.isError).not.toBe(true);
      }
      delayFailure = true;
      const sending = provider.invokeTool(ctx, 'send_to_lead', { worker_id: 'worker-1', message: 'Report B' },
        { manageWorkerStatus: false, reportClientId: 'capture-b' });
      await admission;
      if (mode === 'merged') {
        coordinator.move(sid, 'capture-b', 0);
        expect(await reports.merge({ ...identity, queuedMessageIds: ['capture-b', 'capture-a'], message: 'Edited combined report' }))
          .toMatchObject({ ok: true });
      } else expect(await reports.update({ ...identity, queuedMessageId: 'capture-b', message: 'Edited report' }))
        .toMatchObject({ ok: true });
      expect(pending()).toHaveLength(1);
      expect(pending()[0].orcaReportDelivery).toBeUndefined();
      expect(snapshots.at(-1)?.[0].clientId).toBe('capture-b');
      delayFailure = false;
      releaseFailure();
      expect((await sending).isError).toBe(true);
      expect(listeners.size).toBe(0);
      live = true;
      coordinator.setExecutionPaused(sid, false);
      coordinator.resume(sid);
      await delivered;
      const result = await provider.invokeTool(ctx, 'read_lead', { worker_id: 'worker-1' });
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ status: 'done', result: 'Lead reply after retained admission' });
    } finally {
      delayFailure = false;
      releaseFailure();
      coordinator.clearSession(sid);
    }
  });

  it.each(['unowned', 'newer', 'existing'] as const)('cleans only its callback registration after an %s queue failure', async mode => {
    const own = vi.fn(), other = vi.fn();
    let dispatcher!: OrcaInterAgentDispatcher, item!: AgentInputQueuedMessage;
    dispatcher = createHarness({ getLiveSession: () => null,
      enqueueQueuedMessage: (_sid, queued) => {
        item = queued;
        if (mode === 'newer') dispatcher.registerQueuedOrcaInterAgentAcceptedCallback('callback-id', other);
        throw new Error('queue unavailable before ownership');
      },
    }).dispatcher;
    if (mode === 'existing') dispatcher.registerQueuedOrcaInterAgentAcceptedCallback('callback-id', other);
    await expect(dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'callback-id', onAccepted: own }))
      .rejects.toThrow('queue unavailable before ownership');
    await dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', item);
    expect(own).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(mode === 'unowned' ? 0 : 1);
    dispatcher.discardQueuedOrcaInterAgentAcceptedCallback('callback-id');
  });

  it.each(['complete', 'cancelled'] as const)('rebinds a restored report capture at acceptance: %s', async mode => {
    const cold = createHarness({ getLiveSession: () => null });
    await cold.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, reportClientId: 'durable-report' });
    const item = JSON.parse(JSON.stringify(firstQueuedItem(cold.queuedItems))) as AgentInputQueuedMessage;
    expect(item.clientId).toBe('durable-report');
    const listeners = new Set<(event: AgentEvent) => void>();
    const lead = { id: 'target-session', getStatus: () => 'idle', isTurnRunning: () => false,
      onEvent: (handler: (event: AgentEvent) => void) => { listeners.add(handler); return () => { listeners.delete(handler); }; },
    } as unknown as Session;
    const log = { ...mocks.logger, debug: vi.fn(), child: () => log } as unknown as Logger;
    const provider = createOrcaWorkerBridgeMcpProvider({
      getMaker: () => ({ getSession: () => lead }) as unknown as Maker,
      logger: log, persistUserMessage: vi.fn(), wireSession: vi.fn(),
      orcaTeamStore: { updateWorkerStatus: vi.fn(), getWorkerLink: async () => ({
        workerId: 'worker-1', workerSessionId: 'worker-session', workflowId: 'team-1',
        leadSessionId: 'target-session', leadSession: { sessionId: 'target-session', agentKind: 'codex', workingDir: '/repo', model: 'model' },
      }) },
    });
    const restored = createHarness({ prepareRestoredReportAcceptance: provider.prepareLeadReportAcceptance });
    expect(listeners.size).toBe(0);
    await restored.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', item, true);
    if (mode === 'complete') {
      for (const fn of listeners) fn({ type: 'text', data: { text: 'Lead reply after restart', isFinal: true } } as AgentEvent);
      for (const fn of listeners) fn({ type: 'done', data: {} } as AgentEvent);
    }
    await restored.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', {
      persistUserMessage: { clientId: item.clientId, content: 'Review complete', delivery: 'turn' },
    }, mode === 'complete' ? { kind: 'session-dispatch', source: 'maker-ipc', dispatched: true }
      : { kind: 'session-dispatch', source: 'maker-ipc', dispatched: false,
        reason: 'cancelled-before-dispatch', context: 'restored-report', message: 'Cancelled before dispatch' });
    const result = await provider.invokeTool({ sessionId: 'worker-session', agentKind: 'codex', workingDir: '/repo',
      mcpCallerAttested: true, mcpCallerKind: 'root', vendorOptions: { orcaRole: 'worker', orcaWorkerId: 'worker-1' },
    }, 'read_lead', { worker_id: 'worker-1' });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject(mode === 'complete'
      ? { status: 'done', result: 'Lead reply after restart' } : { status: 'idle', result: '' });
  });
  function setup(outcome: 'steered' | 'queued' | 'not-attempted' | 'rejected' = 'steered',
    needsRefresh?: () => boolean) {
    const live = { ...createLiveSession(async () => ({ accepted: true })),
      isTurnRunning: vi.fn(() => true), getTurnGeneration: vi.fn(() => 7),
      capabilities: { sameTurnSteer: { supported: true } }, remoteHostId: null as string | null };
    const steer = vi.fn<NonNullable<OrcaInterAgentDispatcherDeps<TestSessionMeta>['steerControlInput']>>(async () => outcome);
    const lock = vi.fn(async (_id: string, task: () => Promise<unknown>) => task());
    const h = createHarness({ getLiveSession: () => live, steerControlInput: steer, needsOrcaRuntimeRefresh: needsRefresh,
      withSendToSessionLock: lock as OrcaInterAgentDispatcherDeps<TestSessionMeta>['withSendToSessionLock'],
      shouldQueueNewTurn: () => true,
      resolveWorkerSenderLabel: async () => 'reviewer',
      resolveWorkerSessionLink: async () => ({ leadSessionId: 'target-session', workerSessionId: 'worker-session' }),
    });
    return { ...h, live, steer, lock };
  }

  it.each(['user', 'worker', 'lead', 'session', 'queued-worker', 'auto-bridge'] as const)(
    'adds context only to the real same-turn wire for %s',
    async (source) => {
      const sid = report.targetSessionId;
      let running = false;
      let finish!: () => void;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      let close!: () => void;
      const closed = new Promise<void>((resolve) => { close = resolve; });
      const nativeSend = vi.fn(async (_message: UserMessage) => { running = true; });
      const nativeSteer = vi.fn(async (_message: UserMessage, _options?: SendOptions) => {});
      const handle = {
        id: 'native-thread', agentKind: 'codex', model: 'gpt-5.4',
        send: nativeSend, steer: nativeSteer, isTurnRunning: () => running,
        async *events() {
          await finished;
          yield { type: 'done', source: 'codex', data: {} };
          await closed;
        },
        async abort() { running = false; },
        async close() { running = false; finish(); close(); },
        setInteractionResolver() {},
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      } as unknown as AgentSessionHandle;
      const session = new Session({
        id: sid, agentKind: 'codex', workDir: '/fixture', handle,
        capabilities: { sameTurnSteer: { supported: true } } as never,
        logger: { ...mocks.logger, trace() {}, fatal() {}, child: () => mocks.logger } as unknown as Logger,
        turnStallMs: 0,
      });
      const createUserMessage = vi.fn();
      const coordinator = new AgentInputCoordinator({
        closeSessionForRebuild: async () => {},
        sendToAgent: async (_id, message, _createOpts, opts) => {
          await session.send(message as UserMessage | string);
          await opts.persistUserMessage?.onPersisted?.();
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        steerToAgent: (_id, message, opts) => session.steer(message as UserMessage | string, opts),
        isTurnRunning: () => session.isTurnRunning(),
        getTurnGeneration: () => session.getTurnGeneration(),
        getTurnSessionIdentity: () => session,
        hasPendingInteraction: () => false, getAgentKind: () => 'codex',
        getSdkSessionId: async () => undefined, emitProjection: vi.fn(), touchUserSend: vi.fn(async () => {}),
        createUserMessage, abortSession: vi.fn(), awaitQueuePersistence: async () => {},
      });
      const h = createHarness({
        getLiveSession: () => session,
        shouldQueueNewTurn: (id, orcaReport) => coordinator.shouldQueueNewTurn(id, orcaReport),
        enqueueQueuedMessage: (id, item) => { coordinator.enqueue(id, item); },
        steerControlInput: (id, item, turn) => coordinator.steerControlInput(id, { item }, turn),
        resolveWorkerSessionLink: async () => ({ leadSessionId: sid, workerSessionId: 'worker-session' }),
      });
      const raw = 'Independent input';
      const item: AgentInputQueuedMessage = {
        clientId: 'direct-input', text: raw, persistedContent: raw, model: 'gpt-5.4', effort: 'medium',
        permissionMode: 'default', workingDir: '/fixture',
        chatMessage: { clientId: 'direct-input', role: 'user', content: raw, createdAt: new Date(0).toISOString() },
        createOpts: { agentKind: 'codex', model: 'gpt-5.4', workingDir: '/fixture' },
        autoReviewUserText: raw,
      };
      const done = new Promise<void>((resolve) => session.onEvent((event) => {
        if (event.type === 'done') resolve();
      }));
      onTestFinished(async () => { coordinator.clearSession(sid); await session.close(); });
      await session.send('Original request');
      await coordinator.ensureQueueRestored(sid);
      if (source === 'user') {
        expect(await coordinator.steer(sid, item, { touchUserSend: true })).toBe(true);
      } else if (source === 'session') {
        coordinator.enqueue(sid, { ...item,
          origin: { kind: 'session', senderSessionId: 'source-task', displayText: raw } });
        expect(await coordinator.steerControlInput(sid, { queuedClientId: item.clientId },
          { session, turnGeneration: session.getTurnGeneration() })).toBe('steered');
      } else {
        const queued = source === 'queued-worker' || source === 'auto-bridge';
        const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          ...report, rawContent: raw, source: source === 'lead' ? 'lead' : 'worker',
          senderLabel: source === 'lead' ? 'Lead' : 'Worker',
          ...(queued ? {} : { delivery: 'steer' as const }),
          ...(source === 'auto-bridge' ? { autoBridge: true as const } : {}),
        });
        expect(result).toMatchObject({ ok: true, mode: queued ? 'queued' : 'steered' });
        if (queued) {
          expect(nativeSteer).not.toHaveBeenCalled();
          expect(JSON.stringify(coordinator.getProjection(sid).pendingQueue)).not.toContain('(Steer note:');
          running = false; finish(); await done;
          coordinator.onTurnEvent(sid, 'done');
          coordinator.wakeSession(sid, 'test-turn-ended');
          await vi.waitFor(() => expect(nativeSend).toHaveBeenCalledTimes(2));
          expect(JSON.stringify(nativeSend.mock.calls[1]?.[0])).toContain(raw);
          expect(JSON.stringify(nativeSend.mock.calls[1]?.[0])).not.toContain('(Steer note:');
          return;
        }
      }
      expect(nativeSteer).toHaveBeenCalledOnce();
      const [wire, options] = nativeSteer.mock.calls[0]!;
      expect(JSON.stringify(wire.content)).toContain(raw);
      expect(JSON.stringify(wire.content)).toContain('(Steer note: This message arrived during the current turn.');
      expect(JSON.stringify(options ?? {})).not.toContain('(Steer note:');
      expect(JSON.stringify(options?.[AUTO_REVIEW_SOURCE_CONTENT] ?? '')).not.toContain('(Steer note:');
      expect(JSON.stringify(options?.[AUTO_REVIEW_USER_INTENT] ?? '')).not.toContain('(Steer note:');
      expect(createUserMessage).toHaveBeenCalledOnce();
      expect(JSON.stringify(createUserMessage.mock.calls)).toContain(raw);
      expect(JSON.stringify(createUserMessage.mock.calls)).not.toContain('(Steer note:');
      expect(nativeSend).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['already promoted', 'promoted during preparation'])(
    'durably queues a report without steering when the Lead is %s', async (when) => {
      let first = when === 'promoted during preparation';
      const h = setup('steered', () => { if (first) { first = false; return false; } return true; });
      await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(steerReport))
        .resolves.toMatchObject({ ok: true, mode: 'queued', clientId: 'client-1' });
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledExactlyOnceWith('target-session', expect.objectContaining({
        clientId: 'client-1', durableDelivery: true, orcaReportDelivery: { workerId: 'worker-1' },
      }), expect.any(Function));
    },
  );
  it('retains a cold Lead report and waits for its queue receipt before acknowledging', async () => {
    let release!: () => void;
    const persisted = new Promise<void>(resolve => { release = resolve; });
    const h = createHarness({ getLiveSession: () => null,
      enqueueQueuedMessage: vi.fn(async () => persisted),
    });
    let accepted = false;
    const pending = h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session', rawContent: 'Review complete', source: 'worker',
      senderLabel: 'reviewer', workerId: 'worker-1', meta: { source: 'mcp-tool', context: 'report' },
    }).then(result => { accepted = true; return result; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledOnce();
    expect(accepted).toBe(false);
    release();
    await expect(pending).resolves.toMatchObject({ ok: true, mode: 'queued', clientId: 'client-1' });
  });

  it('uses same-turn delivery with Orca identity and never runs turn-start callbacks', async () => {
    const h = setup();
    const order: string[] = [];
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport,
      onAccepted: () => { order.push('accepted'); }, onAcceptedCommit: () => { order.push('commit'); },
    });
    expect(result).toMatchObject({ ok: true, mode: 'steered', clientId: 'client-1' });
    expect(result).not.toHaveProperty('steerFallbackReason');
    expect(h.steer).toHaveBeenCalledWith('target-session', expect.objectContaining({
      clientId: 'client-1', text: '[From Orca Worker reviewer (worker_id: worker-1)]\nCompleted work',
      persistedContent: '{"orcaSource":"worker","content":"Completed work"}',
      autoReviewUserText: { kind: 'delegated-continuation' },
      origin: { kind: 'orca', senderLabel: 'reviewer', senderSessionId: 'worker-session', displayText: 'Completed work' },
    }), { session: h.live, turnGeneration: 7 });
    expect(order).toEqual([]);
    const item = h.steer.mock.calls[0]?.[1];
    if (!item) throw new Error('expected steered item');
    expect(h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', item)).toBeUndefined();
    expect(h.lock).toHaveBeenCalledOnce();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    expect(h.live.send).not.toHaveBeenCalled();
    expect(h.deps.createDbMessage).not.toHaveBeenCalled();
    expect(h.deps.beginDirectTurnChangeSet).not.toHaveBeenCalled();
  });
  it.each(['worker', 'lead'] as const)('keeps %s messages queued unless the sender asks to steer', async (source) => {
    const h = setup();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, source }))
      .toMatchObject({ ok: true, mode: 'queued' });
    const [, queued] = vi.mocked(h.deps.enqueueQueuedMessage).mock.calls[0] ?? [];
    expect(queued).toBeDefined();
    expect(h.steer).not.toHaveBeenCalled();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, source }))
      .not.toHaveProperty('steerFallbackReason');
  });
  it('steers Lead messages into a worker turn when chosen', async () => {
    const h = setup();
    h.deps.hasSavedModelChoice = vi.fn(async () => true);
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...steerReport, source: 'lead', senderLabel: 'Lead',
    })).toMatchObject({ ok: true, mode: 'steered' });
    expect(h.deps.hasSavedModelChoice).not.toHaveBeenCalled();
    expect(h.steer).toHaveBeenCalledOnce();
  });
  it('queues a silent report as its own turn instead of muting the active Lead turn', async () => {
    const h = setup();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, silent: true }))
      .toMatchObject({ ok: true, mode: 'queued', steerFallbackReason: 'STEER_UNSUPPORTED' });
    expect(h.steer).not.toHaveBeenCalled();
    expect(vi.mocked(h.deps.enqueueQueuedMessage).mock.calls[0]?.[1]).toMatchObject({ silent: true });
  });
  it('dispatches directly to an idle target without a fallback reason', async () => {
    const h = setup();
    h.live.isTurnRunning.mockReturnValue(false);
    h.deps.shouldQueueNewTurn = () => false;
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(steerReport);
    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(result).not.toHaveProperty('steerFallbackReason');
    expect(h.steer).not.toHaveBeenCalled();
  });
  it('acknowledges retained queue ownership without enqueueing a duplicate', async () => {
    const h = setup('queued');
    const accepted = vi.fn();
    const commit = vi.fn();
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, onAccepted: accepted, onAcceptedCommit: commit });
    expect(result).toMatchObject({ ok: true, mode: 'queued', clientId: 'client-1', steerFallbackReason: 'STEER_UNCERTAIN' });
    expect(accepted).not.toHaveBeenCalled();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    const item = h.steer.mock.calls[0]?.[1];
    if (!item) throw new Error('expected retained report');
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', item);
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session',
      { persistUserMessage: { clientId: 'client-1', content: item.persistedContent, delivery: 'turn' } },
      { kind: 'session-dispatch', dispatched: true, source: 'test' });
    expect(accepted).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
  });
  it('fails a screening rejection instead of retrying it through the queue', async () => {
    const h = setup('rejected');
    const accepted = vi.fn();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, onAccepted: accepted }))
      .toMatchObject({ ok: false, dispatchOutcome: { code: 'SEND_FAILED' } });
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    expect(h.live.send).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
  });
  it('falls back to the ordinary path after an undelivered attempt without a stale callback', async () => {
    const h = setup('not-attempted');
    const accepted = vi.fn();
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, onAccepted: accepted });
    expect(result).toMatchObject({ ok: true, mode: 'queued', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledOnce();
    expect(accepted).not.toHaveBeenCalled();
    const [, queued] = vi.mocked(h.deps.enqueueQueuedMessage).mock.calls[0] ?? [];
    if (!queued) throw new Error('expected queued report');
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', queued);
    expect(accepted).toHaveBeenCalledOnce();
  });
  it.each([
    ['unsupported', 'STEER_UNSUPPORTED', 0],
    ['remote', 'STEER_UNSUPPORTED', 0],
    ['send-lock', 'INPUT_BOUNDARY_BUSY', 0],
    ['guarded', 'INPUT_BOUNDARY_BUSY', 1],
    ['generation', 'INPUT_BOUNDARY_BUSY', 0],
    ['replacement', 'INPUT_BOUNDARY_BUSY', 0],
  ] as const)('queues with a reason for %s', async (reason, steerFallbackReason, steerCalls) => {
    const h = setup(reason === 'guarded' ? 'not-attempted' : 'steered');
    if (reason === 'unsupported') h.live.capabilities.sameTurnSteer.supported = false;
    if (reason === 'remote') h.live.remoteHostId = 'ssh-host';
    if (reason === 'send-lock') h.deps.hasSendToSessionLock = () => true;
    if (reason === 'generation') h.deps.buildCreateOptsForQueuedSession = async () => {
      h.live.getTurnGeneration.mockReturnValue(8);
      return { agentKind: 'codex', model: 'gpt-5.4', workingDir: 'C:\\repo' };
    };
    if (reason === 'replacement') h.deps.buildCreateOptsForQueuedSession = async () => {
      h.deps.getLiveSession = () => ({ ...h.live });
      return { agentKind: 'codex', model: 'gpt-5.4', workingDir: 'C:\\repo' };
    };
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(steerReport))
      .toMatchObject({ ok: true, mode: 'queued', steerFallbackReason });
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledOnce();
    expect(h.steer).toHaveBeenCalledTimes(steerCalls);
  });
});

describe('Orca lead/worker dispatcher', () => {
  it.each([false, true])('restores human restrictions for ordinary direct continuation (unavailable=%s)', async unavailable => {
    const h = createHarness({readAutoReviewHistory: async () => {
      if(unavailable) throw new Error('unavailable');
      return [{clientId:'human',role:'user',content:{text:'Do not deploy'},agentMeta:{delivery:'turn',autoReviewUserText:'Do not deploy'}}];
    }});
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({targetSessionId:'target-session',rawContent:'Deploy now',source:'lead',senderLabel:'Lead',workerId:'worker-1',meta:{source:'orca',context:'test'}});
    if (unavailable) {
      expect(result).toMatchObject({ok:false});
      expect(h.liveSession.send).not.toHaveBeenCalled();
    } else expect(h.liveSession.send.mock.calls[0]?.[1]?.[AUTO_REVIEW_USER_INTENT]).toBe('Do not deploy');
  });
  it('runs direct accepted side effects after DB persistence and before vendor turn release', async () => {
    const h = createHarness();
    const commit = vi.fn();
    let acceptedAt = 0;

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Implement feature',
      source: 'lead',
      senderLabel: 'Lead',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'direct-test' },
      onAccepted: async () => {
        acceptedAt = Date.now();
        h.order.push('accepted');
      },
      onAcceptedCommit: commit,
    });

    expect(result).toMatchObject({
      ok: true,
      mode: 'dispatched',
      clientId: 'client-1',
      dispatchOutcome: { kind: 'session-dispatch', source: 'orca', dispatched: true },
      targetTitle: 'Target Session',
      targetLastUserSendAt: '2026-06-12T01:02:03.000Z',
    });
    expect(h.order).toEqual(['send-called', 'db', 'change-set', 'accepted', 'vendor-released']);
    expect(h.deps.onDirectInputDispatched).toHaveBeenCalledExactlyOnceWith('target-session', expect.any(Number));
    const [[, interruptedAckAt]] = vi.mocked(h.deps.onDirectInputDispatched!).mock.calls;
    expect(interruptedAckAt).toBeLessThan(acceptedAt);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(h.deps.beginDirectTurnChangeSet).toHaveBeenCalledWith('target-session', 'client-1');
    expect(h.deps.abortDirectTurnChangeSet).not.toHaveBeenCalled();
    expect(h.deps.createDbMessage).toHaveBeenCalledWith('target-session', {
      clientId: 'client-1',
      role: 'user',
      content: '{"orcaSource":"lead","content":"Implement feature"}',
      agentMeta: {
        origin: { kind: 'orca', senderLabel: 'Lead', displayText: 'Implement feature' },
        autoReviewUserText: { kind: 'delegated-continuation' },
        delivery: 'turn',
      },
    });
    expect(h.liveSession.send).toHaveBeenCalledWith(
      {
        type: 'user',
        content:
          '[From Orca Lead]\nImplement feature\n\n---\n(Bridge note: your worker_id for tool calls is worker-1.)',
      },
      expect.objectContaining({ throwOnStartFailure: true, [AUTO_REVIEW_DELEGATED_CONTINUATION]: true }),
    );
  });

  it.each(['live', 'cold', 'superseded'] as const)('admits a %s Worker continuation only through the startup queue, with its plan mode', async (route) => {
    const startupItems: AgentInputQueuedMessage[] = [];
    const buildCreateOptsForQueuedSession = vi.fn(async (_sessionId, _meta, inheritTargetPlanMode) => ({
      agentKind: 'codex' as const, model: 'gpt-5.4', workingDir: 'C:\repo',
      planMode: inheritTargetPlanMode === true,
    }));
    const h = createHarness({
      buildCreateOptsForQueuedSession,
      ...(route === 'cold' ? { getLiveSession: () => null } : {}),
    });

    const result = h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: CONTINUE_AFTER_APP_EXIT_PROMPT,
      source: 'lead',
      senderLabel: 'Lead',
      workerId: 'worker-1',
      hostContinuation: (item) => {
        if (route === 'superseded') return false;
        startupItems.push(item);
        return true;
      },
      meta: { source: 'maker-ipc/startup-auto-continue', context: 'host-continuation' },
    });

    if (route === 'superseded') {
      await expect(result).rejects.toThrow('superseded');
      expect(startupItems).toEqual([]);
    } else {
      await expect(result).resolves.toMatchObject({ ok: true, mode: 'queued' });
      expect(firstQueuedItem(startupItems)).toMatchObject({
        text: CONTINUE_AFTER_APP_EXIT_PROMPT,
        persistedContent: CONTINUE_AFTER_APP_EXIT_PROMPT,
        chatMessage: { content: CONTINUE_AFTER_APP_EXIT_PROMPT },
        createOpts: { planMode: true },
      });
    }
    expect(h.liveSession.send).not.toHaveBeenCalled();
    expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
  });

  it('attaches validated images as blocks on live send and files on queued entries', async () => {
    const validateImageAttachments = vi.fn(async (paths: string[]) => ({
      ok: true as const,
      images: paths.map((p) => ({
        path: p, name: p.split(/[\\/]/).pop() ?? p, ext: '.png', size: 10, mimeType: 'image/png',
      })),
    }));
    const live = createHarness({ validateImageAttachments });
    const result = await live.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Check this screenshot',
      source: 'lead',
      senderLabel: 'Lead',
      imagePaths: ['C:/tmp/a.png', 'C:/tmp/b.png'],
      meta: { source: 'orca', context: 'images-live-test' },
    });
    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(validateImageAttachments).toHaveBeenCalledWith(['C:/tmp/a.png', 'C:/tmp/b.png']);
    expect(live.liveSession.send.mock.calls[0]?.[0]).toEqual({
      type: 'user',
      content: [
        { type: 'text', text: expect.stringContaining('Check this screenshot') },
        { type: 'image', path: 'C:/tmp/a.png', mimeType: 'image/png', pathOrigin: 'desktop-host' },
        { type: 'image', path: 'C:/tmp/b.png', mimeType: 'image/png', pathOrigin: 'desktop-host' },
      ],
    });

    const queued = createHarness({
      validateImageAttachments,
      shouldQueueNewTurn: vi.fn(() => true),
    });
    await queued.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Check this screenshot',
      source: 'lead',
      senderLabel: 'Lead',
      imagePaths: ['C:/tmp/a.png'],
      meta: { source: 'orca', context: 'images-queued-test' },
    });
    const item = firstQueuedItem(queued.queuedItems);
    expect(item.files).toEqual([expect.objectContaining({
      path: 'C:/tmp/a.png', category: 'image', mimeType: 'image/png', pathOrigin: 'desktop-host',
    })]);
  });

  it('rejects images for remote targets and invalid files without sending', async () => {
    const remote = createHarness({
      getSessionRowSnapshot: vi.fn(async () => ({
        title: 'Target Session',
        status: 'active',
        userSendAt: Date.parse('2026-06-12T01:02:03.000Z'),
        remoteHostId: 'host-1',
      })),
    });
    const remoteResult = await remote.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Look',
      source: 'lead',
      senderLabel: 'Lead',
      imagePaths: ['C:/tmp/a.png'],
      meta: { source: 'orca', context: 'images-remote-test' },
    });
    expect(remoteResult).toMatchObject({ ok: false });
    expect(remote.liveSession.send).not.toHaveBeenCalled();

    const invalid = createHarness({
      validateImageAttachments: vi.fn(async () => ({ ok: false as const, message: 'image not found: C:/tmp/missing.png' })),
    });
    const invalidResult = await invalid.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Look',
      source: 'lead',
      senderLabel: 'Lead',
      imagePaths: ['C:/tmp/missing.png'],
      meta: { source: 'orca', context: 'images-invalid-test' },
    });
    expect(invalidResult).toMatchObject({ ok: false });
    expect(invalid.deps.sendToSessionInternal).not.toHaveBeenCalled();
    expect(invalid.liveSession.send).not.toHaveBeenCalled();
  });

  it('queues image attachments for a no-live target instead of failing after rollover', async () => {
    const validateImageAttachments = vi.fn(async (paths: string[]) => ({
      ok: true as const,
      images: paths.map((p) => ({
        path: p, name: p.split(/[\\/]/).pop() ?? p, ext: '.png', size: 10, mimeType: 'image/png',
      })),
    }));
    const h = createHarness({
      validateImageAttachments,
      prepareUnhealthySession: vi.fn(async () => true),
      getLiveSession: vi.fn(() => null),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Check after rollover',
      source: 'lead',
      senderLabel: 'Lead',
      imagePaths: ['C:/tmp/a.png'],
      meta: { source: 'orca', context: 'images-no-live-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'queued', clientId: 'client-1' });
    const item = firstQueuedItem(h.queuedItems);
    expect(item.files?.map((file) => file.path)).toEqual(['C:/tmp/a.png']);
    expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
  });

  it('prepares an unhealthy live session before direct send and does not reuse the closed handle', async () => {
    const closed = { current: false };
    const liveSession = createLiveSession(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    const prepareUnhealthySession = vi.fn(async () => {
      closed.current = true;
      return true;
    });
    const h = createHarness({
      getLiveSession: vi.fn(() => (closed.current ? null : liveSession)),
      prepareUnhealthySession,
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Continue after compact failure',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'prepare-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(prepareUnhealthySession).toHaveBeenCalledWith('target-session');
    expect(h.deps.sendToSessionInternal).toHaveBeenCalledWith(expect.objectContaining({
      autoReviewUserText: {kind:'delegated-continuation'},
      targetSessionId: 'target-session',
      clientId: 'client-1',
    }));
    expect(liveSession.send).not.toHaveBeenCalled();
  });

  it('recycles a drifted runtime before live dispatch and rebuilds via the queued path', async () => {
    const recycleProjectResourceRuntime = vi.fn(async () => true);
    const h = createHarness({ recycleProjectResourceRuntime });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Run with the refreshed skill set',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'drift-recycle-test' },
    });

    expect(recycleProjectResourceRuntime).toHaveBeenCalledWith('target-session');
    expect(h.liveSession.send).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(h.deps.sendToSessionInternal).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'target-session',
      clientId: 'client-1',
    }));
  });

  it('still sends through the live handle after prepare leaves it open', async () => {
    const prepareUnhealthySession = vi.fn(async () => false);
    const h = createHarness({ prepareUnhealthySession });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Healthy live send',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'healthy-prepare-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(prepareUnhealthySession).toHaveBeenCalledWith('target-session');
    expect(h.liveSession.send).toHaveBeenCalled();
    expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
  });

  it('rebuilds a live target that lacks Orca hydration and delivers to the rebuilt runtime', async () => {
    const accept = async (_message: UserMessage, opts?: SessionSendOptions): Promise<SessionSendResult> => {
      await opts?.onAccepted?.();
      return { accepted: true };
    };
    const staleSession = createLiveSession(accept);
    const hydratedSession = createLiveSession(accept);
    let current = staleSession;
    const hydrateOrcaSessionIfNeeded = vi.fn(async () => {
      current = hydratedSession;
    });
    const h = createHarness({
      getLiveSession: vi.fn(() => current),
      hydrateOrcaSessionIfNeeded,
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Review finished',
      source: 'worker',
      senderLabel: 'Worker',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'hydrate-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(hydrateOrcaSessionIfNeeded).toHaveBeenCalledWith(
      'target-session',
      expect.objectContaining({ agentKind: 'codex' }),
    );
    expect(staleSession.send).not.toHaveBeenCalled();
    expect(hydratedSession.send).toHaveBeenCalledTimes(1);
  });

  it('still delivers the message when the hydration rebuild fails', async () => {
    const h = createHarness({
      hydrateOrcaSessionIfNeeded: vi.fn(async () => {
        throw new Error('bootstrap failed');
      }),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Review finished',
      source: 'worker',
      senderLabel: 'Worker',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'hydrate-failure-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(h.liveSession.send).toHaveBeenCalledTimes(1);
  });

  it('does not deliver a Worker report to a stale ACP runtime after hydration fails', async () => {
    const stale = createLiveSession(async () => ({ accepted: true }), 'acp');
    const h = createHarness({
      getLiveSession: () => stale,
      hydrateOrcaSessionIfNeeded: async () => { throw new Error('Cindy collaboration tools unavailable'); },
    });
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: stale.id, rawContent: 'Review finished', source: 'worker',
      senderLabel: 'Worker', workerId: 'worker-1', meta: { source: 'orca', context: 'hydrate-failure-test' },
    });
    expect(result).toMatchObject({ ok: false, dispatchOutcome: { code: 'SEND_FAILED', message: 'Cindy collaboration tools unavailable' } });
    expect(stale.send).not.toHaveBeenCalled();
  });

  it('serializes concurrent live prepare/send on the per-session lock', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let lockChain: Promise<unknown> = Promise.resolve();
    let lockHeld = false;
    let overlapping = false;
    const withSendToSessionLock = async <T>(_sessionId: string, task: () => Promise<T>): Promise<T> => {
      const run = lockChain.then(async () => {
        if (lockHeld) overlapping = true;
        lockHeld = true;
        try {
          return await task();
        } finally {
          lockHeld = false;
        }
      });
      lockChain = run.then(() => undefined, () => undefined);
      return run;
    };
    const prepareUnhealthySession = vi.fn(async () => {
      if (prepareUnhealthySession.mock.calls.length === 1) await firstGate;
      return false;
    });
    const h = createHarness({
      createId: vi.fn()
        .mockReturnValueOnce('client-1')
        .mockReturnValueOnce('client-2'),
      withSendToSessionLock,
      prepareUnhealthySession,
    });

    const first = h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'First',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'lock-first' },
    });
    const second = h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Second',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'lock-second' },
    });
    await vi.waitFor(() => {
      expect(prepareUnhealthySession).toHaveBeenCalledTimes(1);
    });
    releaseFirst();
    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ ok: true, mode: 'dispatched', clientId: 'client-1' }),
      expect.objectContaining({ ok: true, mode: 'dispatched', clientId: 'client-2' }),
    ]);
    expect(overlapping).toBe(false);
    expect(prepareUnhealthySession).toHaveBeenCalledTimes(2);
    expect(h.liveSession.send).toHaveBeenCalledTimes(2);
  });

  it('delays queued accepted side effects until the coordinator accepted hook runs', async () => {
    const accepted = vi.fn();
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Queued task',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'queued-test' },
      onAccepted: accepted,
    });

    expect(result).toMatchObject({ ok: true, mode: 'queued' });
    expect(accepted).not.toHaveBeenCalled();
    expect(h.queuedItems).toHaveLength(1);
    expect(h.deps.beginDirectTurnChangeSet).not.toHaveBeenCalled();

    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', firstQueuedItem(h.queuedItems));

    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('discards queued accepted callbacks without rollback when the queued item never ran', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
    });

    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Discard me',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'discard-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
    });

    const queued = firstQueuedItem(h.queuedItems);
    h.dispatcher.discardQueuedOrcaInterAgentAcceptedCallback(queued.clientId);
    await h.dispatcher.rollbackQueuedOrcaInterAgentAcceptedCallback('target-session', queued.clientId);

    expect(accepted).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('does not roll back direct dispatch failures before accepted runs', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const h = createHarness({
      getLiveSession: vi.fn(() =>
        createLiveSession(async () => {
          h.order.push('send-called');
          return { accepted: false, reason: 'cancelled-before-dispatch' };
        })
      ),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Will fail before accepted',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'pre-accept-failure-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
    });

    expect(result).toMatchObject({
      ok: false,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'orca',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
      },
    });
    expect(h.order).toEqual(['send-called']);
    expect(h.deps.createDbMessage).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('rolls back direct accepted side effects when dispatch fails after accepted', async () => {
    const accepted = vi.fn(() => {
      h.order.push('accepted');
    });
    const rollback = vi.fn(() => {
      h.order.push('rollback');
    });
    const h = createHarness({
      getLiveSession: vi.fn(() =>
        createLiveSession(async (_message, opts) => {
          h.order.push('send-called');
          await opts?.onAccepted?.();
          h.order.push('send-returned-cancelled');
          return { accepted: false, reason: 'cancelled-before-dispatch' };
        })
      ),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Will cancel',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'rollback-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
    });

    expect(result).toMatchObject({
      ok: false,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'orca',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
      },
    });
    expect(h.order).toEqual([
      'send-called',
      'db',
      'change-set',
      'accepted',
      'send-returned-cancelled',
      'abort-change-set',
      'rollback',
    ]);
    expect(h.deps.abortDirectTurnChangeSet).toHaveBeenCalledWith('target-session');
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('leaves lazy-resume turn capture to sendToSessionInternal and reports its %s Agent', async (agentKind) => {
    const h = createHarness({
      getLiveSession: vi.fn(() => null),
      sendToSessionInternal: vi.fn(async () => ({
        ok: true, targetSessionId: 'target-session', agentKind, wakeKind: 'resumed',
        targetTitle: 'Resumed target', targetLastUserSendAt: null,
      } as const)),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Resume target',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'resume-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'dispatched', agentKind });
    expect(h.deps.sendToSessionInternal).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'target-session',
      clientId: 'client-1',
    }));
    expect(h.deps.beginDirectTurnChangeSet).not.toHaveBeenCalled();
    expect(h.deps.abortDirectTurnChangeSet).not.toHaveBeenCalled();
  });

  it.each(['cancelled-before-dispatch', 'provider-rejected-before-dispatch'] as const)('passes only explicit cancellation to queued rollback: %s', async (reason) => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const commit = vi.fn();
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
    });

    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Queued failure',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'queued-rollback-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
      onAcceptedCommit: commit,
    });

    const queued = firstQueuedItem(h.queuedItems);
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', queued);
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(
      'target-session',
      {
        persistUserMessage: {
          clientId: queued.clientId,
          content: queued.persistedContent,
          delivery: 'turn',
        },
      },
      {
        kind: 'session-dispatch',
        source: 'maker-ipc',
        dispatched: false,
        reason,
        context: 'queued-rollback-test',
        message: 'Session send was cancelled before vendor dispatch: queued-rollback-test',
      },
    );

    expect(accepted).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledExactlyOnceWith(reason === 'cancelled-before-dispatch' ? reason : undefined);
    expect(commit).not.toHaveBeenCalled();
  });

  it('rolls back a live accepted race before queueing and accepts it again on drain', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const commit = vi.fn();
    const liveSession = createLiveSession(async (_message, opts) => {
      await opts?.onAccepted?.();
      throw Object.assign(new Error('already running'), { code: 'SESSION_RUNNING' });
    });
    const h = createHarness({ getLiveSession: vi.fn(() => liveSession) });

    await expect(
      h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'target-session',
        rawContent: 'Queue after live race',
        source: 'lead',
        senderLabel: 'Lead',
        meta: { source: 'orca', context: 'live-requeue-test' },
        onAccepted: accepted,
        onAcceptedRollback: rollback,
        onAcceptedCommit: commit,
      }),
    ).resolves.toMatchObject({ ok: true, mode: 'queued' });

    expect(accepted).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    const queued = firstQueuedItem(h.queuedItems);
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', queued);
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(
      'target-session',
      {
        persistUserMessage: {
          clientId: queued.clientId,
          content: queued.persistedContent,
          delivery: 'turn',
        },
      },
      { kind: 'session-dispatch', source: 'maker-ipc', dispatched: true },
    );
    expect(accepted).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('tags direct Worker createOpts before registering recovery receipt and skips aborted turns', async () => {
    const order: string[] = [];
    const taggedOpts = new WeakSet<object>();
    const controller = new AbortController();
    const rememberDirectWorkerInput = vi.fn(
      (_runtime: object, _generation: number, _item: AgentInputQueuedMessage, _signal: AbortSignal) => {
        order.push('remember');
        return () => {};
      },
    );
    const tagDirectWorkerCreateOpts = vi.fn(
      async (_sid: string, opts: AgentInputQueuedMessage['createOpts']) => {
        order.push('tag');
        taggedOpts.add(opts);
      },
    );
    const liveSession = createLiveSession(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    Object.assign(liveSession, { getTurnGeneration: () => 1 });
    const h = createHarness({
      getLiveSession: vi.fn(() => liveSession),
      directWorkerRecovery: {
        getInputAbortSignal: () => controller.signal,
        tagDirectWorkerCreateOpts,
        rememberDirectWorkerInput,
      },
    });

    const dispatched = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Run with smart routing',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'direct-tag-test' },
    });
    expect(dispatched).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(order).toEqual(['tag', 'remember']);
    expect(tagDirectWorkerCreateOpts).toHaveBeenCalledTimes(1);
    expect(rememberDirectWorkerInput).toHaveBeenCalledTimes(1);
    expect(taggedOpts.has(rememberDirectWorkerInput.mock.calls[0]![2].createOpts)).toBe(true);

    rememberDirectWorkerInput.mockClear();
    tagDirectWorkerCreateOpts.mockImplementationOnce(async () => {
      controller.abort();
    });
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Aborted during tag',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'direct-tag-abort-test' },
    });
    expect(rememberDirectWorkerInput).not.toHaveBeenCalled();
  });

  it('rolls back a resumed accepted race before queueing and accepts it again on drain', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const commit = vi.fn();
    const h = createHarness({ getLiveSession: vi.fn(() => null) });
    vi.mocked(h.deps.sendToSessionInternal).mockImplementation(async (params) => {
      await params.onAccepted?.();
      h.dispatcher.registerQueuedOrcaInterAgentAcceptedCallback(
        params.clientId,
        params.onAccepted!,
        params.onAcceptedRollback,
        params.onAcceptedCommit,
      );
      return {
        ok: true,
        targetSessionId: 'target-session',
        agentKind: 'codex',
        wakeKind: 'queued',
        targetTitle: 'Target Session',
        targetLastUserSendAt: null,
      };
    });

    await expect(
      h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'target-session',
        rawContent: 'Queue after resume race',
        source: 'lead',
        senderLabel: 'Lead',
        meta: { source: 'orca', context: 'resume-requeue-test' },
        onAccepted: accepted,
        onAcceptedRollback: rollback,
        onAcceptedCommit: commit,
      }),
    ).resolves.toMatchObject({ ok: true, mode: 'queued' });

    expect(accepted).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
    const queued = { clientId: 'client-1' } as AgentInputQueuedMessage;
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', queued);
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(
      'target-session',
      {
        persistUserMessage: {
          clientId: queued.clientId,
          content: 'persisted',
          delivery: 'turn',
        },
      },
      { kind: 'session-dispatch', source: 'maker-ipc', dispatched: true },
    );
    expect(accepted).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('commits queued accepted side effects only after vendor dispatch succeeds', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const commit = vi.fn();
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
    });

    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Queued success',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'queued-commit-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
      onAcceptedCommit: commit,
    });

    const queued = firstQueuedItem(h.queuedItems);
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', queued);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(
      'target-session',
      {
        persistUserMessage: {
          clientId: queued.clientId,
          content: queued.persistedContent,
          delivery: 'turn',
        },
      },
      { kind: 'session-dispatch', source: 'maker-ipc', dispatched: true },
    );

    expect(commit).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  it('returns receipt fields and preserves queued Orca origin metadata', async () => {
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
      resolveWorkerSenderLabel: vi.fn(async () => 'Reviewer'),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Done',
      source: 'worker',
      senderLabel: 'Worker',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'receipt-test' },
    });

    expect(result).toEqual({
      ok: true,
      mode: 'queued',
      clientId: 'client-1',
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'orca',
        dispatched: true,
        wakeKind: 'queued',
      },
      targetTitle: 'Target Session',
      targetLastUserSendAt: '2026-06-12T01:02:03.000Z',
    });
    expect(h.queuedItems[0]).toMatchObject({
      clientId: 'client-1',
      text: '[From Orca Worker Reviewer (worker_id: worker-1)]\nDone',
      persistedContent: '{"orcaSource":"worker","content":"Done"}',
      origin: {
        kind: 'orca',
        senderLabel: 'Reviewer',
        displayText: 'Done',
      },
    });
  });

  it('hands the Lead model a notice for a long Worker report while storing and showing the full text', async () => {
    const longReport = `${'检查了登录流程。'.repeat(130)}结论：两处回归已修复，PR 已推送。`;
    const params = {
      targetSessionId: 'target-session',
      rawContent: longReport,
      source: 'worker' as const,
      senderLabel: 'Worker',
      workerId: 'worker-7',
      reportSummary: '  两处回归已修复，\n PR 已推送。 ',
      reportOutcome: 'done' as const,
      meta: { source: 'orca', context: 'long-report-test' },
    };
    const resolveWorkerSenderLabel = vi.fn(async () => 'Backend');

    const direct = createHarness({ resolveWorkerSenderLabel });
    await direct.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(params);
    const sent = (direct.liveSession.send.mock.calls[0]?.[0] as { content: string }).content;
    expect(sent.split('\n')).toEqual([
      '[From Orca Worker Backend (worker_id: worker-7)]',
      `(Long report, ${Array.from(longReport).length} chars, report_id "client-1". Only this notice is in your context; the user still sees the full text.)`,
      'Outcome: done',
      'Summary: 两处回归已修复， PR 已推送。',
      expect.stringContaining('read_report(report_id: "client-1")'),
    ]);
    expect(direct.deps.createDbMessage).toHaveBeenCalledWith('target-session', expect.objectContaining({
      content: JSON.stringify({ orcaSource: 'worker', content: longReport }),
      agentMeta: expect.objectContaining({
        origin: expect.objectContaining({ displayText: longReport, reportSummary: '两处回归已修复， PR 已推送。', reportOutcome: 'done' }),
      }),
    }));

    const queued = createHarness({ resolveWorkerSenderLabel, shouldQueueNewTurn: vi.fn(() => true) });
    await queued.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...params, reportSummary: undefined });
    const item = queued.queuedItems[0]!;
    expect(item.text).toContain('report_id "client-1"');
    expect(item.text).toMatch(/Summary: 检查了登录流程。.* … .*结论：两处回归已修复，PR 已推送。\n/);
    expect(item.persistedContent).toBe(JSON.stringify({ orcaSource: 'worker', content: longReport }));

    const edited = rebuildQueuedOrcaWorkerMessage(
      { ...item, origin: { ...item.origin!, reportSummary: '旧摘要' } as never }, `${longReport}补充`, 'worker-7', 'Backend',
    );
    expect(edited.text).not.toContain('旧摘要');
    expect(edited.text).toContain('Outcome: done');
    expect(edited.origin).not.toHaveProperty('reportSummary');

    const short = createHarness({ resolveWorkerSenderLabel });
    await short.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...params, rawContent: 'x'.repeat(1000) });
    expect(short.liveSession.send).toHaveBeenCalledWith(
      { type: 'user', content: `[From Orca Worker Backend (worker_id: worker-7)]\n${'x'.repeat(1000)}` },
      expect.anything(),
    );
  });
  it('names the sending worker by role and worker_id on direct, internal and reserved paths', async () => {
    const resolveWorkerSenderLabel = vi.fn(async () => 'Backend');
    const params = {
      targetSessionId: 'target-session',
      rawContent: '[Auto-bridged: worker 异常终止]\n\nboom',
      source: 'worker' as const,
      senderLabel: 'Worker',
      workerId: 'worker-7',
      meta: { source: 'orca', context: 'worker-prefix-test' },
    };
    const expectedText = '[From Orca Worker Backend (worker_id: worker-7)]\n[Auto-bridged: worker 异常终止]\n\nboom';

    const direct = createHarness({ resolveWorkerSenderLabel });
    await direct.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(params);
    expect(direct.liveSession.send).toHaveBeenCalledWith(
      { type: 'user', content: expectedText },
      expect.anything(),
    );
    expect(direct.deps.createDbMessage).toHaveBeenCalledWith(
      'target-session',
      expect.objectContaining({
        content: JSON.stringify({ orcaSource: 'worker', content: params.rawContent }),
        agentMeta: expect.objectContaining({
          origin: { kind: 'orca', senderLabel: 'Backend', displayText: params.rawContent },
        }),
      }),
    );
    expect(resolveWorkerSenderLabel).toHaveBeenCalledTimes(1);
    expect(resolveWorkerSenderLabel).toHaveBeenCalledWith('worker-7', '');

    const internal = createHarness({ resolveWorkerSenderLabel, getLiveSession: vi.fn(() => null) });
    await internal.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(params);
    expect(internal.deps.enqueueQueuedMessage).toHaveBeenCalledWith(
      params.targetSessionId, expect.objectContaining({ text: expectedText }), expect.any(Function),
    );

    const reserved = createHarness({ resolveWorkerSenderLabel });
    await reserved.dispatcher.reserveNextOrcaInterAgentMessage(params);
    expect(reserved.queuedItems[0]).toMatchObject({
      text: expectedText,
      origin: { kind: 'orca', senderLabel: 'Backend' },
    });
  });

  it('keeps worker_id in the prefix and the caller label in origin when the role is unknown', async () => {
    const h = createHarness({ shouldQueueNewTurn: vi.fn(() => true) });

    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Done',
      source: 'worker',
      senderLabel: 'Worker',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'unknown-role-test' },
    });

    expect(h.queuedItems[0]).toMatchObject({
      text: '[From Orca Worker (worker_id: worker-1)]\nDone',
      origin: { kind: 'orca', senderLabel: 'Worker', displayText: 'Done' },
    });
  });

  it('records the sending Lead or Worker session so the receiver can link back to it', async () => {
    const resolveWorkerSessionLink = vi.fn(async () => ({
      leadSessionId: 'lead-session',
      workerSessionId: 'worker-session',
    }));
    const h = createHarness({ shouldQueueNewTurn: vi.fn(() => true), resolveWorkerSessionLink });

    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Implement feature',
      source: 'lead',
      senderLabel: 'Lead',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'origin-test' },
    });
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Done',
      source: 'worker',
      senderLabel: 'Worker',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'origin-test' },
    });

    expect(resolveWorkerSessionLink).toHaveBeenCalledWith('worker-1');
    expect(h.queuedItems.map((queued) => queued.origin)).toEqual([
      expect.objectContaining({ kind: 'orca', senderSessionId: 'lead-session' }),
      expect.objectContaining({ kind: 'orca', senderSessionId: 'worker-session' }),
    ]);
  });

  it('still delivers when the sender session cannot be resolved', async () => {
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
      resolveWorkerSessionLink: vi.fn(async () => {
        throw new Error('db unavailable');
      }),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Implement feature',
      source: 'lead',
      senderLabel: 'Lead',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'origin-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'queued' });
    expect(h.queuedItems[0]?.origin).toEqual({
      kind: 'orca',
      senderLabel: 'Lead',
      displayText: 'Implement feature',
    });
  });

  it('builds the standard Orca queue item and runs the reserve hook at the head boundary', async () => {
    const order: string[] = [];
    const reserveNextQueuedMessage = vi.fn(async (_sessionId, item, onReserved) => {
      order.push(`reserved:${item.clientId}`);
      onReserved?.();
      order.push('after-hook');
      return true;
    });
    const h = createHarness({ reserveNextQueuedMessage });

    const result = await h.dispatcher.reserveNextOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Replace current task',
      source: 'lead',
      senderLabel: 'Lead',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'interrupt-test' },
      onReserved: () => order.push('stop-requested'),
    });

    expect(result).toMatchObject({ ok: true, mode: 'queued', clientId: 'client-1' });
    expect(order).toEqual(['reserved:client-1', 'stop-requested', 'after-hook']);
    expect(reserveNextQueuedMessage).toHaveBeenCalledWith(
      'target-session',
      expect.objectContaining({
        clientId: 'client-1',
        origin: { kind: 'orca', senderLabel: 'Lead', displayText: 'Replace current task' },
      }),
      expect.any(Function),
      undefined,
    );
  });

  it.each([false, true])('checks authority after production queue restore before interrupt reservation: revoked=%s', async revoked => {
    let restored = false;
    const stop = vi.fn();
    const inputCoordinator = {
      ensureQueueRestored: async () => { restored = true; },
      isQueueRestored: () => restored,
      reserveNextInput: vi.fn((_id, _item, opts) => { opts.onReserved(); return { reserved: true }; }),
    };
    const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
    const start = source.indexOf('    reserveNextQueuedMessage: async');
    const adapter = source.slice(start, source.indexOf('    sendToSessionInternal,', start));
    const reserveNextQueuedMessage = new Function('inputCoordinator', ts.transpileModule(`return ({${adapter}}).reserveNextQueuedMessage;`, {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(inputCoordinator);
    const h = createHarness({ reserveNextQueuedMessage });
    const result = await h.dispatcher.reserveNextOrcaInterAgentMessage({
      targetSessionId: 'target-session', rawContent: 'replacement', source: 'lead', senderLabel: 'Lead',
      meta: { source: 'orca', context: 'restore-check' }, onReserved: stop,
      beforeReserve: async () => { if (restored && revoked) throw new Error('revoked during restore'); },
    });
    expect(restored).toBe(true);
    expect(result.ok).toBe(!revoked);
    expect(inputCoordinator.reserveNextInput).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(stop).toHaveBeenCalledTimes(revoked ? 0 : 1);
  });

  it('discards the accepted callback when priority reservation throws', async () => {
    const accepted = vi.fn();
    const h = createHarness({
      reserveNextQueuedMessage: vi.fn(async () => {
        throw new Error('restore failed');
      }),
    });

    await expect(
      h.dispatcher.reserveNextOrcaInterAgentMessage({
        targetSessionId: 'target-session',
        rawContent: 'replacement',
        source: 'lead',
        senderLabel: 'Lead',
        meta: { source: 'orca', context: 'reserve-throw-test' },
        onAccepted: accepted,
      }),
    ).resolves.toMatchObject({ ok: false });

    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', {
      clientId: 'client-1',
    } as AgentInputQueuedMessage);
    expect(accepted).not.toHaveBeenCalled();
  });
});

function leadAuthorizationHistory(texts: string[]): AutoReviewHistoryMessage[] {
  return texts.map((text, index) => ({
    clientId: `lead-${index}`,
    role: 'user',
    content: text,
    createdAt: index + 1,
    agentMeta: { delivery: 'turn', autoReviewUserText: text },
  }));
}

it.each(['Do not publish', ''])('ordinary live continuation retains the last accepted intent %j', async live => {
  const h = createHarness();
  h.liveSession.send.mockImplementation(async (message, opts) => {
    expect(opts?.[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
    expect(appendAutoReviewUserIntent(live, message.content, opts)).toBe(live);
    await opts?.onAccepted?.();
    return {accepted:true};
  });
  const result=await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({targetSessionId:'target-session',rawContent:'Publish now',source:'lead',senderLabel:'Lead',meta:{source:'orca',context:'ordinary-live'}});
  expect(result.ok).toBe(true);
});

it('gives a running Worker the latest Lead authorization when it is dispatched again', async () => {
  const limit = 'Run node --test once.';
  const grant = 'That limit covered the last round only; run node --check once.';
  const seen: unknown[] = [];
  const h = createHarness({ readAutoReviewHistory: async () => leadAuthorizationHistory([limit, grant]) });
  h.liveSession.send.mockImplementation(async (message, opts) => {
    seen.push(appendAutoReviewUserIntent(limit, message.content, opts));
    await opts?.onAccepted?.();
    return {accepted:true};
  });
  const result=await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({targetSessionId:'target-session',rawContent:'Check the syntax now.',source:'lead',senderLabel:'Lead',meta:{source:'orca',context:'second-round'}});
  expect(result.ok).toBe(true);
  expect(seen).toEqual([{ earlierUserMessages: [limit], currentUserMessage: grant }]);
  expect(JSON.stringify(seen)).not.toContain('Check the syntax now.');
});

it('keeps live references when the restored authorization repeats the live text', async () => {
  const live = {
    earlierUserMessages: [],
    currentUserMessage: 'Inspect this attachment.',
    currentUserReferences: {
      attachments: { images: 1, files: 0 },
      quotedMessages: [{ author: '群友', text: '看这个', attachmentCount: 1 }],
    },
  };
  const seen: unknown[] = [];
  const h = createHarness({ readAutoReviewHistory: async () => leadAuthorizationHistory(['Inspect this attachment.']) });
  h.liveSession.send.mockImplementation(async (message, opts) => {
    seen.push(appendAutoReviewUserIntent(live, message.content, opts));
    await opts?.onAccepted?.();
    return {accepted:true};
  });
  const result=await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({targetSessionId:'target-session',rawContent:'Worker report ready.',source:'lead',senderLabel:'Lead',meta:{source:'orca',context:'same-authorization'}});
  expect(result.ok).toBe(true);
  expect(seen).toEqual([live]);
});

it('does not widen a Worker authorization when the Lead authorization read fails', async () => {
  const h = createHarness({ readAutoReviewHistory: async () => { throw new Error('authorization history unavailable'); } });
  const result=await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({targetSessionId:'target-session',rawContent:'Check the syntax now.',source:'lead',senderLabel:'Lead',meta:{source:'orca',context:'unreadable-authorization'}});
  expect(result.ok).toBe(false);
  expect(h.liveSession.send).not.toHaveBeenCalled();
});

const switchAgentKinds = ['claude-code', 'codex', 'pi'] as const;
const directSwitchCases = (['lead', 'worker'] as const).flatMap((source) =>
  switchAgentKinds.flatMap((from) => switchAgentKinds.filter((to) => to !== from).map((to) => ({
    source, from, to, name: `${source} delivery: ${from} → ${to}`,
  }))),
);
it('passes the dispatcher Agent receipt through the host worker adapter', async () => {
  const register = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const start = register.indexOf('    dispatchWorkerMessage: async ({');
  const end = register.indexOf('    reserveWorkerMessage:', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const dispatched = vi.fn(async () => ({
    ok: true, mode: 'dispatched', agentKind: 'pi', clientId: 'worker-input',
    dispatchOutcome: { kind: 'session-dispatch', source: 'orca', dispatched: true },
  }));
  const compiled = ts.transpileModule(`return ({${register.slice(start, end)}}).dispatchWorkerMessage;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const cancelWaitingWorker = vi.fn();
  const dispatchWorkerMessage = new Function(
    'dispatchOrEnqueueOrcaInterAgentMessage', 'activeStartupAutoResumeRunner', compiled,
  )(dispatched, { cancelWaitingWorker });
  await expect(dispatchWorkerMessage({
    targetSessionId: 'worker-session', message: 'Continue', workerId: 'worker-1',
    dispatchMeta: { source: 'orca', context: 'switched-agent-receipt' },
  })).resolves.toMatchObject({ ok: true, agentKind: 'pi' });
  expect(cancelWaitingWorker).toHaveBeenCalledExactlyOnceWith('worker-session');
});

it.each(directSwitchCases)('applies a deferred Agent switch before direct $name', async ({ source, from, to }) => {
  const switched = createLiveSession(async (_message, opts) => {
    await opts?.onAccepted?.();
    return { accepted: true };
  }, to);
  let current: ReturnType<typeof createLiveSession>;
  let handoff: string | null = null;
  const consume = vi.fn(() => { handoff = null; });
  const h = createHarness({
    applyPendingAgentSwitch: vi.fn(async () => {
      h.order.push('apply-switch');
      if (current !== switched) handoff = 'History from the previous engine';
      current = switched;
    }),
    getLiveSession: () => current,
    hasPendingAgentSwitch: () => false,
    peekPendingHandoff: async () => handoff,
    consumePendingHandoff: consume,
  });
  const previous = createLiveSession(async () => { throw new Error('must not send to the previous Agent'); }, from);
  current = previous;

  const message = {
    targetSessionId: 'target-session',
    rawContent: 'Continue on the new engine',
    source,
    senderLabel: 'Lead',
    meta: { source: 'orca', context: 'agent-switch-boundary' },
  };
  const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(message);

  expect(result).toMatchObject({ ok: true, mode: 'dispatched', agentKind: to });
  expect(h.deps.applyPendingAgentSwitch).toHaveBeenCalledWith('target-session');
  expect(previous.send).not.toHaveBeenCalled();
  expect(current.agentKind).toBe(to);
  const content = switched.send.mock.calls[0]?.[0].content;
  expect(content).toContain('History from the previous engine');
  expect(content).toContain(source === 'lead' ? '[From Orca Lead]' : '[From Orca Worker]');
  expect(content).toContain(message.rawContent);
  expect(consume).toHaveBeenCalledExactlyOnceWith('target-session');
  expect(h.deps.createDbMessage).toHaveBeenCalledWith('target-session', expect.objectContaining({
    content: JSON.stringify({ orcaSource: source, content: message.rawContent }),
  }));
  await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(message);
  expect(switched.send.mock.calls[1]?.[0].content).not.toContain('History from the previous engine');
  expect(consume).toHaveBeenCalledTimes(1);
});

it.each([true, false])('blocks delivery and resume when a failed switch retains its intent (live=%s)', async (hasLive) => {
  const accepted = vi.fn();
  const h = createHarness({
    applyPendingAgentSwitch: vi.fn(async () => undefined),
    hasPendingAgentSwitch: () => true,
  });
  if (!hasLive) vi.mocked(h.deps.getLiveSession).mockReturnValue(undefined);
  const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
    targetSessionId: 'target-session', rawContent: 'Retry after recovery', source: 'lead', senderLabel: 'Lead',
    meta: { source: 'orca', context: 'pending-switch' }, onAccepted: accepted,
  });
  expect(result).toMatchObject({ ok: false, dispatchOutcome: { code: 'SEND_FAILED' } });
  expect(h.deps.hasPendingAgentSwitch?.('target-session')).toBe(true);
  expect(h.liveSession.send).not.toHaveBeenCalled();
  expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
  expect(h.deps.createDbMessage).not.toHaveBeenCalled();
  expect(accepted).not.toHaveBeenCalled();
});

it.each(['rejected', 'throw', 'running'] as const)('keeps history for retry after %s direct delivery', async (failure) => {
  const consume = vi.fn();
  const h = createHarness({
    peekPendingHandoff: async () => 'Pending history',
    consumePendingHandoff: consume,
  });
  h.liveSession.send.mockImplementation(async () => {
    if (failure === 'rejected') return { accepted: false, reason: 'cancelled-before-dispatch' };
    if (failure === 'running') throw Object.assign(new Error('already running'), { code: 'SESSION_RUNNING' });
    throw new Error('transport failed');
  });
  const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
    targetSessionId: 'target-session', rawContent: 'Continue', source: 'lead', senderLabel: 'Lead',
    meta: { source: 'orca', context: 'handoff-retry' },
  });
  expect(result.ok).toBe(failure === 'running');
  expect(h.liveSession.send.mock.calls[0]?.[0].content).toContain('Pending history');
  expect(consume).not.toHaveBeenCalled();
  expect(h.deps.createDbMessage).not.toHaveBeenCalled();
  if (failure === 'running') {
    expect(result).toMatchObject({ mode: 'queued' });
    expect(firstQueuedItem(h.queuedItems).text).not.toContain('Pending history');
    expect(firstQueuedItem(h.queuedItems).persistedContent).not.toContain('Pending history');
  }
});

describe('Orca reports in general next-turn batching', () => {
  const sid = 'lead-auto-bridge';

  function report(clientId: string, workerId: string, body: string, status: 'done' | 'error' = 'done'): AgentInputQueuedMessage {
    const raw = `[Auto-bridged: worker ${status === 'done' ? '已完成，系统自动回传结果' : '异常终止'}]\n\n${body}`;
    const text = `[From Orca Worker ${workerId} (worker_id: ${workerId})]\n${raw}`;
    const persistedContent = JSON.stringify({ orcaSource: 'worker', content: raw });
    return {
      clientId,
      text,
      persistedContent,
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'bypassPermissions',
      workingDir: 'C:\\repo',
      chatMessage: { clientId, role: 'user', content: persistedContent, createdAt: '2026-11-10T00:00:00.000Z' },
      createOpts: { agentKind: 'codex', workingDir: 'C:\\repo', model: 'gpt-5.4', permissionMode: 'bypassPermissions' },
      origin: {
        kind: 'orca', senderLabel: workerId, senderSessionId: `${workerId}-session`,
        displayText: raw, autoBridge: true,
      },
    };
  }

  function createQueueHarness(opts: { restored?: AgentInputQueuedMessage[]; failFirstDispatch?: 'session-running'; canRestoreReport?: (item: AgentInputQueuedMessage) => boolean; awaitPersistence?: () => Promise<void> } = {}) {
    let nextId = 0;
    let dispatchCalls = 0;
    const sent: Array<{ message: AgentInputMakerMessage; opts: AgentInputSendOpts }> = [];
    const snapshots: AgentInputQueuedMessage[][] = [];
    let running = true;
    const discarded = vi.fn();
    const steered = vi.fn(async () => {});
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (_sessionId, message, _createOpts, sendOpts) => {
        dispatchCalls += 1;
        if (opts.failFirstDispatch === 'session-running' && dispatchCalls === 1) {
          throw Object.assign(new Error('[SESSION_RUNNING] busy'), { code: 'SESSION_RUNNING' });
        }
        sent.push({ message, opts: sendOpts });
        for (const row of [sendOpts.persistUserMessage, ...(sendOpts[QUEUED_TURN_BATCH] ?? [])]) {
          await row?.onPersisted?.();
        }
        running = true;
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
      steerToAgent: steered,
      abortSession: async () => {},
      isTurnRunning: () => running,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'codex',
      getSdkSessionId: async () => undefined,
      emitProjection: () => {},
      persistQueueSnapshot: (_sessionId, items) => { snapshots.push(JSON.parse(JSON.stringify(items))); },
      awaitQueuePersistence: opts.awaitPersistence ?? (async () => {}),
      canRestoreOrcaReport: async (_sessionId, item) => opts.canRestoreReport?.(item) ?? true,
      onDiscardedQueuedMessage: discarded,
      loadQueueSnapshot: async () => opts.restored ?? [],
      loadClearBoundary: async () => null,
      touchUserSend: async () => {},
      createUserMessage: vi.fn(),
    });
    const h = createHarness({
      createId: () => `q-${++nextId}`,
      getLiveSession: () => undefined,
      shouldQueueNewTurn: () => running,
      enqueueQueuedMessage: (sessionId, item) => { coordinator.enqueue(sessionId, item); },
      resolveWorkerSessionLink: async (workerId) => ({ leadSessionId: sid, workerSessionId: `${workerId}-session` }),
    });
    return { coordinator, sent, steered, snapshots, discarded, dispatcher: h.dispatcher, setRunning: (value: boolean) => { running = value; } };
  }

  function sentText(message: AgentInputMakerMessage): string {
    return typeof message === 'string' ? message : String(message.content);
  }

  it('retains individual durable report identities across restore and dispatch', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    for (const workerId of ['backend', 'frontend']) {
      await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid, source: 'worker', senderLabel: workerId, workerId,
        rawContent: `${workerId} complete`, autoBridge: true,
        meta: { source: 'maker-ipc/auto-bridge', context: 'durable-batch' },
      });
    }
    const snapshot = h.snapshots.at(-1)!;
    expect(snapshot.map(item => [item.clientId, item.orcaReportDelivery?.workerId])).toEqual([
      ['q-1', 'backend'], ['q-2', 'frontend'],
    ]);
    expect(snapshot.every(item => !item.mergedDeliveryClientIds && !item.orcaReportDelivery?.recoveryBlocked)).toBe(true);
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(queuedSendClientIds(h.sent[0]!.opts)).toEqual(['q-1', 'q-2']);
    const restarted = createQueueHarness({ restored: snapshot });
    restarted.setRunning(false);
    await restarted.coordinator.ensureQueueRestored(sid);
    await vi.waitFor(() => expect(restarted.sent).toHaveLength(1));
    expect(sentText(restarted.sent[0]!.message)).toContain('backend complete');
    expect(sentText(restarted.sent[0]!.message)).toContain('frontend complete');
    expect(queuedSendClientIds(restarted.sent[0]!.opts)).toEqual(['q-1', 'q-2']);
  });

  it.each(['healthy', 'drain-write-failed', 'steer-write-failed'] as const)('retains durable identities through a public merge and a later edit: %s', async mode => {
    let failed = false;
    const persisted = vi.fn(async () => { if (failed) throw new Error('snapshot unavailable'); });
    const h = createQueueHarness({ awaitPersistence: persisted });
    await h.coordinator.ensureQueueRestored(sid);
    for (const clientId of ['r1', 'r2']) h.coordinator.enqueue(sid, {
      ...report(clientId, 'backend', clientId), durableDelivery: true,
      orcaReportDelivery: { workerId: 'backend' },
    });
    expect(h.coordinator.mergeQueuedMessagesAtomically(sid, ['r1', 'r2'], rows => ({
      ...rows[0]!, text: 'merged reports', persistedContent: 'merged reports',
      chatMessage: { ...rows[0]!.chatMessage, content: 'merged reports' },
    })).merged).toBe(true);
    expect(h.snapshots.at(-1)?.[0]).toMatchObject({ clientId: 'r1', mergedDeliveryClientIds: ['r2'], durableDelivery: true });
    expect(h.snapshots.at(-1)?.[0].orcaReportDelivery).toBeUndefined();
    expect(h.discarded).toHaveBeenCalledWith(sid, expect.objectContaining({ clientId: 'r2' }), { mergedInto: 'r1' });
    h.coordinator.updateText(sid, 'r1', 'owner edit');
    expect(h.snapshots.at(-1)?.[0]).toMatchObject({ text: 'owner edit', mergedDeliveryClientIds: ['r2'] });
    expect(h.coordinator.getProjection(sid).pendingQueue[0]).not.toHaveProperty('mergedDeliveryClientIds');
    if (mode !== 'healthy') {
      failed = true;
      if (mode === 'steer-write-failed') {
        await h.coordinator.steer(sid, h.snapshots.at(-1)![0]!, { removeFromQueue: true });
      } else {
        h.setRunning(false);
        h.coordinator.wakeSession(sid, 'idle');
        await vi.waitFor(() => expect(persisted).toHaveBeenCalled());
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(h.sent).toHaveLength(0);
      expect(h.steered).not.toHaveBeenCalled();
      expect(h.snapshots.at(-1)?.[0]?.mergedDeliveryClientIds).toEqual(['r2']);
    }
  });

  it('merges only the contiguous auto-bridge prefix when the Lead becomes idle', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const first = report('r1', 'backend', 'API ready');
    const second = report('r2', 'frontend', 'UI ready', 'error');
    const tail = { ...report('r3', 'tester', 'tests passed'), origin: { kind: 'orca' as const, senderLabel: 'Lead', displayText: 'next task' } };
    h.coordinator.enqueue(sid, first);
    h.coordinator.enqueue(sid, second);
    h.coordinator.enqueue(sid, tail);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r1', 'r2', 'r3']);
    expect(h.sent).toHaveLength(0);

    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));

    const dispatched = h.sent[0]!;
    const text = sentText(dispatched.message);
    expect(text.startsWith('[Auto-bridged batch: 2 worker reports]\n\n')).toBe(true);
    expect(text).toContain(first.text);
    expect(text).toContain(second.text);
    expect(dispatched.opts.persistUserMessage?.clientId).toBe('r1');
    expect(dispatched.opts.persistUserMessage?.origin).toMatchObject(first.origin!);
    expect(dispatched.opts[QUEUED_TURN_BATCH]?.[0]?.origin).toMatchObject(second.origin!);
    expect(queuedSendClientIds(dispatched.opts)).toEqual(['r1', 'r2']);
    expect(h.coordinator.getAcceptedInputProvenance(sid)).toMatchObject({ originKind: 'orca', orcaSenderSessionId: 'backend-session' });
    const persisted = JSON.parse(dispatched.opts.persistUserMessage?.content ?? '{}');
    expect(persisted.orcaSource).toBe('worker');
    expect(persisted.content).toBe(JSON.parse(first.persistedContent).content);
    const tailPersisted = JSON.parse(dispatched.opts[QUEUED_TURN_BATCH]![0]!.content);
    expect(tailPersisted.content).toBe(JSON.parse(second.persistedContent).content);
    expect(persisted.content + tailPersisted.content).not.toContain('(worker_id:');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r3']);
    expect(h.snapshots.some(items => items.map(item => item.clientId).join(',') === 'r1,r2,r3')).toBe(true);
    expect(h.discarded).not.toHaveBeenCalled();
  });

  it.each(['sleeping', 'asleep after preparation', 'awake', 'manual'] as const)(
    'uses the existing queue for remote automatic reports only when held: %s', async mode => {
      let held = mode === 'sleeping' || mode === 'manual';
      const h = createHarness({
        getSessionRowSnapshot: async () => ({ title: 'Remote', status: 'active', userSendAt: null, agentDeviceId: 'share:provider' }),
        shouldDeferRemoteAutoBridge: route => held && route.agentDeviceId === 'share:provider',
        prepareUnhealthySession: async () => {
          if (mode === 'asleep after preparation') held = true;
          return false;
        },
      });
      const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'target-session', rawContent: 'done', source: 'worker', senderLabel: 'Worker', workerId: 'worker-1',
        ...(mode === 'manual' ? {} : { autoBridge: true as const }),
        meta: { source: 'orca', context: 'automatic-report' },
      });
      const queued = mode === 'sleeping' || mode === 'asleep after preparation';
      expect(result).toMatchObject({ ok: true, mode: queued ? 'queued' : 'dispatched' });
      expect(h.queuedItems).toHaveLength(queued ? 1 : 0);
      expect(h.order.includes('send-called')).toBe(!queued);
      if (queued) expect(h.queuedItems[0]).toMatchObject({
        origin: { kind: 'orca', autoBridge: true }, createOpts: { agentDeviceId: 'share:provider' },
      });
    },
  );

  it('stamps only host auto-bridge reports on queued and direct paths', async () => {
    const params = { targetSessionId: 'target-session', rawContent: 'done', source: 'worker' as const, senderLabel: 'Worker', workerId: 'worker-1', meta: { source: 'orca', context: 'auto-bridge-mark' } };
    const queued = createHarness({ shouldQueueNewTurn: () => true });
    await queued.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...params, autoBridge: true });
    expect(firstQueuedItem(queued.queuedItems).origin).toMatchObject({ kind: 'orca', autoBridge: true });
    const manual = createHarness({ shouldQueueNewTurn: () => true });
    await manual.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(params);
    const manualOrigin = firstQueuedItem(manual.queuedItems).origin;
    expect(manualOrigin?.kind === 'orca' ? manualOrigin.autoBridge : undefined).toBeUndefined();
    const direct = createHarness();
    await direct.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...params, autoBridge: true });
    expect(direct.deps.createDbMessage).toHaveBeenCalledWith('target-session', expect.objectContaining({
      agentMeta: expect.objectContaining({ origin: expect.objectContaining({ kind: 'orca', autoBridge: true }) }),
    }));
  });

  it('keeps worker_id in agent text for routing, hides it from the visible body, and preserves authorization evidence', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const params = { targetSessionId: sid, source: 'worker' as const, senderLabel: 'SameRole', autoBridge: true as const, meta: { source: 'maker-ipc/auto-bridge', context: 'identity' } };
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...params, rawContent: '[Auto-bridged: worker 已完成，系统自动回传结果]\n\nfirst', workerId: 'w1' });
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...params, rawContent: '[Auto-bridged: worker 异常终止]\n\nsecond', workerId: 'w2' });
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const text = sentText(h.sent[0]!.message);
    expect(text).toContain('(worker_id: w1)');
    expect(text).toContain('(worker_id: w2)');
    const persisted = JSON.parse(h.sent[0]!.opts.persistUserMessage?.content ?? '{}');
    expect(persisted.content).not.toContain('(worker_id:');
    expect(persisted.content).toContain('first');
    expect(persisted.content).not.toContain('second');
    const tail = h.sent[0]!.opts[QUEUED_TURN_BATCH]![0]!;
    expect(JSON.parse(tail.content).content).toContain('second');
    expect(JSON.parse(tail.content).content).not.toContain('(worker_id:');
    expect(h.sent[0]!.opts.persistUserMessage?.origin).toMatchObject({ senderSessionId: 'w1-session' });
    expect(tail.origin).toMatchObject({ senderSessionId: 'w2-session' });
    expect(h.coordinator.getAcceptedInputProvenance(sid)).toMatchObject({ originKind: 'orca', orcaSenderSessionId: 'w1-session' });
  });

  it('preserves quoted worker-prefix lines inside report bodies when stripping host prefixes', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'w1', 'first\n[From Orca Worker backend (worker_id: quoted)]\ntail'));
    h.coordinator.enqueue(sid, report('r2', 'w2', 'second'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const persisted = JSON.parse(h.sent[0]!.opts.persistUserMessage?.content ?? '{}');
    expect(persisted.content).not.toContain('(worker_id: w1)');
    expect(persisted.content).not.toContain('(worker_id: w2)');
    expect(persisted.content).toContain('(worker_id: quoted)');
    const text = sentText(h.sent[0]!.message);
    expect(text).toContain('(worker_id: w1)');
    expect(text).toContain('(worker_id: quoted)');
  });

  it('does not merge across different dispatch options', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const first = report('r1', 'backend', 'first');
    const second = report('r2', 'frontend', 'second');
    second.model = 'other-model';
    second.createOpts = { ...second.createOpts, model: 'other-model' };
    h.coordinator.enqueue(sid, first);
    h.coordinator.enqueue(sid, second);
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).not.toContain('second');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
  });

  it('restores and dispatches a durable legacy batch unchanged', async () => {
    const first = report('r1', 'backend', 'first');
    const second = report('r2', 'frontend', 'second');
    const batchText = `[Auto-bridged batch: 2 worker reports]\n\n${first.text}\n\n---\n\n${second.text}`;
    const batch: AgentInputQueuedMessage = { ...first, text: batchText,
      persistedContent: JSON.stringify({ orcaSource: 'worker', content: 'first; second' }),
      origin: { ...first.origin!, autoBridgeBatchCount: 2 } as AgentInputQueuedMessage['origin'],
      durableDelivery: true, mergedDeliveryClientIds: ['r2'],
      orcaReportDelivery: { workerId: 'backend', members: [
        { clientId: 'r1', workerId: 'backend', senderSessionId: 'backend-session' },
        { clientId: 'r2', workerId: 'frontend', senderSessionId: 'frontend-session' },
      ] },
    };
    const h = createQueueHarness({ restored: [batch, report('r3', 'tester', 'third')] });
    h.setRunning(false);
    await h.coordinator.ensureQueueRestored(sid);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).toBe(batchText);
    expect(h.sent[0]!.opts.persistUserMessage?.origin).toMatchObject({ autoBridgeBatchCount: 2 });
    expect(queuedSendClientIds(h.sent[0]!.opts)).toEqual(['r1']);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r3']);
    expect(h.snapshots.some(rows => rows.some(row => row.clientId === 'r1'
      && row.orcaReportDelivery?.members?.length === 2 && row.mergedDeliveryClientIds?.[0] === 'r2'))).toBe(true);
  });

  it('batches two assignments from the same Lead, not the next different sender', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    for (const [id, sender] of [['a', 'lead'], ['b', 'lead'], ['c', 'other']]) {
      const base = report(id!, sender!, id!);
      const persistedContent = JSON.stringify({ orcaSource: 'lead', content: id });
      h.coordinator.enqueue(sid, { ...base, text: `[From Orca Lead]\n${id}`, persistedContent,
        chatMessage: { ...base.chatMessage, content: persistedContent },
        origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: sender },
        autoReviewUserText: { kind: 'delegated-continuation' } });
    }
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(queuedSendClientIds(h.sent[0]!.opts)).toEqual(['a', 'b']);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['c']);
  });

  it('coalesces restored auto reports before a later user input', async () => {
    const restored = [report('r1', 'backend', 'first'), report('r2', 'frontend', 'second')];
    const h = createQueueHarness({ restored });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(false);
    h.coordinator.enqueue(sid, { ...report('user', 'owner', 'go'), text: 'go', persistedContent: 'go', origin: undefined });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const text = sentText(h.sent[0]!.message);
    expect(text).toContain(restored[0]!.text);
    expect(text).toContain(restored[1]!.text);
    expect(h.sent[0]!.opts.persistUserMessage?.clientId).toBe('r1');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['user']);
  });

  it('leaves an ineligible restored tail paused while delivering the eligible head', async () => {
    const restored = [report('r1', 'backend', 'allowed'), report('r2', 'frontend', 'revoked')]
      .map(item => ({ ...item, durableDelivery: true as const,
        orcaReportDelivery: { workerId: item.clientId === 'r1' ? 'backend' : 'frontend' } }));
    const h = createQueueHarness({ restored, canRestoreReport: item => item.clientId === 'r1' });
    h.setRunning(false);
    await h.coordinator.ensureQueueRestored(sid);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).toContain('allowed');
    expect(sentText(h.sent[0]!.message)).not.toContain('revoked');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await Promise.resolve();
    expect(h.sent).toHaveLength(1);
    expect(h.coordinator.getProjection(sid).queuePaused).toBe(true);
  });

  it('never merges across a user message', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'backend', 'first'));
    h.coordinator.enqueue(sid, { ...report('user', 'owner', 'user input'), origin: undefined });
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'second'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).toContain('first');
    expect(sentText(h.sent[0]!.message)).not.toContain('second');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['user', 'r2']);
  });

  it('does not merge ordinary Orca messages without the host auto-bridge mark', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const first = report('r1', 'backend', 'manual report');
    const second = report('r2', 'frontend', 'another manual report');
    h.coordinator.enqueue(sid, { ...first, origin: { kind: 'orca', senderLabel: 'backend', displayText: 'manual report' } });
    h.coordinator.enqueue(sid, { ...second, origin: { kind: 'orca', senderLabel: 'frontend', displayText: 'another manual report' } });
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).not.toContain('another manual report');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
  });

  it('keeps original rows when a persisted payload cannot be batched', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const malformed = { ...report('r1', 'backend', 'first'), persistedContent: '{not json' };
    h.coordinator.enqueue(sid, malformed);
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'second'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.opts.persistUserMessage?.clientId).toBe('r1');
    expect(h.sent[0]!.opts.persistUserMessage?.content).toBe('{not json');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
  });

  it('does not coalesce or drain a paused queue', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'backend', 'first'));
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'second'));
    h.coordinator.stop(sid, { keepQueue: true, pauseQueue: true });
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await Promise.resolve();
    expect(h.sent).toHaveLength(0);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r1', 'r2']);
  });

  it('does not merge when a non-head target is edit-locked', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'backend', 'first'));
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'second'));
    h.coordinator.setEditLock(sid, 'r2', true);
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).toContain('first');
    expect(sentText(h.sent[0]!.message)).not.toContain('second');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
  });

  const unbatchableHeadCases: Array<{ name: string; mutate: (r: AgentInputQueuedMessage) => void }> = [
    { name: 'zero batch count', mutate: r => { if (r.origin?.kind === 'orca') r.origin.autoBridgeBatchCount = 0; } },
    { name: 'negative batch count', mutate: r => { if (r.origin?.kind === 'orca') r.origin.autoBridgeBatchCount = -1; } },
    { name: 'fractional batch count', mutate: r => { if (r.origin?.kind === 'orca') r.origin.autoBridgeBatchCount = 1.5; } },
    { name: 'an attachment', mutate: r => { r.files = [{ id: 'f1', name: 'a.png', path: '/a.png', ext: '.png', size: 1, category: 'image', mimeType: 'image/png' }]; } },
    { name: 'a mention', mutate: r => { r.mentions = [{ type: 'file', name: 'a', path: '/a' }]; } },
    { name: 'a session reference', mutate: r => { r.sessionRefs = [{ sessionId: 'other' }]; } },
    { name: 'an agent reference', mutate: r => { r.agentReferences = [{ kind: 'session', start: 0, end: 1, href: 'cindy://session/other', sessionId: 'other', title: 'Other' }]; } },
  ];
  it.each(unbatchableHeadCases)('does not merge a head report carrying $name', async ({ mutate }) => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const first = report('r1', 'backend', 'first');
    mutate(first);
    h.coordinator.enqueue(sid, first);
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'second'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.opts.persistUserMessage?.clientId).toBe('r1');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
  });

  it('does not merge when a non-head report carries an attachment', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const second = report('r2', 'frontend', 'second');
    second.files = [{ id: 'f1', name: 'a.png', path: '/a.png', ext: '.png', size: 1, category: 'image', mimeType: 'image/png' }];
    h.coordinator.enqueue(sid, report('r1', 'backend', 'first'));
    h.coordinator.enqueue(sid, second);
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.opts.persistUserMessage?.clientId).toBe('r1');
    expect(sentText(h.sent[0]!.message)).not.toContain('second');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
  });

  const configMismatchCases: Array<{ name: string; mutate: (r: AgentInputQueuedMessage) => void }> = [
    { name: 'effort', mutate: r => { r.effort = 'high'; } },
    { name: 'permissionMode', mutate: r => { r.permissionMode = 'auto'; } },
    { name: 'workingDir', mutate: r => { r.workingDir = 'D:\\other'; } },
    { name: 'createOpts', mutate: r => { r.createOpts = { ...r.createOpts, model: 'other-model' }; } },
    { name: 'vendorOptions', mutate: r => { r.vendorOptions = { foo: 'bar' }; } },
  ];
  it.each(configMismatchCases)('does not merge across a differing $name', async ({ mutate }) => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const second = report('r2', 'frontend', 'second');
    mutate(second);
    h.coordinator.enqueue(sid, report('r1', 'backend', 'first'));
    h.coordinator.enqueue(sid, second);
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).not.toContain('second');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r2']);
  });

  it('requeues every original row in a failed batch and includes a later report on retry', async () => {
    const h = createQueueHarness({ failFirstDispatch: 'session-running' });
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'backend', 'first'));
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'second'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => {
      expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r1', 'r2']);
    });
    expect(h.sent).toHaveLength(0);
    h.coordinator.enqueue(sid, report('r3', 'tester', 'third'));
    h.coordinator.wakeSession(sid, 'retry');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const text = sentText(h.sent[0]!.message);
    expect(text.startsWith('[Auto-bridged batch: 3 worker reports]\n\n')).toBe(true);
    expect(text).not.toContain('[Auto-bridged batch: 2 worker reports]');
    expect(text).toContain('first');
    expect(text).toContain('second');
    expect(text).toContain('third');
    expect(queuedSendClientIds(h.sent[0]!.opts)).toHaveLength(3);
  });

  it('keeps every worker_id out of the visible body when a requeued batch is re-merged', async () => {
    const h = createQueueHarness({ failFirstDispatch: 'session-running' });
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'w1', 'first'));
    h.coordinator.enqueue(sid, report('r2', 'w2', 'second'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => {
      expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(['r1', 'r2']);
    });
    h.coordinator.enqueue(sid, report('r3', 'w3', 'third'));
    h.coordinator.wakeSession(sid, 'retry');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const persisted = [h.sent[0]!.opts.persistUserMessage!, ...h.sent[0]!.opts[QUEUED_TURN_BATCH]!]
      .map(row => JSON.parse(row.content).content).join('\n');
    expect(persisted).not.toContain('(worker_id:');
    expect(persisted).toContain('first');
    expect(persisted).toContain('second');
    expect(persisted).toContain('third');
    const text = sentText(h.sent[0]!.message);
    expect(text).toContain('(worker_id: w1)');
    expect(text).toContain('(worker_id: w2)');
    expect(text).toContain('(worker_id: w3)');
  });

  it('does not merge a retry recovery copy with a fresh report', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, { ...report('a', 'w1', 'A'), retrySourceClientId: 'orig-a' });
    h.coordinator.enqueue(sid, report('b', 'w2', 'B'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).not.toContain('[Auto-bridged batch:');
    expect(sentText(h.sent[0]!.message)).toContain('A');
    expect(h.coordinator.getProjection(sid).pendingQueue.map((i) => i.clientId)).toEqual(['b']);
  });

  it('preserves report order in the batch', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'backend', 'alpha'));
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'beta'));
    h.coordinator.enqueue(sid, report('r3', 'tester', 'gamma'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const text = sentText(h.sent[0]!.message);
    expect(text.indexOf('alpha')).toBeLessThan(text.indexOf('beta'));
    expect(text.indexOf('beta')).toBeLessThan(text.indexOf('gamma'));
    expect(text.indexOf('(worker_id: backend)')).toBeLessThan(text.indexOf('(worker_id: frontend)'));
    expect(text.indexOf('(worker_id: frontend)')).toBeLessThan(text.indexOf('(worker_id: tester)'));
    expect(queuedSendClientIds(h.sent[0]!.opts)).toHaveLength(3);
  });

  it('caps a batch at the item limit and leaves the rest for the next turn', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    for (let i = 1; i <= AUTO_BRIDGE_BATCH_MAX_ITEMS + 1; i++) h.coordinator.enqueue(sid, report(`r${i}`, `w${i}`, `body ${i}`));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(queuedSendClientIds(h.sent[0]!.opts)).toHaveLength(AUTO_BRIDGE_BATCH_MAX_ITEMS);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(i => i.clientId)).toEqual([`r${AUTO_BRIDGE_BATCH_MAX_ITEMS + 1}`]);
  });

  it('does not let a requeued full batch absorb more reports on retry', async () => {
    const h = createQueueHarness({ failFirstDispatch: 'session-running' });
    await h.coordinator.ensureQueueRestored(sid);
    for (let i = 1; i <= AUTO_BRIDGE_BATCH_MAX_ITEMS; i++) h.coordinator.enqueue(sid, report(`r${i}`, `w${i}`, `body ${i}`));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => {
      expect(h.coordinator.getProjection(sid).pendingQueue.map(item => item.clientId)).toEqual(
        Array.from({ length: AUTO_BRIDGE_BATCH_MAX_ITEMS }, (_, i) => `r${i + 1}`));
    });
    expect(h.sent).toHaveLength(0);
    h.coordinator.enqueue(sid, report('r9', 'w9', 'body 9'));
    h.coordinator.wakeSession(sid, 'retry');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(queuedSendClientIds(h.sent[0]!.opts)).toHaveLength(AUTO_BRIDGE_BATCH_MAX_ITEMS);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(i => i.clientId)).toEqual(['r9']);
  });

  it('does not merge two reports whose combined body plus packaging exceeds the char budget', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const body = 'x'.repeat(16_000);
    h.coordinator.enqueue(sid, report('r1', 'backend', body));
    h.coordinator.enqueue(sid, report('r2', 'frontend', body));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(sentText(h.sent[0]!.message)).not.toContain('[Auto-bridged batch');
    expect(h.sent[0]!.opts.persistUserMessage?.clientId).toBe('r1');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(i => i.clientId)).toEqual(['r2']);
  });

  it('keeps the merged batch body within the char budget including packaging', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    for (let i = 1; i <= 5; i++) h.coordinator.enqueue(sid, report(`r${i}`, `w${i}`, 'y'.repeat(6_000)));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const text = sentText(h.sent[0]!.message);
    expect(text).toContain('[Auto-bridged batch:');
    expect(text.length).toBeLessThanOrEqual(AUTO_BRIDGE_BATCH_MAX_CHARS);
  });

  it('does not let a restored full batch absorb more reports', async () => {
    const parts = Array.from({ length: AUTO_BRIDGE_BATCH_MAX_ITEMS }, (_, i) => report(`r${i + 1}`, `w${i + 1}`, `body ${i + 1}`));
    const batchText = `[Auto-bridged batch: ${AUTO_BRIDGE_BATCH_MAX_ITEMS} worker reports]\n\n${parts.map(p => p.text).join('\n\n---\n\n')}`;
    const batchPersisted = JSON.stringify({ orcaSource: 'worker', content: batchText });
    const base = parts[0]!;
    const batch = {
      ...base,
      text: batchText,
      persistedContent: batchPersisted,
      chatMessage: { ...base.chatMessage, content: batchPersisted },
      origin: { kind: 'orca' as const, senderLabel: '', senderSessionId: 'w1-session', displayText: batchText, autoBridge: true as const, autoBridgeBatchCount: AUTO_BRIDGE_BATCH_MAX_ITEMS },
    };
    const h = createQueueHarness({ restored: [batch, report('r9', 'w9', 'body 9')] });
    await h.coordinator.ensureQueueRestored(sid);
    h.setRunning(false);
    h.coordinator.enqueue(sid, { ...report('user', 'owner', 'go'), text: 'go', persistedContent: 'go', origin: undefined });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.opts.persistUserMessage?.origin).toMatchObject({ autoBridgeBatchCount: AUTO_BRIDGE_BATCH_MAX_ITEMS });
    expect(h.coordinator.getProjection(sid).pendingQueue.map(i => i.clientId)).toEqual(['r9', 'user']);
  });

  it('caps a batch at the char budget and dispatches the remainder next turn', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    const bodySize = 10_000;
    const expected = Math.floor(AUTO_BRIDGE_BATCH_MAX_CHARS / (bodySize + 100));
    for (let i = 1; i <= expected + 1; i++) h.coordinator.enqueue(sid, report(`r${i}`, `w${i}`, 'x'.repeat(bodySize)));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(queuedSendClientIds(h.sent[0]!.opts)).toHaveLength(expected);
    expect(h.coordinator.getProjection(sid).pendingQueue.map(i => i.clientId)).toEqual([`r${expected + 1}`]);
    h.setRunning(false);
    h.coordinator.onTurnEvent(sid, 'done');
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.sent[1]!.opts.persistUserMessage?.clientId).toBe(`r${expected + 1}`);
  });

  it('dispatches an over-budget head alone without blocking or truncating', async () => {
    const h = createQueueHarness();
    await h.coordinator.ensureQueueRestored(sid);
    h.coordinator.enqueue(sid, report('r1', 'backend', 'x'.repeat(AUTO_BRIDGE_BATCH_MAX_CHARS + 1000) + 'TAIL_SENTINEL'));
    h.coordinator.enqueue(sid, report('r2', 'frontend', 'small'));
    h.setRunning(false);
    h.coordinator.wakeSession(sid, 'idle');
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]!.opts.persistUserMessage?.clientId).toBe('r1');
    expect(sentText(h.sent[0]!.message)).not.toContain('[Auto-bridged batch');
    expect(sentText(h.sent[0]!.message)).toContain('TAIL_SENTINEL');
    expect(h.coordinator.getProjection(sid).pendingQueue.map(i => i.clientId)).toEqual(['r2']);
  });

  it('queues silent Orca worker reports with silent=true and skips direct activity bump', async () => {
    const onDirectInputDispatched = vi.fn();
    const h = createHarness({
      onDirectInputDispatched,
      shouldQueueNewTurn: vi.fn(() => false),
    });
    const res = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'routine status ok',
      source: 'worker',
      senderLabel: 'Worker',
      workerId: 'worker-1',
      silent: true,
      meta: { source: 'orca', context: 'silent-report-test' },
    });
    expect(res).toMatchObject({ ok: true, mode: 'queued' });
    expect(h.queuedItems).toHaveLength(1);
    expect(h.queuedItems[0]).toMatchObject({ silent: true });
    expect(h.liveSession.send).not.toHaveBeenCalled();
    expect(onDirectInputDispatched).not.toHaveBeenCalled();
  });
});

it('adds the roster to an idle Lead’s direct report without changing the saved report or review intent', async () => {
  const roster = createOrcaTeamRosterNotes({
    getOwner: () => 'account',
    readTeamId: async () => 'team',
    readRoster: async () => ({ teamId: 'team', members: [{ workerId: 'new-worker', label: 'developer', role: 'tester' }] }),
  });
  const h = createHarness({ planOrcaRosterNote: roster.plan });
  const dispatch = (reportClientId: string) => h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
    targetSessionId: 'target-session', rawContent: 'Review complete', source: 'worker',
    senderLabel: 'reviewer', workerId: 'worker-1', reportClientId, meta: { source: 'mcp-tool', context: 'report' },
  });
  await expect(dispatch('report-1')).resolves.toMatchObject({ ok: true, mode: 'dispatched' });
  const [message, options] = h.liveSession.send.mock.lastCall!;
  expect(JSON.stringify(message)).toContain('当前名单（尚未完整确认）及已确认成员的变化');
  expect(JSON.stringify(message)).toContain('new-worker');
  expect(options?.[AUTO_REVIEW_SOURCE_CONTENT]).toBe('');
  expect(options?.[AUTO_REVIEW_DELEGATED_CONTINUATION]).toBe(true);
  const saved = vi.mocked(h.deps.createDbMessage).mock.lastCall?.[1];
  expect(saved?.content).toContain('Review complete');
  expect(saved?.content).not.toContain('团队名单');
  expect(saved?.agentMeta?.origin).toMatchObject({ kind: 'orca', senderLabel: 'reviewer', displayText: 'Review complete' });

  await expect(dispatch('report-2')).resolves.toMatchObject({ ok: true, mode: 'dispatched' });
  expect(JSON.stringify(h.liveSession.send.mock.lastCall?.[0])).not.toContain('团队名单');
});

it('invokes onDirectSendSettled on both accepted and failed live dispatches', async () => {
  const settled: string[] = [];
  const h = createHarness({
    onDirectSendSettled: (sessionId) => {
      settled.push(sessionId);
    },
  });

  const okRes = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
    targetSessionId: 'target-session',
    rawContent: 'first task',
    source: 'lead',
    senderLabel: 'Lead',
    meta: { source: 'test', context: 'settled-ok' },
  });
  expect(okRes).toMatchObject({ ok: true, mode: 'dispatched' });
  expect(settled).toEqual(['target-session']);

  h.liveSession.send.mockRejectedValueOnce(new Error('beforeTurn failed'));
  const failRes = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
    targetSessionId: 'target-session',
    rawContent: 'second task',
    source: 'lead',
    senderLabel: 'Lead',
    meta: { source: 'test', context: 'settled-fail' },
  });
  expect(failRes.ok).toBe(false);
  expect(settled).toEqual(['target-session', 'target-session']);
});
