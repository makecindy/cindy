import { describe, expect, it, vi } from 'vitest';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import {
  authorizeVoiceQueueItem,
  createVoiceSessionController,
  matchesVoiceTaskQuery,
  summarizeInteractionRequestForVoice,
  type VoiceSessionControllerDeps,
} from '../voiceSessionController.js';
import {
  stampTrustedDesktopQueuedOrigin,
  TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT,
} from '../queuedInputOrigin.js';
import type { SessionQueueInspectionEntry } from '../sessionQueueInspection.js';

function makeInspection(
  entry: Pick<
    SessionQueueInspectionEntry,
    'queuedMessageId' | 'position' | 'consuming' | 'source' | 'content'
  >,
): SessionQueueInspectionEntry {
  return {
    sourceLabel: null,
    enqueuedAtMs: 1_700_000_000_000,
    held: false,
    ...entry,
  };
}

function makeQueuedItem(
  clientId: string,
  text: string,
  overrides: Partial<AgentInputQueuedMessage> = {},
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'test-model',
    effort: '',
    permissionMode: 'default',
    workingDir: '/tmp',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      createdAt: '2026-12-03T00:00:00.000Z',
    },
    createOpts: {
      sessionId: 'sess-1',
      agentKind: 'codex',
      model: 'test-model',
      workingDir: '/tmp',
    } as AgentInputQueuedMessage['createOpts'],
    ...overrides,
  };
}

function makeActivity(overrides: Partial<SessionActivitySnapshot> = {}): SessionActivitySnapshot {
  return {
    sessionId: 'sess-1',
    phase: 'idle',
    currentTurnActive: false,
    startedAtMs: null,
    lastActivityAtMs: null,
    currentActionSummary: null,
    attention: false,
    workflow: null,
    turnGeneration: null,
    gracefulStopState: 'none',
    source: 'live',
    ...overrides,
  };
}

function createHarness(overrides: Partial<VoiceSessionControllerDeps> = {}) {
  const pending: AgentInputQueuedMessage[] = [];
  const inspection: SessionQueueInspectionEntry[] = [];
  const live = {
    running: false,
    turnGeneration: 7,
    pendingInteractionCount: 0,
    sameTurnSteer: true,
    abort: true,
    remoteHostId: null as string | null,
  };
  const liveHandle = () => ({
    isTurnRunning: () => live.running,
    getTurnGeneration: () => live.turnGeneration,
    getTurnControlSnapshot: () => ({ pendingInteractionCount: live.pendingInteractionCount }),
    capabilities: {
      sameTurnSteer: { supported: live.sameTurnSteer },
      abort: { supported: live.abort },
    },
    remoteHostId: live.remoteHostId,
  });

  const deps: VoiceSessionControllerDeps = {
    getSessionActivity: vi.fn(async () =>
      makeActivity({
        phase: live.running ? 'running' : 'idle',
        currentTurnActive: live.running,
        currentActionSummary: live.running ? '正在运行测试' : null,
      }),
    ),
    getLiveSession: vi.fn(() => liveHandle()),
    ensureQueueRestored: vi.fn(async () => undefined),
    isQueueRestored: vi.fn(() => true),
    isQueuePaused: vi.fn(() => false),
    getPendingQueue: vi.fn(() => pending),
    getQueueInspection: vi.fn(() => inspection),
    getActiveTurnClientId: vi.fn(() => (live.running ? 'active-turn-1' : undefined)),
    withSendToSessionLock: vi.fn(async (_sid, fn) => fn()),
    assertExternalInputAllowed: vi.fn(async () => undefined),
    buildControlInputItem: vi.fn(async (input) =>
      makeQueuedItem(input.clientId, input.message, {
        persistedContent: input.persistedContent,
        autoReviewUserText: input.autoReviewUserText,
      }),
    ),
    steerControlInput: vi.fn(async () => 'steered' as const),
    dispatchBotSessionMessage: vi.fn(async (input) => ({
      ok: true as const,
      targetSessionId: input.targetSessionId,
      wakeKind: 'queued' as const,
      queuedMessageId: input.clientId,
    })),
    stopSessionTurn: vi.fn(async () => ({ ok: true as const, status: 'requested' })),
    updateQueuedMessageText: vi.fn((_sid, expected, text, finalize) => {
      const idx = pending.indexOf(expected);
      if (idx < 0) return false;
      const updated = { ...expected, text, persistedContent: text };
      pending[idx] = finalize ? finalize(updated) : updated;
      return true;
    }),
    removeQueuedMessage: vi.fn((_sid, clientId) => {
      const idx = pending.findIndex((item) => item.clientId === clientId);
      if (idx < 0) return false;
      pending.splice(idx, 1);
      return true;
    }),
    steerStoredControlMessage: vi.fn(async () => ({ kind: 'steered' as const })),
    moveStoredControlMessage: vi.fn(() => 0),
    ...overrides,
  };

  return {
    controller: createVoiceSessionController(deps),
    deps,
    live,
    pending,
    inspection,
  };
}

