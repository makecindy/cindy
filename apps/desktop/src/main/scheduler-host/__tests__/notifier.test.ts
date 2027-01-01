import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import type { BrowserWindow } from 'electron';
import { ScheduleRemoteSourceError, type Schedule, type ScheduleRun } from '@cindy/maker-scheduler';
import type { FeishuIM } from '@cindy/im';

import { showDesktopSessionEvent } from '../../notificationService';
import { getMobileNotifyGeneration, sendMobileSessionNotify } from '../../device-link';
import { buildSessionNotifyPayload } from '../../device-link/mobileNotify';
import { DesktopNotifier } from '../notifier.desktop';
import { deliverForcedFailureNotification } from '../forcedFailureRun';
import { getResolvedMainLocale, setMainLocale, t } from '../../i18n.desktop';

vi.mock('../../notificationService', () => ({
  showDesktopSessionEvent: vi.fn(),
}));

vi.mock('../../device-link', () => ({
  getMobileNotifyGeneration: vi.fn(() => 7),
  sendMobileSessionNotify: vi.fn(() => true),
}));

const isSessionNotificationsMutedSync = vi.fn((_sessionId: string): boolean => false);
vi.mock('../../localDb/sessionFlagRegistry', () => ({
  isSessionNotificationsMutedSync: (sessionId: string) => isSessionNotificationsMutedSync(sessionId),
}));

const isSessionProjectMutedSync = vi.fn((_input: { workingDir?: string | null }): boolean => false);
vi.mock('../../projectNotificationMuteStore', () => ({
  isSessionProjectMutedSync: (input: { workingDir?: string | null }) => isSessionProjectMutedSync(input),
}));

const boundProject = { workingDir: '/worktree', projectDir: '/repo/bound' };
const getSessionRowSnapshot = vi.fn(async (_sessionId: string) => boundProject);
vi.mock('../../localDb/sessionDispatchSnapshot', () => ({
  getSessionRowSnapshot: (sessionId: string) => getSessionRowSnapshot(sessionId),
}));

const readScheduleNotificationTeammate = vi.fn(async (_target: unknown) => undefined as {
  teammateBotId: string;
  teammateAvatar?: { kind: 'preset' | 'symbol' | 'jpeg'; value: string };
} | undefined);
vi.mock('../../localDb/sessionNotificationPreview', () => ({
  readScheduleNotificationTeammate: (target: unknown) => readScheduleNotificationTeammate(target),
}));

const schedule = {
  id: 'schedule-1',
  name: '每日检查',
  notify: { desktop: true, feishu: false },
} as Schedule;

function run(status: ScheduleRun['status']): ScheduleRun {
  return {
    id: 'run-1',
    scheduleId: schedule.id,
    sessionId: 'session-1',
    firedAt: 1,
    finishedAt: 2,
    status,
  };
}

function createNotifier(opts?: {
  shouldSendFeishuOwnerNotification?: (schedule: Schedule) => Promise<boolean>;
  hasUnrecoveredMatchingFailure?: (run: ScheduleRun) => Promise<boolean>;
  sendFeishuSessionNotification?: (sessionId: string, text: string) => Promise<void>;
  sendMarkdownText?: ReturnType<typeof vi.fn>;
  shouldNotifyDesktop?: () => boolean;
  isRunAlertShownElsewhere?: () => boolean;
  publishMarkdown?: ReturnType<typeof vi.fn>;
}): {
  notifier: DesktopNotifier;
  sendMarkdownText: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  publishMarkdown: ReturnType<typeof vi.fn>;
} {
  const sendMarkdownText = opts?.sendMarkdownText ?? vi.fn(async () => ({ messageId: 'msg-1' }));
  const warn = vi.fn();
  const publishMarkdown = opts?.publishMarkdown ?? vi.fn(async () => undefined);
  const notifier = new DesktopNotifier({
    shouldSendFeishuOwnerNotification: opts?.shouldSendFeishuOwnerNotification,
    hasUnrecoveredMatchingFailure: opts?.hasUnrecoveredMatchingFailure,
    sendFeishuSessionNotification: opts?.sendFeishuSessionNotification,
    getMainWindow: () => null as BrowserWindow | null,
    feishuIm: {
      getOwnerOpenId: vi.fn(() => 'ou_owner'),
      sendMarkdownText,
    } as unknown as FeishuIM,
    logger: { warn },
    shouldNotifyDesktop: opts?.shouldNotifyDesktop ?? (() => true),
    isRunAlertShownElsewhere: opts?.isRunAlertShownElsewhere ?? (() => false),
    wecomGroupPublisher: { publishMarkdown },
  });
  return { notifier, sendMarkdownText, warn, publishMarkdown };
}

