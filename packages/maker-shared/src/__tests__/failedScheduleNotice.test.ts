import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '../modelAccessError';
import { describe, expect, it } from 'vitest';
import {
  activeScheduleFailures,
  classifyScheduleFailureReason,
  compareFailedScheduleRuns,
  formatScheduledUpstreamOverloadError,
  isAutoResumeFailureSupersededBySession,
  isScheduleFailureSupersededBySession,
  isScheduleModelOverloaded,
  localizeScheduleSubscriptionError,
  scheduleFailureMessageKey,
  scheduleFailureMessageParams,
  shouldShowFailedScheduleNotice,
  summarizeRun,
} from '../scheduleModel';
import { taskInboxSection } from '../liveTaskPriority';
import { buildSessionScheduleIndex } from '../sessionList';
import type { RemoteSchedule, RemoteScheduleRun } from '../scheduleTypes';
const run = { runId: 'b', firedAt: 10 };
const visible = { latestFailedRun: run, readOnly: false, tailError: false, interrupted: false,
  continuationPending: false, error: false, credentialWait: false, streaming: false, running: false };
describe('historical schedule failure notice', () => {
  it('uses time then run identity, independently of read state', () => {
    expect(compareFailedScheduleRuns(run, { runId: 'a', firedAt: 10 })).toBeGreaterThan(0);
    expect(compareFailedScheduleRuns(run, { runId: 'z', firedAt: 9 })).toBeGreaterThan(0);
    const rows = [
      { id: 'a', status: 'failed', firedAt: 10, readAt: 11 },
      { id: 'b', status: 'interrupted', firedAt: 10, readAt: 11 },
      { id: 'c', status: 'success', firedAt: 12, readAt: 13 },
      { id: 'd', status: 'aborted', firedAt: 14 },
    ].map((r) => ({ ...r, sessionId: 's', scheduleId: 'schedule' })) as RemoteScheduleRun[];
    const info = buildSessionScheduleIndex([], new Map([['schedule', rows]])).get('s');
    expect(info?.latestFailedRun).toBeUndefined();
    expect(info?.hasUnreadFailedRun).toBe(false);
  });
  it('keeps quiet hook failures out of the task notice without treating them as recovery', () => {
    const base = { sessionId: 's', scheduleId: 'a', status: 'failed' as const, errorMsg: 'pre-run hook failed: gh: HTTP 504' };
    const quiet = { ...base, id: 'quiet', firedAt: 2, preRunHookResult: { decision: 'block', transientQuiet: true } };
    const info = buildSessionScheduleIndex([], new Map([['a', [quiet]]])).get('s');
    expect(info?.latestFailedRun).toBeUndefined();
    expect(info?.unreadCount).toBe(0);
    expect(info?.latestRunAt).toBe(2);
    const escalated = { ...base, id: 'escalated', firedAt: 1, readAt: 1, preRunHookResult: { decision: 'block' } };
    expect(buildSessionScheduleIndex([], new Map([['a', [quiet, escalated]]])).get('s')?.latestFailedRun?.runId)
      .toBe('escalated');
  });
  it('recovers only the same schedule, regardless of input order, and preserves new failures', () => {
    const rows: RemoteScheduleRun[] = [
      { id: 'old-a', scheduleId: 'a', status: 'failed', firedAt: 1 },
      { id: 'old-b', scheduleId: 'b', status: 'failed', firedAt: 2 },
      { id: 'success-b', scheduleId: 'b', status: 'success', firedAt: 3 },
      { id: 'new-b', scheduleId: 'b', status: 'failed', firedAt: 4 },
      { id: 'recovered-on-host', scheduleId: 'c', status: 'failed', firedAt: 5, failureRecovered: true },
    ];
    expect([...activeScheduleFailures(rows)]).toEqual(['old-a', 'new-b']);
    expect([...activeScheduleFailures([...rows].reverse())].sort()).toEqual(['new-b', 'old-a']);
  });
  it('only a healthy check recovers precheck failures and unbound agent restarts, not interrupted scripts or bound runs', () => {
    const rows: RemoteScheduleRun[] = [
      { id: 'execution', scheduleId: 'a', status: 'failed', firedAt: 1 },
      { id: 'check', scheduleId: 'a', status: 'failed', firedAt: 2, preRunHookResult: { decision: 'block' } },
      { id: 'pre-session-restart', scheduleId: 'a', status: 'interrupted', firedAt: 2, errorMsg: 'app restarted', costAttribution: 'unavailable' },
      { id: 'script-restart', scheduleId: 'a', status: 'interrupted', firedAt: 2, errorMsg: 'app restarted', costAttribution: 'zero' },
      { id: 'post-check-restart', scheduleId: 'a', status: 'interrupted', firedAt: 2, errorMsg: 'app restarted', costAttribution: 'unavailable', preRunHookResult: { decision: 'run' } },
      { id: 'in-session-restart', scheduleId: 'a', sessionId: 'sess-1', status: 'interrupted', firedAt: 2, errorMsg: 'app restarted' },
      { id: 'backoff', scheduleId: 'a', status: 'skipped', firedAt: 3 },
    ];
    expect([...activeScheduleFailures(rows)]).toEqual([
      'execution',
      'check',
      'pre-session-restart',
      'script-restart',
      'post-check-restart',
      'in-session-restart',
    ]);
    rows.push({ id: 'healthy', scheduleId: 'a', status: 'skipped', firedAt: 4,
      preRunHookResult: { decision: 'skip', checkSucceeded: true } });
    expect([...activeScheduleFailures(rows)]).toEqual(['execution', 'script-restart', 'post-check-restart', 'in-session-restart']);
  });
  it('uses the displayed classification to recover legacy and projected checks only', () => {
    const variants: Partial<RemoteScheduleRun>[] = [
      { errorMsg: 'pre-run hook blocked' },
      { errorMsg: 'pre-run hook blocked', preRunHookResult: {} },
      { errorMsg: 'pre-run hook blocked', preRunHookResult: { decision: 'skip' } },
      { failureKind: 'precheck' },
      { failureKind: 'rate-limit' },
    ];
    const rows: RemoteScheduleRun[] = variants.map((extra, i) => ({
      id: `legacy-${i}`, scheduleId: 'a', status: 'failed', firedAt: 1, ...extra,
    }));
    rows.push({ id: 'execution', scheduleId: 'a', status: 'failed', firedAt: 2, errorMsg: 'agent failed' },
      { id: 'projected-execution', scheduleId: 'a', status: 'failed', firedAt: 2,
        failureKind: 'execution', errorMsg: 'pre-run hook blocked' });
    expect(activeScheduleFailures(rows).size).toBe(7);
    rows.push({ id: 'healthy', scheduleId: 'a', status: 'skipped', firedAt: 3,
      preRunHookResult: { decision: 'skip', checkSucceeded: true } });
    expect([...activeScheduleFailures(rows)]).toEqual(['execution', 'projected-execution']);
  });
  it('recovers legacy plugin-gate and PR-lookup failures on matching healthy checks and tracks all failedScheduleIds per session', () => {
    const legacyRows: RemoteScheduleRun[] = [
      { id: 'plugin-stop', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 1, errorMsg: 'Stopped by plugin "Gate": quiet hours' },
      { id: 'plugin-down', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 2, errorMsg: 'Plugin "Gate" was unavailable or did not answer; handled by this task\'s failure setting' },
      { id: 'pr-lookup', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 3, errorMsg: 'PR status lookup is unavailable on this host' },
      { id: 'fallback-skip', scheduleId: 'a', sessionId: 's', status: 'skipped', firedAt: 4 },
      { id: 'exec-fail', scheduleId: 'b', sessionId: 's', status: 'failed', firedAt: 5, errorMsg: 'agent crashed' },
      { id: 'newer-ok', scheduleId: 'c', sessionId: 's', status: 'success', firedAt: 6, readAt: 6 },
    ];
    const before = buildSessionScheduleIndex([], new Map([
      ['a', legacyRows.filter((r) => r.scheduleId === 'a')],
      ['b', legacyRows.filter((r) => r.scheduleId === 'b')],
      ['c', legacyRows.filter((r) => r.scheduleId === 'c')],
    ])).get('s');
    expect(before?.scheduleId).toBe('c');
    expect(before?.failedScheduleIds).toEqual(['a', 'b']);

    const priorChecks = legacyRows.filter((r) => r.scheduleId === 'a');
    const healthy = (id: string, firedAt: number, checkSource?: 'plugin' | 'pr-status'): RemoteScheduleRun => ({
      id, scheduleId: 'a', sessionId: 's', status: 'skipped', firedAt,
      preRunHookResult: { decision: 'skip', checkSucceeded: true, checkSource },
    });
    const afterScript = [...priorChecks, healthy('healthy-script', 7)];
    expect(activeScheduleFailures(afterScript)).toEqual(new Set(['plugin-stop', 'plugin-down', 'pr-lookup']));
    const afterPlugin = [...afterScript, healthy('healthy-plugin', 8, 'plugin')];
    expect(activeScheduleFailures(afterPlugin)).toEqual(new Set(['pr-lookup']));
    const afterLookup = [...afterPlugin, healthy('healthy-pr', 9, 'pr-status')];
    expect(activeScheduleFailures(afterLookup)).toEqual(new Set());

    const afterAllRecovered = buildSessionScheduleIndex([], new Map([
      ['a', afterLookup],
      ['b', [...legacyRows.filter((r) => r.scheduleId === 'b'), {
        id: 'success-b', scheduleId: 'b', sessionId: 's', status: 'success', firedAt: 10, readAt: 10,
      }]],
      ['c', legacyRows.filter((r) => r.scheduleId === 'c')],
    ])).get('s');
    expect(afterAllRecovered?.failedScheduleIds).toBeUndefined();
    expect(afterAllRecovered?.latestFailedRun).toBeUndefined();
  });
  it('recovers legacy primary-host plugin-gate and PR-lookup failures that persisted the host-only verification result', () => {
    const hostOnly = { decision: 'run', automationHost: { hostOnly: true } };
    const rows: RemoteScheduleRun[] = [
      { id: 'host-plugin', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 1,
        errorMsg: 'Stopped by plugin "Gate": quiet hours', preRunHookResult: hostOnly },
      { id: 'host-pr', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 2,
        errorMsg: 'PR status lookup is unavailable on this host', preRunHookResult: hostOnly },
      { id: 'host-exec', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 3,
        errorMsg: 'agent crashed', preRunHookResult: hostOnly },
    ];
    const healthy = (id: string, firedAt: number, checkSource?: 'plugin' | 'pr-status'): RemoteScheduleRun => ({
      id, scheduleId: 'a', sessionId: 's', status: 'skipped', firedAt,
      preRunHookResult: { decision: 'skip', checkSucceeded: true, checkSource, automationHost: { hostOnly: true } },
    });
    const afterScript = [...rows, healthy('healthy-script', 4)];
    expect(activeScheduleFailures(afterScript)).toEqual(new Set(['host-plugin', 'host-pr', 'host-exec']));
    const afterPlugin = [...afterScript, healthy('healthy-plugin', 5, 'plugin')];
    expect(activeScheduleFailures(afterPlugin)).toEqual(new Set(['host-pr', 'host-exec']));
    const afterLookup = [...afterPlugin, healthy('healthy-pr', 6, 'pr-status')];
    expect(activeScheduleFailures(afterLookup)).toEqual(new Set(['host-exec']));
  });
  it('recovers an unbound interrupted app-restart row that persisted only the host-only verification result', () => {
    const hostOnly = { decision: 'run', automationHost: { hostOnly: true } };
    const rows: RemoteScheduleRun[] = [
      { id: 'host-restart', scheduleId: 'a', status: 'interrupted', firedAt: 1,
        errorMsg: 'app restarted', costAttribution: 'unavailable', preRunHookResult: hostOnly },
      { id: 'script-restart', scheduleId: 'a', status: 'interrupted', firedAt: 2,
        errorMsg: 'app restarted', costAttribution: 'unavailable', preRunHookResult: { decision: 'run' } },
      { id: 'post-check-restart', scheduleId: 'a', status: 'interrupted', firedAt: 3,
        errorMsg: 'app restarted', costAttribution: 'unavailable',
        preRunHookResult: { decision: 'run', checkSucceeded: true } },
    ];
    const healthy: RemoteScheduleRun = {
      id: 'healthy-script', scheduleId: 'a', status: 'skipped', firedAt: 4,
      preRunHookResult: { decision: 'skip', checkSucceeded: true, automationHost: { hostOnly: true } },
    };
    expect(activeScheduleFailures([...rows, healthy])).toEqual(new Set(['script-restart', 'post-check-restart']));
  });
  it.each(['readOnly', 'tailError', 'interrupted', 'continuationPending', 'error', 'credentialWait', 'streaming', 'running'])(
    'yields to %s', (field) => {
      expect(shouldShowFailedScheduleNotice(visible)).toBe(true);
      expect(shouldShowFailedScheduleNotice({ ...visible, [field]: true })).toBe(false);
    });
  it.each(['scheduled task auto-resume failed', 'scheduled task auto-resume failed: retry overloaded'])(
    'only retires %s after input newer than the terminal result', (errorMsg) => {
      const rows: RemoteScheduleRun[] = [{ id: 'failed', scheduleId: 'a', sessionId: 's',
        status: 'failed', firedAt: 10, finishedAt: 20, errorMsg }];
      const latestFailedRun = buildSessionScheduleIndex([], new Map([['a', rows]])).get('s')!.latestFailedRun!;
      const state = { ...visible, latestFailedRun, userSendAt: 21 };
      expect(shouldShowFailedScheduleNotice(state)).toBe(false);
      expect(shouldShowFailedScheduleNotice({ ...state, userSendAt: 20 })).toBe(true);
      expect(shouldShowFailedScheduleNotice({ ...state, latestFailedRun: { ...latestFailedRun, finishedAt: undefined } })).toBe(true);
      expect(shouldShowFailedScheduleNotice({ ...state, latestFailedRun: { ...latestFailedRun, errorMsg: 'pre-run hook failed' } })).toBe(true);
    });
  it('supersedes auto-resume failures after a strictly newer clean turn, not errored turns or auth/catalog failures', () => {
    const overloadRun = {
      runId: 'fail-1',
      firedAt: 100,
      finishedAt: 200,
      failureKind: 'execution' as const,
      errorMsg: 'scheduled task auto-resume failed: upstream 503',
    };
    expect(isAutoResumeFailureSupersededBySession(overloadRun, {
      userSendAt: 170,
      activeTurnStartedAt: 203,
      lastTurnEndedAt: 280,
      hasErrorTail: false,
    })).toBe(true);
    expect(shouldShowFailedScheduleNotice({
      ...visible,
      latestFailedRun: overloadRun,
      userSendAt: 170,
      activeTurnStartedAt: 203,
      lastTurnEndedAt: 280,
    })).toBe(false);
    expect(isAutoResumeFailureSupersededBySession(overloadRun, {
      userSendAt: 170,
      activeTurnStartedAt: 203,
      lastTurnEndedAt: 200,
      hasErrorTail: false,
    })).toBe(false);
    expect(isAutoResumeFailureSupersededBySession(overloadRun, {
      userSendAt: 170,
      activeTurnStartedAt: 203,
      lastTurnEndedAt: 280,
      hasErrorTail: true,
    })).toBe(false);
    expect(isAutoResumeFailureSupersededBySession(overloadRun, {
      userSendAt: 250,
      activeTurnStartedAt: 251,
      lastTurnEndedAt: 280,
      hasErrorTail: true,
    })).toBe(false);
    expect(isAutoResumeFailureSupersededBySession(overloadRun, {
      userSendAt: 170,
      activeTurnStartedAt: 150,
      lastTurnEndedAt: 210,
      hasErrorTail: false,
    })).toBe(false);
    expect(isAutoResumeFailureSupersededBySession(
      { ...overloadRun, errorMsg: 'scheduled task auto-resume failed: TASK_ACTION_AUTHORIZATION_EXPIRED' },
      { userSendAt: 300, activeTurnStartedAt: 301, lastTurnEndedAt: 350, hasErrorTail: false },
    )).toBe(false);
    expect(isAutoResumeFailureSupersededBySession(
      { ...overloadRun, errorMsg: 'scheduled task auto-resume failed: [MODEL_CATALOG_UNCONFIRMED] unconfirmed' },
      { userSendAt: 300, activeTurnStartedAt: 301, lastTurnEndedAt: 350, hasErrorTail: false },
    )).toBe(false);
  });

  it('supersedes direct non-persistent execution failures after a clean turn while keeping persistent blockers', () => {
    const cleanSession = {
      userSendAt: 170,
      activeTurnStartedAt: 205,
      lastTurnEndedAt: 290,
      hasErrorTail: false,
    };
    for (const errorMsg of [
      'upstream 503',
      formatScheduledUpstreamOverloadError('Selected model is at capacity.'),
      '⚠️ 模型服务繁忙：上游暂时没有可用容量。请直接在这里重发这条消息重试，或在 Cindy 里换一个模型。',
    ]) {
      const directRun = { runId: 'direct-1', firedAt: 100, finishedAt: 200, failureKind: 'execution' as const, errorMsg };
      expect(isScheduleFailureSupersededBySession(directRun, cleanSession)).toBe(true);
      expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: directRun, ...cleanSession })).toBe(false);
      expect(isScheduleFailureSupersededBySession(directRun, { userSendAt: 250, hasErrorTail: false })).toBe(false);
      expect(isScheduleFailureSupersededBySession(directRun, { ...cleanSession, hasErrorTail: true })).toBe(false);
    }

    for (const blocker of [
      { errorMsg: '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=1796320799000' },
      { errorMsg: '[MODEL_SELECTION_UNAVAILABLE] Scheduled model is unavailable' },
      { errorMsg: '[PLUGIN_ENGINE_RESUME_UNAVAILABLE] Plugin engine unavailable' },
      { errorMsg: 'Scheduled tasks is not available for tasks running on a plugin engine.' },
      { errorMsg: 'schedule route unavailable: provider "openai" is disabled for model "gpt-5" (explicit-source-disabled)' },
      { errorMsg: 'schedule remote route unavailable before dispatch: provider unavailable' },
      { errorMsg: 'scheduled task auto-resume failed: schedule route unavailable: the plugin engine route changed before dispatch' },
      { errorMsg: 'TASK_ACTION_AUTHORIZATION_EXPIRED' },
      { errorMsg: 'pre-run hook failed with exit code 1' },
      { errorMsg: 'upstream 503', preRunBlocked: true as const },
    ]) {
      expect(
        isScheduleFailureSupersededBySession(
          { finishedAt: 200, failureKind: 'execution', ...blocker },
          cleanSession,
        ),
      ).toBe(false);
    }
  });

  it('retires expired schedule route/precheck failures after a newer clean turn while keeping active ones visible', () => {
    const cleanSession = {
      userSendAt: 170,
      activeTurnStartedAt: 205,
      lastTurnEndedAt: 290,
      hasErrorTail: false,
    };
    const priorSession = {
      userSendAt: 80,
      activeTurnStartedAt: 85,
      lastTurnEndedAt: 95,
      hasErrorTail: false,
    };
    const routeFailureRun: RemoteScheduleRun = {
      id: 'expired-route-fail',
      scheduleId: 'one-shot',
      sessionId: 's',
      status: 'failed',
      firedAt: 100,
      finishedAt: 200,
      readAt: 201,
      errorMsg: 'schedule route unavailable: Antigravity 当前没有开放这个模型。请重新选择模型。',
    };
    const expiredLatest = buildSessionScheduleIndex(
      [{ id: 'one-shot', name: 'One-shot review', status: 'expired', targetSessionId: 's' }],
      new Map([['one-shot', [routeFailureRun]]]),
    ).get('s')!.latestFailedRun!;
    expect(expiredLatest.scheduleStatus).toBe('expired');
    expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: expiredLatest, ...priorSession })).toBe(true);
    expect(shouldShowFailedScheduleNotice({
      ...visible,
      latestFailedRun: expiredLatest,
      activeTurnStartedAt: 205,
      lastTurnEndedAt: 200,
    })).toBe(true);
    expect(isScheduleFailureSupersededBySession(expiredLatest, { ...cleanSession, hasErrorTail: true })).toBe(false);
    expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: expiredLatest, ...cleanSession })).toBe(false);
    expect(isScheduleFailureSupersededBySession(
      { finishedAt: 200, failureKind: 'precheck', preRunBlocked: true, errorMsg: 'pre-run hook failed', scheduleStatus: 'expired' },
      cleanSession,
    )).toBe(true);
    const activeLatest = buildSessionScheduleIndex(
      [{ id: 'one-shot', name: 'Recurring review', status: 'active', targetSessionId: 's' }],
      new Map([['one-shot', [routeFailureRun]]]),
    ).get('s')!.latestFailedRun!;
    expect(activeLatest.scheduleStatus).toBe('active');
    expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: activeLatest, ...cleanSession })).toBe(true);
  });
  it.each([
    { errorMsg: 'scheduled task auto-resume failed: upstream 503' },
    { errorMsg: 'scheduled task auto-resume failed: schedule route unavailable: provider disabled' },
    { errorMsg: 'scheduled task auto-resume failed: TASK_ACTION_AUTHORIZATION_EXPIRED' },
    { errorMsg: 'scheduled task auto-resume failed: pre-run hook failed', failureKind: 'precheck', preRunBlocked: true } as const,
  ])('keeps an expired failure visible until a newer turn finishes: $errorMsg', (failure) => {
    const latestFailedRun = { ...visible.latestFailedRun, ...failure, scheduleStatus: 'expired' as const, finishedAt: 200 };
    const queued = { ...visible, latestFailedRun, userSendAt: 210, lastTurnEndedAt: 180 };
    const started = { ...queued, activeTurnStartedAt: 220 };
    expect(shouldShowFailedScheduleNotice(queued)).toBe(true);
    expect(shouldShowFailedScheduleNotice(started)).toBe(true);
    const completed = { ...started, lastTurnEndedAt: 230 };
    expect(isScheduleFailureSupersededBySession(latestFailedRun, { ...completed, hasErrorTail: true })).toBe(false);
    expect(shouldShowFailedScheduleNotice(completed)).toBe(false);
  });
  it.each([
    ['Selected model is at capacity. Please try a different model.', true],
    ['scheduled task auto-resume failed: Selected model is at capacity. Please try a different model.', true],
    ['[UPSTREAM_OVERLOADED] Selected model is at capacity. Please try a different model.', true],
    ['scheduled task auto-resume failed: [UPSTREAM_OVERLOADED] Upstream model service is temporarily overloaded.', true],
    ['⚠️ 模型服务繁忙：上游暂时没有可用容量。请直接在这里重发这条消息重试，或在 Cindy 里换一个模型。', true],
    ['⚠️ 模型服務繁忙：上游暫時沒有可用容量。', true],
    ['⚠️ The model service is busy — the upstream has no capacity right now.', true],
    ['⚠️ モデルサービスが混雑しています。上流に空き容量がありません。', true],
    ['scheduled task auto-resume failed: The engine is currently overloaded', true],
    ['scheduled task auto-resume failed: API Error: 529 {"type":"overloaded_error"}', true],
    ['HTTP 529 Service Unavailable', true],
    ['PR #529 failed', false],
    ['pre-run hook failed: [UPSTREAM_OVERLOADED] capacity', false],
    ['pre-run hook failed: ⚠️ 模型服务繁忙：上游暂时没有可用容量。', false],
    ['pre-run hook failed: Selected model is at capacity', false],
    ['pre-run hook failed: HTTP 529', false],
    ['schedule route unavailable: model "currently overloaded" is disabled in settings (model-disabled)', false],
    ['Subscription provider was disconnected', false],
  ])('classifies model overload messages strictly: %s -> %s', (message, expected) => {
    expect(isScheduleModelOverloaded(message)).toBe(expected);
  });
  it.each([CODEX_MODEL_ACCESS_DENIED_MESSAGE, CODEX_MODEL_ACCESS_DENIED_MESSAGE + ' (HTTP 403)',
    'scheduled task auto-resume failed: ' + CODEX_MODEL_ACCESS_DENIED_MESSAGE,
  ])('keeps Codex model access denial distinct in schedule failures (%s)', errorMsg => {
    const failed = { ...run, failureKind: 'execution' as const, errorMsg };
    expect(classifyScheduleFailureReason(failed)).toEqual({
      category: 'model-access-denied', errorCode: 'MODEL_SELECTION_UNAVAILABLE',
    });
    expect(scheduleFailureMessageKey(failed)).toBe('modelAccessDenied');
    expect(scheduleFailureMessageKey({ ...run, errorMsg })).toBe('modelAccessDenied');
    expect(scheduleFailureMessageKey({ ...failed, failureKind: 'precheck' })).toBe('precheck');
    expect(classifyScheduleFailureReason({ ...failed, preRunBlocked: true }).category).toBe('precheck');
    const latestFailedRun = { ...failed, finishedAt: 200 };
    expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun })).toBe(true);
    expect(shouldShowFailedScheduleNotice({
      ...visible, latestFailedRun, activeTurnStartedAt: 220, lastTurnEndedAt: 230,
    })).toBe(false);
  });

  it('localizes Codex model access denial in mobile automation run details', () => {
    const summary = summarizeRun({
      id: 'r1', scheduleId: 's1', status: 'failed', firedAt: 10, errorMsg: CODEX_MODEL_ACCESS_DENIED_MESSAGE,
    }, 20, { translate: key => key });
    expect(summary.detail).toBe('session.tail.modelAccessDenied');
  });

  it('does not infer model access denial from status or model selection code alone', () => {
    for (const errorMsg of ['Forbidden (HTTP 403)', '[MODEL_SELECTION_UNAVAILABLE] Model not found']) {
      expect(classifyScheduleFailureReason({ errorMsg }).category).not.toBe('model-access-denied');
      expect(scheduleFailureMessageKey({ ...run, errorMsg })).toBe('text');
    }
  });

  it('explains an unconfirmed execution catalog without reclassifying prechecks', () => {
    const errorMsg = '[MODEL_CATALOG_UNCONFIRMED] Model list could not be confirmed';
    expect(scheduleFailureMessageKey({ ...run, errorMsg })).toBe('modelCatalogUnconfirmed');
    expect(scheduleFailureMessageKey({ ...run, errorMsg, failureKind: 'execution' })).toBe('modelCatalogUnconfirmed');
    expect(scheduleFailureMessageKey({ ...run, errorMsg, failureKind: 'precheck' })).toBe('precheck');
  });

  it('explains a host authorization failure without matching quoted script output', () => {
    const errorMsg = 'TASK_ACTION_AUTHORIZATION_EXPIRED';
    expect(scheduleFailureMessageKey({ ...run, errorMsg })).toBe('actionExpired');
    expect(scheduleFailureMessageKey({ ...run, errorMsg, nextFireAt: Date.now() + 60_000 })).toBe('actionScheduled');
    expect(scheduleFailureMessageKey({ ...run, errorMsg: 'scheduled task auto-resume failed: ' + errorMsg })).toBe('actionExpired');
    expect(scheduleFailureMessageKey({ ...run, errorMsg: 'script output: ' + errorMsg })).toBe('text');
  });

  it('classifies execution model-overload failures without false positives', () => {
    for (const msg of [
      'Selected model is at capacity. Please try a different model.',
      'scheduled task auto-resume failed: Selected model is at capacity. Please try a different model.',
      'The engine is currently overloaded',
      'API Error: 529 overloaded_error',
      'HTTP 529',
      'API\t Error:\n 529',
      'status\tcode \t=\n529',
      'statusCode529',
    ]) {
      expect(isScheduleModelOverloaded(msg)).toBe(true);
      expect(scheduleFailureMessageKey({ ...run, errorMsg: msg })).toBe('modelOverloaded');
      expect(scheduleFailureMessageKey({ ...run, errorMsg: msg, failureKind: 'execution' })).toBe('modelOverloaded');
      expect(scheduleFailureMessageKey({ ...run, errorMsg: msg, failureKind: 'precheck' })).toBe('precheck');
    }
    expect(isScheduleModelOverloaded('PR #529 failed')).toBe(false);
    expect(isScheduleModelOverloaded('APIError: 529')).toBe(false);
    expect(isScheduleModelOverloaded('status code: 5290')).toBe(false);
    expect(isScheduleModelOverloaded('pre-run hook failed: HTTP 529')).toBe(false);
    expect(scheduleFailureMessageKey({ ...run, errorMsg: 'PR #529 failed' })).toBe('text');
    const described = summarizeRun(
      {
        id: 'r1',
        scheduleId: 's1',
        status: 'failed',
        firedAt: 10,
        errorMsg: 'scheduled task auto-resume failed: Selected model is at capacity.',
      },
      20,
      { translate: (key) => key },
    );
    expect(described.detail).toBe('session.failedScheduleNotice.modelOverloaded');
  });
  it.each(['full', 'projection'])('presents the executing device and actual probe time from %s', (source) => {
    const diagnosis = { kind: 'dns', host: 'api.github.com', device: 'Build Mac', failures: 3, retryAt: 1_800_000 };
    const rows: RemoteScheduleRun[] = [{ id: 'failed', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 1,
      ...(source === 'full' ? { preRunHookResult: { decision: 'block', prCheckDiagnosis: diagnosis } }
        : { failureKind: 'precheck', prCheckDiagnosis: diagnosis }) }];
    const failed = buildSessionScheduleIndex([], new Map([['a', rows]])).get('s')!.latestFailedRun!;
    expect(scheduleFailureMessageKey(failed)).toBe('prCheck_dns');
    expect(scheduleFailureMessageParams(failed, 'en')).toEqual({ device: diagnosis.device, host: diagnosis.host,
      failures: 3, retry: new Date(diagnosis.retryAt).toLocaleString('en') });
  });
  it('requires a failed run', () => expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: null })).toBe(false));
  it.each([
    [{ ghostId: 'cindy-github', pluginId: 'p1', name: 'GitHub' }, 'pluginMissing'],
    [{ ghostId: 'cindy-github' }, 'pluginMissingUnnamed'],
    [{ ghostId: 'cindy-github', name: 'GitHub', installed: true }, 'pluginDisabled'],
    [{ name: 'no id' }, 'precheck'],
  ])('names the missing plugin of a blocked check: %j', (missingPlugin, key) => {
    const rows: RemoteScheduleRun[] = [{ id: 'blocked', scheduleId: 'a', sessionId: 's', status: 'failed', firedAt: 1,
      errorMsg: 'pre-run hook failed', preRunHookResult: { decision: 'block', missingPlugin } }];
    const failed = buildSessionScheduleIndex([], new Map([['a', rows]])).get('s')?.latestFailedRun;
    expect(failed && scheduleFailureMessageKey(failed)).toBe(key);
  });

  it('keeps born-read transient failures out of unread/pending while retaining latestFailedRun', () => {
    const diagnosis = { kind: 'rate-limit', device: 'Mac Studio', failures: 1, retryAt: 1_800_000 };
    const rows: RemoteScheduleRun[] = [{
      id: 'rl-1',
      scheduleId: 'a',
      sessionId: 's',
      status: 'failed',
      firedAt: 100,
      readAt: 101,
      failureKind: 'rate-limit',
      prCheckDiagnosis: diagnosis,
    }];
    const info = buildSessionScheduleIndex(
      [{ id: 'a', name: 'PR follow', status: 'active', targetSessionId: 's' }],
      new Map([['a', rows]]),
    ).get('s')!;
    expect(info.unreadRunIds).toEqual([]);
    expect(info.unreadCount).toBe(0);
    expect(info.hasUnreadFailedRun).toBe(false);
    expect(info.latestFailedRun && scheduleFailureMessageKey(info.latestFailedRun)).toBe('prCheck_rate-limit');
    expect(
      taskInboxSection(
        { status: 'active' },
        { waiting: info.hasUnreadFailedRun === true, unread: info.unreadCount > 0, running: false, following: info.hasActiveFollowUp === true },
        200,
      ),
    ).toBe('working');
  });

  it.each([
    [
      'account subscription limit with future reset',
      { failureKind: 'execution' as const, errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=2000000000000' },
      { category: 'subscription-limited', errorCode: 'SUBSCRIPTION_ACCOUNT_LIMITED', resetAtMs: 2000000000000 },
    ],
    [
      'plugin selection guidance preserves the previous pool recovery category',
      { failureKind: 'execution' as const, errorMsg: 'LAZY_CREATE_FAILED: [PLUGIN_ENGINE_POOL_UNAVAILABLE] cooling\nresetAtMs=2000000005000\nCause: Error: No subscription account is available' },
      { category: 'subscription-auth' },
    ],
    [
      'pool subscription limit wrapped by auto-resume',
      { failureKind: 'execution' as const, errorMsg: 'scheduled task auto-resume failed: [SUBSCRIPTION_POOL_MODEL_LIMITED] limit\nresetAtMs=2000000005000' },
      { category: 'subscription-limited', errorCode: 'SUBSCRIPTION_POOL_MODEL_LIMITED', resetAtMs: 2000000005000 },
    ],
    [
      'expired resetAtMs omitted',
      { failureKind: 'execution' as const, errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=100' },
      { category: 'subscription-limited', errorCode: 'SUBSCRIPTION_ACCOUNT_LIMITED' },
    ],
    [
      'legacy subscription error cannot distinguish sign-in from exhausted quota',
      { failureKind: 'execution' as const, errorMsg: 'scheduled task auto-resume failed: [IPC_ERROR] LAZY_CREATE_FAILED: The task subscription account requires login or quota reset' },
      { category: 'subscription-ambiguous' },
    ],
    [
      'subscription concurrency saturation is not quota exhaustion',
      { failureKind: 'execution' as const, errorMsg: '[SUBSCRIPTION_ACCOUNTS_FULL] all accounts are busy' },
      { category: 'execution', errorCode: 'SUBSCRIPTION_ACCOUNTS_FULL' },
    ],
    [
      'subscription sign-in required',
      { failureKind: 'execution' as const, errorMsg: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] re-auth' },
      { category: 'subscription-auth', errorCode: 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' },
    ],
    [
      'missing plugin precheck',
      { failureKind: 'precheck' as const, missingPlugin: { ghostId: 'cindy-github', name: 'GitHub' } },
      { category: 'missing-plugin' },
    ],
    [
      'pr check auth failure',
      { failureKind: 'precheck' as const, prCheckDiagnosis: { kind: 'auth' as const, device: 'Mac', failures: 1, retryAt: 5000 } },
      { category: 'pr-check-auth' },
    ],
    [
      'model selection unavailable',
      { failureKind: 'execution' as const, errorMsg: '[MODEL_SELECTION_UNAVAILABLE] removed' },
      { category: 'model-unavailable', errorCode: 'MODEL_SELECTION_UNAVAILABLE' },
    ],
    [
      'one-time session rebuild keeps its run-now advice',
      {
        failureKind: 'execution' as const,
        errorMsg: 'scheduled task auto-resume failed: schedule model switch requires rebuilding the session before dispatch (model "gpt-5"). The prompt was not sent. Use Run now to retry the automation.',
      },
      { category: 'session-rebuild' },
    ],
    [
      'plugin-engine refusal is not a model outage',
      { failureKind: 'execution' as const, errorMsg: 'Scheduled tasks is not available for tasks running on a plugin engine.' },
      { category: 'plugin-engine' },
    ],
    [
      'unavailable route with disabled provider stays model-unavailable',
      { failureKind: 'execution' as const, errorMsg: 'schedule route unavailable: provider "openai" is disabled for model "gpt-5" (explicit-source-disabled)' },
      { category: 'model-unavailable' },
    ],
    [
      'precheck stderr quoting subscription error stays precheck',
      { failureKind: 'precheck' as const, preRunBlocked: true as const, errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] quoted in script stderr' },
      { category: 'precheck' },
    ],
  ])('classifies failure cause upfront: %s', (_label, input, expected) => {
    expect(classifyScheduleFailureReason(input, 1_000_000)).toEqual(expected);
  });

  it.each(['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED'])('keeps subscription guidance for a Pi pool miss wrapped by auto-resume, IPC, and %s', code => {
    const miss = "Model 'chatgpt/gpt-6.3-astra' is unavailable in the current Pi catalog.";
    const errorMsg = `scheduled task auto-resume failed: [IPC_ERROR] ${code}: ${miss}`;
    const t = (key: string) => key;
    expect(classifyScheduleFailureReason({ errorMsg })).toEqual({ category: 'subscription-auth' });
    expect(localizeScheduleSubscriptionError({ errorMsg }, t)).toBe('chat.subscriptionAccountError.poolUnavailable');
    for (const other of [miss.replace('chatgpt/', 'xai/'), 'Upstream said: ' + miss, miss + ' More details']) {
      expect(classifyScheduleFailureReason({ errorMsg: other })).toEqual({ category: 'execution' });
      expect(localizeScheduleSubscriptionError({ errorMsg: other }, t)).toBeNull();
    }
  });

  it('localizes subscription errors on execution runs but ignores precheck output', () => {
    const t = (key: string, opts?: { resetAt: string }) =>
      opts?.resetAt ? `${key}:${opts.resetAt}` : key;
    const futureReset = Date.now() + 3_600_000;
    const localized = localizeScheduleSubscriptionError(
      {
        failureKind: 'execution',
        errorMsg: `scheduled task auto-resume failed: [SUBSCRIPTION_ACCOUNT_LIMITED] waiting\nresetAtMs=${futureReset}`,
      },
      t,
      'en',
    );
    expect(localized).toMatch(/^chat\.subscriptionAccountError\.limitedUntil:/);

    expect(
      localizeScheduleSubscriptionError(
        {
          failureKind: 'precheck',
          preRunBlocked: true,
          errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] stderr text',
        },
        t,
        'en',
      ),
    ).toBeNull();
  });

  it.each([
    ['single PR merged end', 'PR merged; follow-up ended: https://github.com/makecindy/cindy/pull/17412'],
    ['multi-PR merged end', 'All followed PRs merged; follow-up ended: https://github.com/makecindy/cindy/pull/1 https://github.com/makecindy/cindy/pull/2'],
  ])('clears prior precheck failures when %s finishes without recovering execution failures', (_label, endedText) => {
    const precheckFailure: RemoteScheduleRun = {
      id: 'precheck-fail',
      scheduleId: 'pr-follow',
      sessionId: 'sess-pr',
      status: 'failed',
      firedAt: 100,
      finishedAt: 101,
      errorMsg: 'pre-run hook failed: spawn /bin/sh ENOENT',
      preRunHookResult: { decision: 'block' },
    };
    const rateLimitFailure: RemoteScheduleRun = {
      id: 'rate-limit-fail',
      scheduleId: 'pr-follow',
      sessionId: 'sess-pr',
      status: 'failed',
      firedAt: 110,
      finishedAt: 111,
      preRunHookResult: { decision: 'block', stderr: 'GitHub API rate limit exceeded' },
    };
    const unboundRestart: RemoteScheduleRun = {
      id: 'pre-session-restart',
      scheduleId: 'pr-follow',
      status: 'interrupted',
      firedAt: 115,
      errorMsg: 'app restarted',
      costAttribution: 'unavailable',
    };
    const executionFailure: RemoteScheduleRun = {
      id: 'execution-fail',
      scheduleId: 'pr-follow',
      sessionId: 'sess-pr',
      status: 'failed',
      firedAt: 90,
      finishedAt: 95,
      errorMsg: '[MODEL_SELECTION_UNAVAILABLE] the saved model is no longer offered by its execution computer',
    };
    const spoofedHookSkip: RemoteScheduleRun = {
      id: 'spoofed-hook-skip',
      scheduleId: 'pr-follow',
      status: 'skipped',
      firedAt: 150,
      resultText: endedText,
      preRunHookResult: { decision: 'skip' },
    };
    const hostRefusalSkip: RemoteScheduleRun = {
      id: 'host-refusal-skip',
      scheduleId: 'pr-follow',
      status: 'skipped',
      firedAt: 160,
      resultText: endedText,
      preRunHookResult: { decision: 'skip', automationHost: { hostOnly: true } },
    };

    const onlyPrechecks = [precheckFailure, rateLimitFailure, unboundRestart, spoofedHookSkip, hostRefusalSkip];
    expect([...activeScheduleFailures(onlyPrechecks)]).toEqual([
      'precheck-fail',
      'rate-limit-fail',
      'pre-session-restart',
    ]);

    const endedRun: RemoteScheduleRun = {
      id: 'pr-ended',
      scheduleId: 'pr-follow',
      status: 'skipped',
      firedAt: 200,
      finishedAt: 201,
      resultText: endedText,
    };
    expect([...activeScheduleFailures([...onlyPrechecks, endedRun])]).toEqual([]);

    const verifiedHostOnlyEndedRun: RemoteScheduleRun = {
      id: 'pr-ended-host-only',
      scheduleId: 'pr-follow',
      status: 'skipped',
      firedAt: 200,
      finishedAt: 201,
      resultText: endedText,
      preRunHookResult: { decision: 'run', automationHost: { hostOnly: true } },
    };
    expect([...activeScheduleFailures([...onlyPrechecks, verifiedHostOnlyEndedRun])]).toEqual([]);

    const scheduleInfo = buildSessionScheduleIndex(
      [{ id: 'pr-follow', name: 'PR #17412', status: 'expired', targetSessionId: 'sess-pr' }],
      new Map([['pr-follow', [precheckFailure, rateLimitFailure, endedRun]]]),
    ).get('sess-pr');
    expect(scheduleInfo?.latestFailedRun).toBeUndefined();
    expect(scheduleInfo?.hasUnreadFailedRun).toBe(false);
    expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: scheduleInfo?.latestFailedRun ?? null })).toBe(false);

    expect([...activeScheduleFailures([executionFailure, precheckFailure, endedRun])]).toEqual(['execution-fail']);

    const manualAfterEnd: RemoteScheduleRun = {
      id: 'manual-fail-after-end',
      scheduleId: 'pr-follow',
      sessionId: 'sess-pr',
      status: 'failed',
      firedAt: 300,
      preRunHookResult: { decision: 'block' },
    };
    expect([...activeScheduleFailures([precheckFailure, endedRun, manualAfterEnd])]).toEqual(['manual-fail-after-end']);
  });
});

