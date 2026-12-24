import { realpathSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { getActiveCatalog } from '../../../../../desktop/src/main/maker-host/active-catalog.js';
import { desktopMakerLogger } from '../../../../../desktop/src/main/maker-host/logger-adapter.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { createOverrideSettingsFile } from '../../../../../desktop/src/main/maker-host/override-settings-file.js';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../../../../../desktop/src/main/maker-host/provider-route.js';
import { parseProviderGroupCommand } from '../../../../../desktop/src/main/provider-group/ipcCore.js';
import { withProviderGroupMutation } from '../../../../../desktop/src/main/provider-group/managementScope.js';
import { selectOpenAiGroupProbe } from '../../../../../desktop/src/main/provider-group/openAiAccountProjection.js';
import { MAX_PROVIDER_GROUP_SESSION_PREFS } from '../../../../../desktop/src/main/provider-group/sessionPrefs.js';
import { apiKeyMemberForConnection, apiKeyPoolMembers, saveApiKeyPoolMembers } from '../../../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { placeSubscriptionAccount, providerAccounts, readMergedProviderAccount, renameCreatedSubscriptionProvider, resolveSubscriptionPoolProvider } from '../../../../../desktop/src/main/subscription-accounts/placement.js';
import { readPool, updatePool } from '../../../../../desktop/src/main/subscription-accounts/store.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { openAiAccountGroupKind, type OpenAiGroupAccount, type OpenAiGroupApiAgent, type OpenAiGroupProbeResult } from '../../../../../desktop/src/shared/openAiAccountGroup.js';
import { PROVIDER_GROUP_DEFAULT_LIMIT, PROVIDER_GROUP_DEFAULT_WEIGHT, PROVIDER_GROUP_STORAGE_MEMBER_CAP, type ProviderGroupCommand, type ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import { DEFAULT_ROUTE_STRATEGY } from '../../../../../desktop/src/shared/routeStrategy.js';
import { subscriptionBrandName } from '../../../../../desktop/src/shared/subscriptionProviderName.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';

export const PROVIDER_GROUP_ACCOUNT_ACTIONS = ['account-merge', 'account-test', 'account-quota', 'rebalance-decision', 'rebalance-preference'] as const;
export type ProviderGroupAccountAction = (typeof PROVIDER_GROUP_ACCOUNT_ACTIONS)[number];
export type ProviderGroupAccountLease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
export type ProviderGroupRequestScope = RequestDocumentScope & { assertBeforeCommit?(): void };
export type AccountActionControl = { readonly signal: AbortSignal; canWrite(): boolean; assertWritable(): void; assertDelivery(): void };
export type RebalanceDecisionControl = AccountActionControl & { writeAutoRebalance(): Promise<void>; markCommitted(): void };
export type RebalancePreferenceControl = AccountActionControl & { writeEnabled(): Promise<void>; markCommitted(): void };
export type AccountQuotaPoolView = { accounts: readonly { id: string; identity?: unknown; usage?: unknown }[] };
export interface ProviderGroupLinkedAccountSource {
  readonly owner: { readonly dataOwnerId: string | null; readonly ownerGeneration: number };
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertBeforeCommit(): void;
}
export interface ProviderGroupAccountActionsPorts {
  profileDir: string; lease(): ProviderGroupAccountLease | null; scope(ctx: HostIpcHandlerContext): ProviderGroupRequestScope | null;
  isHeld(): boolean; holdGeneration(): number; assertWritable?(): void; ownerKey?(): string; now?(): number;
  listLocalAccounts(): Promise<ProviderView[]>; listGroups(): Record<string, ProviderGroupConfig>; readGroup(providerId: string): ProviderGroupConfig | null;
  writeGroup?(providerId: string, config: unknown, expectedConfig?: ProviderGroupConfig | null, assertWritable?: () => void): Promise<ProviderGroupConfig | null>;
  probeAccount?(id: string, agent?: OpenAiGroupApiAgent, control?: AccountActionControl): Promise<OpenAiGroupProbeResult>;
  refreshAccountQuota?(providerId: string, forceUsage: boolean, control?: AccountActionControl): Promise<AccountQuotaPoolView>;
  mergeLocalAccounts?: ((source: string, target: string, assertCurrent: () => void) => Promise<void>) | null;
  rebalanceDecision(sessionId: string, memberKey: string, remember: boolean, clientId: string | undefined, control: RebalanceDecisionControl): Promise<boolean>;
  rebalancePreference(sessionId: string, enabled: boolean, control: RebalancePreferenceControl): Promise<boolean>;
  changed?(providerId: string): void;
  withWriter?<T>(work: () => Promise<T>): Promise<T>;
}

type SessionPrefsFile = { autoRebalance: Record<string, number>; disabledRebalance: Record<string, number> };
type MergeFlight = { token: symbol; factory: symbol; alive(): boolean };
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const accountMergesInFlight = new Map<string, MergeFlight>();
const pruneSessions = (sessions: Record<string, number>) => {
  const entries = Object.entries(sessions);
  return entries.length <= MAX_PROVIDER_GROUP_SESSION_PREFS ? sessions : Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, MAX_PROVIDER_GROUP_SESSION_PREFS));
};
const normalizeSessions = (value: unknown) => {
  const out: Record<string, number> = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) for (const [id, at] of Object.entries(value)) if (SESSION_ID_PATTERN.test(id) && typeof at === 'number' && Number.isFinite(at) && at > 0) out[id] = at;
  return pruneSessions(out);
};
const sessionPrefsStore = createOverrideSettingsFile<SessionPrefsFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-session-prefs.json'), scopeKey: activeOwnerScopeKey,
  defaults: { autoRebalance: {}, disabledRebalance: {} }, label: 'provider-group-session-prefs', maxBytes: 512 * 1024,
  preserveUnreadableFile: true, logLoadedValue: false, log: desktopMakerLogger.child('provider-group-session-prefs'),
  normalize: raw => ({ autoRebalance: normalizeSessions((raw as Partial<SessionPrefsFile> | null)?.autoRebalance), disabledRebalance: normalizeSessions((raw as Partial<SessionPrefsFile> | null)?.disabledRebalance) }),
});
export function readProviderGroupSessionPrefs(sessionId: string): { autoRebalance: boolean; rebalanceDisabled: boolean } {
  if (!SESSION_ID_PATTERN.test(sessionId)) return { autoRebalance: false, rebalanceDisabled: false };
  sessionPrefsStore.invalidateIfChanged();
  const { autoRebalance, disabledRebalance } = sessionPrefsStore.read();
  return { autoRebalance: autoRebalance[sessionId] !== undefined, rebalanceDisabled: disabledRebalance[sessionId] !== undefined };
}
const sweepInFlightMerges = () => { for (const [key, entry] of accountMergesInFlight) if (!entry.alive()) accountMergesInFlight.delete(key); };
function denyLocalOnly(): never { throwIpcError('PERMISSION_DENIED', 'Provider groups are local only'); }
function rejectScope(message = 'Provider group account authority changed'): never { throwIpcError('PRECONDITION_FAILED', message); }
function isAccountAction(action: unknown): action is ProviderGroupAccountAction { return typeof action === 'string' && (PROVIDER_GROUP_ACCOUNT_ACTIONS as readonly string[]).includes(action); }

