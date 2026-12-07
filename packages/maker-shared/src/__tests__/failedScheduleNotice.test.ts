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
import type { RemoteScheduleRun } from '../scheduleTypes';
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
  it.each(['readOnly', 'tailError', 'interrupted', 'continuationPending', 'error', 'credentialWait', 'streaming', 'running'])(
    'yields to %s', (field) => {
      expect(shouldShowFailedScheduleNotice(visible)).toBe(true);
      expect(shouldShowFailedScheduleNotice({ ...visible, [field]: true })).toBe(false);
    });
  // Unit: after a normal turn finishes, busy flags clear and used to resurrect this banner.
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
  // Unit regression: when pre-send account failover recorded an auto-resume failure slightly
  // after userSendAt and the replacement turn then started and finished cleanly, both in-task
  // and inbox health views must treat the auto-resume failure as superseded without hiding
  // errored/crashed turns or persistent authorization/catalog failures.
  it('supersedes auto-resume failures after a strictly newer clean turn, not errored turns or auth/catalog failures', () => {
    const overloadRun = {
      runId: 'fail-1',
      firedAt: 100,
      finishedAt: 200,
      failureKind: 'execution' as const,
      errorMsg: 'scheduled task auto-resume failed: upstream 503',
    };
    // Strictly newer turn started after finishedAt and completed cleanly, even if userSendAt <= finishedAt.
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
    // Newer turn still running / interrupted (endedAt < startedAt) or ended with an error tail does not supersede.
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
    // Late turn-ended write for the failed turn itself (startedAt <= finishedAt) does not supersede.
    expect(isAutoResumeFailureSupersededBySession(overloadRun, {
      userSendAt: 170,
      activeTurnStartedAt: 150,
      lastTurnEndedAt: 210,
      hasErrorTail: false,
    })).toBe(false);
    // Persistent authorization / unconfirmed-catalog errors are not superseded by session activity alone.
    expect(isAutoResumeFailureSupersededBySession(
      { ...overloadRun, errorMsg: 'scheduled task auto-resume failed: TASK_ACTION_AUTHORIZATION_EXPIRED' },
      { userSendAt: 300, activeTurnStartedAt: 301, lastTurnEndedAt: 350, hasErrorTail: false },
    )).toBe(false);
    expect(isAutoResumeFailureSupersededBySession(
      { ...overloadRun, errorMsg: 'scheduled task auto-resume failed: [MODEL_CATALOG_UNCONFIRMED] unconfirmed' },
      { userSendAt: 300, activeTurnStartedAt: 301, lastTurnEndedAt: 350, hasErrorTail: false },
    )).toBe(false);
  });

  // Unit regression: direct scheduled execution failures (without the auto-resume prefix)
  // must also retire after a strictly newer clean turn on the bound session, while
  // persistent schedule blockers (quota pool limits, unavailable pinned models, plugin
  // refusals, precheck blocks) remain visible even after subsequent session turns.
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
      // Direct execution failures require a completed newer turn, not userSendAt alone.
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

  // Unit regression: an expired one-shot schedule has no future fire that could be blocked
  // by a route/model/precheck error, so once the bound session completes a strictly newer
  // clean turn the banner retires while active schedules keep surfacing persistent blockers.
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
    // Still shown before a newer clean turn completes, or if the newer turn is incomplete/errored.
    expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: expiredLatest, ...priorSession })).toBe(true);
    expect(shouldShowFailedScheduleNotice({
      ...visible,
      latestFailedRun: expiredLatest,
      activeTurnStartedAt: 205,
      lastTurnEndedAt: 200,
    })).toBe(true);
    expect(isScheduleFailureSupersededBySession(expiredLatest, { ...cleanSession, hasErrorTail: true })).toBe(false);
    // Retired once a strictly newer turn completes cleanly.
    expect(shouldShowFailedScheduleNotice({ ...visible, latestFailedRun: expiredLatest, ...cleanSession })).toBe(false);
    // Precheck failure on an expired schedule also retires after a clean turn.
    expect(isScheduleFailureSupersededBySession(
      { finishedAt: 200, failureKind: 'precheck', preRunBlocked: true, errorMsg: 'pre-run hook failed', scheduleStatus: 'expired' },
      cleanSession,
    )).toBe(true);
    // Active schedules keep surfacing persistent route/precheck blockers across clean turns.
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
  // Unit regression: a stored unconfirmed-model failure needs guidance before details
  // expand on both clients; a pre-run script quoting the code remains a precheck failure.
  it('explains an unconfirmed execution catalog without reclassifying prechecks', () => {
    const errorMsg = '[MODEL_CATALOG_UNCONFIRMED] Model list could not be confirmed';
    expect(scheduleFailureMessageKey({ ...run, errorMsg })).toBe('modelCatalogUnconfirmed');
    expect(scheduleFailureMessageKey({ ...run, errorMsg, failureKind: 'execution' })).toBe('modelCatalogUnconfirmed');
    expect(scheduleFailureMessageKey({ ...run, errorMsg, failureKind: 'precheck' })).toBe('precheck');
  });

  // Unit: a historical authorization failure used to expose only the generic banner.
  it('explains a host authorization failure without matching quoted script output', () => {
    const errorMsg = 'TASK_ACTION_AUTHORIZATION_EXPIRED';
    expect(scheduleFailureMessageKey({ ...run, errorMsg })).toBe('actionExpired');
    expect(scheduleFailureMessageKey({ ...run, errorMsg, nextFireAt: Date.now() + 60_000 })).toBe('actionScheduled');
    expect(scheduleFailureMessageKey({ ...run, errorMsg: 'scheduled task auto-resume failed: ' + errorMsg })).toBe('actionExpired');
    expect(scheduleFailureMessageKey({ ...run, errorMsg: 'script output: ' + errorMsg })).toBe('text');
  });

  // Unit: capacity/529 execution failures explain model overload without reclassifying prechecks or bare 529s.
  it('classifies execution model-overload failures without false positives', () => {
    for (const msg of [
      'Selected model is at capacity. Please try a different model.',
      'scheduled task auto-resume failed: Selected model is at capacity. Please try a different model.',
      'The engine is currently overloaded',
      'API Error: 529 overloaded_error',
      'HTTP 529',
      // Keep the existing status formats when whitespace is normalized for CodeQL #576.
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
  // Unit: a remote PR probe carried the DNS error in details only. Exercise
  // both a full mobile record and the sidebar projection with the same deadline.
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
  // A check blocked because its plugin was uninstalled used to show only the generic
  // "checks blocked" line; the stored diagnosis must reach the notice (mobile reads full runs).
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

  // Born-read transient precheck failures keep an active follow-up task in Inbox "Working"
  // while still surfacing the in-task notice until recovery.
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

  // Classify schedule failure reasons (including subscription quota limits with resetAtMs
  // and auto-resume wrapped envelopes) without letting precheck stderr hijack execution codes.
  it.each([
    [
      'account subscription limit with future reset',
      { failureKind: 'execution' as const, errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=2000000000000' },
      { category: 'subscription-limited', errorCode: 'SUBSCRIPTION_ACCOUNT_LIMITED', resetAtMs: 2000000000000 },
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
});