describe('DesktopNotifier desktop status mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isSessionNotificationsMutedSync.mockReset().mockReturnValue(false);
    isSessionProjectMutedSync.mockReset().mockReturnValue(false);
    readScheduleNotificationTeammate.mockReset().mockResolvedValue(undefined);
  });

  it('announces pending delivery as a completed run and retains its output', async () => {
    const { notifier } = createNotifier();
    await notifier.notify(schedule, { ...run('success'), groupNeedsConfirmation: true, resultText: 'fixture output' });
    const body = vi.mocked(showDesktopSessionEvent).mock.calls.at(-1)?.[1].body;
    expect(body).toBeTruthy();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'done', detail: body + '\n\nfixture output' }));
  });

  it.each([undefined, '/repo/old'])('绑定任务以当前项目判断免打扰，而非调度目录 %s', async (workingDir) => {
    isSessionProjectMutedSync.mockImplementation(input => input === boundProject);
    const { notifier, sendMarkdownText, publishMarkdown } = createNotifier();
    const projectSchedule = {
      ...schedule,
      targetSessionId: 'session-1',
      workingDir,
      notify: { desktop: true, feishu: true, wecomGroup: true },
    };

    await notifier.notify(projectSchedule, run('success'));
    expect(showDesktopSessionEvent).not.toHaveBeenCalled();
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(getSessionRowSnapshot).toHaveBeenCalledWith('session-1');
    expect(publishMarkdown).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    await notifier.notify(projectSchedule, { ...run('success'), completionNotificationRequested: true });
    expect(getSessionRowSnapshot).not.toHaveBeenCalled();
    expect(showDesktopSessionEvent).toHaveBeenCalledOnce();
    expect(sendMarkdownText).toHaveBeenCalledOnce();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'done' }));

    vi.clearAllMocks();
    await notifier.notify(projectSchedule, { ...run('failed'), errorMsg: '任务失败' });
    expect(getSessionRowSnapshot).not.toHaveBeenCalled();
    expect(showDesktopSessionEvent).toHaveBeenCalledWith(expect.any(Function), {
      sessionId: 'session-1',
      title: '每日检查',
      kind: 'error',
    });
    expect(sendMarkdownText).toHaveBeenCalledOnce();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', detail: '任务失败' }),
    );
  });

  it('无关联任务的运行按调度目录判断项目免打扰', async () => {
    isSessionProjectMutedSync.mockReturnValue(true);
    const { notifier, sendMarkdownText, publishMarkdown } = createNotifier();
    const projectSchedule = {
      ...schedule,
      workingDir: '/repo/muted',
      notify: { desktop: true, feishu: true, wecomGroup: true },
    } as Schedule;

    await notifier.notify(projectSchedule, { ...run('success'), sessionId: undefined });
    expect(getSessionRowSnapshot).not.toHaveBeenCalled();
    expect(isSessionProjectMutedSync).toHaveBeenCalledWith({ workingDir: '/repo/muted' });
    expect(showDesktopSessionEvent).not.toHaveBeenCalled();
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(publishMarkdown).toHaveBeenCalledTimes(1);
  });

  it('「消息免打扰」任务只断个人提醒，共享群通知照旧', async () => {
    isSessionNotificationsMutedSync.mockReturnValue(true);
    const { notifier, sendMarkdownText, publishMarkdown } = createNotifier();

    await notifier.notify(
      { ...schedule, notify: { desktop: true, feishu: true, wecomGroup: true } } as Schedule,
      run('success'),
    );

    expect(isSessionNotificationsMutedSync).toHaveBeenCalledWith('session-1');
    expect(showDesktopSessionEvent).not.toHaveBeenCalled();
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(publishMarkdown).toHaveBeenCalled();
  });

  it('localizes Codex model access denial in desktop, mobile and external notifications', async () => {
    const { notifier, publishMarkdown, sendMarkdownText } = createNotifier();
    await notifier.notify({ ...schedule, notify: { desktop: true, feishu: true, wecomGroup: true } }, {
      ...run('failed'), errorMsg: CODEX_MODEL_ACCESS_DENIED_MESSAGE + ' (HTTP 403)',
    });
    const message = t('chat.errorBanner.modelAccessDenied', getResolvedMainLocale());
    expect(showDesktopSessionEvent).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ body: message }));
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({ detail: message }));
    expect(publishMarkdown).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(sendMarkdownText.mock.calls[0][1]).toContain(message);
  });

  it('maps a successful run to done', async () => {
    const { notifier } = createNotifier();

    await notifier.notify(schedule, run('success'));

    expect(showDesktopSessionEvent).toHaveBeenCalledWith(expect.any(Function), {
      sessionId: 'session-1',
      title: '每日检查',
      kind: 'done',
    });
  });

  it.each(['failed', 'aborted', 'interrupted'] as const)(
    'maps an incomplete %s run to error',
    async (status) => {
      const { notifier } = createNotifier();

      await notifier.notify(schedule, run(status));

      expect(showDesktopSessionEvent).toHaveBeenCalledWith(expect.any(Function), {
        sessionId: 'session-1',
        title: '每日检查',
        kind: 'error',
      });
    },
  );

  it('does not show a scheduler toast when the shared desktop gate is closed', async () => {
    const { notifier } = createNotifier({ shouldNotifyDesktop: () => false });

    await notifier.notify(schedule, run('success'));

    expect(showDesktopSessionEvent).not.toHaveBeenCalled();
    expect(sendMobileSessionNotify).toHaveBeenCalledWith({
      sessionId: 'session-1',
      title: '每日检查',
      kind: 'done',
      generation: 7,
      eventId: 'schedule-run:run-1',
      attentionExempt: true,
      linkToTeammate: false,
    });
  });

  it('skips the mobile push when the run is not bound to a session', async () => {
    const { notifier } = createNotifier();

    await notifier.notify(schedule, { ...run('success'), sessionId: undefined });

    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  });

  it('lets Agent Island replace a desktop notification for a session-bound run', async () => {
    const { notifier } = createNotifier({ isRunAlertShownElsewhere: () => true });

    await notifier.notify(schedule, run('failed'));

    expect(showDesktopSessionEvent).not.toHaveBeenCalled();
  });

  it('keeps a desktop error notification when Agent Island cannot represent the failed run', async () => {
    const { notifier } = createNotifier({ isRunAlertShownElsewhere: () => true });

    await notifier.notify(schedule, { ...run('failed'), sessionId: undefined });

    expect(showDesktopSessionEvent).toHaveBeenCalledWith(expect.any(Function), {
      sessionId: '',
      title: '每日检查',
      kind: 'error',
    });
  });

  it.each(['success', 'aborted', 'interrupted'] as const)(
    'does not bypass Agent Island for a sessionless %s run',
    async (status) => {
      const { notifier } = createNotifier({ isRunAlertShownElsewhere: () => true });

      await notifier.notify(schedule, { ...run(status), sessionId: undefined });

      expect(showDesktopSessionEvent).not.toHaveBeenCalled();
    },
  );

  it('mobile 正文带运行结果摘要:成功用 resultText,失败用 errorMsg', async () => {
    const { notifier } = createNotifier();

    await notifier.notify(schedule, { ...run('success'), resultText: '巡检完成,无异常。' });
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'done', detail: '巡检完成,无异常。' }),
    );

    vi.mocked(sendMobileSessionNotify).mockClear();
    await notifier.notify(schedule, { ...run('failed'), errorMsg: '网络超时' });
    expect(sendMobileSessionNotify).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'error', detail: '网络超时' }),
    );
  });

  it('respects the per-schedule opt-out: desktop 与 feishu 全关时 mobile 也不发', async () => {
    const { notifier } = createNotifier();
    const mutedSchedule = {
      ...schedule,
      notify: { desktop: false, feishu: false },
    } as Schedule;

    await notifier.notify(mutedSchedule, run('success'));

    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
    expect(showDesktopSessionEvent).not.toHaveBeenCalled();
  });

  it('renders and sends a successful Feishu notification', async () => {
    const { notifier, sendMarkdownText } = createNotifier();
    const feishuSchedule = {
      ...schedule,
      notify: { desktop: false, feishu: true },
    } as Schedule;

    await notifier.notify(feishuSchedule, run('success'));

    expect(sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      expect.stringContaining('✅ **每日检查**'),
    );
  });

  it('swallows a Feishu send failure after logging it', async () => {
    const sendError = new Error('Feishu unavailable');
    const sendMarkdownText = vi.fn(async () => Promise.reject(sendError));
    const { notifier, warn } = createNotifier({ sendMarkdownText });
    const feishuSchedule = {
      ...schedule,
      notify: { desktop: false, feishu: true },
    } as Schedule;

    await expect(notifier.notify(feishuSchedule, run('failed'))).resolves.toBeUndefined();

    expect(sendMarkdownText).toHaveBeenCalledWith(
      'ou_owner',
      expect.stringContaining('❌ **每日检查**'),
    );
    expect(warn).toHaveBeenCalledWith('feishu notify failed', sendError);
  });

  it('sends a WeCom group notification and keeps failures non-fatal', async () => {
    const sendError = new Error('Webhook unavailable');
    const publishMarkdown = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(sendError);
    const { notifier, warn } = createNotifier({ publishMarkdown });
    const groupSchedule = {
      ...schedule,
      notify: { desktop: false, feishu: false, wecomGroup: true },
    } as Schedule;

    await notifier.notify(groupSchedule, { ...run('success'), resultText: '检查通过' });
    expect(publishMarkdown).toHaveBeenCalledWith(expect.stringContaining('检查通过'));
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();

    await expect(notifier.notify(groupSchedule, run('failed'))).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('WeCom group notify failed', sendError);
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  });

  it('keeps the name of the refusing source out of WeCom group notifications', async () => {
    const publishMarkdown = vi.fn().mockResolvedValue(undefined);
    const { notifier } = createNotifier({ publishMarkdown });
    const reason = '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] this provider is not allowed for remote use on this computer';

    await notifier.notify(
      { ...schedule, notify: { desktop: false, feishu: false, wecomGroup: true } } as Schedule,
      { ...run('failed'), errorMsg: new ScheduleRemoteSourceError(reason, 'Shared by Alex').message },
    );

    expect(publishMarkdown).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(publishMarkdown).not.toHaveBeenCalledWith(expect.stringContaining('Alex'));
  });

  it('does not expose local attachment references in WeCom group notifications', async () => {
    const { notifier, publishMarkdown } = createNotifier();
    const groupSchedule = {
      ...schedule,
      notify: { desktop: false, feishu: false, wecomGroup: true },
    } as Schedule;

    await notifier.notify(groupSchedule, {
      ...run('success'),
      resultText: [
        '检查完成',
        '[报告](xdt-file:///C:/private/report.txt)',
        '![截图](cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)',
      ].join('\n'),
    });

    const published = String(publishMarkdown.mock.calls[0]?.[0]);
    expect(published).toContain('检查完成');
    expect(published).not.toContain('xdt-file://');
    expect(published).not.toContain('cindy-media://');
    expect(published).not.toContain('C:/private/report.txt');
  });
});