function accountDirectory(views: readonly ProviderView[], groups: Record<string, ProviderGroupConfig>, groupId: string, canonical: boolean): OpenAiGroupAccount[] {
  const group = views.find(view => view.id === groupId && !view.subscriptionPoolAlias);
  if (!group || !openAiAccountGroupKind(group)) return [];
  const config = Object.hasOwn(groups, groupId) ? groups[groupId] : null;
  const included = new Set([groupId, ...config?.localAccountIds ?? [], ...(canonical ? apiKeyPoolMembers(groupId) : []).map(m => m.connectionId)]);
  const list = views.flatMap((view): OpenAiGroupAccount[] => {
    const kind = openAiAccountGroupKind(view);
    if (!kind || view.subscriptionPoolAlias) return [];
    const connected = view.connected && !view.suspended && !view.removed && (kind === 'subscription' || selectOpenAiGroupProbe(view) !== undefined);
    return !connected && !included.has(view.id) ? [] : [{ id: view.id, name: view.name, kind, included: included.has(view.id), connected }];
  });
  for (const id of config?.localAccountIds ?? []) if (!list.some(account => account.id === id)) list.push({ id, name: id, kind: 'apiKey', included: true, connected: false });
  return list;
}

async function mergeOpenAiPool(views: readonly ProviderView[], source: string, target: string, assertCurrent: () => void, canRename: () => boolean): Promise<void> {
  const kindOf = (id: string) => { const row = views.find(p => p.id === id) ?? getActiveCatalog().providers.find(p => p.id === id); return row && openAiAccountGroupKind(row); };
  await withProviderGroupMutation(async () => {
    assertCurrent();
    if (readMergedProviderAccount(source) || readMergedProviderAccount(target)) rejectScope('Providers cannot be merged');
    const from = kindOf(source), to = kindOf(target), pool = readPool('openai'), targetHasNative = providerAccounts('openai', pool?.accounts ?? [], target).length > 0;
    if (from === 'apiKey' && (to === 'subscription' || (to === 'apiKey' && targetHasNative))) {
      if (resolveSubscriptionPoolProvider(target)?.kind !== 'openai') rejectScope('Unknown subscription provider');
      if (target === 'openai' && !readPool('openai') && isNativeProviderAuthBound('openai')) {
        await updatePool('openai', current => { assertCurrent(); return isNativeProviderAuthSharedSystemCredential('openai') ? current : { ...current, legacyCodexDefault: true }; });
      }
      const activePool = readPool('openai');
      if (!activePool) rejectScope('Subscription pool not available');
      if (providerAccounts('openai', activePool.accounts, source).length || apiKeyPoolMembers(source).some(m => m.connectionId !== source)) rejectScope('The source has other accounts');
      await saveApiKeyPoolMembers(target, [{ connectionId: source }], assertCurrent, undefined, undefined, undefined, true);
      if (resolveSubscriptionPoolProvider(target)?.created && canRename()) {
        const identities = providerAccounts('openai', readPool('openai')?.accounts ?? [], target).map(a => a.lastConfirmedIdentity).filter((v): v is string => Boolean(v));
        await renameCreatedSubscriptionProvider(target, subscriptionBrandName('openai'), { onlyIfGenerated: true, identities });
      }
      return;
    }
    if (from !== 'subscription' || to !== 'apiKey' || source === 'openai') rejectScope('Providers cannot be merged');
    const accounts = providerAccounts('openai', readPool('openai')?.accounts ?? [], source);
    if (!accounts.length || apiKeyPoolMembers(source).length) rejectScope('Account not found');
    await saveApiKeyPoolMembers(target, [{ connectionId: target }], assertCurrent);
    await placeSubscriptionAccount('openai', accounts.map(account => account.id), target, assertCurrent);
  }, { assertWritable: assertCurrent });
}

