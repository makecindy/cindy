import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import { describe, expect, it } from 'vitest';
import {
  AUTOMATIONS_PAGE_PATH,
  GITLAB_PLUGIN_SETTINGS_PATH,
  PROVIDERS_SETTINGS_PATH,
  STORAGE_SETTINGS_PATH,
  buildEnvironmentHealthAlerts,
  filterDismissedEnvironmentHealthAlerts,
  shouldDismissEnvironmentHealthAlertOnAction,
} from '../environmentHealth';
import { AUXILIARY_MODEL_SETTINGS_PATH } from '../../../../../shared/auxiliaryModelHealth';

describe('buildEnvironmentHealthAlerts', () => {
  it('returns empty alerts when healthy and ignores transient or recovered failures', () => {
    const alerts = buildEnvironmentHealthAlerts({
      providers: [
        {
          id: 'anthropic',
          name: 'Claude',
          connected: true,
          modelDiscoveryFailure: { kind: 'network' },
        },
        {
          id: 'openai',
          name: 'OpenAI',
          connected: true,
          suspended: true,
          openAiAccount: { reconnectRequired: true },
        },
      ],
      prAuth: {},
      auxiliaryHealth: { status: 'ok' },
      auxiliaryRoutes: [
        { status: 'isolated', switchedToBackup: true, model: 'gpt-5-mini' },
        { status: 'recovered', switchedToBackup: false, model: 'claude-haiku' },
      ],
      scheduleRuns: [
        {
          runId: 'r-rate',
          scheduleId: 's-1',
          scheduleName: 'PR Patrol',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'rate-limit',
          firedAt: 200,
        },
        {
          runId: 'r-old-fail',
          scheduleId: 's-2',
          scheduleName: 'Daily Digest',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          firedAt: 100,
        },
        {
          runId: 'r-later-ok',
          scheduleId: 's-2',
          scheduleName: 'Daily Digest',
          scheduleStatus: 'active',
          status: 'success',
          firedAt: 300,
        },
        {
          runId: 'r-paused',
          scheduleId: 's-3',
          scheduleName: 'Paused Job',
          scheduleStatus: 'paused',
          status: 'failed',
          failureKind: 'execution',
          firedAt: 400,
        },
        {
          runId: 'r-restarted',
          scheduleId: 's-4',
          scheduleName: 'PR #13855',
          scheduleStatus: 'active',
          status: 'interrupted',
          failureKind: 'execution',
          errorMsg: 'app restarted',
          firedAt: 500,
        },
        {
          runId: 'r-overload',
          scheduleId: 's-5',
          scheduleName: 'PR #14128',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: 'scheduled task auto-resume failed: Selected model is at capacity. Please try a different model.',
          firedAt: 600,
          finishedAt: 620,
        },
        {
          runId: 'r-overload-529',
          scheduleId: 's-6',
          scheduleName: 'PR #14094',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: 'scheduled task auto-resume failed: API Error: 529 {"type":"overloaded_error"}',
          firedAt: 610,
          finishedAt: 630,
        },
        {
          runId: 'r-overload-structured',
          scheduleId: 's-7',
          scheduleName: 'PR #81',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: '[UPSTREAM_OVERLOADED] Selected model is at capacity. Please try a different model.',
          firedAt: 620,
          finishedAt: 640,
        },
        {
          runId: 'r-overload-legacy-zh',
          scheduleId: 's-8',
          scheduleName: 'PR #602',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: '⚠️ 模型服务繁忙：上游暂时没有可用容量。请直接在这里重发这条消息重试，或在 Cindy 里换一个模型。（在桌面端点「重试」也能继续任务，但结果不会回到这条消息里。）',
          firedAt: 630,
          finishedAt: 650,
        },
        {
          runId: 'r-precheck-quiet-dns',
          scheduleId: 's-9',
          scheduleName: 'PR #99',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
          preRunTransientQuiet: true,
          prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac Studio', failures: 1, retryAt: 900 },
          errorMsg: 'pre-run hook failed: dns',
          firedAt: 640,
          finishedAt: 650,
        },
        {
          runId: 'r-precheck-quiet-json',
          scheduleId: 's-10',
          scheduleName: 'torchlight2 主线巡检',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
          preRunTransientQuiet: true,
          errorMsg: 'pre-run hook failed with exit code 1: main-scan failed (status 1): unexpected end of JSON input',
          firedAt: 650,
          finishedAt: 660,
        },
      ],
    });

    expect(alerts).toEqual([]);
  });

  it('excludes direct execution failures superseded by clean turns while keeping escalated prechecks and persistent blockers', () => {
    const alerts = buildEnvironmentHealthAlerts({
      scheduleRuns: [
        {
          runId: 'r-superseded-direct',
          scheduleId: 's-superseded-direct',
          scheduleName: 'PR #14284',
          scheduleStatus: 'active',
          sessionId: 'sess-clean-turn',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: 'upstream 503',
          firedAt: 100,
          finishedAt: 200,
        },
        {
          runId: 'r-pool-limited',
          scheduleId: 's-pool-limited',
          scheduleName: '模型目录补登记',
          scheduleStatus: 'active',
          sessionId: 'sess-clean-turn',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=1796320799000',
          firedAt: 100,
          finishedAt: 200,
        },
        {
          runId: 'r-escalated-dns',
          scheduleId: 's-escalated-dns',
          scheduleName: 'PR #200',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
          prCheckDiagnosis: { kind: 'dns', host: 'api.github.com', device: 'Mac Studio', failures: 48, retryAt: 900 },
          errorMsg: 'pre-run hook failed: dns',
          firedAt: 100,
          finishedAt: 200,
        },
      ],
      scheduleSessions: [
        {
          id: 'sess-clean-turn',
          userSendAt: 170,
          activeTurnStartedAt: 205,
          lastTurnEndedAt: 290,
          hasErrorTail: false,
        },
      ],
    });

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'automation-stalled',
      titleParams: { count: 2 },
      descriptionParams: { names: 'PR #200、模型目录补登记' },
    });
  });

  it('excludes superseded auto-resume failures after clean session progress while keeping precheck, error-tail, and auth blockers', () => {
    const alerts = buildEnvironmentHealthAlerts({
      scheduleRuns: [
        {
          runId: 'r-superseded-turn',
          scheduleId: 's-superseded-turn',
          scheduleName: 'PR #14139',
          scheduleStatus: 'active',
          sessionId: 'sess-clean-turn',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: 'scheduled task auto-resume failed: upstream 503',
          firedAt: 100,
          finishedAt: 200,
        },
        {
          runId: 'r-superseded-user',
          scheduleId: 's-superseded-user',
          scheduleName: 'PR #575',
          scheduleStatus: 'active',
          sessionId: 'sess-user-sent',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: 'scheduled task auto-resume failed: upstream 503',
          firedAt: 100,
          finishedAt: 200,
        },
        {
          runId: 'r-still-errored',
          scheduleId: 's-error-tail',
          scheduleName: 'PR #9001',
          scheduleStatus: 'active',
          sessionId: 'sess-error-tail',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: 'scheduled task auto-resume failed: upstream 503',
          firedAt: 100,
          finishedAt: 200,
        },
        {
          runId: 'r-auth-expired',
          scheduleId: 's-auth',
          scheduleName: 'PR #9002',
          scheduleStatus: 'active',
          sessionId: 'sess-clean-turn',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: 'scheduled task auto-resume failed: TASK_ACTION_AUTHORIZATION_EXPIRED',
          firedAt: 100,
          finishedAt: 200,
        },
        {
          runId: 'r-precheck-capacity',
          scheduleId: 's-precheck',
          scheduleName: 'Precheck Capacity Text',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
          errorMsg: 'Selected model is at capacity',
          firedAt: 100,
          finishedAt: 200,
        },
      ],
      scheduleSessions: [
        {
          id: 'sess-clean-turn',
          userSendAt: 170,
          activeTurnStartedAt: 203,
          lastTurnEndedAt: 290,
          hasErrorTail: false,
        },
        {
          id: 'sess-user-sent',
          userSendAt: 250,
          activeTurnStartedAt: 251,
          lastTurnEndedAt: 260,
          hasErrorTail: false,
        },
        {
          id: 'sess-error-tail',
          userSendAt: 170,
          activeTurnStartedAt: 203,
          lastTurnEndedAt: 290,
          hasErrorTail: true,
        },
      ],
    });

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      kind: 'automation-stalled',
      titleParams: { count: 3 },
      descriptionParams: { names: 'PR #9002、PR #9001 +1' },
    });
  });

  it('keeps an earlier real failure visible when a later run is only interrupted by app restart, and marks automation alerts dismiss-on-action', () => {
    const alerts = buildEnvironmentHealthAlerts({
      providers: [
        {
          id: 'openai',
          name: 'Codex',
          connected: true,
          openAiAccount: { reconnectRequired: true },
        },
      ],
      scheduleRuns: [
        {
          runId: 'r-real-fail',
          scheduleId: 's-1',
          scheduleName: 'PR Patrol',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          firedAt: 100,
        },
        {
          runId: 'r-restarted',
          scheduleId: 's-1',
          scheduleName: 'PR Patrol',
          scheduleStatus: 'active',
          status: 'interrupted',
          failureKind: 'execution',
          errorMsg: 'app restarted',
          firedAt: 200,
        },
      ],
    });

    const automationAlert = alerts.find((a) => a.kind === 'automation-stalled');
    const providerAlert = alerts.find((a) => a.kind === 'provider-auth');
    expect(automationAlert?.fingerprint).toBe('automation-stalled:s-1:r-real-fail');
    expect(automationAlert && shouldDismissEnvironmentHealthAlertOnAction(automationAlert)).toBe(true);
    expect(providerAlert && shouldDismissEnvironmentHealthAlertOnAction(providerAlert)).toBe(false);
  });

  it('does not fall back to an older failure once the latest run is read', () => {
    const previous = {
      runId: 'old-run',
      scheduleId: 'daily',
      scheduleName: 'Daily digest',
      scheduleStatus: 'active',
      status: 'failed',
      firedAt: 100,
    } as const;
    const latest = { ...previous, runId: 'latest-run', firedAt: 200 };
    const read = { ...latest, readAt: 210 };

    expect(buildEnvironmentHealthAlerts({ scheduleRuns: [previous, latest] })[0]?.fingerprint)
      .toBe('automation-stalled:daily:latest-run');
    expect(buildEnvironmentHealthAlerts({ scheduleRuns: [previous, read] })).toEqual([]);
  });

  it('shows only the new automation failure when an already-read run is still in the index', () => {
    const read = {
      runId: 'read-run',
      scheduleId: 'daily',
      scheduleName: 'Daily digest',
      scheduleStatus: 'active',
      status: 'failed',
      firedAt: 100,
      readAt: 120,
    } as const;
    const fresh = {
      runId: 'new-run',
      scheduleId: 'weekly',
      scheduleName: 'Weekly digest',
      scheduleStatus: 'active',
      status: 'failed',
      firedAt: 200,
    } as const;

    expect(buildEnvironmentHealthAlerts({ scheduleRuns: [read, fresh] })).toMatchObject([
      {
        fingerprint: 'automation-stalled:weekly:new-run',
        action: { type: 'resolve-automations-with-ai', failures: [{ runId: 'new-run' }] },
      },
    ]);
  });

  it('prioritizes provider auth errors ahead of warnings and maps one-click actions', () => {
    const alerts = buildEnvironmentHealthAlerts({
      providers: [
        {
          id: 'openai',
          name: 'Codex',
          connected: true,
          openAiAccount: { reconnectRequired: true },
        },
      ],
      prAuth: {
        github: { reason: 'gh-not-logged-in', affectedPrCount: 3 },
        gitlab: { reason: 'glab-not-logged-in', affectedPrCount: 1, host: 'gitlab.xd.com' },
      },
      auxiliaryHealth: {
        status: 'unavailable',
        kind: 'config',
        candidates: [{ ref: 'openai:gpt-5-mini', label: 'gpt-5-mini', issue: 'no_credential' }],
        since: 1_000,
      },
      scheduleRuns: [
        {
          runId: 'run-fail',
          scheduleId: 'sched-pr',
          scheduleName: 'PR 巡检',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'precheck',
          preRunBlocked: true,
          firedAt: 500,
          missingPlugin: { ghostId: 'cindy-github', name: 'GitHub', installed: false },
        },
      ],
    });

    expect(alerts.map((a) => [a.kind, a.severity])).toEqual([
      ['provider-auth', 'error'],
      ['github-auth', 'warning'],
      ['gitlab-auth', 'warning'],
      ['auxiliary-model', 'warning'],
      ['automation-stalled', 'warning'],
    ]);
    expect(alerts[0].action).toEqual({
      type: 'navigate',
      path: `${PROVIDERS_SETTINGS_PATH}&connect=openai`,
    });
    expect(alerts[1].action).toEqual({
      type: 'open-github-connect',
    });
    expect(alerts[2].action).toEqual({
      type: 'navigate',
      path: GITLAB_PLUGIN_SETTINGS_PATH,
    });
    expect(alerts[2].titleKey).toBe('ccAgent.sidebar.inbox.health.gitlabNotLoggedInTitle');
    expect(alerts[2].fingerprint).toBe('gitlab-auth:glab-not-logged-in:gitlab.xd.com');

    const moreAffected = buildEnvironmentHealthAlerts({
      prAuth: {
        gitlab: {
          reason: 'glab-not-logged-in',
          affectedPrCount: 4,
          host: 'gitlab.xd.com',
          hosts: ['gitlab.xd.com'],
        },
      },
    });
    expect(filterDismissedEnvironmentHealthAlerts(moreAffected, new Set([alerts[2].fingerprint]))).toEqual([]);

    const secondHostExpired = buildEnvironmentHealthAlerts({
      prAuth: {
        gitlab: {
          reason: 'glab-not-logged-in',
          affectedPrCount: 5,
          host: 'gitlab.xd.com',
          hosts: ['gitlab.xd.com', 'git.other.internal'],
        },
      },
    });
    expect(secondHostExpired[0].fingerprint).toBe(
      'gitlab-auth:glab-not-logged-in:git.other.internal,gitlab.xd.com',
    );
    expect(
      filterDismissedEnvironmentHealthAlerts(secondHostExpired, new Set([alerts[2].fingerprint])),
    ).toHaveLength(1);
    expect(alerts[3].action).toEqual({
      type: 'navigate',
      path: AUXILIARY_MODEL_SETTINGS_PATH,
    });
    expect(alerts[4].descriptionKey).toBe(
      'ccAgent.sidebar.inbox.health.automationMissingPluginDesc',
    );
    expect(alerts[4].actionLabelKey).toBe(
      'ccAgent.sidebar.inbox.health.actions.resolveWithAi',
    );
    expect(alerts[4].action).toMatchObject({
      type: 'resolve-automations-with-ai',
      failures: [
        expect.objectContaining({
          scheduleId: 'sched-pr',
          runId: 'run-fail',
          reasonCategory: 'missing-plugin',
        }),
      ],
    });
    expect(alerts[4].secondaryActionLabelKey).toBe(
      'ccAgent.sidebar.inbox.health.actions.inspectAutomation',
    );
    expect(alerts[4].secondaryAction).toEqual({
      type: 'navigate',
      path: '/cc-agent/scheduled?focus=sched-pr',
    });
  });

  it('aggregates multiple broken providers/automations and re-surfaces alerts when fingerprint changes', () => {
    const first = buildEnvironmentHealthAlerts({
      providers: [
        { id: 'anthropic', name: 'Claude', connected: true, modelDiscoveryFailure: { kind: 'unauthorized' } },
        { id: 'openai', name: 'Codex', connected: true, subscriptionAccount: { reconnectRequired: true } },
      ],
      scheduleRuns: [
        {
          runId: 'r1',
          scheduleId: 's1',
          scheduleName: '每日日报',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          firedAt: 100,
        },
        {
          runId: 'r2',
          scheduleId: 's2',
          scheduleName: '发布巡检',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'precheck',
          firedAt: 200,
        },
      ],
    });

    expect(first).toHaveLength(2);
    expect(first[0].action).toEqual({ type: 'navigate', path: PROVIDERS_SETTINGS_PATH });
    expect(first[1].action).toMatchObject({
      type: 'resolve-automations-with-ai',
      failures: [
        expect.objectContaining({ scheduleId: 's1', reasonCategory: 'execution' }),
        expect.objectContaining({ scheduleId: 's2', reasonCategory: 'precheck' }),
      ],
    });
    expect(first[1].secondaryAction).toEqual({ type: 'navigate', path: AUTOMATIONS_PAGE_PATH });
    expect(first[1].descriptionKey).toBe('ccAgent.sidebar.inbox.health.automationMultiMixedDesc');
    expect(first[1].reasonSegments).toEqual([
      { labelKey: 'ccAgent.sidebar.inbox.health.automationReasonSegment.execution', count: 1 },
      { labelKey: 'ccAgent.sidebar.inbox.health.automationReasonSegment.precheck', count: 1 },
    ]);

    const dismissed = new Set([first[0].fingerprint]);
    expect(filterDismissedEnvironmentHealthAlerts(first, dismissed).map((a) => a.kind)).toEqual([
      'automation-stalled',
    ]);

    const next = buildEnvironmentHealthAlerts({
      providers: [
        { id: 'anthropic', name: 'Claude', connected: true, modelDiscoveryFailure: { kind: 'unauthorized' } },
        { id: 'openai', name: 'Codex', connected: true, subscriptionAccount: { reconnectRequired: true } },
        { id: 'xai', name: 'xAI', connected: true, modelDiscoveryFailure: { kind: 'unauthorized' } },
      ],
    });
    expect(filterDismissedEnvironmentHealthAlerts(next, dismissed).map((a) => a.kind)).toEqual([
      'provider-auth',
    ]);
  });

  it('surfaces only paused worktree cleanups with reason-specific copy and aggregates multiple', () => {
    const ignored = buildEnvironmentHealthAlerts({
      worktreeRecycles: [
        { id: '1', generation: 'g1', name: 'retrying-wt', path: '/a', state: 'retrying', failures: 1, reason: 'failed' },
        { id: '2', generation: 'g2', name: 'waiting-wt', path: '/b', state: 'waiting', failures: 0, reason: 'in-use' },
        { id: '3', generation: 'g3', name: 'kept-wt', path: '/c', state: 'kept', failures: 0, reason: 'kept' },
      ],
    });
    expect(ignored).toEqual([]);

    const singleConflict = buildEnvironmentHealthAlerts({
      worktreeRecycles: [
        { id: 'a1', generation: 'g1', name: 'clever-turing', path: '/wt/a1', state: 'paused', failures: 1, reason: 'conflict' },
      ],
    });
    expect(singleConflict).toHaveLength(1);
    expect(singleConflict[0]).toMatchObject({
      kind: 'worktree-recycle',
      severity: 'warning',
      titleKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleSingleTitle',
      titleParams: { name: 'clever-turing' },
      descriptionKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleConflictDesc',
      actionLabelKey: 'settings.worktreeRecycle.retry',
      action: {
        type: 'control-worktree-recycle', control: 'retry',
        targets: [{ id: 'a1', generation: 'g1', name: 'clever-turing' }],
      },
      secondaryActionLabelKey: 'settings.worktreeRecycle.keep',
      secondaryAction: { type: 'control-worktree-recycle', control: 'keep' },
    });
    expect(shouldDismissEnvironmentHealthAlertOnAction(singleConflict[0])).toBe(false);

    const unverifiable = buildEnvironmentHealthAlerts({
      worktreeRecycles: [
        { id: 'a5', generation: 'g1', name: 'epic-turing', path: '/wt/a5', state: 'paused', failures: 1, reason: 'submodule' },
      ],
    });
    expect(unverifiable[0]).toMatchObject({
      descriptionKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleSubmoduleDesc',
      actionLabelKey: 'settings.worktreeRecycle.retry',
      action: { type: 'control-worktree-recycle', control: 'retry' },
      secondaryActionLabelKey: 'settings.worktreeRecycle.keep',
      secondaryAction: { type: 'control-worktree-recycle', control: 'keep' },
    });

    for (const [reason, description] of [
      ['submodule-dirty', 'worktreeRecycleSubmoduleDirtyDesc'],
      ['submodule-unpushed', 'worktreeRecycleSubmoduleUnpushedDesc'],
    ] as const) {
      const singleSubmodule = buildEnvironmentHealthAlerts({
        worktreeRecycles: [
          { id: 'a2', generation: 'g1', name: 'epic-turing', path: '/wt/a2', state: 'paused', failures: 1, reason },
        ],
      });
      expect(singleSubmodule).toHaveLength(1);
      expect(singleSubmodule[0]).toMatchObject({
        kind: 'worktree-recycle',
        descriptionKey: `ccAgent.sidebar.inbox.health.${description}`,
        actionLabelKey: 'settings.worktreeRecycle.keep',
        action: { type: 'control-worktree-recycle', control: 'keep' },
        secondaryActionLabelKey: 'settings.worktreeRecycle.delete',
        secondaryAction: {
          type: 'control-worktree-recycle', control: 'discard',
          targets: [{ id: 'a2', generation: 'g1', name: 'epic-turing' }],
        },
      });
    }

    const singleMissing = buildEnvironmentHealthAlerts({
      worktreeRecycles: [
        { id: 'a3', generation: 'g1', name: 'inspiring-cohen', path: '/wt/a3', state: 'paused', failures: 3, reason: 'missing' },
      ],
    });
    expect(singleMissing[0]).toMatchObject({
      kind: 'worktree-recycle',
      descriptionKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleMissingDesc',
      action: { type: 'control-worktree-recycle', control: 'keep' },
      secondaryAction: { type: 'control-worktree-recycle', control: 'retry' },
    });

    const singleLocked = buildEnvironmentHealthAlerts({
      worktreeRecycles: [
        { id: 'a4', generation: 'g1', name: 'thoughtful-euclid', path: '/wt/a4', state: 'paused', failures: 3, reason: 'locked' },
      ],
    });
    expect(singleLocked[0]).toMatchObject({
      kind: 'worktree-recycle',
      descriptionKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleLockedDesc',
    });

    const multi = buildEnvironmentHealthAlerts({
      worktreeRecycles: [
        { id: 'b2', generation: 'g2', name: 'brave-curie', path: '/wt/b2', state: 'paused', failures: 1, reason: 'identity' },
        { id: 'a1', generation: 'g1', name: 'clever-turing', path: '/wt/a1', state: 'paused', failures: 1, reason: 'conflict' },
      ],
    });
    expect(multi).toHaveLength(1);
    expect(multi[0]).toMatchObject({
      kind: 'worktree-recycle',
      titleKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleMultiTitle',
      titleParams: { count: 2 },
      descriptionKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleMultiDesc',
      descriptionParams: { names: 'clever-turing、brave-curie' },
      reasonSegments: [
        { labelKey: 'settings.worktreeRecycle.reason.conflict', count: 1 },
        { labelKey: 'settings.worktreeRecycle.reason.identity', count: 1 },
      ],
      actionLabelKey: 'settings.worktreeRecycle.retryAll',
      action: {
        type: 'control-worktree-recycle', control: 'retry',
        targets: [{ id: 'a1', generation: 'g1' }, { id: 'b2', generation: 'g2' }],
      },
      secondaryAction: { type: 'navigate', path: STORAGE_SETTINGS_PATH },
    });

    const multiSubmodule = buildEnvironmentHealthAlerts({
      worktreeRecycles: [
        { id: 'a1', generation: 'g1', name: 'clever-turing', path: '/wt/a1', state: 'paused', failures: 1, reason: 'submodule-dirty' },
        { id: 'b2', generation: 'g2', name: 'brave-curie', path: '/wt/b2', state: 'paused', failures: 1, reason: 'submodule-dirty' },
      ],
    });
    expect(multiSubmodule[0]).toMatchObject({
      reasonSegments: [{ labelKey: 'settings.worktreeRecycle.reason.submodule-dirty', count: 2 }],
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.keepAllWorktrees',
      action: { type: 'control-worktree-recycle', control: 'keep' },
      secondaryAction: { type: 'navigate', path: STORAGE_SETTINGS_PATH },
    });

    const dismissed = new Set([singleConflict[0].fingerprint]);
    expect(filterDismissedEnvironmentHealthAlerts(singleConflict, dismissed)).toEqual([]);
    expect(filterDismissedEnvironmentHealthAlerts(multi, dismissed)).toHaveLength(1);
  });

  it('keeps legacy subscription errors ambiguous in single alerts, groups, and AI context', () => {
    const legacyRun = {
      runId: 'r-legacy',
      scheduleId: 's-legacy',
      scheduleName: 'Legacy automation',
      scheduleStatus: 'active' as const,
      status: 'failed' as const,
      failureKind: 'execution' as const,
      errorMsg: 'The task subscription account requires login or quota reset',
      firedAt: 100,
    };
    const [single] = buildEnvironmentHealthAlerts({ scheduleRuns: [legacyRun] });
    expect(single).toMatchObject({
      descriptionKey: 'chat.subscriptionAccountError.legacy',
      action: { failures: [{ reasonCategory: 'subscription-ambiguous' }] },
    });

    const [mixed] = buildEnvironmentHealthAlerts({ scheduleRuns: [
      legacyRun,
      { ...legacyRun, runId: 'r-quota', scheduleId: 's-quota', errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] limited' },
    ] });
    expect(mixed).toMatchObject({
      titleKey: 'ccAgent.sidebar.inbox.health.automationMultiTitle',
      reasonSegments: expect.arrayContaining([
        { labelKey: 'ccAgent.sidebar.inbox.health.automationReasonSegment.subscriptionLimited', count: 1 },
      ]),
    });
  });

  it('surfaces uniform subscription quota causes with earliest reset time and single-item quota copy', () => {
    const now = 1_796_165_000_000;
    const earlierReset = 1_796_320_799_000;
    const laterReset = 1_796_490_000_000;

    const multiQuota = buildEnvironmentHealthAlerts({
      now,
      locale: 'en',
      scheduleRuns: [
        {
          runId: 'r-drift',
          scheduleId: '7fcbb72f',
          scheduleName: 'Drift Check',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: `[SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=${earlierReset}`,
          firedAt: now - 5_000,
        },
        {
          runId: 'r-pr',
          scheduleId: '854a6ea6',
          scheduleName: 'PR #9838',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: `[SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=${laterReset}`,
          firedAt: now - 3_000,
        },
        {
          runId: 'r-cat',
          scheduleId: 'd618d09d',
          scheduleName: 'Catalog Sync',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: `[SUBSCRIPTION_POOL_MODEL_LIMITED] limit\nresetAtMs=${earlierReset + 1000}`,
          firedAt: now - 1_000,
        },
      ],
    });

    expect(multiQuota).toHaveLength(1);
    expect(multiQuota[0]).toMatchObject({
      kind: 'automation-stalled',
      titleKey: 'ccAgent.sidebar.inbox.health.automationMultiSubscriptionLimitedTitle',
      titleParams: { count: 3 },
      descriptionKey: 'ccAgent.sidebar.inbox.health.automationMultiSubscriptionLimitedUntilDesc',
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi',
      secondaryActionLabelKey: 'ccAgent.sidebar.inbox.health.actions.viewAutomations',
      secondaryAction: { type: 'navigate', path: AUTOMATIONS_PAGE_PATH },
    });
    expect(multiQuota[0].descriptionParams?.names).toBe('Drift Check、PR #9838 +1');
    expect(typeof multiQuota[0].descriptionParams?.resetAt).toBe('string');

    const singleQuota = buildEnvironmentHealthAlerts({
      now,
      locale: 'en',
      scheduleRuns: [
        {
          runId: 'r-only',
          scheduleId: 's-only',
          scheduleName: 'PR #9838',
          scheduleStatus: 'active',
          status: 'failed',
          failureKind: 'execution',
          errorMsg: `[SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=${laterReset}`,
          firedAt: now - 1_000,
        },
      ],
    });
    expect(singleQuota).toHaveLength(1);
    expect(singleQuota[0].descriptionKey).toBe(
      'ccAgent.sidebar.inbox.health.automationSubscriptionLimitedUntilDesc',
    );
    expect(typeof singleQuota[0].descriptionParams?.resetAt).toBe('string');
  });
});