describe('a one-time run that missed its time', () => {
  const plannedAt = Date.parse('2026-12-29T15:05:00+08:00');
  const missedId = `once-missed-once-${plannedAt}`;
  const row = (patch: Partial<RemoteScheduleRun>) => ({
    id: missedId, scheduleId: 'once', sessionId: 's', status: 'failed', firedAt: plannedAt,
    finishedAt: plannedAt + 4 * 86_400_000, errorMsg: '[SCHEDULE_ONCE_MISSED] detail', ...patch,
  }) as RemoteScheduleRun;
  const schedules = [
    { id: 'once', name: 'Check numbers', status: 'expired' },
    { id: 'hourly', name: 'Hourly', status: 'active' },
  ] as unknown as RemoteSchedule[];
  const index = (...runs: RemoteScheduleRun[]) => buildSessionScheduleIndex(schedules, new Map([
    ['once', runs.filter((r) => r.scheduleId === 'once')],
    ['hourly', runs.filter((r) => r.scheduleId === 'hourly')],
  ])).get('s');
  const laterFailure = row({ id: 'later', scheduleId: 'hourly', firedAt: plannedAt + 86_400_000,
    finishedAt: plannedAt + 86_400_001, errorMsg: 'provider error' });

  it('names the missed automation, and a later failure or success in the task does not cover it', () => {
    for (const other of [laterFailure, { ...laterFailure, status: 'success' as const, errorMsg: undefined }]) {
      expect(index(row({}), other)?.latestFailedRun).toMatchObject({
        runId: missedId, scheduleId: 'once', scheduleName: 'Check numbers',
      });
    }
    expect(index(row({ status: 'skipped' }), laterFailure)?.latestFailedRun?.runId).toBe('later');
  });

  it('keeps asking after it was read, after new messages and next to another error, but not during a turn', () => {
    const latestFailedRun = index(row({ readAt: plannedAt + 5 * 86_400_000 }))?.latestFailedRun;
    const later = new Date(plannedAt + 6 * 86_400_000).toISOString();
    const state = { ...visible, latestFailedRun, userSendAt: later, activeTurnStartedAt: later, lastTurnEndedAt: later };
    expect(shouldShowFailedScheduleNotice(state)).toBe(true);
    expect(shouldShowFailedScheduleNotice({ ...state, tailError: true, error: true })).toBe(true);
    expect(isScheduleFailureSupersededBySession(latestFailedRun, { userSendAt: later, lastTurnEndedAt: later })).toBe(false);
    for (const busy of ['readOnly', 'continuationPending', 'streaming', 'running'] as const) {
      expect(shouldShowFailedScheduleNotice({ ...state, [busy]: true })).toBe(false);
    }
  });

  it('says which time was missed, never the later moment it was noticed', () => {
    const missed = index(row({}))!.latestFailedRun!;
    expect(scheduleFailureMessageKey(missed)).toBe('missedOnce');
    const { time } = scheduleFailureMessageParams(missed, 'en-US') as { time: string };
    expect(time).toBe(new Date(plannedAt).toLocaleString('en-US', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
    const summary = summarizeRun(row({ sessionId: undefined }), plannedAt + 5 * 86_400_000);
    expect(summary).toMatchObject({ title: '错过', canRestart: true });
    expect(summary.subtitle).not.toContain(' - ');
    expect(summary.detail).not.toContain('SCHEDULE_ONCE_MISSED');
    expect(summarizeRun(row({ sessionId: undefined, status: 'skipped' }), plannedAt).canRestart).toBe(false);
  });
});
