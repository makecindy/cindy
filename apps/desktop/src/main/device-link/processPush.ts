/**
 * Route a process-level Device Link push through whichever transport currently
 * owns this machine's edge. While the independent Remote Daemon owns the edge,
 * the embedded client is stopped and its sendPush becomes a silent no-op, so
 * dictionary, plugin-sync and SSH-announce producers must use the daemon bridge
 * instead of losing frames.
 */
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