describe('automation failure cause copy', () => {
  const baseRun = {
    runId: 'r',
    scheduleId: 's',
    scheduleName: 'A',
    scheduleStatus: 'active' as const,
    status: 'failed' as const,
    failureKind: 'execution' as const,
    firedAt: 100,
  };
  const rebuildMsg = 'scheduled task auto-resume failed: schedule model switch requires rebuilding the session before dispatch (model "gpt-5"). The prompt was not sent. Use Run now to retry the automation.';

  it.each(['', 'scheduled task auto-resume failed: '])('retires a Codex denial alert after a clean session turn (%s)', prefix => {
    const scheduleRuns = [{ ...baseRun, sessionId: 'session', finishedAt: 200,
      errorMsg: prefix + CODEX_MODEL_ACCESS_DENIED_MESSAGE + ' (HTTP 403)' }];
    const progress = { id: 'session', activeTurnStartedAt: 220, lastTurnEndedAt: 230 };
    expect(buildEnvironmentHealthAlerts({ scheduleRuns, scheduleSessions: [{ ...progress, hasErrorTail: true }] }))
      .toMatchObject([{ descriptionKey: 'chat.errorBanner.modelAccessDenied' }]);
    expect(buildEnvironmentHealthAlerts({ scheduleRuns, scheduleSessions: [{ ...progress, hasErrorTail: false }] }))
      .toEqual([]);
  });

  it('separates Codex model access denial from unavailable routes in alerts and AI diagnosis', () => {
    const denied = { ...baseRun, scheduleId: 's1', errorMsg: CODEX_MODEL_ACCESS_DENIED_MESSAGE };
    const other = { ...baseRun, scheduleId: 's2', runId: 'b' };
    expect(buildEnvironmentHealthAlerts({ scheduleRuns: [denied] })[0]).toMatchObject({
      descriptionKey: 'chat.errorBanner.modelAccessDenied',
      action: { failures: [{ reasonCategory: 'model-access-denied' }] },
    });
    expect(buildEnvironmentHealthAlerts({ scheduleRuns: [denied,
      { ...other, errorMsg: CODEX_MODEL_ACCESS_DENIED_MESSAGE + ' (HTTP 403)' },
    ] })[0].titleKey).toBe('ccAgent.sidebar.inbox.health.automationMultiModelAccessDeniedTitle');
    expect(buildEnvironmentHealthAlerts({ scheduleRuns: [denied,
      { ...other, errorMsg: '[MODEL_SELECTION_UNAVAILABLE] Model not found' },
    ] })[0].reasonSegments).toEqual(expect.arrayContaining([
      { labelKey: 'ccAgent.sidebar.inbox.health.automationReasonSegment.modelAccessDenied', count: 1 },
      { labelKey: 'ccAgent.sidebar.inbox.health.automationReasonSegment.modelUnavailable', count: 1 },
    ]));
  });

  it('names a session rebuild and a plugin-engine refusal instead of a model outage', () => {
    const [rebuild] = buildEnvironmentHealthAlerts({
      scheduleRuns: [{ ...baseRun, scheduleId: 's1', errorMsg: rebuildMsg }],
    });
    expect(rebuild).toMatchObject({
      descriptionKey: 'ccAgent.sidebar.inbox.health.automationSessionRebuildDesc',
      action: { failures: [{ reasonCategory: 'session-rebuild' }] },
    });

    const [engine] = buildEnvironmentHealthAlerts({
      scheduleRuns: [{ ...baseRun, scheduleId: 's2', errorMsg: 'Scheduled tasks is not available for tasks running on a plugin engine.' }],
    });
    expect(engine).toMatchObject({
      descriptionKey: 'ccAgent.sidebar.inbox.health.automationPluginEngineDesc',
      action: { failures: [{ reasonCategory: 'plugin-engine' }] },
    });

    const [model] = buildEnvironmentHealthAlerts({
      scheduleRuns: [{ ...baseRun, scheduleId: 's3', errorMsg: 'schedule route unavailable: provider "openai" is disabled for model "gpt-5"' }],
    });
    expect(model).toMatchObject({
      descriptionKey: 'ccAgent.sidebar.inbox.health.automationModelUnavailableDesc',
      action: { failures: [{ reasonCategory: 'model-unavailable' }] },
    });
  });

  it('keeps every mixed cause so the breakdown adds up to the blocked count', () => {
    const scheduleRuns = [
      { ...baseRun, runId: 'a', scheduleId: 's1', errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] limited' },
      { ...baseRun, runId: 'b', scheduleId: 's2', failureKind: 'precheck' as const, preRunBlocked: true as const },
      { ...baseRun, runId: 'c', scheduleId: 's3', errorMsg: rebuildMsg },
      { ...baseRun, runId: 'd', scheduleId: 's4', errorMsg: 'Scheduled tasks is not available for tasks running on a plugin engine.' },
      { ...baseRun, runId: 'e', scheduleId: 's5', errorMsg: 'unexpected crash' },
    ];
    const [alert] = buildEnvironmentHealthAlerts({ scheduleRuns });
    expect(alert.titleParams).toEqual({ count: 5 });
    expect(alert.descriptionKey).toBe('ccAgent.sidebar.inbox.health.automationMultiMixedDesc');
    expect(alert.reasonSegments).toHaveLength(5);
    expect(alert.reasonSegments!.reduce((sum, segment) => sum + segment.count, 0)).toBe(5);
  });
});
