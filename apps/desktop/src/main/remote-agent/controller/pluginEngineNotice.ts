const UPDATING = '[REMOTE_AGENT_UNAVAILABLE] Cindy is updating on the remote computer. Try again after the update finishes.';
const NOTICES: ReadonlyMap<string, string> = new Map([
  ['CINDY_APP_UPGRADING', UPDATING],
  ['CINDY_DAEMON_UPGRADING', UPDATING],
  ['CINDY_UPSTREAM_DISCONNECTED', '[REMOTE_AGENT_UNAVAILABLE] The Cindy app on the remote computer is not responding to its background service. Check that Cindy is running there, then try again.'],
]);

export class RemotePluginEngineNoticeError extends Error {}

export function remotePluginEngineNotice(
  error: { code?: unknown; message?: unknown } | undefined,
): RemotePluginEngineNoticeError | null {
  if (error?.code !== 'IPC_ERROR' || typeof error.message !== 'string') return null;
  const notice = NOTICES.get(error.message);
  return notice ? new RemotePluginEngineNoticeError(notice) : null;
}
