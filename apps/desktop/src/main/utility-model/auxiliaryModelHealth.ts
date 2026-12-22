import type { AuxiliaryModelHealth } from '../../shared/auxiliaryModelHealth.js';
import type { AuxiliaryChainCandidateStatus } from './auxiliaryChainAvailability.js';
import type { AuxiliaryChainOutcome } from './auxiliaryChainOutcomeSink.js';

export const AUXILIARY_RUNTIME_FAILURE_THRESHOLD = 3;


export interface AuxiliaryModelHealthDeps {
  evaluate(): AuxiliaryChainCandidateStatus[];
  notify(): void;
  now(): number;
  ownerKey(): string | null;
}

export function createAuxiliaryModelHealthTracker(deps: AuxiliaryModelHealthDeps) {
  let owner: string | null | undefined;
  let health: AuxiliaryModelHealth = { status: 'ok' };
  let failures = 0;
  let fallbackModel: string | undefined;

  const syncOwner = (): void => {
    const key = deps.ownerKey();
    if (key === owner) return;
    const first = owner === undefined;
    owner = key;
    if (first) return;
    failures = 0;
    fallbackModel = undefined;
    if (health.status !== 'ok') {
      health = { status: 'ok' };
      deps.notify();
    }
  };

  const set = (next: AuxiliaryModelHealth): void => {
    if (JSON.stringify(next) === JSON.stringify(health)) return;
    health = next;
    deps.notify();
  };

  const sinceFor = (kind: 'config' | 'runtime'): number =>
    health.status === 'unavailable' && health.kind === kind ? health.since : deps.now();

  const configState = (): AuxiliaryModelHealth | null => {
    const statuses = deps.evaluate();
    if (statuses.some((status) => status.issue === null)) return null;
    return {
      status: 'unavailable',
      kind: 'config',
      candidates: statuses.map(({ ref, label, issue }) => ({ ref, label, issue: issue ?? 'unavailable' })),
      ...(fallbackModel ? { fallbackModel } : {}),
      since: sinceFor('config'),
    };
  };

  const recordFailure = (): void => {
    failures += 1;
    if (failures < AUXILIARY_RUNTIME_FAILURE_THRESHOLD) return;
    if (health.status === 'unavailable' && health.kind === 'config') return;
    set({
      status: 'unavailable',
      kind: 'runtime',
      ...(fallbackModel ? { fallbackModel } : {}),
      since: sinceFor('runtime'),
    });
  };

  return {
    get(): AuxiliaryModelHealth {
      syncOwner();
      if (health.status === 'unavailable' && health.kind === 'config') {
        const config = configState();
        if (config) set(config);
        else {
          fallbackModel = undefined;
          set({ status: 'ok' });
        }
      }
      return health;
    },

    reportChainOutcome(outcome: AuxiliaryChainOutcome): void {
      syncOwner();
      if (outcome === 'success') {
        failures = 0;
        fallbackModel = undefined;
        set({ status: 'ok' });
        return;
      }
      if (outcome === 'no_candidate') {
        const config = configState();
        if (config) {
          set(config);
          return;
        }
      }
      recordFailure();
    },

    reportPluginFallback(model: string | null): void {
      syncOwner();
      fallbackModel = model ?? undefined;
      if (model) {
        const config = configState();
        if (config) {
          set(config);
          return;
        }
      }
      if (health.status === 'unavailable') {
        const { fallbackModel: _previous, ...rest } = health;
        set(model ? { ...rest, fallbackModel: model } : rest);
      }
    },
  };
}

export type AuxiliaryModelHealthTracker = ReturnType<typeof createAuxiliaryModelHealthTracker>;
