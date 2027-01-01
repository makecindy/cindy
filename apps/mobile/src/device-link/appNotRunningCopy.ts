import { appNotRunningTarget } from '@cindy/maker-shared/device-link-contract';

export function appNotRunningI18nKey(error: unknown): string | null {
  const target = appNotRunningTarget(error);
  if (!target) return null;
  return target === 'agent' ? 'deviceLink.remoteError.agentAppNotRunning' : 'deviceLink.remoteError.appNotRunning';
}
