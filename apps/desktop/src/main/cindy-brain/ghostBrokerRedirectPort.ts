import type { GhostManifest } from '../../shared/ghost.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';

export const BROKER_REDIRECT_PORT_REQUIRED_REASON =
  '声明 oauth.tokenBroker 时必须在同一项 oauth 中声明 redirectPort，确保授权最后一跳能回到本机监听端口';

export function brokerRedirectPortDeclarationIssue(manifest: GhostManifest): string | null {
  const missing = (manifest.network?.secrets ?? []).some(
    (secret) => secret.oauth?.tokenBroker !== undefined && secret.oauth.redirectPort === undefined,
  );
  return missing ? BROKER_REDIRECT_PORT_REQUIRED_REASON : null;
}

export interface GhostBrokerRedirectPortInstallError {
  code: Extract<IpcErrorCode, 'GHOST_BROKER_REDIRECT_PORT_REQUIRED'>;
  reason: string;
}

export function ghostBrokerRedirectPortInstallError(
  manifest: GhostManifest,
): GhostBrokerRedirectPortInstallError | null {
  const reason = brokerRedirectPortDeclarationIssue(manifest);
  return reason ? { code: 'GHOST_BROKER_REDIRECT_PORT_REQUIRED', reason } : null;
}
