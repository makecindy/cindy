import { HOOK_AUTHORIZATION_OPEN_CHANNEL, type HookAuthorizationOpenRequest } from '../../desktop/src/shared/hookControlIpc.js';
import type { getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.js';

const LABELS: Record<HookAuthorizationOpenRequest['provider'], string> = { slack: 'Slack', x: 'X' };

export function createOfficialAuthorizationOpener(ports: {
  isCurrent(): boolean;
  hasDesktop(): boolean;
  ownerStamp: typeof getActiveDataOwnerPushStamp;
  publish(event: Record<string, unknown>): void;
  hint(message: string): void;
}) {
  return (provider: HookAuthorizationOpenRequest['provider'], url: string): void => {
    if (!ports.isCurrent()) return;
    if (!ports.hasDesktop()) {
      ports.hint(`[host] ${LABELS[provider]} needs your authorization, but Cindy is not open on this computer. ` +
        `Open Cindy and finish connecting ${LABELS[provider]} in Settings.`);
      return;
    }
    const payload: HookAuthorizationOpenRequest = { provider, url, issuedAt: Date.now() };
    ports.publish({ type: 'plugin_push', channel: HOOK_AUTHORIZATION_OPEN_CHANNEL, ownerStamp: ports.ownerStamp(), payload });
  };
}
