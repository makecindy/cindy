import type { ProviderModelDiscoveryFailure } from '@cindy/model-providers';
import type { Maker } from '@cindy/maker-core';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { createHostAssemblyContext } from '../assembly/context.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from './provisional-session-commit.js';
import { createProviderModelRefreshCore } from '../../../desktop/src/main/maker-ipc/providerModelRefreshCore.js';
import type { ProviderModelRefreshCoordinator, ProviderModelRefreshExecution } from '../../../desktop/src/main/maker-host/provider-model-auto-refresh.js';
import { createSessionRuntimeProjection, type SessionRuntimeProjectionPorts } from '../../../desktop/src/main/maker-ipc/sessionRuntimeProjection.js';
import type { createSessionRuntimeFallback } from '../../../desktop/src/main/maker-ipc/sessionRuntimeFallback.js';
import { applyModelGroupSwitchOfferCore, type ApplyModelGroupSwitchOfferCorePorts } from '../../../desktop/src/main/model-groups/switchApplyCore.js';
import { applyModelGroupSwitchOffer } from '../../../desktop/src/main/model-groups/switchOfferCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type RefreshOptions = NonNullable<Parameters<Maker['refreshAgentLocalModels']>[1]>;
type ModelCommand = 'maker:provider:models-refresh' | 'maker:provider:models-auto-refresh'
  | 'maker:provider:models-rediscover' | 'model-groups:apply-switch-offer';

interface OwnerModelExecution {
  coordinator: Pick<ProviderModelRefreshCoordinator, 'requestAutoRefresh' | 'refreshManually'>;
  refresh: Omit<ProviderModelRefreshExecution, 'assertCurrent'>;
  maker: Pick<Maker, 'refreshAgentLocalModels'>;
  subscription(providerId: string): 'anthropic' | 'openai' | null;
  prepareCodexRediscovery?(id: string, admit: () => void): Promise<ProviderModelDiscoveryFailure | {
    assertCurrent(): void;
    onModelsListed: NonNullable<RefreshOptions['onModelsListed']>;
  }>;
  claimStandaloneCodex?(id: string): AbortSignal;
  assertStandaloneCodexEligible?(id: string): void;
  onCodexModels: (id: string, models: Parameters<NonNullable<RefreshOptions['onModelsListed']>>[0]) => Promise<void>;
  onClaudeModels: (id: string, models: unknown[]) => void;
  offers: Pick<ApplyModelGroupSwitchOfferCorePorts, 'readOffer' | 'readRecovery'>;
  fallback: ReturnType<typeof createSessionRuntimeFallback>;
  projection: SessionRuntimeProjectionPorts & { observeControl(sessionId: string): void };
}

