import { describe, expect, it, vi } from 'vitest';

import type { WatchedSession } from '../../../shared/botAutonomy.js';
import {
  createTaskDigestReader,
  formatPrStatuses,
  sessionFactsFromRow,
  type TaskDigestActivity,
  type TaskDigestDeps,
} from '../taskDigest.js';

const NOW = Date.UTC(2026, 9, 17, 6, 0, 0);
const route = { harness: 'codex' as const, model: 'gpt-5.5', provider_id: 'openai', effort: 'high', fast: false };

function setup(
  watched: Record<string, WatchedSession> = {},
  activity: { local?: TaskDigestActivity; remote?: TaskDigestActivity } = {},
) {
  const deps: TaskDigestDeps = {
    now: () => NOW,
    watched: (key) => watched[key] ?? null,
    local: {
      readSession: async (id) => (id === 'gone' ? { title: 'x', status: 'deleted', route: null }
        : id === 'local-1' ? { title: '修登录', status: 'active', pinned: true, route }
          : id === 'shared-1' ? { title: '和访客一起改文案', status: 'active', route, shared: true } : null),
      readActivity: async () => activity.local
        ?? { phase: 'needs-interaction', interactionKind: 'permission', lastActivityAtMs: NOW - 9 * 60_000, runtimeGeneration: 4, route },
      readLastExchange: async () => ({ lastUserAsk: '修登录', lastAssistantLine: '要删旧表吗?' }),
      queuedCount: async () => 2,
      prStatus: async () => { throw new Error('gh offline'); },
      suggestRoute: vi.fn(async () => ({ ...route, harness: 'claude-code' as const, model: 'claude-opus-5-5' })),
    },
    remote: {
      deviceName: async () => 'MacBook',
      readSession: async (deviceId) => {
        if (deviceId === 'offline') throw new Error('DEVICE_OFFLINE');
        return { title: '跑测试', status: 'active', route };
      },
      readActivity: async () => activity.remote ?? { phase: 'running' },
      readLastExchange: async () => ({ lastUserAsk: '跑一遍', lastAssistantLine: null }),
      prStatus: async () => 'PR o/r#3 open',
    },
  };
  return { read: createTaskDigestReader(deps), deps };
}

