import { appNotRunningTarget } from '@cindy/maker-shared/device-link-contract';

export type AppNotRunningI18nKey = 'deviceLink.remoteError.appNotRunning' | 'deviceLink.remoteError.agentAppNotRunning';

export function appNotRunningI18nKey(error: unknown): AppNotRunningI18nKey | null {
  const target = appNotRunningTarget(error);
  if (!target) return null;
  return target === 'agent' ? 'deviceLink.remoteError.agentAppNotRunning' : 'deviceLink.remoteError.appNotRunning';
}
