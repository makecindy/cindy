import type { Logger } from './logger';

export interface AccountIntegrationStartupDeps {
  isOwnerCurrent(ownerId: string): boolean;
  startHookControlAccount(): void;
  startImConnection(): void;
  log: Pick<Logger, 'warn'>;
}

export function startAccountIntegrationsAfterOwnerDbReady(
  ownerId: string,
  deps: AccountIntegrationStartupDeps,
): boolean {
  if (!deps.isOwnerCurrent(ownerId)) return false;

  const integrations = [
    ['hook-control', deps.startHookControlAccount],
    ['feishu-im', deps.startImConnection],
  ] as const;

  for (const [name, start] of integrations) {
    try {
      start();
    } catch (err) {
      deps.log.warn(`${name} activation after owner DB ready failed (non-fatal)`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return true;
}
