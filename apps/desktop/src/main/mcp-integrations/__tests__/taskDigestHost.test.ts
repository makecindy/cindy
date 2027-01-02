import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ rows: [] as unknown[], stored: vi.fn(), dbError: null as Error | null }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => { if (state.dbError) throw state.dbError; return state.rows; } }) }) }),
} }) }));
vi.mock('../../localDb/schema.js', () => ({ sessions: {}, botProfileVersions: {}, botSessionLinks: {} }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => null }));
vi.mock('../../maker-host/bot-model-chain-settings-store.js', () => ({ readEffectiveBotModelChain: () => null }));
vi.mock('../../maker-host/model-context-settings.js', () => ({ resolveConfiguredContextWindow: () => null }));
vi.mock('../../maker-ipc/contextOverflowRollover.js', () => ({ lookupVerifiedContextWindow: () => null }));
vi.mock('../../maker-ipc/sessionRuntimeControl.js', () => ({ getSessionRuntimeControlSnapshot: () => ({ visitedRoutes: [] }) }));
vi.mock('../../maker-ipc/orcaTurnErrorQuery.js', () => ({ readLatestWorkerTurnError: state.stored }));
vi.mock('../../maker-ipc/sessionLastExchange.js', () => ({ lastExchange: () => ({}), readSessionLastExchange: async () => ({ lastUserAsk: 'go', lastAssistantLine: null }) }));
vi.mock('../remoteChatHistory.js', () => ({ readChatHistoryMessages: async () => ({ ok: false }) }));
import { createTaskDigestReader } from '../taskDigest.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../../maker-ipc/sessionControlService.js';
import { createSessionActivityReader } from '../../maker-ipc/sessionActivityProjection.js';
vi.mock('../../agent-island/service.js', () => ({ getAgentIslandService: () => null }));
import { createDesktopTaskDigestDeps, type DesktopTaskDigestHost } from '../taskDigestHost.js';
import { DL_HISTORY_MESSAGES_CHANNEL } from '@cindy/device-link';
import { AgentInputCoordinator } from '../../maker-ipc/agent-input-coordinator.desktop.js';
import { createInputEnqueueHarness, createInputStopHarness } from '../../maker-ipc/__tests__/inputEnqueueHarness.js';
import { resolveSessionQueueCounts } from '../../maker-ipc/sessionQueueInspection.js';
import { XdtHelperToolRegistry } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerGetTaskDigestTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/get_task_digest.js';
import type { XdtHelperHistoryDeps } from '../../../../../../packages/lizi-mcps/src/xdt-helper/_history_types.js';
import type { WatchedSession } from '../../../shared/botAutonomy.js';

const row = { title: 'synthetic task', status: 'active', source: 'desktop', agentKind: 'pi', model: 'model', providerId: 'gateway', clearedAt: null, activeTurnStartedAt: 100 };
function setup(phase = 'error', errorStatus: number | null = 502) {
  const host: DesktopTaskDigestHost = {
    invokeRemote: vi.fn(async () => ({ ok: true as const, result: null })),
    getSessionRuntime: vi.fn(async () => ({ ok: true as const, runtime: { phase, startedAtMs: 100 } })),
    listSessionQueuedCounts: async () => ({ ok: true, counts: {} }),
    readSessionPrStatuses: async () => [],
    readRuntimeFacts: vi.fn(async () => ({ live: null, closed: null, terminalError: errorStatus === null ? null : { errorStatus, sdkError: `HTTP ${errorStatus}: upstream unavailable` } })),
  };
  const deps = createDesktopTaskDigestDeps(host);
  return { host, deps, read: createTaskDigestReader(deps) };
}
beforeEach(() => { state.rows = [{ ...row }]; state.dbError = null; state.stored.mockReset().mockResolvedValue(null); });

describe('desktop task digest lookup failures', () => {
  it('distinguishes missing and deleted rows without masking read errors or crossing history scope', async () => {
    const { deps, host } = setup();
    const registry = new XdtHelperToolRegistry();
    const unexpectedHistoryRead = async () => { throw new Error('Unexpected history read'); };
    registerGetTaskDigestTool(registry, {
      history: {
        listWorkdirs: unexpectedHistoryRead, listSessions: unexpectedHistoryRead,
        getMessages: unexpectedHistoryRead, searchChatHistory: unexpectedHistoryRead,
        taskDigest: createTaskDigestReader(deps),
        resolveSessionScope: async () => ({ ok: true, sessionIds: ['missing', 'gone', 'fixture-device::missing', 'fixture-device::offline'] }),
      },
      getSessionContext: () => ({ sessionId: 'fixture-caller', agentKind: 'codex', workingDir: '/synthetic' }),
    });
    const call = async (session_id: string) => {
      const response = await registry.call('get_task_digest', { session_id });
      expect(response.isError).toBe(true);
      const block = response.content[0];
      if (block.type !== 'text') throw new Error('Expected digest JSON');
      return JSON.parse(block.text);
    };
    state.rows = [];
    expect(await call('missing')).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: { hint: '没有找到这件任务，请先核对任务 ID。' } });
    state.rows = [{ ...row, status: 'deleted' }];
    expect(await call('gone')).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: { hint: '这件任务已删除。' } });
    state.dbError = new Error('database not ready');
    await expect(registry.call('get_task_digest', { session_id: 'missing' })).rejects.toBe(state.dbError);
    expect(await call('denied')).toEqual({ ok: false, errorCode: 'HISTORY_SCOPE_DENIED', data: {
      hint: '这件任务不在你可读取的范围内。', denied_session_ids: ['denied'],
    } });
    vi.mocked(host.invokeRemote).mockResolvedValueOnce({ ok: true, result: null });
    expect(await call('fixture-device::missing')).toEqual({ ok: false, errorCode: 'NOT_FOUND', data: { hint: '那台电脑上没有这件任务' } });
    vi.mocked(host.invokeRemote).mockRejectedValueOnce(new Error('DEVICE_OFFLINE'));
    expect(await call('fixture-device::offline')).toEqual({ ok: false, errorCode: 'REMOTE_UNAVAILABLE', data: {
      hint: '读不到那台电脑上的任务(可能离线或未允许远程控制):DEVICE_OFFLINE',
    } });
    expect(host.getSessionRuntime).not.toHaveBeenCalled();
  });
});