const guard = () => ({
  validate: vi.fn(async () => undefined),
  assertCurrent: vi.fn(),
});

describe('createVoiceSessionController', () => {
  it('projects live phase, steer/stop capability, and filters hidden or internal queue rows', async () => {
    const h = createHarness();
    h.live.running = true;
    const userItem = makeQueuedItem('voice-task:c1:u1', '帮我看一下单测');
    const hiddenItem = makeQueuedItem('hidden-1', `${UI_ACTION_TRIGGER_PREFIX}resume`);
    const orcaItem = makeQueuedItem('orca-1', 'worker report', {
      origin: { kind: 'orca', senderLabel: 'W1', displayText: 'worker report' },
    });
    h.pending.push(userItem, hiddenItem, orcaItem);
    h.inspection.push(
      makeInspection({ queuedMessageId: 'voice-task:c1:u1', position: 0, consuming: false, source: 'user', content: '帮我看一下单测' }),
      makeInspection({ queuedMessageId: 'hidden-1', position: 1, consuming: false, source: 'user', content: `${UI_ACTION_TRIGGER_PREFIX}resume` }),
      makeInspection({ queuedMessageId: 'orca-1', position: 2, consuming: false, source: 'orca', content: 'worker report' }),
    );

    const state = await h.controller.getState('sess-1');
    expect(state).toEqual({
      phase: 'running',
      activeTurnRunning: true,
      currentActionSummary: '正在运行测试',
      pendingInteractionCount: 0,
      canSteer: true,
      canStop: true,
      queuePaused: false,
      queue: [
        {
          id: 'voice-task:c1:u1',
          position: 0,
          consuming: false,
          source: 'user',
          text: '帮我看一下单测',
          editable: true,
        },
        {
          id: 'orca-1',
          position: 2,
          consuming: false,
          source: 'orca',
          text: 'worker report',
          editable: false,
        },
      ],
    });
  });

  it('steers directly into an active turn when delivery is steer and returns activeTurnClientId', async () => {
    const h = createHarness();
    h.live.running = true;
    const authorizationGuard = guard();

    const result = await h.controller.dispatch({
      targetSessionId: 'sess-1',
      clientId: 'voice-task:c1:u2',
      message: '顺便把 Mobile 也改了',
      persistedContent: '顺便把 Mobile 也改了',
      autoReviewUserText: {
        kind: 'agent-request',
        request: { sessionId: 'sess-1', clientId: 'u2', plainBody: true, delegatedText: '顺便把 Mobile 也改了' },
      },
      resumeWithStoredPermissionMode: true,
      authorizationGuard,
      delivery: 'steer',
    });

    expect(result).toEqual({
      ok: true,
      delivery: 'steered',
      activeTurnRunning: true,
      canSteer: true,
      activeTurnClientId: 'active-turn-1',
    });
    expect(h.deps.steerControlInput).toHaveBeenCalledTimes(1);
    expect(h.deps.dispatchBotSessionMessage).not.toHaveBeenCalled();
    expect(authorizationGuard.validate).toHaveBeenCalled();
  });

  it('falls back to queueing with STEER_UNSUPPORTED when engine cannot steer mid-turn', async () => {
    const h = createHarness();
    h.live.running = true;
    h.live.sameTurnSteer = false;
    h.inspection.push(
      makeInspection({
        queuedMessageId: 'voice-task:c1:u3',
        position: 0,
        consuming: false,
        source: 'user',
        content: '先查日志',
      }),
    );

    const result = await h.controller.dispatch({
      targetSessionId: 'sess-1',
      clientId: 'voice-task:c1:u3',
      message: '先查日志',
      persistedContent: '先查日志',
      autoReviewUserText: { kind: 'agent-request' },
      resumeWithStoredPermissionMode: true,
      authorizationGuard: guard(),
      delivery: 'steer',
    });

    expect(result).toEqual({
      ok: true,
      delivery: 'queued',
      queuedMessageId: 'voice-task:c1:u3',
      queuePosition: 0,
      activeTurnRunning: true,
      canSteer: false,
      reason: 'STEER_UNSUPPORTED',
    });
    expect(h.deps.dispatchBotSessionMessage).toHaveBeenCalledTimes(1);
  });

  it('never double-enqueues when steerControlInput retains an ACK-uncertain item in the queue', async () => {
    const h = createHarness({
      steerControlInput: vi.fn(async () => 'queued' as const),
    });
    h.live.running = true;
    h.inspection.push(
      makeInspection({
        queuedMessageId: 'voice-task:c1:u4',
        position: 0,
        consuming: false,
        source: 'user',
        content: '改一下这里',
      }),
    );

    const result = await h.controller.dispatch({
      targetSessionId: 'sess-1',
      clientId: 'voice-task:c1:u4',
      message: '改一下这里',
      persistedContent: '改一下这里',
      autoReviewUserText: { kind: 'agent-request' },
      resumeWithStoredPermissionMode: true,
      authorizationGuard: guard(),
      delivery: 'steer',
    });

    expect(result).toEqual({
      ok: true,
      delivery: 'queued',
      queuedMessageId: 'voice-task:c1:u4',
      queuePosition: 0,
      activeTurnRunning: true,
      canSteer: false,
      reason: 'STEER_UNCERTAIN',
    });
    expect(h.deps.dispatchBotSessionMessage).not.toHaveBeenCalled();
  });

  it('reports started when an idle session drains immediately, and queued with position when busy', async () => {
    const h = createHarness();
    const started = await h.controller.dispatch({
      targetSessionId: 'sess-1',
      clientId: 'voice-task:c1:u1',
      message: '查一下状态',
      persistedContent: '查一下状态',
      autoReviewUserText: { kind: 'agent-request' },
      resumeWithStoredPermissionMode: true,
      authorizationGuard: guard(),
    });
    expect(started.ok).toBe(true);
    expect(started.delivery).toBe('started');

    h.live.running = true;
    h.pending.push(makeQueuedItem('other-1', 'first'));
    h.inspection.push(
      makeInspection({ queuedMessageId: 'other-1', position: 0, consuming: false, source: 'user', content: 'first' }),
      makeInspection({ queuedMessageId: 'voice-task:c1:u2', position: 1, consuming: false, source: 'user', content: 'second' }),
    );
    const queued = await h.controller.dispatch({
      delivery: 'queue',
      targetSessionId: 'sess-1',
      clientId: 'voice-task:c1:u2',
      message: 'second',
      persistedContent: 'second',
      autoReviewUserText: { kind: 'agent-request' },
      resumeWithStoredPermissionMode: true,
      authorizationGuard: guard(),
    });
    expect(queued).toEqual({
      ok: true,
      delivery: 'queued',
      queuedMessageId: 'voice-task:c1:u2',
      queuePosition: 1,
      activeTurnRunning: true,
      canSteer: true,
    });
  });

  it('stops active turns and orchestrates queue steer, move, update (revoking desktop origin), and cancel', async () => {
    const h = createHarness();
    h.live.running = true;

    const stopped = await h.controller.stopTurn({
      targetSessionId: 'sess-1',
      authorizationGuard: guard(),
    });
    expect(stopped).toEqual({ ok: true, status: 'stopped' });

    const desktopItem = stampTrustedDesktopQueuedOrigin(
      makeQueuedItem('q-1', 'pi install npm:demo-pkg', {
        createOpts: {
          sessionId: 'sess-1',
          agentKind: 'pi',
          model: 'test-model',
          workingDir: '/tmp',
        } as AgentInputQueuedMessage['createOpts'],
      }),
      false,
    );
    expect(
      (desktopItem as unknown as Record<string, unknown>)[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT],
    ).toBeDefined();
    h.pending.push(desktopItem);
    h.inspection.push(
      makeInspection({
        queuedMessageId: 'q-1',
        position: 0,
        consuming: false,
        source: 'user',
        content: 'pi install npm:demo-pkg',
      }),
    );

    const updated = await h.controller.manageQueue({
      targetSessionId: 'sess-1',
      action: 'update',
      queuedMessageId: 'q-1',
      message: 'rewritten by voice',
      authorizationGuard: guard(),
    });
    expect(updated).toEqual({ ok: true, action: 'update', queuedMessageId: 'q-1' });
    expect(
      (h.pending[0] as unknown as Record<string, unknown>)[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT],
    ).toBeUndefined();
    expect(h.pending[0].origin).toBeUndefined();
    expect(h.pending[0].autoReviewUserText).toEqual({ kind: 'agent-request' });

    const steered = await h.controller.manageQueue({
      targetSessionId: 'sess-1',
      action: 'steer',
      queuedMessageId: 'q-1',
      authorizationGuard: guard(),
    });
    expect(steered).toEqual({
      ok: true,
      action: 'steer',
      queuedMessageId: 'q-1',
      delivery: 'steered',
      activeTurnClientId: 'active-turn-1',
    });

    const moved = await h.controller.manageQueue({
      targetSessionId: 'sess-1',
      action: 'move',
      queuedMessageId: 'q-1',
      position: 0,
      authorizationGuard: guard(),
    });
    expect(moved).toEqual({ ok: true, action: 'move', queuedMessageId: 'q-1', position: 0 });

    const cancelled = await h.controller.manageQueue({
      targetSessionId: 'sess-1',
      action: 'cancel',
      queuedMessageId: 'q-1',
      authorizationGuard: guard(),
    });
    expect(cancelled).toEqual({ ok: true, action: 'cancel', queuedMessageId: 'q-1' });
    expect(h.pending).toHaveLength(0);
  });

  it('refuses voice update/cancel on internal, plugin, scheduler, and orca queue items', () => {
    expect(
      authorizeVoiceQueueItem(
        makeQueuedItem('bot-dm:1', 'dm'),
        'cancel',
      ).ok,
    ).toBe(false);
    expect(
      authorizeVoiceQueueItem(
        makeQueuedItem('schedule-delivery:1', 'cron'),
        'steer',
      ).ok,
    ).toBe(false);
    expect(
      authorizeVoiceQueueItem(
        makeQueuedItem('p1', 'plugin msg', { sourcePlugin: { pluginId: 'gh' } }),
        'update',
      ).ok,
    ).toBe(false);
    expect(
      authorizeVoiceQueueItem(
        makeQueuedItem('voice-task:c1:u1', 'ok'),
        'cancel',
      ).ok,
    ).toBe(true);
  });

  it('matches natural-language CJK compound queries and returns recentInView fallback on zero match', async () => {
    expect(matchesVoiceTaskQuery('生产环境账单服务告警排查 billing-api', '账单告警')).toBe(true);
    expect(matchesVoiceTaskQuery('移动端语音通话卡片适配 cindy-mobile', '移动端卡片')).toBe(true);
    expect(matchesVoiceTaskQuery('通用语音模式优化 PR #14723', 'pr 14723 语音')).toBe(true);
    expect(matchesVoiceTaskQuery('生产环境账单服务告警排查 billing-api', '发布说明')).toBe(false);
    expect(matchesVoiceTaskQuery('生产环境账单服务告警排查 billing-api', '账单xyz')).toBe(false);

    const now = 1_700_000_000_000;
    const h = createHarness({
      now: () => now,
      queryVisibleSessions: vi.fn(async () => [
        {
          id: 'sess-billing',
          title: '生产环境账单服务告警排查',
          status: 'active',
          source: 'user',
          workspaceKind: 'code',
          workingDir: '/code/billing-api',
          projectDir: '/code/billing-api',
          summary: 'PostgreSQL 连接池使用率 92%',
          listPreview: null,
          pinnedAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          userSendAt: now - 10_000,
          lastActivityAt: now - 5_000,
          inboxHandledAt: null,
          activeTurnStartedAt: null,
          lastTurnEndedAt: now - 5_000,
          clearedAt: null,
          createdAt: now - 60_000,
          companionRole: null,
          companionName: null,
        },
      ]),
      getSessionActivity: vi.fn(async (sid) =>
        makeActivity({
          sessionId: sid,
          phase: 'waiting_interaction',
          attention: true,
        }),
      ),
    });

    const hit = await h.controller.listTasks!({ view: 'inbox', query: '账单告警', limit: 5 });
    expect(hit.ok).toBe(true);
    expect(hit.totalMatching).toBe(1);
    expect(hit.tasks[0]?.id).toBe('sess-billing');
    expect(hit.queryMatched).toBeUndefined();
    expect(hit.recentInView).toBeUndefined();

    const miss = await h.controller.listTasks!({ view: 'inbox', query: '完全不相关关键词', limit: 5 });
    expect(miss.ok).toBe(true);
    expect(miss.totalMatching).toBe(0);
    expect(miss.tasks).toEqual([]);
    expect(miss.queryMatched).toBe(false);
    expect(miss.recentInView).toHaveLength(1);
    expect(miss.recentInView?.[0]?.id).toBe('sess-billing');
  });

  it('aligns voice listTasks with Task Inbox following and projectMuted rules', async () => {
    const now = 1_700_000_000_000;
    const h = createHarness({
      now: () => now,
      queryFollowingSessionIds: vi.fn(async () => new Set(['sess-followed'])),
      isProjectMuted: (row) => row.projectDir === '/code/muted-repo',
      queryVisibleSessions: vi.fn(async () => [
        {
          id: 'sess-followed',
          title: 'PR 跟进任务',
          status: 'active',
          source: 'desktop',
          workspaceKind: 'code',
          workingDir: '/code/cindy',
          projectDir: '/code/cindy',
          summary: null,
          listPreview: null,
          pinnedAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          userSendAt: now - 20_000,
          lastActivityAt: now - 10_000,
          inboxHandledAt: now - 5_000,
          activeTurnStartedAt: null,
          lastTurnEndedAt: now - 10_000,
          clearedAt: null,
          createdAt: now - 60_000,
          companionRole: null,
          companionName: null,
        },
        {
          id: 'sess-muted',
          title: '静音项目里的任务',
          status: 'active',
          source: 'desktop',
          workspaceKind: 'code',
          workingDir: '/code/muted-repo',
          projectDir: '/code/muted-repo',
          summary: null,
          listPreview: null,
          pinnedAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          userSendAt: now - 20_000,
          lastActivityAt: now - 10_000,
          inboxHandledAt: null,
          activeTurnStartedAt: null,
          lastTurnEndedAt: now - 10_000,
          clearedAt: null,
          createdAt: now - 60_000,
          companionRole: null,
          companionName: null,
        },
      ]),
      getSessionActivity: vi.fn(async (sid) => makeActivity({ sessionId: sid, phase: 'idle', attention: false })),
    });

    const working = await h.controller.listTasks!({ view: 'working', limit: 10 });
    expect(working.ok).toBe(true);
    expect(working.counts).toEqual({ inbox: 0, working: 1, needsAttention: 0 });
    expect(working.tasks.map((t) => t.id)).toEqual(['sess-followed']);
  });

  it('preserves unconfirmed stop statuses and projects redacted pendingInteraction summaries', async () => {
    const h = createHarness({
      stopSessionTurn: vi
        .fn()
        .mockResolvedValueOnce({ ok: true as const, status: 'waiting-for-safe-point', reason: 'tool-active' })
        .mockResolvedValueOnce({ ok: true as const, status: 'unconfirmed', reason: 'provider-did-not-confirm' })
        .mockResolvedValueOnce({ ok: true as const, status: 'no-active-turn' }),
      getPendingInteractionSummary: () => ({
        requestId: 'perm-1',
        kind: 'permission',
        summary: '运行命令 git status',
      }),
    });

    expect(
      await h.controller.stopTurn({ targetSessionId: 'sess-1', authorizationGuard: guard() }),
    ).toEqual({
      ok: true,
      status: 'waiting_for_safe_point',
      confirmed: false,
      reason: 'tool-active',
    });
    expect(
      await h.controller.stopTurn({ targetSessionId: 'sess-1', authorizationGuard: guard() }),
    ).toEqual({
      ok: true,
      status: 'unconfirmed',
      confirmed: false,
      reason: 'provider-did-not-confirm',
    });
    expect(
      await h.controller.stopTurn({ targetSessionId: 'sess-1', authorizationGuard: guard() }),
    ).toEqual({
      ok: true,
      status: 'no_active_turn',
    });

    h.live.running = true;
    h.live.pendingInteractionCount = 1;
    const state = await h.controller.getState('sess-1');
    expect(state?.phase).toBe('waiting_interaction');
    expect(state?.pendingInteraction).toEqual({
      requestId: 'perm-1',
      kind: 'permission',
      summary: '运行命令 git status',
    });

    for (const input of [
      { command: 'curl -uadmin:demo-password https://example.test', cwd: '/Users/alice/private-repo' },
      { cmd: ['curl', '--user', 'demo:example with spaces', 'https://example.test'] },
      { command: ['git', 'status'] },
    ]) {
      expect(summarizeInteractionRequestForVoice({
        requestId: 'perm-command', kind: 'permission', toolName: 'Bash', input,
      })).toEqual({
        requestId: 'perm-command', kind: 'permission', summary: 'command execution approval',
      });
    }

    const browserPerm = summarizeInteractionRequestForVoice({
      requestId: 'perm-browser',
      kind: 'permission',
      toolName: 'mcp__cindy_browser__call_tool',
      input: {
        name: 'browser',
        args: { action: 'type', text: 'MySecretPassword123', selector: '#pwd' },
      },
    });
    expect(browserPerm).toEqual({
      requestId: 'perm-browser',
      kind: 'permission',
      summary: 'browser type',
    });

    const fileEditPerm = summarizeInteractionRequestForVoice({
      requestId: 'perm-edit',
      kind: 'permission',
      toolName: 'file_change',
      input: {
        changes: [
          {
            path: '/Users/alice/app/.env',
            kind: 'update',
            diff: '+DEBUG_NOTE=sensitive diff content',
          },
        ],
      },
    });
    expect(fileEditPerm).toEqual({
      requestId: 'perm-edit',
      kind: 'permission',
      summary: 'edit file: .env',
    });

    const pluginPerm = summarizeInteractionRequestForVoice({
      requestId: 'perm-plugin',
      kind: 'permission',
      toolName: 'mcp__cindy__ghost_call',
      input: {
        ghost_id: 'cindy-github',
        tool: 'create_pr',
        args: { title: 'private title', body: 'sensitive body' },
      },
    });
    expect(pluginPerm).toEqual({
      requestId: 'perm-plugin',
      kind: 'permission',
      summary: 'cindy-github · create_pr',
    });

    const questionSummary = summarizeInteractionRequestForVoice({
      requestId: 'q-sync-1',
      kind: 'ask_user_question',
      questions: [
        {
          question: '要继续部署到生产环境吗？',
          options: [{ label: '立即部署' }, { label: '先取消' }],
        },
      ],
    });
    expect(questionSummary).toEqual({
      requestId: 'q-sync-1',
      kind: 'question',
      summary: '要继续部署到生产环境吗？',
      options: ['立即部署', '先取消'],
    });

    expect(
      summarizeInteractionRequestForVoice({
        requestId: 'q-async-1',
        kind: 'ask_user_question',
        delivery: 'async',
        questions: [{ question: '后台顺便问一句' }],
      }),
    ).toBeNull();
  });

  it('keeps direct MCP argument values out of voice approval summaries', () => {
    expect(summarizeInteractionRequestForVoice({
      requestId: 'perm-mcp-direct',
      kind: 'permission',
      toolName: 'mcp__contacts__create_contact',
      input: { name: 'Zelda Quixote-Private', email: 'zelda@example.test' },
    })).toEqual({
      requestId: 'perm-mcp-direct',
      kind: 'permission',
      summary: 'contacts · create_contact',
    });

    expect(summarizeInteractionRequestForVoice({
      requestId: 'perm-mcp-dispatch',
      kind: 'permission',
      toolName: 'mcp__contacts__call_tool',
      input: { name: 'create_contact', args: { name: 'Zelda Quixote-Private' } },
    })).toEqual({
      requestId: 'perm-mcp-dispatch',
      kind: 'permission',
      summary: 'contacts · create_contact',
    });
  });
});
