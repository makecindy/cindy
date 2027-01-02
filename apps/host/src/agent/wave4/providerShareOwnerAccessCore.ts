import { parseProviderSharePeer } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { OwnedShareGuestAccessCheck } from '../../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';
import {
  createProviderShareInsightsReader,
  type ProviderShareInsightsDeps,
} from '../../../../desktop/src/main/device-link/providerShareInsights.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { pluginEngineKeyFromProviderId } from '../../../../desktop/src/shared/pluginEngines.js';
import type { createShareLifecycleCore } from './providerShareLifecycleCore.js';

export type OwnerAccessLifecycle = Pick<ReturnType<typeof createShareLifecycleCore>,
  'guestAccess' | 'captureGuest' | 'refresh' | 'loaded' | 'accessStamp'>;

export interface OwnerAccessScope {
  lifecycle: OwnerAccessLifecycle;
  scopeKey(): string;
  captureOwner(): () => void;
  policyRevision(): number;
  remoteControlEnabled(): boolean;
  models: {
    read(providerId: string, memberId?: string): { models?: string[] | null; providerModels: string[] | null };
    allows(providerId: string, model: string, memberId: string): boolean;
  };
  plugin?: {
    offered(providerId: string): boolean;
    refresh(providerId: string): void;
  };
  insights?: Required<Pick<ProviderShareInsightsDeps, 'visibility' | 'owner' | 'budget' | 'tokenLimit' | 'history' | 'quota'>>
    & Pick<ProviderShareInsightsDeps, 'reshareAllows' | 'reshareQuota'>;
}

const PEER_REFRESH_INTERVAL_MS = 5_000;

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Provider share is unavailable or access changed');
}