describe('desktop task digest route identity', () => {
  it.each([
    { variant: 'no profile', harness: 'acp', phase: 'running' },
    { variant: 'runtime throws', harness: 'acp', phase: 'idle' },
    { variant: 'ACP profile', harness: 'acp', phase: 'running' },
    { variant: 'errored', harness: 'acp', phase: 'errored' },
    { variant: 'usage-limit', harness: 'acp', phase: 'usage-limit' },
    { variant: 'remote ACP row', harness: 'acp', phase: 'running' },
    { variant: 'legacy ACP row without provider', harness: 'acp', phase: 'running' },
    { variant: 'legacy remote row', harness: null, phase: 'running' },
    { variant: 'Pi profile', harness: 'pi', phase: 'running' },
    { variant: 'Claude Code profile', harness: 'claude-code', phase: 'running' },
    { variant: 'Codex profile', harness: 'codex', phase: 'running' },
  ] as const)('projects $variant as JSON with the expected route', async ({ variant, harness, phase }) => {
    const { host, deps } = setup('running');
    const sessionId = 'synthetic-task';
    const pluginProviderId = 'acp-plugin:fixture:sample';
    const agentKind = harness ?? undefined;
    const legacy = variant === 'legacy remote row' || variant === 'legacy ACP row without provider';
    const providerId = legacy ? undefined : harness === 'acp' ? pluginProviderId : 'gateway';
    const profile = { agentKind, model: 'fixture-model', providerId };
    const hasProfile = variant === 'ACP profile' || (harness !== 'acp' && harness !== null);
    const taskRow = { ...row, ...profile, ...(hasProfile && { model: 'stored-model' }) };
    state.rows = [taskRow];
    const remote = variant === 'remote ACP row' || legacy;
    const key = remote ? `fixture-device::${sessionId}` : sessionId;
    if (remote) {
      vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
        ok: true,
        result: channel === 'local-db:sessions:get' ? taskRow :
          channel === 'maker:list-active' ? (legacy ? [{ sessionId, isTurnRunning: true }] :
            { format: 'active-sessions-v2', sessions: [{ sessionId, isTurnRunning: true }] }) : [],
      }));
    } else if (variant === 'runtime throws') {
      vi.mocked(host.getSessionRuntime).mockRejectedValue(new Error('no built-in runtime profile'));
    } else {
      vi.mocked(host.getSessionRuntime).mockResolvedValue({
        ok: true,
        runtime: {
          phase: phase === 'errored' ? 'error' : 'running',
          ...(hasProfile && { effectiveProfile: profile }),
        },
      });
    }
    if (phase === 'usage-limit') {
      const watched: WatchedSession = {
        sessionId, deviceId: null, deviceName: null, online: true, title: row.title, workingDir: null,
        phase, phaseSince: 100, lastActivityAt: 100, startedAt: null,
        pendingQuestion: null, error: 'fixture usage limit', errorReason: null,
        creatorBotId: null, followerBotId: null, source: 'user',
      };
      deps.watched = () => watched;
    }
    const suggestRoute = vi.spyOn(deps.local, 'suggestRoute');
    const registry = new XdtHelperToolRegistry();
    const unexpectedHistoryRead = async () => { throw new Error('Unexpected history read'); };
    registerGetTaskDigestTool(registry, {
      history: {
        listWorkdirs: unexpectedHistoryRead,
        listSessions: unexpectedHistoryRead,
        getMessages: unexpectedHistoryRead,
        searchChatHistory: unexpectedHistoryRead,
        taskDigest: createTaskDigestReader(deps),
        resolveSessionScope: async () => ({ ok: true, sessionIds: [key] }),
      },
      getSessionContext: () => ({ sessionId: 'fixture-caller', agentKind: 'codex', workingDir: '/synthetic' }),
    });
    const block = (await registry.call('get_task_digest', { session_id: key })).content[0];
    if (block.type !== 'text') throw new Error('Expected digest JSON');
    expect(Buffer.byteLength(block.text, 'utf8')).toBeLessThanOrEqual(2048);
    expect(JSON.parse(block.text)).toMatchObject({
      ok: true, session_id: key, phase, suggested_route: null,
      current_route: harness === null ? null : { harness, provider_id: providerId ?? null, model: profile.model },
    });
    expect(suggestRoute).not.toHaveBeenCalled();
  });

  it('computes elapsed_minutes and idle_minutes from remote active-session summary timestamps', async () => {
    const { host, deps } = setup('running');
    const now = 1_800_000_000_000;
    deps.now = () => now;
    const sessionId = 'remote-timed-task';
    const key = `fixture-device::${sessionId}`;
    const taskRow = { ...row, agentKind: 'acp', model: 'gemini-4-neon', providerId: 'acp-plugin:fixture:agy' };
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
      ok: true,
      result: channel === 'local-db:sessions:get'
        ? taskRow
        : channel === 'maker:list-active'
          ? {
              format: 'active-sessions-v2',
              sessions: [{
                sessionId,
                isTurnRunning: true,
                activityPhase: 'running',
                activityAttention: false,
                activityStartedAtMs: now - 42 * 60_000,
                activityLastActivityAtMs: now - 7 * 60_000,
              }],
            }
          : [],
    }));
    const read = createTaskDigestReader(deps);
    const result = await read({ sessionId: key });
    expect(result).toMatchObject({
      ok: true,
      digest: {
        session_id: key,
        phase: 'running',
        elapsed_minutes: 42,
        idle_minutes: 7,
      },
    });
  });
});

