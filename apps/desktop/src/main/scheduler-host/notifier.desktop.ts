import type { BrowserWindow } from 'electron';
import type { ScheduleRun } from '@cindy/maker-scheduler';
import {
  classifyScheduleFailure,
  classifyScheduleFailureReason,
  isScheduleModelOverloaded,
  localizeScheduleSubscriptionError,
  readPrCheckDiagnosis,
  scheduleRunMissingPlugin,
  type FailedScheduleRunSnapshot,
} from '@cindy/maker-shared/schedule-model';
import { showDesktopSessionEvent } from '../notificationService';
import { getSessionRowSnapshot } from '../localDb/sessionDispatchSnapshot';
import { isSessionNotificationsMutedSync } from '../localDb/sessionFlagRegistry';
import { isSessionProjectMutedSync } from '../projectNotificationMuteStore';
import { getMobileNotifyGeneration, sendMobileSessionNotify } from '../device-link';
import { getResolvedMainLocale, t } from '../i18n.desktop.js';
import { ScheduleNotifier, type ScheduleNotifierDeps } from './notifier';

export interface DesktopNotifierDeps extends ScheduleNotifierDeps {
  getMainWindow: () => BrowserWindow | null;
}

/**
 * Derive a concise, localized failure cause for desktop OS notifications so users
 * see *why* an automation failed right in the alert instead of a generic error line.
 */
export function formatDesktopScheduleFailureBody(run: ScheduleRun): string | undefined {
  if (run.status !== 'failed') return undefined;
  const missingPlugin = scheduleRunMissingPlugin(run);
  const prCheckDiagnosis = readPrCheckDiagnosis(run.preRunHookResult?.prCheckDiagnosis);
  const snapshot: FailedScheduleRunSnapshot = {
    runId: run.id,
    firedAt: run.firedAt,
    ...(typeof run.finishedAt === 'number' ? { finishedAt: run.finishedAt } : {}),
    scheduleId: run.scheduleId,
    failureKind: classifyScheduleFailure(run),
    ...(run.preRunHookResult?.decision === 'block' ? { preRunBlocked: true as const } : {}),
    ...(run.errorMsg ? { errorMsg: run.errorMsg } : {}),
    ...(missingPlugin ? { missingPlugin } : {}),
    ...(prCheckDiagnosis ? { prCheckDiagnosis } : {}),
  };

  const locale = getResolvedMainLocale();
  const translateReset = (key: string, options?: { resetAt: string }): string => {
    const raw = t(key, locale);
    return options?.resetAt ? raw.replaceAll('{{resetAt}}', () => options.resetAt) : raw;
  };
  const subscriptionReason = localizeScheduleSubscriptionError(snapshot, translateReset, locale);
  if (subscriptionReason) return subscriptionReason;

  if (
    (!snapshot.failureKind || snapshot.failureKind === 'execution') &&
    !snapshot.preRunBlocked &&
    isScheduleModelOverloaded(run.errorMsg)
  ) {
    return t('chat.unreadFailedScheduleBanner.modelOverloaded', locale);
  }

  const reason = classifyScheduleFailureReason(snapshot);
  switch (reason.category) {
    case 'missing-plugin': {
      const pluginName = missingPlugin?.name ?? missingPlugin?.ghostId;
      return pluginName
        ? t('ccAgent.sidebar.inbox.health.automationMissingPluginDesc', locale).replaceAll('{{plugin}}', () => pluginName)
        : t('chat.unreadFailedScheduleBanner.pluginMissingUnnamed', locale);
    }
    case 'pr-check-auth':
      return t('ccAgent.sidebar.inbox.health.automationPrCheckAuthDesc', locale);
    case 'precheck':
      return t('ccAgent.sidebar.inbox.health.automationPrecheckDesc', locale);
    case 'session-rebuild':
      return t('ccAgent.sidebar.inbox.health.automationSessionRebuildDesc', locale);
    case 'plugin-engine':
      return t('ccAgent.sidebar.inbox.health.automationPluginEngineDesc', locale);
    case 'model-unavailable':
      return t('ccAgent.sidebar.inbox.health.automationModelUnavailableDesc', locale);
    case 'auth-expired':
      return t('ccAgent.sidebar.inbox.health.automationAuthExpiredDesc', locale);
    default:
      return undefined;
  }
}

export class DesktopNotifier extends ScheduleNotifier {
  constructor(deps: DesktopNotifierDeps) {
    super(deps, {
      getMobileNotifyGeneration: () => getMobileNotifyGeneration(),
      isSessionNotificationsMutedSync: id => isSessionNotificationsMutedSync(id),
      isRunProjectMuted: async ({ sessionId, workingDir }) => isSessionProjectMutedSync(
        sessionId ? await getSessionRowSnapshot(sessionId) : { workingDir },
      ),
      showSessionNotification: payload => showDesktopSessionEvent(deps.getMainWindow, payload),
      formatFailureNotificationBody: run => formatDesktopScheduleFailureBody(run),
      sendMobileSessionNotify: payload => sendMobileSessionNotify(payload),
    });
  }
}
