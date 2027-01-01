import { setCustomProviderKeyReader, setCustomProviderHeaderReader, setOAuthTokenReader, setProviderOAuthTokenReader, setProviderViewsReader } from '../../../desktop/src/main/maker-host/provider-route.js';
import { createXaiProviderTokenReader } from '../../../desktop/src/main/maker-host/xaiProviderToken.js';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createCustomProviderHeaderService, CustomProviderMigrationHeldError } from '../../../desktop/src/main/maker-host/customProviderHeaderService.js';
import { listCustomProviders, listCustomProvidersWithRowIdentity, updateCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { UNRECOVERABLE_PROVIDER_CREDENTIAL, parseCustomProviderHeaders } from '../../../desktop/src/main/secrets/providerCredentialState.js';
import { customProviderHeaderStorageKey, customProviderSecretStorageKey, providerOAuthStorageKey, providerSecretStorageKey, isBuiltinApiKeyProviderId, type ProviderSecretId, REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY } from '../../../desktop/src/shared/providerSecrets.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createProviderService } from '../../../desktop/src/main/maker-host/provider-service.js';
import { hasCustomProviderCredential } from '../../../desktop/src/main/maker-host/provider-connection-state.js';
import { isInstalledByokProvider, readByokCredential } from '../../../desktop/src/main/model-access/byokCredentials.js';
import { withoutProviderHeaderCredentials } from '../../../desktop/src/main/maker-host/provider-public-view.js';
import { isOrganizationManagedProvider, loadCatalogWithSource, storedCustomProviderId, type CatalogSourceConfig } from '@cindy/model-providers';
import type { GuardedOAuthStorage } from '../../../desktop/src/main/maker-host/generic-oauth.js';
import { createHeldGenericOAuth } from './held-generic-oauth.js';
import { createHeldGrokLogins } from './xai-held-login.js';
import { holdClaudeStatusProbe, holdRecipeSecrets } from './held-credentials.js';
import { hostOutbound, resolveHostOutboundProxy } from '../outbound.mjs';
import { createClaudeNativeCli } from '../../../desktop/src/main/maker-host/claude-native-cli.js';
import { readClaudeCliLoginStatusBySpawn } from '@cindy/maker-core/claude-cli-login-status';
import { setActiveCatalog, setCustomProviders, setCustomProviderConfigs, setSubscriptionPoolProviders, setLocalCatalogOverrides, getActiveCatalog, getActiveCatalogWithCodexModels, getActiveCatalogWithClaudeModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { filterLegacyGptContextProfiles } from '../../../desktop/src/main/maker-host/legacy-context-profiles.js';
import { projectSubscriptionPoolCatalog, publishSubscriptionPoolProviders } from '../../../desktop/src/main/maker-host/subscriptionPoolCatalog.js';
import { codexCatalogVersion } from '../../../desktop/src/main/agent-binaries/codexCatalogVersion.js';
import { apiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import {
  accountProviderId,
  providerAccounts,
  readCreatedSubscriptionProvidersIfReadable,
  readMergedProviderAccount,
  readSubscriptionAccountPoolViewFields,
} from '../../../desktop/src/main/subscription-accounts/placement.js';
import { readPool, readProviderBoundAccountIds } from '../../../desktop/src/main/subscription-accounts/store.js';
import { createHostNativeModelDiscovery } from '../assembly/native-model-discovery.js';
import { createHostXaiModelDiscovery } from './wave4/xaiModelDiscovery.js';
import { createHostMediaModelDiscovery } from './wave4/mediaModelDiscovery.js';
import { isXaiSubscriptionProviderId } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createCatalogCache } from '../../../desktop/src/main/maker-host/catalogCache.js';
import { readModelCatalogOverrides } from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import { readProviderConnectionIcons, readProviderPresentation } from '../../../desktop/src/main/maker-host/provider-presentation-store.js';
import { readProviderRunLocation } from '../../../desktop/src/main/maker-host/provider-run-location-store.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { readModelContextLimits } from '../../../desktop/src/main/maker-host/model-context-limit-store.js';
import { hasClaudeNativeLogin, hasClaudeNativeLoginReadOnly, hasClaudeNativeLoginUnbound } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import { peekClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { claimDetectedNativeProviderAuth, isNativeProviderAuthBound, isNativeProviderAuthRevoked } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { readCodexLocalAuthState } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import type { ProviderSecretStore } from '../../../desktop/src/main/secrets/providerSecretStore.js';
import { createCodexAccountAuth } from '../../../desktop/src/main/maker-host/codex-account-auth.js';
import { bindHostCodexUsageHolds } from './codexAccountUsageCore.js';
import { createHostSubscriptionAccounts } from '../assembly/subscription-accounts.js';
import { SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostPiGoogleAiUltra } from '../assembly/pi-google-ai-ultra.js';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../desktop/src/shared/piGoogleAiUltra.js';
import type { PtySpawnFn } from '../../../desktop/src/main/terminal/ptyFactory.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';

export class ProviderConfigOwnerChangedError extends Error {
  constructor() {
    super('PROVIDER_OWNER_CHANGED');
    this.name = 'ProviderConfigOwnerChangedError';
  }
}

export function isProviderProjectionBoundaryError(error: unknown): boolean {
  return error instanceof ProviderConfigOwnerChangedError
    || (error instanceof Error && error.name === 'AbortError')
    || (isIpcError(error) && (error.code === 'PRECONDITION_FAILED' || error.code === 'OWNER_CHANGED'));
}

export function createHostCodexAccounts(
  options: { profileDir: string; getCodexBinary?(): string | null; publish?(channel: string, payload: unknown): void },
  scope: { owner: string; check(): void; closed(): boolean; loginChanged?(providerId: string): void },
) {
  return createCodexAccountAuth({
    getUserDataDir: () => { scope.check(); return options.profileDir; },
    getCodexBinary: () => { scope.check(); return options.getCodexBinary?.() ?? null; },
    isProvider: id => { scope.check(); return id === 'openai' || getActiveCatalog().providers.some(provider =>
      provider.id === id && provider.source === 'user' && provider.auth.native === 'codex'); },
    accountHome: id => { scope.check(); return id === 'openai' ? path.join(options.profileDir, 'codex-home') : undefined; },
    broadcastCodexAccountAuthReady: providerId => {
      if (scope.closed() || activeOwnerScopeKey() !== scope.owner || isAppSessionBoundaryPending()) return;
      scope.loginChanged?.(providerId);
      options.publish?.('usage:codex-account-auth-ready', { providerId });
    },
    broadcastCodexAccountAuthStarted: providerId => {
      scope.check(); options.publish?.('usage:codex-account-auth-started', { providerId });
    },
  });
}

export interface BuiltinApiKeyWriter {
  assertCurrent(): void;
  store(id: ProviderSecretId, value: string, assertCommit: () => void): void;
  remove(id: ProviderSecretId, assertCommit: () => void): void;
}

export function createHostProviderConfig(options: { profileDir: string; ownerId: string; openExternal(url: string): Promise<void>;
  gatewayConnected?(): boolean; getCodexBinary?(): string | null; getClaudeBinary?(): string | null; publish?(channel: string, payload: unknown): void;
  readByokDisplayProviders?(onUnavailable?: () => void): Promise<import('@cindy/model-providers').ProviderView[]>;
  getRemoteProviderInvocationEnabled?(providerId: string): boolean;
  getPiBinary?(): string | null; spawnPiTerminal?: PtySpawnFn;
  isProfileHeld?(): boolean;
  profileHoldGeneration?(): number;
  credentials: {
  decrypt(value: string): string; read(key: string): string | null;
  write(key: string, value: string, assertCommit?: () => void): void; remove(key: string, assertCommit?: () => void): void;
} }) {
  const owner = activeOwnerScopeKey();
  const database = getCurrentDbClientSnapshot();
  const prefix = `owner_${dataOwnerStorageKey(options.ownerId)}_`;
  let closed = false;
  const isCurrent = () => !closed && database !== null
    && database === getCurrentDbClientSnapshot()
    && activeOwnerScopeKey() === owner
    && !isAppSessionBoundaryPending();
  const check = () => {
    if (!isCurrent()) throw new ProviderConfigOwnerChangedError();
  };
  const key = (logical: string) => { check(); return prefix + logical; };
  const readStrict = (logical: string): string | null => {
    let encrypted: string;
    try { encrypted = fs.readFileSync(path.join(options.profileDir, 'safe-storage', `${key(logical)}.enc`), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new Error('Provider credential is unreadable'); }
    try { return options.credentials.decrypt(encrypted); }
    catch { throw new Error('Provider credential cannot be decrypted'); }
  };
  const oauthStorage: GuardedOAuthStorage = {
    read: id => { check(); try { return readStrict(providerOAuthStorageKey(id)); } catch { return null; } },
    readStrict: id => readStrict(providerOAuthStorageKey(id)),
    write: (id, value, guard) => { options.credentials.write(key(providerOAuthStorageKey(id)), value, guard); return true; },
    remove: (id, guard) => { options.credentials.remove(key(providerOAuthStorageKey(id)), guard); return true; },
  };
  const builtinStore: Pick<ProviderSecretStore, 'get' | 'set' | 'remove'> = {
    get: id => { check(); return options.credentials.read(key(providerSecretStorageKey(id))); },
    set: (id, value) => { changeBuiltinCredential(id, value, () => options.credentials.write(key(providerSecretStorageKey(id)), value)); return true; },
    remove: id => { changeBuiltinCredential(id, null, () => options.credentials.remove(key(providerSecretStorageKey(id)))); return { success: true }; },
  };
  const xaiLoginIdentity = (raw: string | null): string | null => {
    if (raw === null) return null;
    try {
      const identity = (JSON.parse(raw) as { identity?: unknown }).identity;
      return typeof identity === 'string' ? identity : '';
    } catch { return ''; }
  };
  const readXaiIdentity = (): string | null | undefined => {
    try { return xaiLoginIdentity(options.credentials.read(key(providerSecretStorageKey('xai')))); } catch { return undefined; }
  };
  const changeBuiltinCredential = (id: ProviderSecretId, value: string | null, write: () => void) => {
    const previous = id === 'xai' ? readXaiIdentity() : undefined;
    write();
    if (id === 'openai-images') mediaModelDiscovery.credentialChanged();
    if (id !== 'xai') return;
    noteXaiAccountChange(previous, xaiLoginIdentity(value));
  };
  const noteXaiAccountChange = (previous: string | null | undefined, next: string | null) => {
    const sameKnownAccount = previous !== undefined && previous !== null && previous !== '' && previous === next;
    if (sameKnownAccount) return;
    const otherAccount = previous === null || next === null || (previous !== undefined && previous !== '' && next !== '' && previous !== next);
    xaiModelDiscovery.accountChanged({ clear: otherAccount });
    mediaModelDiscovery.xaiAccountChanged({ clear: otherAccount });
  };
  const heldLogins = { isProfileHeld: () => options.isProfileHeld?.() === true, holdGeneration: () => options.profileHoldGeneration?.() ?? 0,
    outboundFetch: hostOutbound.outboundFetch, openExternal: options.openExternal };
  bindHostCodexUsageHolds(heldLogins);
  const oauth = createHeldGenericOAuth({ ...heldLogins, storage: oauthStorage });
  const grokStorage: GuardedOAuthStorage = {
    read: id => (id === 'xai' ? builtinStore.get(id) : oauthStorage.read(id)),
    readStrict: id => (id === 'xai' ? builtinStore.get(id) : oauthStorage.readStrict(id)),
    write: (id, value, guard) => (id === 'xai' ? builtinStore.set(id, value) : oauthStorage.write(id, value, guard)),
    remove: (id, guard) => (id === 'xai' ? builtinStore.remove(id).success : oauthStorage.remove(id, guard)),
  };
  const grok = createHeldGrokLogins({ ...heldLogins, storage: grokStorage });
  const claudeCli = createClaudeNativeCli({
    binaryPath: () => { check(); return options.getClaudeBinary?.() ?? null; },
    resolveOutboundProxy: resolveHostOutboundProxy,
    readStatus: holdClaudeStatusProbe(readClaudeCliLoginStatusBySpawn, () => options.isProfileHeld?.() === true),
  });
  const claudeNative: typeof claudeCli = { ...claudeCli, async runClaudeCliLogin(...args) {
    const result = await claudeCli.runClaudeCliLogin(...args);
    if (result.ok) {
      subscriptionAccounts.loginChanged('anthropic');
      if (args[1] === undefined) nativeModelDiscovery.authChanged('anthropic', true, { email: result.status.email });
    }
    return result;
  } };
  const codexAccounts = createHostCodexAccounts(options, { owner, check, closed: () => closed, loginChanged: id => {
    subscriptionAccounts.loginChanged(id, id !== 'openai');
  } });
  const profileHeld = () => options.isProfileHeld?.() === true;
  const refuseWhenHeld = (): void => { if (profileHeld()) throw new CustomProviderMigrationHeldError(); };
  const holdGeneration = () => options.profileHoldGeneration?.() ?? 0;
  const subscriptionAccounts = createHostSubscriptionAccounts({
    claude: claudeNative, held: profileHeld, holdGeneration,
    codexHome: () => path.join(options.profileDir, 'codex-home'),
    legacyCodexProvider: id => codexAccounts.codexAccountState(id),
    codexLogins: codexAccounts,
    outboundFetch: (...args) => hostOutbound.outboundFetch(...args),
    assertWritable: () => { check(); refuseWhenHeld(); },
    remoteInvocationAllowed: id => options.getRemoteProviderInvocationEnabled?.(id) === true,
    codexAccounts, codexBinary: () => options.getCodexBinary?.() ?? null, profileDir: options.profileDir, republish: () => list(),
    changed: providerId => {
      if (!isCurrent()) return;
      nativeModelDiscovery.onPoolChanged(providerId);
      options.publish?.(SUBSCRIPTION_ACCOUNTS_CHANGED, { providerId });
      options.publish?.(MAKER_PUSH.PROVIDER_CHANGED, { providerId });
    },
  });
  const piGoogleAiUltra = createHostPiGoogleAiUltra({
    piBinaryPath: () => options.getPiBinary?.() ?? null, isCurrent, held: profileHeld, spawnTerminal: options.spawnPiTerminal,
    changed: () => { if (isCurrent()) options.publish?.(MAKER_PUSH.PROVIDER_CHANGED, { providerId: PI_GOOGLE_AI_ULTRA_PROVIDER }); },
  });
  let claudeOAuthCommitPending = false;
  const hostNativeModelDiscovery = createHostNativeModelDiscovery({
    profileDir: options.profileDir,
    codexHome: () => path.join(options.profileDir, 'codex-home'),
    codexCatalogVersion,
    readClaudeCliStatus: async (force = false) => {
      if (profileHeld()) return;
      if (force) await claudeNative.refreshClaudeCliLoginStatus({ force: true });
      else await claudeNative.readClaudeCliLoginStatus({ maxAgeMs: 30_000, staleWhileRevalidate: peekClaudeCliLoginStatus() !== null });
    },
    subscriptionAccounts: () => subscriptionAccounts,
    isCurrent,
    isHeld: profileHeld,
    holdGeneration,
    onModelsChanged: providerId => {
      if (isCurrent()) options.publish?.(MAKER_PUSH.PROVIDER_CHANGED, { providerId });
    },
  });
  const xaiModelDiscovery = createHostXaiModelDiscovery({
    grok,
    fetchImpl: hostOutbound.outboundFetch,
    accountIds: () => getActiveCatalog().providers.map(provider => provider.id).filter(id => id !== 'xai' && isXaiSubscriptionProviderId(id)),
    isCurrent,
    isHeld: profileHeld,
  });
  const mediaModelDiscovery = createHostMediaModelDiscovery({
    grok,
    readImagesApiKey: () => {
      try { return builtinStore.get('openai-images'); } catch {
        log.warn('The saved images API key cannot be read; treating it as not configured');
        return null;
      }
    },
    fetchImpl: hostOutbound.outboundFetch,
    isCurrent,
    isHeld: profileHeld,
  });
  let mediaDiscoveryOwed = false;
  let grokIdentitiesBeforeHold: Map<string, string | null | undefined> | undefined;
  const readGrokIdentity = (id: string): string | null | undefined => {
    if (id === 'xai') return readXaiIdentity();
    try { return grok.hasGrokOAuthLogin(id) ? grok.grokAccountIdentity(id) : null; } catch { return undefined; }
  };
  const recordGrokIdentitiesBeforeHold = () => {
    grokIdentitiesBeforeHold ??= new Map(['xai', ...xaiModelDiscovery.knownAccountIds()].map(id => [id, readGrokIdentity(id)]));
  };
  const resumeGrokAndMediaDiscovery = () => {
    if (profileHeld()) { mediaDiscoveryOwed = true; recordGrokIdentitiesBeforeHold(); return; }
    mediaDiscoveryOwed = false;
    const before = grokIdentitiesBeforeHold;
    grokIdentitiesBeforeHold = undefined;
    for (const [id, was] of before ?? []) {
      const now = readGrokIdentity(id);
      if (was === undefined || now === undefined || (was !== null && was !== '' && was === now)) continue;
      if (id !== 'xai') { xaiModelDiscovery.dropAccount(id); continue; }
      xaiModelDiscovery.accountChanged({ clear: true });
      mediaModelDiscovery.xaiAccountChanged({ clear: true });
    }
    void xaiModelDiscovery.resume().catch(() => undefined);
    mediaModelDiscovery.resume();
  };
  const nativeModelDiscovery = {
    ...hostNativeModelDiscovery,
    resume: (...args: Parameters<typeof hostNativeModelDiscovery.resume>) => {
      const result = hostNativeModelDiscovery.resume(...args);
      try { resumeGrokAndMediaDiscovery(); } catch {
        log.warn('Grok and image model refresh at start-up failed');
      }
      return result;
    },
    pauseForHold() {
      hostNativeModelDiscovery.pauseForHold();
      recordGrokIdentitiesBeforeHold();
      xaiModelDiscovery.pauseForHold();
      mediaModelDiscovery.pauseForHold();
      mediaDiscoveryOwed = true;
    },
    async onProfileWritable() {
      try { await hostNativeModelDiscovery.onProfileWritable(); } catch {
        log.warn('Resuming the native model discovery after the hold failed');
      }
      if (mediaDiscoveryOwed) {
        try { resumeGrokAndMediaDiscovery(); } catch { log.warn('Grok and image model refresh after the hold failed'); }
      }
    },
  };
  const captureMigrationGuard = (): (() => void) => {
    const generationAtStart = holdGeneration();
    return () => {
      check();
      if (profileHeld() || holdGeneration() !== generationAtStart) throw new CustomProviderMigrationHeldError();
    };
  };
  const readForMutation = <T>(logical: string, parse: (plain: string) => T): T | null | typeof UNRECOVERABLE_PROVIDER_CREDENTIAL => {
    let encrypted: string;
    try { encrypted = fs.readFileSync(path.join(options.profileDir, 'safe-storage', `${key(logical)}.enc`), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new Error('Provider credential is unreadable'); }
    try { return parse(options.credentials.decrypt(encrypted)); }
    catch { return UNRECOVERABLE_PROVIDER_CREDENTIAL; }
  };
  const readHeadersForMutation = (id: string, agent: string) =>
    readForMutation(customProviderHeaderStorageKey(id, agent), parseCustomProviderHeaders);
  const mutationSecrets = {
    readKey: (id: string, agent: string) => readForMutation(customProviderSecretStorageKey(id, agent), plain => plain),
    writeKey: (id: string, agent: string, value: string) => options.credentials.write(key(customProviderSecretStorageKey(id, agent)), value),
    removeKey: (id: string, agent: string) => options.credentials.remove(key(customProviderSecretStorageKey(id, agent))),
    readHeaders: readHeadersForMutation,
    writeHeaders: (id: string, agent: string, value: Record<string, string>) =>
      options.credentials.write(key(customProviderHeaderStorageKey(id, agent)), JSON.stringify(value)),
    removeHeaders: (id: string, agent: string) => options.credentials.remove(key(customProviderHeaderStorageKey(id, agent))),
    listRecords: (logicalPrefix: string): string[] => {
      const owned = key(logicalPrefix);
      try {
        return fs.readdirSync(path.join(options.profileDir, 'safe-storage'))
          .filter(name => name.startsWith(owned) && name.endsWith('.enc'))
          .map(name => name.slice(prefix.length, -'.enc'.length));
      } catch { return []; }
    },
  };
  const headers = createCustomProviderHeaderService({
    getCurrentDbClientUserId: () => { check(); return owner; },
    listCustomProviders: async () => { check(); const rows = await listCustomProviders(); check(); return rows; },
    listCustomProvidersWithRowIdentity: async () => {
      check(); const rows = await listCustomProvidersWithRowIdentity(); check(); return rows;
    },
    updateCustomProvider: async (...args) => { check(); refuseWhenHeld(); const row = await updateCustomProvider(...args); check(); return row; },
    readCustomProviderHeadersForMutation: (id, agent) => readHeadersForMutation(id, agent),
    storeCustomProviderHeaders(id, agent, value) {
      refuseWhenHeld();
      options.credentials.write(key(customProviderHeaderStorageKey(id, agent)), JSON.stringify(value)); return true;
    },
    removeCustomProviderHeaders(id, agent) {
      refuseWhenHeld();
      options.credentials.remove(key(customProviderHeaderStorageKey(id, agent))); return { success: true };
    },
  });
  const readKey = (id: string, agent: string) => {
    check();
    const byok = readByokCredential(id, agent);
    if (byok) return byok;
    if (isInstalledByokProvider(id) || isOrganizationManagedProvider(getActiveCatalog().providers.find(p => p.id === id))) {
      return null;
    }
    return options.credentials.read(key(customProviderSecretStorageKey(storedCustomProviderId(id), agent)));
  };
  const log = createLogger('host-provider-config');
  let listGeneration = 0;
  const list = async (listOptions: { migrate?: boolean; assertWritable?: () => void } = {}) => {
    check();
    const generation = ++listGeneration;
    try {
      const configs = await headers.listCustomProvidersWithSecureHeaders({
        migrate: listOptions.migrate !== false && !profileHeld(),
        assertWritable: listOptions.assertWritable ?? captureMigrationGuard(),
      }); check();
      if (generation !== listGeneration) return configs;
      setCustomProviderConfigs(configs);
      publishSubscriptionPoolProviders({
        readCreatedSubscriptionProvidersIfReadable,
        setSubscriptionPoolProviders,
        poolMembership: (kind, providerId) => {
          const pool = readPool(kind);
          const native = pool ? providerAccounts(kind, pool.accounts, providerId) : [];
          const api = kind === 'openai' ? apiKeyPoolMembers(providerId).length : 0;
          return {
            count: native.length + api,
            identities: native.map((account) => account.lastConfirmedIdentity),
          };
        },
        log,
      });
      setLocalCatalogOverrides(readModelCatalogOverrides());
      return configs;
    } catch (err) {
      check();
      if (generation === listGeneration) {
        setCustomProviders([]);
        log.warn('failed to load custom providers; cleared current owner catalog snapshot', { err: String(err) });
      }
      throw err;
    }
  };
  const cache = createCatalogCache(() => { check(); return options.profileDir; });
  const cancelLogins = async () => {
    claudeNative.cancelClaudeCliLogin();
    piGoogleAiUltra.cancelLogin();
    subscriptionAccounts.cancelLogins();
    oauth.stopGenericOAuth();
    grok.resetGrokOAuthMemoryCache();
    await codexAccounts.close();
  };
  const readHeaders = (id: string, agent: string) => {
    const value = readStrict(customProviderHeaderStorageKey(storedCustomProviderId(id), agent));
    return value === null ? null : parseCustomProviderHeaders(value);
  };
  const isClaudeDefinitivelySignedOut = (): boolean =>
    !isNativeProviderAuthBound('anthropic', { repair: false }) || peekClaudeCliLoginStatus()?.loggedIn === false;
  const readClaudeConnection = async (readOnly: () => boolean): Promise<boolean> => {
    if (readPool('anthropic')) return subscriptionAccounts.connected('anthropic') ?? hasClaudeNativeLoginReadOnly();
    if (readOnly()) return hasClaudeNativeLoginReadOnly();
    if (!isNativeProviderAuthBound('anthropic') && isNativeProviderAuthRevoked('anthropic')) {
      claudeOAuthCommitPending = false;
      if (nativeModelDiscovery.hasClaudeModels()) nativeModelDiscovery.authChanged('anthropic', false);
      return false;
    }
    const forceRefresh = claudeOAuthCommitPending;
    await (forceRefresh
      ? claudeNative.refreshClaudeCliLoginStatus({ force: true })
      : claudeNative.readClaudeCliLoginStatus({ maxAgeMs: 30_000, staleWhileRevalidate: peekClaudeCliLoginStatus() !== null }))
      .catch((error: unknown) => { log.warn('Claude sign-in status refresh failed', { error: String(error) }); });
    check();
    if (readOnly()) return hasClaudeNativeLoginReadOnly();
    if (claimDetectedNativeProviderAuth('anthropic', hasClaudeNativeLoginUnbound)) {
      log.info('Claude sign-in on this computer auto-bound to current owner');
      claudeOAuthCommitPending = false;
      nativeModelDiscovery.authChanged('anthropic', true, { email: peekClaudeCliLoginStatus()?.email });
      if (isCurrent()) options.publish?.(MAKER_PUSH.PROVIDER_CHANGED, { providerId: 'anthropic' });
    }
    const connected = hasClaudeNativeLogin();
    if (connected) {
      if (forceRefresh) {
        claudeOAuthCommitPending = false;
        nativeModelDiscovery.authChanged('anthropic', true, { email: peekClaudeCliLoginStatus()?.email });
      } else if (!nativeModelDiscovery.hasClaudeModels()) {
        void nativeModelDiscovery.refresh('anthropic', { force: false });
      }
    } else if (isClaudeDefinitivelySignedOut()) {
      claudeOAuthCommitPending = false;
      if (nativeModelDiscovery.hasClaudeModels()) nativeModelDiscovery.authChanged('anthropic', false);
    }
    return connected;
  };
  const onNativeOAuthCommitted = (channel: string): void => {
    if (!isCurrent()) return;
    if (channel === 'maker:claude-oauth:logout') {
      claudeOAuthCommitPending = false;
      subscriptionAccounts.loginChanged('anthropic');
      nativeModelDiscovery.onNativeOAuthCommitted('logout');
    } else if (channel === 'maker:claude-oauth:login') {
      claudeOAuthCommitPending = true;
      subscriptionAccounts.loginChanged('anthropic');
    }
  };
  const api = {
    piGoogleAiUltra, nativeModelDiscovery, xaiModelDiscovery, mediaModelDiscovery, onNativeOAuthCommitted,
    list, readKey, readHeaders, oauth, grok, readStoredXaiLogin: grokStorage.readStrict, builtinStore, mutationSecrets, customProviderHeaders: headers,
    hasBuiltinApiKey(id: ProviderSecretId) {
      try {
        return builtinStore.get(id) !== null;
      } catch {
        return false;
      } finally {
        if (!isCurrent()) throwIpcError('OWNER_CHANGED', 'The active provider owner changed');
      }
    },
    builtinApiKeyWriter(expectedOwner: string): BuiltinApiKeyWriter {
      return {
        assertCurrent() {
          if (!isCurrent() || database?.userId !== expectedOwner || options.ownerId !== expectedOwner) {
            throwIpcError('OWNER_CHANGED', 'Active provider owner changed');
          }
        },
        store(id, value, assertCommit) {
          changeBuiltinCredential(id, value, () => options.credentials.write(key(providerSecretStorageKey(id)), value, assertCommit));
        },
        remove(id, assertCommit) {
          changeBuiltinCredential(id, null, () => options.credentials.remove(key(providerSecretStorageKey(id)), assertCommit));
        },
      };
    },
    removeXaiLoginReversibly(id: string): () => boolean {
      const previous = grokStorage.readStrict(id);
      grok.logoutGrok(id);
      return () => {
        if (grokStorage.readStrict(id) !== null) return false;
        const restored = previous === null || grokStorage.write(id, previous);
        grok.resetGrokOAuthMemoryCache(id);
        return restored;
      };
    },
    recipeSecretIo: holdRecipeSecrets(oauthStorage, () => options.isProfileHeld?.() === true), codexAccounts, claudeNative, subscriptionAccounts, cancelLogins,
    async publicViewsReadOnly(gatewayConnected = false) {
      return api.publicViews(gatewayConnected, { readOnly: true });
    },
    currentViews: () => api.publicViews(options.gatewayConnected?.() ?? false),
    async close() {
      closed = true;
      nativeModelDiscovery.close();
      xaiModelDiscovery.close();
      mediaModelDiscovery.close();
      await Promise.all([subscriptionAccounts.close(), cancelLogins()]);
    },
    remoteBridgeToken() {
      const physical = key(REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY);
      const existing = options.credentials.read(physical);
      if (existing) return existing;
      const token = randomBytes(32).toString('hex');
      options.credentials.write(physical, token);
      return token;
    },
    async loadCatalog(source: CatalogSourceConfig) {
      check();
      const result = await loadCatalogWithSource(source, {
        readCache: cache.readCatalogLkg, writeCache: cache.writeCatalogLkg,
        readFile: async file => { try { return await fs.promises.readFile(file, 'utf8'); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } },
        fetchText: async (url, timeoutMs) => {
          check();
          const response = await hostOutbound.outboundFetch(url, { headers: { 'cache-control': 'no-cache' },
            redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
          if (!response.ok) throw new Error(`Catalog HTTP ${response.status}`);
          const text = await response.text(); check(); return text;
        },
      });
      check();
      setActiveCatalog(result.catalog, result);
      await list();
      await nativeModelDiscovery.hydrateFromCache();
      await xaiModelDiscovery.hydrateFromCache();
    },
    async publicViews(gatewayConnected = false, viewOptions: { readOnly?: boolean; onByokUnavailable?: () => void } = {}) {
      const readOnly = () => viewOptions.readOnly === true || profileHeld();
      await list({ migrate: !readOnly() });
      const hasGrokLogin = (id?: string) => (readOnly() ? grok.hasGrokOAuthLoginReadOnly(id) : grok.hasGrokOAuthLogin(id));
      const safeRead = <T>(label: string, read: () => T, fallback: T): T => {
        try { return read(); }
        catch (error) {
          if (isProviderProjectionBoundaryError(error)) throw error;
          log.warn(`provider connection read failed for ${label}`, { error: String(error) }); return fallback;
        }
      };
      const safeReadAsync = async <T>(label: string, read: () => Promise<T>, fallback: T): Promise<T> => {
        try { return await read(); }
        catch (error) {
          if (isProviderProjectionBoundaryError(error)) throw error;
          log.warn(`provider connection read failed for ${label}`, { error: String(error) }); return fallback;
        }
      };
      if (!readOnly()) await subscriptionAccounts.warm();
      const service = createProviderService({
        getCatalog: () => piGoogleAiUltra.projectCatalog(getActiveCatalog()),
        projectCatalog: (catalog, routingCatalog, include, includeLastConfirmed) => {
          const projected = projectSubscriptionPoolCatalog(
            piGoogleAiUltra.projectCatalog(catalog),
            {
              readPool,
              codexAccountState: id => codexAccounts.codexAccountState(id),
              getActiveCatalogWithCodexModels,
              getActiveCatalogWithClaudeModels,
              readMergedProviderAccount,
              accountProviderId,
              readProviderBoundAccountIds,
              readSubscriptionPoolCodexModels: nativeModelDiscovery.readSubscriptionPoolCodexModels,
              readSubscriptionPoolClaudeModels: nativeModelDiscovery.readSubscriptionPoolClaudeModels,
            },
            routingCatalog,
            include,
            includeLastConfirmed,
          );
          return routingCatalog ? projected : filterLegacyGptContextProfiles(projected);
        },
        projectProvider: provider => {
          const poolFields = readSubscriptionAccountPoolViewFields(provider.id);
          return poolFields ? { ...provider, ...poolFields } : provider;
        },
        getProviderConnectionIcons: readProviderConnectionIcons,
        getProviderPresentation: readProviderPresentation,
        getModelAccess: readModelDisableOverrides,
        getModelContextLimits: readModelContextLimits,
        connection: {
          xd: () => gatewayConnected,
          anthropic: () => safeReadAsync('anthropic', () => readClaudeConnection(readOnly), false),
          openai: () => safeReadAsync('openai', async () => {
            const pooled = readPool('openai') ? subscriptionAccounts.connected('openai') : undefined;
            if (pooled !== undefined) return pooled;
            const state = await readCodexLocalAuthState(path.join(options.profileDir, 'codex-home'));
            const bound = isNativeProviderAuthBound('openai', { repair: !readOnly() });
            const connected = bound && state.authenticated && state.authSource === 'oauth';
            if (!connected && !readOnly() && nativeModelDiscovery.hasCodexModels()) {
              nativeModelDiscovery.authChanged('openai', false);
            }
            return connected;
          }, false),
          xai: () => safeRead('xai', hasGrokLogin, false),
        },
        customApiKeyConnected: provider => safeRead('custom provider', () => hasCustomProviderCredential(provider, readKey), false),
        genericOAuthConnected: id => safeRead('generic OAuth', () => id === PI_GOOGLE_AI_ULTRA_PROVIDER
          ? piGoogleAiUltra.connected(readOnly()) : oauth.hasGenericOAuthLogin(storedCustomProviderId(id)), false),
        codexAccountConnected: id => safeRead('Codex account', () => codexAccounts.codexAccountState(id).authenticated, false),
        subscriptionPoolConnected: id => subscriptionAccounts.connected(id) ?? false,
        subscriptionReadUnavailable: subscriptionAccounts.unreadable,
        subscriptionAccountConnected: id => safeRead('subscription account', () => getActiveCatalog().providers.find(p => p.id === id)?.auth.native === 'xai'
          && hasGrokLogin(id), false),
        builtinApiKeyConnected: id => safeRead('built-in key', () => isBuiltinApiKeyProviderId(id) && Boolean(builtinStore.get(id)?.trim()), false),
      });
      const views = await service.listProviders({ allowSideEffects: false }); check();
      const display = await options.readByokDisplayProviders?.(viewOptions.onByokUnavailable) ?? [];
      check();
      const ids = new Set(views.map(provider => provider.id));
      return [...views, ...display.filter(provider => !ids.has(provider.id))].map(provider => {
        const safe = withoutProviderHeaderCredentials(provider);
        const runLocation = readProviderRunLocation(provider.id);
        const located = runLocation ? { ...safe, runLocation } : safe;
        return options.getRemoteProviderInvocationEnabled
          ? { ...located, remoteInvocationEnabled: options.getRemoteProviderInvocationEnabled(provider.id) }
          : located;
      });
    },
  };
  setCustomProviderKeyReader(readKey);
  setCustomProviderHeaderReader(readHeaders);
  setOAuthTokenReader((id, captureTiming) => {
    check();
    const provider = getActiveCatalog().providers.find(p => p.id === id);
    return oauth.readGenericOAuthAccessToken(provider?.source === 'user' ? storedCustomProviderId(id) : id, provider?.auth.oauth, captureTiming);
  });
  const readXaiToken = createXaiProviderTokenReader(grok);
  setProviderOAuthTokenReader(async (id, _agent, request) => {
    check();
    if (!isXaiSubscriptionProviderId(id)) return null;
    const value = await readXaiToken(request, id); check(); return value;
  });
  setProviderViewsReader(api.currentViews);
  return api;
}