describe('desktop task digest error sources', () => {
  it('reports a restarted turn during tool execution without an island snapshot', async () => {
    const { host, deps, read } = setup();
    const snapshot = createSessionActivityReader({
      getLiveSnapshot: () => null,
      getPersistedFacts: async () => ({
        status: 'active', title: 'task', startedAt: 100, endedAt: 50, clearedAt: null,
      }),
      getLatestTerminal: async () => undefined,
    });
    const control = { active: true, activeToolCount: 1, pendingInteractionCount: 0,
      turnGeneration: 2, gracefulStopState: 'none' };
    const service = createSessionControlService({
      getLiveSession: () => ({ getTurnControlSnapshot: () => control }),
      getSessionActivitySnapshot: snapshot,
      readQueueBlock: async () => undefined,
      getSessionRuntimeDetails: async () => ({}),
    } as unknown as SessionControlServiceDeps);
    vi.mocked(host.getSessionRuntime).mockImplementation(targetSessionId => service.getSessionRuntime({ targetSessionId }));
    const suggest = vi.spyOn(deps.local, 'suggestRoute');
    expect(await read({ sessionId: 'task' })).toMatchObject({
      ok: true, digest: { phase: 'running', error: null, suggested_route: null },
    });
    expect(suggest).not.toHaveBeenCalled();
  });

  it('reports a running turn when the runtime keeps the previous error but the turn is active', async () => {
    const { host, read } = setup('error', 502);
    vi.mocked(host.getSessionRuntime).mockResolvedValue({
      ok: true,
      runtime: { phase: 'error', currentTurnActive: true, startedAtMs: 100 },
    });
    expect(await read({ sessionId: 'task' })).toMatchObject({ ok: true, digest: { phase: 'running', error: null } });
    expect(host.readRuntimeFacts).not.toHaveBeenCalled();
  });

  it('trusts isTurnRunning from another computer over its stale activity phase', async () => {
    const { host, read } = setup('error', 502);
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
      ok: true,
      result: channel === 'local-db:sessions:get' ? { ...row } :
        channel === 'maker:list-active'
          ? { format: 'active-sessions-v2', sessions: [{ sessionId: 'task', isTurnRunning: true, activityPhase: 'error', activityAttention: true }] }
          : [],
    }));
    expect(await read({ sessionId: 'laptop::task' })).toMatchObject({ ok: true, digest: { phase: 'running' } });
  });

  it.each([
    { shared: false, callerSessionId: 'caller', phase: 'errored', reads: 1 },
    { shared: true, callerSessionId: 'caller', phase: 'idle', reads: 0 },
    { shared: false, callerSessionId: undefined, phase: 'idle', reads: 0 },
  ])('checks an idle unqueued task only for a private caller ($shared, $callerSessionId)', async ({ shared, callerSessionId, phase, reads }) => {
    const { host, read } = setup();
    const readRemoteRuntime = vi.fn(async () => ({
      ok: true as const,
      runtime: { phase: 'error', currentTurnActive: false, attention: true },
    }));
    Object.assign(host, { readRemoteRuntime });
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? { ...row, source: shared ? 'shared' : 'desktop' } :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [{ sessionId: 'task', activityPhase: 'idle' }] } :
      channel === 'maker:input:get-projection' ? { queuedCount: 0, queuePaused: false } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [], terminal: null } : [],
    }));

    const result = await read({ sessionId: 'laptop::task', callerSessionId });

    expect(result).toMatchObject({ ok: true, digest: { phase, queued_count: 0, error: null } });
    expect(result).not.toHaveProperty('digest.queue_block');
    expect(readRemoteRuntime).toHaveBeenCalledTimes(reads);
  });

  it('checks the runtime when a listed idle task still carries an action summary', async () => {
    const { host, read } = setup();
    const readRemoteRuntime = vi.fn(async () => ({
      ok: true as const,
      runtime: { phase: 'error', currentTurnActive: false, attention: true, source: 'persisted' },
    }));
    Object.assign(host, { readRemoteRuntime });
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? row :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [{
        sessionId: 'task', isTurnRunning: false, activityPhase: 'idle', activityAttention: false,
        activityCurrentActionSummary: '正在运行',
      }] } :
      channel === 'maker:input:get-projection' ? { queuedCount: 0, queuePaused: false } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [], terminal: null } : [],
    }));

    const result = await read({ sessionId: 'laptop::task', callerSessionId: 'caller' });

    expect(result).toMatchObject({ ok: true, digest: { phase: 'errored', queued_count: 0, error: null } });
    expect(readRemoteRuntime).toHaveBeenCalledTimes(1);
    expect(readRemoteRuntime).toHaveBeenCalledWith('laptop', 'task', 'caller');
  });

  it('keeps the listed idle action summary when the runtime is idle too', async () => {
    const { host, read } = setup();
    const readRemoteRuntime = vi.fn(async () => ({
      ok: true as const,
      runtime: { phase: 'idle', currentTurnActive: false, source: 'persisted' },
    }));
    Object.assign(host, { readRemoteRuntime });
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? row :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [{
        sessionId: 'task', isTurnRunning: false, activityPhase: 'idle', activityAttention: false,
        activityCurrentActionSummary: '上次运行已正常结束',
      }] } :
      channel === 'maker:input:get-projection' ? { queuedCount: 0, queuePaused: false } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [], terminal: null } : [],
    }));

    const result = await read({ sessionId: 'laptop::task', callerSessionId: 'caller' });

    expect(result).toMatchObject({
      ok: true,
      digest: { phase: 'idle', queued_count: 0, current_action_summary: '上次运行已正常结束', error: null },
    });
    expect(readRemoteRuntime).toHaveBeenCalledTimes(1);
  });

  it('uses one caller-scoped remote runtime snapshot for phase and queue block when history has no terminal event', async () => {
    const { host, read } = setup();
    const runtime = {
      phase: 'error',
      currentTurnActive: false,
      attention: true,
      queueBlock: { code: 'NOT_FOUND', queuedMessageId: 'queued-1', nextAction: 'list_session_queue' },
    };
    const readRemoteRuntime = vi.fn(async () => ({ ok: true as const, runtime }));
    Object.assign(host, { readRemoteRuntime });
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? row :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [] } :
      channel === 'maker:input:get-projection' ? { queuedCount: 1, queuePaused: false } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [], terminal: null } : [],
    }));

    const result = await read({ sessionId: 'laptop::task', callerSessionId: 'caller' });

    expect(result).toMatchObject({ ok: true, digest: { phase: 'errored', error: null, queue_block: runtime.queueBlock } });
    expect(readRemoteRuntime).toHaveBeenCalledWith('laptop', 'task', 'caller');
    expect(readRemoteRuntime).toHaveBeenCalledTimes(1);
    expect(host.invokeRemote).toHaveBeenCalledWith('laptop', 'maker:list-active', [{ summary: true, snapshotVersion: 2 }]);
  });

  it('falls back to the legacy remote activity summary when runtime reads are unsupported', async () => {
    const { host, read } = setup();
    const readRemoteRuntime = vi.fn(async () => ({ ok: false as const, errorCode: 'REMOTE_UNSUPPORTED' }));
    Object.assign(host, { readRemoteRuntime });
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? row :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [{ sessionId: 'task', activityPhase: 'error' }] } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [], terminal: null } : [],
    }));

    const result = await read({ sessionId: 'laptop::task', callerSessionId: 'caller' });

    expect(result).toMatchObject({ ok: true, digest: { phase: 'errored', error: null } });
    expect(readRemoteRuntime).not.toHaveBeenCalled();
    expect(host.invokeRemote).toHaveBeenCalledWith('laptop', 'maker:list-active', [{ summary: true, snapshotVersion: 2 }]);
  });

  it('keeps the listed idle state when a caller-scoped runtime read is unsupported', async () => {
    const { host, read } = setup();
    const readRemoteRuntime = vi.fn(async () => ({ ok: false as const, errorCode: 'REMOTE_UNSUPPORTED' }));
    Object.assign(host, { readRemoteRuntime });
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? row :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [] } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [], terminal: null } : [],
    }));

    const result = await read({ sessionId: 'laptop::task', callerSessionId: 'caller' });

    expect(result).toMatchObject({ ok: true, digest: { phase: 'idle', error: null } });
    expect(readRemoteRuntime).toHaveBeenCalledTimes(1);
  });

  it.each([502, 403])('returns HTTP %s from runtime even without a caller or watcher', async (status) => {
    const { read } = setup('error', status);
    expect(await read({ sessionId: 'task' })).toMatchObject({ ok: true, digest: { phase: 'errored', error: expect.stringContaining(`HTTP ${status}`) } });
  });
  it('uses the current durable error for a cold task, excluding prior turns', async () => {
    const { read } = setup('error', null);
    state.stored.mockResolvedValue({ message: 'API Error', sdkError: 'HTTP 403 denied', createdAt: 101 });
    expect(await read({ sessionId: 'task' })).toMatchObject({ ok: true, digest: { error: 'API Error: HTTP 403 denied' } });
    state.stored.mockResolvedValue({ message: 'old failure', createdAt: 99 });
    expect(await read({ sessionId: 'task' })).toMatchObject({ ok: true, digest: { error: null } });
  });
  it.each([
    { case: 'matching persisted terminal', source: 'persisted', terminalAt: 99, endedAt: 101, safety: true, error: 'provider-safety-refusal' },
    { case: 'live activity', source: 'live', terminalAt: 99, endedAt: 101, safety: true, error: null },
    { case: 'different tail', source: 'persisted', terminalAt: 98, endedAt: 101, safety: true, error: null },
    { case: 'unsettled turn', source: 'persisted', terminalAt: 99, endedAt: 98, safety: true, error: null },
    { case: 'ordinary failure', source: 'persisted', terminalAt: 99, endedAt: 101, safety: false, error: null },
  ])('projects only the safe reason for an older error row with $case', async ({ source, terminalAt, endedAt, safety, error }) => {
    const { host, read } = setup('error', null);
    state.rows = [{ ...row, lastTurnEndedAt: endedAt }];
    vi.mocked(host.getSessionRuntime).mockResolvedValue({
      ok: true,
      runtime: { phase: 'error', source, startedAtMs: 100, lastActivityAtMs: terminalAt },
    });
    state.stored.mockResolvedValue({
      message: safety ? '{"error":{"code":"safety_violation","message":"Synthetic provider detail"}}' : 'Ordinary failure',
      createdAt: 99,
    });

    expect(await read({ sessionId: 'task' })).toMatchObject({ ok: true, digest: { phase: 'errored', error } });
  });
  it.each(['running', 'completed', 'needs-interaction'])('never reads stale details for %s', async (phase) => {
    const { read, host } = setup(phase);
    expect(await read({ sessionId: 'task' })).toMatchObject({ ok: true, digest: { error: null } });
    expect(host.readRuntimeFacts).not.toHaveBeenCalled();
    expect(state.stored).not.toHaveBeenCalled();
  });
  it('redacts before clipping and excludes shared-task text', async () => {
    const { read, host } = setup();
    vi.mocked(host.readRuntimeFacts!).mockResolvedValue({ live: null, closed: null, terminalError: { errorStatus: 403, sdkError: `Authorization: Bearer fake-sensitive-${'x'.repeat(500)}\nHTTP 403 /Users/test/private.txt` } });
    const result = await read({ sessionId: 'task' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.digest.error).toContain('HTTP 403');
    expect(result.digest.error).not.toContain('fake-sensitive');
    expect(result.digest.error).not.toContain('/Users/test');
    expect(Array.from(result.digest.error ?? '').length).toBeLessThanOrEqual(300);
    state.rows = [{ ...row, source: 'shared' }];
    expect(await read({ sessionId: 'shared' })).toMatchObject({ ok: true, digest: { error: null, shared_task: true } });
  });
  it('keeps a digest usable if both error sources fail', async () => {
    const { read, host } = setup();
    vi.mocked(host.readRuntimeFacts!).mockRejectedValue(new Error('unavailable'));
    state.stored.mockRejectedValue(new Error('db unavailable'));
    expect(await read({ sessionId: 'task' })).toMatchObject({ ok: true, digest: { phase: 'errored', error: null } });
  });
  it.each(['runtime', 'stored', 'remote'].flatMap(source => [false, true].map(splitFields => [source, splitFields] as const)))('preserves a later failure cause within the digest budget from %s (split-fields=%s)', async (source, splitFields) => {
    const { read, host } = setup('error', null);
    const detail = `${'request context '.repeat(10)}HTTP 403 quota denied /Users/test/private.txt ${'tail '.repeat(80)}`;
    const message = `Authorization: Bearer fake-sensitive-token${splitFields ? '' : `\n${detail}`}`;
    const sdkError = splitFields ? detail : undefined;
    if (source === 'runtime') {
      vi.mocked(host.readRuntimeFacts!).mockResolvedValue({ live: null, closed: null, terminalError: { message, sdkError } });
    } else if (source === 'stored') {
      state.stored.mockResolvedValue({ message, sdkError, createdAt: 101 });
    } else {
      vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
        channel === 'local-db:sessions:get' ? row :
        channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [] } :
        channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [{ sessionId: 'task', role: 'error', content: { message, sdkError }, createdAt: 101 }], terminal: { status: 'error', createdAt: 101 } } : [],
      }));
    }
    const result = await read({ sessionId: source === 'remote' ? 'laptop::task' : 'task' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.digest.error).toContain('HTTP 403 quota denied');
    expect(result.digest.error).not.toContain('/Users/test');
    expect(result.digest.error).not.toContain('fake-sensitive-token');
    expect(Array.from(result.digest.error ?? '')).toHaveLength(300);
  });
  it('reads a cold remote terminal through the existing authorized history channel', async () => {
    const { host, read } = setup();
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? row :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [] } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [{ sessionId: 'task', role: 'error', content: { message: 'HTTP 502 interrupted' }, createdAt: 101 }], terminal: { status: 'error', createdAt: 101 } } : [],
    }));
    expect(await read({ sessionId: 'laptop::task' })).toMatchObject({ ok: true, digest: { phase: 'errored', error: 'HTTP 502 interrupted', suggested_route: null } });
    expect(host.invokeRemote).toHaveBeenCalledWith('laptop', DL_HISTORY_MESSAGES_CHANNEL, [expect.objectContaining({ sessionId: 'task', roles: ['error'], limit: 1, includeRewound: false })]);
    expect(host.readRuntimeFacts).not.toHaveBeenCalled();
  });
  it.each(['cleared', 'new-turn', 'wrong-session', 'dismissed', 'missing-marker'])('omits remote %s errors', async (variant) => {
    const { host, read } = setup();
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({ ok: true, result:
      channel === 'local-db:sessions:get' ? { ...row, clearedAt: variant === 'cleared' ? new Date(101).toISOString() : null, activeTurnStartedAt: variant === 'new-turn' ? 102 : 100 } :
      channel === 'maker:list-active' ? { format: 'active-sessions-v2', sessions: [] } :
      channel === DL_HISTORY_MESSAGES_CHANNEL ? { items: [{ sessionId: variant === 'wrong-session' ? 'other' : 'task', role: 'error', content: { message: 'HTTP 403', dismissed: variant === 'dismissed' }, createdAt: 101 }], terminal: variant === 'missing-marker' ? null : { status: 'error', createdAt: 101 } } : [],
    }));
    expect(await read({ sessionId: 'laptop::task' })).toMatchObject({ ok: true, digest: { error: null } });
  });
});