export function createHostModelRefreshSources(
  context: Pick<ReturnType<typeof createHostAssemblyContext>, 'admission' | 'localDbAdmission'>,
  resolveOwner: (owner: HostIpcOwnerStamp, assertCurrent: () => void) => OwnerModelExecution,
  log: Parameters<typeof createProviderModelRefreshCore>[1],
) {
  return function capture(command: ModelCommand, input: unknown, caller: {
    owner: HostIpcOwnerStamp; signal: AbortSignal; remote: boolean; assertAuthorized(): void; assertStandaloneAuthorized?(): void;
  }) {
    const owner = { ...caller.owner };
    const lease: typeof context.admission & { assertDeliveryCurrent?(): void } = context.admission;
    const admit = captureHostTaskWriteAdmission(context.localDbAdmission, { owner, signal: caller.signal });
    const assertStandaloneAuthorized = () => (caller.assertStandaloneAuthorized ?? caller.assertAuthorized)();
    const assertStandaloneCurrent = () => {
      admit();
      lease.assertCurrent();
      assertStandaloneAuthorized();
    };
    const assertCurrent = () => {
      assertStandaloneCurrent();
      caller.assertAuthorized();
    };
    const assertStandaloneDelivery = () => {
      caller.signal.throwIfAborted();
      assertHostTaskOwner(context.localDbAdmission, owner);
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      assertStandaloneAuthorized();
    };
    const assertDeliveryCurrent = () => {
      assertStandaloneDelivery();
      caller.assertAuthorized();
    };
    assertCurrent();
    const payload = structuredClone(input);
    const remote = caller.remote;
    async function execute() {
      assertCurrent();
      if (command === 'model-groups:apply-switch-offer' && remote) throwIpcError('PERMISSION_DENIED', 'Local caller required');
      const source = resolveOwner(owner, assertCurrent);
      const execution: ProviderModelRefreshExecution = {
        assertCurrent,
        assertStandaloneCurrent,
        listProviders: options => source.refresh.listProviders(options),
        refreshProvider: id => source.refresh.refreshProvider(id),
        refreshCustomProvider: source.refresh.refreshCustomProvider?.bind(source.refresh),
        refreshCatalog: source.refresh.refreshCatalog?.bind(source.refresh),
        refreshStandaloneCodex: source.claimStandaloneCodex && source.prepareCodexRediscovery && (async (id, assertRefreshCurrent) => {
          const signal = source.claimStandaloneCodex!(id);
          return !await rediscover(id, () => {
            signal.throwIfAborted();
            assertRefreshCurrent();
            source.assertStandaloneCodexEligible?.(id);
          }, signal, assertStandaloneDelivery);
        }),
      };
      async function rediscover(id: string, admitRefresh = assertCurrent, signal = caller.signal,
        assertDelivery = assertDeliveryCurrent) {
        const kind = source.subscription(id);
        if (kind) {
          const prepared = kind === 'openai' && id !== 'openai'
            ? await source.prepareCodexRediscovery?.(id, admitRefresh) : undefined;
          if (prepared && 'kind' in prepared) return prepared;
          const options = {
            providerId: id, credentialMode: 'oauth-bearer' as const, assertDeliveryCurrent: assertDelivery, signal,
            assertCurrent: prepared?.assertCurrent ?? admitRefresh,
            onModelsListed: prepared?.onModelsListed ?? ((models: Parameters<OwnerModelExecution['onCodexModels']>[1]) => {
              admitRefresh();
              return source.onCodexModels(id, models);
            }),
            onSupportedModels: (models: unknown[]) => {
              admitRefresh();
              source.onClaudeModels(id, models);
            },
          };
          options.assertCurrent();
          if (!await source.maker.refreshAgentLocalModels(kind === 'anthropic' ? 'claude-code' : 'codex', options))
            throw new Error('Subscription model discovery did not produce a current snapshot');
        }
        return null;
      }
      const models = createProviderModelRefreshCore({
        refreshBuiltinModels: id => source.coordinator.refreshManually(id, execution),
        requestModelsAutoRefresh: trigger => source.coordinator.requestAutoRefresh(trigger, undefined, execution),
        rediscoverModels: id => rediscover(id),
      }, log);
      switch (command) {
        case 'maker:provider:models-refresh': return models.refresh(payload);
        case 'maker:provider:models-auto-refresh': return models.autoRefresh(payload, { remote });
        case 'maker:provider:models-rediscover': return models.rediscover(payload);
        case 'model-groups:apply-switch-offer': {
          const result = await applyModelGroupSwitchOffer(payload, remote, () => (id, offer, hint) =>
            applyModelGroupSwitchOfferCore({
              readOffer: (session, hint) => source.offers.readOffer(session, hint),
              readRecovery: source.offers.readRecovery?.bind(source.offers),
              applyFallback: (session, plan) => {
                assertCurrent();
                const projection = createSessionRuntimeProjection({
                  projectModelGroupBinding: source.projection.projectModelGroupBinding,
                  broadcastSessionPatched: (...args) => { assertDeliveryCurrent(); source.projection.broadcastSessionPatched(...args); },
                });
                return source.fallback(session, 1, Date.now(), true, () => { assertCurrent(); return true; },
                  plan.recovery, plan.fallbackReason, undefined, {
                    assertCurrent,
                    assertDeliveryCurrent,
                    publishProjection: (sessionId, baseline) => {
                      assertDeliveryCurrent();
                      source.projection.observeControl(sessionId);
                      return projection.broadcastSessionRuntimeProjection(sessionId, baseline);
                    },
                  });
              },
            }, id, offer, hint));
          if (result === 'failed') assertCurrent();
          return result;
        }
      }
    }
    let receipt: ReturnType<typeof execute> | undefined;
    return async () => {
      if (!receipt) {
        assertCurrent();
        receipt = Promise.resolve().then(execute);
      }
      try { return await receipt; }
      finally {
        assertDeliveryCurrent();
      }
    };
  };
}
