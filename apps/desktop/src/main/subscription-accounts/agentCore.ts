import {
  NATIVE_SUBSCRIPTION_ACCOUNT,
  LOCAL_AGENT_CLIENT,
  isolatedBotProfile,
  AgentStartupStoppedError,
  AgentStartupCleanupPendingError,
  AgentNotAuthenticatedError,
  TurnDispatchHeldError,
  TurnDispatchRejectedError,
  isTerminalTurnEvent,
  resolveAgentCredentialMode,
  type AuthAdapter,
  type BaseAgent,
  type AgentSessionHandle,
  type StartSessionOptions,
  type ForkSdkSessionOptions,
  type NativeSubscriptionAccount,
  type RefreshLocalModelsOptions,
} from '@cindy/maker-core';
import { CHATGPT_MODEL_PREFIX } from '@cindy/model-providers/classification';
import type { ProviderGroupBinding } from '../provider-group/bindings.js';
import { isCodexLoginConnection } from '../maker-host/codexLoginConnection.js';
import { resolveDesktopHostedReservePercent } from '../device-link/providerShareReserveRuntime.js';
import { readModelGroupReserveForDispatch } from '../model-groups/sessionBindings.js';
import { assertOpenAiDefaultAvailable, watchOpenAiPause } from './openAiPause.js';
import { currentCodexAccountReadRetryIdentity, codexAccountReadRetryIdentityChanged } from './accountServiceError.js';
import { assertCodexSourceReselectionCurrent, finishCodexSourceReselection, readCodexSourceReselection } from './codexSourceReselection.js';
import { apiKeyEngineModel } from './apiKeyModel.js';
import { isSubscriptionProvider, type SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import type { SubscriptionAccountLease } from './runtime.js';
import { readAccountBinding, readPool, writeAccountBindings, readLegacyCodexProviderId } from './store.js';
import { apiKeyPoolMember, apiKeyPoolMembers, legacyApiKeyPoolBinding } from './apiKeyMembers.js';
import {
  readMergedProviderAccount,
  accountProviderId,
  pinnedOwnAccount,
  resolveSubscriptionPoolProvider as resolveSubscriptionPoolProviderRef,
} from './placement.js';
import {
  bindNativePoolSessionExecution, bindPoolExecutionRoute,
  isPoolSessionExecutionCurrent, poolFailuresAfterOutput, readPoolSessionExecution,
  readSessionSubscriptionAccountBinding, registerSessionSubscriptionAccount,
} from './session.js';
import { PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from '../provider-group/cooling.js';
import { classifyTurnOverload } from '../goal-host/usageLimit.js';
import { readProviderAccountLimitCode } from '@cindy/maker-shared/error-redaction';
import type { ClaudeSubscriptionUsageSnapshot } from '@cindy/maker-shared/subscription-usage';
import type { OpenAiGroupProbeResult } from '../../shared/openAiAccountGroup.js';
import { providerGroupUsageSnapshot, providerGroupUsageState } from '../provider-group/usage.js';
import { poolReserveHoldError, type PoolReserveHold } from './poolSchedulingCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';

interface SubscriptionRouteOptions {
  providerId?: string | null;
  remoteHostId?: string | null;
  model?: string;
}
export interface SubscriptionAccountAgentPorts extends Pick<typeof import('./runtime.js'),
  'acquireSubscriptionAccount' | 'codexSubscriptionAccountForHistoryHome' | 'isOrphanedCodexAccount' | 'observeSubscriptionAccountUsage'
  | 'readLegacySubscriptionBelowReserve' | 'readSubscriptionAccountReserveHold' | 'rediscoverSubscriptionPoolCodexModels' | 'isStandaloneApiKeyPoolConnection'>,
  Pick<typeof import('../provider-group/localOpenAiAccounts.js'), 'captureOpenAiGroupApiResponse' | 'settleOpenAiGroupAccountHealth'> {
  readonly kinds?: readonly SubscriptionProvider[];
  refreshSubscriptionPoolClaudeModels(force: boolean, providerId: string | undefined,
    refresh: (account: NativeSubscriptionAccount | undefined) => Promise<boolean>): Promise<boolean>;
  readStandaloneReserveHold(providerId: string, model: string, reservePercent: number): Promise<PoolReserveHold | null>;
}

export interface SubscriptionAccountRouting extends Pick<AuthAdapter, 'getState'> {
  readProviderGroupBinding?(sessionId: string): ProviderGroupBinding | null;
  resolveCodexHistoryHome?(threadId: string): Promise<string | undefined>;
  resolveDefaultProvider?(model?: string): string | null | Promise<string | null>;
  preparePool?(providerId: string): Promise<void>;
  routedAccount?(sessionId: string, providerId: string): Promise<string | undefined>;
  peekClaudeSubscriptionUsage?(): ClaudeSubscriptionUsageSnapshot | null;
}

export function createSubscriptionAccountAgents(ports: SubscriptionAccountAgentPorts) {
const { acquireSubscriptionAccount, codexSubscriptionAccountForHistoryHome, isOrphanedCodexAccount, observeSubscriptionAccountUsage,
  readLegacySubscriptionBelowReserve, readSubscriptionAccountReserveHold, rediscoverSubscriptionPoolCodexModels, refreshSubscriptionPoolClaudeModels, isStandaloneApiKeyPoolConnection,
  captureOpenAiGroupApiResponse, settleOpenAiGroupAccountHealth, readStandaloneReserveHold } = ports;
const serves = (kind: SubscriptionProvider) => ports.kinds?.includes(kind) ?? true;

async function readLocalReservePercent(
  auth: SubscriptionAccountRouting | undefined,
  sessionId: string | undefined,
  providerId: string,
  model: string | undefined,
): Promise<number | undefined> {
  if (!sessionId || !model) return undefined;
  const group = auth?.readProviderGroupBinding?.(sessionId);
  return readModelGroupReserveForDispatch(sessionId, group?.providerId ?? providerId, model, group?.groupDeviceId ?? undefined);
}

async function assertReserveAvailable(
  kind: SubscriptionProvider, accountId: string, model: string | undefined, reservePercent: number | undefined,
): Promise<void> {
  if (!reservePercent) return;
  const hold = await readSubscriptionAccountReserveHold(kind, accountId, model, reservePercent);
  if (hold) throw poolReserveHoldError([hold]);
}

const separateLoginOf = (providerId: string | null | undefined) => {
  const connection = providerId?.trim();
  return connection && isCodexLoginConnection(connection) ? connection : undefined;
};

async function readSeparateLoginHold(
  auth: SubscriptionAccountRouting | undefined, sessionId: string | undefined, providerId: string | null | undefined, model: string | undefined,
): Promise<PoolReserveHold | null> {
  const connection = separateLoginOf(providerId);
  const reservePercent = connection && await readLocalReservePercent(auth, sessionId, connection, model);
  return connection && model && reservePercent ? readStandaloneReserveHold(connection, model, reservePercent) : null;
}

async function assertLegacyOpenAiReserveAvailable(model: string | undefined, reservePercent: number | undefined): Promise<void> {
  if (!reservePercent || await readLegacySubscriptionBelowReserve('openai', model, reservePercent) !== true) return;
  const hold = await readSubscriptionAccountReserveHold('openai', 'default', model, reservePercent).catch(() => null);
  throw poolReserveHoldError([hold ?? 'belowReserve']);
}

async function assertLegacyClaudeQuotaAvailable(
  auth: SubscriptionAccountRouting | undefined,
  model: string | undefined,
  reservePercent?: number,
): Promise<void> {
  const snapshot = auth?.peekClaudeSubscriptionUsage?.();
  if (reservePercent && !providerGroupUsageSnapshot(snapshot, Date.now()))
    await assertReserveAvailable('anthropic', 'default', model, reservePercent);
  if (!snapshot) return;
  const usage = providerGroupUsageState(snapshot, model, Date.now());
  if (reservePercent && reservePercent > 0 && (usage.limited || (usage.minWindowLeft != null && usage.minWindowLeft <= reservePercent))) {
    throw new Error('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}');
  }
  if (!usage.limited) return;
  const reset = usage.resetAtMs;
  throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset'
    + (reset && Number.isFinite(reset) && reset > Date.now() ? `\nresetAtMs=${reset}` : ''));
}

async function providerFor(
  agent: Pick<BaseAgent, 'kind'>,
  options: SubscriptionRouteOptions,
  auth?: SubscriptionAccountRouting,
  detectUnpooledDefault = false,
): Promise<string | null> {
  if (options.remoteHostId) return null;
  const requested = options.providerId?.trim() || null;
  let ref = requested ? resolveSubscriptionPoolProviderRef(requested) : null;
  if (!requested && agent.kind === 'claude-code' && options.model?.startsWith(CHATGPT_MODEL_PREFIX))
    return serves('openai') ? 'openai' : null;
  if (!requested && auth && (agent.kind === 'claude-code' || agent.kind === 'codex')) {
    const native = agent.kind === 'claude-code' ? 'anthropic' : 'openai';
    if (serves(native) && (detectUnpooledDefault || readPool(native)) && !resolveAgentCredentialMode({ agentKind: agent.kind, model: options.model })) {
      const source = agent.kind === 'codex' ? await auth.resolveDefaultProvider?.(options.model) : null;
      if (source && source !== native) return null;
      const state = await auth.getState({ model: options.model });
      if (state.authenticated && state.authSource === 'oauth') ref = { kind: native, providerId: native };
      else if (detectUnpooledDefault && agent.kind === 'codex' && state.authSource !== 'api-key') return 'openai';
    }
  }
  if (!ref || !serves(ref.kind)) return null;
  return (agent.kind === 'claude-code' && ref.kind === 'anthropic') ||
    (ref.kind === 'openai' && ['codex', 'claude-code', 'pi'].includes(agent.kind))
    ? ref.providerId
    : null;
}

function isLegacyAliasOfBuiltInCodexPool(
  ref: NonNullable<ReturnType<typeof resolveSubscriptionPoolProviderRef>>, accountId: string,
): boolean {
  return ref.kind === 'openai' && ref.providerId !== ref.kind && !ref.created && !ref.apiKey
    && ref.ownAccount === accountId && accountProviderId(ref.kind, accountId) === ref.kind
    && pinnedOwnAccount(ref) === accountId;
}

function engineProviderId(
  providerId: string | null | undefined, accountId: string, alignLocalCodexAlias = false,
  keepSubscriptionProvider = false,
): string | null | undefined {
  const api = apiKeyPoolMember(accountId);
  if (api) return api.connectionId;
  const ref = resolveSubscriptionPoolProviderRef(providerId);
  if (!ref || ref.providerId === ref.kind) return providerId;
  if (keepSubscriptionProvider && !ref.apiKey) return providerId;
  if (!ref.created && ref.ownAccount === accountId) {
    if (alignLocalCodexAlias && isLegacyAliasOfBuiltInCodexPool(ref, accountId)) return ref.kind;
    return providerId;
  }
  return ref.kind;
}

function engineOptions<T extends Pick<StartSessionOptions, 'providerId' | 'deviceHosted'>>(
  options: T, lease: SubscriptionAccountLease, kind: BaseAgent['kind'], alignLocalCodexAlias = false,
): T & { [NATIVE_SUBSCRIPTION_ACCOUNT]?: NativeSubscriptionAccount } {
  const requested = options.providerId?.trim();
  if (!requested) return { ...options, [NATIVE_SUBSCRIPTION_ACCOUNT]: lease.account };
  const guest = options.deviceHosted?.guest ? options.deviceHosted.guestProvider : undefined;
  if (guest && guest.providerId !== requested)
    throw new AgentStartupStoppedError(new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] this provider is not allowed for remote use on this computer'));
  const providerId = engineProviderId(requested, lease.accountId, alignLocalCodexAlias, kind === 'pi')!;
  let account = lease.account;
  if (account && kind === 'codex' && providerId === 'openai' && requested !== providerId) {
    if (guest) account = { ...account, sharedProviderId: requested };
    else if (!options.deviceHosted && resolveSubscriptionPoolProviderRef(requested)?.created)
      account = { ...account, contextProviderId: requested };
  }
  return { ...options, providerId,
    [NATIVE_SUBSCRIPTION_ACCOUNT]: account,
    ...(guest && (providerId !== requested || lease.apiConnectionId && kind === 'pi') ? { deviceHosted: { ...options.deviceHosted!,
      guestProvider: { ...guest, providerId,
        modelIds: lease.apiConnectionId && kind === 'pi'
          ? [...new Set(guest.modelIds.map(id => apiKeyEngineModel(id, kind)))] : guest.modelIds,
      } } } : {}) };
}
function assertOwnerCurrent(owner: string) {
  if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
    throw new Error('Subscription account owner changed');
}

async function resolveSubscriptionPoolProvider(
  agent: Pick<BaseAgent, 'kind'>,
  options: SubscriptionRouteOptions,
  auth?: SubscriptionAccountRouting,
): Promise<string | null> {
  const owner = activeOwnerScopeKey();
  const provider = await providerFor(agent, options, auth);
  assertOwnerCurrent(owner);
  const kind = provider ? resolveSubscriptionPoolProviderRef(provider)?.kind : undefined;
  return provider && kind && readPool(kind) ? provider : null;
}
function kindOf(providerId: string): SubscriptionProvider {
  return resolveSubscriptionPoolProviderRef(providerId)?.kind ?? (providerId as SubscriptionProvider);
}
async function historicalCodexAccount(
  agent: Pick<BaseAgent, 'kind'>,
  options: SubscriptionRouteOptions,
  threadId: string | undefined,
  keys: string[],
  auth?: SubscriptionAccountRouting,
  localTaskId?: string,
): Promise<string | undefined> {
  const requested = options.providerId?.trim() || null;
  if (agent.kind !== 'codex' || options.remoteHostId || !threadId || !readPool('openai') ||
      (requested && requested !== 'openai')) return;
  const owner = activeOwnerScopeKey();
  if (!requested) {
    if (resolveAgentCredentialMode({ agentKind: 'codex', model: options.model })) return;
    const source = await auth?.resolveDefaultProvider?.(options.model);
    assertOwnerCurrent(owner);
    if (source && source !== 'openai') return;
  }
  const binding = keys.map(key => readAccountBinding(key, 'openai')).find(Boolean);
  if (binding) return binding.accountId;
  const home = await auth?.resolveCodexHistoryHome?.(threadId);
  assertOwnerCurrent(owner);
  if (localTaskId && keys.some(key => readAccountBinding(key, 'openai')))
    throw new Error('The task subscription account changed');
  const account = home ? codexSubscriptionAccountForHistoryHome(home, localTaskId) : undefined;
  if (localTaskId && account && isOrphanedCodexAccount(localTaskId, account))
    throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task needs a new Codex session');
  return account;
}
function legacyConnectionAccount(providerId: string | null | undefined, keys: string[], agentKind: string, hasNativeHistory: boolean): string | undefined {
  const ref = resolveSubscriptionPoolProviderRef(providerId);
  const ownAccount = ref?.ownAccount;
  if (!ref || !ownAccount) return;
  if (ref.apiKey) {
    const own = pinnedOwnAccount(ref);
    if (!own || hasNativeHistory) return own;
    const bindings = keys.map(key => readAccountBinding(key, ref.kind)).filter(Boolean);
    const binding = bindings[0];
    if (binding && bindings.every(entry => entry?.accountId === binding.accountId)
      && binding.accountId !== own && (binding.via ?? ref.kind) !== ref.providerId
      && accountProviderId(ref.kind, binding.accountId) !== ref.providerId) return;
    return own;
  }
  if (!readPool(ref.kind)?.accounts.some(entry => entry.id === ownAccount)) {
    const removedBinding = keys.map(key => readAccountBinding(key, ref.kind))
      .find(binding => binding?.accountId === ownAccount);
    if (removedBinding) {
      if (!hasNativeHistory && ref.providerId === 'anthropic'
        && (removedBinding.via ?? ref.kind) === ref.providerId
        && accountProviderId(ref.kind, ownAccount) === ref.providerId) return;
      throw new AgentNotAuthenticatedError(agentKind, 'Subscription account was removed');
    }
  }
  const fallback = readMergedProviderAccount(ref.providerId);
  if (!fallback) return;
  const bindings = keys.map(key => readAccountBinding(key, ref.kind)).filter(Boolean);
  if (ref.providerId === ref.kind && !hasNativeHistory && bindings.length === 0) return;
  const binding = bindings[0];
  if (bindings.some(entry => entry?.accountId !== binding?.accountId))
    throw new Error('The task subscription account changed');
  if (binding && binding.accountId !== fallback && (binding.via ?? ref.kind) !== ref.providerId) {
    if (hasNativeHistory) throw new Error('The task subscription account changed');
    return;
  }
  const account = binding?.accountId ?? fallback;
  if (!readPool(ref.kind)?.accounts.some(entry => entry.id === account))
    throw new AgentNotAuthenticatedError(agentKind, 'Subscription account was removed');
  return account;
}
function untilStopped<T>(
  work: Promise<T>, signals: readonly AbortSignal[], stopError: () => unknown, discard?: (late: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let stopped = false;
    const stop = () => { stopped = true; reject(stopError()); };
    for (const source of signals) source.addEventListener('abort', stop, { once: true });
    void work.then(value => { if (stopped) discard?.(value); else resolve(value); }, reject).finally(() => {
      for (const source of signals) source.removeEventListener('abort', stop);
    });
    if (signals.some(source => source.aborted)) stop();
  });
}
function heldTurnError(error: unknown, deviceHosted: boolean): unknown {
  return !deviceHosted && error instanceof Error && !(error instanceof TurnDispatchRejectedError)
    && /^\[(MODEL_SELECTION_UNAVAILABLE|SUBSCRIPTION_ACCOUNT_LIMITED)\]/.test(error.message)
    ? new TurnDispatchHeldError(error.message, { cause: error }) : error;
}
function wrapHandle(
  handle: AgentSessionHandle,
  lease: SubscriptionAccountLease,
  unregister: () => void,
  model: string | undefined,
  deviceHosted: boolean,
  agent?: 'codex' | 'pi' | 'claude-code',
  poolTurn?: { current?: { delivered: boolean; rejection?: OpenAiGroupProbeResult } },
): AgentSessionHandle {
  let cleanupPending = false;
  let turnFailed = false;
  let observe: ReturnType<typeof captureOpenAiGroupApiResponse>;
  const modelForEngine = (id: string) => lease.apiConnectionId && agent ? apiKeyEngineModel(id, agent) : id;
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'revalidateCodexAccountReadRetry') return lease.revalidateCodexAccountReadRetry;
      if (property === 'send')
        return async (...args: Parameters<AgentSessionHandle['send']>) => {
          if (cleanupPending) throw new Error('Subscription account runtime is closing');
          try {
            lease.assertDispatchable();
          } catch (error) {
            throw heldTurnError(error, deviceHosted);
          }
          turnFailed = false;
          if (poolTurn) poolTurn.current = { delivered: false };
          if (lease.apiConnectionId && (agent === 'codex' || agent === 'pi'))
            observe = captureOpenAiGroupApiResponse(lease.apiConnectionId, agent);
          lease.running(true);
          try {
            return await target.send(...args);
          } catch (error) {
            turnFailed = true;
            lease.observeFailure(error, model, 'run');
            if (!cleanupPending) lease.running(false);
            throw error;
          }
        };
      if (property === 'setModel' && target.setModel)
        return async (next: string, options?: Parameters<NonNullable<AgentSessionHandle['setModel']>>[1]) => {
          if (cleanupPending) throw new Error('Subscription account runtime is closing');
          return lease.changeModel(next, async () => {
            await target.setModel!(modelForEngine(next), options);
            model = next;
          }, target);
        };
      if (property === 'previewModelSwitch' && target.previewModelSwitch)
        return (next: string, options?: Parameters<NonNullable<AgentSessionHandle['previewModelSwitch']>>[1]) =>
          target.previewModelSwitch!(modelForEngine(next), options);
      if (property === 'requiresModelSwitchRebuild' && target.requiresModelSwitchRebuild)
        return (next: string, options?: Parameters<NonNullable<AgentSessionHandle['requiresModelSwitchRebuild']>>[1]) =>
          target.requiresModelSwitchRebuild!(modelForEngine(next), options);
      if (property === 'close' || property === 'detach') {
        const method = target[property];
        return method
          ? async (...args: Parameters<AgentSessionHandle['close']>) => {
              cleanupPending = true;
              lease.running(true);
              const result = await method.apply(target, args);
              unregister();
              lease.release();
              return result;
            }
          : undefined;
      }
      if (property === 'events')
        return async function* () {
          for await (const event of target.events()) {
            const turn = event.turnScope === 'background' ? undefined : poolTurn?.current;
            if (turn && (event.type === 'text' || event.type === 'thinking' || event.type === 'tool_use'
              || event.type === 'tool_result' || event.type === 'tool_result_full' || event.type === 'image'
              || event.type === 'interaction_request' || event.type === 'turn_diff' || event.type === 'agent_task_update'))
              turn.delivered = true;
            const isCodexUsageReceipt =
              event.type === 'account_usage'
              && (event.data as { type?: unknown } | undefined)?.type === 'codex/usage_receipt';
            if (event.type === 'account_usage' && !isCodexUsageReceipt && lease.account)
              observeSubscriptionAccountUsage(lease.account, event.data);
            if (event.type === 'error' && isTerminalTurnEvent(event)) {
              if (event.turnScope !== 'background') turnFailed = true;
              lease.observeFailure(event.data, model, 'run');
              if (observe && event.turnScope !== 'background') {
                const error = event.data as { message?: string; errorStatus?: number; codexErrorInfo?: string };
                const limitCode = readProviderAccountLimitCode(error.errorStatus, error.message ?? '');
                const codexBillingRefusal = turn && !turn.rejection && agent === 'codex' && event.source === 'codex'
                  && error.codexErrorInfo === 'usageLimitExceeded'
                  && (error.errorStatus === undefined || error.errorStatus === 429)
                  && /^Quota exceeded\. Check your plan and billing details\.$/i.test(error.message?.trim() ?? '');
                const billingCode = limitCode === 'rate_limit_exceeded' ? undefined
                  : limitCode ?? (codexBillingRefusal ? 'credit_balance_exhausted' as const : undefined);
                if (billingCode) await observe({ ok: false, code: 'QUOTA_EXCEEDED', billingCode }).catch(() => {});
                else if (error.errorStatus === 401) await observe({ ok: false, code: 'AUTH_INVALID' }).catch(() => {});
                else if (error.errorStatus === 429) await observe({ ok: false, code: 'RATE_LIMITED' }).catch(() => {});
                else if (error.errorStatus === 529 || classifyTurnOverload(event.data)) await observe({ ok: false, code: 'RATE_LIMITED' },
                  undefined, PROVIDER_GROUP_FAILURE_COOLDOWN_MS).catch(() => {});
                if (turn && !turn.rejection && (billingCode || error.errorStatus === 401)) {
                  turn.rejection = billingCode ? { ok: false, code: 'QUOTA_EXCEEDED', billingCode } : { ok: false, code: 'AUTH_INVALID' };
                }
              }
              if (lease.apiConnectionId && agent && event.turnScope !== 'background')
                await settleOpenAiGroupAccountHealth(lease.apiConnectionId, agent);
            }
            if (event.type === 'done' && event.turnScope !== 'background') {
              const data = event.data as { status?: unknown; cancelled?: unknown; interrupted?: unknown; isError?: unknown; subtype?: unknown } | undefined;
              if (!turnFailed && !data?.cancelled && !data?.interrupted && !data?.isError && data?.subtype !== 'error'
                && (agent !== 'pi' || data?.status === 'completed')) {
                lease.observeSuccess?.(model);
              }
              turnFailed = false;
            }
            if (event.type === 'session_id') await lease.bind([`native:${target.id}`]);
            if (turn && isTerminalTurnEvent(event) && poolTurn) poolTurn.current = undefined;
            if (isTerminalTurnEvent(event) && !cleanupPending) lease.running(false);
            if (event.type === 'status' && (event.data as { isRunning?: boolean })?.isRunning)
              lease.running(true);
            const rejected = event.type === 'error' && isTerminalTurnEvent(event) && !turn?.delivered
              ? turn?.rejection : undefined;
            if (event.type === 'error' && isTerminalTurnEvent(event) && turn?.delivered)
              poolFailuresAfterOutput.add(event);
            yield rejected?.code === 'QUOTA_EXCEEDED' || rejected?.code === 'AUTH_INVALID'
              ? { ...event, data: { ...(event.data as Record<string, unknown>),
                ...(rejected.code === 'AUTH_INVALID' ? { errorStatus: 401, sdkError: 'authentication_failed' }
                  : { errorStatus: 429, sdkError: 'billing_error' }),
              } }
              : event.type === 'account_usage' && !isCodexUsageReceipt && lease.account
              ? {
                  ...event,
                  data: {
                    ...(event.data as Record<string, unknown>),
                    [NATIVE_SUBSCRIPTION_ACCOUNT]: true,
                  },
                }
              : event;
          }
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function guardAccountSwitch(
  handle: AgentSessionHandle,
  agent: BaseAgent,
  initial: StartSessionOptions,
  auth?: SubscriptionAccountRouting,
  engineId: string | null | undefined = initial.providerId,
  legacyDefaultProvider?: SubscriptionProvider,
  openAiAccountId?: string,
  verifyLinkedLogin?: SubscriptionAccountLease['verifyLinkedLogin'],
  localReserve?: { kind: SubscriptionProvider; accountId: string } | 'separate-login',
): AgentSessionHandle {
  const owner = activeOwnerScopeKey();
  let providerId = initial.providerId;
  const pause = !initial.remoteHostId && (agent.kind === 'codex' || openAiAccountId || legacyDefaultProvider === 'openai')
    ? watchOpenAiPause(() => openAiAccountId ?? (legacyDefaultProvider === 'openai' ? 'default' : undefined), handle)
    : undefined;
  let currentModel = initial.model;
  const crossesPool = async (model: string, target?: { providerId?: string | null }) => {
    const next = target?.providerId !== undefined ? target.providerId : providerId;
    if (next === providerId) return false;
    for (const id of [providerId, next]) {
      if (await resolveSubscriptionPoolProvider(agent, { providerId: id, remoteHostId: initial.remoteHostId, model }, auth))
        return true;
    }
    return false;
  };
  const toEngine = <T extends { providerId?: string | null } | undefined>(options: T): T =>
    options && options.providerId !== undefined && options.providerId === providerId && engineId !== providerId
      ? { ...options, providerId: engineId } : options;
  const assertLegacyReserve = async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const checkedDefault = legacyDefaultProvider;
      const checkedProvider = providerId;
      const checkedModel = currentModel;
      if (checkedDefault === 'anthropic' && agent.kind === 'claude-code') {
        const legacyReserve = initial.deviceHosted
          ? resolveDesktopHostedReservePercent({
              providerId: checkedProvider?.trim() || 'anthropic',
              controllerReserve: initial.subscriptionReservePercent,
              guest: Boolean(initial.deviceHosted.guest),
            })
          : await readLocalReservePercent(auth, initial.sessionId, checkedProvider?.trim() || 'anthropic', checkedModel);
        await assertLegacyClaudeQuotaAvailable(auth, checkedModel, legacyReserve);
        if (legacyDefaultProvider !== checkedDefault || providerId !== checkedProvider || currentModel !== checkedModel) {
          continue;
        }
        return;
      }
      if (checkedDefault === 'openai') {
        const legacyReserve = initial.deviceHosted
          ? resolveDesktopHostedReservePercent({
              providerId: checkedProvider?.trim() || 'openai',
              controllerReserve: initial.subscriptionReservePercent,
              guest: Boolean(initial.deviceHosted.guest),
            })
          : await readLocalReservePercent(auth, initial.sessionId, checkedProvider?.trim() || 'openai', checkedModel);
        const failure = await assertLegacyOpenAiReserveAvailable(checkedModel, legacyReserve)
          .then(() => null, (error: unknown) => ({ error }));
        if (legacyDefaultProvider !== checkedDefault || providerId !== checkedProvider || currentModel !== checkedModel) {
          continue;
        }
        if (failure) throw failure.error;
        return;
      }
      return;
    }
    throw new Error('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}');
  };
  let dispatchGeneration = 0;
  let closed = false;
  let stopping = new AbortController();
  const stopDispatch = () => {
    dispatchGeneration += 1;
    stopping.abort();
    stopping = new AbortController();
  };
  const unlessStopped = <T>(work: Promise<T>, signal?: AbortSignal) =>
    untilStopped(work, signal ? [stopping.signal, signal] : [stopping.signal],
      () => new TurnDispatchRejectedError('Turn stopped before dispatch'));
  const checkTurn = (work: Promise<void>, signal?: AbortSignal) => initial.deviceHosted ? work : unlessStopped(work, signal)
    .catch((error: unknown) => { throw heldTurnError(error, false); });
  const reserveSource = () => localReserve === 'separate-login' && !separateLoginOf(providerId) ? undefined : localReserve;
  const assertLocalReserve = async (source: NonNullable<typeof localReserve>) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const checkedProvider = providerId;
      const checkedModel = currentModel;
      if (source === 'separate-login') {
        const hold = await readSeparateLoginHold(auth, initial.sessionId, checkedProvider, checkedModel);
        if (hold && providerId === checkedProvider && currentModel === checkedModel) throw poolReserveHoldError([hold]);
      } else {
        await assertReserveAvailable(source.kind, source.accountId, checkedModel,
          await readLocalReservePercent(auth, initial.sessionId, checkedProvider?.trim() || source.kind, checkedModel));
      }
      if (providerId === checkedProvider && currentModel === checkedModel) return;
    }
    throw poolReserveHoldError(['quotaUnreadable']);
  };
  const guardLegacySteer = Boolean(initial.deviceHosted)
    && ((legacyDefaultProvider === 'anthropic' && agent.kind === 'claude-code')
      || legacyDefaultProvider === 'openai');
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'abort')
        return (...args: Parameters<AgentSessionHandle['abort']>) => {
          stopDispatch();
          return target.abort(...args);
        };
      if (property === 'send')
        return async (...args: Parameters<AgentSessionHandle['send']>) => {
          const admission = pause?.admit();
          const generation = ++dispatchGeneration;
          const assertNotStopped = () => {
            admission?.throwIfAborted();
            if (closed || generation !== dispatchGeneration) {
              throw new TurnDispatchRejectedError('Turn stopped before dispatch');
            }
          };
          if (legacyDefaultProvider) {
            assertOwnerCurrent(owner);
            const pool = readPool(legacyDefaultProvider);
            const account = pool?.accounts.find(a => a.id === 'default');
            if (pool && (pool.disconnected || !account || account.paused))
              throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts');
            await checkTurn(assertLegacyReserve(), args[1]?.signal);
            assertOwnerCurrent(owner);
            assertNotStopped();
          }
          const source = reserveSource();
          if (source && !closed) {
            await checkTurn(assertLocalReserve(source), args[1]?.signal);
            assertOwnerCurrent(owner);
            assertNotStopped();
          }
          if (verifyLinkedLogin) {
            await verifyLinkedLogin();
            assertNotStopped();
          }
          return target.send(...args);
        };
      if ((pause || guardLegacySteer)
        && property === 'steer' && target.steer)
        return async (...args: Parameters<AgentSessionHandle['steer']>) => {
          const admission = pause?.admit();
          const generation = dispatchGeneration;
          if (legacyDefaultProvider) {
            assertOwnerCurrent(owner);
            await assertLegacyReserve();
            assertOwnerCurrent(owner);
            admission?.throwIfAborted();
            if (closed || generation !== dispatchGeneration) {
              throw new TurnDispatchRejectedError('Turn stopped before dispatch');
            }
          }
          return target.steer(...args);
        };
      if ((guardLegacySteer || localReserve || legacyDefaultProvider)
        && property === 'compactSession' && target.compactSession)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['compactSession']>>) => {
          const generation = dispatchGeneration;
          if (legacyDefaultProvider) {
            assertOwnerCurrent(owner);
            await assertLegacyReserve();
            assertOwnerCurrent(owner);
            if (closed || generation !== dispatchGeneration) {
              throw new TurnDispatchRejectedError('Turn stopped before dispatch');
            }
          }
          const source = reserveSource();
          if (source && !closed) {
            await unlessStopped(assertLocalReserve(source));
            assertOwnerCurrent(owner);
            if (closed || generation !== dispatchGeneration) {
              throw new TurnDispatchRejectedError('Turn stopped before dispatch');
            }
          }
          return target.compactSession!(...args);
        };
      if (property === 'close' || property === 'detach') {
        const finish = target[property];
        return finish && (async (...args: Parameters<AgentSessionHandle['close']>) => {
          closed = true;
          stopDispatch();
          let completed = false;
          try {
            const result = await finish.apply(target, args);
            completed = true;
            return result;
          } finally {
            pause?.dispose(completed);
          }
        });
      }
      if (property === 'requiresModelSwitchRebuild')
        return async (model: string, options?: { providerId?: string | null }) =>
          (await crossesPool(model, options)) ||
          (await target.requiresModelSwitchRebuild?.(model, toEngine(options))) ||
          false;
      if (property === 'previewModelSwitch' && target.previewModelSwitch)
        return async (model: string, options?: { providerId?: string | null }) =>
          (await crossesPool(model, options))
            ? {
                action: 'rebuild',
                targetContextWindow: null,
                windowVerified: false,
                reason: 'Select the subscription account for the new provider',
              }
            : target.previewModelSwitch!(model, toEngine(options));
      if (property === 'setModel' && target.setModel)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['setModel']>>) => {
          if (await crossesPool(args[0], args[1]))
            throw new Error('Subscription provider switch requires rebuilding the session');
          const nextProviderId = args[1]?.providerId !== undefined ? args[1].providerId : providerId;
          const next = await providerFor(agent, { ...initial, model: args[0], providerId: nextProviderId }, auth, true);
          assertOwnerCurrent(owner);
          const nextDefault = next && isSubscriptionProvider(next) && (!readPool(next) || next === legacyDefaultProvider)
            ? next : undefined;
          const result = await target.setModel!(args[0], toEngine(args[1]), ...(args.slice(2) as []));
          currentModel = args[0];
          if (nextProviderId !== providerId) engineId = nextProviderId;
          providerId = nextProviderId;
          legacyDefaultProvider = nextDefault;
          return result;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function withSubscriptionAccounts<T extends BaseAgent>(agent: T, auth?: SubscriptionAccountRouting): T {
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'refreshLocalModels')
        return async (options?: RefreshLocalModelsOptions) => {
          if (target.kind === 'pi') return target.refreshLocalModels(options);
          const provider = target.kind === 'claude-code' ? 'anthropic' : 'openai';
          const ref = options?.providerId ? resolveSubscriptionPoolProviderRef(options.providerId) : null;
          const pool = readPool(provider);
          if (
            !pool ||
            (options?.providerId && ref?.kind !== provider) ||
            (ref && !ref.created && ref.providerId !== provider) ||
            options?.[NATIVE_SUBSCRIPTION_ACCOUNT] ||
            options?.credentialMode === 'gateway-key' ||
            (provider === 'openai' && options?.credentialMode === 'provider-oauth')
          )
            return target.refreshLocalModels(options);
          if (provider === 'anthropic')
            return refreshSubscriptionPoolClaudeModels(true, options?.providerId ?? undefined,
              account => target.refreshLocalModels({ ...options, [NATIVE_SUBSCRIPTION_ACCOUNT]: account }));
          if (options?.providerId || options?.credentialMode === 'oauth-bearer'
            || pool.accounts.some(account => !account.paused || !readLegacyCodexProviderId(account.id))) {
            const providers = options?.providerId ? [options.providerId]
              : [...new Set(pool.accounts.map(account => accountProviderId(provider, account.id)))];
            const refreshLegacy = (providerId: string, assertAccount: () => void) => target.refreshLocalModels({
              ...options, credentialMode: 'oauth-bearer', providerId,
              assertCurrent: () => { options?.assertCurrent?.(); assertAccount(); },
            });
            const applied = await Promise.all(providers.map(id => rediscoverSubscriptionPoolCodexModels(id, refreshLegacy)));
            return applied.some(Boolean);
          }
          const lease = await acquireSubscriptionAccount(provider, undefined, [], true);
          try {
            return await target.refreshLocalModels({
              ...options,
              [NATIVE_SUBSCRIPTION_ACCOUNT]: lease?.account,
            });
          } finally {
            lease?.release();
          }
        };
      if (property === 'oneShot' && target.kind === 'codex')
        return async (prompt: string, options?: Parameters<BaseAgent['oneShot']>[1]) => {
          const pause = watchOpenAiPause(() => 'default');
          try {
            return await target.oneShot(prompt, { ...options, admitDefaultSubscription: pause.admit });
          } finally {
            pause.dispose(true);
          }
        };
      if (property === 'startSession')
        return async ({ startupSignal, ...rest }: StartSessionOptions) => {
          const options: StartSessionOptions = rest.deviceHosted && startupSignal ? { ...rest, startupSignal } : rest;
          const stop = options.deviceHosted ? undefined : startupSignal;
          const waitToStart = <T>(work: Promise<T>, discard?: (late: T) => void) =>
            untilStopped(work, stop ? [stop] : [], () => stop?.reason, discard);
          const retryIdentity = currentCodexAccountReadRetryIdentity({ agentKind: target.kind,
            providerId: options.providerId?.trim() || null, remoteHostId: options.remoteHostId, deviceHosted: !!options.deviceHosted });
          const startLegacy = async () => {
            if (retryIdentity) throw new AgentStartupStoppedError(codexAccountReadRetryIdentityChanged());
            const owner = activeOwnerScopeKey();
            const provider = await providerFor(target, options, auth, true);
            assertOwnerCurrent(owner);
            const codexDefault = target.kind === 'codex' && provider === 'openai';
            const legacyDefaultProvider = provider && isSubscriptionProvider(provider) && (codexDefault || !readPool(provider)) ? provider : undefined;
            const checksSeparateLogin = !options.deviceHosted && !options.remoteHostId;
            try {
              if (checksSeparateLogin) {
                const hold = await waitToStart(readSeparateLoginHold(auth, options.sessionId, options.providerId, options.model));
                assertOwnerCurrent(owner);
                if (hold) throw poolReserveHoldError([hold]);
              }
              if (codexDefault) assertOpenAiDefaultAvailable();
              if (legacyDefaultProvider === 'openai') {
                await waitToStart(assertLegacyOpenAiReserveAvailable(options.model, options.deviceHosted
                  ? resolveDesktopHostedReservePercent({
                      providerId: options.providerId?.trim() || 'openai',
                      controllerReserve: options.subscriptionReservePercent,
                      guest: Boolean(options.deviceHosted.guest),
                    })
                  : await readLocalReservePercent(auth, options.sessionId, options.providerId?.trim() || 'openai', options.model)));
              }
              if (legacyDefaultProvider === 'anthropic' && target.kind === 'claude-code') {
                const legacyReserve = options.deviceHosted
                  ? resolveDesktopHostedReservePercent({
                      providerId: options.providerId?.trim() || 'anthropic',
                      controllerReserve: options.subscriptionReservePercent,
                      guest: Boolean(options.deviceHosted.guest),
                    })
                  : await readLocalReservePercent(auth, options.sessionId, options.providerId?.trim() || 'anthropic', options.model);
                await waitToStart(assertLegacyClaudeQuotaAvailable(auth, options.model, legacyReserve));
              }
              stop?.throwIfAborted();
            } catch (error) {
              throw new AgentStartupStoppedError(error);
            }
            return guardAccountSwitch(await target.startSession(options), target, options, auth, undefined, legacyDefaultProvider,
              undefined, undefined, checksSeparateLogin ? 'separate-login' : undefined);
          };
          const keys = [
            options.sessionId ? `task:${options.sessionId}` : '',
            options.resumeSessionId ? `native:${options.resumeSessionId}` : '',
          ].filter(Boolean);
          const reselectionTask = target.kind === 'codex' && !options.deviceHosted && !options.remoteHostId
            && options.providerId?.trim() === 'openai' ? options.sessionId : undefined;
          const reselection = reselectionTask ? readCodexSourceReselection(reselectionTask) : undefined;
          const assertReselection = reselection && reselectionTask ? () => {
            if (readCodexSourceReselection(reselectionTask) !== reselection
              || !reselection.prepared || reselection.model !== options.model || options.resumeSessionId) {
              throw new Error('The task subscription account changed');
            }
          } : undefined;
          let provider: string | null = null;
          let imported: string | undefined;
          let selectingFirstOpenAiAccount = false;
          try {
            assertReselection?.();
            if (!options.remoteHostId && options.providerId) await auth?.preparePool?.(options.providerId);
            imported = await historicalCodexAccount(target, options, options.resumeSessionId, keys, auth,
              !options.deviceHosted && options.providerId?.trim() === 'openai' ? options.sessionId : undefined);
            provider = imported ? 'openai' : await resolveSubscriptionPoolProvider(target, options, auth);
            if (reselection && provider !== 'openai') throw new Error('No subscription account is available');
            const localCodexResume = target.kind === 'codex' && !!options.resumeSessionId && !options.deviceHosted && !options.remoteHostId;
            const ref = resolveSubscriptionPoolProviderRef(provider ?? (localCodexResume ? options.providerId?.trim() : undefined));
            const resumeCreatedPool = localCodexResume && ref?.kind === 'openai' && ref.created;
            if (!provider) {
              if (resumeCreatedPool) throw new Error('No subscription account is available');
              return startLegacy();
            }
            const kind = kindOf(provider);
            const legacyKey = ref?.apiKey ? legacyApiKeyPoolBinding(options.sessionId, provider) : undefined;
            const standaloneKey = ref?.apiKey && options.providerId === provider && !options.deviceHosted
              && isStandaloneApiKeyPoolConnection(provider) && (!legacyKey || legacyKey === ref.ownAccount)
              && keys.every(key => {
                const binding = readAccountBinding(key, kind);
                return !binding || binding.accountId === ref.ownAccount;
              });
            if (standaloneKey) return startLegacy();
            if (ref?.apiKey && pinnedOwnAccount(ref) && !keys.some(key => readAccountBinding(key, kind))
              && !legacyKey) return startLegacy();
            if (kind === 'openai' && options.providerId && keys.length
              && !keys.some(key => readAccountBinding(key, kind))) {
              const migrated = ref?.apiKey ? legacyKey : legacyApiKeyPoolBinding(options.sessionId, options.providerId);
              if (migrated && (options.resumeSessionId || ref?.apiKey || accountProviderId(kind, migrated) === provider)) {
                await writeAccountBindings(keys, kind, migrated, options.providerId);
                imported = migrated;
              }
            }
            imported ??= legacyConnectionAccount(options.providerId?.trim(), keys, target.kind, !!options.resumeSessionId);
            if (!reselection && !imported && options.sessionId && !options.deviceHosted && auth?.routedAccount) {
              const owner = activeOwnerScopeKey();
              const routed = await auth.routedAccount(options.sessionId, options.providerId?.trim() || provider);
              assertOwnerCurrent(owner);
              const bound = routed ? keys.map(key => readAccountBinding(key, kind)).find(Boolean) : undefined;
              if (routed && (!bound || bound.accountId === routed)) imported = routed;
              else if (routed && !options.resumeSessionId) {
                await writeAccountBindings(keys, kind, routed, ref?.providerId);
                imported = routed;
              }
            }
            if (!imported && options.resumeSessionId && !keys.some(key => readAccountBinding(key, kind))) {
              if (kind === 'openai') {
                if (!resumeCreatedPool && (target.kind !== 'pi' || options.deviceHosted)) return startLegacy();
                selectingFirstOpenAiAccount = true;
              } else {
                if (!readPool(kind)?.accounts.some(account => account.id === 'default'))
                  throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
                await writeAccountBindings(keys, kind, 'default');
              }
            }
          } catch (error) {
            throw new AgentStartupStoppedError(error);
          }
          if (!provider) return startLegacy();
          const poolProvider = provider;
          const reservePercent = options.deviceHosted
            ? resolveDesktopHostedReservePercent({
                providerId: options.providerId?.trim() || poolProvider,
                controllerReserve: options.subscriptionReservePercent,
                guest: Boolean(options.deviceHosted.guest),
              })
            : await readLocalReservePercent(auth, options.sessionId, options.providerId?.trim() || poolProvider, options.model);
          const tried = new Set<string>();
          let lastFailure: unknown;
          for (;;) {
            let lease: SubscriptionAccountLease | null = null;
            let startOptions: StartSessionOptions;
            let unregister = () => {};
            let mixedOpenAiPool = false;
            const poolTurn: { current?: { delivered: boolean; rejection?: OpenAiGroupProbeResult } } = {};
            try {
              stop?.throwIfAborted();
              assertReselection?.();
              lease = await waitToStart(acquireSubscriptionAccount(poolProvider, options.model, reselection ? [] : keys, false, {
                remote: !!options.deviceHosted, ownComputer: !!options.deviceHosted && !options.deviceHosted.guest,
                accountId: reselection ? undefined : imported, resuming: !!options.resumeSessionId && !selectingFirstOpenAiAccount,
                ...(reselection ? { planQuotaOnly: true } : { includeApiKeys: true as const }),
                ...(reservePercent ? { reservePercent } : {}),
                ...(target.kind === 'codex' || target.kind === 'pi' || target.kind === 'claude-code' ? { agent: target.kind } : {}),
                ...(tried.size ? { exclude: tried } : {}),
                ...(target.kind === 'claude-code' && (options.reviewMode || options.deviceHosted
                  || isolatedBotProfile(options.botRuntimeProfile) || options[LOCAL_AGENT_CLIENT]?.hostToolsOnly)
                  ? { userSettingsLoaded: false } : {}),
              }), late => late?.release());
              if (!lease) {
                if (lastFailure !== undefined) throw lastFailure;
                if (reselection || (target.kind === 'codex' && selectingFirstOpenAiAccount))
                  throw new Error('No subscription account is available');
                return startLegacy();
              }
              assertReselection?.();
              if (reselection && accountProviderId('openai', lease.accountId) !== 'openai') {
                throw new Error('The task subscription account changed');
              }
              const routed = engineOptions(options, lease, target.kind, target.kind === 'codex' && !options.deviceHosted);
              mixedOpenAiPool = kindOf(poolProvider) === 'openai'
                && apiKeyPoolMembers(accountProviderId('openai', lease.accountId)).length > 0;
              const account = routed[NATIVE_SUBSCRIPTION_ACCOUNT];
              if (account) {
                const providerId = options.providerId?.trim();
                const unregisterAccount = registerSessionSubscriptionAccount(options.sessionId, account, lease.accountId, {
                  mixedOpenAiPool,
                  deviceHosted: !!options.deviceHosted,
                });
                unregister = unregisterAccount;
                if (target.kind === 'codex' && providerId && routed.providerId && routed.providerId !== providerId) {
                  const unbindExecution = bindNativePoolSessionExecution(options.sessionId, {
                    providerId,
                    connectionId: routed.providerId,
                    assertCurrent: lease.assertDispatchable,
                    account,
                  });
                  unregister = () => { unbindExecution(); unregisterAccount(); };
                }
              } else if (lease.apiConnectionId) unregister = bindPoolExecutionRoute(options.sessionId, {
                providerId: options.providerId?.trim() || poolProvider,
                connectionId: lease.apiConnectionId,
                assertCurrent: lease.assertDispatchable,
                logicalModel: lease.logicalModel,
                captureTurnRejection: () => {
                  const turn = poolTurn.current;
                  return turn && (result => {
                    if (poolTurn.current === turn && !result.ok
                      && (result.code === 'QUOTA_EXCEEDED' || result.code === 'AUTH_INVALID')) turn.rejection = result;
                  });
                },
              });
              startOptions = lease.apiConnectionId && options.model
                ? { ...routed, model: apiKeyEngineModel(options.model, target.kind) } : routed;
              stop?.throwIfAborted();
            } catch (error) {
              unregister();
              lease?.release();
              if (lastFailure !== undefined && !stop?.aborted) throw lastFailure;
                throw error instanceof AgentStartupStoppedError ? error : new AgentStartupStoppedError(error);
            }
            const current = lease;
            let handle: AgentSessionHandle | undefined;
            try {
              const sessionProvider = options.providerId?.trim() || poolProvider;
              const engineId = startOptions.providerId ?? engineProviderId(
                sessionProvider, current.accountId, target.kind === 'codex' && !options.deviceHosted, target.kind === 'pi',
              );
              if (reselection && reselectionTask) await assertCodexSourceReselectionCurrent(reselectionTask, reselection);
              assertReselection?.();
              if (retryIdentity) {
                try {
                  if (!current.assertCodexAccountReadRetryStartup) throw codexAccountReadRetryIdentityChanged();
                  current.assertCodexAccountReadRetryStartup();
                } catch (error) {
                  throw new AgentStartupStoppedError(error);
                }
              }
              handle = await target.startSession(startOptions);
              if (reselection && reselectionTask) await assertCodexSourceReselectionCurrent(reselectionTask, reselection);
              const nativeKey = `native:${handle.id}`;
              await current.bind([...keys, nativeKey], reselection ? () => {
                assertReselection?.();
                if (accountProviderId('openai', current.accountId) !== 'openai') {
                  throw new Error('The task subscription account changed');
                }
                if (nativeKey === `native:${reselection.nativeSessionId}` || readAccountBinding(nativeKey, 'openai')) {
                  throw new Error('The Codex thread is already bound');
                }
              } : undefined);
              if (reselection && reselectionTask) await finishCodexSourceReselection(reselectionTask, reselection);
              return guardAccountSwitch(wrapHandle(handle, current, unregister, options.model, !!options.deviceHosted,
                target.kind === 'codex' || target.kind === 'pi' || target.kind === 'claude-code' ? target.kind : undefined,
                current.apiConnectionId || mixedOpenAiPool ? poolTurn : undefined), target, {
                ...options,
                providerId: sessionProvider,
              }, auth, engineId, undefined, current.account && kindOf(poolProvider) === 'openai' ? current.accountId : undefined,
              current.verifyLinkedLogin,
              !options.deviceHosted && current.account
                ? { kind: kindOf(poolProvider), accountId: current.accountId } : undefined);
            } catch (error) {
              let failure: unknown = error;
              const switchable = current.observeFailure(error, options.model, 'start');
              const release = () => {
                unregister();
                current.release();
              };
              let stopped = false;
              if (handle) {
                await handle.close();
                release();
                stopped = true;
                failure = new AgentStartupStoppedError(error);
              } else if (
                error instanceof AgentStartupStoppedError ||
                error instanceof AgentNotAuthenticatedError
              ) {
                release();
                stopped = true;
              } else if (error instanceof AgentStartupCleanupPendingError)
                void error.whenStopped.then(release, () => {});
              if (!stopped || !switchable || options.resumeSessionId || (current.pinned && imported !== undefined)) throw failure;
              tried.add(current.accountId);
              lastFailure = failure;
            }
          }
        };
      if (property === 'requiresCodexThreadHostTransfer')
        return async (options: Parameters<BaseAgent['requiresCodexThreadHostTransfer']>[0]) => {
          const execution = options.remoteHostId ? undefined : readPoolSessionExecution(options.sessionId);
          if (execution) {
            const targetProvider = options.providerId?.trim();
            const matchesTarget = () => {
              if (isPoolSessionExecutionCurrent(options.sessionId, execution, targetProvider, options.model))
                return true;
              if (targetProvider !== 'openai' || execution.connectionId !== targetProvider || !('account' in execution)
                || !isPoolSessionExecutionCurrent(options.sessionId, execution, execution.providerId, options.model))
                return false;
              try {
                const binding = readSessionSubscriptionAccountBinding(options.sessionId);
                const ref = resolveSubscriptionPoolProviderRef(execution.providerId);
                return !!binding && !binding.deviceHosted && binding.account === execution.account
                  && !!ref && isLegacyAliasOfBuiltInCodexPool(ref, binding.poolAccountId);
              } catch { return false; }
            };
            if (!matchesTarget()) return target.requiresCodexThreadHostTransfer(options);
            const result = await target.requiresCodexThreadHostTransfer({
              ...options,
              providerId: execution.connectionId,
              ...('account' in execution ? { [NATIVE_SUBSCRIPTION_ACCOUNT]: execution.account } : {}),
            });
            return matchesTarget() ? result : target.requiresCodexThreadHostTransfer(options);
          }
          let binding: ReturnType<typeof readSessionSubscriptionAccountBinding>;
          try { binding = readSessionSubscriptionAccountBinding(options.sessionId); } catch { binding = undefined; }
          const ref = resolveSubscriptionPoolProviderRef(options.providerId?.trim());
          if (!binding || !ref || (binding.poolAccountId !== ref.ownAccount
            && accountProviderId(ref.kind, binding.poolAccountId) !== ref.providerId))
            return target.requiresCodexThreadHostTransfer(options);
          return target.requiresCodexThreadHostTransfer({
            ...options,
            providerId: binding.deviceHosted
              ? options.providerId : engineProviderId(options.providerId, binding.poolAccountId, target.kind === 'codex'),
            [NATIVE_SUBSCRIPTION_ACCOUNT]: binding.account,
          });
        };
      if (property === 'forkSdkSession')
        return async (options: ForkSdkSessionOptions) => {
          const key = `native:${options.sourceSdkSessionId}`;
          let imported = await historicalCodexAccount(target, options, options.sourceSdkSessionId, [key], auth);
          const provider = imported ? 'openai' : await resolveSubscriptionPoolProvider(target, options, auth);
          if (!provider) return target.forkSdkSession(options);
          imported ??= legacyConnectionAccount(options.providerId?.trim(), [key], target.kind, true);
          const kind = kindOf(provider);
          if (!imported && !readAccountBinding(key, kind)) {
            if (kind === 'openai') {
              return target.forkSdkSession(options);
            } else await writeAccountBindings([key], kind, 'default');
          }
          const pinned = readAccountBinding(key, kind);
          const api = kind === 'openai' && pinned ? apiKeyPoolMember(pinned.accountId) : undefined;
          const engine = target.kind === 'codex' || target.kind === 'pi' ? target.kind : undefined;
          if (api && !engine)
            throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
          const lease = api
            ? await acquireSubscriptionAccount(provider, options.model, [key], true, {
              accountId: imported, resuming: true, includeApiKeys: true,
              agent: engine,
              remote: !!options.hostedForkAccess || !!options.hostedGuestHome,
              ownComputer: options.hostedForkAccess?.ownComputer === true,
              forkHistoryGuard: () => options.hostedForkAccess?.assertCurrent(),
            })
            : await acquireSubscriptionAccount(provider, options.model, [key], true, { accountId: imported, resuming: true });
          if (!lease) {
            if (api) throw new Error('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task API key account is unavailable');
            return target.forkSdkSession(options);
          }
          try {
            const routed = engineOptions(options, lease, target.kind);
            if (api) options.hostedForkAccess?.assertCurrent();
            const result = await target.forkSdkSession(lease.apiConnectionId
              ? { ...routed, providerId: lease.apiConnectionId,
                model: routed.model ? apiKeyEngineModel(routed.model, target.kind) : routed.model } : routed);
            await lease.bind([...(api ? [] : [key]), `native:${result.newSdkSessionId}`]);
            return result;
          } finally {
            lease.release();
          }
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

return { withSubscriptionAccounts, resolveSubscriptionPoolProvider };
}
