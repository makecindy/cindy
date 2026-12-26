import { guestProviderRouteForToken } from '../../../../desktop/src/main/maker-host/guest-provider-route-store.js';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type {
  ProviderShareReshareRecord, pruneProviderShareReshares, syncProviderShareReshare,
} from '../../../../desktop/src/main/device-link/providerShareReshareStore.js';
import {
  createProviderShareReshareSync, providerShareResharePeerOf, sameProviderShareResharePeer,
} from '../../../../desktop/src/main/device-link/providerShareReshareSyncCore.js';
import { providerShareReshareControllerMatcher } from '../../../../desktop/src/main/device-link/providerShareReshareDecideCore.js';
import {
  createGuestProviderRouteBinder, guestProviderModelIds, resolveGuestProviderId,
} from '../../../../desktop/src/main/remote-agent/host/providerAccess.js';
import type { RemoteAgentHostDeps, RunUsageRecord } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { hasActiveMemberBudgetRestriction } from '../../../../desktop/src/shared/providerShareBudget.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createShareLifecycleCore } from './providerShareLifecycleCore.js';
import { createShareExecutionBudget, type ShareBudgetSources } from './providerShareExecutionBudgetCore.js';
import type { ShareMemberEffects } from './providerShareMembershipCore.js';

type Check = () => void;
type GuestExecution = ReturnType<NonNullable<RemoteAgentHostDeps['captureGuestExecution']>>;

export interface GuestReshareSources {
  read(): readonly ProviderShareReshareRecord[];
  sync: typeof syncProviderShareReshare;
  prune: typeof pruneProviderShareReshares;
  abortRuns(match: (controller: string) => boolean, key: string): Promise<void>;
  requested(records: readonly ProviderShareReshareRecord[]): void;
  changed(): void;
  warn(error: unknown): void;
}

export interface ShareExecutionScope extends ShareBudgetSources {
  access: ProviderShareAccessPort;
  lifecycle: Pick<ReturnType<typeof createShareLifecycleCore>, 'captureExecutionGuest' | 'loaded'>;
  policyRevision(): number;
  usage: Pick<ProviderShareUsageStore, 'memberTokenSnapshot' | 'record'>;
  reshares: GuestReshareSources;
  ownerLifetime(): number;
  captureOwner(): Check;
  captureWritable(): Check;
  providerAllowed(id: string): boolean;
  readProviders(): Promise<readonly ProviderView[]>;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Shared provider execution is unavailable');
}

function expired(): never {
  throwIpcError('PERMISSION_DENIED', 'Shared provider authorization expired');
}

function ready(check: Check) {
  try { check(); return true; }
  catch { return false; }
}

function requireReshares(scope: ShareExecutionScope) {
  const store = scope.reshares;
  if (!store?.read || !store.sync || !store.prune || !store.abortRuns || !store.requested || !store.changed || !store.warn) unavailable();
  return store;
}

interface PendingAbort {
  record: ProviderShareReshareRecord;
  owner: number;
  work?: Promise<void>;
}

function lifetime(scope: ShareExecutionScope) {
  const value = scope.ownerLifetime?.();
  if (!Number.isSafeInteger(value) || value < 0) unavailable();
  return value;
}

function createReshareAborts(live: () => ShareExecutionScope | null) {
  const pending = new WeakMap<ShareExecutionScope, Map<string, PendingAbort>>();

  function select(scope: ShareExecutionScope, match: (row: ProviderShareReshareRecord) => boolean) {
    const owner = lifetime(scope);
    const rows = pending.get(scope);
    const selected: PendingAbort[] = [];
    if (rows) {
      for (const [id, item] of rows) {
        if (item.owner > owner) expired();
        if (item.owner < owner) rows.delete(id);
        else if (match(item.record)) selected.push(item);
      }
    }
    return selected;
  }

  function remember(scope: ShareExecutionScope, owner: number, records: readonly ProviderShareReshareRecord[]) {
    if (!records.length) return;
    const rows = pending.get(scope) ?? new Map<string, PendingAbort>();
    pending.set(scope, rows);
    for (const record of records) {
      if (record.state === 'approved' && !rows.has(record.id)) rows.set(record.id, { record, owner });
    }
  }

  function drain(
    scope: ShareExecutionScope, store: GuestReshareSources,
    match: (row: ProviderShareReshareRecord) => boolean, mode: 'join' | 'start' = 'join',
  ) {
    const selected = select(scope, match).filter(item => mode === 'join' || !item.work);
    if (!selected.length) return;
    return Promise.all(selected.map(async item => {
      if (item.work) return item.work;
      const { record } = item;
      scope.captureOwner()();
      if (live() !== scope || scope.reshares !== store || lifetime(scope) !== item.owner) expired();
      const stop = async () => {
        await store.abortRuns(providerShareReshareControllerMatcher(record), record.key);
        const rows = pending.get(scope);
        if (rows?.get(record.id) === item) rows.delete(record.id);
      };
      item.work = stop().finally(() => { item.work = undefined; });
      await item.work;
    })).then(() => {});
  }

  return { select, remember, drain };
}