export function createProviderGroupAccountActions(ports: ProviderGroupAccountActionsPorts) {
  const database = getCurrentDbClientSnapshot() ?? rejectScope(), { client, userId: ownerId, clientEpoch } = database;
  const initialOwner = getActiveDataOwnerPushStamp();
  if (!initialOwner.dataOwnerId || initialOwner.dataOwnerId !== ownerId) rejectScope();
  const { ownerGeneration } = initialOwner, readOwnerKey = () => ports.ownerKey ? ports.ownerKey() : activeOwnerScopeKey();
  const ownerKey = readOwnerKey(), scopeKey = activeOwnerScopeKey(), accountDir = ownerScopedUserDataPath('.'), profile = realpathSync.native(ports.profileDir);
  const lease: ProviderGroupAccountLease = ports.lease() ?? rejectScope();
  if (lease.profile !== profile) rejectScope();
  const lifetime = new AbortController(), factory = Symbol('provider-group-account-actions');
  const now = () => ports.now ? ports.now() : Date.now(), canonical = ports.mergeLocalAccounts !== null;
  const sameOwner = (stamp: { dataOwnerId: string | null; ownerGeneration: number }) => stamp.dataOwnerId === ownerId && stamp.ownerGeneration === ownerGeneration;
  const isOwnerAlive = () => !lifetime.signal.aborted && !isAppSessionBoundaryPending()
    && sameOwner(getActiveDataOwnerPushStamp()) && readOwnerKey() === ownerKey && activeOwnerScopeKey() === scopeKey;
  function assertAuthority(): void {
    const db = getCurrentDbClientSnapshot();
    if (!isOwnerAlive() || !db || db.client !== client || db.clientEpoch !== clientEpoch || db.userId !== ownerId
      || ownerScopedUserDataPath('.') !== accountDir || ports.lease() !== lease || lease.profile !== profile || realpathSync.native(ports.profileDir) !== profile) rejectScope();
  }
  assertAuthority();

  function capture(ctx: HostIpcHandlerContext) {
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local') denyLocalOnly();
    assertAuthority();
    const scope = ports.scope(ctx), { callerDocument, assertCallerAuthorized, registerReplyCheck, onReplyFinished } = ctx;
    if (!scope || !callerDocument || !assertCallerAuthorized || !registerReplyCheck || !onReplyFinished) rejectScope();
    const { registration } = scope, { document: docId, connection, signal: regSignal } = registration, reqSignal = ctx.signal;
    const holdGen = ports.holdGeneration();
    if (!Number.isSafeInteger(holdGen) || holdGen < 0) rejectScope();
    const signal = AbortSignal.any([lifetime.signal, reqSignal, regSignal, scope.signal]);
    const assertDelivery = () => {
      if (getDeviceLinkInvokeContext()) denyLocalOnly();
      if (signal.aborted) rejectScope();
      assertAuthority();
      if (ctx.caller !== 'local' || ctx.callerDocument !== docId || ctx.signal !== reqSignal || scope.registration !== registration
        || registration.document !== docId || registration.connection !== connection || registration.signal !== regSignal
        || !sameOwner(registration.owner) || !sameOwner(ctx.owner)) rejectScope();
      scope.assertCurrent();
      assertCallerAuthorized();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent(); else lease.assertCurrent();
    };
    const assertWritable = () => {
      assertDelivery();
      if (ports.isHeld() || ports.holdGeneration() !== holdGen) rejectScope('Provider group write held');
      scope.assertBeforeCommit?.();
      ports.assertWritable?.();
      captureDomainAdmission(ports.profileDir, lease)();
    };
    registerReplyCheck(() => { try { assertDelivery(); return true; } catch { return false; } });
    assertWritable();
    const control: AccountActionControl = { signal, canWrite: () => { try { assertWritable(); return true; } catch { return false; } }, assertWritable, assertDelivery };
    return { control, assertDelivery, assertWritable };
  }

  function captureLinked(link: ProviderGroupLinkedAccountSource) {
    assertAuthority();
    if (!getDeviceLinkInvokeContext() || !sameOwner(link.owner)) rejectScope();
    const holdGen = ports.holdGeneration();
    if (!Number.isSafeInteger(holdGen) || holdGen < 0) rejectScope();
    const signal = AbortSignal.any([lifetime.signal, link.signal]);
    const assertDelivery = () => {
      if (!getDeviceLinkInvokeContext() || signal.aborted) rejectScope();
      assertAuthority();
      link.assertCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent(); else lease.assertCurrent();
    };
    const assertWritable = () => {
      assertDelivery();
      if (ports.isHeld() || ports.holdGeneration() !== holdGen) rejectScope('Provider group write held');
      link.assertBeforeCommit();
      ports.assertWritable?.();
      captureDomainAdmission(ports.profileDir, lease)();
    };
    assertWritable();
    const control: AccountActionControl = { signal, canWrite: () => { try { assertWritable(); return true; } catch { return false; } }, assertWritable, assertDelivery };
    return { control, assertDelivery, assertWritable };
  }

  const readAccounts = async () => ({ views: [...new Map((await ports.listLocalAccounts()).map(view => [view.id, view])).values()], groups: ports.listGroups() });
  const keyGuard = (id: string, control: AccountActionControl) => {
    const revision = getProviderRouteCredentialRevision(id);
    const assertKey = () => { if (isProviderRouteMutationInProgress(id) || getProviderRouteCredentialRevision(id) !== revision) rejectScope('The API key changed during provider management'); };
    const assertCurrent = () => { control.assertWritable(); assertKey(); };
    const canWrite = () => { try { assertCurrent(); return true; } catch { return false; } };
    return { assertKey, assertCurrent, canWrite, scoped: { ...control, assertWritable: assertCurrent, canWrite } };
  };

  type RebalanceCommand = Extract<ProviderGroupCommand, { action: 'rebalance-preference' | 'rebalance-decision' }>;
  async function runRebalance(command: RebalanceCommand, control: AccountActionControl, assertDelivery: () => void, assertWritable: () => void) {
    let committed = false;
    const commit = () => { assertWritable(); committed = true; };
    const updatePrefs = async (edit: (value: SessionPrefsFile) => Partial<SessionPrefsFile>) => {
      assertWritable();
      await sessionPrefsStore.updateAtomic(({ value }) => { assertWritable(); return edit(value); }, { assertWritable });
      committed = true;
    };
    const run = () => command.action === 'rebalance-preference'
      ? ports.rebalancePreference(command.sessionId, command.enabled, {
        ...control, markCommitted: commit,
        writeEnabled: () => updatePrefs(value => {
          const disabledRebalance = { ...value.disabledRebalance };
          if (command.enabled) delete disabledRebalance[command.sessionId]; else disabledRebalance[command.sessionId] = now();
          return { ...value, disabledRebalance: pruneSessions(disabledRebalance) };
        }),
      })
      : ports.rebalanceDecision(command.sessionId, command.memberKey, command.remember, command.clientId, {
        ...control, markCommitted: commit,
        writeAutoRebalance: () => updatePrefs(value => ({ ...value, autoRebalance: pruneSessions({ ...value.autoRebalance, [command.sessionId]: now() }) })),
      });
    const ok = await (ports.withWriter ? ports.withWriter(run) : run());
    if (!committed) assertWritable();
    assertDelivery();
    return { ok };
  }

  async function executeLinked(link: ProviderGroupLinkedAccountSource, raw: unknown): Promise<unknown> {
    const { control, assertDelivery, assertWritable } = captureLinked(link);
    const command = parseProviderGroupCommand(raw);
    if (command.action !== 'rebalance-preference' && command.action !== 'rebalance-decision') {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Only rebalance choices are available to linked computers');
    }
    assertWritable();
    return runRebalance(command, control, assertDelivery, assertWritable);
  }

  async function execute(ctx: HostIpcHandlerContext, raw: unknown): Promise<unknown> {
    const { control, assertDelivery, assertWritable } = capture(ctx);
    const command = parseProviderGroupCommand(raw);
    if (!isAccountAction(command.action)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Unsupported provider group account action');
    assertWritable();

    if (command.action === 'rebalance-preference' || command.action === 'rebalance-decision') {
      return runRebalance(command, control, assertDelivery, assertWritable);
    }

    if (command.action === 'account-quota') {
      const run = async () => {
        const { views, groups } = await readAccounts();
        assertWritable();
        const account = accountDirectory(views, groups, command.providerId, canonical).find(item => item.id === command.accountId), refresh = ports.refreshAccountQuota;
        if (!account?.included || account.kind !== 'subscription' || !refresh) rejectScope('Subscription account unavailable');
        return refresh(account.id, true, control);
      };
      const view = await (ports.withWriter ? ports.withWriter(run) : run());
      assertDelivery();
      return view.accounts.map(({ id, identity, usage }) => ({ id, identity, usage }));
    }

    if (command.action === 'account-test') {
      const id = command.accountId, probe = ports.probeAccount;
      if (!probe) rejectScope('Account unavailable for testing');
      if ((canonical ? apiKeyMemberForConnection(id) : undefined)?.providerId !== command.providerId) {
        const { views, groups } = await readAccounts();
        assertWritable();
        const account = accountDirectory(views, groups, command.providerId, canonical).find(item => item.id === id);
        if (!account) rejectScope('Account unavailable');
        if (!account.connected || !account.included || account.kind !== 'apiKey') rejectScope('Account unavailable for this action');
      }
      const guard = keyGuard(id, control);
      guard.assertCurrent();
      const result = await probe(id, command.agent, guard.scoped);
      guard.assertKey();
      assertDelivery();
      return result;
    }

    if (command.action !== 'account-merge') throwIpcError('UNSUPPORTED_CAPABILITY', 'Unsupported provider group account action');
    const { providerId, targetProviderId } = command, probe = ports.probeAccount;
    if (!probe) rejectScope('Account unavailable for testing');
    const readMergePair = async () => {
      const { views, groups } = await readAccounts();
      assertWritable();
      const accounts = accountDirectory(views, groups, targetProviderId, canonical);
      const target = accounts.find(account => account.id === targetProviderId), source = accounts.find(account => account.id === providerId), prior = ports.readGroup(targetProviderId);
      if (providerId === 'openai' || !target?.connected || !source?.connected || source.included || source.kind === target.kind
        || ports.readGroup(providerId)?.localAccountIds?.includes(targetProviderId)) rejectScope('Providers cannot be merged');
      const memberCount = prior ? prior.members.length + (prior.localAccountIds?.length ?? 0) + Number(!prior.members.some(member => member.kind === 'local')) : 1;
      if (memberCount >= PROVIDER_GROUP_STORAGE_MEMBER_CAP) rejectScope('Account group is full');
      return { views, source, target, prior };
    };
    sweepInFlightMerges();
    const pair = JSON.stringify([ownerKey, ...[providerId, targetProviderId].sort()]);
    if (accountMergesInFlight.has(pair)) rejectScope('Provider merge already in progress');
    const token = Symbol('merge');
    accountMergesInFlight.set(pair, { token, factory, alive: isOwnerAlive });
    try {
      const { source, target, prior } = await readMergePair();
      const keyId = source.kind === 'apiKey' ? providerId : targetProviderId, guard = keyGuard(keyId, control);
      guard.assertCurrent();
      const test = await probe(keyId, undefined, guard.scoped);
      guard.assertCurrent();
      if (!test.ok && !(test.code === 'QUOTA_EXCEEDED' && test.billingCode)) { assertDelivery(); return test; }
      const latest = await readMergePair();
      guard.assertCurrent();
      if (latest.source.kind !== source.kind || latest.target.kind !== target.kind) rejectScope('Providers changed during account merge');
      const merged = test.ok ? test : { ok: true as const, probe: test };
      if (canonical) {
        const write = () => ports.mergeLocalAccounts ? ports.mergeLocalAccounts(providerId, targetProviderId, guard.assertCurrent)
          : mergeOpenAiPool(latest.views, providerId, targetProviderId, guard.assertCurrent, guard.canWrite);
        await (ports.withWriter ? ports.withWriter(write) : write());
      } else {
        if (!ports.writeGroup) throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider group writer unavailable');
        const existing = prior ?? { strategy: DEFAULT_ROUTE_STRATEGY, autoSwitch: true, members: [{
          key: 'local', kind: 'local', agentDeviceId: null, providerId: targetProviderId, limit: PROVIDER_GROUP_DEFAULT_LIMIT, weight: PROVIDER_GROUP_DEFAULT_WEIGHT, paused: false,
        }] };
        guard.assertCurrent();
        const written = await ports.writeGroup(targetProviderId, { ...existing, localAccountIds: [...prior?.localAccountIds ?? [], providerId] }, prior, guard.assertCurrent);
        if (!written) throwIpcError('PROVIDER_GROUP_CHANGED', 'The provider group changed while it was being edited');
      }
      assertDelivery();
      ports.changed?.(targetProviderId);
      return merged;
    } finally {
      if (accountMergesInFlight.get(pair)?.token === token) accountMergesInFlight.delete(pair);
    }
  }

  return {
    execute, executeLinked, hasAction: isAccountAction,
    inFlightMerges() { sweepInFlightMerges(); return accountMergesInFlight.size; },
    close() { lifetime.abort(); for (const [key, entry] of accountMergesInFlight) if (entry.factory === factory) accountMergesInFlight.delete(key); },
  };
}
