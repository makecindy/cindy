import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { NATIVE_SUBSCRIPTION_ACCOUNT, setClaudeSupportedModelsListener, type AuthState, type Maker, type NativeSubscriptionAccount } from '@cindy/maker-core';
import { isProviderDisabled, type CatalogModel } from '@cindy/model-providers';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { getActiveCatalog, setAnthropicDiscoveredModels, setDiscoveredCodexModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { hasClaudeNativeLogin, hasClaudeNativeLoginReadOnly } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import { onClaudeCliLoginStatusChange, peekClaudeCliLoginStatus, type ClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { hasActiveCodexOAuthInHome, isCodexModelsCacheStaleInHome, readCodexDiscoveredModelsFromHome } from '../../../desktop/src/main/maker-host/codexModelDiscoveryCore.js';
import { mapCodexAppServerModelsToCatalog } from '../../../desktop/src/main/maker-host/codexModelMapping.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { createAnthropicModelDiscovery, mergeAnthropicPoolSdkModels } from '../../../desktop/src/main/maker-host/model-discovery/anthropicDiscoveryCore.js';
import { captureNativeProviderAuthorizationGeneration, isNativeProviderAuthBound, isNativeProviderAuthRevoked, isNativeProviderAuthSharedSystemCredential } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { restoreCodexModelSnapshot, saveCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import { accountProviderId, pinnedOwnAccount, providerAccounts, resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { mergeSubscriptionPoolClaudeModels, mergeSubscriptionPoolCodexModels, type ClaudePoolAccountModelEntry, type CodexPoolAccountModelEntry } from '../../../desktop/src/main/subscription-accounts/poolModelsMergeCore.js';
import { accountDirectory, accountOwnerPrefix, readBoundSubscriptionAccountIds, readLegacyCodexProviderId, readPool, readProviderBoundAccountIds } from '../../../desktop/src/main/subscription-accounts/store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { CredentialsRotationScope } from '../../../desktop/src/main/model-access/credentialsSync.js';
import type { SubscriptionPoolConfig, SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import type { HostSubscriptionAccounts } from '../agent/subscriptionAccountsCore.js';

const log = createLogger('host-native-model-discovery');
let activeClaudeSupportedModelsListener: ((models: unknown[]) => void) | null = null;

export interface NativeModelDiscoveryRuntime {
  maker: Pick<Maker, 'refreshAgentLocalModels'>;
  claudeAuth?(): Promise<AuthState>;
  codexAuth?(): Promise<AuthState>;
  discoverPoolCodexAccount?(accountId: string, accountKey: string, signal?: AbortSignal, force?: boolean): Promise<CatalogModel[] | undefined>;
  onModelsChanged?(providerId: SubscriptionProvider): void;
}

export interface HostNativeModelDiscoveryPorts {
  profileDir: string;
  codexHome(): string;
  codexCatalogVersion?(): string;
  readClaudeCliStatus?(force?: boolean): Promise<void>;
  subscriptionAccounts?(): (Pick<HostSubscriptionAccounts, 'facts' | 'connected' | 'warm'> & { signingIn?(kind: SubscriptionProvider, accountId: string): boolean }) | null;
  isCurrent(): boolean;
  isHeld(): boolean;
  holdGeneration(): number;
  onModelsChanged?(providerId: SubscriptionProvider): void;
  enabled?(providerId: SubscriptionProvider): boolean;
  authorization?(providerId: SubscriptionProvider): string | null;
  isBound?(providerId: SubscriptionProvider): boolean;
}

interface PoolClaudeSnapshot { identity?: string; models: CatalogModel[]; failedAt?: number }
interface PoolCodexSnapshot { accountKey: string; models: CatalogModel[]; retainedDisplay?: CatalogModel[]; probedInSession?: boolean; confirmedAt?: number }
interface NotedCodexModels { models: CatalogModel[]; generation: number; epoch: number }
interface PoolCatalogReadOptions { includeBoundAccounts?: boolean; includeLastConfirmed?: boolean }

const sameModels = (left: readonly CatalogModel[] | undefined, right: readonly CatalogModel[] | undefined) =>
  left === right || (Boolean(left && right && left.length === right.length) && JSON.stringify(left) === JSON.stringify(right));
const keepLonger = (previous: CatalogModel[] | undefined, next: CatalogModel[]) => previous && previous.length > next.length ? previous : next;

export function createHostNativeModelDiscovery(ports: HostNativeModelDiscoveryPorts) {
  const readCodexCache = (bound: boolean) => readCodexDiscoveredModelsFromHome(ports.codexHome(), bound, {
    userDataDir: ports.profileDir,
    warn: (message, fields) => log.warn(message, fields),
  });
  const owner = activeOwnerScopeKey();
  const isBound = ports.isBound ?? ((provider: SubscriptionProvider) => isNativeProviderAuthBound(provider, { repair: false }));
  const authorization = ports.authorization ?? captureNativeProviderAuthorizationGeneration;
  const enabled = ports.enabled ?? ((id: SubscriptionProvider) => !isProviderDisabled(readModelDisableOverrides(), id));

  let closed = false;
  let runtime: NativeModelDiscoveryRuntime | null = null;
  let resumedGeneration: number | undefined;
  let everResumed = false;
  let sawHold = false;
  let lastCodexModels: CatalogModel[] = [];
  let codexAuthEpoch = 0;
  let lastCodexAccountKey: string | undefined;
  let retiredCodexKey: string | undefined;
  let allowNextCodexShrink = false;
  let lastClaudeEmail: string | undefined;
  let lastClaudeLoggedIn: boolean | undefined;
  let retiredClaudeKey: string | null = null;
  let allowNextClaudeShrink = false;
  let hadClaudePool = false;
  let unidentifiedCodexNote: NotedCodexModels | undefined;
  const codexNoteScopesReading = new Set<Omit<NotedCodexModels, 'models'>>();
  let codexNoteReads: Promise<void> = Promise.resolve();
  let queuedCodexSave: (NotedCodexModels & { accountKey: string; confirmedAt: number }) | undefined;
  let codexSaveLoop: Promise<void> | undefined;
  const claudePoolSnapshots = new Map<string, PoolClaudeSnapshot>();
  const codexPoolSnapshots = new Map<string, PoolCodexSnapshot>();
  const claudePoolAuth = new Map<string, { authenticated: boolean; identity?: string }>();
  const codexPoolAuth = new Map<string, { authenticated: boolean; accountKey?: string }>();
  const pending = new Map<SubscriptionProvider, { controller: AbortController; generation: number; done: Promise<boolean> }>();
  const rerunRequested = new Set<SubscriptionProvider>();

  const ownerCurrent = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending() && ports.isCurrent();
  const writable = () => ownerCurrent() && !ports.isHeld();
  const claudeAccountKeyOf = (email?: string | null) =>
    email?.trim() ? createHash('sha256').update(email.trim().toLowerCase()).digest('hex') : null;
  const currentClaudeAccountKey = () => claudeAccountKeyOf(peekClaudeCliLoginStatus()?.email ?? lastClaudeEmail);
  const isSigningIn = (kind: SubscriptionProvider, accountId: string) => ports.subscriptionAccounts?.()?.signingIn?.(kind, accountId) === true;
  const hasAnySigningIn = (kind: SubscriptionProvider) => {
    const pool = readPool(kind);
    return pool ? pool.accounts.some(account => isSigningIn(kind, account.id)) : isSigningIn(kind, 'default');
  };
  const clearPoolState = () => {
    claudePoolSnapshots.clear(); codexPoolSnapshots.clear(); claudePoolAuth.clear(); codexPoolAuth.clear();
  };
  const eligibleAccount = (kind: SubscriptionProvider, pool: SubscriptionPoolConfig, account: SubscriptionPoolConfig['accounts'][number]) =>
    !(pool.disconnected === true && accountProviderId(kind, account.id) === kind)
    && (kind !== 'openai' || !readLegacyCodexProviderId(account.id))
    && (account.id !== 'default' || (isBound(kind) && (kind !== 'openai' || pool.legacyCodexDefault === true || isNativeProviderAuthSharedSystemCredential('openai', { repair: false }))));

  function notifyChanged(providerId: SubscriptionProvider): void {
    if (!ownerCurrent()) return;
    if (runtime?.onModelsChanged) runtime.onModelsChanged(providerId);
    else ports.onModelsChanged?.(providerId);
  }

  function poolRefreshAccounts(kind: SubscriptionProvider, pool: SubscriptionPoolConfig) {
    const bound = readBoundSubscriptionAccountIds(kind);
    return pool.accounts.filter(account => (!account.paused || bound.has(account.id)) && eligibleAccount(kind, pool, account));
  }

  function hasClaudeAccountConnected(allowUncheckedBound = false): boolean {
    const pool = readPool('anthropic');
    if (pool) {
      if (ports.subscriptionAccounts?.()?.connected('anthropic') === true) return true;
      return poolRefreshAccounts('anthropic', pool).some(account =>
        claudePoolAuth.get(account.id)?.authenticated
        || (account.id === 'default' && (hasClaudeNativeLoginReadOnly() || (allowUncheckedBound && isBound('anthropic') && peekClaudeCliLoginStatus() === null))));
    }
    if (!isBound('anthropic')) return false;
    const status = peekClaudeCliLoginStatus();
    return status === null ? allowUncheckedBound && !isNativeProviderAuthRevoked('anthropic') : status.loggedIn === true;
  }

  const anthropicDiscovery = createAnthropicModelDiscovery({
    cacheFilePath: () => path.join(ports.profileDir, 'model-discovery', 'anthropic-models.json'),
    hasConnectedClaudeAccount: () => ownerCurrent() && (hasClaudeAccountConnected(true) || hasAnySigningIn('anthropic')),
    hasConnectedSubscriptionPool: () => ports.subscriptionAccounts?.()?.connected('anthropic') === true,
    hasSubscriptionPool: () => Boolean(readPool('anthropic')),
    refreshSubscriptionPoolModels: force => refreshAnthropicPool(Boolean(force)),
    resetDefaultSubscriptionDiscovery: authenticated => { if (!authenticated) { claudePoolSnapshots.delete('default'); claudePoolAuth.delete('default'); } },
    setSubscriptionPoolProbe: () => {},
    applyDiscoveredModels: models => setAnthropicDiscoveredModels(models),
    canWriteDisk: writable,
    writeGeneration: ports.holdGeneration,
    accountKey: currentClaudeAccountKey,
    canHydrateCache: cachedKey => {
      if (!retiredClaudeKey) return true;
      const currentKey = currentClaudeAccountKey();
      return Boolean(currentKey && currentKey === retiredClaudeKey && (!cachedKey || cachedKey === currentKey));
    },
    preserveOnAnyShrink: true,
    onApplied: () => notifyChanged('anthropic'),
    log,
  });

  function cancel(providerId: SubscriptionProvider): void {
    rerunRequested.delete(providerId);
    pending.get(providerId)?.controller.abort();
    pending.delete(providerId);
  }

  function assertScopeCurrent(generation: number, signal?: AbortSignal, externalAssert?: () => void): void {
    signal?.throwIfAborted();
    externalAssert?.();
    if (!writable() || generation !== ports.holdGeneration()) throw new Error('Native model discovery superseded');
  }

  function scopedPoolAccounts(kind: SubscriptionProvider, providerId: string, options: PoolCatalogReadOptions) {
    if (!ownerCurrent()) return null;
    const pool = readPool(kind);
    const ref = pool ? resolveSubscriptionPoolProvider(providerId) : null;
    if (!pool || !ref || ref.kind !== kind || ref.apiKey) return null;
    const own = ref.providerId === kind ? undefined : pinnedOwnAccount(ref);
    const serving = new Set((own ? pool.accounts.filter(a => a.id === own) : providerAccounts(kind, pool.accounts, ref.providerId)).map(a => a.id));
    const historical = options.includeBoundAccounts ? readProviderBoundAccountIds(kind, providerId) : new Set<string>();
    if (providerId === kind && pool.disconnected === true && !options.includeBoundAccounts) return [];
    return pool.accounts.filter(account => (serving.has(account.id) || historical.has(account.id)) && (!account.paused || historical.has(account.id)) && eligibleAccount(kind, pool, account));
  }

  function readSubscriptionPoolClaudeModels(providerId = 'anthropic', options: PoolCatalogReadOptions = {}): readonly CatalogModel[] | null {
    const accounts = scopedPoolAccounts('anthropic', providerId, options);
    if (!accounts) return null;
    const entries: ClaudePoolAccountModelEntry[] = [];
    for (const account of accounts) {
      const signingInNow = isSigningIn('anthropic', account.id);
      const knownFact = ports.subscriptionAccounts?.()?.facts.known('anthropic', account.id);
      const cachedAuth = claudePoolAuth.get(account.id);
      const snapshot = claudePoolSnapshots.get(account.id);
      const authenticated = knownFact ? knownFact.authenticated : cachedAuth ? cachedAuth.authenticated
        : signingInNow ? Boolean(snapshot?.models.length) : account.id === 'default' && hasClaudeNativeLoginReadOnly();
      if (!authenticated) continue;
      const identity = knownFact?.identity ?? cachedAuth?.identity ?? (account.id === 'default' ? peekClaudeCliLoginStatus()?.email : undefined);
      entries.push({
        authenticated: true, models: snapshot?.models, failed: snapshot?.failedAt !== undefined,
        snapshotMatchesAuth: Boolean(snapshot && (signingInNow || !identity || !snapshot.identity || snapshot.identity === identity)),
      });
    }
    const merged = mergeSubscriptionPoolClaudeModels(entries);
    if (merged === null) return null;
    return merged.length === 0 && providerId === 'anthropic' && anthropicDiscovery.hasDiscoveredModels() ? null : merged;
  }

  function readSubscriptionPoolCodexModels(providerId = 'openai', options: PoolCatalogReadOptions = {}): readonly CatalogModel[] | null {
    const accounts = scopedPoolAccounts('openai', providerId, options);
    if (!accounts) return null;
    const entries: CodexPoolAccountModelEntry[] = [];
    let hasUnresolved = false;
    for (const account of accounts) {
      const signingInNow = isSigningIn('openai', account.id);
      const knownFact = ports.subscriptionAccounts?.()?.facts.known('openai', account.id);
      const cachedAuth = codexPoolAuth.get(account.id);
      const snapshot = codexPoolSnapshots.get(account.id);
      const authenticated = knownFact ? knownFact.authenticated : cachedAuth ? cachedAuth.authenticated : signingInNow && Boolean(snapshot?.models.length);
      if (!authenticated) continue;
      const accountKey = knownFact?.accountKey ?? cachedAuth?.accountKey ?? (signingInNow ? snapshot?.accountKey : undefined);
      if (!snapshot || (!signingInNow && (!accountKey || snapshot.accountKey !== accountKey))) { hasUnresolved = true; continue; }
      entries.push({ authenticated: true, snapshotMatchesAuth: true, models: snapshot.models, retainedDisplayModels: snapshot.retainedDisplay });
    }
    const merged = mergeSubscriptionPoolCodexModels(entries, { includeRetainedDisplay: options.includeLastConfirmed && !options.includeBoundAccounts });
    return merged.length === 0 && hasUnresolved ? null : merged;
  }

  function applyCodexMainModels(models: CatalogModel[], source: 'cache' | 'list', allowShrink = false): boolean {
    if (!ownerCurrent()) return false;
    if (!allowShrink && models.length > 0 && lastCodexModels.length > 0 && models.length < lastCodexModels.length) {
      log.warn('codex model list shrank; preserving previous list', { previousCount: lastCodexModels.length, nextCount: models.length });
      return false;
    }
    if (sameModels(lastCodexModels, models)) return false;
    lastCodexModels = [...models];
    setDiscoveredCodexModels(models, { source });
    notifyChanged('openai');
    return true;
  }

  async function publishClaudePool(anyApplied: boolean, awaitPersist: boolean): Promise<void> {
    hadClaudePool = true;
    const mergedMain = readSubscriptionPoolClaudeModels('anthropic');
    if (mergedMain && mergedMain.length > 0) {
      if (anthropicDiscovery.hasDiscoveredModels()) await anthropicDiscovery.clear(false);
      if (writable()) {
        const task = anthropicDiscovery.persistDiskCache([...mergedMain], undefined, { pooled: true }).catch(() => undefined);
        if (awaitPersist) { await task; await anthropicDiscovery.waitForIdleForTest(); }
      }
      notifyChanged('anthropic');
    } else {
      if ((anyApplied || mergedMain?.length === 0) && anthropicDiscovery.hasDiscoveredModels()) await anthropicDiscovery.clear(false);
      if (anyApplied) notifyChanged('anthropic');
    }
  }

  async function hydrateAnthropicCache(generation: number): Promise<void> {
    if (!ownerCurrent() || generation !== ports.holdGeneration()) return;
    hadClaudePool = Boolean(readPool('anthropic'));
    if (!hasClaudeAccountConnected(true)) {
      if (!hasAnySigningIn('anthropic') && anthropicDiscovery.hasDiscoveredModels()) await anthropicDiscovery.clear(false);
      return;
    }
    await anthropicDiscovery.loadFromDiskCache(generation);
  }

  async function hydrateCodexCache(generation: number, allowShrink = false, forceReloadSnapshots = false): Promise<void> {
    if (!ownerCurrent() || generation !== ports.holdGeneration()) return;
    const epoch = codexAuthEpoch;
    const stillCurrent = () => ownerCurrent() && generation === ports.holdGeneration() && epoch === codexAuthEpoch;
    const pool = readPool('openai');
    if (!pool) {
      const bound = isBound('openai');
      const preview = await readCodexLocalAuthPreview(ports.codexHome()).catch(() => ({ authenticated: false as const }));
      if (!stillCurrent()) return;
      const currentKey = bound && preview.authenticated && preview.authSource === 'oauth' ? preview.accountKey : undefined;
      const priorKey = lastCodexAccountKey ?? retiredCodexKey;
      const accountSwitched = Boolean(priorKey && currentKey && currentKey !== priorKey);
      if (accountSwitched) {
        allowNextCodexShrink = true;
        lastCodexAccountKey = currentKey;
        retiredCodexKey = undefined;
        const ownSnapshot = currentKey ? await restoreCodexModelSnapshot('default', currentKey).catch(() => undefined) : undefined;
        if (!stillCurrent()) return;
        if (ownSnapshot?.models.length) applyCodexMainModels(ownSnapshot.models, 'cache', true);
        return;
      }
      const cached = await readCodexCache(bound);
      if (!stillCurrent()) return;
      let resolved = cached && cached.length > 0 ? cached : null;
      if (!resolved && currentKey) {
        const snapshot = await restoreCodexModelSnapshot('default', currentKey).catch(() => undefined);
        if (!stillCurrent()) return;
        if (snapshot?.models.length) resolved = snapshot.models;
      }
      if (!resolved) {
        if (cached !== null && !isSigningIn('openai', 'default') && lastCodexModels.length > 0 && !(await hasActiveCodexOAuthInHome(ports.codexHome(), bound)) && stillCurrent()) {
          applyCodexMainModels([], 'cache', true);
        }
        return;
      }
      if (currentKey) {
        lastCodexAccountKey = currentKey;
        retiredCodexKey = undefined;
        if (writable()) {
          await saveCodexModelSnapshot('default', currentKey, { models: resolved, confirmedAt: Date.now() }, () =>
            writable() && ports.holdGeneration() === generation && codexAuthEpoch === epoch).catch(() => undefined);
          if (!stillCurrent()) return;
        }
      }
      applyCodexMainModels(resolved, 'cache', allowShrink);
      return;
    }
    let changed = false;
    for (const account of poolRefreshAccounts('openai', pool)) {
      if (isSigningIn('openai', account.id)) continue;
      let directory: string;
      try { directory = account.id === 'default' && pool.legacyCodexDefault === true ? ports.codexHome() : accountDirectory('openai', account.id); }
      catch { continue; }
      const preview = await readCodexLocalAuthPreview(directory).catch(() => ({ authenticated: false as const }));
      if (!stillCurrent()) return;
      const authenticated = preview.authenticated && preview.authSource === 'oauth';
      const accountKey = authenticated ? preview.accountKey : undefined;
      codexPoolAuth.set(account.id, { authenticated, ...(accountKey ? { accountKey } : {}) });
      if (!authenticated || !accountKey) { if (codexPoolSnapshots.delete(account.id)) changed = true; continue; }
      const existing = codexPoolSnapshots.get(account.id);
      if (!forceReloadSnapshots && existing?.accountKey === accountKey && existing.models.length > 0) continue;
      const restored = await restoreCodexModelSnapshot(account.id, accountKey).catch(() => undefined);
      if (!stillCurrent()) return;
      let restoredModels = restored?.models ?? [];
      let restoredAt = restored?.confirmedAt;
      if (account.id === 'default') {
        const cacheMtime = pool.legacyCodexDefault === true
          ? await fsp.stat(path.join(ports.codexHome(), 'models_cache.json')).then(s => Math.floor(s.mtimeMs), () => 0)
          : 0;
        if (!stillCurrent()) return;
        if (restoredModels.length === 0 || (cacheMtime > 0 && cacheMtime > (restored?.confirmedAt ?? 0))) {
          const fallback = await readCodexCache(isBound('openai')).catch(() => null);
          if (!stillCurrent()) return;
          if (fallback?.length && (restoredModels.length === 0 || fallback.length >= restoredModels.length)) {
            restoredModels = fallback;
            restoredAt = cacheMtime || undefined;
          }
        }
      }
      if (restoredModels.length > 0) {
        const latest = codexPoolSnapshots.get(account.id);
        const live = latest?.accountKey === accountKey ? latest : undefined;
        const liveNotOlder = live?.confirmedAt !== undefined && live.confirmedAt >= (restoredAt ?? 0);
        const keepLive = live && (live.models.length > restoredModels.length
          ? !allowShrink || liveNotOlder
          : live.models.length === restoredModels.length && liveNotOlder);
        const nextModels = keepLive ? live.models : restoredModels;
        codexPoolSnapshots.set(account.id, {
          accountKey, models: nextModels, probedInSession: forceReloadSnapshots ? true : latest?.probedInSession ?? false,
          ...(keepLive ? { confirmedAt: live.confirmedAt } : {}),
          ...(restored?.retainedDisplay ? { retainedDisplay: restored.retainedDisplay.models } : {}),
        });
        if (!sameModels(latest?.models, nextModels)) changed = true;
      }
    }
    const mergedMain = readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true });
    if (mergedMain && mergedMain.length > 0) {
      if (!applyCodexMainModels([...mergedMain], 'cache', allowShrink) && changed) notifyChanged('openai');
    } else if (allowShrink && lastCodexModels.length > 0 && !hasAnySigningIn('openai')) applyCodexMainModels([], 'cache', true);
    else if (changed) notifyChanged('openai');
  }

  async function refreshAnthropicSingle(generation: number, signal: AbortSignal, externalAssert?: () => void): Promise<boolean> {
    if (!runtime || !enabled('anthropic') || isSigningIn('anthropic', 'default')) return false;
    assertScopeCurrent(generation, signal, externalAssert);
    if (isBound('anthropic') && peekClaudeCliLoginStatus() === null) {
      await ports.readClaudeCliStatus?.(false).catch(() => undefined);
      assertScopeCurrent(generation, signal, externalAssert);
    }
    const state = runtime.claudeAuth ? await runtime.claudeAuth() : { authenticated: hasClaudeNativeLogin(), authSource: 'oauth' as const };
    assertScopeCurrent(generation, signal, externalAssert);
    if (!state.authenticated || state.authSource !== 'oauth' || state.recoveryRequiredReason) {
      const definitiveLogout = !isBound('anthropic') || peekClaudeCliLoginStatus()?.loggedIn === false;
      if (!state.authenticated && definitiveLogout && !isSigningIn('anthropic', 'default') && anthropicDiscovery.hasDiscoveredModels()) {
        await anthropicDiscovery.clear(false);
      }
      return false;
    }
    const binding = authorization('anthropic');
    if (!binding || !enabled('anthropic')) return false;
    const assertCurrent = () => {
      assertScopeCurrent(generation, signal, externalAssert);
      if (!enabled('anthropic') || authorization('anthropic') !== binding) throw new Error('Anthropic model discovery superseded');
    };
    let captured: unknown[] = [];
    const ok = await runtime.maker.refreshAgentLocalModels('claude-code', {
      credentialMode: 'oauth-bearer', signal, assertCurrent, assertDeliveryCurrent: assertCurrent,
      onSupportedModels: rows => { assertCurrent(); captured = rows; },
    });
    assertCurrent();
    if (!ok || captured.length === 0) return false;
    const allowShrink = allowNextClaudeShrink;
    allowNextClaudeShrink = false;
    anthropicDiscovery.noteSupportedModels(captured, undefined, { allowShrink });
    await anthropicDiscovery.waitForIdleForTest();
    return anthropicDiscovery.hasDiscoveredModels();
  }

  async function refreshAnthropicPool(force: boolean, generation = ports.holdGeneration(), signal?: AbortSignal, externalAssert?: () => void): Promise<boolean> {
    if (!runtime || !enabled('anthropic')) return false;
    const pool = readPool('anthropic');
    if (!pool) return false;
    let anyApplied = false;
    for (const account of poolRefreshAccounts('anthropic', pool)) {
      assertScopeCurrent(generation, signal, externalAssert);
      if (isSigningIn('anthropic', account.id)) continue;
      const accountCheck = () => {
        assertScopeCurrent(generation, signal, externalAssert);
        if (isSigningIn('anthropic', account.id)) throw new Error('Subscription account sign-in in progress');
        const livePool = readPool('anthropic');
        if (!livePool || !poolRefreshAccounts('anthropic', livePool).some(entry => entry.id === account.id)) {
          throw new Error('Subscription account changed during Claude model discovery');
        }
      };
      const facts = ports.subscriptionAccounts?.()?.facts;
      let authenticated = false;
      let identity: string | undefined;
      if (facts) {
        const info = await facts.facts('anthropic', account.id, accountCheck).catch(() => null);
        accountCheck();
        if (!info) continue;
        authenticated = info.authenticated; identity = info.identity;
      } else if (account.id === 'default') {
        const cliStatus = peekClaudeCliLoginStatus();
        authenticated = cliStatus?.loggedIn === true && isBound('anthropic');
        identity = cliStatus?.email;
      }
      claudePoolAuth.set(account.id, { authenticated, ...(identity ? { identity } : {}) });
      if (!authenticated) { claudePoolSnapshots.delete(account.id); continue; }
      const previous = claudePoolSnapshots.get(account.id);
      const sameLogin = Boolean(previous && (!identity || !previous.identity || previous.identity === identity));
      if (!force && sameLogin && previous && previous.models.length > 0 && previous.failedAt === undefined) { anyApplied = true; continue; }
      let configDir: string;
      try { configDir = accountDirectory('anthropic', account.id); } catch { continue; }
      const nativeAccount: NativeSubscriptionAccount = {
        id: `${accountOwnerPrefix()}:anthropic:${account.id}`, configDir, defaultProfile: account.id === 'default', assertCurrent: accountCheck,
        async readState() { accountCheck(); return { authenticated: true, authSource: 'oauth', ...(identity ? { identity } : {}) }; },
      };
      let captured: unknown[] = [];
      try {
        const ok = await runtime.maker.refreshAgentLocalModels('claude-code', {
          credentialMode: 'oauth-bearer', [NATIVE_SUBSCRIPTION_ACCOUNT]: nativeAccount, signal,
          assertCurrent: accountCheck, assertDeliveryCurrent: accountCheck,
          onSupportedModels: rows => { accountCheck(); captured = rows; },
        });
        accountCheck();
        const prevModels = sameLogin ? previous?.models ?? [] : [];
        const merged = ok && captured.length > 0 ? mergeAnthropicPoolSdkModels(captured, prevModels, log) : null;
        if (merged && merged.length > 0) {
          claudePoolSnapshots.set(account.id, { identity, models: prevModels.length > 0 && merged.length < prevModels.length ? prevModels : merged });
          anyApplied = true;
        } else claudePoolSnapshots.set(account.id, { identity, models: prevModels, failedAt: Date.now() });
      } catch (error) {
        if (signal?.aborted || !writable() || generation !== ports.holdGeneration()) throw error;
        const livePool = readPool('anthropic');
        if (!isSigningIn('anthropic', account.id) && livePool && poolRefreshAccounts('anthropic', livePool).some(entry => entry.id === account.id)) {
          claudePoolSnapshots.set(account.id, { identity, models: sameLogin ? previous?.models ?? [] : [], failedAt: Date.now() });
        }
      }
    }
    assertScopeCurrent(generation, signal, externalAssert);
    await publishClaudePool(anyApplied, true);
    return anyApplied;
  }

  async function refreshCodexSingle(force: boolean, generation: number, signal: AbortSignal, externalAssert?: () => void): Promise<boolean> {
    if (!runtime || !enabled('openai') || isSigningIn('openai', 'default')) return false;
    assertScopeCurrent(generation, signal, externalAssert);
    const state = runtime.codexAuth ? await runtime.codexAuth() : await readCodexLocalAuthPreview(ports.codexHome());
    assertScopeCurrent(generation, signal, externalAssert);
    if (!state.authenticated || state.authSource !== 'oauth' || state.recoveryRequiredReason) return false;
    const binding = authorization('openai');
    if (!binding || !enabled('openai')) return false;
    if (!force && lastCodexModels.length > 0) {
      const version = ports.codexCatalogVersion?.() ?? '';
      if (version && !(await isCodexModelsCacheStaleInHome(ports.codexHome(), version))) return true;
    }
    const epoch = codexAuthEpoch;
    const assertCurrent = () => {
      assertScopeCurrent(generation, signal, externalAssert);
      if (!enabled('openai') || authorization('openai') !== binding || epoch !== codexAuthEpoch) throw new Error('Codex model discovery superseded');
    };
    let mapped: CatalogModel[] = [];
    const ok = await runtime.maker.refreshAgentLocalModels('codex', {
      credentialMode: 'oauth-bearer', signal, assertCurrent, assertDeliveryCurrent: assertCurrent,
      onModelsListed: rows => { assertCurrent(); mapped = mapCodexAppServerModelsToCatalog(rows); },
    });
    assertCurrent();
    if (!ok || mapped.length === 0) return false;
    const preview = await readCodexLocalAuthPreview(ports.codexHome()).catch(() => ({ authenticated: false as const }));
    assertCurrent();
    const currentKey = preview.authenticated && preview.authSource === 'oauth' ? preview.accountKey : undefined;
    const priorKey = lastCodexAccountKey ?? retiredCodexKey;
    const switched = Boolean(priorKey && currentKey && currentKey !== priorKey);
    const allowShrink = allowNextCodexShrink || switched;
    allowNextCodexShrink = false;
    if (currentKey) {
      lastCodexAccountKey = currentKey;
      retiredCodexKey = undefined;
    }
    applyCodexMainModels(mapped, 'list', allowShrink);
    if (currentKey && writable()) {
      await saveCodexModelSnapshot('default', currentKey, { models: mapped, confirmedAt: Date.now() }, () =>
        writable() && ports.holdGeneration() === generation && codexAuthEpoch === epoch).catch(() => undefined);
    }
    return true;
  }

  async function refreshCodexPool(force: boolean, generation: number, signal: AbortSignal, externalAssert?: () => void): Promise<boolean> {
    if (!runtime || !enabled('openai')) return false;
    const pool = readPool('openai');
    if (!pool) return false;
    await hydrateCodexCache(generation);
    assertScopeCurrent(generation, signal, externalAssert);
    let anyApplied = false;
    for (const account of poolRefreshAccounts('openai', pool)) {
      if (isSigningIn('openai', account.id)) continue;
      assertScopeCurrent(generation, signal, externalAssert);
      const auth = codexPoolAuth.get(account.id);
      if (!auth?.authenticated || !auth.accountKey) continue;
      const existing = codexPoolSnapshots.get(account.id);
      if (!force && existing?.accountKey === auth.accountKey && existing.models.length > 0 && existing.probedInSession === true) { anyApplied = true; continue; }
      const discovered = await runtime.discoverPoolCodexAccount?.(account.id, auth.accountKey, signal, force).catch(() => undefined);
      assertScopeCurrent(generation, signal, externalAssert);
      if (discovered && discovered.length > 0) {
        const prev = existing?.accountKey === auth.accountKey ? existing.models : [];
        codexPoolSnapshots.set(account.id, {
          accountKey: auth.accountKey, probedInSession: true,
          models: prev.length > 0 && discovered.length < prev.length ? prev : discovered,
        });
        await ports.subscriptionAccounts?.()?.facts.facts('openai', account.id, () => assertScopeCurrent(generation, signal, externalAssert), {
          fresh: true, cacheOnly: true,
        }).catch(() => undefined);
        assertScopeCurrent(generation, signal, externalAssert);
        anyApplied = true;
      }
    }
    if (force) {
      for (const account of pool.accounts) {
        const legacy = !account.paused && !(pool.disconnected === true && accountProviderId('openai', account.id) === 'openai')
          ? readLegacyCodexProviderId(account.id) : undefined;
        if (!legacy) continue;
        assertScopeCurrent(generation, signal, externalAssert);
        if (await runtime.maker.refreshAgentLocalModels('codex', {
          providerId: legacy, credentialMode: 'oauth-bearer', signal,
          assertCurrent: () => assertScopeCurrent(generation, signal, externalAssert),
        }).catch(() => false)) anyApplied = true;
      }
    }
    const mergedMain = readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true });
    if (mergedMain && mergedMain.length > 0) {
      if (!applyCodexMainModels([...mergedMain], 'list', false) && anyApplied) notifyChanged('openai');
    } else if (anyApplied) notifyChanged('openai');
    return anyApplied;
  }

  function refresh(providerId: SubscriptionProvider, options: { force?: boolean; signal?: AbortSignal; assertBeforeCommit?: () => void } = {}): Promise<boolean> {
    if (!writable() || !runtime) return Promise.resolve(false);
    const generation = ports.holdGeneration();
    const previous = pending.get(providerId);
    if (!options.force && !options.signal && previous?.generation === generation) return previous.done;
    if (options.force) previous?.controller.abort();
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const done = (async (): Promise<boolean> => {
      try {
        if (providerId === 'anthropic') {
          return readPool('anthropic')
            ? await refreshAnthropicPool(Boolean(options.force), generation, signal, options.assertBeforeCommit)
            : await refreshAnthropicSingle(generation, signal, options.assertBeforeCommit);
        }
        return readPool('openai')
          ? await refreshCodexPool(Boolean(options.force), generation, signal, options.assertBeforeCommit)
          : await refreshCodexSingle(Boolean(options.force), generation, signal, options.assertBeforeCommit);
      } catch (error) {
        if (writable() && !signal.aborted) log.warn('Native model discovery failed', { providerId, error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    })().finally(() => {
      if (pending.get(providerId)?.controller === controller) {
        pending.delete(providerId);
        if (rerunRequested.delete(providerId) && writable() && resumedGeneration !== undefined) void refresh(providerId, { force: false });
      }
    });
    pending.set(providerId, { controller, generation, done });
    return done;
  }

  async function hydrateFromCache(allowShrink = false): Promise<void> {
    if (!ownerCurrent()) return;
    const generation = ports.holdGeneration();
    await Promise.all([hydrateAnthropicCache(generation), hydrateCodexCache(generation, allowShrink)]);
  }

  async function resume(force = false, allowShrink = false): Promise<void> {
    everResumed = true;
    if (!writable()) return;
    const generation = ports.holdGeneration();
    if (!force && resumedGeneration === generation) return;
    resumedGeneration = generation;
    await hydrateFromCache(allowShrink);
    if (!writable() || ports.holdGeneration() !== generation) return;
    void refresh('anthropic');
    void refresh('openai');
  }

  function clearCodex(): void {
    cancel('openai');
    codexAuthEpoch += 1;
    if (lastCodexAccountKey) retiredCodexKey = lastCodexAccountKey;
    lastCodexAccountKey = undefined;
    codexPoolSnapshots.clear(); codexPoolAuth.clear();
    applyCodexMainModels([], 'cache', true);
  }

  function authChanged(providerId: SubscriptionProvider, authenticated: boolean, options: { email?: string; liveModelsApplied?: boolean } = {}): void {
    if (!ownerCurrent()) return;
    const gen = ports.holdGeneration();
    if (providerId === 'anthropic') {
      if (authenticated && options.liveModelsApplied) { cancel('anthropic'); return; }
      if (!authenticated) {
        if (isSigningIn('anthropic', 'default')) return;
        cancel('anthropic');
        if (readPool('anthropic') && ports.subscriptionAccounts?.()?.connected('anthropic') === true) {
          claudePoolSnapshots.delete('default'); claudePoolAuth.delete('default');
          if (writable() && resumedGeneration !== undefined) void refresh('anthropic', { force: true });
          return;
        }
        const prevKey = currentClaudeAccountKey() ?? retiredClaudeKey;
        retiredClaudeKey = prevKey ?? 'unknown';
        lastClaudeEmail = undefined; claudePoolSnapshots.clear(); claudePoolAuth.clear();
        void anthropicDiscovery.clear(prevKey === null && writable()).catch(() => undefined);
        return;
      }
      const nextKey = claudeAccountKeyOf(options.email ?? peekClaudeCliLoginStatus()?.email);
      const switched = Boolean((lastClaudeEmail && options.email && options.email !== lastClaudeEmail)
        || (retiredClaudeKey && nextKey && nextKey !== retiredClaudeKey));
      if (options.email) lastClaudeEmail = options.email;
      const runAfter = (task: Promise<unknown>) => void task.catch(() => undefined).then(() => {
        if (writable() && resumedGeneration !== undefined && ports.holdGeneration() === gen) void refresh('anthropic', { force: true });
      });
      if (switched) {
        retiredClaudeKey = null;
        allowNextClaudeShrink = true;
        cancel('anthropic'); claudePoolSnapshots.delete('default'); claudePoolAuth.delete('default');
        runAfter(anthropicDiscovery.clear(writable()));
      } else if (writable()) {
        if (nextKey && nextKey === retiredClaudeKey) retiredClaudeKey = null;
        runAfter(hydrateAnthropicCache(gen));
      }
      return;
    }
    if (authenticated && options.liveModelsApplied) { cancel('openai'); return; }
    if (!authenticated) {
      if (isSigningIn('openai', 'default')) return;
      if (readPool('openai')) {
        cancel('openai');
        codexAuthEpoch += 1;
        if (lastCodexAccountKey) retiredCodexKey = lastCodexAccountKey;
        lastCodexAccountKey = undefined;
        codexPoolSnapshots.delete('default');
        codexPoolAuth.delete('default');
        const mergedMain = readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true });
        if (mergedMain && mergedMain.length > 0) {
          applyCodexMainModels([...mergedMain], 'cache', true);
          if (writable() && resumedGeneration !== undefined) void refresh('openai', { force: false });
        } else if (ports.subscriptionAccounts?.()?.connected('openai') === true) {
          if (writable() && resumedGeneration !== undefined) void refresh('openai', { force: false });
        } else {
          clearCodex();
        }
        return;
      }
      clearCodex();
      return;
    }
    clearCodex();
    const epoch = codexAuthEpoch;
    if (writable()) {
      void hydrateCodexCache(gen).then(() => {
        if (writable() && resumedGeneration !== undefined && ports.holdGeneration() === gen && codexAuthEpoch === epoch) void refresh('openai', { force: true });
      });
    }
  }

  function onPoolChanged(providerId: SubscriptionProvider): void {
    if (!ownerCurrent()) return;
    const gen = ports.holdGeneration();
    const pool = readPool(providerId);
    const activeIds = new Set(pool ? poolRefreshAccounts(providerId, pool).map(account => account.id) : []);
    const snapshots = providerId === 'anthropic' ? claudePoolSnapshots : codexPoolSnapshots;
    const auths = providerId === 'anthropic' ? claudePoolAuth : codexPoolAuth;
    let pruned = false;
    for (const accountId of [...snapshots.keys()]) {
      if (!activeIds.has(accountId) && !isSigningIn(providerId, accountId)) { snapshots.delete(accountId); auths.delete(accountId); pruned = true; }
    }
    const triggerRefresh = () => {
      if (!writable() || resumedGeneration === undefined || ports.holdGeneration() !== gen) return;
      if (pending.has(providerId)) rerunRequested.add(providerId);
      else void refresh(providerId, { force: false });
    };
    if (providerId === 'anthropic') {
      const removedPool = hadClaudePool || pruned;
      hadClaudePool = Boolean(pool);
      if (!pool) {
        if (!hasClaudeAccountConnected(true) && !hasAnySigningIn('anthropic')) { void anthropicDiscovery.clear(writable()).catch(() => undefined); return; }
        if (removedPool) {
          allowNextClaudeShrink = true;
          if (writable() && resumedGeneration !== undefined && ports.holdGeneration() === gen) {
            void refresh('anthropic', { force: true });
          }
        } else if (!anthropicDiscovery.hasDiscoveredModels()) {
          triggerRefresh();
        }
        return;
      } else if (activeIds.size === 0 && !hasAnySigningIn('anthropic')) void anthropicDiscovery.clear(writable()).catch(() => undefined);
      else if (pruned) void publishClaudePool(true, false);
      triggerRefresh();
      return;
    }
    if (pool) {
      const mergedMain = readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true });
      if (mergedMain && mergedMain.length > 0) { if (!applyCodexMainModels([...mergedMain], 'cache', true) && pruned) notifyChanged('openai'); }
      else if (activeIds.size === 0 && !hasAnySigningIn('openai')) applyCodexMainModels([], 'cache', true);
      else if (pruned) notifyChanged('openai');
    }
    const epoch = codexAuthEpoch;
    if (writable() && resumedGeneration !== undefined) {
      void hydrateCodexCache(gen).then(() => { if (codexAuthEpoch === epoch) triggerRefresh(); });
    }
  }

  function noteClaudeModels(providerId: string, rawModels: unknown[]): void {
    if (!writable()) return;
    const pool = readPool('anthropic');
    if (providerId === 'anthropic' && !pool) { anthropicDiscovery.noteSupportedModels(rawModels); return; }
    if (!pool || (providerId !== 'anthropic' && !providerId.startsWith('anthropic-sub-'))) return;
    const accounts = scopedPoolAccounts('anthropic', providerId, {}) ?? [];
    if (accounts.length === 1) {
      const account = accounts[0]!;
      const prev = claudePoolSnapshots.get(account.id);
      const prevModels = prev?.models ?? [];
      const merged = mergeAnthropicPoolSdkModels(rawModels, prevModels, log);
      if (merged && merged.length > 0) {
        const identity = prev?.identity ?? claudePoolAuth.get(account.id)?.identity ?? ports.subscriptionAccounts?.()?.facts.known('anthropic', account.id)?.identity;
        claudePoolSnapshots.set(account.id, { identity, models: prevModels.length > 0 && merged.length < prevModels.length ? prevModels : merged });
        void publishClaudePool(true, false);
      }
      return;
    }
    if (resumedGeneration !== undefined) void refresh('anthropic', { force: true });
  }

  const sameCodexScope = (left: Omit<NotedCodexModels, 'models'> | undefined, right: Omit<NotedCodexModels, 'models'>) =>
    left?.generation === right.generation && left.epoch === right.epoch;
  const codexScopeCurrent = (scope: Omit<NotedCodexModels, 'models'>) =>
    writable() && sameCodexScope(scope, { generation: ports.holdGeneration(), epoch: codexAuthEpoch });
  const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? (error instanceof Error ? error.name : typeof error);

  async function saveQueuedCodexModels(): Promise<void> {
    while (queuedCodexSave) {
      const next = queuedCodexSave;
      queuedCodexSave = undefined;
      try {
        if (codexScopeCurrent(next)) await saveCodexModelSnapshot('default', next.accountKey, next, () => codexScopeCurrent(next));
      } catch (error) { log.warn('could not save Codex model snapshot', { error: errorCode(error) }); }
    }
    codexSaveLoop = undefined;
  }

  function commitNotedCodexModels(accountKey: string, noted: NotedCodexModels): void {
    const prev = codexPoolSnapshots.get('default');
    const models = keepLonger(prev?.accountKey === accountKey ? prev.models : undefined, noted.models);
    const confirmedAt = Date.now();
    codexPoolAuth.set('default', { authenticated: true, accountKey });
    codexPoolSnapshots.set('default', { accountKey, models, probedInSession: true, confirmedAt });
    queuedCodexSave = { ...noted, models, accountKey, confirmedAt };
    codexSaveLoop ??= Promise.resolve().then(saveQueuedCodexModels);
    const mergedMain = readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true });
    if (!mergedMain?.length || !applyCodexMainModels([...mergedMain], 'list', false)) notifyChanged('openai');
  }

  async function identifyNotedCodexModels(scope: Omit<NotedCodexModels, 'models'>): Promise<void> {
    codexNoteScopesReading.add(scope);
    const preview = await readCodexLocalAuthPreview(ports.codexHome()).catch(() => null);
    codexNoteScopesReading.delete(scope);
    const noted = sameCodexScope(unidentifiedCodexNote, scope) ? unidentifiedCodexNote : undefined;
    if (!noted) return;
    const accountKey = preview?.authenticated && preview.authSource === 'oauth' ? preview.accountKey : undefined;
    if (accountKey || ![...codexNoteScopesReading].some(other => sameCodexScope(other, scope))) unidentifiedCodexNote = undefined;
    if (!accountKey || !codexScopeCurrent(noted)) return;
    try { commitNotedCodexModels(accountKey, noted); }
    catch (error) { log.warn('could not publish Codex model list', { error: errorCode(error) }); }
  }

  function noteCodexModels(rawModels: Parameters<typeof mapCodexAppServerModelsToCatalog>[0]): boolean {
    if (!writable()) return false;
    const mapped = mapCodexAppServerModelsToCatalog(rawModels);
    if (mapped.length === 0) return false;
    const pool = readPool('openai');
    if (!pool) return applyCodexMainModels(mapped, 'list', false);
    if (pool.legacyCodexDefault !== true) return false;
    const scope = { generation: ports.holdGeneration(), epoch: codexAuthEpoch };
    const noted = { ...scope, models: keepLonger(sameCodexScope(unidentifiedCodexNote, scope) ? unidentifiedCodexNote?.models : undefined, mapped) };
    const knownKey = codexPoolAuth.get('default')?.accountKey
      ?? ports.subscriptionAccounts?.()?.facts.known('openai', 'default')?.accountKey;
    unidentifiedCodexNote = knownKey ? undefined : noted;
    if (knownKey) commitNotedCodexModels(knownKey, noted);
    else codexNoteReads = Promise.all([codexNoteReads, identifyNotedCodexModels(scope)]).then(() => undefined);
    return true;
  }

  async function discoverScoped(providerId: SubscriptionProvider, scope: CredentialsRotationScope): Promise<() => boolean> {
    if (!runtime) throwIpcError('UNSUPPORTED_CAPABILITY', 'Original Host service unavailable');
    scope.assertBeforeCommit();
    const applied = await refresh(providerId, { force: true, signal: scope.signal, assertBeforeCommit: scope.assertBeforeCommit });
    scope.assertBeforeCommit();
    return () => applied;
  }

  const liveListener = (rawModels: unknown[]) => { if (writable() && !readPool('anthropic')) anthropicDiscovery.noteSupportedModels(rawModels); };
  activeClaudeSupportedModelsListener = liveListener;
  setClaudeSupportedModelsListener(liveListener);

  const offClaudeStatus = onClaudeCliLoginStatusChange((status: ClaudeCliLoginStatus) => {
    if (!ownerCurrent() || ports.isHeld()) return;
    const prevLoggedIn = lastClaudeLoggedIn;
    lastClaudeLoggedIn = status.loggedIn;
    if (!status.loggedIn) {
      if (isBound('anthropic') || anthropicDiscovery.hasDiscoveredModels() || claudePoolSnapshots.has('default')) authChanged('anthropic', false);
      return;
    }
    if (!isBound('anthropic')) return;
    if (resumedGeneration === undefined) { if (status.email) lastClaudeEmail = status.email; return; }
    const switched = Boolean(lastClaudeEmail && status.email && status.email !== lastClaudeEmail);
    const hasModels = readPool('anthropic') ? claudePoolSnapshots.size > 0 : anthropicDiscovery.hasDiscoveredModels();
    if (prevLoggedIn === false || switched || !hasModels) authChanged('anthropic', true, { email: status.email });
    else if (status.email) lastClaudeEmail = status.email;
  }, { includeDisplayNameChanges: false });

  return {
    attachRuntime(next: NativeModelDiscoveryRuntime) { runtime = next; },
    hydrateFromCache, resume, refresh, authChanged, onPoolChanged, noteClaudeModels, noteCodexModels,
    readSubscriptionPoolClaudeModels, readSubscriptionPoolCodexModels,
    hasClaudeModels: () => anthropicDiscovery.hasDiscoveredModels(),
    hasCodexModels: () => lastCodexModels.length > 0 || (getActiveCatalog().providers.find(p => p.id === 'openai')?.models.codex?.length ?? 0) > 0,
    pauseForHold() { sawHold = true; cancel('anthropic'); cancel('openai'); },
    onNativeOAuthCommitted(action: 'login' | 'logout') {
      if (!ownerCurrent() || action !== 'logout') return;
      cancel('anthropic');
      retiredClaudeKey = currentClaudeAccountKey() ?? retiredClaudeKey ?? 'unknown';
      lastClaudeEmail = undefined; claudePoolSnapshots.delete('default'); claudePoolAuth.delete('default');
      if (readPool('anthropic')) void publishClaudePool(true, false);
      else void anthropicDiscovery.clear(false).catch(() => undefined);
    },
    async onProfileWritable() {
      if (!writable() || (!everResumed && !sawHold)) return;
      sawHold = false;
      const gen = ports.holdGeneration();
      const prevEmail = lastClaudeEmail;
      resumedGeneration = undefined;
      clearPoolState();
      hadClaudePool = Boolean(readPool('anthropic'));
      await ports.readClaudeCliStatus?.(true).catch(() => undefined);
      if (!writable() || ports.holdGeneration() !== gen) return;
      const nextEmail = peekClaudeCliLoginStatus()?.email;
      if (!readPool('anthropic') && prevEmail && nextEmail && nextEmail !== prevEmail) {
        lastClaudeEmail = nextEmail;
        allowNextClaudeShrink = true;
        await anthropicDiscovery.clear(false);
      }
      if (!writable() || ports.holdGeneration() !== gen) return;
      await resume(true, true);
    },
    discoverAnthropicScoped: (scope: CredentialsRotationScope) => discoverScoped('anthropic', scope),
    async syncCodexPoolSnapshots() {
      await codexNoteReads;
      await codexSaveLoop;
      if (readPool('openai')) await hydrateCodexCache(ports.holdGeneration(), false, true);
    },
    waitForIdleForTest: () => anthropicDiscovery.waitForIdleForTest(),
    close() {
      if (closed) return;
      closed = true;
      cancel('anthropic'); cancel('openai');
      offClaudeStatus();
      if (activeClaudeSupportedModelsListener === liveListener) { activeClaudeSupportedModelsListener = null; setClaudeSupportedModelsListener(null); }
      clearPoolState();
      unidentifiedCodexNote = undefined;
      queuedCodexSave = undefined;
      lastCodexModels = [];
      void anthropicDiscovery.clear(false).catch(() => undefined);
      setDiscoveredCodexModels([], { source: 'cache' });
    },
  };
}

export type HostNativeModelDiscovery = ReturnType<typeof createHostNativeModelDiscovery>;
