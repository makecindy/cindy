import type { ProviderModelDiscoveryFailure } from '@cindy/model-providers';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  BUILTIN_REFRESHABLE_PROVIDER_IDS,
  isBuiltinRefreshableProviderId,
  isProviderModelAutoRefreshRendererTrigger,
  PROVIDER_MODEL_AUTO_REFRESH_RENDERER_TRIGGERS,
  type BuiltinRefreshableProviderId,
  type ProviderModelAutoRefreshRendererTrigger,
  type ProviderModelAutoRefreshResult,
  type ProviderModelRefreshResult,
} from '../../shared/providerModelRefresh.js';

export interface ProviderModelRefreshPorts {
  refreshBuiltinModels(providerId: BuiltinRefreshableProviderId): Promise<void>;
  requestModelsAutoRefresh(trigger: ProviderModelAutoRefreshRendererTrigger): Promise<void>;
  rediscoverModels(providerId: string): Promise<ProviderModelDiscoveryFailure | 'unsupported' | null>;
}

export function createSubscriptionModelRediscovery(deps: {
  resolvePoolProvider(providerId: string): { kind: 'anthropic' | 'openai' } | null;
  isCodexAccountProvider(providerId: string): boolean;
  codexAccountState(providerId: string): { authenticated: boolean };
  isXaiAccountProvider(providerId: string): boolean;
  xaiAccountState(providerId: string): { authenticated: boolean };
  refreshXaiAccountModels(providerId: string): Promise<boolean>;
  getScopeKey(): unknown;
  refreshAgentLocalModels(agent: 'claude-code' | 'codex', options: {
    providerId: string;
    credentialMode: 'oauth-bearer';
    assertCurrent?: () => void;
  }): Promise<boolean>;
}): ProviderModelRefreshPorts['rediscoverModels'] {
  return async (providerId) => {
    const ref = deps.resolvePoolProvider(providerId);
    let assertCurrent: (() => void) | undefined;
    if (!ref && deps.isXaiAccountProvider(providerId)) {
      if (!deps.xaiAccountState(providerId).authenticated) {
        return { kind: 'unauthorized', at: new Date().toISOString() };
      }
      const scope = deps.getScopeKey();
      const applied = await deps.refreshXaiAccountModels(providerId);
      if (scope !== deps.getScopeKey() || !deps.isXaiAccountProvider(providerId)) {
        throw new Error('Account changed during model discovery');
      }
      if (!applied) throw new Error('Subscription model discovery did not produce a current snapshot');
      return null;
    }
    if (!ref) {
      if (!deps.isCodexAccountProvider(providerId)) return 'unsupported';
      if (!deps.codexAccountState(providerId).authenticated) {
        return { kind: 'unauthorized', at: new Date().toISOString() };
      }
      const scope = deps.getScopeKey();
      assertCurrent = () => {
        if (scope !== deps.getScopeKey() || !deps.isCodexAccountProvider(providerId)) {
          throw new Error('Account changed during model discovery');
        }
      };
    }
    const applied = await deps.refreshAgentLocalModels(ref?.kind === 'anthropic' ? 'claude-code' : 'codex', {
      providerId, credentialMode: 'oauth-bearer',
      ...(assertCurrent && { assertCurrent }),
    });
    assertCurrent?.();
    if (!applied) throw new Error('Subscription model discovery did not produce a current snapshot');
    return null;
  };
}

export function createProviderModelRefreshCore(deps: ProviderModelRefreshPorts, log: {
  warn(message: string, meta: { providerId: string; error: string }): void;
}) {
  async function refresh(providerId: unknown): Promise<ProviderModelRefreshResult> {
    if (!isBuiltinRefreshableProviderId(providerId)) {
      throwIpcError(
        'INVALID_PARAMS',
        `providerId must be one of: ${BUILTIN_REFRESHABLE_PROVIDER_IDS.join(', ')}`,
      );
    }
    try {
      await deps.refreshBuiltinModels(providerId);
    } catch (err) {
      if (isIpcError(err)) throw err;
      log.warn('built-in provider model refresh failed', {
        providerId,
        error: err instanceof Error ? err.message : String(err),
      });
      throwIpcError('INTERNAL', `model list refresh failed for '${providerId}'`);
    }
    return { ok: true, providerId };
  }

  async function autoRefresh(
    trigger: unknown,
    options?: { remote?: boolean },
  ): Promise<ProviderModelAutoRefreshResult> {
    if (options?.remote) {
      if (trigger !== 'model-selector-open') {
        throwIpcError(
          'INVALID_PARAMS',
          "trigger must be 'model-selector-open' for remote auto-refresh",
        );
      }
      void Promise.resolve(deps.requestModelsAutoRefresh(trigger)).catch(() => undefined);
      return { ok: true };
    }
    if (!isProviderModelAutoRefreshRendererTrigger(trigger)) {
      throwIpcError(
        'INVALID_PARAMS',
        `trigger must be one of: ${PROVIDER_MODEL_AUTO_REFRESH_RENDERER_TRIGGERS.join(', ')}`,
      );
    }
    await deps.requestModelsAutoRefresh(trigger);
    return { ok: true };
  }

  async function rediscover(input: unknown) {
    if (typeof input !== 'string' || !input) throwIpcError('INVALID_PARAMS', 'providerId required');
    const providerId = input;
    let failure: ProviderModelDiscoveryFailure | 'unsupported' | null;
    try {
      if (isBuiltinRefreshableProviderId(providerId)) {
        await deps.refreshBuiltinModels(providerId);
        return { ok: true };
      }
      failure = await deps.rediscoverModels(providerId);
    } catch (err) {
      log.warn('rediscover models failed', {
        providerId,
        error: err instanceof Error ? err.message : String(err),
      });
      throwIpcError('INTERNAL', 'rediscover models failed');
    }
    if (!failure) return { ok: true };
    if (failure === 'unsupported') return { ok: false, unsupported: true };
    const failureView = { ...failure };
    delete failureView.detail;
    return { ok: false, failure: failureView };
  }

  return { refresh, autoRefresh, rediscover };
}