export function createProviderShareExecutionCore(live: () => ShareExecutionScope | null) {
  let epoch = 0;
  let active: ShareExecutionScope | undefined;
  let lastRevision: number | undefined;
  let lastOwner: Check | undefined;

  function capture(controller: string) {
    const scope = live() ?? unavailable();
    const { access, lifecycle, models, usage } = scope;
    if (!access?.guestAccess || !scope.policyRevision || !access.modelAllowed || !lifecycle?.captureExecutionGuest || !lifecycle.loaded ||
      !models?.allows || !models.read || !usage?.memberTokenSnapshot || !usage.record || !scope.captureOwner ||
      !scope.captureWritable || !scope.providerAllowed || !scope.readProviders || !scope.modelAvailable) unavailable();
    const peer = providerShareResharePeerOf(controller) ?? expired();
    const owner = scope.captureOwner();
    owner();
    const revision = scope.policyRevision();
    const grant = lifecycle.captureExecutionGuest(controller);
    const { providerId, memberId, shareId } = grant.access;
    if (memberId !== peer.memberId || shareId !== peer.shareId || !providerId || !Number.isSafeInteger(revision)) expired();
    if (scope !== active || revision !== lastRevision || !lastOwner || !ready(lastOwner)) {
      active = scope;
      lastRevision = revision;
      lastOwner = owner;
      epoch++;
    }
    const captured = epoch;
    const check = () => {
      owner();
      grant.assertCurrent();
      if (captured !== epoch || live() !== scope || scope.access !== access || scope.lifecycle !== lifecycle ||
        scope.models !== models || scope.usage !== usage || scope.policyRevision() !== revision) expired();
      const guest = access.guestAccess(controller);
      if (guest?.shareId !== shareId || guest.memberId !== memberId || guest.providerId !== providerId ||
        !scope.providerAllowed(providerId)) expired();
    };
    check();
    const budget = createShareExecutionBudget(() => {
      check();
      return lifecycle.loaded() ?? expired();
    }, scope);
    const matches = (id: string, model: string) => id === providerId && ready(check) &&
      access.modelAllowed?.(controller, id, model) === true && models.allows(id, model, memberId);
    const allowed = (id: string, model: string) => {
      if (!matches(id, model)) return false;
      budget.assertAllowed(id, model, memberId);
      return ready(check);
    };
    const write = () => {
      const writable = scope.captureWritable();
      const assertWritable = () => {
        check();
        writable();
      };
      assertWritable();
      return assertWritable;
    };
    const record = (sample: RunUsageRecord, writable: Check) => {
      if (sample.providerId !== providerId) expired();
      writable();
      usage.record(shareId, memberId, sample);
    };
    return { scope, providerId, memberId, revision: captured, check, write, matches, allowed, budget, record };
  }

  function permit(controller: string) {
    try { return capture(controller); }
    catch { return null; }
  }

  const providerAccess: Required<NonNullable<RemoteAgentHostDeps['providerAccess']>> = {
    async resolve(kind, model, id, controller, _sessionId, context) {
      const grant = permit(controller);
      if (!grant || (id && id !== grant.providerId)) return null;
      const views = await grant.scope.readProviders();
      if (!ready(grant.check)) return null;
      return resolveGuestProviderId(views, grant.providerId, candidate => grant.allowed(candidate, model), kind, model, id, context);
    },
    isAllowed(id, controller, model) {
      return permit(controller)?.allowed(id, model ?? '') ?? false;
    },
    async models(kind, id, controller) {
      const grant = permit(controller);
      if (!grant || id !== grant.providerId) return [];
      const views = await grant.scope.readProviders();
      if (!ready(grant.check)) return [];
      return guestProviderModelIds(views, id, kind).filter(model => grant.matches(id, model));
    },
    restricted(id, controller) {
      const grant = permit(controller);
      if (!grant || id !== grant.providerId) return true;
      try {
        const rule = grant.scope.models.read(id, grant.memberId);
        return rule.models !== null || rule.providerModels !== null || hasActiveMemberBudgetRestriction(rule);
      } catch { return true; }
    },
  };

  const bindGuestProviderRoute: NonNullable<RemoteAgentHostDeps['bindGuestProviderRoute']> = async input => {
    const grant = permit(input.controller);
    if (!grant || grant.providerId !== input.providerId || !input.isCurrent()) return null;
    const writable = grant.write();
    const current = () => input.isCurrent() && ready(writable);
    const { scope, providerId, memberId, budget } = grant;
    const bind = createGuestProviderRouteBinder({
      readProviders: () => scope.readProviders(),
      guestAccess: () => current() ? { memberId, providerId } : null,
      ownerAllowed: () => false,
      providerAllowed: id => id === providerId && current(),
      modelAccess: {
        read: () => scope.models.read(providerId, memberId),
        allows: (id, model) => grant.matches(id, model),
      },
      memberBudgetDenial: (id, model) => budget.denial(id, model, memberId),
      memberBudgetAllows: async (id, model) => current() && budget.allows(id, model, memberId),
      recordRequestUsage: (_controller, id, kind, sample) => grant.record({
        providerId: id, kind, memberKey: 'local', samples: [{ ...sample, turns: 0, sdkCostUsd: 0 }],
      }, writable),
    });
    const route = await bind({ ...input, isCurrent: current });
    if (!route) return null;
    if (!current()) {
      route.release();
      return null;
    }
    const bound = () => current() && !!guestProviderRouteForToken(route.routeToken);
    return {
      ...route,
      allowsModel: async model => bound() && await route.allowsModel?.(model) === true && bound(),
    };
  };

  function captureGuestExecution(controller: string): GuestExecution {
    const grant = capture(controller);
    const writable = grant.write();
    return {
      current: () => ready(writable),
      recordGuestUsage(peer, sample) {
        if (controller !== peer) expired();
        grant.record(sample, writable);
      },
    };
  }

  const aborts = createReshareAborts(live);
  const batches = createProviderShareReshareSync(controller => {
    const grant = capture(controller);
    const store = requireReshares(grant.scope);
    const owner = lifetime(grant.scope);
    const writable = grant.write();
    const confirm = () => {
      grant.check();
      if (grant.scope.reshares !== store) expired();
    };
    const check = () => {
      writable();
      if (grant.scope.reshares !== store) expired();
    };
    return {
      revision: grant.revision, check, confirm,
      retry(peer) {
        const work = aborts.drain(grant.scope, store, row => sameProviderShareResharePeer(row, peer), 'start');
        void work?.catch(error => store.warn(error));
      },
      blocked(peer) {
        const pending = aborts.select(grant.scope, row => sameProviderShareResharePeer(row, peer));
        return new Set(pending.map(item => item.record.key));
      },
      read: () => store.read(),
      sync: (peer, entries) => store.sync(peer, entries, Date.now(), check),
      published(result) {
        aborts.remember(grant.scope, owner, result.droppedApproved);
        const dropped = new Set(result.droppedApproved.map(row => row.id));
        void aborts.drain(grant.scope, store, row => dropped.has(row.id), 'start')?.catch(error => store.warn(error));
        confirm();
        if (result.added.length) store.requested(result.added);
        else if (result.changed) store.changed();
      },
    };
  });

  const reshare: Required<NonNullable<RemoteAgentHostDeps['reshare']>> = {
    sync: batches.sync,
    canUse(controller) {
      return ready(() => {
        const { scope } = capture(controller);
        requireReshares(scope);
        lifetime(scope);
      });
    },
    allows(controller, key) {
      const peer = providerShareResharePeerOf(controller);
      if (!peer || !key) return false;
      try {
        const grant = capture(controller);
        const store = requireReshares(grant.scope);
        if (aborts.select(grant.scope, row => sameProviderShareResharePeer(row, peer) && row.key === key).length) return false;
        return store.read().some(record => sameProviderShareResharePeer(record, peer) &&
          record.key === key && record.state === 'approved') && ready(grant.check);
      } catch { return false; }
    },
  };

  const pruneReshares: ShareMemberEffects['pruneReshares'] = async (match, check) => {
    check();
    const scope = live() ?? unavailable();
    const store = requireReshares(scope);
    const owner = lifetime(scope);
    const current = scope.captureOwner();
    const writable = scope.captureWritable();
    const guard = () => {
      check();
      current();
      writable();
      if (live() !== scope || scope.reshares !== store) expired();
    };
    guard();
    const removed = await store.prune(match, guard);
    aborts.remember(scope, owner, removed);
    const stopping = aborts.drain(scope, store, match);
    try {
      if (removed.length) {
        guard();
        store.changed();
      }
    } finally {
      await stopping;
    }
    guard();
  };

  return { providerAccess, bindGuestProviderRoute, captureGuestExecution, reshare, pruneReshares };
}