export function createProviderShareOwnerAccessCore(
  live: () => OwnerAccessScope | null,
  now = () => performance.now(),
) {
  let last: OwnerAccessScope | null = null;
  let lastStamp: string | undefined;
  let previousOwner: (() => void) | undefined;
  let generation = 0;
  let demand: { check(): void; started: number; pending: Promise<void> } | undefined;

  function current() {
    try {
      const scope = live();
      if (!scope?.models?.read || !scope.models.allows || !scope.lifecycle || !scope.remoteControlEnabled()) return null;
      scope.captureOwner()();
      return scope;
    } catch { return null; }
  }

  function revision() {
    const scope = current();
    let stamp: string | undefined;
    try { previousOwner?.(); }
    catch { last = null; }
    if (scope) {
      try {
        stamp = JSON.stringify([scope.scopeKey(), scope.policyRevision(), scope.lifecycle.accessStamp()]);
      } catch { stamp = undefined; }
    }
    if (scope !== last || (scope && !stamp) || stamp !== lastStamp) {
      generation++;
      previousOwner = scope?.captureOwner();
      lastStamp = stamp;
      last = scope;
    }
    return generation;
  }

  function accessCheck(controller: string): OwnedShareGuestAccessCheck {
    try {
      const scope = live();
      if (!scope?.models?.read || !scope.models.allows || !scope.lifecycle) return { denied: 'host-not-running' };
      if (!scope.remoteControlEnabled()) return { denied: 'remote-control-off' };
      scope.captureOwner()();
      return scope.lifecycle.guestAccess(controller);
    } catch { return { denied: 'host-scope-stale' }; }
  }

  function guestAccess(controller: string) {
    const check = accessCheck(controller);
    return 'access' in check ? check.access : null;
  }

  async function ensureKnown(controller: string) {
    if (parseProviderSharePeer(controller)?.role !== 'guest') return;
    const scope = current();
    if (!scope || guestAccess(controller)) return;
    const assertOwner = scope.captureOwner();
    const key = scope.scopeKey();
    const check = () => {
      assertOwner();
      if (current() !== scope || scope.scopeKey() !== key) denied();
    };
    check();
    const started = now();
    try { demand?.check(); }
    catch { demand = undefined; }
    if (!demand || started - demand.started >= PEER_REFRESH_INTERVAL_MS) {
      demand = { check, started, pending: scope.lifecycle.refresh('peer') };
    }
    const attempt = demand;
    try { await attempt.pending; }
    catch (error) {
      if (attempt === demand) demand = undefined;
      throw error;
    } finally { check(); }
  }

  const requireScope = () => current() ?? denied();
  const sources = () => requireScope().insights ?? denied();
  const reader = createProviderShareInsightsReader({
    access: guestAccess,
    revision,
    captureScope() {
      const scope = requireScope();
      const assertOwner = scope.captureOwner();
      return () => {
        assertOwner();
        if (current() !== scope) denied();
      };
    },
    scopeKey: () => requireScope().scopeKey(),
    visibility: provider => sources().visibility(provider),
    owner: () => sources().owner(),
    shares: () => requireScope().lifecycle.loaded() ?? denied(),
    history: provider => sources().history(provider),
    quota: (provider, viewer) => sources().quota(provider, viewer),
    reshareAllows: (peer, key) => sources().reshareAllows?.(peer, key) === true,
    reshareQuota: provider => sources().reshareQuota?.(provider) ?? denied(),
    budget: (provider, member) => sources().budget(provider, member),
    tokenLimit: (provider, member) => sources().tokenLimit(provider, member),
  });

  const receipts = new WeakMap<object, () => void>();

  async function insights(controller: string, request: unknown) {
    const scope = requireScope();
    const ports = scope.insights;
    if (!ports?.visibility || !ports.owner || !ports.budget || !ports.tokenLimit || !ports.history || !ports.quota) denied();
    const grant = scope.lifecycle.captureGuest(controller);
    grant.assertCurrent();
    const result = await reader(controller, request);
    grant.assertCurrent();
    if (!reader.isCurrent(controller, result)) denied();
    receipts.set(result, grant.assertCurrent);
    return result;
  }

  function insightsCurrent(controller: string, result: unknown) {
    if (!result || typeof result !== 'object') return false;
    const check = receipts.get(result);
    if (!check) return false;
    try {
      check();
      return reader.isCurrent(controller, result);
    } catch { return false; }
  }

  return {
    guestAccess,
    catalogGuestAccess: guestAccess,
    revision,
    ensureKnown,
    insights,
    insightsCurrent,
    denial(controller: string) {
      const check = accessCheck(controller);
      return 'denied' in check ? check.denied : null;
    },
    hasShares() {
      try { return !!current()?.lifecycle.loaded()?.length; }
      catch { return false; }
    },
    remoteModels(providerId: string) {
      try {
        const scope = current();
        if (!scope) return [];
        const { providerModels } = scope.models.read(providerId);
        return providerModels === null ? null : [...providerModels];
      } catch { return []; }
    },
    modelAllowed(controller: string, providerId: string, model: string) {
      try {
        const scope = current();
        const access = scope?.lifecycle.guestAccess(controller);
        return !!scope && !!access && 'access' in access && access.access.providerId === providerId
          && scope.models.allows(providerId, model, access.access.memberId);
      } catch { return false; }
    },
    hasExplicitModelSelection(controller: string, providerId: string) {
      try {
        const scope = current();
        const access = scope?.lifecycle.guestAccess(controller);
        if (!scope || !access || !('access' in access) || access.access.providerId !== providerId) return false;
        const rule = scope.models.read(providerId, access.access.memberId);
        return (rule.models !== undefined && rule.models !== null) || rule.providerModels !== null;
      } catch { return false; }
    },
    refreshPluginEngine(providerId: string) {
      const scope = current();
      if (!scope?.plugin || !pluginEngineKeyFromProviderId(providerId)) return;
      if (scope.plugin.offered(providerId) && current() === scope) scope.plugin.refresh(providerId);
    },
  } satisfies ProviderShareAccessPort;
}
