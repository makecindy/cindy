import { ipcMain, net } from 'electron';
import { WecomGroupNotificationCore, parseTestMessage, type FetchLike, type SecretStore } from './wecomGroupNotificationCore.js';
export { __testing, type WecomGroupNotificationPublisher, type WecomGroupNotificationState } from './wecomGroupNotificationCore.js';
import {
  captureImAccountGeneration,
  ImAccountScopeClosedError,
  isImAccountGenerationCurrent,
  runInImAccountGeneration,
} from './im/accountBoundary';
import { ownerScopedImSecrets, removeOwnerScopedImSecretStrict } from './im/ownerScopedStorage';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';
import { registerCloudDomainCall } from './host-settings/managementCalls.js';

export class WecomGroupNotificationService extends WecomGroupNotificationCore {
  constructor(fetchImpl: FetchLike = (input, init) => net.fetch(input, init), secrets: SecretStore = ownerScopedImSecrets) {
    super(fetchImpl, secrets, secrets === ownerScopedImSecrets ? name => removeOwnerScopedImSecretStrict(name) : undefined);
  }
}

export const wecomGroupNotificationService = new WecomGroupNotificationService();

export function initWecomGroupNotificationIpc(): void {
  const runAccountScoped = <T>(
    operation: (accountGeneration: number) => T | Promise<T>,
  ): Promise<T> => {
    const accountGeneration = captureImAccountGeneration();
    if (accountGeneration === null) {
      return Promise.reject(new ImAccountScopeClosedError());
    }
    return runInImAccountGeneration(accountGeneration, async () => operation(accountGeneration));
  };

  const handlers: Record<string, (...args: unknown[]) => unknown> = {
    'wecomGroupNotification:get-state': () => wecomGroupNotificationService.getState(),
    'wecomGroupNotification:save-and-test': async (webhookUrl, testMessage) => {
      if (typeof webhookUrl !== 'string') throw new TypeError('webhookUrl must be a string');
      const accountGeneration = captureImAccountGeneration();
      if (accountGeneration === null) throw new ImAccountScopeClosedError();
      return runInImAccountGeneration(accountGeneration, () =>
        wecomGroupNotificationService.saveAndTest(webhookUrl, parseTestMessage(testMessage), () =>
          isImAccountGenerationCurrent(accountGeneration),
        ),
      );
    },
    'wecomGroupNotification:test': async (testMessage) =>
      runAccountScoped(async (accountGeneration) => {
        await wecomGroupNotificationService.test(parseTestMessage(testMessage), () =>
          isImAccountGenerationCurrent(accountGeneration),
        );
        return { ok: true as const };
      }),
    'wecomGroupNotification:set-enabled': (enabled) => {
      if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
      return runAccountScoped(() => wecomGroupNotificationService.setEnabled(enabled));
    },
    'wecomGroupNotification:clear': () =>
      runAccountScoped(() => wecomGroupNotificationService.clear()),
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    registerCloudDomainCall(channel, handler);
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedAppRendererEvent(event);
      return handler(...args);
    });
  }
}
