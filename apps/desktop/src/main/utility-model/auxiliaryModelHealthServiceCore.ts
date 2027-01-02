import type { AuxiliaryModelHealth } from '../../shared/auxiliaryModelHealth.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { evaluateAuxiliaryChainAvailability, type AuxiliaryChainAvailabilityInput } from './auxiliaryChainAvailability.js';
import type { AuxiliaryChainOutcome } from './auxiliaryChainOutcomeSink.js';
import { createAuxiliaryModelHealthTracker } from './auxiliaryModelHealth.js';

type Route = { agentKind: string; providerId: string; model: string };

export interface AuxiliaryModelHealthServicePorts {
  getEffectiveRefs(): readonly string[];
  getCatalog(): AuxiliaryChainAvailabilityInput['catalog'];
  readModelDisableOverrides(): AuxiliaryChainAvailabilityInput['overrides'];
  readProviderOrder(): readonly string[];
  hasCredential: AuxiliaryChainAvailabilityInput['hasCredential'];
  isCindyAiPaymentRequired: AuxiliaryChainAvailabilityInput['isCindyAiPaymentRequired'];
  cindyAiProviderName(): string;
  describeRemote?: AuxiliaryChainAvailabilityInput['describeRemote'];
  notify(): void;
  ownerKey(): string | null;
  log: { warn(message: string, details: { error: unknown }): void };
}

export function createAuxiliaryModelHealthService(ports: AuxiliaryModelHealthServicePorts) {
  const tracker = createAuxiliaryModelHealthTracker({
    evaluate: () => evaluateAuxiliaryChainAvailability({
      refs: ports.getEffectiveRefs(),
      catalog: ports.getCatalog(),
      overrides: ports.readModelDisableOverrides(),
      providerOrder: ports.readProviderOrder(),
      hasCredential: ports.hasCredential,
      isCindyAiPaymentRequired: (model, agentKind) => ports.isCindyAiPaymentRequired(model, agentKind),
      cindyAiName: ports.cindyAiProviderName(),
      describeRemote: ports.describeRemote,
    }),
    notify: () => ports.notify(),
    now: () => Date.now(),
    ownerKey: () => ports.ownerKey(),
  });

  function guarded(label: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      ports.log.warn(`auxiliary model health ${label} failed`, { error });
    }
  }

  function describeRoute(route: Route): string {
    const provider = ports.getCatalog().providers.find((item) => item.id === route.providerId);
    const agent = (route.agentKind === 'cc' ? 'claude-code' : route.agentKind) as keyof NonNullable<typeof provider>['models'];
    const name = provider?.models[agent]?.find((model) => model.id === route.model)?.name ?? route.model;
    const providerName = route.providerId === 'xd' ? ports.cindyAiProviderName() : provider?.name ?? route.providerId;
    return `${name} · ${providerName}`;
  }

  function readAuxiliaryModelHealth(): AuxiliaryModelHealth {
    return tracker.get();
  }

  return {
    reportAuxiliaryChainOutcome(outcome: AuxiliaryChainOutcome): void {
      guarded('report', () => tracker.reportChainOutcome(outcome));
    },
    reportPluginTaskAuxiliaryFallback(route: Route | null): void {
      guarded('fallback', () => tracker.reportPluginFallback(route ? describeRoute(route) : null));
    },
    refreshAuxiliaryModelHealth(): void {
      guarded('refresh', () => { tracker.get(); });
    },
    readAuxiliaryModelHealth,
    readAuxiliaryModelHealthForWindow(): AuxiliaryModelHealth {
      try {
        return readAuxiliaryModelHealth();
      } catch (error) {
        ports.log.warn('failed to read auxiliary model health', { error });
        throwIpcError('INTERNAL', 'Failed to read auxiliary model health');
      }
    },
  };
}
