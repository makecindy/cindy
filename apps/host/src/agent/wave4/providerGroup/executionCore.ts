import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { isProviderSharePeer, isScopedPeer } from '@cindy/device-link';
import { formatUnavailableModelGroup, isAcpSourceUnavailableError } from '@cindy/maker-shared/error-redaction';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { readTurnUsageResetAt } from '../../../../../desktop/src/main/goal-host/usageLimit.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import type { AutoRetryOutcome } from '../../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import type { InterruptedTurnErrorSignals } from '../../../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.js';
import { readModelGroupReservePolicyForDispatch } from '../../../../../desktop/src/main/model-groups/sessionBindings.js';
import { createAccountSwitchRounds } from '../../../../../desktop/src/main/provider-group/accountSwitchRoundsCore.js';
import type { createProviderGroupBindings } from '../../../../../desktop/src/main/provider-group/bindings.js';
import type { ProviderGroupRuntime, ProviderGroupRuntimePorts } from '../../../../../desktop/src/main/provider-group/runtimeCore.js';
import {
  ProviderGroupMemberBlockedError, decideProviderGroupFailure, providerGroupFailureSignals, providerGroupUnavailableError,
  type ProviderGroupFailureDecision,
} from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import { PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../../../../../desktop/src/main/provider-group/router.js';
import {
  PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS, type ProviderGroupEligibilityContext, type ProviderGroupTurnErrorHooks,
} from '../../../../../desktop/src/main/provider-group/service.js';
import {
  localGroupMemberKey, readProviderGroupSessionRow, withTimeout, type ProviderGroupMemberLocator, type ProviderGroupSessionRow,
} from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { createProviderGroupStore } from '../../../../../desktop/src/main/provider-group/storeCore.js';
import { apiKeyPoolAllowsAutoSwitch, migratedLocalAccountGroup } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { USAGE_LIMIT_RESET_AUTO_RESUME_REASON, type AutoResumeInfo } from '../../../../../desktop/src/shared/agentInputQueue.js';
import { isPluginGroupProviderId } from '../../../../../desktop/src/shared/pluginGroupIdentity.js';
import { providerGroupBindingMatchesLocation, type ProviderGroupConfig, type ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../../../../desktop/src/shared/providerShare.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import { isMixedOpenAiPoolRoute } from '../../send-preflight.js';
import { reserveMixedAccount, type AcquireMixedAccount } from './mixedPoolCore.js';
import { createProviderGroupContinuity, type ProviderGroupSleep } from './continuityCore.js';
import type { ProviderGroupShareAdmission, ProviderGroupShareHandoff } from './shareHandoffCore.js';
import { isSharedTaskAuthorizationDenied } from '../../../../../desktop/src/main/remote-agent/controller/poller.js';
import type { ProviderGroupHostEligibilityContext } from './ownerLoadCore.js';
import type { ProviderGroupHostRebalance } from './rebalanceCore.js';
import { moveForRebalance, moveToMember, type ProviderGroupMemberMove, type ProviderGroupRebalanceMove, type ProviderGroupRelocation } from './rebalanceMoveCore.js';
import {
  clearProviderGroupBindingAtomic,
  isProvablyStaleLocalProviderGroupBinding,
} from './bindingClearCore.js';

type Check = () => void;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Scheduling = Pick<ProviderGroupRuntimePorts, 'readSubscriptionPoolScheduling' | 'readSubscriptionPoolModelAvailability'
  | 'onSubscriptionAccountsChanged' | 'captureShareRecovery' | 'prepareGroup' | 'writeCooling'>;

export interface ExecutionStorage {
  groups: Pick<ReturnType<typeof createProviderGroupStore>, 'listProviderGroups' | 'readProviderGroup'>;
  bindings: Pick<ReturnType<typeof createProviderGroupBindings>,
    'readProviderGroupBinding' | 'writeProviderGroupBinding' | 'isProviderGroupReleased' | 'listProviderGroupBindings'>
    & Partial<Pick<ReturnType<typeof createProviderGroupBindings>, 'listRemoteProviderGroupBindings'>>;
  withWriter?<T>(task: () => Promise<T>): Promise<T>;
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
  clientId?: string;
  scheduled?: boolean;
  signal: AbortSignal;
  assertSessionCurrent(): void;
  assertCallerCurrent(): void;
  registerReplyCheck(check: () => boolean): void;
}

export interface ExecutionRouteRow {
  readonly providerId: string | null;
  readonly agentDeviceId: string | null;
}

export interface ExecutionTarget {
  assertCurrent(): void;
  persistRoute(check: Check): Promise<void>;
  release(): void;
}

export type ExecutionRuntime = ProviderGroupRuntime & {
  captureRemoteAccess(id: string): () => boolean;
  supportsExecution(storage: ExecutionStorage, scheduling: Scheduling): boolean;
};

export interface ProviderGroupRecoveryLease {
  leaseRecovery(sessionId: string, token: number): object | null;
  isLeaseCurrent(sessionId: string, lease: object): boolean;
  rearmContinue(sessionId: string, lease: object, resumeAt: number | null): number | null;
  continueSession(sessionId: string, token: number, info: AutoResumeInfo): Promise<AutoRetryOutcome>;
  cancelContinue(sessionId: string, token: number): void;
}

export interface ProviderGroupTurnExecutor {
  mayHandleTurnError(sessionId: string, signals: InterruptedTurnErrorSignals): boolean;
  onTurnError(sessionId: string, signals: InterruptedTurnErrorSignals, token: number, hooks: ProviderGroupTurnErrorHooks): Promise<void>;
}

export interface ProviderGroupAccountSwitch {
  multiAccountTurn(sessionId: string): boolean;
  read(sessionId: string): Promise<string | null>;
}

export interface ProviderExecutionSources {
  assertDeviceAuthorized(peer: string, channel: string, sessionId: string, source: NonNullable<ExecutionTurn['source']>): void;
  acquireAccount: AcquireMixedAccount;
  reserveTarget(turn: ExecutionTurn, route: Readonly<ExecutionRoute>, check: Check, confirmed: ExecutionRouteRow): Promise<ExecutionTarget | null>;
  isMakerTurnRunning(sessionId: string): boolean;
  relocate?(sessionId: string, route: ProviderGroupRelocation, check: Check): Promise<void>;
  sleep?: ProviderGroupSleep;
  readBoundSubscriptionBelowReserve?(providerId: string, sessionId: string, model: string, reservePercent: number,
    nativeSessionId?: string | null): Promise<boolean | undefined>;
  recoveryLease?: ProviderGroupRecoveryLease;
  accountSwitch?: ProviderGroupAccountSwitch;
  shareHandoff?: Pick<ProviderGroupShareHandoff, 'unreachable' | 'admit' | 'handoff' | 'authorized' | 'release' | 'leave'>;
}

export interface ProviderExecutionPorts extends ProviderExecutionSources {
  isEligible(sessionId: string, context: ProviderGroupHostEligibilityContext): Promise<boolean>;
  profileDir: string;
  admission(): Lease | null;
  held(): boolean;
  holdGeneration(): number;
  live(): boolean;
  assertExclusiveWriter(): void;
  storage: ExecutionStorage;
  locator: ProviderGroupMemberLocator;
  runtime: ExecutionRuntime;
  scheduling: Scheduling;
  rebalance: Pick<ProviderGroupHostRebalance, 'plan' | 'failed'>;
}

export interface ProviderExecutionCore extends ProviderGroupTurnExecutor {
  readonly runtime: ExecutionRuntime;
  execute<T>(input: ExecutionTurn, dispatch: Dispatch<T>): Promise<T>;
  isRunning(sessionId: string): boolean;
  close(): Promise<void>;
}

interface Caller {
  readonly sessionId: string;
  readonly signal: AbortSignal;
  readonly source: ReturnType<typeof getDeviceLinkInvokeContext>;
  assertCallerCurrent(): void;
  assertSessionCurrent(): void;
}

type Settlement<T> = { kind: 'completed'; result: T } | { kind: 'not-started'; error: unknown };
type Switching = ProviderGroupFailureDecision & { action: 'switch' };
type Recovery = { route: ExecutionRoute & { memberKey: string }; decision: Switching; signals: InterruptedTurnErrorSignals; error: unknown };
type Router = ReturnType<ExecutionRuntime['ownerScope']>['router'];
type Binding = ReturnType<ExecutionStorage['bindings']['readProviderGroupBinding']>;
type ContinueNotice = Pick<AutoResumeInfo, 'agentSwitch' | 'agentReconnect'>;
type Settled = { kind: 'declined' } | { kind: 'continue'; token: number; notice: ContinueNotice; mayContinue(): Promise<boolean> } | { kind: 'hand-back'; token: number; accountsExhausted: boolean };
export type Dispatch<T> = (route: Readonly<ExecutionRoute>, beforeSend: Check) => Promise<Settlement<T>>;

const sharedKeys = (config: ProviderGroupConfig): ReadonlySet<string> =>
  new Set(config.members.flatMap(member => member.kind === 'share' ? [member.key] : []));
const routeRow = (route: ExecutionRouteRow): ExecutionRouteRow =>
  Object.freeze({ providerId: route.providerId, agentDeviceId: route.agentDeviceId });

type BoundMember = { providerId: string; memberKey: string; groupDeviceId?: string } | null;
const sameMember = (a: BoundMember, b: BoundMember) =>
  a?.providerId === b?.providerId && a?.memberKey === b?.memberKey && (a?.groupDeviceId ?? null) === (b?.groupDeviceId ?? null);

function refused(): never {
  throw new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
}

export function createProviderExecutionCore(ports: ProviderExecutionPorts): ProviderExecutionCore {
  const { groups, bindings } = ports.storage;
  const { runtime, scheduling } = ports;
  const owner = activeOwnerScopeKey(), db = getCurrentDbClientSnapshot() ?? refused();
  const profile = realpathSync.native(ports.profileDir), lease = ports.admission() ?? refused();
  const inFlight = new Set<string>(), running = new Set<string>();
  const beforeSend = new Set<Promise<void>>();
  const stopping = new AbortController();
  const continuity = createProviderGroupContinuity(ports.sleep);
  const accountRounds = createAccountSwitchRounds(Date.now);
  const accountFailure = ({ cause }: Switching) => cause === 'usage-limit' || cause === 'auth' || cause === 'overload';
  const readAccountSwitch = (id: string, decision: Switching) => ports.accountSwitch && accountFailure(decision)
    ? accountRounds.untried(id, ports.accountSwitch.read(id)) : Promise.resolve(null);
  const unreachable = (sessionId: string, config: ProviderGroupConfig, agentKind: string, model: string): ReadonlySet<string> =>
    ports.shareHandoff?.unreachable(config, { sessionId, agentKind, model })
    ?? sharedKeys(config);
  let closed = false;
  function track() {
    let settle!: () => void;
    const pending = new Promise<void>(resolve => { settle = resolve; });
    beforeSend.add(pending);
    return () => { if (beforeSend.delete(pending)) settle(); };
  }
  async function drained() {
    while (beforeSend.size) await Promise.all(beforeSend);
  }
  if (!ports.live() || !scheduling.readSubscriptionPoolScheduling || !scheduling.readSubscriptionPoolModelAvailability
    || !scheduling.onSubscriptionAccountsChanged || !scheduling.prepareGroup || !scheduling.writeCooling
    || !ports.acquireAccount || !ports.reserveTarget || !runtime.supportsExecution(ports.storage, scheduling)) refused();

  function checkpoints(caller: Caller) {
    const { sessionId: id, signal, source } = caller;
    const peer = source?.controllerDeviceId, channel = source?.channel;
    const generation = ports.holdGeneration();
    const admission = captureDomainAdmission(profile, lease);
    const scope = runtime.ownerScope();
    const sourceCurrent = peer ? runtime.captureRemoteAccess(peer) : undefined;
    const state = { active: true, destination: undefined as (() => boolean) | undefined };
    function delivery() {
      signal.throwIfAborted();
      caller.assertCallerCurrent();
      if (ports.admission() !== lease || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner
        || db.userId !== getActiveDataOwnerPushStamp().dataOwnerId || getCurrentDbClientSnapshot() !== db
        || realpathSync.native(getUserDataDir()) !== profile
        || (sourceCurrent && !sourceCurrent()) || (state.destination && !state.destination())) refused();
      if (source && peer && channel) ports.assertDeviceAuthorized(peer, channel, id, source);
      (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
    }
    function receipt() {
      delivery();
      caller.assertSessionCurrent();
      ports.assertExclusiveWriter();
    }
    function write() {
      delivery();
      if (!state.active || closed || !ports.live() || !scope.isCurrent() || ports.held() || ports.holdGeneration() !== generation
        || getDeviceLinkInvokeContext() !== source) refused();
      admission();
      caller.assertSessionCurrent();
      ports.assertExclusiveWriter();
    }
    return { state, scope, generation, receipt, write };
  }

  function grouped(write: Check, id: string, providerId: string, config: ReturnType<typeof groups.readProviderGroup>,
    mixed: () => boolean, expected: () => Binding) {
    function stable() {
      write();
      if ((config && bindings.isProviderGroupReleased(id, { providerId })) || (!config && !mixed())
        || !isDeepStrictEqual(groups.readProviderGroup(providerId), config)) refused();
    }
    function current() {
      stable();
      if (!isDeepStrictEqual(bindings.readProviderGroupBinding(id), expected())) refused();
    }
    return { stable, current };
  }

  function cooling(router: Router, providerId: string, model: string) {
    return (memberKey: string, decision: Switching, signals: InterruptedTurnErrorSignals) => {
      const now = Date.now(), limit = decision.cause === 'usage-limit';
      const resetAt = limit ? readTurnUsageResetAt(signals, now) : null;
      const until = resetAt && resetAt > now
        ? resetAt : now + (limit ? PROVIDER_GROUP_DEFAULT_COOLDOWN_MS : PROVIDER_GROUP_FAILURE_COOLDOWN_MS);
      router.markCooling(providerId, memberKey, until, decision.cause === 'auth' ? undefined : model, decision.cause);
    };
  }

  function mover(id: string, providerId: string, row: { agentKind: ProviderGroupSessionRow['agentKind']; model: string }, stable: Check,
    relocate: NonNullable<ProviderExecutionSources['relocate']>, stayed: (binding: Binding) => void) {
    return (from: string, restorable: (key: string) => boolean) => async (target: ProviderGroupMember) => {
      const move: ProviderGroupMemberMove = await moveToMember({
        check: stable,
        readBinding: () => bindings.readProviderGroupBinding(id),
        writeBinding: (binding, check, previous, at = Date.now()) => bindings.writeProviderGroupBinding(id, binding, at, check, previous),
        readRow: () => readProviderGroupSessionRow(db.client.drizzle, id),
        relocate: (route, check) => relocate(id, route, check),
      }, { providerId, from, to: target, row, locate: next => localGroupMemberKey(ports.locator, providerId, next), restorable });
      if (move.moved) return { moved: true as const, value: move };
      const binding = bindings.readProviderGroupBinding(id);
      stayed(binding);
      stable();
      if (!move.current || binding?.providerId !== providerId || binding.memberKey !== from || binding.groupDeviceId) refused();
      return { moved: false as const, error: move.error };
    };
  }

  async function execute<T>(input: ExecutionTurn, dispatch: Dispatch<T>): Promise<T> {
    const { sessionId: id, phase, signal } = input;
    let row = { ...input.row };
    const { agentKind } = row;
    const model = row.model ?? refused();
    let nativeId = row.sdkSessionId;
    const source = getDeviceLinkInvokeContext();
    const peer = source?.controllerDeviceId, channel = source?.channel;
    if (closed || !ports.live() || source !== input.source || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== db
      || isAppSessionBoundaryPending() || ports.held() || ports.admission() !== lease) refused();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !['first', 'continue', 'retry'].includes(phase) || !model || !row.providerId || row.remoteHostId || inFlight.has(id) || ports.isMakerTurnRunning(id)
      || (phase === 'first' && nativeId) || (source && (!peer?.trim() || !channel || source.sharedTask
        || isScopedPeer(peer) || isProviderSharePeer(peer)))) refused();
    const guard = checkpoints(input);
    const { scope, generation, receipt, write } = guard;
    write();
    inFlight.add(id);
    let handOff: (() => void) | null = track();
    try {
      async function verifyRoute(expected: ProviderGroupSessionRow) {
        const stored = await readProviderGroupSessionRow(db.client.drizzle, id);
        write();
        if (!isDeepStrictEqual(stored, expected)) refused();
      }
      await verifyRoute(row);
      let confirmed = routeRow(row);
      let original = bindings.readProviderGroupBinding(id);
      let currentProviderId = original?.providerId ?? row.providerId!;
      let currentConfig = groups.readProviderGroup(currentProviderId);
      function adoptable() {
        write();
        if (!isDeepStrictEqual(groups.readProviderGroup(currentProviderId), currentConfig)
          || bindings.isProviderGroupReleased(id, { providerId: currentProviderId })) refused();
      }
      if (original && currentConfig && !original.groupDeviceId && !providerGroupBindingMatchesLocation(original, row)
        && !bindings.isProviderGroupReleased(id, { providerId: currentProviderId })) {
        const stale = original;
        const actual = await localGroupMemberKey(ports.locator, currentProviderId, row);
        adoptable();
        if (actual && currentConfig.members.some(member => member.key === actual)) {
          await bindings.writeProviderGroupBinding(id, { providerId: currentProviderId, memberKey: actual }, Date.now(), adoptable, stale);
          adoptable();
          original = bindings.readProviderGroupBinding(id);
          if (original?.providerId !== currentProviderId || original.memberKey !== actual || original.groupDeviceId) refused();
        }
      }
      if (original && isProvablyStaleLocalProviderGroupBinding(original, row, groups.readProviderGroup)) {
        const stale = original;
        if (!ports.storage.withWriter) refused();
        await verifyRoute(row);
        await ports.storage.withWriter(async () => {
          write();
          const current = bindings.readProviderGroupBinding(id);
          if (!current) return;
          if (!isDeepStrictEqual(current, stale)) refused();
          await clearProviderGroupBindingAtomic({
            readBinding: bindings.readProviderGroupBinding,
            ...(bindings.listRemoteProviderGroupBindings
              ? { readRemoteBinding: sessionId => bindings.listRemoteProviderGroupBindings!()[sessionId] ?? null }
              : {}),
            writeBinding: bindings.writeProviderGroupBinding,
          }, id, stale, write, Date.now());
          write();
        });
        write();
        original = bindings.readProviderGroupBinding(id);
        if (original) refused();
        currentProviderId = row.providerId!;
        currentConfig = groups.readProviderGroup(currentProviderId);
      }
      const providerId = currentProviderId;
      const config = currentConfig;
      function located() {
        if (original?.groupDeviceId || (original && (original.providerId !== providerId || !providerGroupBindingMatchesLocation(original, row)))
          || (!original && row.agentDeviceId)) refused();
      }
      located();
      const mixed = isMixedOpenAiPoolRoute(id, providerId, nativeId);
      const connections = new Map(config?.members.flatMap(member =>
        member.kind === 'device' && member.agentDeviceId ? [[member.agentDeviceId, runtime.captureRemoteAccess(member.agentDeviceId)] as const] : []));
      if ((original && !config) || (config && (config.localAccountIds?.length || bindings.isProviderGroupReleased(id, { providerId })))
        || (!config && !mixed)) refused();
      const reserve = await readModelGroupReservePolicyForDispatch(id, providerId, model);
      const reservePercent = reserve?.percent;
      const excluded = new Set<string>(), accounts = new Set<string>();
      let expected = original;
      const { stable, current } = grouped(write, id, providerId, config, () => isMixedOpenAiPoolRoute(id, providerId, nativeId), () => expected);
      current();
      const { router } = scope;
      router.resetTurn(id);
      const relocate = ports.relocate;
      const scoped = peer ? { ownComputer: true as const } : { localTask: true as const };
      const context: ProviderGroupEligibilityContext = {
        kind: 'before-send', ...(input.clientId ? { clientId: input.clientId } : {}), ...(input.scheduled ? { scheduled: true } : {}),
      };
      const cool = cooling(router, providerId, model);
      async function settleMove(move: ProviderGroupRebalanceMove) {
        const fresh = await readProviderGroupSessionRow(db.client.drizzle, id) ?? refused();
        write();
        if (fresh.agentKind !== agentKind || fresh.model !== model || fresh.remoteHostId
          || (move.moved && (fresh.providerId !== move.route.providerId || fresh.agentDeviceId !== move.route.agentDeviceId))) refused();
        const before = expected;
        row = { ...fresh };
        nativeId = row.sdkSessionId;
        original = expected = bindings.readProviderGroupBinding(id);
        if (move.moved ? !isDeepStrictEqual(original, move.binding)
          : !isDeepStrictEqual(routeRow(fresh), confirmed) || !sameMember(original, before)) refused();
        located();
        if (!move.moved) return;
        confirmed = routeRow(fresh);
        ports.shareHandoff?.leave(id);
      }
      const turn = config && relocate ? continuity.open({
        sessionId: id, providerId, config, agentKind, model, pick: { reservePercent, ...scoped },
        router, directory: runtime.directory, signal: AbortSignal.any([signal, stopping.signal]), check: current, cool,
        returned: device => connections.set(device, runtime.captureRemoteAccess(device)),
        unreachable: () => sharedKeys(config),
      }) : null;
      const member = (key: string) => config?.members.some(entry => entry.key === key) === true;
      const moveTo = mover(id, providerId, { agentKind, model }, stable, (...args) => relocate!(...args), binding => { expected = binding; });
      const belowReserve = (): never => throwIpcError('MODEL_SELECTION_UNAVAILABLE', formatUnavailableModelGroup('', ['belowReserve']));
      const failure = (signals: InterruptedTurnErrorSignals): ProviderGroupHostEligibilityContext =>
        ({ kind: 'failure', ...(signals.reason ? { reason: signals.reason } : {}) });
      let cleared = null as { binding: typeof expected; access: () => boolean } | null;
      async function moveAway(bound: ProviderGroupMember, eligible: boolean) {
        if (!turn || (!eligible && !reserve)) return;
        let below: boolean | undefined;
        const device = bound.agentDeviceId, local = ports.readBoundSubscriptionBelowReserve;
        const access = device ? runtime.captureRemoteAccess(device) : () => true;
        if (reserve && (device ? !isProviderShareAgentDeviceId(device) : local && !row.agentDeviceId)) {
          below = await withTimeout(device ? runtime.remoteClient().boundReserve(device, bound.providerId, id, model, reserve.percent)
            : local!(row.providerId!, id, model, reserve.percent, nativeId), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
          current();
          if (below === false) cleared = { binding: expected, access };
        }
        const away = below ? { reason: 'below-reserve' } : await turn.moveAwayReason(bound.key, below === false ? undefined : reserve?.percent);
        if (away === null) return;
        const reserveBlocked = away !== false && away.reason === 'below-reserve';
        if (reserveBlocked && (!eligible || reserve?.autoSwitch === false)) belowReserve();
        if (!eligible || away === false) return;
        let reason = away.reason;
        const fresh = !!bound.agentDeviceId && (reason === 'offline' || reason === 'unavailable');
        if (fresh) {
          const probed = await turn.probe(bound);
          if (probed === 'ok') return;
          reason = probed;
        }
        if (reason === 'offline' && await turn.awaitReturn(bound, { knownOffline: fresh, knownDown: true }) !== 'gone') return;
        const outcome = await turn.switchAway(bound.key, moveTo(bound.key, member));
        if (outcome.moved) return settleMove(outcome.value);
        if (outcome.failed) await settleMove({ moved: false });
        if (reserveBlocked) belowReserve();
      }
      async function recover({ route: failed, decision, signals, error }: Recovery) {
        const target = { key: failed.memberKey, providerId: failed.providerId, agentDeviceId: failed.agentDeviceId };
        const eligible = await ports.isEligible(id, failure(signals));
        current();
        if (!turn || !eligible) throw error;
        if (decision.connection && target.agentDeviceId
          && await turn.awaitReturn(target, { connectionLost: decision.connection === 'lost', knownDown: true }) === 'back') return;
        const account = await readAccountSwitch(id, decision);
        current();
        if (decision.cool && !account) cool(target.key, decision, signals);
        runtime.directory.invalidate(target.agentDeviceId ?? '', { providerIds: [target.providerId] });
        const outcome = await turn.switchAway(target.key, moveTo(target.key, member), undefined, account !== null);
        if (!outcome.moved && outcome.stayed && account) return accountRounds.note(id, account);
        if (!outcome.moved) throw error;
        await settleMove(outcome.value);
      }
      let rebalanced = false;
      if (config && original && relocate && !input.scheduled && input.clientId) {
        const plan = await ports.rebalance.plan(id, input.clientId, sessionId => ports.isMakerTurnRunning(sessionId));
        current();
        if (plan && plan.providerId === providerId && plan.current.key === original.memberKey
          && plan.row.agentKind === agentKind && plan.row.model === model) {
          const move = await moveForRebalance({
            sessionId: id, router, check: stable,
            pick: { reservePercent, ...scoped },
            readBinding: () => bindings.readProviderGroupBinding(id),
            writeBinding: (binding, check, previous, at = Date.now()) => bindings.writeProviderGroupBinding(id, binding, at, check, previous),
            readRow: () => readProviderGroupSessionRow(db.client.drizzle, id),
            relocate: (route, check) => relocate(id, route, check),
            failed: (group, memberKey) => ports.rebalance.failed(group, memberKey),
          }, plan);
          rebalanced = move.moved;
          await settleMove(move);
        }
      }
      if (config && original && turn && !rebalanced) {
        const bound = original;
        const assigned = config.members.find(entry => entry.key === bound.memberKey);
        const blocked = !assigned ? (bound.memberKey === 'local' ? null : 'removed' as const)
          : assigned.paused && assigned.key !== 'local' ? 'paused' as const : null;
        if (assigned || blocked) {
          const eligible = config.autoSwitch && await ports.isEligible(id, context);
          current();
          if (blocked) {
            if (!eligible) throw new ProviderGroupMemberBlockedError(blocked);
            const keep = blocked === 'removed' ? bound.memberKey : null;
            const outcome = await turn.switchAway(bound.memberKey, moveTo(bound.memberKey, key => member(key) || key === keep));
            if (!outcome.moved) throw new ProviderGroupMemberBlockedError(blocked);
            await settleMove(outcome.value);
          } else if (assigned) await moveAway(assigned, eligible);
        }
      }
      const resuming = !!nativeId || phase === 'continue';
      let recovery: Recovery | null = null;
      for (;;) {
        handOff ??= track();
        current();
        if (recovery) {
          const failed: Recovery = recovery;
          recovery = null;
          await recover(failed);
        }
        const route: ExecutionRoute = { providerId, agentDeviceId: null };
        let admission: Extract<ProviderGroupShareAdmission, { kind: 'share' }> | null = null;
        if (config) {
          const exclude = new Set(excluded);
          for (const key of unreachable(id, config, agentKind, model)) exclude.add(key);
          if (accounts.size && !excluded.has('local') && !config.autoSwitch) {
            for (const member of config.members) if (member.kind !== 'local') exclude.add(member.key);
          }
          if (resuming || (original && !excluded.size)) {
            for (const member of config.members) if (member.key !== (original?.memberKey ?? 'local')) exclude.add(member.key);
          }
          const release = cleared !== null && isDeepStrictEqual(bindings.readProviderGroupBinding(id), cleared.binding) && cleared.access();
          cleared = null;
          const pick = await router.pick({ providerId, model, agentKind, reservePercent: release ? undefined : reservePercent, exclude,
            ...(peer ? { ownComputer: true } : { localTask: true }), fresh: true, reserveFor: id });
          current();
          if (pick.kind === 'unavailable') throw providerGroupUnavailableError(pick);
          if (pick.kind === 'member' && pick.member.kind === 'share') {
            const admitted = ports.shareHandoff?.admit(pick, { sessionId: id, controller: peer ?? null, exclude, agentKind, model });
            if (admitted?.kind !== 'share') refused();
            admission = admitted;
          }
          if (pick.kind !== 'member' || exclude.has(pick.member.key)
            || pick.resolved.find(r => r.member.key === pick.member.key)?.providerContinuity?.stale) refused();
          route.memberKey = pick.member.key;
          route.providerId = pick.member.providerId;
          route.agentDeviceId = pick.member.agentDeviceId;
        }
        guard.state.destination = route.agentDeviceId && !admission ? connections.get(route.agentDeviceId) ?? refused() : undefined;
        current();
        const needsAccount = !route.agentDeviceId && isMixedOpenAiPoolRoute(id, route.providerId, nativeId);
        const target = await ports.reserveTarget(input, Object.freeze({ ...route }), current, confirmed) ?? refused();
        let account: Awaited<ReturnType<typeof reserveMixedAccount>> | undefined;
        let live = true, failed = false, leased = false, kept = false;
        const denied = (error: unknown) => !!admission && isSharedTaskAuthorizationDenied(error);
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
          const permitted = () => { if (admission) ports.shareHandoff!.authorized(id, admission); };
          const check = () => { selected(); account?.dispatch(); permitted(); };
          let sent = false, lost: { kind: 'not-started'; error: unknown } | null = null;
          if (admission) {
            try {
              leased = await ports.shareHandoff!.handoff(id, admission, selected, AbortSignal.any([signal, stopping.signal]));
            } catch (error) {
              lost = { kind: 'not-started', error };
            }
          }
          if (!lost) {
            if (route.memberKey && expected?.memberKey !== route.memberKey) {
              const memberKey = route.memberKey;
              await bindings.writeProviderGroupBinding(id, { providerId, memberKey }, Date.now(), () => {
                write();
                target.assertCurrent();
                permitted();
                if (!isDeepStrictEqual(groups.readProviderGroup(providerId), config)
                  || bindings.isProviderGroupReleased(id, { providerId })) refused();
              }, expected);
              expected = bindings.readProviderGroupBinding(id);
              if (expected?.providerId !== providerId || expected.memberKey !== memberKey || expected.groupDeviceId) refused();
            }
            selected();
            await target.persistRoute(() => { selected(); permitted(); });
            await verifyRoute({ ...row, providerId: route.providerId, agentDeviceId: route.agentDeviceId });
            confirmed = routeRow(route);
            check();
            running.add(id);
            router.releaseReservation?.(id);
            handOff();
            handOff = null;
          }
          const result = lost ?? await dispatch(Object.freeze(route), () => {
            if (sent) refused();
            check();
            sent = true;
          });
          if (result.kind === 'completed') {
            if (!sent) refused();
            kept = true;
            receipt();
            continuity.settled(id);
            input.registerReplyCheck(() => { try { receipt(); return true; } catch { return false; } });
            if (account && !ports.held() && ports.holdGeneration() === generation) account.success();
            receipt();
            return result.result;
          }
          if (result.kind !== 'not-started') refused();
          leased ||= denied(result.error);
          if (sent) {
            try { account?.failure(result.error); } catch {}
            throw result.error;
          }
          if (route.agentDeviceId) {
            if (guard.state.destination?.()) check();
            live = false;
            guard.state.destination = undefined;
            current();
            await verifyRoute({ ...row, ...confirmed });
            current();
          } else check();
          const signals = providerGroupFailureSignals(result.error);
          const decision = decideProviderGroupFailure(signals, 'start');
          const retryAccount = account?.failure(result.error);
          if (decision.action !== 'switch') throw result.error;
          if (resuming) {
            if (!turn || !config?.autoSwitch || !route.memberKey) throw result.error;
            recovery = { route: { ...route, memberKey: route.memberKey }, decision, signals, error: result.error };
            continue;
          }
          if (account && retryAccount && apiKeyPoolAllowsAutoSwitch(route.providerId)) {
            accounts.add(account.accountId);
            continue;
          }
          if (!config?.autoSwitch || !route.memberKey) throw result.error;
          const eligible = await ports.isEligible(id, failure(signals));
          current();
          if (!eligible) throw result.error;
          leased ||= !!admission && !lost;
          const limited = route.agentDeviceId || account ? null : await readAccountSwitch(id, decision);
          current();
          if (limited) {
            accountRounds.note(id, limited);
            continue;
          }
          excluded.add(route.memberKey);
          router.markTried(id, route.memberKey);
          if (decision.cool) cool(route.memberKey, decision, signals);
          runtime.directory.invalidate(route.agentDeviceId ?? '', { providerIds: [route.providerId] });
        } catch (error) {
          failed = true;
          leased ||= denied(error);
          throw error;
        } finally {
          live = false;
          running.delete(id);
          try {
            try { account?.release(); } finally {
              try { target.release(); } finally { if (admission && leased && !kept) await ports.shareHandoff!.release(id, admission); }
            }
          } catch (error) {
            if (!failed) throw error;
          }
        }
      }
    } finally {
      guard.state.active = false;
      inFlight.delete(id);
      scope.router.releaseReservation?.(id);
      scope.router.resetTurn(id);
      handOff?.();
    }
  }
  const leases = ports.recoveryLease;

  const accountOnlyGroup = (providerId: string, config: ProviderGroupConfig | null) =>
    config ? !!config.localAccountIds?.length : migratedLocalAccountGroup(providerId);

  function mayHandleTurnError(sessionId: string, signals: InterruptedTurnErrorSignals): boolean {
    try {
      const decision = decideProviderGroupFailure(signals, 'run');
      if (closed || !leases || !ports.live() || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== db
        || isAppSessionBoundaryPending() || ports.held() || ports.admission() !== lease || signals.reason === 'remote_agent_restarted'
        || decision.action !== 'switch') return false;
      const binding = bindings.readProviderGroupBinding(sessionId);
      const otherAccount = accountFailure(decision) && ports.accountSwitch?.multiAccountTurn(sessionId) === true;
      if (!binding) return otherAccount;
      if (binding.groupDeviceId || isPluginGroupProviderId(binding.providerId)) return false;
      const config = groups.readProviderGroup(binding.providerId);
      if (accountOnlyGroup(binding.providerId, config)) return otherAccount && config?.autoSwitch !== false;
      return !!ports.relocate && !!config?.autoSwitch && config.members.some(m => m.key === binding.memberKey)
        && (otherAccount || config.members.some(m => m.key !== binding.memberKey));
    } catch {
      return false;
    }
  }

  async function recoverFailedTurn(id: string, signals: InterruptedTurnErrorSignals, token: number,
    hooks: ProviderGroupTurnErrorHooks): Promise<Settled> {
    const declined = { kind: 'declined' } as const;
    const decision = decideProviderGroupFailure(signals, 'run');
    const relocate = ports.relocate, recovery = leases?.leaseRecovery(id, token) ?? null;
    const source = getDeviceLinkInvokeContext();
    const peer = source?.controllerDeviceId, channel = source?.channel;
    if (!leases || !recovery || decision.action !== 'switch' || signals.reason === 'remote_agent_restarted'
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || inFlight.has(id) || (source && (!peer?.trim() || !channel || source.sharedTask
        || isScopedPeer(peer) || isProviderSharePeer(peer)))) return declined;
    const { scope, write } = checkpoints({
      sessionId: id, signal: stopping.signal, source,
      assertCallerCurrent() { if (!leases.isLeaseCurrent(id, recovery)) refused(); },
      assertSessionCurrent() { if (inFlight.has(id)) refused(); },
    });
    write();
    const binding = bindings.readProviderGroupBinding(id);
    if (binding && (binding.groupDeviceId || isPluginGroupProviderId(binding.providerId))) return declined;
    const eligibility = () => withTimeout(ports.isEligible(id, {
      kind: 'failure', token, lease: recovery, ...(signals.reason ? { reason: signals.reason } : {}),
    }), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
    const handBack = (accountsExhausted = false): Settled => {
      accountRounds.reset(id);
      const next = closed ? null : leases.leaseRecovery(id, token) ? token : leases.rearmContinue(id, recovery, null);
      return { kind: 'hand-back', token: next ?? token, accountsExhausted };
    };
    const proceed = (notice: ContinueNotice, check: Check): Settled => {
      check();
      const continued = leases.rearmContinue(id, recovery, Date.now());
      if (continued === null) return handBack();
      try {
        check();
      } catch {
        leases.cancelContinue(id, continued);
        return handBack();
      }
      return {
        kind: 'continue', token: continued, notice,
        mayContinue: () => ports.isEligible(id, { kind: 'failure', token: continued, lease: recovery }),
      };
    };
    const config: ProviderGroupConfig | null = binding ? groups.readProviderGroup(binding.providerId) : null;
    if (!binding || accountOnlyGroup(binding.providerId, config)) {
      if (config?.autoSwitch === false || !accountFailure(decision) || ports.accountSwitch?.multiAccountTurn(id) !== true) return declined;
      const unchanged = () => {
        write();
        if (!isDeepStrictEqual(bindings.readProviderGroupBinding(id), binding)) refused();
      };
      if (await eligibility() !== true) return declined;
      unchanged();
      const account = await readAccountSwitch(id, decision);
      try {
        unchanged();
        if (!account) return decision.cause === 'overload' ? declined : handBack(decision.cause === 'usage-limit');
        accountRounds.note(id, account);
        return proceed({}, unchanged);
      } catch {
        return handBack();
      }
    }
    const { providerId } = binding;
    const bound = config?.members.find(member => member.key === binding.memberKey);
    if (!relocate || !config?.autoSwitch || !bound || bindings.isProviderGroupReleased(id, { providerId })) return declined;
    const eligible = await eligibility();
    write();
    const row = await withTimeout(readProviderGroupSessionRow(db.client.drizzle, id), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
    let expected: Binding = binding;
    const { stable, current } = grouped(write, id, providerId, config, () => false, () => expected);
    current();
    if (eligible !== true || !row?.model || row.remoteHostId || !providerGroupBindingMatchesLocation(binding, row)) return declined;
    const agentKind = row.agentKind, model = row.model;
    try {
      const { router } = scope, cool = cooling(router, providerId, model);
      const turn = continuity.open({
        sessionId: id, providerId, config, agentKind, model, pick: peer ? { ownComputer: true } : { localTask: true },
        router, directory: runtime.directory, signal: stopping.signal, check: current, cool, returned() {},
        unreachable: () => sharedKeys(config),
      });
      if (decision.connection) {
        let waited = false;
        const outcome = await turn.awaitReturn(bound, { connectionLost: decision.connection === 'lost', knownDown: true }, attempt => {
          waited = true;
          hooks.reconnecting?.(attempt, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
        });
        if (outcome === 'back') return proceed({ agentReconnect: { computer: runtime.directory.memberLabel(bound) } }, current);
        if (waited) hooks.switching?.();
      }
      const account = await readAccountSwitch(id, decision);
      current();
      if (decision.cool && !account) cool(bound.key, decision, signals);
      runtime.directory.invalidate(bound.agentDeviceId ?? '', { providerIds: [bound.providerId] });
      const moveTo = mover(id, providerId, { agentKind, model }, stable, relocate, stayed => { expected = stayed; });
      const outcome = await turn.switchAway(bound.key, moveTo(bound.key, key => config.members.some(member => member.key === key)),
        () => hooks.switching?.(), account !== null);
      if (!outcome.moved && outcome.stayed && account) {
        accountRounds.note(id, account);
        return proceed({}, current);
      }
      if (!outcome.moved) {
        const exhausted = decision.cause === 'usage-limit' && outcome.exhausted === true;
        const now = exhausted ? await withTimeout(readProviderGroupSessionRow(db.client.drizzle, id), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS) : null;
        current();
        return handBack(exhausted && !!now && now.agentKind === row.agentKind && now.model === row.model
          && now.providerId === row.providerId && now.agentDeviceId === row.agentDeviceId);
      }
      const move = outcome.value;
      const fresh = await withTimeout(readProviderGroupSessionRow(db.client.drizzle, id), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
      write();
      if (!move.moved || fresh?.agentKind !== agentKind || fresh.model !== model || fresh.remoteHostId
        || fresh.providerId !== move.route.providerId || fresh.agentDeviceId !== move.route.agentDeviceId) refused();
      expected = bindings.readProviderGroupBinding(id);
      if (!isDeepStrictEqual(expected, move.binding)) refused();
      ports.shareHandoff?.leave(id);
      return proceed({ agentSwitch: {
        from: outcome.from ?? runtime.directory.memberLabel(bound), to: outcome.to,
        cause: decision.cause === 'auth' && isAcpSourceUnavailableError(signals.message ?? '', signals.reason) ? 'source-unavailable' : decision.cause,
      } }, current);
    } catch {
      return handBack();
    }
  }

  async function onTurnError(sessionId: string, signals: InterruptedTurnErrorSignals, token: number,
    hooks: ProviderGroupTurnErrorHooks): Promise<void> {
    const handOff = track();
    let settled: Settled = { kind: 'declined' };
    try {
      settled = await recoverFailedTurn(sessionId, signals, token, hooks);
    } catch {
      settled = { kind: 'declined' };
    } finally {
      handOff();
    }
    if (settled.kind === 'continue') {
      hooks.continuing?.();
      let outcome: AutoRetryOutcome = 'superseded';
      try {
        if (await settled.mayContinue()) outcome = await leases!.continueSession(sessionId, settled.token, {
          reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0, ...settled.notice,
        });
      } finally {
        if (outcome !== 'resumed') leases!.cancelContinue(sessionId, settled.token);
      }
      if (outcome === 'resumed') hooks.resumed?.();
      return;
    }
    const next = settled.kind === 'hand-back' ? settled.token : token;
    if (settled.kind === 'hand-back' ? settled.accountsExhausted && hooks.accountsExhausted?.(next) : hooks.notHandled?.(next)) return;
    hooks.beforeFallback?.();
    hooks.fallback?.(next);
  }

  return {
    runtime, execute, isRunning: sessionId => running.has(sessionId), mayHandleTurnError, onTurnError,
    close() {
      closed = true;
      stopping.abort();
      return drained();
    },
  };
}
