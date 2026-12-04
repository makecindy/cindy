import type { BrowserWindow } from 'electron';
import { showDesktopSessionEvent } from '../notificationService';
import { getSessionRowSnapshot } from '../localDb/sessionDispatchSnapshot';
import { isSessionNotificationsMutedSync } from '../localDb/sessionFlagRegistry';
import { isSessionProjectMutedSync } from '../projectNotificationMuteStore';
import { getMobileNotifyGeneration, sendMobileSessionNotify } from '../device-link';
import { ScheduleNotifier, type ScheduleNotifierDeps } from './notifier';

export interface DesktopNotifierDeps extends ScheduleNotifierDeps {
  getMainWindow: () => BrowserWindow | null;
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
      sendMobileSessionNotify: payload => sendMobileSessionNotify(payload),
    });
  }
}