it('reports the pause of a stopped ordinary task in its registered digest', async () => {
  const sessionId = 'ordinary-task';
  const callerId = 'same-account-observer';
  let running = true;
  const send = vi.fn(async () => { throw new Error('Unexpected synthetic dispatch'); });
  const save = vi.fn();
  const load = vi.fn(async () => []);
  const abortSession = async () => { running = false; };
  const coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: send,
    steerToAgent: async () => {},
    abortSession,
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => undefined,
    emitProjection: vi.fn(),
    loadQueueSnapshot: load,
    persistQueueSnapshot: save,
  });
  const { host } = setup();
  host.readLocalQueuePaused = id => coordinator.getQueuePausedIfRestored(id);
  host.getSessionRuntime = async () => ({ ok: true, runtime: { phase: running ? 'running' : 'completed' } });
  host.listSessionQueuedCounts = async ids => ({ ok: true, counts: await resolveSessionQueueCounts(ids, {
    getLiveQueue: id => coordinator.getQueueInspectionIfRestored(id),
    loadPersistedCounts: async () => ({}),
  }) });
  const registry = new XdtHelperToolRegistry();
  registerGetTaskDigestTool(registry, {
    history: {
      taskDigest: createTaskDigestReader(createDesktopTaskDigestDeps(host)),
      resolveSessionScope: async ({ callerSessionId }) => ({
        ok: true, sessionIds: callerSessionId === callerId ? [sessionId] : [],
      }),
    } as XdtHelperHistoryDeps,
    getSessionContext: () => ({ sessionId: callerId, agentKind: 'codex', workingDir: '/synthetic' }),
  });
  const digest = async () => {
    const block = (await registry.call('get_task_digest', { session_id: sessionId })).content[0];
    if (block.type !== 'text') throw new Error('Expected digest JSON');
    return JSON.parse(block.text);
  };
  const readDigestWithProjection = async (phase: string, queuedCount: number, queuePaused: boolean) => {
    const projection = coordinator.getProjection(sessionId);
    const calls = [send, save, load].map(fn => fn.mock.calls.length);
    const result = await digest();
    console.info('digest evidence', { phase: result.phase, queuedCount: result.queued_count,
      canonicalQueuePaused: projection.queuePaused, digestQueuePaused: result.queue_paused });
    expect(result).toMatchObject({ ok: true, phase, queued_count: queuedCount });
    expect(coordinator.getProjection(sessionId)).toEqual({
      ...projection,
      queueSnapshot: { ...projection.queueSnapshot, sequence: projection.queueSnapshot!.sequence + 1 },
    });
    expect([send, save, load].map(fn => fn.mock.calls.length)).toEqual(calls);
    expect(projection.queuePaused).toBe(queuePaused);
    return result.queue_paused;
  };

  expect(await digest()).not.toHaveProperty('queue_paused');
  const { enqueue } = createInputEnqueueHarness(coordinator, { remote: false });
  const text = 'Synthetic pending input';
  const createOpts = {
    agentKind: 'codex' as const, workingDir: '/synthetic', model: 'model', effort: 'medium',
    permissionMode: 'default' as const, userPrompt: '', makerMemoryEnabled: true,
  };
  await enqueue({}, sessionId, {
    ...createOpts, clientId: 'pending-input', text, persistedContent: text, createOpts,
    chatMessage: { clientId: 'pending-input', role: 'user', content: text, isStreaming: false, createdAt: new Date(0).toISOString() },
  });
  const duringTurn = await readDigestWithProjection('running', 1, false);

  const stop = createInputStopHarness({ coordinator, abortSession }, { remote: false });
  await stop(sessionId, { keepQueue: true, pauseQueue: true });
  const stopped = await readDigestWithProjection('finished', 1, true);
  coordinator.resume(sessionId);
  const resumed = await readDigestWithProjection('finished', 1, false);
  coordinator.setExecutionPaused(sessionId, true);
  const executionPaused = await readDigestWithProjection('finished', 1, false);
  coordinator.setExecutionPaused(sessionId, false);
  const executionResumed = await readDigestWithProjection('finished', 1, false);
  await stop(sessionId);
  const empty = await readDigestWithProjection('finished', 0, false);
  expect({ duringTurn, stopped, resumed, executionPaused, executionResumed, empty }).toEqual({
    duringTurn: false, stopped: true, resumed: false, executionPaused: true, executionResumed: false, empty: false,
  });
});

