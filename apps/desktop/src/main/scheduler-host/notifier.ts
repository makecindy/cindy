import type { NotifySender } from '@cindy/device-link';
import {
  shouldNotifyCindyOnSuccess,
  type Logger,
  type Notifier,
  type Schedule,
  type ScheduleRun,
} from '@cindy/maker-scheduler';
import { stripXdtFileLinks, stripXdtImageLinks, type FeishuIM } from '@cindy/im';

import { imText } from '../im/shared/imText';
import { stripTrailingPathSeparators } from '../../shared/pathText';
import type { WecomGroupNotificationPublisher } from '../wecomGroupNotification';

export interface ScheduleNotifierDeps {
  shouldSendFeishuOwnerNotification?: (schedule: Schedule) => Promise<boolean>;
  hasUnrecoveredMatchingFailure?: (run: ScheduleRun) => Promise<boolean>;
  feishuIm: FeishuIM;
  logger: Logger;
  sendFeishuSessionNotification?: (sessionId: string, text: string) => Promise<void>;
  shouldNotifyDesktop: () => boolean;
  shouldNotifyCindyOnCompletion?: () => boolean;
  isRunExplicitlyReported?: (runId: string) => boolean;
  isRunAlertShownElsewhere: (run: ScheduleRun) => boolean;
  wecomGroupPublisher?: WecomGroupNotificationPublisher;
}

export interface ScheduleNotifierRuntime {
  getMobileNotifyGeneration(): number;
  isSessionNotificationsMutedSync(sessionId: string): boolean;
  isRunProjectMuted?(target: { sessionId?: string; workingDir?: string }): Promise<boolean>;
  resolveMobileTeammate?(target: {
    sessionId?: string;
    targetSessionId?: string;
    workingDir?: string;
    botId?: string;
  }): Promise<{ teammateBotId: string; teammateAvatar?: NotifySender['avatar'] } | undefined>;
  showSessionNotification(payload: { sessionId: string; title: string; kind: 'done' | 'error'; body?: string }): void;
  formatFailureNotificationBody?: (run: ScheduleRun) => string | undefined;
  sendMobileSessionNotify(payload: {
    sessionId: string; title: string; kind: 'done' | 'error'; generation: number; detail?: string;
    eventId: string; attentionExempt: true; teammateBotId?: string; teammateAvatar?: NotifySender['avatar'];
    linkToTeammate: false;
  }): void;
}

export class ScheduleNotifier implements Notifier {
  constructor(private readonly deps: ScheduleNotifierDeps, private readonly runtime: ScheduleNotifierRuntime) {}

  async notify(schedule: Schedule, run: ScheduleRun): Promise<void> {
    const generation = this.runtime.getMobileNotifyGeneration();
    if (schedule.silentWhenIdle && run.status === 'failed') {
      try {
        if (await this.deps.hasUnrecoveredMatchingFailure?.(run)) return;
      } catch (error) {
        this.deps.logger.warn?.('scheduler failure dedup lookup failed', error);
      }
    }
    const mutedByProject =
      run.status === 'success' &&
      run.completionNotificationRequested !== true &&
      (await this.runtime.isRunProjectMuted?.({ sessionId: run.sessionId, workingDir: schedule.workingDir })) === true;
    if (this.runtime.getMobileNotifyGeneration() !== generation) return;
    const mutedBySession = run.sessionId ? this.runtime.isSessionNotificationsMutedSync(run.sessionId) : false;
    const muted = mutedBySession || mutedByProject;
    const isSuccess = run.status === 'success';
    const legacyExplicitDesktopOptOut = schedule.notify.desktop === false && !schedule.notify.cindy;
    const globalCindyEnabled = this.deps.shouldNotifyCindyOnCompletion?.() ?? true;
    const explicitlyReported = this.deps.isRunExplicitlyReported?.(run.id) === true;
    const allowCindyOnSuccess = shouldNotifyCindyOnSuccess(
      schedule.notify,
      globalCindyEnabled,
      {
        explicitlyReported,
        legacyDesktopFalseAsOff: true,
      },
    );
    const allowDesktop = isSuccess ? allowCindyOnSuccess : !legacyExplicitDesktopOptOut;
    const allowMobile = isSuccess
      ? allowCindyOnSuccess ||
        (legacyExplicitDesktopOptOut &&
          schedule.notify.feishu &&
          (globalCindyEnabled || explicitlyReported))
      : legacyExplicitDesktopOptOut
        ? schedule.notify.feishu
        : true;
    if (
      allowDesktop &&
      !muted &&
      this.deps.shouldNotifyDesktop() &&
      (!this.deps.isRunAlertShownElsewhere(run) || (run.status === 'failed' && !run.sessionId))
    ) {
      try {
        this.notifyDesktop(schedule, run);
      } catch (err) {
        this.deps.logger.warn?.('desktop notify failed', err);
      }
    }
    if (schedule.notify.feishu && !muted) {
      try {
        await this.notifyFeishu(schedule, run);
      } catch (err) {
        this.deps.logger.warn?.('feishu notify failed', err);
      }
    }
    if (schedule.notify.wecomGroup && this.deps.wecomGroupPublisher) {
      try {
        await this.deps.wecomGroupPublisher.publishMarkdown(renderExternalMessage(schedule, run));
      } catch (err) {
        this.deps.logger.warn?.('WeCom group notify failed', err);
      }
    }
    if (run.sessionId && !mutedByProject && allowMobile) {
      try {
        const teammate = await this.runtime.resolveMobileTeammate?.({
          sessionId: run.sessionId,
          targetSessionId: schedule.targetSessionId,
          workingDir: schedule.workingDir,
          botId: schedule.groupDelivery?.botId,
        }).catch(() => undefined);
        if (this.runtime.getMobileNotifyGeneration() !== generation) return;
        const detail = run.status === 'success'
          ? [run.groupNeedsConfirmation && imText('scheduler.groupRunPending'), run.resultText].filter(Boolean).join('\n\n')
          : run.errorMsg;
        this.runtime.sendMobileSessionNotify({
          sessionId: run.sessionId,
          title: schedule.name,
          kind: run.status === 'success' ? 'done' : 'error',
          generation,
          eventId: `schedule-run:${run.id}`,
          attentionExempt: true,
          linkToTeammate: false,
          ...(detail ? { detail } : {}),
          ...(teammate?.teammateBotId ? { teammateBotId: teammate.teammateBotId } : {}),
          ...(teammate?.teammateAvatar ? { teammateAvatar: teammate.teammateAvatar } : {}),
        });
      } catch (err) {
        this.deps.logger.warn?.('mobile notify failed', err);
      }
    }
  }

