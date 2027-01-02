import { appNotRunningTarget } from '@cindy/maker-shared/device-link-contract';

const RAW_APP_NOT_RUNNING =
  /(?:Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?)?(?:\[(?:IPC_ERROR|REMOTE_AGENT_[A-Z_]+)\]\s*)*CINDY_UPSTREAM_DISCONNECTED(?:\nrequestedTarget=[^\n]*)?/;

export function remoteAppNotRunningI18nKey(error: unknown): string | null {
  const target = appNotRunningTarget(error);
  if (!target) return null;
  return target === 'agent' ? 'ccAgent.remoteSession.agentAppNotRunning' : 'ccAgent.remoteSession.appNotRunning';
}

export function replaceRawAppNotRunning(message: string, translate: (key: string) => string | null): string {
  const key = remoteAppNotRunningI18nKey(message);
  const text = key && translate(key);
  return text ? message.replace(RAW_APP_NOT_RUNNING, () => text) : message;
}