describe('Feishu notification origin receipt', () => {
  it.each(['bound', 'unknown'] as const)('never substitutes an owner DM for %s channel output', async state => {
    const sendFeishuSessionNotification = vi.fn(async () => undefined);
    const { notifier, sendMarkdownText } = createNotifier({ sendFeishuSessionNotification,
      shouldSendFeishuOwnerNotification: async () => {
        if (state === 'unknown') throw new Error('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        return false;
      } });
    await notifier.notify({ ...schedule, targetSessionId: 'original', notify: { desktop: false, feishu: true } }, run('success'));
    expect(sendFeishuSessionNotification).not.toHaveBeenCalled();
    expect(sendMarkdownText).not.toHaveBeenCalled();
  });
  it('passes the original run session to the receipt writer', async () => {
    const sendFeishuSessionNotification = vi.fn(async () => undefined);
    const { notifier, sendMarkdownText } = createNotifier({ sendFeishuSessionNotification });
    await notifier.notify({ ...schedule, notify: { desktop: false, feishu: true } }, run('success'));
    expect(sendFeishuSessionNotification).toHaveBeenCalledWith('session-1', expect.any(String));
    expect(sendMarkdownText).not.toHaveBeenCalled();
  });

  it('does not resend a notification if receipt persistence fails', async () => {
    const sendFeishuSessionNotification = vi.fn(async () => { throw new Error('receipt write failed'); });
    const { notifier, sendMarkdownText, warn } = createNotifier({ sendFeishuSessionNotification });
    await notifier.notify({ ...schedule, notify: { desktop: false, feishu: true } }, run('success'));
    expect(sendFeishuSessionNotification).toHaveBeenCalledTimes(1);
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });
});


it('keeps repeated quiet failures in history without repeating personal or external notifications', async () => {
  vi.clearAllMocks();
  const { notifier, sendMarkdownText, publishMarkdown } = createNotifier({ hasUnrecoveredMatchingFailure: async () => true });
  await notifier.notify({ ...schedule, silentWhenIdle: true, notify: { desktop: true, feishu: true, wecomGroup: true } }, { ...run('failed'), errorMsg: 'check failed' });
  expect(showDesktopSessionEvent).not.toHaveBeenCalled();
  expect(sendMobileSessionNotify).not.toHaveBeenCalled();
  expect(sendMarkdownText).not.toHaveBeenCalled();
  expect(publishMarkdown).not.toHaveBeenCalled();
  await notifier.notify({ ...schedule, silentWhenIdle: false }, run('success'));
  expect(sendMobileSessionNotify).toHaveBeenCalledOnce();
});

it('still reports a failure if its dedup history cannot be read', async () => {
  vi.clearAllMocks();
  const { notifier } = createNotifier({ hasUnrecoveredMatchingFailure: async () => { throw new Error('unavailable'); } });
  await notifier.notify({ ...schedule, silentWhenIdle: true }, run('failed'));
  expect(sendMobileSessionNotify).toHaveBeenCalledOnce();
});


it.each(['failed', 'success'] as const)('does not notify a replacement account after a %s run lookup crosses logout', async status => {
  vi.clearAllMocks();
  vi.mocked(getMobileNotifyGeneration).mockReturnValueOnce(7).mockReturnValueOnce(8);
  const { notifier, sendMarkdownText } = createNotifier({ hasUnrecoveredMatchingFailure: async () => false });
  await notifier.notify({ ...schedule, silentWhenIdle: true, notify: { desktop: true, feishu: true } }, run(status));
  expect(showDesktopSessionEvent).not.toHaveBeenCalled();
  expect(sendMarkdownText).not.toHaveBeenCalled();
  expect(sendMobileSessionNotify).not.toHaveBeenCalled();
});

it('includes a localized subscription-limit failure reason in the desktop OS notification body', async () => {
  vi.clearAllMocks();
  const futureReset = Date.now() + 86_400_000;
  const { notifier } = createNotifier();
  await notifier.notify(
    { ...schedule, notify: { desktop: true, feishu: false } },
    {
      ...run('failed'),
      errorMsg: `[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=${futureReset}`,
    },
  );
  expect(showDesktopSessionEvent).toHaveBeenCalledWith(
    expect.any(Function),
    expect.objectContaining({
      title: schedule.name,
      kind: 'error',
      body: expect.any(String),
    }),
  );
  const payload = vi.mocked(showDesktopSessionEvent).mock.calls[0]?.[1];
  expect(payload?.body?.trim().length).toBeGreaterThan(0);
  expect(payload?.body).not.toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
});

it('names a plugin-engine refusal instead of a model outage in the desktop OS notification body', async () => {
  vi.clearAllMocks();
  const { notifier } = createNotifier();
  await notifier.notify(
    { ...schedule, notify: { desktop: true, feishu: false } },
    { ...run('failed'), errorMsg: 'Scheduled tasks is not available for tasks running on a plugin engine.' },
  );
  const payload = vi.mocked(showDesktopSessionEvent).mock.calls[0]?.[1];
  expect(payload?.body).toBe(
    t('ccAgent.sidebar.inbox.health.automationPluginEngineDesc', getResolvedMainLocale()),
  );
});

it('forwards companion identity and avatar for companion-owned schedule runs and skips after logout', async () => {
  vi.clearAllMocks();
  readScheduleNotificationTeammate.mockResolvedValueOnce({
    teammateBotId: 'bot-filo',
    teammateAvatar: { kind: 'preset', value: 'cindy' },
  });
  const { notifier } = createNotifier();
  await notifier.notify(
    {
      ...schedule,
      targetSessionId: 'target-1',
      workingDir: '/tmp/owners/o1/bots/bot-filo/workspace',
      groupDelivery: { groupId: 'g-1', botId: 'bot-filo' } as Schedule['groupDelivery'],
    },
    { ...run('success'), resultText: '日报已生成' },
  );
  expect(readScheduleNotificationTeammate).toHaveBeenCalledWith({
    sessionId: 'session-1',
    targetSessionId: 'target-1',
    workingDir: '/tmp/owners/o1/bots/bot-filo/workspace',
    botId: 'bot-filo',
  });
  expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: 'session-1',
    teammateBotId: 'bot-filo',
    teammateAvatar: { kind: 'preset', value: 'cindy' },
  }));

  const [push] = vi.mocked(sendMobileSessionNotify).mock.lastCall!;
  expect(buildSessionNotifyPayload({
    ...push,
    selfDeviceId: 'desktop-1',
    fallbackBody: '已完成',
  })).toMatchObject({
    deepLink: '/sessions/session-1?deviceId=desktop-1',
    sender: {
      avatar: { kind: 'preset', value: 'cindy' },
    },
  });

  vi.clearAllMocks();
  readScheduleNotificationTeammate.mockResolvedValueOnce({ teammateBotId: 'bot-filo' });
  vi.mocked(getMobileNotifyGeneration).mockReturnValueOnce(7).mockReturnValueOnce(7).mockReturnValueOnce(8);
  await notifier.notify(schedule, run('success'));
  expect(sendMobileSessionNotify).not.toHaveBeenCalled();
});