  private notifyDesktop(schedule: Schedule, run: ScheduleRun): void {
    const body = run.status === 'failed'
      ? this.runtime.formatFailureNotificationBody?.(run)
      : run.groupNeedsConfirmation ? imText('scheduler.groupRunPending') : undefined;
    this.runtime.showSessionNotification({
      sessionId: run.sessionId ?? '',
      title: schedule.name,
      kind: run.status === 'success' ? 'done' : 'error',
      ...(body ? { body } : {}),
    });
  }

  private async notifyFeishu(schedule: Schedule, run: ScheduleRun): Promise<void> {
    if (this.deps.shouldSendFeishuOwnerNotification &&
        !await this.deps.shouldSendFeishuOwnerNotification(schedule)) return;
    const ownerOpenId = this.deps.feishuIm.getOwnerOpenId();
    if (!ownerOpenId) {
      this.deps.logger.warn?.(
        `[scheduler-notifier] feishu notify skipped: no bot owner bound — user must DM the bot once first (schedule=${schedule.id})`,
      );
      return;
    }
    const text = renderExternalMessage(schedule, run);
    try {
      if (run.sessionId && this.deps.sendFeishuSessionNotification) {
        await this.deps.sendFeishuSessionNotification(run.sessionId, text);
      } else {
        await this.deps.feishuIm.sendMarkdownText(ownerOpenId, text);
      }
    } catch (err) {
      const r = (err as { response?: { data?: unknown; status?: number } }).response;
      this.deps.logger.warn?.(
        `[scheduler-notifier] feishu sendMarkdownText failed status=${r?.status ?? 'n/a'} body=${JSON.stringify(r?.data ?? null)} target=...${ownerOpenId.slice(-8)}`,
      );
      throw err;
    }
  }
}

function renderExternalMessage(schedule: Schedule, run: ScheduleRun): string {
  const lines: string[] = [`${statusEmoji(run.status)} **${schedule.name}**`];

  if (run.status === 'failed' && run.errorMsg) {
    const scriptExit = schedule.executionMode === 'script'
      ? /^(script exited with code [^:]+: )([\s\S]*)$/.exec(run.errorMsg)
      : null;
    const errorText = scriptExit && run.errorMsg.length > 200
      ? `${scriptExit[1]}…${scriptExit[2].slice(-(199 - scriptExit[1].length))}`
      : truncate(run.errorMsg, 200);
    lines.push('', `⚠️ ${errorText}`);
  } else if (run.status === 'success' && run.resultText) {
    const safeResultText = stripXdtFileLinks(stripXdtImageLinks(run.resultText)).trim();
    if (safeResultText) lines.push('', truncate(safeResultText, 6000));
  }

  const metaParts: string[] = [];
  metaParts.push(`⏰ ${formatTime(run.firedAt)}`);
  if (typeof run.finishedAt === 'number' && run.finishedAt > run.firedAt) {
    metaParts.push(`⏱️ ${formatDuration(run.finishedAt - run.firedAt)}`);
  }
  metaParts.push(`🤖 ${schedule.agentKind}${schedule.model ? ` · ${schedule.model}` : ''}`);
  const wd = shortDir(schedule.workingDir);
  if (wd) metaParts.push(`📂 ${wd}`);
  lines.push('', metaParts.join('  ·  '));

  return lines.join('\n');
}

function statusEmoji(s: ScheduleRun['status']): string {
  switch (s) {
    case 'success': return '✅';
    case 'failed': return '❌';
    case 'aborted': return '⏹️';
    case 'interrupted': return '⏹️';
    case 'running': return '⏳';
    default: return 'ℹ️';
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const mm = d.getMonth() + 1;
  const dd = d.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

function formatDuration(diffMs: number): string {
  if (diffMs < 1000) return `${diffMs}ms`;
  const sec = Math.round(diffMs / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function shortDir(p?: string): string | null {
  if (!p) return null;
  const segs = stripTrailingPathSeparators(p).split(/[\\/]/);
  if (segs.length <= 2) return p;
  return `…/${segs.slice(-2).join('/')}`;
}