it('populates remote runtime_generation, queued_count, and queue_paused via existing read channels with graceful fallback', async () => {
  const { host, read } = setup();
  let projectionFails = false;
  let projectionMode: 'summary' | 'legacyPaused' | 'legacyExecutionPaused' = 'summary';
  vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => {
    if (channel === 'local-db:sessions:get') {
      return { ok: true, result: { ...row, runtimeGeneration: 6 } };
    }
    if (channel === 'maker:list-active') {
      return { ok: true, result: { format: 'active-sessions-v2', sessions: [{ sessionId: 'r-1', isTurnRunning: true }] } };
    }
    if (channel === 'maker:input:get-projection') {
      if (projectionFails) return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'old host' } };
      if (projectionMode === 'legacyPaused') {
        return { ok: true, result: { pendingQueue: [{ clientId: 'a' }, { clientId: 'b' }], queuePaused: true } };
      }
      if (projectionMode === 'legacyExecutionPaused') {
        return {
          ok: true,
          result: {
            pendingQueue: [{ clientId: 'a' }],
            queuePaused: false,
            queueInteractionLocks: ['execution-pause'],
          },
        };
      }
      return { ok: true, result: { queuedCount: 2, queuePaused: true } };
    }
    return { ok: true, result: [] };
  });

  expect(await read({ sessionId: 'studio::r-1' })).toMatchObject({
    ok: true,
    digest: {
      session_id: 'studio::r-1',
      runtime_generation: 6,
      queued_count: 2,
      queue_paused: true,
    },
  });
  expect(vi.mocked(host.invokeRemote).mock.calls).toContainEqual([
    'studio', 'maker:input:get-projection', ['r-1', { summary: true }],
  ]);

  projectionMode = 'legacyPaused';
  expect(await read({ sessionId: 'studio::r-1' })).toMatchObject({
    ok: true, digest: { queued_count: 2, queue_paused: true },
  });

  projectionMode = 'legacyExecutionPaused';
  expect(await read({ sessionId: 'studio::r-1' })).toMatchObject({
    ok: true, digest: { queued_count: 1, queue_paused: true },
  });

  projectionFails = true;
  const fallback = await read({ sessionId: 'studio::r-1' });
  expect(fallback).toMatchObject({
    ok: true,
    digest: {
      session_id: 'studio::r-1',
      runtime_generation: 6,
      queued_count: null,
    },
  });
  if (fallback.ok) expect(fallback.digest).not.toHaveProperty('queue_paused');
});

