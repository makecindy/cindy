/**
 * 测试价值
 * - 生产入口与可观察结果:createTaskDigestReader 交给 get_task_digest 的摘要(本机 / 另一台电脑 / 不存在)。
 * - 规则依据:摘要优先用观察层状态行(与工作台、事件同一口径),缺行时保守推断;子项失败不拖垮整份;
 *   跨电脑不给换模型建议(set_session_runtime 只支持本机);只有出错 / 用量上限才要换模型建议,并带上这次失败;
 *   离线电脑明确报 REMOTE_UNAVAILABLE。
 * - 现有覆盖缺口:新模块。
 * - 最小失败输入:有 / 无观察层状态行的本机任务;PR 读取抛错;离线电脑;已删除任务;状态行带 / 不带
 *   toolInFlight(不知道时摘要里不出现 tool_in_flight,伙伴不能把「没有字段」当成「没有工具在跑」)。
 * - tier:unit(依赖全部注入,无数据库、Electron 与网络)。
 */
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
  // 依据:共享任务里最近一句「用户」可能是访客写的;摘要原样交给伙伴就成了账号外的人借伙伴下指令。
  // 最小失败输入:来源 shared 的本机任务。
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
        // 等权限不是换模型能解决的:不给建议。
        suggested_route: null,
        pr_status: null, queued_count: 2, follower_bot_id: null, creator_bot_id: null,
      },
    });
    expect(deps.local.suggestRoute).not.toHaveBeenCalled();
  });

  // 依据:换模型建议要按这次失败的原因判断(工具循环换了也没用),摘要须把观察层记下的错误交过去。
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
    // 只有本机且观察层给了这个事实才出现 tool_in_flight;另一台电脑的行缺省为 false 但并不可信,不给。
    const busy = { ...row, phase: 'running' as const, toolInFlight: true };
    const remoteIdle = { ...row, sessionId: 'laptop::s-1', phase: 'running' as const, toolInFlight: false };
    const withFlag = setup({ 'local-1': busy, 'laptop::s-1': remoteIdle });
    expect(await withFlag.read({ sessionId: 'local-1' })).toMatchObject({ ok: true, digest: { phase: 'running', tool_in_flight: true } });
    expect(await withFlag.read({ sessionId: 'laptop::s-1' })).not.toHaveProperty('digest.tool_in_flight');
    const noFact: Partial<typeof busy> = { ...busy };
    delete noFact.toolInFlight;
    expect(await setup({ 'local-1': noFact as WatchedSession }).read({ sessionId: 'local-1' })).not.toHaveProperty('digest.tool_in_flight');
  });

  // 依据:#13394。上一轮的失败是历史信息:任务重新跑起来、当前这一轮在跑时,摘要的 phase 必须是
  // running,否则伙伴会把仍在执行的任务当成已停止(还会顺手建议换模型)。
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
    // 跨电脑摘要在远端提供 runtimeGeneration 与队列投影时直接回填，支持不重查直接调用 set_session_runtime。
    const origReadSession = deps.remote!.readSession;
    deps.remote!.readSession = async () => ({ title: '跑测试', status: 'active', route, runtimeGeneration: 7 });
    deps.remote!.readQueueState = async () => ({ queuedCount: 3, queuePaused: true });
    expect(await read({ sessionId: 'laptop::s-1', callerSessionId: 'bot-main' })).toMatchObject({
      ok: true,
      digest: { session_id: 'laptop::s-1', device: 'MacBook', runtime_generation: 7, queued_count: 3, queue_paused: true, suggested_route: null },
    });
    // 共享给访客的跨电脑任务仍不透出 queue_paused。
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

  // Value: digest projects provider_device_id, privacy-safe provider_device_name (null for share:,
  // omitted for shared_task), and last_route_change for both local and remote tasks.
  // Gap: prior digest tests omitted agentDeviceId and runtimeLastRouteChange.
  // Minimal input: local/device/share/shared rows with runtimeLastRouteChange; tier: unit.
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

    // Remote own-device delegation resolves peer name & preserves last_route_change.
    expect(await read({ sessionId: 'laptop::s-1' })).toMatchObject({
      ok: true,
      digest: {
        device: 'MacBook',
        current_route: { provider_device_id: 'studio-2', source_kind: 'device', provider_device_name: 'Mac Studio' },
        last_route_change: { by: 'model-group', reason: 'provider_safety_refusal' },
      },
    });
    // Share source strictly yields provider_device_name: null (never sharer computer name).
    expect(await read({ sessionId: 'laptop::share-s' })).toMatchObject({
      ok: true,
      digest: {
        current_route: { provider_device_id: 'share:team-alpha', source_kind: 'share', provider_device_name: null },
      },
    });
    // Shared-with-guest task omits host device name and route-change history.
    const guestDigest = await read({ sessionId: 'laptop::shared-guest' });
    expect(guestDigest).toMatchObject({ ok: true, digest: { shared_task: true } });
    if (guestDigest.ok) {
      expect(guestDigest.digest).not.toHaveProperty('last_route_change');
      expect(guestDigest.digest.current_route).not.toHaveProperty('provider_device_name');
    }
  });
});