it('delivers auto-pause reason on desktop and bypasses project mute even when the run succeeded', async () => {
  vi.clearAllMocks();
  isSessionProjectMutedSync.mockReturnValue(true);
  const { notifier, sendMarkdownText } = createNotifier();
  const reason = 'Auto-paused after 2 consecutive runs blocked by unattended permission approval (Shell).';
  const projectSchedule = {
    ...schedule,
    workingDir: '/repo/muted',
    notify: { desktop: true, feishu: true },
  } as Schedule;

  await deliverForcedFailureNotification({
    schedule: projectSchedule,
    runId: 'run-2',
    errorMsg: reason,
    run: {
      ...run('success'),
      id: 'run-2',
      resultText: 'Could not run Shell.',
    },
    now: 3,
    autoPaused: true,
    notifier,
  });

  expect(showDesktopSessionEvent).toHaveBeenCalledWith(expect.any(Function), {
    sessionId: 'session-1',
    title: '每日检查',
    kind: 'done',
    body: reason,
  });
  expect(sendMarkdownText).toHaveBeenCalledOnce();
  expect(sendMobileSessionNotify).toHaveBeenCalledWith(expect.objectContaining({
    sessionId: 'session-1',
    eventId: 'schedule-run:run-2:auto-paused',
    detail: `Could not run Shell.\n\n${reason}`,
  }));
});

it('localizes the permission auto-pause reason and recovery steps in Chinese', async ({ onTestFinished }) => {
  vi.clearAllMocks();
  const locale = getResolvedMainLocale();
  setMainLocale('zh-CN');
  onTestFinished(() => setMainLocale(locale));
  const { notifier } = createNotifier();
  await deliverForcedFailureNotification({
    schedule,
    runId: 'run-1',
    run: run('success'),
    now: 3,
    autoPaused: true,
    permissionBlocks: { count: 2, tools: ['Shell'] },
    errorMsg: 'Auto-paused after 2 consecutive runs blocked by unattended permission approval (Shell). Switch the task to Auto-review or approve the tool, then resume the schedule.',
    notifier,
  });
  expect(showDesktopSessionEvent).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({
    body: '连续 2 次运行时无人批准工具权限 (Shell)，任务已自动暂停。请切换到“自动审批”或批准工具权限，然后恢复任务。',
  }));
});
