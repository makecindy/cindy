import { setCustomProviderKeyReader, setCustomProviderHeaderReader, setOAuthTokenReader, setProviderOAuthTokenReader, setProviderViewsReader } from '../../../desktop/src/main/maker-host/provider-route.js';
import { createXaiProviderTokenReader } from '../../../desktop/src/main/maker-host/xaiProviderToken.js';
import { isXaiSubscriptionProviderId } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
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
import { withoutProviderHeaderCredentials } from '../../../desktop/src/main/maker-host/provider-public-view.js';
import { loadCatalogWithSource, storedCustomProviderId, type CatalogSourceConfig } from '@cindy/model-providers';
import { createGenericOAuthService, type GenericOAuthStorage } from '../../../desktop/src/main/maker-host/generic-oauth.js';
import { createGrokOAuthService } from '../../../desktop/src/main/maker-host/grok-oauth-login.js';
import { holdGrokLoginWrites } from './xai-held-login.js';
import { holdClaudeStatusProbe, holdCredentialFetch, holdRecipeSecrets } from './held-credentials.js';
import { hostOutbound, resolveHostOutboundProxy } from '../outbound.mjs';
import { createClaudeNativeCli } from '../../../desktop/src/main/maker-host/claude-native-cli.js';
import { readClaudeCliLoginStatusBySpawn } from '@cindy/maker-core/claude-cli-login-status';
import { setActiveCatalog, setCustomProviders, setCustomProviderConfigs, setSubscriptionPoolProviders, setLocalCatalogOverrides, getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { publishSubscriptionPoolProviders } from '../../../desktop/src/main/maker-host/subscriptionPoolCatalog.js';
import { apiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { providerAccounts, readCreatedSubscriptionProvidersIfReadable } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { readPool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createCatalogCache } from '../../../desktop/src/main/maker-host/catalogCache.js';
import { readModelCatalogOverrides } from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import { readProviderConnectionIcons, readProviderPresentation } from '../../../desktop/src/main/maker-host/provider-presentation-store.js';
import { readProviderRunLocation } from '../../../desktop/src/main/maker-host/provider-run-location-store.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { hasClaudeNativeLogin, hasClaudeNativeLoginReadOnly } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import { isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { readCodexLocalAuthState } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import type { ProviderSecretStore } from '../../../desktop/src/main/secrets/providerSecretStore.js';
import { createCodexAccountAuth } from '../../../desktop/src/main/maker-host/codex-account-auth.js';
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

/**
 * The profile's Codex account service (createCodexAccountAuth), with the provider config's
 * scope: its owner, its check and whether it is closed. Also used by the parity tests, so they
 * run the Host's own login and logout.
 */
export function createHostCodexAccounts(
  options: { profileDir: string; getCodexBinary?(): string | null; publish?(channel: string, payload: unknown): void },
  scope: { owner: string; check(): void; closed(): boolean },
) {
  return createCodexAccountAuth({
    getUserDataDir: () => { scope.check(); return options.profileDir; },
    getCodexBinary: () => { scope.check(); return options.getCodexBinary?.() ?? null; },
    isProvider: id => { scope.check(); return id === 'openai' || getActiveCatalog().providers.some(provider =>
      provider.id === id && provider.source === 'user' && provider.auth.native === 'codex'); },
    accountHome: id => { scope.check(); return id === 'openai' ? path.join(options.profileDir, 'codex-home') : undefined; },
    broadcastCodexAccountAuthReady: providerId => {
      if (!scope.closed() && activeOwnerScopeKey() === scope.owner && !isAppSessionBoundaryPending()) options.publish?.('usage:codex-account-auth-ready', { providerId });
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

/** Owner-bound configuration and the existing encrypted header migration. */
export function createHostProviderConfig(options: { profileDir: string; ownerId: string; openExternal(url: string): Promise<void>;
  gatewayConnected?(): boolean; getCodexBinary?(): string | null; getClaudeBinary?(): string | null; publish?(channel: string, payload: unknown): void;
  /** Optional remote-invocation predicate shared with `maker:provider:remote-access:set` & plugin engines. */
  getRemoteProviderInvocationEnabled?(providerId: string): boolean;
  /** Coexistence plan A: whether a Cindy desktop app running on its own uses this profile (xai-held-login.ts). */
  isProfileHeld?(): boolean;
  /**
   * The Host input queue's hold generation. A migration must finish inside one hold cycle:
   * if the desktop takes the profile and hands it back mid-way, the generation moved and the
   * stale migration answers from memory instead of writing behind the desktop's back.
   */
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
  const oauthStorage: GenericOAuthStorage = {
    read: id => { check(); try { return readStrict(providerOAuthStorageKey(id)); } catch { return null; } },
    readStrict: id => readStrict(providerOAuthStorageKey(id)),
    write: (id, value) => { options.credentials.write(key(providerOAuthStorageKey(id)), value); return true; },
    remove: id => { options.credentials.remove(key(providerOAuthStorageKey(id))); return true; },
  };
  const builtinStore: Pick<ProviderSecretStore, 'get' | 'set' | 'remove'> = {
    get: id => { check(); return options.credentials.read(key(providerSecretStorageKey(id))); },
    set: (id, value) => { options.credentials.write(key(providerSecretStorageKey(id)), value); return true; },
    remove: id => { options.credentials.remove(key(providerSecretStorageKey(id))); return { success: true }; },
  };
  // Custom provider OAuth renews through this fetch; while a desktop uses the profile it sends
  // nothing, so no refresh token is spent and nothing is written back (held-credentials.ts).
  const oauth = createGenericOAuthService({ fetchImpl: holdCredentialFetch(hostOutbound.outboundFetch,
    () => options.isProfileHeld?.() === true, 'this provider sign-in is not renewed') });
  oauth.configureGenericOAuth({ storage: oauthStorage, openExternal: options.openExternal });
  // Every Host consumer of the xAI login reads it through this one service; while a desktop uses
  // the profile it neither renews nor signs out (xai-held-login.ts).
  const grok = holdGrokLoginWrites(createGrokOAuthService({ outboundFetch: hostOutbound.outboundFetch, openExternal: options.openExternal,
    genericOAuthSecretIo: oauthStorage, getProviderSecretStore: () => builtinStore }), {
    isProfileHeld: () => options.isProfileHeld?.() === true,
    readStoredLogin: id => (id === 'xai' ? builtinStore.get('xai') : oauthStorage.read(id)),
  });
  const claudeNative = createClaudeNativeCli({
    binaryPath: () => { check(); return options.getClaudeBinary?.() ?? null; },
    resolveOutboundProxy: resolveHostOutboundProxy,
    readStatus: holdClaudeStatusProbe(readClaudeCliLoginStatusBySpawn, () => options.isProfileHeld?.() === true),
  });
  const codexAccounts = createHostCodexAccounts(options, { owner, check, closed: () => closed });
  const profileHeld = () => options.isProfileHeld?.() === true;
  // A read may still reach a write port if the desktop takes the profile between the load and
  // the migration step; refusing here keeps every branch (load, scrub, rollback) out of the
  // profile. The service turns this refusal into the in-memory view and retries next read.
  const refuseWhenHeld = (): void => { if (profileHeld()) throw new CustomProviderMigrationHeldError(); };
  const holdGeneration = () => options.profileHoldGeneration?.() ?? 0;
  /**
   * One migration runs inside a single hold cycle. The guard is captured when the load decides
   * to migrate, rechecked before every credential write, the scrub and any rollback; a hold or
   * a crossed hold cycle defers the migration to the next read.
   */
  const captureMigrationGuard = (): (() => void) => {
    const generationAtStart = holdGeneration();
    return () => {
      check();
      if (profileHeld() || holdGeneration() !== generationAtStart) throw new CustomProviderMigrationHeldError();
    };
  };
  /** Strict snapshot read: null = absent, UNRECOVERABLE = present but undecryptable, throws = unreadable. */
  const readForMutation = <T>(logical: string, parse: (plain: string) => T): T | null | typeof UNRECOVERABLE_PROVIDER_CREDENTIAL => {
    let encrypted: string;
    try { encrypted = fs.readFileSync(path.join(options.profileDir, 'safe-storage', `${key(logical)}.enc`), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new Error('Provider credential is unreadable'); }
    try { return parse(options.credentials.decrypt(encrypted)); }
    catch { return UNRECOVERABLE_PROVIDER_CREDENTIAL; }
  };
  const readHeadersForMutation = (id: string, agent: string) =>
    readForMutation(customProviderHeaderStorageKey(id, agent), parseCustomProviderHeaders);
  /**
   * The custom-provider credentials the mutation core stages and rolls back (provider-admin.ts),
   * in this owner's encrypted store under the same logical keys as the desktop. Callers admit
   * every write first; these ports only bind the owner.
   */
  const mutationSecrets = {
    readKey: (id: string, agent: string) => readForMutation(customProviderSecretStorageKey(id, agent), plain => plain),
    writeKey: (id: string, agent: string, value: string) => options.credentials.write(key(customProviderSecretStorageKey(id, agent)), value),
    removeKey: (id: string, agent: string) => options.credentials.remove(key(customProviderSecretStorageKey(id, agent))),
    readHeaders: readHeadersForMutation,
    writeHeaders: (id: string, agent: string, value: Record<string, string>) =>
      options.credentials.write(key(customProviderHeaderStorageKey(id, agent)), JSON.stringify(value)),
    removeHeaders: (id: string, agent: string) => options.credentials.remove(key(customProviderHeaderStorageKey(id, agent))),
    /** This owner's credential record names (without the owner prefix) that start with `logicalPrefix`. */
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
  const readKey = (id: string, agent: string) => options.credentials.read(key(customProviderSecretStorageKey(storedCustomProviderId(id), agent)));
  const log = createLogger('host-provider-config');
  let listGeneration = 0;
  const list = async (listOptions: { migrate?: boolean; assertWritable?: () => void } = {}) => {
    check();
    const generation = ++listGeneration;
    try {
      // While a desktop owns the profile the load is a pure projection: no header encryption and
      // no SQLite scrub. The next read after the hold migrates the legacy plaintext headers.
      // `migrate:false` asks for the projection regardless: a call a hold stopped refreshes with
      // it, since the hold may be over by then and that call must not write.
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
        // Desktop's failed refresh clears both ordinary and subscription providers.
        setCustomProviders([]);
        log.warn('failed to load custom providers; cleared current owner catalog snapshot', { err: String(err) });
      }
      throw err;
    }
  };
  const cache = createCatalogCache(() => { check(); return options.profileDir; });
  const cancelLogins = async () => {
    claudeNative.cancelClaudeCliLogin();
    oauth.stopGenericOAuth();
    grok.resetGrokOAuthMemoryCache();
    await codexAccounts.close();
  };
  const readHeaders = (id: string, agent: string) => {
    const value = readStrict(customProviderHeaderStorageKey(storedCustomProviderId(id), agent));
    return value === null ? null : parseCustomProviderHeaders(value);
  };
  const api = {
    list, readKey, readHeaders, oauth, grok, builtinStore, mutationSecrets, customProviderHeaders: headers,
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
          options.credentials.write(key(providerSecretStorageKey(id)), value, assertCommit);
        },
        remove(id, assertCommit) {
          options.credentials.remove(key(providerSecretStorageKey(id)), assertCommit);
        },
      };
    },
    // Browser recipes whose renewal rotates the refresh token are not read while held (held-credentials.ts).
    recipeSecretIo: holdRecipeSecrets(oauthStorage, () => options.isProfileHeld?.() === true), codexAccounts, claudeNative, cancelLogins,
    async publicViewsReadOnly(gatewayConnected = false) {
      return api.publicViews(gatewayConnected, { readOnly: true });
    },
    async close() {
      closed = true;
      await cancelLogins();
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
      setActiveCatalog(result.catalog, { authorityCatalog: result.authorityCatalog,
        capabilityEvidence: result.capabilityEvidence, unverifiedXdMediaKinds: result.unverifiedXdMediaKinds });
      await list();
    },
    async publicViews(gatewayConnected = false, viewOptions: { readOnly?: boolean } = {}) {
      // A full view reads as the read-only one while a desktop holds the profile, decided at each read:
      // a hold can begin while the view is being built (a model-group refresh started before it).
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
      const service = createProviderService({
        getCatalog: getActiveCatalog,
        getProviderConnectionIcons: readProviderConnectionIcons,
        getProviderPresentation: readProviderPresentation,
        getModelAccess: readModelDisableOverrides,
        connection: {
          xd: () => gatewayConnected,
          anthropic: () => safeRead('anthropic', () => (readOnly() ? hasClaudeNativeLoginReadOnly() : hasClaudeNativeLogin()), false),
          openai: () => safeReadAsync('openai', async () => {
            const state = await readCodexLocalAuthState(path.join(options.profileDir, 'codex-home'));
            const bound = isNativeProviderAuthBound('openai', { repair: !readOnly() });
            return bound && state.authenticated && state.authSource === 'oauth';
          }, false),
          xai: () => safeRead('xai', hasGrokLogin, false),
        },
        customApiKeyConnected: provider => safeRead('custom provider', () => hasCustomProviderCredential(provider, readKey), false),
        genericOAuthConnected: id => safeRead('generic OAuth', () => oauth.hasGenericOAuthLogin(storedCustomProviderId(id)), false),
        codexAccountConnected: id => safeRead('Codex account', () => codexAccounts.codexAccountState(id).authenticated, false),
        subscriptionAccountConnected: id => safeRead('subscription account', () => getActiveCatalog().providers.find(p => p.id === id)?.auth.native === 'xai'
          && hasGrokLogin(id), false),
        builtinApiKeyConnected: id => safeRead('built-in key', () => isBuiltinApiKeyProviderId(id) && Boolean(builtinStore.get(id)?.trim()), false),
      });
      const views = await service.listProviders({ allowSideEffects: false }); check();
      return views.map(provider => {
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
  setOAuthTokenReader(id => {
    check();
    const provider = getActiveCatalog().providers.find(p => p.id === id);
    return oauth.readGenericOAuthAccessToken(provider?.source === 'user' ? storedCustomProviderId(id) : id, provider?.auth.oauth);
  });
  const readXaiToken = createXaiProviderTokenReader(grok);
  setProviderOAuthTokenReader(async (id, _agent, request) => {
    check();
    if (!isXaiSubscriptionProviderId(id)) return null;
    const value = await readXaiToken(request, id); check(); return value;
  });
  setProviderViewsReader(() => api.publicViews(options.gatewayConnected?.() ?? false));
  return api;
}