it('projects provider device and last_route_change in host digest without extra remote RPCs', async () => {
  const { host, read } = setup('completed', null);
  const routeChange = {
    at: '2026-11-28T10:00:00.000Z',
    by: 'model-group' as const,
    reason: 'provider_safety_refusal',
    from: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null },
    to: { agentKind: 'codex', model: 'gpt-5.6', providerId: 'openai', agentDeviceId: 'studio-2' },
  };
  state.rows = [{ ...row, agentKind: 'codex', agentDeviceId: 'studio-2', model: 'gpt-5.6', providerId: 'openai' }];
  vi.mocked(host.getSessionRuntime).mockResolvedValue({
    ok: true,
    runtime: {
      phase: 'completed',
      runtimeGeneration: 5,
      effectiveProfile: { agentKind: 'codex', agentDeviceId: 'studio-2', model: 'gpt-5.6', providerId: 'openai', effort: 'high', fastMode: false },
      routeSource: { kind: 'device', providerDeviceId: 'studio-2', providerDeviceName: 'Mac Studio' },
      lastRouteChange: routeChange,
    },
  });

  expect(await read({ sessionId: 'local-task' })).toMatchObject({
    ok: true,
    digest: {
      current_route: { provider_device_id: 'studio-2', source_kind: 'device', provider_device_name: 'Mac Studio' },
      last_route_change: {
        by: 'model-group',
        reason: 'provider_safety_refusal',
        from: { harness: 'claude-code', provider_device_id: 'local' },
        to: { harness: 'codex', provider_device_id: 'studio-2' },
      },
    },
  });

  host.listDevices = async () => [
    { deviceId: 'laptop', deviceName: 'MacBook', online: true, local: false, available: true },
    { deviceId: 'studio-2', deviceName: 'Mac Studio', online: true, local: false, available: true },
  ];
  vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
    ok: true,
    result: channel === 'local-db:sessions:get'
      ? { ...row, agentKind: 'codex', agentDeviceId: 'studio-2', model: 'gpt-5.6', providerId: 'openai', runtimeLastRouteChange: routeChange }
      : channel === 'maker:list-active'
        ? { format: 'active-sessions-v2', sessions: [{ sessionId: 'remote-task', isTurnRunning: true }] }
        : [],
  }));
  const remoteResult = await read({ sessionId: 'laptop::remote-task' });
  expect(remoteResult).toMatchObject({
    ok: true,
    digest: {
      device: 'MacBook',
      phase: 'running',
      current_route: { provider_device_id: 'studio-2', source_kind: 'device', provider_device_name: 'Mac Studio' },
      last_route_change: { by: 'model-group', reason: 'provider_safety_refusal' },
    },
  });
  const remoteChannels = vi.mocked(host.invokeRemote).mock.calls.map(([, channel]) => channel);
  expect(remoteChannels).not.toContain(DL_HISTORY_MESSAGES_CHANNEL);
});

