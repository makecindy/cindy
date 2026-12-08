import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';

type CredentialScope = 'instance-isolated' | 'system-shared' | 'unknown';

export function createCodexAuthBoundary(ports: {
  retireLocalHosts(reason: string, preserveSubscriptionAccounts?: boolean): Promise<void>;
  clearProxyAuthInjection(): void;
  publishRuntimeRoute(): void | Promise<void>;
  clearBridgeCredentialCache(): void;
  invalidatePiEnvironment(): void;
  publish(channel: string, payload: unknown): void;
  warn(message: string, fields: Record<string, unknown>): void;
}) {
  return {
    async afterLogout(): Promise<void> {
      await ports.retireLocalHosts('Codex auth logout');
      ports.clearProxyAuthInjection();
      await ports.publishRuntimeRoute();
      ports.invalidatePiEnvironment();
    },
    async afterLogin(): Promise<void> {
      ports.clearBridgeCredentialCache();
      await ports.retireLocalHosts('Codex auth login');
      await ports.publishRuntimeRoute();
      ports.invalidatePiEnvironment();
    },
    async afterInvalidation(reason: string, credentialScope: CredentialScope): Promise<void> {
      try {
        await ports.retireLocalHosts(`Codex credential invalidated: ${reason}`, true);
        ports.clearBridgeCredentialCache();
      } catch (error) {
        ports.warn('Codex invalidation catalog cleanup failed', { error: error instanceof Error ? error.message : String(error) });
      }
      ports.publish(MAKER_PUSH.AUTH_STATE_CHANGED, { agentKind: 'codex', authenticated: false, errorReason: reason, credentialScope });
      ports.invalidatePiEnvironment();
    },
  };
}
