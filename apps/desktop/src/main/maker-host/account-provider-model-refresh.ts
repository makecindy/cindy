import type {
  BuiltinRefreshableProviderId,
  ProviderModelAutoRefreshTrigger,
} from '../../shared/providerModelRefresh.js';

interface AccountProviderModelRefreshLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface AccountProviderModelRefreshDeps {
  restartCodex(refreshEnvironment: () => Promise<void | boolean>): Promise<void>;
  shutdownCodexEnvironment(): Promise<void>;
  loadXaiLkg(): Promise<boolean>;
  refreshProviderModels(
    trigger: ProviderModelAutoRefreshTrigger,
    providerIds?: readonly BuiltinRefreshableProviderId[],
  ): Promise<void>;
  log: AccountProviderModelRefreshLogger;
}

export async function resetAccountProviderRuntimes(
  deps: Pick<
    AccountProviderModelRefreshDeps,
    'restartCodex' | 'shutdownCodexEnvironment' | 'log'
  >,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  if (!shouldContinue()) return;
  try {
    await deps.restartCodex(async () => {
      if (!shouldContinue()) return false;
      await deps.shutdownCodexEnvironment();
    });
  } catch (error) {
    deps.log.warn('restartCodexAfterAuthModeChange on account switch failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function discoverAccountProviderModels(
  deps: Pick<AccountProviderModelRefreshDeps, 'loadXaiLkg' | 'refreshProviderModels' | 'log'>,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  if (!shouldContinue()) return;
  try {
    await deps.loadXaiLkg();
  } catch (error) {
    deps.log.warn('xAI owner LKG load failed; continuing with network discovery', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (!shouldContinue()) return;

  const backgroundRefresh = deps
    .refreshProviderModels('startup', ['xd', 'openai', 'xai'])
    .catch((error) => {
      deps.log.warn('background provider model startup refresh failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });

  const anthropicRefresh = deps.refreshProviderModels('startup', ['anthropic']).catch((error) => {
    deps.log.warn('Anthropic model startup refresh failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  await Promise.all([backgroundRefresh, anthropicRefresh]);
}

export async function refreshProviderModelsAfterAccountReady(
  deps: AccountProviderModelRefreshDeps,
): Promise<void> {
  await resetAccountProviderRuntimes(deps);
  await discoverAccountProviderModels(deps);
}