it('hides persisted route attribution after a clear boundary before the database update lands', async () => {
  const { noteSessionClearBoundary } = await import('../../messagePersistBroadcaster.desktop.js');
  const { host, read } = setup('completed', null);
  const change = {
    at: '2026-11-28T10:00:00.000Z', by: 'agent', reason: 'explicit',
    from: { agentKind: 'pi', model: 'old', providerId: 'gateway', agentDeviceId: null },
    to: { agentKind: 'pi', model: 'model', providerId: 'gateway', agentDeviceId: null },
  };
  host.readPersistedRouteChange = vi.fn(async () => change);
  expect(await read({ sessionId: 'local-task' })).toMatchObject({
    ok: true, digest: { last_route_change: { by: 'agent', reason: 'explicit' } },
  });
  noteSessionClearBoundary('local-task', Date.parse(change.at) + 1);
  try {
    const result = await read({ sessionId: 'local-task' });
    expect(result).toMatchObject({ ok: true });
    expect((result as { digest?: Record<string, unknown> }).digest).not.toHaveProperty('last_route_change');
  } finally {
    noteSessionClearBoundary('local-task', null);
  }
  vi.mocked(host.getSessionRuntime).mockResolvedValue({ ok: true, runtime: { phase: 'completed', lastRouteChange: null } });
  const explicitlyCleared = await read({ sessionId: 'local-task' });
  expect(explicitlyCleared).toMatchObject({ ok: true });
  expect((explicitlyCleared as { digest?: Record<string, unknown> }).digest).not.toHaveProperty('last_route_change');
});

