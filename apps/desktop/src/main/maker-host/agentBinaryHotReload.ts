import type { ReadyBinaryChangeEvent } from '../agent-binaries/types.js';

export interface AgentBinaryHotReloadDeps {
  ensureCodexCliLauncher(binaryPath: string): void;
  refreshActiveCatalog(): Promise<unknown>;
  resetProviderAutoRefreshCooldown(providerId: 'openai' | 'anthropic'): void;
  refreshAnthropicModels(): Promise<boolean>;
  refreshSubscriptionPoolCodexModels(): Promise<void>;
  resetCodexModelBackfill(): void;
  requestCodexModelBackfill(): Promise<void>;
  resetCodexApiModelBackfill(): void;
  requestCodexApiModelBackfill(): Promise<void>;
  listAuthenticatedLegacyCodexProviderIds(): string[];
  refreshLegacyCodexProviderModels(providerId: string): Promise<boolean>;
  broadcastProviderChanged(): void;
  scheduleDeferredCodexRestart(reason: string): void;
  settleDeferredCodexRestart(): void;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export function createAgentBinaryHotReloadHandler(
  deps: AgentBinaryHotReloadDeps,
): (event: ReadyBinaryChangeEvent) => Promise<void> {
  const pendingByKind = new Map<'claude-code' | 'codex', ReadyBinaryChangeEvent>();
  const runningByKind = new Map<'claude-code' | 'codex', Promise<void>>();

  async function applyOnce(event: ReadyBinaryChangeEvent): Promise<void> {
    deps.log.info('agent binary hot-updated', { kind: event.kind, version: event.version });
    if (event.kind === 'claude-code') {
      deps.resetProviderAutoRefreshCooldown('anthropic');
      await deps.refreshActiveCatalog().catch((error) => {
        deps.log.warn('catalog refresh after claude-code hot-update failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      await deps.refreshAnthropicModels().catch((error) => {
        deps.log.warn('anthropic model refresh after claude-code hot-update failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return;
    }

    try {
      deps.ensureCodexCliLauncher(event.binaryPath);
    } catch (error) {
      deps.log.warn('codex cli launcher update after hot-update failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    deps.resetProviderAutoRefreshCooldown('openai');
    await deps.refreshActiveCatalog().catch((error) => {
      deps.log.warn('catalog refresh after codex hot-update failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });

    deps.resetCodexModelBackfill();
    deps.resetCodexApiModelBackfill();

    const legacyProviderIds = deps.listAuthenticatedLegacyCodexProviderIds();
    const tasks: Array<Promise<unknown>> = [
      deps.refreshSubscriptionPoolCodexModels(),
      deps.requestCodexModelBackfill(),
      deps.requestCodexApiModelBackfill(),
      ...legacyProviderIds.map((providerId) => deps.refreshLegacyCodexProviderModels(providerId)),
    ];
    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === 'rejected') {
        deps.log.warn('codex model refresh after hot-update failed', {
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }
    deps.broadcastProviderChanged();
    deps.scheduleDeferredCodexRestart('codex-binary-updated');
    deps.settleDeferredCodexRestart();
  }

  return (event: ReadyBinaryChangeEvent): Promise<void> => {
    pendingByKind.set(event.kind, event);
    const active = runningByKind.get(event.kind);
    if (active) return active;
    let flight: Promise<void> | undefined;
    flight = (async () => {
      try {
        while (pendingByKind.has(event.kind)) {
          const next = pendingByKind.get(event.kind)!;
          pendingByKind.delete(event.kind);
          try {
            await applyOnce(next);
          } catch (error) {
            deps.log.warn('agent binary hot-reload failed', {
              kind: next.kind,
              version: next.version,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
      } finally {
        if (runningByKind.get(event.kind) === flight) {
          runningByKind.delete(event.kind);
        }
      }
    })();
    runningByKind.set(event.kind, flight);
    return flight;
  };
}
