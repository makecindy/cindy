import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { isProviderSharePeer, isScopedPeer } from '@cindy/device-link';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { readTurnUsageResetAt } from '../../../../../desktop/src/main/goal-host/usageLimit.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { readModelGroupReserveForDispatch } from '../../../../../desktop/src/main/model-groups/sessionBindings.js';
import type { createProviderGroupBindings } from '../../../../../desktop/src/main/provider-group/bindings.js';
import { writeProviderGroupCooling } from '../../../../../desktop/src/main/provider-group/coolingStore.js';
import { decideProviderGroupFailure, providerGroupFailureSignals, providerGroupUnavailableError } from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../../../../../desktop/src/main/provider-group/router.js';
import type { ProviderGroupRuntime, ProviderGroupRuntimePorts } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import { readProviderGroupSessionRow, type ProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { createProviderGroupStore } from '../../../../../desktop/src/main/provider-group/storeCore.js';
import { apiKeyPoolAllowsAutoSwitch } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { providerGroupBindingMatchesLocation } from '../../../../../desktop/src/shared/providerGroup.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import { isMixedOpenAiPoolRoute } from '../../send-preflight.js';
import { reserveMixedAccount, type AcquireMixedAccount } from './mixedPoolCore.js';

type Check = () => void;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Scheduling = Pick<ProviderGroupRuntimePorts, 'readSubscriptionPoolScheduling' | 'readSubscriptionPoolModelAvailability'
  | 'onSubscriptionAccountsChanged' | 'captureShareRecovery' | 'prepareGroup' | 'writeCooling'>;

export interface ExecutionStorage {
  groups: ReturnType<typeof createProviderGroupStore>;
  bindings: ReturnType<typeof createProviderGroupBindings>;
}

export interface ExecutionRoute {
  providerId: string;
  agentDeviceId: string | null;
  memberKey?: string;
  accountId?: string;
  apiConnectionId?: string;
}

export interface ExecutionTurn {
  sessionId: string;
  source: ReturnType<typeof getDeviceLinkInvokeContext>;
  phase: 'first' | 'continue' | 'retry';
  row: ProviderGroupSessionRow;
  signal: AbortSignal;
  assertSessionCurrent(): void;
  assertCallerCurrent(): void;
  registerReplyCheck(check: () => boolean): void;
}

interface Target {
  assertCurrent(): void;
  persistRoute(check: Check): Promise<void>;
  release(): void;
}

export interface ProviderExecutionPorts {
  profileDir: string;
  admission(): Lease | null;
  held(): boolean;
  holdGeneration(): number;
  assertExclusiveWriter(): void;
  assertDeviceAuthorized(peer: string, channel: string, sessionId: string, source: NonNullable<ExecutionTurn['source']>): void;
  storage: ExecutionStorage;
  subscriptions: Omit<Scheduling, 'prepareGroup' | 'writeCooling'>;
  prepareGroup(providerId: string, check: Check): Promise<void>;
  acquireAccount: AcquireMixedAccount;
  reserveTarget(turn: ExecutionTurn, route: Readonly<ExecutionRoute>, check: Check): Promise<Target | null>;
  isRunning(sessionId: string): boolean;
  createRuntime(input: {
    groups: ExecutionStorage['groups'];
    listBindings: ProviderGroupRuntimePorts['listBindings'];
    scheduling: Scheduling;
  }): ProviderGroupRuntime & {
    captureRemoteAccess(id: string): () => boolean;
    supportsExecution(storage: ExecutionStorage, scheduling: Scheduling): boolean;
  };
}

type Settlement<T> = { kind: 'completed'; result: T } | { kind: 'not-started'; error: unknown };
type Dispatch<T> = (route: Readonly<ExecutionRoute>, beforeSend: Check) => Promise<Settlement<T>>;

function refused(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
}

export function createProviderExecutionCore(ports: ProviderExecutionPorts) {
  const { groups, bindings } = ports.storage;
  const owner = activeOwnerScopeKey(), db = getCurrentDbClientSnapshot() ?? refused();
  const profile = realpathSync.native(ports.profileDir), lease = ports.admission() ?? refused();
  const inFlight = new Set<string>(), running = new Set<string>();
  const turns = new AsyncLocalStorage<{ check: Check; cooling?: Parameters<Scheduling['writeCooling']>[0] }>();
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  const scheduling: Scheduling = {
    ...ports.subscriptions,
    onSubscriptionAccountsChanged(listener) {
      if (closed || unsubscribe) refused();
      const off = ports.subscriptions.onSubscriptionAccountsChanged(listener);
      unsubscribe = () => { unsubscribe = undefined; off(); };
      return unsubscribe;
    },
    async prepareGroup(id) {
      const { check } = turns.getStore() ?? refused();
      check();
      await ports.prepareGroup(id, check);
      check();
    },
    writeCooling(value) {
      const turn = turns.getStore();
      if (turn) turn.cooling = value;
    },
  };
  if (!scheduling.readSubscriptionPoolScheduling || !scheduling.readSubscriptionPoolModelAvailability
    || !ports.subscriptions.onSubscriptionAccountsChanged || !ports.acquireAccount || !ports.prepareGroup || !ports.reserveTarget) refused();
  const runtime = ports.createRuntime({ groups, listBindings: bindings.listProviderGroupBindings, scheduling });
  if (!runtime.supportsExecution(ports.storage, scheduling)) refused();
  runtime.setTurnProbe(id => running.has(id) || ports.isRunning(id));

  async function execute<T>(input: ExecutionTurn, dispatch: Dispatch<T>): Promise<T> {
    const { sessionId: id, phase, signal } = input;
    const row = { ...input.row };
    const { agentKind, model, sdkSessionId: nativeId } = row;
    const source = getDeviceLinkInvokeContext();
    const peer = source?.controllerDeviceId, channel = source?.channel;
    if (closed || source !== input.source || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== db
      || isAppSessionBoundaryPending() || ports.held() || ports.admission() !== lease) refused();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !['first', 'continue', 'retry'].includes(phase) || !model || !row.providerId || row.remoteHostId || inFlight.has(id) || ports.isRunning(id)
      || (phase === 'first' && nativeId) || (source && (!peer?.trim() || !channel || source.sharedTask
        || isScopedPeer(peer) || isProviderSharePeer(peer)))) refused();
    const generation = ports.holdGeneration();
    const admission = captureDomainAdmission(profile, lease);
    const scope = runtime.ownerScope();
    const sourceCurrent = peer ? runtime.captureRemoteAccess(peer) : undefined;
    let destination: (() => boolean) | undefined;
    let active = true;
    function delivery() {
      signal.throwIfAborted();
      input.assertCallerCurrent();
      if (closed || ports.admission() !== lease || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner
        || db.userId !== getActiveDataOwnerPushStamp().dataOwnerId || getCurrentDbClientSnapshot() !== db
        || realpathSync.native(getUserDataDir()) !== profile || !scope.isCurrent()
        || (sourceCurrent && !sourceCurrent()) || (destination && !destination())) refused();
      if (source && peer && channel) ports.assertDeviceAuthorized(peer, channel, id, source);
      (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
    }
    function receipt() {
      delivery();
      input.assertSessionCurrent();
      ports.assertExclusiveWriter();
    }
    function write() {
      delivery();
      if (!active || ports.held() || ports.holdGeneration() !== generation || getDeviceLinkInvokeContext() !== source) refused();
      admission();
      input.assertSessionCurrent();
      ports.assertExclusiveWriter();
    }
    write();
    inFlight.add(id);
    try {
      return await turns.run({ check: write }, async () => {
        const state = turns.getStore()!;
        async function flush() {
          if (!state.cooling) return;
          write();
          const value = state.cooling;
          delete state.cooling;
          await writeProviderGroupCooling(value, write);
          write();
        }
        async function verifyRoute(expected: ProviderGroupSessionRow) {
          const stored = await readProviderGroupSessionRow(db.client.drizzle, id);
          write();
          if (!isDeepStrictEqual(stored, expected)) refused();
        }
        await verifyRoute(row);
        const original = bindings.readProviderGroupBinding(id);
        const providerId = original?.providerId ?? row.providerId!;
        if (original?.groupDeviceId || (original && !providerGroupBindingMatchesLocation(original, row))
          || (!original && row.agentDeviceId)) refused();
        const config = groups.readProviderGroup(providerId);
        const mixed = isMixedOpenAiPoolRoute(id, providerId, nativeId);
        const connections = new Map(config?.members.flatMap(member =>
          member.kind === 'device' && member.agentDeviceId ? [[member.agentDeviceId, runtime.captureRemoteAccess(member.agentDeviceId)] as const] : []));
        if ((original && !config) || (config && (config.localAccountIds?.length || bindings.isProviderGroupReleased(id, { providerId })))
          || (!config && !mixed)) refused();
        const resuming = !!nativeId || phase === 'continue';
        const reservePercent = await readModelGroupReserveForDispatch(id, providerId, model);
        const excluded = new Set<string>(), accounts = new Set<string>();
        let expected = original;
        function current() {
          write();
          if ((config && bindings.isProviderGroupReleased(id, { providerId })) || (!config && !isMixedOpenAiPoolRoute(id, providerId, nativeId))
            || !isDeepStrictEqual(groups.readProviderGroup(providerId), config)
            || !isDeepStrictEqual(bindings.readProviderGroupBinding(id), expected)) refused();
        }
        const { router } = scope;
        router.resetTurn(id);
        for (;;) {
          current();
          const route: ExecutionRoute = { providerId, agentDeviceId: null };
          if (config) {
            const exclude = new Set(excluded);
            if (accounts.size && !excluded.has('local') && !config.autoSwitch) {
              for (const member of config.members) if (member.kind !== 'local') exclude.add(member.key);
            }
            if (resuming || (original && !excluded.size)) {
              for (const member of config.members) if (member.key !== (original?.memberKey ?? 'local')) exclude.add(member.key);
            }
            const pick = await router.pick({ providerId, model, agentKind, reservePercent, exclude,
              ...(peer ? { ownComputer: true } : { localTask: true }), fresh: true, reserveFor: id });
            await flush();
            current();
            if (pick.kind === 'unavailable') throw providerGroupUnavailableError(pick);
            if (pick.kind !== 'member' || pick.member.kind === 'share' || exclude.has(pick.member.key)
              || pick.resolved.find(r => r.member.key === pick.member.key)?.providerContinuity?.stale) refused();
            route.memberKey = pick.member.key;
            route.providerId = pick.member.providerId;
            route.agentDeviceId = pick.member.agentDeviceId;
          }
          destination = route.agentDeviceId ? connections.get(route.agentDeviceId) ?? refused() : undefined;
          current();
          const needsAccount = !route.agentDeviceId && isMixedOpenAiPoolRoute(id, route.providerId, nativeId);
          const target = await ports.reserveTarget(input, Object.freeze({ ...route }), current) ?? refused();
          let account: Awaited<ReturnType<typeof reserveMixedAccount>> | undefined;
          let live = true, failed = false;
          function selected() {
            if (!live || (!route.agentDeviceId && needsAccount !== isMixedOpenAiPoolRoute(id, route.providerId, nativeId))) refused();
            current();
            target.assertCurrent();
          }
          try {
            selected();
            if (needsAccount) {
              const allowExhaustion = !resuming && route.memberKey === 'local' && !!config?.autoSwitch
                && config.members.some(member => member.kind === 'device' && !excluded.has(member.key));
              account = await reserveMixedAccount({ sessionId: id, providerId: route.providerId, model, nativeId, allowExhaustion,
                agent: agentKind, remote: !!peer, resuming, reservePercent, exclude: accounts }, ports.acquireAccount, selected);
              if (!account) {
                selected();
                excluded.add('local');
                router.markTried(id, 'local');
                router.releaseReservation?.(id);
                continue;
              }
              route.accountId = account.accountId;
              route.apiConnectionId = account.apiConnectionId;
            }
            selected();
            if (route.memberKey && expected?.memberKey !== route.memberKey) {
              const memberKey = route.memberKey;
              await bindings.writeProviderGroupBinding(id, { providerId, memberKey }, Date.now(), () => {
                write();
                target.assertCurrent();
                if (!isDeepStrictEqual(groups.readProviderGroup(providerId), config)
                  || bindings.isProviderGroupReleased(id, { providerId })) refused();
              }, expected);
              expected = bindings.readProviderGroupBinding(id);
              if (expected?.providerId !== providerId || expected.memberKey !== memberKey || expected.groupDeviceId) refused();
            }
            selected();
            await target.persistRoute(selected);
            await verifyRoute({ ...row, providerId: route.providerId, agentDeviceId: route.agentDeviceId });
            const check = () => { selected(); account?.dispatch(); };
            check();
            running.add(id);
            router.releaseReservation?.(id);
            let sent = false;
            const result = await dispatch(Object.freeze(route), () => {
              if (sent) refused();
              check();
              sent = true;
            });
            if (result.kind === 'completed') {
              if (!sent) refused();
              receipt();
              input.registerReplyCheck(() => { try { receipt(); return true; } catch { return false; } });
              if (account && !ports.held() && ports.holdGeneration() === generation) account.success();
              receipt();
              return result.result;
            }
            if (result.kind !== 'not-started') refused();
            if (route.agentDeviceId) {
              if (destination?.()) check();
              live = false;
              destination = undefined;
              current();
              await verifyRoute({ ...row, providerId: route.providerId, agentDeviceId: route.agentDeviceId });
              current();
            } else check();
            const signals = providerGroupFailureSignals(result.error);
            const decision = decideProviderGroupFailure(signals, 'start');
            const retryAccount = account?.failure(result.error);
            if (decision.action !== 'switch' || resuming) throw result.error;
            if (account && retryAccount && apiKeyPoolAllowsAutoSwitch(route.providerId)) {
              accounts.add(account.accountId);
              continue;
            }
            if (!config?.autoSwitch || !route.memberKey) throw result.error;
            excluded.add(route.memberKey);
            router.markTried(id, route.memberKey);
            if (decision.cool) {
              const now = Date.now(), limit = decision.cause === 'usage-limit';
              const resetAt = limit ? readTurnUsageResetAt(signals, now) : null;
              const until = resetAt && resetAt > now
                ? resetAt : now + (limit ? PROVIDER_GROUP_DEFAULT_COOLDOWN_MS : PROVIDER_GROUP_FAILURE_COOLDOWN_MS);
              router.markCooling(providerId, route.memberKey, until, decision.cause === 'auth' ? undefined : model);
              await flush();
            }
            runtime.directory.invalidate(route.agentDeviceId ?? '', { providerIds: [route.providerId] });
          } catch (error) {
            failed = true;
            throw error;
          } finally {
            live = false;
            running.delete(id);
            try {
              try { account?.release(); } finally { target.release(); }
            } catch (error) {
              if (!failed) throw error;
            }
          }
        }
      });
    } finally {
      active = false;
      inFlight.delete(id);
      scope.router.releaseReservation?.(id);
      scope.router.resetTurn(id);
    }
  }
  return { runtime, execute, close() { closed = true; unsubscribe?.(); } };
}
