import { safeStorage } from 'electron';
import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { oauthSecureStorageAvailable } from '../../plugin-oauth/identityStore.js';
import type { Scheduler } from '@cindy/maker-scheduler';
import { ScheduleWebhookCore, type WebhookLogger, type ScheduleWebhookHostOptions } from './scheduleWebhookCore.js';

export type { ScheduleWebhookHostOptions, ScheduleWebhookReceiver, ScheduleWebhookStatus } from './scheduleWebhookCore.js';

function secureStorageAvailable(): boolean {
  const backend = (safeStorage as { getSelectedStorageBackend?: () => string }).getSelectedStorageBackend?.();
  return oauthSecureStorageAvailable({
    platform: process.platform,
    available: safeStorage.isEncryptionAvailable(),
    backend,
  });
}

export class ScheduleWebhookHost extends ScheduleWebhookCore {
  constructor(scheduler: Scheduler, logger: WebhookLogger, options: ScheduleWebhookHostOptions = {}) {
    super(scheduler, logger, {
      dataDir: ownerScopedUserDataPath('schedule-webhooks'),
      secureStorageAvailable,
      encryptString: secret => safeStorage.encryptString(secret),
      decryptString: bytes => safeStorage.decryptString(bytes),
    }, options);
  }
}
