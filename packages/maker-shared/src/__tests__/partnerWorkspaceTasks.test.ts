/**
 * 测试价值
 * - 生产入口与可观察结果：Desktop 与 Mobile 共用的伙伴任务分类与分桶模块（classifyPartnerTaskItem / classifyPartnerTaskList）。
 * - 规则依据：严格复用原生收件箱 taskInboxSection 四桶（待处理 inbox / 进行中 working / 稍后处理 snoozed / 已处理 archived）；
 *   侧栏嵌套任务仅包含待处理与进行中两类；未归档项目任务留在待处理而非误判为已处理；
 *   伙伴自身工作区空闲任务落入已处理并退出侧栏；历史截断仅作用于已处理桶。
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
const USER_PROJECT = '/Users/alice/projects/app';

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
  it('aligns buckets 1:1 with Inbox (inbox / working / snoozed / archived) and keeps sidebarTasks strictly to inbox + working', () => {
    const awaitingAndError = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-both', interruptedTurnStartedAt: NOW - 1000 }),
        signals: makeSignals({ hasPendingInteraction: true, hasError: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(awaitingAndError.status).toBe('awaiting');
    expect(awaitingAndError.bucket).toBe('inbox');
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
    expect(autoContinue.bucket).toBe('working');
    expect(autoContinue.isSidebarTask).toBe(true);

    // Unarchived task in a regular user project stays in Inbox 待处理 (not 已处理) until archived.
    const unhandledProjectTask = classifyPartnerTaskItem(
      {
        session: makeSession({
          id: 's-proj-pending',
          projectDir: USER_PROJECT,
          workingDir: USER_PROJECT,
        }),
        signals: makeSignals({ hasUnreadCompletion: true }),
        activityAtMs: NOW - 500,
      },
      NOW,
    );
    expect(unhandledProjectTask.bucket).toBe('inbox');
    expect(unhandledProjectTask.status).toBe('pending');
    expect(unhandledProjectTask.unreadDone).toBe(true);
    expect(unhandledProjectTask.isSidebarTask).toBe(true);

    // Idle task in the partner's own workspace settles out of Inbox into archived (已处理).
    const idleBotOwnTask = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-own-idle' }),
        signals: makeSignals(),
        activityAtMs: NOW - 1000,
      },
      NOW,
    );
    expect(idleBotOwnTask.inboxSection).toBeNull();
    expect(idleBotOwnTask.bucket).toBe('archived');
    expect(idleBotOwnTask.status).toBe('done');
    expect(idleBotOwnTask.isSidebarTask).toBe(false);
  });

  it('places archived and snoozed tasks in their exact Inbox buckets and excludes them from sidebarTasks', () => {
    const summary = classifyPartnerTaskList(
      [
        {
          session: makeSession({
            id: 's-archived-err',
            status: 'archived',
            archivedAt: '2026-12-06T11:55:00Z',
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

    expect(summary.inbox.map((item) => item.session.id)).toEqual(['s-active-wait']);
    expect(summary.snoozed.map((item) => item.session.id)).toEqual(['s-snoozed-wait']);
    expect(summary.archived.map((item) => item.session.id)).toEqual(['s-archived-err']);
    expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual(['s-active-wait']);
    expect(summary.awaitingCount).toBe(1);
    expect(summary.errorCount).toBe(0);
    expect(summary.unreadDoneCount).toBe(0);
  });

  it('respects projectMuted and quietRun Inbox signals identically to main Inbox', () => {
    const mutedIdle = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-muted', projectDir: USER_PROJECT, workingDir: USER_PROJECT }),
        signals: makeSignals({ projectMuted: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(mutedIdle.inboxSection).toBeNull();
    expect(mutedIdle.bucket).toBe('archived');
    expect(mutedIdle.isSidebarTask).toBe(false);

    const quietWorking = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-quiet', projectDir: USER_PROJECT, workingDir: USER_PROJECT }),
        signals: makeSignals({ quietRun: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(quietWorking.inboxSection).toBe('working');
    expect(quietWorking.bucket).toBe('working');
    expect(quietWorking.isSidebarTask).toBe(true);
  });

  it('truncates only archived history when historyLimit is set and keeps all live inbox/working/snoozed tasks', () => {
    const entries = [
      { session: makeSession({ id: 's-old-1' }), signals: makeSignals(), activityAtMs: NOW - 3000 },
      { session: makeSession({ id: 's-old-2' }), signals: makeSignals(), activityAtMs: NOW - 2000 },
      {
        session: makeSession({ id: 's-proj-unread', projectDir: USER_PROJECT, workingDir: USER_PROJECT }),
        signals: makeSignals({ hasUnreadCompletion: true }),
        activityAtMs: NOW - 4000,
      },
    ];
    const summary = classifyPartnerTaskList(entries, NOW, { historyLimit: 1 });
    expect(summary.inbox.map((item) => item.session.id)).toEqual(['s-proj-unread']);
    expect(summary.archived.map((item) => item.session.id)).toEqual(['s-old-2']);
    expect(summary.unreadDoneCount).toBe(1);
    expect(partnerSessionIdentityKey({ id: 's1', deviceLinkDeviceId: 'mac-a' })).toBe('mac-a:s1');
    expect(partnerSessionIdentityKey({ id: 's1' })).toBe(':s1');
  });
});
