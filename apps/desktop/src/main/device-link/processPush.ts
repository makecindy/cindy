export interface ProcessPushDeps {
  isDelegatedToLiveDaemon(): boolean;
  sendViaRemoteDaemon(targetDeviceId: string, channel: string, payload: unknown): boolean;
  sendEmbedded(targetDeviceId: string, channel: string, payload: unknown): void;
}

export type ProcessPushSender = (targetDeviceId: string, channel: string, payload: unknown) => void;

export function createProcessPushSender(deps: ProcessPushDeps): ProcessPushSender {
  return (targetDeviceId, channel, payload) => {
    if (deps.isDelegatedToLiveDaemon()) {
      deps.sendViaRemoteDaemon(targetDeviceId, channel, payload);
      return;
    }
    deps.sendEmbedded(targetDeviceId, channel, payload);
  };
}
