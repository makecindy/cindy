/**
 * 测试价值
 * - 生产入口与可观察结果：Desktop 与 Mobile 共用的伙伴任务分类与分桶模块（classifyPartnerTaskItem / classifyPartnerTaskList）。
 * - 规则依据：等待优先于报错；已归档、已暂缓任务不进入待处理/进行中/未读完成或侧栏嵌套任务；
 *   静音项目与静默自动化轮次与主 Inbox 口径一致；历史截断不丢弃活跃或未读任务。
 * - tier：unit（node）。
 */
import { describe, expect, it } from 'vitest';
import {
  classifyPartnerTaskItem,
  classifyPartnerTaskList,
  partnerSessionIdentityKey,
  type PartnerTaskSessionLike,
  type PartnerTaskSignals,
} from '../partnerWorkspaceTasks';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const BOT_DIR = '/Users/alice/.config/Cindy/owners/u1/bots/bot-1/workspace';

function makeSignals(overrides: Partial<PartnerTaskSignals> = {}): PartnerTaskSignals {
  return {
    hasPendingInteraction: false,
    hasError: false,
    isRunning: false,
    hasUnreadCompletion: false,
    ...overrides,
  };
}

function makeSession(overrides: Partial<PartnerTaskSessionLike> = {}): PartnerTaskSessionLike {
  return {
    id: 's1',
    status: 'active',
    deviceLinkDeviceId: 'mac-a',
    workingDir: BOT_DIR,
    projectDir: BOT_DIR,
    lastActivityAt: '2026-12-06T11:50:00Z',
    ...overrides,
  };
}

describe('partnerWorkspaceTasks', () => {
  it('prioritizes awaiting over error and running, and detects unstarted drafts as planned', () => {
    const awaitingAndError = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-both', interruptedTurnStartedAt: NOW - 1000 }),
        signals: makeSignals({ hasPendingInteraction: true, hasError: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(awaitingAndError.status).toBe('awaiting');
    expect(awaitingAndError.bucket).toBe('needsYou');
    expect(awaitingAndError.isSidebarTask).toBe(true);

    const autoContinue = classifyPartnerTaskItem(
      {
        session: makeSession({
          id: 's-auto',
          interruptedTurnStartedAt: NOW - 1000,
          autoContinuePending: true,
        }),
        signals: makeSignals(),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(autoContinue.status).toBe('running');
    expect(autoContinue.bucket).toBe('inProgress');
    expect(autoContinue.isSidebarTask).toBe(true);

    const draft = classifyPartnerTaskItem(
      {
        session: makeSession({
          id: 's-draft',
          lastActivityAt: null,
          userSendAt: null,
          lastTurnEndedAt: null,
          archivedAt: null,
          inboxHandledAt: null,
        }),
        signals: makeSignals(),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(draft.status).toBe('planned');
    expect(draft.bucket).toBe('planned');
    expect(draft.isSidebarTask).toBe(false);
  });

  it('keeps archived and snoozed tasks out of needsYou, inProgress, unreadDone, and sidebarTasks', () => {
    const summary = classifyPartnerTaskList(
      [
        {
          session: makeSession({
            id: 's-archived-err',
            status: 'archived',
            interruptedTurnStartedAt: NOW - 5000,
          }),
          signals: makeSignals({ hasError: true, hasUnreadCompletion: true }),
          activityAtMs: NOW - 1000,
        },
        {
          session: makeSession({
            id: 's-snoozed-wait',
            snoozedUntil: '2026-12-07T00:00:00Z',
            snoozedAt: '2026-12-06T11:00:00Z',
          }),
          signals: makeSignals({ hasPendingInteraction: true, hasUnreadCompletion: true }),
          activityAtMs: NOW - 500,
        },
        {
          session: makeSession({ id: 's-active-wait', orcaHasPendingQuestion: true }),
          signals: makeSignals(),
          activityAtMs: NOW,
        },
      ],
      NOW,
    );

    expect(summary.needsYou.map((item) => item.session.id)).toEqual(['s-active-wait']);
    expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual(['s-active-wait']);
    expect(summary.unreadDoneCount).toBe(0);
    expect(summary.done.map((item) => item.session.id)).toEqual(['s-snoozed-wait', 's-archived-err']);
  });

  it('respects projectMuted and quietRun Inbox signals identically to main Inbox', () => {
    const userProject = '/Users/alice/projects/app';
    const mutedIdle = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-muted', projectDir: userProject, workingDir: userProject }),
        signals: makeSignals({ projectMuted: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(mutedIdle.inboxSection).toBeNull();
    expect(mutedIdle.isSidebarTask).toBe(false);

    const quietWorking = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-quiet', projectDir: userProject, workingDir: userProject }),
        signals: makeSignals({ quietRun: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(quietWorking.inboxSection).toBe('working');
    expect(quietWorking.isSidebarTask).toBe(true);
  });

  it('truncates only settled history when historyLimit is set and formats composite keys', () => {
    const entries = [
      { session: makeSession({ id: 's-old-1' }), signals: makeSignals(), activityAtMs: NOW - 3000 },
      { session: makeSession({ id: 's-old-2' }), signals: makeSignals(), activityAtMs: NOW - 2000 },
      {
        session: makeSession({ id: 's-unread' }),
        signals: makeSignals({ hasUnreadCompletion: true }),
        activityAtMs: NOW - 4000,
      },
    ];
    const summary = classifyPartnerTaskList(entries, NOW, { historyLimit: 1 });
    expect(summary.done.map((item) => item.session.id)).toEqual(['s-unread', 's-old-2']);
    expect(summary.unreadDoneCount).toBe(1);
    expect(partnerSessionIdentityKey({ id: 's1', deviceLinkDeviceId: 'mac-a' })).toBe('mac-a:s1');
    expect(partnerSessionIdentityKey({ id: 's1' })).toBe(':s1');
  });
});