describe('task digest assembly', () => {
  it('reports a visible startup failure without changing the finished turn on either device', async () => {
    const { read, deps } = setup();
    const block = { code: 'STARTUP_FAILED', queuedMessageId: 'first', nextAction: 'list_session_queue' } as const;
    const completed = { phase: 'completed', currentActionSummary: '上次运行已正常结束' };
    deps.local.readActivity = async () => ({ ...completed, queueBlock: block });
    const remote = deps.remote!;
    remote.readActivity = async () => completed;
    remote.readQueueState = async () => ({ queuedCount: 1, queuePaused: false });
    remote.readRuntime = async () => ({ ...completed, queueBlock: block });
    for (const sessionId of ['local-1', 'laptop::s-1']) {
      expect(await read({ sessionId })).toMatchObject({ ok: true, digest: {
        phase: 'finished', current_action_summary: '任务启动失败，队首消息待处理',
        queue_block: block, error: null, suggested_route: null,
      } });
    }
    deps.local.queuePaused = () => true;
    remote.readQueueState = async () => ({ queuedCount: 0, queuePaused: false });
    for (const sessionId of ['local-1', 'laptop::s-1']) {
      const result = await read({ sessionId });
      expect(result).toMatchObject({ digest: { current_action_summary: completed.currentActionSummary } });
      expect(result).not.toHaveProperty('digest.queue_block');
    }
  });

  it('keeps live activity and never derives a summary from a private or invalid queue head', async () => {
    const block = { code: 'STARTUP_FAILED', queuedMessageId: 'first', nextAction: 'list_session_queue' } as const;
    const { read, deps } = setup({}, { local: { phase: 'running', currentActionSummary: '正在思考', queueBlock: block } });
    expect(await read({ sessionId: 'local-1' })).toMatchObject({ digest: { current_action_summary: '正在思考' } });
    deps.local.readActivity = async () => ({ phase: 'idle', queueBlock: block });
    expect(await read({ sessionId: 'local-1' })).toMatchObject({
      digest: { phase: 'idle', current_action_summary: '任务启动失败，队首消息待处理', queue_block: block },
    });
    const shared = await read({ sessionId: 'shared-1' });
    expect(shared).not.toHaveProperty('digest.current_action_summary');
    expect(shared).not.toHaveProperty('digest.queue_block');
    deps.local.readActivity = async () => ({ phase: 'idle', queueBlock: { ...block, queuedMessageId: '' } });
    const invalid = await read({ sessionId: 'local-1' });
    expect(invalid).not.toHaveProperty('digest.current_action_summary');
    expect(invalid).not.toHaveProperty('digest.queue_block');
    deps.local.readActivity = vi.fn()
      .mockResolvedValueOnce({ phase: 'completed', queueBlock: block })
      .mockResolvedValueOnce({ phase: 'completed' });
    const recovered = await read({ sessionId: 'local-1' });
    expect(recovered).not.toHaveProperty('digest.current_action_summary');
    expect(recovered).not.toHaveProperty('digest.queue_block');
  });

  it('shows a private blocked head beside the finished turn on either device', async () => {
    const { read, deps } = setup();
    const block = { code: 'NOT_FOUND', queuedMessageId: 'first', nextAction: 'list_session_queue' } as const;
    deps.local.readActivity = async () => ({ phase: 'completed', queueBlock: block });
    const remote = deps.remote!;
    remote.readActivity = async () => ({ phase: 'completed' });
    remote.readQueueState = async () => ({ queuedCount: 2 });
    remote.readRuntime = vi.fn(async () => ({ phase: 'running', queueBlock: block }));
    for (const sessionId of ['local-1', 'laptop::s-1']) {
      expect(await read({ sessionId })).toMatchObject({ ok: true, digest: {
        phase: 'finished', queue_block: block, queued_count: 2, error: null, suggested_route: null,
      } });
    }
    remote.readSession = async () => ({ title: 'shared', status: 'active', shared: true, route });
    for (const sessionId of ['shared-1', 'laptop::s-1']) {
      expect(await read({ sessionId })).not.toHaveProperty('digest.queue_block');
    }
    expect(remote.readRuntime).toHaveBeenCalledTimes(1);
    expect(remote.readRuntime).toHaveBeenCalledWith('laptop', 's-1', undefined);
  });

  it('drops the former queue head when delivery finishes during another digest read', async () => {
    const { read, deps } = setup();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<null>();
    let blocked = true;
    deps.local.readActivity = async () => ({ phase: 'completed', queueBlock: blocked
      ? { code: 'NOT_FOUND', queuedMessageId: 'A', nextAction: 'list_session_queue' } : undefined });
    deps.local.prStatus = () => { started.resolve(); return release.promise; };
    const digest = read({ sessionId: 'local-1' });
    await started.promise;
    blocked = false;
    release.resolve(null);
    expect(await digest).not.toHaveProperty('digest.queue_block');
  });

  it('leaves out the conversation text of a task shared with guests and flags it', async () => {
    const { read } = setup();
    const result = await read({ sessionId: 'shared-1', callerSessionId: 'bot-main' });
    expect(result).toMatchObject({ ok: true, digest: { last_user_ask: null, last_assistant_line: null, shared_task: true } });
    expect(sessionFactsFromRow({ title: 't', status: 'active', source: 'shared' })).toMatchObject({ shared: true });
    expect(sessionFactsFromRow({ title: 't', status: 'active', source: 'desktop' })?.shared).toBeUndefined();
  });

  it('builds a local digest, inferring the phase when the watcher has no row and surviving a failed PR read', async () => {
    const { read, deps } = setup();
    const result = await read({ sessionId: 'local-1', callerSessionId: 'bot-main' });
    expect(result).toEqual({
      ok: true,
      digest: {
        session_id: 'local-1', device: null, title: '修登录', pinned: true, phase: 'waiting-permission', elapsed_minutes: 9, idle_minutes: 9,
        last_user_ask: '修登录', last_assistant_line: '要删旧表吗?', pending_question: null, error: null,
        current_route: route, runtime_generation: 4,
        suggested_route: null,
        pr_status: null, queued_count: 2, follower_bot_id: null, creator_bot_id: null,
      },
    });
    expect(deps.local.suggestRoute).not.toHaveBeenCalled();
  });

  it('asks for a route suggestion only for an errored or usage-limited task, passing the failure along', async () => {
    const row = {
      sessionId: 'local-1', deviceId: null, deviceName: null, online: true, title: '修登录', workingDir: null,
      phase: 'errored', phaseSince: NOW - 5 * 60_000, lastActivityAt: NOW - 5 * 60_000, startedAt: null,
      pendingQuestion: null, error: '重复工具调用', errorReason: 'tool_use_loop_detected',
      creatorBotId: null, followerBotId: 'bot', source: 'user',
    } satisfies WatchedSession;
    const { read, deps } = setup({ 'local-1': row });
    expect(await read({ sessionId: 'local-1', callerSessionId: 'bot-main' })).toMatchObject({
      ok: true, digest: { phase: 'errored', suggested_route: { model: 'claude-opus-5-5' } },
    });
    expect(deps.local.suggestRoute).toHaveBeenCalledWith({
      callerSessionId: 'bot-main', targetSessionId: 'local-1', current: route,
      failure: { phase: 'errored', error: '重复工具调用', errorReason: 'tool_use_loop_detected' },
    });
  });

  it('prefers the watcher row for phase, question, error and who follows', async () => {
    const row = {
      sessionId: 'local-1', deviceId: null, deviceName: null, online: true, title: '修登录(状态表)', workingDir: null,
      phase: 'usage-limit', phaseSince: NOW - 30 * 60_000, lastActivityAt: NOW - 25 * 60_000, startedAt: null,
      pendingQuestion: null, error: '已达用量上限', creatorBotId: 'writer', followerBotId: 'writer', source: 'user',
    } satisfies WatchedSession;
    const result = await setup({ 'local-1': row }).read({ sessionId: 'local-1' });
    expect(result).toMatchObject({
      ok: true,
      digest: { title: '修登录(状态表)', phase: 'usage-limit', elapsed_minutes: 30, idle_minutes: 25, error: '已达用量上限', creator_bot_id: 'writer', follower_bot_id: 'writer' },
    });
    const busy = { ...row, phase: 'running' as const, toolInFlight: true };
    const remoteIdle = { ...row, sessionId: 'laptop::s-1', phase: 'running' as const, toolInFlight: false };
    const withFlag = setup({ 'local-1': busy, 'laptop::s-1': remoteIdle });
    expect(await withFlag.read({ sessionId: 'local-1' })).toMatchObject({ ok: true, digest: { phase: 'running', tool_in_flight: true } });
    expect(await withFlag.read({ sessionId: 'laptop::s-1' })).not.toHaveProperty('digest.tool_in_flight');
    const noFact: Partial<typeof busy> = { ...busy };
    delete noFact.toolInFlight;
    expect(await setup({ 'local-1': noFact as WatchedSession }).read({ sessionId: 'local-1' })).not.toHaveProperty('digest.tool_in_flight');
  });

  it('reports a running turn instead of a stale terminal error while the turn is active', async () => {
    const { read, deps } = setup({}, {
      local: { phase: 'error', currentTurnActive: true, startedAtMs: NOW - 3 * 60_000, lastActivityAtMs: NOW - 60_000, route },
      remote: { phase: 'error', currentTurnActive: true },
    });
    expect(await read({ sessionId: 'local-1', callerSessionId: 'bot-main' })).toMatchObject({
      ok: true,
      digest: { phase: 'running', error: null, elapsed_minutes: 3, idle_minutes: 1, suggested_route: null },
    });
    expect(deps.local.suggestRoute).not.toHaveBeenCalled();
    expect(await read({ sessionId: 'laptop::s-1' })).toMatchObject({ ok: true, digest: { phase: 'running' } });
  });

  it('keeps wait states and a finished turn ahead of the active-turn flag', async () => {
    const waiting = setup({}, {
      local: { phase: 'needs-interaction', currentTurnActive: true, interactionKind: 'permission', lastActivityAtMs: NOW - 2 * 60_000, route },
    });
    expect(await waiting.read({ sessionId: 'local-1' })).toMatchObject({ ok: true, digest: { phase: 'waiting-permission' } });
    const stale = setup({}, { local: { phase: 'error', lastActivityAtMs: NOW - 4 * 60_000, route } });
    expect(await stale.read({ sessionId: 'local-1', callerSessionId: 'bot-main' })).toMatchObject({
      ok: true,
      digest: { phase: 'errored', suggested_route: { model: 'claude-opus-5-5' } },
    });
  });

  it('reads another computer without a route suggestion, and reports offline or missing tasks explicitly', async () => {
    const { read, deps } = setup();
    expect(await read({ sessionId: 'laptop::s-1', callerSessionId: 'bot-main' })).toMatchObject({
      ok: true,
      digest: { session_id: 'laptop::s-1', device: 'MacBook', phase: 'running', pr_status: 'PR o/r#3 open', suggested_route: null, runtime_generation: null, queued_count: null, idle_minutes: null },
    });
    const origReadSession = deps.remote!.readSession;
    deps.remote!.readSession = async () => ({ title: '跑测试', status: 'active', route, runtimeGeneration: 7 });
    deps.remote!.readQueueState = async () => ({ queuedCount: 3, queuePaused: true });
    expect(await read({ sessionId: 'laptop::s-1', callerSessionId: 'bot-main' })).toMatchObject({
      ok: true,
      digest: { session_id: 'laptop::s-1', device: 'MacBook', runtime_generation: 7, queued_count: 3, queue_paused: true, suggested_route: null },
    });
    deps.remote!.readSession = async () => ({ title: '共享', status: 'active', route, runtimeGeneration: 9, shared: true });
    const sharedRemote = await read({ sessionId: 'laptop::s-shared', callerSessionId: 'bot-main' });
    expect(sharedRemote).toMatchObject({ ok: true, digest: { runtime_generation: 9, queued_count: 3, shared_task: true } });
    if (sharedRemote.ok) expect(sharedRemote.digest).not.toHaveProperty('queue_paused');
    deps.remote!.readSession = origReadSession;

    expect(await read({ sessionId: 'offline::s-1' })).toMatchObject({ ok: false, errorCode: 'REMOTE_UNAVAILABLE' });
    expect(await read({ sessionId: 'gone' })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(await read({ sessionId: 'nope' })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(await read({ sessionId: 'a::b::c' })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
  });

  it('turns stored session rows and PR results into the digest vocabulary', () => {
    expect(
      sessionFactsFromRow({
        title: 't',
        status: 'active',
        pinnedAt: 1,
        runtimeGeneration: 5,
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: null,
        effort: 'max',
        fastMode: true,
      }),
    ).toEqual({
      pinned: true,
      title: 't',
      status: 'active',
      runtimeGeneration: 5,
      route: {
        harness: 'claude-code',
        model: 'claude-opus-5-5',
        provider_id: null,
        effort: 'max',
        fast: true,
      },
    });
    expect(
      formatPrStatuses([
        { ok: true, prNumber: 12, repo: 'cindy', status: 'open', unresolvedCount: 3 },
        { ok: false, prNumber: 9, repo: 'cindy' },
      ]),
    ).toBe('PR cindy#12 open,3 条评审未解决,CI 未知;PR cindy#9 状态未知');
    expect(
      formatPrStatuses([
        {
          ok: false,
          provider: 'gitlab',
          host: 'git.example.com',
          owner: 'team/subgroup',
          repo: 'project',
          prNumber: 7,
        },
      ]),
    ).toBe('MR git.example.com/team/subgroup/project!7 状态未知');
    expect(formatPrStatuses([])).toBeNull();
  });

  it('projects provider_device_id, redacted device names, and last_route_change while isolating shared tasks', async () => {
    const remoteChange = {
      at: '2026-11-28T10:00:00.000Z',
      by: 'model-group' as const,
      reason: 'provider_safety_refusal',
      from: { agentKind: 'claude-code', model: 'claude-opus-4-6', providerId: 'anthropic', agentDeviceId: null },
      to: { agentKind: 'codex', model: 'gpt-5.6', providerId: 'openai', agentDeviceId: 'studio-2' },
    };
    const remoteFacts = sessionFactsFromRow({
      title: '远程任务',
      status: 'active',
      agentKind: 'codex',
      agentDeviceId: 'studio-2',
      model: 'gpt-5.6',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
      runtimeLastRouteChange: remoteChange,
    });
    expect(remoteFacts).toMatchObject({
      route: { provider_device_id: 'studio-2', source_kind: 'device' },
      lastRouteChange: {
        by: 'model-group',
        reason: 'provider_safety_refusal',
        from: { harness: 'claude-code', provider_device_id: 'local' },
        to: { harness: 'codex', provider_device_id: 'studio-2' },
      },
    });

    const shareFacts = sessionFactsFromRow({
      title: '分享源任务',
      status: 'active',
      agentKind: 'codex',
      agentDeviceId: 'share:team-alpha',
      model: 'gpt-5.6',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    });
    expect(shareFacts?.route).toMatchObject({ provider_device_id: 'share:team-alpha', source_kind: 'share' });

    const sharedGuestFacts = sessionFactsFromRow({
      title: '访客共享任务',
      status: 'active',
      source: 'shared',
      agentKind: 'codex',
      agentDeviceId: 'studio-2',
      model: 'gpt-5.6',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
      runtimeLastRouteChange: remoteChange,
    });
    expect(sharedGuestFacts?.shared).toBe(true);
    expect(sharedGuestFacts?.lastRouteChange).toBeUndefined();

    const deviceNames: Record<string, string> = { laptop: 'MacBook', 'studio-2': 'Mac Studio' };
    const { read, deps } = setup();
    deps.remote!.deviceName = async (id) => deviceNames[id] ?? null;
    deps.remote!.readSession = async (_dev, sid) =>
      sid === 'share-s' ? shareFacts : sid === 'shared-guest' ? sharedGuestFacts : remoteFacts;

    expect(await read({ sessionId: 'laptop::s-1' })).toMatchObject({
      ok: true,
      digest: {
        device: 'MacBook',
        current_route: { provider_device_id: 'studio-2', source_kind: 'device', provider_device_name: 'Mac Studio' },
        last_route_change: { by: 'model-group', reason: 'provider_safety_refusal' },
      },
    });
    expect(await read({ sessionId: 'laptop::share-s' })).toMatchObject({
      ok: true,
      digest: {
        current_route: { provider_device_id: 'share:team-alpha', source_kind: 'share', provider_device_name: null },
      },
    });
    const guestDigest = await read({ sessionId: 'laptop::shared-guest' });
    expect(guestDigest).toMatchObject({ ok: true, digest: { shared_task: true } });
    if (guestDigest.ok) {
      expect(guestDigest.digest).not.toHaveProperty('last_route_change');
      expect(guestDigest.digest.current_route).not.toHaveProperty('provider_device_name');
    }
  });

  it('includes current_action_summary for non-shared tasks and omits it for shared tasks', async () => {
    const { read } = setup({}, {
      local: { phase: 'running', currentActionSummary: '  正在运行工具  ' },
      remote: { phase: 'running', currentActionSummary: '正在生成回复' },
    });
    expect(await read({ sessionId: 'local-1' })).toMatchObject({
      ok: true,
      digest: { phase: 'running', current_action_summary: '正在运行工具' },
    });
    expect(await read({ sessionId: 'laptop::s-1' })).toMatchObject({
      ok: true,
      digest: { phase: 'running', current_action_summary: '正在生成回复' },
    });
    const shared = await read({ sessionId: 'shared-1' });
    expect(shared).toMatchObject({ ok: true, digest: { shared_task: true } });
    if (shared.ok) {
      expect(shared.digest).not.toHaveProperty('current_action_summary');
    }
  });
});