describe('desktop task digest worktree provisioning visibility', () => {
  it('reports local provisioning phase and failed provisioning error without suggesting a model switch', async () => {
    const { host, deps, read } = setup('completed', null);
    const suggestRoute = vi.spyOn(deps.local, 'suggestRoute').mockReturnValue({
      harness: 'codex', providerId: 'alt', model: 'alt-model', reason: 'should-not-run',
    } as never);
    const startedAt = Date.now() - 120_000;
    host.readWorktreeProvisioning = () => ({
      sessionId: 'task',
      status: 'provisioning',
      stage: 'creating',
      startedAt,
      updatedAt: startedAt,
    });
    const prov = await read({ sessionId: 'task' });
    expect(prov).toMatchObject({
      ok: true,
      digest: { phase: 'provisioning', error: null, suggested_route: null },
    });
    if (prov.ok) {
      expect(prov.digest.elapsed_minutes).toBeGreaterThanOrEqual(2);
    }
    expect(host.readRuntimeFacts).not.toHaveBeenCalled();
    expect(suggestRoute).not.toHaveBeenCalled();

    host.readWorktreeProvisioning = () => ({
      sessionId: 'task',
      status: 'failed',
      startedAt,
      updatedAt: Date.now(),
      error: 'git multibox add failed Authorization: Bearer secret-tok /Users/test/repo',
    });
    const failed = await read({ sessionId: 'task' });
    expect(failed).toMatchObject({
      ok: true,
      digest: { phase: 'errored', suggested_route: null },
    });
    if (failed.ok) {
      expect(failed.digest.error).toContain('git multibox add failed');
      expect(failed.digest.error).not.toContain('secret-tok');
      expect(failed.digest.error).not.toContain('/Users/test');
    }
    expect(suggestRoute).not.toHaveBeenCalled();
  });

  it('reports remote provisioning and failed provisioning from maker:list-active additive fields', async () => {
    const { host, read } = setup('completed', null);
    const readRemoteRuntime = vi.fn(async () => ({ ok: true as const, runtime: { phase: 'running' } }));
    Object.assign(host, { readRemoteRuntime });
    const startedAt = Date.now() - 180_000;
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
      ok: true,
      result: channel === 'local-db:sessions:get' ? row :
        channel === 'maker:list-active' ? {
          format: 'active-sessions-v2',
          sessions: [{
            sessionId: 'task',
            isTurnRunning: false,
            activityPhase: 'running',
            worktreeProvisioningStatus: 'provisioning',
            worktreeProvisioningStage: 'creating',
            worktreeProvisioningStartedAt: startedAt,
          }],
        } : [],
    }));
    const prov = await read({ sessionId: 'mac-mini::task', callerSessionId: 'caller' });
    expect(prov).toMatchObject({
      ok: true,
      digest: { phase: 'provisioning', error: null, suggested_route: null },
    });
    if (prov.ok) {
      expect(prov.digest.elapsed_minutes).toBeGreaterThanOrEqual(3);
    }

    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
      ok: true,
      result: channel === 'local-db:sessions:get' ? row :
        channel === 'maker:list-active' ? {
          format: 'active-sessions-v2',
          sessions: [{
            sessionId: 'task',
            isTurnRunning: false,
            activityPhase: 'error',
            worktreeProvisioningStatus: 'failed',
            worktreeProvisioningStartedAt: startedAt,
            worktreeProvisioningError: 'multibox failed: disk full',
          }],
        } : [],
    }));
    const failed = await read({ sessionId: 'mac-mini::task', callerSessionId: 'caller' });
    expect(failed).toMatchObject({
      ok: true,
      digest: { phase: 'errored', error: 'multibox failed: disk full', suggested_route: null },
    });
    expect(readRemoteRuntime).not.toHaveBeenCalled();
  });

  it('surfaces activityCurrentActionSummary from maker:list-active v2 responses in remote digests', async () => {
    const { host, read } = setup('completed', null);
    const readRemoteRuntime = vi.fn(async () => ({ ok: true as const, runtime: { phase: 'error' } }));
    Object.assign(host, { readRemoteRuntime });
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
      ok: true,
      result: channel === 'local-db:sessions:get' ? row :
        channel === 'maker:list-active' ? {
          format: 'active-sessions-v2',
          sessions: [{
            sessionId: 'task',
            isTurnRunning: true,
            activityPhase: 'running',
            activityAttention: false,
            activityCurrentActionSummary: '正在运行工具',
          }],
        } : [],
    }));
    const running = await read({ sessionId: 'mac-mini::task', callerSessionId: 'caller' });
    expect(running).toMatchObject({
      ok: true,
      digest: { phase: 'running', current_action_summary: '正在运行工具' },
    });
    expect(readRemoteRuntime).not.toHaveBeenCalled();
  });

  it('does not treat synthetic manual unread rows in maker:list-active v2 as successful completions', async () => {
    const { host, read } = setup('idle', null);
    vi.mocked(host.invokeRemote).mockImplementation(async (_device, channel) => ({
      ok: true,
      result: channel === 'local-db:sessions:get' ? row :
        channel === 'maker:list-active' ? {
          format: 'active-sessions-v2',
          sessions: [{
            sessionId: 'task',
            isTurnRunning: false,
            activityPhase: 'completed',
            activityAttention: true,
            activityCompletionToken: 'manual:1',
          }],
        } :
        channel === DL_HISTORY_MESSAGES_CHANNEL ? {
          items: [{
            sessionId: 'task',
            role: 'error',
            content: JSON.stringify({ message: 'rate limited' }),
            createdAt: 150,
          }],
          terminal: { status: 'error', createdAt: 150 },
        } : [],
    }));
    const result = await read({ sessionId: 'mac-mini::task', callerSessionId: 'caller' });
    expect(result).toMatchObject({
      ok: true,
      digest: { phase: 'errored', error: 'rate limited' },
    });
  });
});
