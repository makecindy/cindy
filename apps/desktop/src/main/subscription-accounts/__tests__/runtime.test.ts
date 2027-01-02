import { localizeSubscriptionSelectionError } from '@cindy/maker-shared/subscription-selection';
import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type {
  SubscriptionAccountCommand,
  SubscriptionPoolConfig,
  SubscriptionProvider,
} from '../../../shared/subscriptionAccounts.js';
import { modelGroupCandidateKey, type ModelGroupRoute } from '../../../shared/modelGroups.js';
import { parseSubscriptionSessionAccountView } from '../../../shared/subscriptionAccounts.js';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../../shared/interruptedTurn.js';
import { parseClaudeOAuthUsageResponse } from '../../../shared/claudeSubscriptionUsage.js';
import {
  NATIVE_SUBSCRIPTION_ACCOUNT,
  PiAgent,
  resolveAgentCredentialMode,
  Session,
  AgentStartupStoppedError,
  TurnDispatchRejectedError,
  AgentStartupCleanupPendingError,
  AgentNotAuthenticatedError,
  type AgentEvent,
  type BaseAgent,
  type AgentSessionHandle,
  type StartSessionOptions,
  type ForkSdkSessionOptions,
  type LocalModelRefreshPhaseSource,
  type Logger,
  type SendOptions,
} from '@cindy/maker-core';
import { classifyScheduleFailureReason, localizeScheduleSubscriptionError } from '@cindy/maker-shared/schedule-model';
import { executeGlobalTidyPrompt } from '../../maker-ipc/memoryTidyTurnCore.js';
import { createCodexModelBackfillCoordinator } from '../../maker-host/codex-model-backfill.js';
import * as modelGroupBindings from '../../model-groups/sessionBindings.js';
import { refreshBuiltinProviderModels } from '../../maker-host/provider-model-refresh.js';
import { createReadinessStageTimings } from '../../maker-host/readiness-stage-timings.js';
const h = vi.hoisted(() => ({
  afterPoolWrite: undefined as (() => void) | undefined,
  captureTunnelHttp: undefined as ((http: TunnelHandlers['http']) => void) | undefined,
  owner: 'owner-a:1',
  codexHome: '/existing-cindy/codex-home',
  defaultAccountDir: undefined as string | undefined,
  pools: {} as Partial<Record<SubscriptionProvider, SubscriptionPoolConfig>>,
  bindings: new Map<string, { providerId: SubscriptionProvider; accountId: string; via?: string }>(),
  read: vi.fn(),
  codexUsageError: '',
  rpc: vi.fn(),
  tokens: vi.fn(),
  accountWarn: vi.fn<Logger['warn']>(),
  usage: vi.fn(),
  modelCacheRead: vi.fn(),
  savedModelFiles: new Map<string, string>(),
  ownerBoundaryPending: false,
  onSnapshotStage: undefined as (() => void) | undefined,
  rejectSnapshotRename: false,
  directoryEntries: vi.fn(),
  login: vi.fn(),
  tokenCreate: vi.fn(),
  tokenRemove: vi.fn(),
  bound: true,
  shared: true,
  legacyRead: vi.fn(),
  legacyLogin: vi.fn(),
  importedRead: vi.fn(),
  importedLogin: vi.fn(),
  accountAllowed: vi.fn(),
  routeAllowed: vi.fn(),
  setLegacyPaused: vi.fn(),
  remote: vi.fn(),
  cooling: {} as Record<string, Record<string, Record<string, number>>>,
  writeCooling: vi.fn<(cooling: Record<string, Record<string, Record<string, number>>>) => Promise<undefined>>(async () => undefined),
  clearCooling: vi.fn<(provider: string, accountId: string, scopes?: readonly string[]) => Promise<undefined>>(async () => undefined),
  placement: {} as Record<string, string>,
  created: {} as Record<string, { kind: 'openai' | 'anthropic'; name: string; account: string }>,
  strategies: {} as Record<string, string>,
  accountNames: {} as Record<string, string>,
  accountNameWriteFails: false,
  apiMembers: [] as import('../apiKeyMembers.js').ApiKeyPoolMember[],
  apiKeyMembersDir: undefined as string | undefined,
  apiAllowed: true,
  apiAutoSwitch: true,
  realApiHealth: false,
  apiHealth: {} as Record<string, unknown>,
  copyOverrides: vi.fn(),
  storedUsage: new Map<string, object | null>(),
  mkdir: vi.fn(),
  hardenCredentialDir: vi.fn(async () => {}),
}));
vi.mock(import('../../maker-host/logger-adapter.js'), async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    desktopMakerLogger: {
      ...actual.desktopMakerLogger,
      child: (scope: string) => {
        const logger = actual.desktopMakerLogger.child(scope);
        if (scope !== 'subscription-accounts') return logger;
        return { ...logger, warn: (...args: Parameters<Logger['warn']>) => {
          h.accountWarn(...args);
          logger.warn(...args);
        } };
      },
    },
  };
});
vi.mock('../placement.js', () => {
  type Kind = 'openai' | 'anthropic';
  const owner = (kind: string, id: string) => h.apiMembers.find(member => member.id === id)?.providerId
    ?? h.placement[`${kind}:${id}`] ?? kind;
  const legacyAccount = (providerId: string) => h.pools.openai?.legacyCodexAccounts?.[providerId];
  const providerAccounts = <T extends { id: string }>(kind: string, accounts: readonly T[], providerId = kind) =>
    accounts.filter((a) => owner(kind, a.id) === providerId);
  const resolveSubscriptionPoolProvider = (providerId: string | null | undefined) => {
    if (providerId === 'openai' || providerId === 'anthropic') return { kind: providerId as Kind, providerId, ownAccount: 'default' };
    const api = h.apiMembers.find(member => member.connectionId === providerId);
    if (api) return { kind: 'openai' as const, providerId: api.connectionId, ownAccount: api.id, apiKey: true as const };
    const created = providerId ? h.created[providerId] : undefined;
    if (providerId && created) return { kind: created.kind, providerId, ownAccount: created.account, created: true as const };
    const legacy = providerId ? legacyAccount(providerId) : undefined;
    return providerId && legacy ? { kind: 'openai' as const, providerId, ownAccount: legacy } : null;
  };
  const pinnedOwnAccount = (ref: { kind: Kind; providerId: string; ownAccount?: string; apiKey?: true }) =>
    ref.apiKey ? (owner('openai', ref.ownAccount!) === ref.providerId ? undefined : ref.ownAccount)
      : ref.ownAccount && providerAccounts(ref.kind, h.pools[ref.kind]?.accounts ?? [], ref.providerId).length === 0
      && h.pools[ref.kind]?.accounts.some((a) => a.id === ref.ownAccount)
      ? ref.ownAccount : undefined;
  const place = (kind: string, accountId: string, providerId: string) => {
    h.placement[`${kind}:${accountId}`] = providerId;
  };
  return {
    accountProviderId: owner,
    providerAccounts,
    accountSiblings: <T extends { id: string }>(kind: string, accounts: readonly T[], accountId: string) =>
      accounts.filter((a) => owner(kind, a.id) === owner(kind, accountId)),
    readMergedLegacyCodexAccountId: (providerId: string) => {
      const accountId = legacyAccount(providerId);
      return accountId && owner('openai', accountId) !== providerId ? accountId : undefined;
    },
    resolveSubscriptionPoolProvider,
    pinnedOwnAccount,
    readMergedProviderAccount: (providerId: string) => {
      const ref = resolveSubscriptionPoolProvider(providerId);
      return ref ? pinnedOwnAccount(ref) : undefined;
    },
    accountOwnProvider: (kind: string, accountId: string) => {
      const created = Object.entries(h.created).find(([, entry]) => entry.kind === kind && entry.account === accountId);
      if (created) return created[0];
      if (accountId === 'default') return kind;
      const legacy = Object.entries(h.pools.openai?.legacyCodexAccounts ?? {}).find(([, id]) => id === accountId);
      return kind === 'openai' ? legacy?.[0] : undefined;
    },
    placeSubscriptionAccount: async (kind: string, accountId: string | readonly string[], providerId: string) => {
      for (const id of typeof accountId === 'string' ? [accountId] : accountId) place(kind, id, providerId);
    },
    discardUnusedSubscriptionAccountPlacement: async (kind: string, id: string) => {
      delete h.placement[`${kind}:${id}`];
      delete h.accountNames[`${kind}:${id}`];
    },
    createSubscriptionProvider: async (kind: Kind, accountId: string, name: string, createId: () => string, prepare?: (id: string) => void, additionalAccountIds: readonly string[] = []) => {
      const providerId = `${kind}-sub-${createId()}`;
      prepare?.(providerId);
      h.created[providerId] = { kind, name, account: accountId };
      place(kind, accountId, providerId);
      for (const id of additionalAccountIds) place(kind, id, providerId);
      return providerId;
    },
    deleteCreatedSubscriptionProvider: async (providerId: string) => {
      delete h.created[providerId];
      for (const [key, id] of Object.entries(h.placement)) {
        if (id === providerId) {
          delete h.placement[key];
          delete h.accountNames[key];
        }
      }
    },
    renameCreatedSubscriptionProvider: async (providerId: string, name: string, options?: { onlyIfGenerated?: boolean; identities?: readonly (string | undefined)[] }) => {
      const current = h.created[providerId];
      if (!current) return;
      if (options?.onlyIfGenerated) {
        const { isGeneratedSubscriptionProviderName } = await import('../../../shared/subscriptionProviderName.js');
        if (!isGeneratedSubscriptionProviderName(current.name, options.identities)) return;
      }
      h.created[providerId] = { ...current, name };
    },
    readSubscriptionAccountName: (kind: string, accountId: string) => h.accountNames[`${kind}:${accountId}`],
    writeSubscriptionAccountName: async (kind: string, accountIds: readonly string[], label: string | null) => {
      if (h.accountNameWriteFails) throw new Error('placement write unavailable');
      for (const id of accountIds) {
        const key = `${kind}:${id}`;
        if (label === null) delete h.accountNames[key];
        else h.accountNames[key] = label.trim();
      }
    },
    readProviderStrategy: (providerId: string) => h.strategies[providerId],
    writeProviderStrategy: async (providerId: string, strategy: string) => { h.strategies[providerId] = strategy; },
  };
});
vi.mock('../apiKeyMembers.js', async importOriginal => ({
  ...await importOriginal<typeof import('../apiKeyMembers.js')>(),
  apiKeyMemberForConnection: (id: string) => h.apiMembers.find(member => member.connectionId === id),
  apiKeyPoolMember: (id: string) => h.apiMembers.find(member => member.id === id),
  apiKeyPoolMembers: (provider: string) => h.apiMembers.filter(member => member.providerId === provider),
  hasApiKeyPoolWithMultipleMembers: () => h.apiMembers.some((member, index) =>
    h.apiMembers.slice(index + 1).some(other => other.providerId === member.providerId)),
  apiKeyPoolAllowsAutoSwitch: () => h.apiAutoSwitch,
  poolDispatchOrder: (_provider: string, accounts: { id: string }[]) => h.apiMembers.length
    ? [...accounts].sort((a, b) => Number(h.apiMembers.some(member => member.id === b.id))
      - Number(h.apiMembers.some(member => member.id === a.id))) : accounts,
}));
vi.mock('../../maker-host/override-settings-file.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../maker-host/override-settings-file.js')>();
  return {
    ...actual,
    createOverrideSettingsFile: <T>(options: Parameters<typeof actual.createOverrideSettingsFile<T>>[0]) => {
      if (options.label !== 'openai-account-health') return actual.createOverrideSettingsFile(options);
      const read = () => options.normalize(h.apiHealth);
      return {
        read, invalidateIfChanged() {},
        async updateAtomic(update: (state: { value: T }) => Partial<T> | null) {
          const patch = update({ value: read() });
          if (patch) h.apiHealth = { ...h.apiHealth, ...patch };
          return read();
        },
      };
    },
  };
});
vi.mock('../../provider-group/localOpenAiAccounts.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../provider-group/localOpenAiAccounts.js')>();
  return {
    ...actual,
    hasOpenAiGroupApiModel: (...args: Parameters<typeof actual.hasOpenAiGroupApiModel>) =>
      h.realApiHealth ? actual.hasOpenAiGroupApiModel(...args) : args[1] === 'gpt-6',
    isLocalOpenAiGroupAccountUsable: (...args: Parameters<typeof actual.isLocalOpenAiGroupAccountUsable>) =>
      h.realApiHealth ? actual.isLocalOpenAiGroupAccountUsable(...args) : h.apiAllowed,
    isOpenAiGroupAccountUnavailable: (...args: Parameters<typeof actual.isOpenAiGroupAccountUnavailable>) =>
      h.realApiHealth ? actual.isOpenAiGroupAccountUnavailable(...args) : !h.apiAllowed,
    openAiGroupAccountResult: (...args: Parameters<typeof actual.openAiGroupAccountResult>) =>
      h.realApiHealth ? actual.openAiGroupAccountResult(...args) : { checks: [] },
    captureOpenAiGroupApiResponse: (...args: Parameters<typeof actual.captureOpenAiGroupApiResponse>) =>
      h.realApiHealth ? actual.captureOpenAiGroupApiResponse(...args) : undefined,
    settleOpenAiGroupAccountHealth: (...args: Parameters<typeof actual.settleOpenAiGroupAccountHealth>) =>
      h.realApiHealth ? actual.settleOpenAiGroupAccountHealth(...args) : Promise.resolve(),
  };
});
vi.mock('../../provider-group/coolingStore.js', () => ({
  readProviderGroupCooling: () => ({}),
  writeProviderGroupCooling: async () => undefined,
  readSubscriptionAccountCooling: () => h.cooling,
  writeSubscriptionAccountCooling: h.writeCooling,
  clearSubscriptionAccountCooling: h.clearCooling,
}));
vi.mock('../../device-link/index.js', () => ({ remoteBackgroundInvoke: h.remote, getSelfDeviceId: () => null }));
vi.mock('../../device-link/crossProcessLock.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../device-link/crossProcessLock.js')>();
  return {
    ...actual,
    withCrossProcessLock: async <T>(...args: Parameters<typeof actual.withCrossProcessLock<T>>) => {
      const [lockPath, options, task] = args;
      if (!h.apiKeyMembersDir || lockPath !== path.join(h.apiKeyMembersDir, 'subscription-api-key-members.json.lock')) {
        return actual.withCrossProcessLock<T>(...args);
      }
      options.beforeAttempt?.();
      return task({ held: true });
    },
  };
});
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) =>
    parts[0] === 'subscription-api-key-members.json' && h.apiKeyMembersDir
      ? path.join(h.apiKeyMembersDir, ...parts) : [h.owner, ...parts].join('/'),
  activeOwnerScopeKey: () => h.owner,
  getActiveAppSession: () => ({ dataOwnerId: h.owner }),
  getDataOwnerLifetime: () => 1,
  isAppSessionBoundaryPending: () => h.ownerBoundaryPending,
}));
vi.mock('../../maker-host/nativeProviderAuthBinding.js', () => ({
  bindNativeProviderAuth: vi.fn(() => { h.bound = true; h.shared = true; }),
  isNativeProviderAuthBound: () => h.bound,
  isNativeProviderAuthSharedSystemCredential: () => h.bound && h.shared,
}));
vi.mock('../nativeCli.js', () => ({
  readNativeAccount: h.read,
  readExistingLogin: async () => {
    const { identity, accountKey } = await h.read();
    return { login: { identity, accountKey } };
  },
  codexAccountRpc: h.rpc,
  readNativeCodexTokens: h.tokens,
  readNativeAccountUsage: h.usage,
  loginNativeAccount: h.login,
  createNativeLongLivedToken: h.tokenCreate,
  removeNativeLongLivedToken: h.tokenRemove,
  readLegacyCodexAccount: h.legacyRead,
  loginLegacyCodexAccount: h.legacyLogin,
  readLegacyCodexProviderAccount: h.importedRead,
  loginLegacyCodexProviderAccount: h.importedLogin,
}));
vi.mock('../../maker-host/codex-home-path.js', () => ({
  getCodexHome: () => h.codexHome,
}));
vi.mock('../../maker-host/model-disable-store.js', () => ({ copyProviderDisableOverrides: h.copyOverrides, readModelDisableOverrides: () => ({}) }));
vi.mock('../../usage/accountUsageStorage.js', () => ({
  readStoredAccountUsage: async (kind: string, id: string) => structuredClone(h.storedUsage.get(`${kind}:${id}`) ?? null),
  writeStoredAccountUsage: async (kind: string, id: string, value: object | null, current = () => true) => {
    if (current()) h.storedUsage.set(`${kind}:${id}`, structuredClone(value));
  },
}));
vi.mock('node:fs/promises', () => ({
  mkdir: h.mkdir,
  readFile: async (file: string) => {
    if (!file.includes('/model-discovery/')) return h.modelCacheRead(file, 'utf8');
    const saved = h.savedModelFiles.get(file);
    if (saved === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return saved;
  },
  readdir: h.directoryEntries,
  writeFile: async (file: string, body: string) => {
    h.savedModelFiles.set(file, body);
    h.onSnapshotStage?.();
  },
  rename: async (source: string, destination: string) => {
    if (h.rejectSnapshotRename) throw Object.assign(new Error('locked snapshot'), { code: 'EACCES' });
    const staged = h.savedModelFiles.get(source);
    if (staged === undefined) throw new Error('missing staged snapshot');
    h.savedModelFiles.set(destination, staged);
    h.savedModelFiles.delete(source);
  },
  rm: async (file: string) => { h.savedModelFiles.delete(file); },
  default: { mkdir: vi.fn(async () => undefined), rmdir: vi.fn(async () => undefined), writeFile: vi.fn(), rename: vi.fn(), rm: vi.fn(), readdir: h.directoryEntries,
    readFile: h.modelCacheRead, stat: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } },
}));
vi.mock('../../remote-agent/host/tunnel.js', () => ({ createRunTunnel: async (handlers: TunnelHandlers) => {
  h.captureTunnelHttp?.(handlers.http);
  return { baseUrl: 'http://tunnel.invalid', token: 'synthetic-token', close: async () => {} };
} }));
vi.mock('../legacyAccountAccess.js', () => ({
  legacyCodexAccountCanRun: h.accountAllowed,
  openAiRouteAllowsModel: h.routeAllowed,
  subscriptionRouteAllowsModel: (provider: string, model: string, options: unknown) => h.routeAllowed(model, options, provider),
  setLegacyCodexAccountPaused: h.setLegacyPaused,
}));
vi.mock('../../security/localCredentialDirProtection.js', () => ({
  hardenLocalCredentialDirectory: h.hardenCredentialDir,
}));
vi.mock('../store.js', () => ({
  readPool: (p: SubscriptionProvider) => h.pools[p] ?? null,
  readLegacyCodexAccountId: (id: string) => h.pools.openai?.legacyCodexAccounts?.[id],
  readLegacyCodexProviderId: (account: string) => Object.entries(h.pools.openai?.legacyCodexAccounts ?? {})
    .find(([, id]) => id === account)?.[0],
  defaultPool: () => ({
    strategy: 'expiring',
    accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
  }),
  accountDirectory: (p: string, id: string) =>
    h.pools[p as SubscriptionProvider]?.accounts.find((entry) => entry.id === id)?.linkedLogin?.directory
      ?? (p === 'openai' && id === 'default' && h.defaultAccountDir ? h.defaultAccountDir : [p, id].join('/')),
  accountOwnerPrefix: () => h.owner.replaceAll(':', '-'),
  readAccountBinding: (key: string) => h.bindings.get(key),
  readProviderBoundAccountIds: (kind: string, providerId: string) => new Set([...h.bindings.values()]
    .filter(binding => binding.providerId === kind && (binding.via ?? kind) === providerId).map(binding => binding.accountId)),
  readBoundSubscriptionAccountIds: (kind: string) => new Set([...h.bindings.values()]
    .filter(binding => binding.providerId === kind).map(binding => binding.accountId)),
  replaceTaskAccountBinding: async (sessionId: string, target: { providerId: SubscriptionProvider; accountId: string; via?: string } | undefined,
    assertCurrent: () => void) => {
    assertCurrent();
    const key = `task:${sessionId}`;
    const old = h.bindings.get(key);
    if (target) h.bindings.set(key, target);
    else h.bindings.delete(key);
    return async () => {
      assertCurrent();
      if (old) h.bindings.set(key, old);
      else h.bindings.delete(key);
    };
  },
  writeAccountBindings: async (
    keys: string[],
    providerId: SubscriptionProvider,
    accountId: string,
    via?: string,
    assertCurrent?: () => void,
  ) => {
    assertCurrent?.();
    for (const key of keys) h.bindings.set(key, { providerId, accountId, ...(via && via !== providerId ? { via } : {}) });
  },
  updatePool: async (
    p: SubscriptionProvider,
    edit: (value: SubscriptionPoolConfig) => SubscriptionPoolConfig,
  ) => {
    h.pools[p] = edit(
      h.pools[p] ?? {
        strategy: 'expiring',
        accounts: [{ id: 'default', paused: false, limit: 4, weight: 1 }],
      },
    );
    h.afterPoolWrite?.();
  },
}));
import {
  SUBSCRIPTION_ACCOUNTS_FULL_ERROR,
  resetRoutedTaskSubscriptionAccount,
  validateRoutedSubscriptionAccount,
  acquireSubscriptionAccount,
  codexSubscriptionAccountForHistoryHome,
  codexPoolResetAccountGone,
  codexResetProviderIdForAccount,
  hasUnavailableSubscriptionPoolAccount,
  isSubscriptionPoolAccountCooling,
  readSubscriptionPoolAccountCoolingScopes,
  isSubscriptionPoolReadUnreachable,
  needsSubscriptionAccountHandoff as probeSubscriptionAccountHandoff,
  readSubscriptionPool,
  readSubscriptionPoolInBackground,
  readSubscriptionUsage,
  refreshSubscriptionPool,
  refreshCodexSourceModels,
  refreshSubscriptionPoolCodexModels,
  refreshSubscriptionPoolClaudeModels,
  readSubscriptionPoolClaudeModels,
  setSubscriptionPoolClaudeModelProbe,
  onSubscriptionPoolCodexModelsChanged,
  onSubscriptionPoolClaudeModelsChanged,
  onSubscriptionAccountsChanged,
  readSubscriptionPoolCodexModels,
  resetDefaultSubscriptionCodexDiscovery,
  resetDefaultSubscriptionClaudeDiscovery,
  readSubscriptionAccountBlocked,
  disconnectSubscriptionPool,
  readSubscriptionPoolUsage,
  readSubscriptionPoolResetAt,
  readSubscriptionPoolModelAvailability,
  readSubscriptionPoolModelQuotaAvailability,
  readSubscriptionPoolScheduling,
  readSubscriptionAccountCreditsAvailable,
  readLegacySubscriptionPoolUsage,
  readSubscriptionSessionUsage,
  readSubscriptionTaskUsage,
  readBoundSubscriptionBelowReserve,
  readBoundSubscriptionReserveHold,
  readLegacySubscriptionBelowReserve,
  readSubscriptionAccountReserveHold,
  readSubscriptionSessionAccount,
  canSwitchHostedSubscriptionAccount,
  readSubscriptionPoolAccountUsages,
  runSubscriptionAccountCommand,
  hasConnectedSubscriptionPool,
  hasCreatedOpenAiImageAuth,
  lastConfirmedSubscriptionModelsAt,
  listSubscriptionPoolSources,
  subscriptionProviderAccountKeys,
  observeSubscriptionAccountUsage,
  pooledCodexResetTarget,
  refreshCodexSubscriptionAccountAfterReset,
  hasRestoredPooledCodexQuota,
  retryUnreachableSubscriptionAccounts,
} from '../runtime.js';
import { AccountServiceUnreachableError, CodexAccountReadRefusedError, CodexAccountReadClosedError, currentCodexAccountReadRetryIdentity, runCodexAccountReadRetry } from '../accountServiceError.js';
import { installSleepAware } from '../../sleepAware.js';
import { codexAccountDisplayKey } from '../../maker-host/codex-auth-identity.js';
import { createCodexRateLimitResetService } from '../../usage/codexRateLimitReset.js';
import { CodexResetAutoUse, DEFAULT_CODEX_RESET_AUTO_USE } from '../../usage/codexResetAutoUse.js';
import { providerGroupMemberUsageState, providerGroupCodexUsageFromReads, providerGroupUsageSnapshot } from '../../provider-group/usage.js';
import { readLegacySubscriptionQuota } from '../legacyQuota.js';
import { withSubscriptionAccounts } from '../agent.js';
import { getSessionSubscriptionAccount, getSessionSubscriptionAccountSignal, registerSessionSubscriptionAccount, poolFailuresAfterOutput, isLocalAccountPoolTurn, readPoolSessionExecution } from '../session.js';
import { createModelGroupResolver } from '../../model-groups/resolver.js';
import { applyRuntimeSetModelChange } from '../../maker-ipc/runtimeSetModel.js';
import { clearSessionProvider, getSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { setCustomProviderKeyReader } from '../../maker-host/provider-route.js';
import { prepareSubscriptionAccountForSend } from '../prepareSend.js';
import { createSubscriptionModelRediscovery } from '../../maker-ipc/providerModelRefreshCore.js';
import { captureCodexSourceReselection, recordCodexSourceReselection } from '../codexSourceReselection.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as localDbSchema from '../../localDb/schema.js';
import { createSessionModelChoiceStore } from '../../localDb/sessionModelChoice.js';
import { getActiveCatalog, getActiveCatalogWithClaudeModels, getActiveCatalogWithCodexModels, setActiveCatalog, setCustomProviders, setSubscriptionPoolProviders } from '../../maker-host/active-catalog.js';
import { projectSubscriptionPoolCatalog } from '../../maker-host/subscriptionPoolCatalog.js';
import { projectDesktopSubscriptionPoolCatalog } from '../../maker-host/subscriptionPoolCatalog.desktop.js';
import { createOneShotCandidates, type OneShotCandidatesPorts } from '../../utility-model/oneShotCandidatesCore.js';
import { createAuxiliaryModelRouteHealth } from '../../utility-model/auxiliaryModelRouteHealthCore.js';
import { createAuxiliaryModelHealthService } from '../../utility-model/auxiliaryModelHealthServiceCore.js';
import { hasAuxiliaryRoutingCredential } from '../../utility-model/oneshotProviderUsability.js';
import { buildPiSubscriptionNativeProviders } from '../../maker-host/piNativeProvidersCore.js';
import { refreshCatalogDerivedModels } from '../../maker-host/catalog-to-descriptors.js';
import type { SessionRowSnapshot } from '../../localDb/sessionDispatchSnapshot.js';
import { canSwitchSubscriptionAccount, captureLocalAccountSwitchGuard, isLocalSubscriptionMultiAccountTurn, prepareSubscriptionAccountFailover, readSubscriptionAccountSwitch } from '../failover.js';
import { UsageLimitAutoResume, USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS, USAGE_LIMIT_RESUME_BUFFER_MS } from '../../maker-ipc/usageLimitAutoResume.js';
import { resolveSessionUsageReset } from '../../maker-ipc/sessionUsageReset.js';
import { createProviderGroupDirectory } from '../../provider-group/directory.js';
import { createProviderGroupRouter, PROVIDER_GROUP_DEFAULT_COOLDOWN_MS, type ProviderGroupPersistedCooling } from '../../provider-group/router.js';
import { createAutomaticContinueEligibility } from '../../maker-ipc/automaticContinueEligibility.js';
import { createOrcaInterAgentDispatcher } from '../../maker-ipc/orcaInterAgentDispatcher.js';
import { createOrcaTeamService, rebaseRestoredWorkerTerminal, type OrcaTeamServiceDeps, type OrcaWorkerRecordSnapshot, type WorkerTerminalTurnParams } from '../../maker-ipc/orcaTeamService.js';
import { createProviderGroupHeldWorkerTerminals } from '../../provider-group/heldWorkerTerminals.js';
import { createProviderGroupHeldRecovery } from '../../provider-group/heldTurnErrors.js';
import { createProviderGroupService, type ProviderGroupSessionRow } from '../../provider-group/service.js';
import { createBotModelRouteReconciler } from '../../maker-ipc/botModelRouteReconciler.js';
import { normalizeLocalProviderGroupConfig } from '../../../shared/providerGroup.js';
import type { ProviderGroupBinding } from '../../provider-group/bindings.js';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import { normalizeProviderGroupConfig } from '../../../shared/providerGroup.js';
import type { LiziMcpSessionContext } from '@cindy/mcps';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import type { CodexHttpBridge } from '../../mcp-integrations/codexHttpBridge.desktop.js';
import { buildCcRemoteHttpMcpServers } from '../../maker-host/cc-remote-mcp.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import type { TunnelHandlers } from '../../remote-agent/host/tunnel.js';
import { createRemoteAgentHost, GROUP_SWITCH_TOKEN_TTL_MS } from '../../remote-agent/host/runHost.js';
import { RemoteAgentPoller, RemoteAgentRunClient, remoteAgentInvoker } from '../../remote-agent/controller/runClient.js';
import { probeSharedReconnectQuota, startRemoteAgentSession, takeGroupSwitchState } from '../../remote-agent/controller/startRemote.js';
import { RemoteExecutor } from '../../remote-agent/executor/executor.js';
import { discardHeldCommands, getHeldCommands } from '../../remote-agent/controller/sharedBackgroundHandoff.js';
import { createInputEnqueueHarness } from '../../maker-ipc/__tests__/inputEnqueueHarness.js';
import { hasSendToSessionLock, sendToSessionLocks, trackSendToSessionLockRun,
  waitForSendToSessionLock, withSendToSessionLock } from '../../maker-ipc/sendToSessionLock.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import type { IpcHandler } from '../../maker-ipc/ipcHandlerRegistry.js';
import { registerMakerSessionSendHandler } from '../../maker-ipc/sessionSendHandler.js';
import { registerStopSessionBackgroundTasksHandler } from '../../maker-ipc/stopSessionBackgroundTasksHandler.js';
import { registerSharedAccountStopAll, sharedAccountHandoffProbe, sharedAccountRegisterWiring, sharedAccountSendTransaction, sharedAccountSessionTool, writeSharedAccountBoundary } from '../../remote-agent/__tests__/poolHarness.js';
import type { MessageWriteBody, MessageWriteOptions } from '../../localDb/messageWrite.js';
import { createContextOverflowRollover } from '../../maker-ipc/contextOverflowRollover.js';
import { acceptSessionRuntimeMutation, applySessionRuntimeOverrideForStart, clearAllSessionRuntimeControlStates, clearSessionRuntimeControlState, recordSessionRuntimeRouteChange } from '../../maker-ipc/sessionRuntimeControl.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator.js';
import { runModelGroupBeforeSend } from '../../model-groups/applyTurnRouting.js';
import { buildOrcaQueueDispatchNote } from '../../maker-ipc/orcaQueueNote.js';
import { NETWORK_RECOVERY_AUTO_RESUME_REASON, USAGE_LIMIT_RESET_AUTO_RESUME_REASON } from '../../../shared/agentInputQueue.js';
import { mixedPoolRecoveryDisposition, providerGroupSwitchCause } from '../../provider-group/failurePolicy.js';
import { DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT, DeviceLinkClient, PROTOCOL_VERSION, REMOTE_AGENT_INVOKE_TIMEOUT_MS, providerShareGuestPeer, providerShareHostPeer, type InvokePayload, type Envelope } from '@cindy/device-link';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRelayFixture } from '../../../../../../scripts/device-link/relayFixture.js';
import { createClient } from '../../../../../../scripts/device-link/relayClientFixture.js';
import type { RemoteAgentOpenPayload } from '../../remote-agent/wire.js';
import { createProviderGroupGuestSwitch } from '../../provider-group/guestSwitch.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  registerMakerSessionAgentSwitchHandler,
  relocateForFreshStart,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../../maker-ipc/sessionAgentSwitchHandler.js';
import { composeForkOriginHandoff, createAgentHandoffPendingRegistry, extractPlainText, prependHandoffToUserMessage, type HandoffSourceMessage } from '../../maker-ipc/agentHandoff.js';
import { hostSessionIdFor } from '../../remote-agent/host/sessionIdentity.js';
import { readAccountBinding, readPool, readProviderBoundAccountIds } from '../store.js';
import { legacyApiKeyPoolBinding } from '../apiKeyMembers.js';
import { BUNDLED_CATALOG, buildUserProvider, type ProviderView } from '@cindy/model-providers';
import { accountProviderId, createSubscriptionProvider, readMergedProviderAccount, resolveSubscriptionPoolProvider } from '../placement.js';
import { createAccountCodexImageChannel, createCodexImageAuthAcquirer, setCodexImageAuthBinding } from '../../cindy-brain/codexImageAuthBinding.js';
import { createCodexImageChannel } from '../../cindy-brain/codexImageClient.js';
import { runLocalSharedImage } from '../../cindy-media/sharedImageFailure.js';
import { subscriptionPoolSources } from '../../menubar/collect.js';
import { codexCapacityAccountKey, getSubscriptionCapacityStore } from '../../usage/subscriptionCapacityQuota.js';
import { setAnthropicModelProbe, refreshAnthropicModelsFromProbe, syncAnthropicModelsWithClaudeLogin } from '../../maker-host/model-discovery/anthropic.js';
import { createClaudeNativeCli } from '../../maker-host/claude-native-cli.js';
import { CLAUDE_SETUP_TOKEN_337_SCREEN, CLAUDE_SETUP_TOKEN_FIXTURE_VALUE } from '../../maker-host/__tests__/claudeSetupToken337.fixture.js';
import { POOL_PARITY_MODELS, POOL_PARITY_SCENARIOS, normalizePoolParityScheduling, poolParityAccountId, poolParityCooling,
  poolParityIdentity, poolParityUsage, type PoolParityOutcome, type PoolParityScenario } from './poolSchedulingParity.js';
import { POOL_PARITY_GOLDEN } from './poolSchedulingParityGolden.js';
const account = (id: string) => ({ id, paused: false, limit: 1, weight: 1 });
let generation = 0;
beforeEach(() => {
  h.apiMembers = [];
  h.apiAllowed = true;
  h.apiAutoSwitch = true;
  h.realApiHealth = false;
  h.apiHealth = {};
  h.afterPoolWrite = undefined;
  h.owner = 'owner-a:' + ++generation;
  h.codexHome = '/existing-cindy/codex-home';
  h.defaultAccountDir = undefined;
  h.bound = true;
  h.shared = true;
  h.pools = { anthropic: { strategy: 'expiring', accounts: [account('default'), account('second')] } };
  h.bindings.clear();
  h.read.mockReset().mockResolvedValue({ authenticated: true, identity: 'account' });
  h.rpc.mockReset().mockImplementation(async (_directory: string, method: string) => method === 'model/list'
    ? { data: ['gpt-6', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-5.3-codex-spark', 'gpt-model',
      'special-model', 'model-a', 'model-b', 'shared-model', 'claude-model'].map(id => ({ id })), nextCursor: null }
    : undefined);
  h.tokens.mockReset().mockImplementation(async (directory: string) => ({
    chatgptAccountId: directory, canDispatch: () => true,
  }));
  h.usage.mockReset().mockResolvedValue({});
  h.savedModelFiles.clear();
  h.ownerBoundaryPending = false;
  h.onSnapshotStage = undefined;
  h.rejectSnapshotRename = false;
  h.modelCacheRead.mockReset().mockRejectedValue(new Error('no account cache'));
  h.directoryEntries.mockReset().mockResolvedValue([]);
  h.login.mockReset().mockResolvedValue(undefined);
  h.tokenCreate.mockReset().mockResolvedValue(undefined);
  h.tokenRemove.mockReset().mockResolvedValue(undefined);
  h.legacyRead.mockReset().mockResolvedValue({
    authenticated: true,
    identity: 'original@example.com',
    authSource: 'oauth',
  });
  h.legacyLogin.mockReset().mockResolvedValue(undefined);
  h.importedRead.mockReset().mockResolvedValue({ authenticated: true, identity: 'imported@example.test' });
  h.importedLogin.mockReset().mockResolvedValue(undefined);
  h.accountAllowed.mockReset().mockReturnValue(true);
  h.routeAllowed.mockReset().mockReturnValue(true);
  h.setLegacyPaused.mockReset();
  h.remote.mockReset();
  h.cooling = {};
  h.writeCooling.mockReset().mockResolvedValue(undefined);
  h.clearCooling.mockReset().mockResolvedValue(undefined);
  h.placement = {};
  h.created = {};
  h.strategies = {};
  h.accountNames = {};
  h.accountNameWriteFails = false;
  h.copyOverrides.mockReset();
  h.storedUsage.clear();
  h.mkdir.mockReset();
  h.hardenCredentialDir.mockReset().mockResolvedValue(undefined);
});

it.each(['paused', 'active', 'mixed', 'anthropic'])('keeps the saved pool order on refresh and dispatch (%s)', async scenario => {
  const providerId = scenario === 'anthropic' ? 'anthropic' : 'openai';
  const dir = mkdtempSync(path.join(tmpdir(), 'cindy-pool-order-'));
  h.apiKeyMembersDir = dir;
  const membership = await vi.importActual<typeof import('../apiKeyMembers.js')>('../apiKeyMembers.js');
  const order = vi.spyOn(await import('../apiKeyMembers.js'), 'poolDispatchOrder').mockImplementation(membership.poolDispatchOrder);
  try {
    h.read.mockResolvedValue({ authenticated: true });
    const paused = scenario === 'paused';
    h.pools[providerId] = { strategy: 'order', accounts: [account('default'), { ...account('second'), paused }] };
    if (providerId === 'anthropic') {
      h.usage.mockImplementation(async (_kind: string, dir: string) => ({ claudeUsage: {
        updatedAt: Date.now(), fiveHour: { utilization: dir.endsWith('second') ? 12 : 24,
          resetsAt: Date.now() / 1000 + 3600 }, sevenDay: null, scoped: [],
      } }));
    }
    if (scenario === 'mixed') {
      await membership.saveApiKeyPoolMembers('openai', [{ connectionId: 'fixture-key' }], () => {});
      h.apiMembers = membership.apiKeyPoolMembers('openai');
      setCustomProviderKeyReader(id => id === 'fixture-key' ? 'synthetic-key' : null);
    }
    const accountIds = [...h.apiMembers.map(member => member.id), 'second', 'default'];
    const result = await runSubscriptionAccountCommand({ action: 'reorder', providerId, accountIds });
    expect(result.accounts.map(a => a.id)).toEqual(accountIds);
    const refreshed = await refreshSubscriptionPool(providerId);
    expect(refreshed.accounts.map(a => a.id)).toEqual(accountIds);
    expect(refreshed.accounts[0].paused).toBe(paused);
    expect(listSubscriptionPoolSources(providerId)?.map(a => a.id)).toEqual(accountIds);
    if (providerId === 'anthropic') {
      expect((await readSubscriptionPoolUsage(providerId))?.claudeUsage?.fiveHour?.utilization).toBe(12);
    }
    const model = providerId === 'openai' ? 'gpt-6' : 'claude-model';
    for (const [index, accountId] of accountIds.entries()) {
      h.bindings.set('task:ordered', { providerId, accountId });
      expect(await readSubscriptionSessionAccount(providerId, { sessionId: 'ordered' }))
        .toMatchObject({ state: 'bound', account: { number: index + 1 } });
    }
    const expectedNative = paused ? 'default' : 'second';
    const native = await acquireSubscriptionAccount(providerId, model, []);
    native?.release();
    expect(native?.accountId).toBe(expectedNative);
    const combined = await acquireSubscriptionAccount(providerId, model, [], false, { includeApiKeys: true });
    combined?.release();
    expect(combined?.accountId).toBe(scenario === 'mixed' ? accountIds[0] : expectedNative);
  } finally {
    setCustomProviderKeyReader(() => null);
    order.mockRestore();
    h.apiKeyMembersDir = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
});

it('deletes a subscription provider without hiding the API key merged into it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cindy-pool-remove-'));
  h.apiKeyMembersDir = dir;
  const providerId = 'openai-sub-11111111';
  const membership = await vi.importActual<typeof import('../apiKeyMembers.js')>('../apiKeyMembers.js');
  try {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.created[providerId] = { kind: 'openai', name: 'Second', account: 'second' };
    h.placement['openai:second'] = providerId;
    await membership.saveApiKeyPoolMembers(providerId, [{ connectionId: 'fixture-key' }], () => {});
    h.apiMembers = membership.apiKeyPoolMembers(providerId);
    setCustomProviderKeyReader(id => id === 'fixture-key' ? 'synthetic-key' : null);
    h.pools.openai.accounts[1].paused = true;
    const lease = await acquireSubscriptionAccount(providerId, 'gpt-6', [], false, { includeApiKeys: true });
    expect(lease?.accountId).toBe(h.apiMembers[0].id);
    h.pools.openai.accounts[1].paused = false;
    const remove = () => runSubscriptionAccountCommand({ action: 'remove-provider', providerId });
    await expect(remove()).rejects.toThrow('Account is in use');
    expect(membership.apiKeyMemberForConnection('fixture-key')?.providerId).toBe(providerId);
    expect(h.pools.openai.accounts).toHaveLength(2);
    lease?.release();
    await remove();
    expect(membership.apiKeyMemberForConnection('fixture-key')?.providerId).toBe('fixture-key');
    expect(h.pools.openai.accounts.map(entry => entry.id)).toEqual(['default']);
    expect(h.created).toEqual({});
  } finally {
    setCustomProviderKeyReader(() => null);
    h.apiKeyMembersDir = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reserves one API key slot across local, paired and shared starts with live admission', async () => {
  const model = 'gpt-6';
  const connection = 'fixture-openai-key';
  h.pools.openai = { strategy: 'order', accounts: [account('default')] };
  h.apiMembers = [{ ...account('key-fixture'), limitSet: true, weight: 100, connectionId: connection, providerId: 'openai' }];
  setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
  const forwarded: StartSessionOptions[] = [];
  const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async (options: StartSessionOptions) => {
    forwarded.push(options);
    return { id: randomUUID(), close: async () => {}, send: async () => {} } as unknown as AgentSessionHandle;
  } } as unknown as BaseAgent);
  const start = (id: string, guest?: boolean) => agent.startSession({
    sessionId: id, providerId: 'openai', model,
    ...(guest === undefined ? {} : { deviceHosted: { guest, ...(guest ? {
      guestProvider: { providerId: 'openai', modelIds: [model], routeToken: 'synthetic-route' },
    } : {}) } }),
  } as StartSessionOptions);
  try {
    const local = await start('pool-local');
    const paired = await start('pool-paired', false);
    expect(forwarded.map(options => options.providerId)).toEqual([connection, 'openai']);
    expect(h.bindings.get('task:pool-local')?.accountId).toBe('key-fixture');
    expect(h.bindings.get('task:pool-paired')?.accountId).toBe('default');
    await local.close();
    const shared = await start('pool-shared', true);
    expect(forwarded.at(-1)?.providerId).toBe(connection);
    h.apiAllowed = false;
    await expect(shared.send({ type: 'user', content: 'fixture' })).rejects.toThrow('API key account is unavailable');
    await shared.close();
    await paired.close();
    const next = await start('pool-next', true);
    expect(forwarded.at(-1)?.providerId).toBe('openai');
    await next.close();
  } finally {
    setCustomProviderKeyReader(() => null);
  }
});

it.each(['billing', 'partial-output', 'rate-limit', 'subscription'] as const)(
  'records only the actual API member refusal before retry (%s)', async scenario => {
    const model = 'gpt-6';
    const connection = 'dialogue-health-key';
    const task = 'dialogue-health-task';
    const keyAccount = 'dialogue-key';
    const billing = scenario === 'billing' || scenario === 'partial-output';
    h.realApiHealth = true;
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.apiMembers = [{ ...account(keyAccount), connectionId: connection, providerId: 'openai' }];
    setCustomProviders([buildUserProvider({
      id: connection, name: 'Fixture API', auth: { method: 'apiKey' },
      runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses',
        models: [{ id: model, name: model }] } },
    })]);
    setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
    if (scenario === 'subscription') h.bindings.set('task:' + task, { providerId: 'openai', accountId: 'default' });
    const history: HandoffSourceMessage[] = [
      { role: 'user', content: 'Remember PINEAPPLE-42', createdAt: 1 },
      { role: 'assistant', content: 'Prior step completed', createdAt: 2 },
    ];
    const row: AgentSwitchSessionRow = { id: task, agentKind: 'codex', model, providerId: 'openai',
      status: 'active', remoteHostId: null, orcaRole: null, sdkSessionId: null, workingDir: '/work' };
    const starts: StartSessionOptions[] = [];
    const sent: Array<{ account: string; text: string }> = [];
    const events: AgentEvent[] = [];
    const terminal: AgentEvent = { type: 'error', source: 'codex', data: { isTerminal: true,
      ...(scenario === 'rate-limit'
        ? { errorStatus: 429, message: 'Too Many Requests', codexErrorInfo: 'rateLimitExceeded' }
        : { codexErrorInfo: 'usageLimitExceeded', message: 'Quota exceeded. Check your plan and billing details.' }),
    } };
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async (options: StartSessionOptions) => {
      starts.push(options);
      const first = starts.length === 1;
      const queue: AgentEvent[] = [];
      let wake: (() => void) | undefined;
      let closed = false;
      return { id: 'dialogue-native-' + starts.length, agentKind: 'codex', model,
        setInteractionResolver() {}, abort: async () => {},
        close: async () => { closed = true; wake?.(); },
        send: async (input: { content: string }) => {
          sent.push({ account: options[NATIVE_SUBSCRIPTION_ACCOUNT] ? 'subscription' : options.providerId!, text: input.content });
          if (first) {
            if (scenario === 'partial-output') queue.push({ type: 'text', source: 'codex', data: { text: 'Partial result' } });
            queue.push(terminal);
          } else queue.push({ type: 'done', source: 'codex', data: {} });
          wake?.();
        },
        events: async function* () {
          while (!closed) {
            if (queue.length) yield queue.shift()!;
            else await new Promise<void>(resolve => { wake = resolve; });
          }
        },
      } as unknown as AgentSessionHandle;
    } } as unknown as BaseAgent);
    let live: Session | undefined;
    let handoff = '';
    const open = async () => {
      const handle = await agent.startSession({ providerId: 'openai', model, sessionId: task, workingDir: '/work',
        resumeSessionId: row.sdkSessionId ?? undefined } as StartSessionOptions);
      row.sdkSessionId = handle.id;
      live = new Session({ id: task, agentKind: 'codex', permissionMode: 'default', workDir: '/work',
        handle, capabilities: {} as never, logger });
      live.onEvent(event => {
        events.push(event);
        if (event.type === 'text') history.push({ role: 'assistant',
          content: (event.data as { text: string }).text, createdAt: Date.now() });
      });
      return live;
    };
    try {
      const panel = async () => (await readSubscriptionPool('openai')).accounts.find(member => member.id === keyAccount)!;
      expect((await panel()).apiKey?.checks).toEqual([{ agent: 'codex' }]);
      await (await open()).send('Continue remaining work');
      await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
      expect(sent[0]?.account).toBe(scenario === 'subscription' ? 'subscription' : connection);
      const checks = (await panel()).apiKey?.checks;
      if (billing) {
        expect(checks).toEqual([{ agent: 'codex', blocked: true,
          result: { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' } } ]);
        expect(poolFailuresAfterOutput.has(terminal)).toBe(scenario === 'partial-output');
        expect(events.find(event => event.type === 'error')?.data).toMatchObject(scenario === 'partial-output'
          ? { message: 'Quota exceeded. Check your plan and billing details.' }
          : { errorStatus: 429, sdkError: 'billing_error' });
        expect(await prepareSubscriptionAccountFailover(task, {
          readSession: async () => row, isRunning: () => live?.isTurnRunning() ?? false,
          rebuild: async (_id, assertCurrent) => {
            await relocateForFreshStart({
              getSessionRow: async () => row, listMessagesForHandoff: async () => history,
              applyAgentSwitchToDb: async (_id, patch) => { row.sdkSessionId = patch.sdkSessionId ?? null; },
              setSessionProvider() {}, insertBoundaryMessage: async () => 'boundary',
              setPendingHandoff: (_id, value) => { handoff = value; },
              applyResumeFallbackAtomically: async () => {}, log: logger,
            }, { sessionId: task, providerId: 'openai', agentDeviceId: null, assertCurrent });
            await live?.close();
          },
        })).toBe(true);
        expect(h.bindings.get('native:dialogue-native-1')?.accountId).toBe(keyAccount);
        expect(h.bindings.get('task:' + task)?.accountId).toBe('default');
        const retryText = prependHandoffToUserMessage('Continue remaining work', handoff);
        if (typeof retryText !== 'string') throw new Error('Expected a plain-text retry');
        await (await open()).send(retryText);
        await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
        expect(starts[1]?.resumeSessionId).toBeUndefined();
        expect(sent[1]?.account).toBe('subscription');
        expect(sent[1]?.text).toContain('PINEAPPLE-42');
        expect(sent[1]?.text).toContain('Continue remaining work');
        if (scenario === 'partial-output') expect(sent[1]?.text).toContain('Partial result');
        expect(sent).toHaveLength(2);
      } else if (scenario === 'rate-limit') {
        expect(checks).toEqual([{ agent: 'codex', result: { ok: false, code: 'RATE_LIMITED' } } ]);
      } else {
        expect(checks).toEqual([{ agent: 'codex' }]);
      }
    } finally {
      await live?.close();
      setCustomProviderKeyReader(() => null);
      setCustomProviders([]);
      h.realApiHealth = false;
    }
  },
);

it.each(['subscription-to-key', 'subscription-to-key-overload', 'subscription-to-subscription', 'key-to-subscription',
  'disabled', 'no-candidate', 'candidate-disappears', 'candidate-model-mismatch', 'tool-progress', 'migrated-binding'] as const)('continues one dispatched Orca Worker within its mixed pool (%s)', async scenario => {
  const task = 'worker-pool-task';
  const model = 'gpt-6';
  const connection = 'worker-pool-key';
  const keyAccount = 'worker-key';
  const keyFirst = scenario === 'key-to-subscription';
  const secondSubscription = scenario === 'subscription-to-subscription';
  const shouldSwitch = !['disabled', 'no-candidate', 'candidate-disappears', 'candidate-model-mismatch'].includes(scenario);
  h.realApiHealth = true;
  h.apiAutoSwitch = scenario !== 'disabled';
  h.pools.openai = { strategy: 'order', accounts: [account('default'), ...(secondSubscription ? [account('second')] : [])] };
  h.apiMembers = [{ ...account(keyAccount), paused: secondSubscription || scenario === 'no-candidate', connectionId: connection, providerId: 'openai' }];
  setCustomProviders([buildUserProvider({
    id: connection, name: 'Fixture API', auth: { method: 'apiKey' },
    runtimes: { codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses', models: [{ id: scenario === 'candidate-model-mismatch' ? 'other-model' : model, name: model }] } },
  })]);
  setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
  if (!keyFirst) h.bindings.set('task:' + task, { providerId: 'openai', accountId: 'default' });
  const row: AgentSwitchSessionRow & ProviderGroupSessionRow = { id: task, agentKind: 'codex', model, providerId: 'openai',
    status: 'active', remoteHostId: null, agentDeviceId: null, orcaRole: 'worker', sdkSessionId: null, workingDir: '/work' };
  const log: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return log; } };
  const calls: { account: string; text: string }[] = [];
  const history: HandoffSourceMessage[] = [];
  const starts: StartSessionOptions[] = [];
  let toolRuns = 0;
  let delivered = false;
  let live: Session | undefined;
  let handoff: string | null = null;
  let releaseFirst!: () => void;
  const firstFailure = new Promise<void>(resolve => { releaseFirst = resolve; });
  const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async (options: StartSessionOptions) => {
    starts.push(options);
    const first = starts.length === 1;
    let closed = false;
    let wake: (() => void) | undefined;
    const queue: AgentEvent[] = [];
    return { id: 'worker-native-' + starts.length, agentKind: 'codex', model, setInteractionResolver() {}, abort: async () => {},
      close: async () => { closed = true; wake?.(); },
      send: async (input: { content: string }) => {
        calls.push({ account: options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir ?? options.providerId!, text: input.content });
        if (first) {
          void firstFailure.then(() => {
            if (scenario === 'tool-progress') {
              toolRuns++;
              queue.push({ type: 'tool_use', source: 'codex', data: { toolUseId: 'fixture-tool', toolName: 'write', input: { path: 'artifact.txt' } } });
              queue.push({ type: 'tool_result', source: 'codex', data: { toolUseIds: ['fixture-tool'], summary: 'artifact PINEAPPLE-42' } });
              queue.push({ type: 'text', source: 'codex', data: { text: 'Tool already ran: artifact PINEAPPLE-42' } });
            }
            queue.push({ type: 'error', source: 'codex', data: { isTerminal: true,
              codexErrorInfo: scenario === 'subscription-to-key-overload' ? 'serverOverloaded' : 'usageLimitExceeded',
              ...(scenario === 'subscription-to-key-overload' ? { reason: 'upstream-overload', errorStatus: 529 } : {}),
              message: scenario === 'subscription-to-key-overload' ? 'Selected model is at capacity'
                : keyFirst ? 'Quota exceeded. Check your plan and billing details.' : "You've hit your usage limit",
            } });
            wake?.();
          });
        } else {
          if (scenario === 'tool-progress' && !input.content.includes('[UI_ACTION_TRIGGER]')) toolRuns++;
          queue.push({ type: 'done', source: 'codex', data: { result: 'Worker result' } });
          wake?.();
        }
      },
      events: async function* () { while (!closed) { if (queue.length) yield queue.shift()!; else await new Promise<void>(resolve => { wake = resolve; }); } },
    } as unknown as AgentSessionHandle;
  } } as unknown as BaseAgent);
  const worker: OrcaWorkerRecordSnapshot = { id: 'worker', teamId: 'team', leadSessionId: 'lead', sessionId: task,
    status: 'idle', label: 'fixture', role: 'Worker', focused: false, idleSince: null,
    session: { title: 'Worker', agentKind: 'codex', model, effort: 'medium', permissionMode: 'default', fastMode: false } };
  const reported = vi.fn(async () => ({ accepted: true }));
  const terminalStatuses: string[] = [];
  const team = createOrcaTeamService({
    getWorkerLinkBySessionId: async () => ({ workerId: worker.id, teamId: worker.teamId, workerSessionId: task, leadSessionId: 'lead' }),
    listWorkersByLead: async () => [worker], getLiveSession: () => live ?? null, resumeWorkerSession: async () => { await open(); },
    getManualInterrupt: () => null, clearManualInterrupt() {}, updateWorkerStatus: async (_id, status) => { worker.status = status; terminalStatuses.push(status); },
    broadcastOrcaWorkerChanged() {}, sendAutoBridgeToLead: reported,
    dispatchWorkerMessage: async params => {
      const item: import('../../../shared/agentInputQueue.js').AgentInputQueuedMessage = {
        clientId: 'lead-dispatch', text: params.message, persistedContent: params.message, model, effort: 'medium', workingDir: '/work', permissionMode: 'default',
        origin: { kind: 'orca', senderSessionId: 'lead', senderLabel: 'Lead' },
        createOpts: { agentKind: 'codex', model, providerId: 'openai', workingDir: '/work', permissionMode: 'default', orcaRole: 'worker' },
        chatMessage: { clientId: 'lead-dispatch', role: 'user', content: params.message, isStreaming: false, createdAt: new Date().toISOString() },
      };
      if (scenario === 'subscription-to-subscription') {
        await params.onAccepted?.();
        coordinator.enqueue(task, item);
      } else {
        const runtime = live ?? await open();
        const sent = await runtime.send(params.message, { onAccepted: async () => {
          history.push({ role: 'user', content: params.message, clientId: item.clientId, createdAt: Date.now() });
          await params.onAccepted?.();
          coordinator.rememberDirectWorkerInput(runtime, runtime.getTurnGeneration(), item, coordinator.getInputAbortSignal(task));
        } });
        expect(sent.accepted).toBe(true);
      }
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await params.onAcceptedCommit?.();
      return { ok: true, mode: 'dispatched', clientId: 'lead-dispatch', dispatchOutcome: { kind: 'session-dispatch', source: 'test', dispatched: true },
        targetTitle: 'Worker', targetLastUserSendAt: null };
    }, log,
  } as Partial<OrcaTeamServiceDeps> as OrcaTeamServiceDeps);
  const terminal = createProviderGroupHeldWorkerTerminals<WorkerTerminalTurnParams>({
    ownerKey: () => h.owner, deliver: (_id, result, restored) => {
      team.noteWorkerProductTerminal(result.capture);
      void team.handleWorkerTerminalTurn(restored ? { ...result, capture: rebaseRestoredWorkerTerminal(result.capture, live) } : result);
    },
  });
  const held = createProviderGroupHeldRecovery({ ownerKey: () => h.owner, terminals: terminal,
    errors: { discard: (id, hold) => { coordinator.releaseProviderGroupSwitchHold(id, hold); }, release: (id, hold) => { coordinator.releaseProviderGroupSwitchHold(id, hold); } },
    settleFailure() {},
  });
  const open = async () => {
    const handle = await agent.startSession({ providerId: 'openai', model, sessionId: task, workingDir: '/work', orcaRole: 'worker',
      resumeSessionId: row.sdkSessionId ?? undefined } as StartSessionOptions);
    row.sdkSessionId = handle.id;
    live = new Session({ id: task, agentKind: 'codex', permissionMode: 'default', workDir: '/work', handle, capabilities: {} as never, logger: log });
    const incarnation = live;
    incarnation.onStatusChange(status => {
      if (status !== 'closed' || live !== incarnation) return;
      live = undefined;
      coordinator.onSessionClosed(task, { preserveInputBoundary: true,
        preserveAutoResumeIntent: held.hasPendingContinuation(task), wakeQueuedInput: true });
    });
    live.onEvent(event => {
      if (event.type === 'text' || event.type === 'tool_use' || event.type === 'tool_result') delivered = true;
      if (event.type === 'text') history.push({ role: 'assistant', content: (event.data as { text: string }).text, createdAt: Date.now() });
      if (event.type !== 'error' && event.type !== 'done') return;
      const capture = team.captureWorkerTerminalTurn(task);
      const { message, ...signals } = event.data as { message?: string; errorStatus?: number };
      coordinator.onTurnEvent(task, event.type, message, signals, event);
      const result: WorkerTerminalTurnParams = { sessionId: task, status: event.type, finalText: event.type === 'done' ? 'Worker result' : message ?? '', capture };
      const hold = coordinator.getProviderGroupSwitchHoldId(task);
      if (hold !== null) terminal.stash(task, hold, result);
      else void team.handleWorkerTerminalTurn(result);
    });
    return live;
  };
  const tx = sharedAccountSendTransaction({
    getSession: () => live, bootstrapSession: async () => ({ session: await open(), didInjectOrcaInstructions: false, didInjectProjectContext: false }),
    prepareUnhealthySession: async () => {
      if (calls.length === 0) return;
      if (scenario === 'candidate-disappears') h.apiMembers[0].paused = true;
      await prepareSubscriptionAccountFailover(task, {
        readSession: async () => row, isRunning: () => live?.isTurnRunning() ?? false,
        rebuild: async (_id, assertCurrent) => {
          await relocateForFreshStart({ getSessionRow: async () => row, listMessagesForHandoff: async () => history,
            applyAgentSwitchToDb: async (_id, patch) => { row.sdkSessionId = patch.sdkSessionId ?? null; },
            setSessionProvider() {}, insertBoundaryMessage: async () => 'boundary', setPendingHandoff: (_id, text) => { handoff = text; },
            applyResumeFallbackAtomically: async () => {}, log,
          }, { sessionId: task, providerId: 'openai', agentDeviceId: null, assertCurrent });
          await live?.close(); live = undefined;
        },
      });
    },
    peekPendingHandoff: async () => handoff, consumePendingHandoff: () => { handoff = null; },
    createDbMessage: async (_id, message) => { if (message.role === 'user') history.push({ role: 'user', content: message.content, clientId: message.clientId, createdAt: Date.now() }); },
  });
  const eligibility = createAutomaticContinueEligibility({ ownerEpoch: () => h.owner, isPaused: () => false, readSession: async () => row,
    isShared: () => false, goalOwnsRecovery: async () => false, readCompanion: async () => null, ownsCompanionInput: () => false });
  const delayedResetTimer = vi.fn();
  const reset = new UsageLimitAutoResume({ now: Date.now, random: () => 0, setTimer: delayedResetTimer, clearTimer() {},
    isEligible: eligibility.usageLimit, resolveResetAt: async () => Date.now() + 3_600_000,
    canSwitchAccount: id => canSwitchSubscriptionAccount(id, async () => row),
    arm: (...args) => coordinator.armUsageLimitWait(...args), isCurrent: (...args) => coordinator.isUsageLimitWaitCurrent(...args),
    cancel: (...args) => coordinator.cancelUsageLimitWait(...args), continueSession: (...args) => coordinator.continueAfterUsageLimitReset(...args), log: () => {},
  });
  const directory = createProviderGroupDirectory({ listLocalProviders: async () => [], localDeviceName: () => 'local',
    listDevices: async () => [], readDeviceProviders: async () => [], listReceivedShares: () => [], isMobilePlatform: () => false, now: Date.now });
  let staleGroupBinding: ProviderGroupBinding | null = scenario === 'migrated-binding'
    ? { providerId: 'openai', memberKey: 'local', at: Date.now() } : null;
  const service = createProviderGroupService({
    router: createProviderGroupRouter({ directory, readGroup: () => null, listBindings: () => ({}), isTurnRunning: () => false, now: Date.now }),
    directory, readGroup: () => null, readBinding: () => staleGroupBinding,
    writeBinding: async (_id, binding) => { staleGroupBinding = binding ? { ...binding, groupDeviceId: binding.groupDeviceId ?? undefined, at: Date.now() } : null; }, isReleased: () => false, markReleased: async () => {},
    isMigratedLocalAccountGroup: () => scenario === 'migrated-binding',
    readSessionRow: async () => row, resolveImplicitProvider: async () => 'openai', persistRoute: async () => {}, hasAssistantHistory: async () => true,
    isFailoverEligible: eligibility.providerGroup, leaseRecovery: (...args) => coordinator.leaseUsageLimitRecovery(...args),
    isLeaseCurrent: (...args) => coordinator.isRecoveryLeaseCurrent(...args), rearmContinue: (...args) => coordinator.rearmUsageLimitWait(...args),
    cancelContinue: (...args) => coordinator.cancelUsageLimitWait(...args), isTurnRunning: () => live?.isTurnRunning() ?? false,
    continueSession: async (id, token, info, localMixedAccountSwitch) => {
      expect(localMixedAccountSwitch).toBe(true);
      const beforeDispatch = await captureLocalAccountSwitchGuard(id, async () => row);
      return beforeDispatch ? coordinator.continueAfterProviderGroupRecovery(id, token, info, {
        forceContinuationOnly: delivered, beforeDispatch,
      }) : 'no-progress';
    },
    readAccountSwitch: id => readSubscriptionAccountSwitch(id, async () => row), isLocalAccountPoolTurn,
    fallback: (...args) => { void reset.onTurnError(...args); }, readResetAt: () => null, now: Date.now, log,
    switchAgentLocation: async () => { throw new Error('Pool recovery must not change computers'); },
  });
  const coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: async (...args) => (await tx.sendToAgentAccepted(...args)).outcome, steerToAgent: async () => {}, abortSession: async () => {},
    touchUserSend: async () => {}, createUserMessage: vi.fn(), isTurnRunning: () => live?.isTurnRunning() ?? false, hasPendingInteraction: () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => row.sdkSessionId ?? undefined, getTurnGeneration: () => live?.getTurnGeneration() ?? null,
    getTurnSessionIdentity: () => live ?? null, hasAssistantProgressAfter: async () => false, emitProjection() {}, persistTerminalSendError: vi.fn(),
    providerGroupSwitchCandidate: (id, signals) => mixedPoolRecoveryDisposition(signals, delivered, isLocalAccountPoolTurn(id)) && service.mayHandleTurnError(id, signals) ? providerGroupSwitchCause(signals, 'run') : null,
    onUsageLimitedTurnError: (id, signals, _item, token) => {
      const hold = coordinator.getProviderGroupSwitchHoldId(id);
      void service.onTurnError(id, signals, token, {
        beforeFallback: () => { if (hold !== null) held.release(id, hold); },
        resumed: () => { if (hold !== null) held.discard(id, hold); },
      }).finally(() => { if (hold !== null) held.release(id, hold); });
    },
    onDispatchedUserTurn: (id, item) => { if (item.autoResume) held.settleContinuation(id, true); },
    onDiscardedQueuedMessage: (id, item) => { if (item.autoResume) held.settleContinuation(id, false, coordinator.restoreAutoResumeRecovery(id, item.clientId, null)); },
    onUndispatchedUserTurn: (id, item) => { if (item.autoResume) held.settleContinuation(id, false, coordinator.restoreAutoResumeRecovery(id, item.clientId, null)); },
  });
  try {
    expect(await eligibility.usageLimit(task)).toBe(false);
    const dispatched = await team.dispatchWorkerTask({ targetSessionId: task, message: 'Run the tool now', dispatchMeta: { source: 'test', context: 'initial' } });
    expect(dispatched.dispatched).toBe(true);
    expect(worker.status).toBe('running');
    releaseFirst();
    await vi.waitFor(() => {
      expect(reported).toHaveBeenCalledTimes(1);
      expect(worker.status).toBe(shouldSwitch ? 'done' : 'error');
    });
    expect(terminalStatuses).toEqual(['running', shouldSwitch ? 'done' : 'error']);
    expect(delayedResetTimer).not.toHaveBeenCalled();
    expect(staleGroupBinding).toBeNull();
    expect(history.filter(message => message.clientId === 'lead-dispatch')).toHaveLength(1);
    expect(calls.map(call => call.account)).toEqual(shouldSwitch
      ? [keyFirst ? connection : 'openai/default', keyFirst ? 'openai/default' : secondSubscription ? 'openai/second' : connection]
      : ['openai/default']);
    expect(h.bindings.get('native:worker-native-1')?.accountId).toBe(keyFirst ? keyAccount : 'default');
    if (scenario === 'tool-progress') {
      expect(toolRuns).toBe(1);
      expect(calls[1]?.text).toContain('PINEAPPLE-42');
      expect(calls[1]?.text).toContain('[UI_ACTION_TRIGGER]');
    }
  } finally { releaseFirst(); await live?.close(); reset.dispose(); coordinator.onSessionClosed(task);
    setCustomProviders([]); setCustomProviderKeyReader(() => null); h.realApiHealth = false; }
});

it('keeps an existing local Key task on its native history after removal, but not an old share', async () => {
  const model = 'gpt-6';
  const connection = 'detached-fixture-key';
  const member = { ...account('detached-member'), connectionId: connection, providerId: 'openai' };
  h.pools.openai = { strategy: 'order', accounts: [account('default')] };
  h.apiMembers = [member];
  setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
  const startSession = vi.fn(async (options: StartSessionOptions) => ({
    id: options.resumeSessionId ?? randomUUID(), close: async () => {}, send: vi.fn(async () => {}),
  } as unknown as AgentSessionHandle));
  const agent = withSubscriptionAccounts({ kind: 'codex', startSession } as unknown as BaseAgent);
  const start = (id: string, guest = false, providerId = 'openai', resumeSessionId?: string) => agent.startSession({
    sessionId: id, providerId, model, resumeSessionId,
    ...(guest ? { deviceHosted: { guest: true, guestProvider: {
      providerId: 'openai', modelIds: [model], routeToken: 'synthetic-route',
    } } } : {}),
  } as StartSessionOptions);
  try {
    const pin = async (id: string) => {
      const lease = await acquireSubscriptionAccount('openai', model, [], false, {
        includeApiKeys: true, accountId: member.id,
      });
      await lease!.bind(['task:' + id]);
      lease!.release();
    };
    await pin('detached-local');
    await pin('detached-guest');
    const local = await start('detached-local');
    const guest = await start('detached-guest', true);
    expect(startSession.mock.calls.map(([options]) => options.providerId)).toEqual([connection, connection]);
    h.apiMembers = [{ ...member, providerId: connection }];

    await local.send({ type: 'user', content: 'continue native thread' });
    await expect(guest.send({ type: 'user', content: 'old group grant' })).rejects.toThrow('unavailable');
    await guest.close();
    await expect(start('detached-guest', true, 'openai', guest.id)).rejects.toThrow('unavailable');
    expect(startSession).toHaveBeenCalledTimes(2);
    await local.close();
    const resumed = await start('detached-local', false, 'openai', local.id);
    expect(startSession.mock.lastCall?.[0]).toMatchObject({ providerId: connection, resumeSessionId: local.id });
    await resumed.close();

    h.apiAllowed = false;
    const explicit = await start('detached-new', false, connection);
    await explicit.send({ type: 'user', content: 'explicit recovery' });
    expect(startSession.mock.lastCall?.[0].providerId).toBe(connection);
    expect(h.bindings.has('task:detached-new')).toBe(false);
    await explicit.close();
  } finally {
    setCustomProviderKeyReader(() => null);
  }
});

it('uses the bound Pi Key model ID for preview, rebuild and in-place switch', async () => {
  const connection = 'pi-model-key';
  const model = 'chatgpt/gpt-6';
  const next = 'chatgpt/gpt-6-mini';
  h.pools.openai = { strategy: 'order', accounts: [] };
  h.apiMembers = [{ ...account('bound-key'), connectionId: connection, providerId: 'openai' }];
  setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
  const requires = vi.fn<NonNullable<AgentSessionHandle['requiresModelSwitchRebuild']>>(async () => false);
  const preview = vi.fn<NonNullable<AgentSessionHandle['previewModelSwitch']>>();
  const change = vi.fn<NonNullable<AgentSessionHandle['setModel']>>(async () => {});
  const start = vi.fn<BaseAgent['startSession']>(async () => ({
    id: 'native-pi-model', close: async () => {}, requiresModelSwitchRebuild: requires,
    previewModelSwitch: preview, setModel: change,
  } as unknown as AgentSessionHandle));
  const engine = withSubscriptionAccounts({ kind: 'pi', startSession: start } as unknown as BaseAgent);
  try {
    const handle = await engine.startSession({ providerId: 'openai', model } as StartSessionOptions);
    expect(start.mock.lastCall?.[0]).toMatchObject({ providerId: connection, model: 'gpt-6' });
    const options = { providerId: 'openai' };
    await handle.requiresModelSwitchRebuild!(next, options);
    await handle.previewModelSwitch!(next, options);
    await handle.setModel!(next, options);
    for (const call of [requires, preview, change])
      expect(call).toHaveBeenCalledWith('gpt-6-mini', { providerId: connection });
    await handle.close();
  } finally { setCustomProviderKeyReader(() => null); }
});

it('keeps a switched non-pool Pi provider on later same-provider calls', async () => {
  const requires = vi.fn<NonNullable<AgentSessionHandle['requiresModelSwitchRebuild']>>(async () => false);
  const preview = vi.fn<NonNullable<AgentSessionHandle['previewModelSwitch']>>();
  const change = vi.fn<NonNullable<AgentSessionHandle['setModel']>>(async () => {});
  const start = vi.fn<BaseAgent['startSession']>(async () => ({
    id: 'native-pi-switched', close: async () => {}, requiresModelSwitchRebuild: requires,
    previewModelSwitch: preview, setModel: change,
  } as unknown as AgentSessionHandle));
  const engine = withSubscriptionAccounts({ kind: 'pi', startSession: start } as unknown as BaseAgent);
  const handle = await engine.startSession({ providerId: 'ai-kimi', model: 'kimi-k2' } as StartSessionOptions);
  await handle.setModel!('deepseek-v4.1-flash', { providerId: 'ai-deepseek' });
  const same = { providerId: 'ai-deepseek' };
  await handle.requiresModelSwitchRebuild!('deepseek-v4.1-flash', same);
  await handle.previewModelSwitch!('deepseek-v4.1-flash', same);
  await handle.setModel!('deepseek-v4.1-flash', same);
  for (const call of [requires, preview, change])
    expect(call).toHaveBeenLastCalledWith('deepseek-v4.1-flash', { providerId: 'ai-deepseek' });
  await handle.setModel!('kimi-k2', { providerId: 'ai-kimi' });
  expect(change).toHaveBeenLastCalledWith('kimi-k2', { providerId: 'ai-kimi' });
  await handle.close();
});

it('selects a subscription account when switching existing Pi history into the OpenAI pool', async () => {
  h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
  h.rpc.mockImplementation(async (directory: string) => ({
    data: [{ id: directory.endsWith('default') ? 'other-model' : 'gpt-6' }], nextCursor: null,
  }));
  const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'pi-history', close: async () => {} } as unknown as AgentSessionHandle));
  const agent = withSubscriptionAccounts({ kind: 'pi', startSession: start } as unknown as BaseAgent);
  const previous = await agent.startSession({ providerId: 'ai-deepseek', model: 'deepseek-v4.1-flash', sessionId: 'old-pi' } as StartSessionOptions);
  expect(await previous.requiresModelSwitchRebuild!('chatgpt/gpt-6', { providerId: 'openai' })).toBe(true);
  await previous.close();
  expect(h.bindings.size).toBe(0);
  const handle = await agent.startSession({ providerId: 'openai', model: 'chatgpt/gpt-6', sessionId: 'old-pi', resumeSessionId: previous.id } as StartSessionOptions);
  expect(start.mock.lastCall?.[0].resumeSessionId).toBe(previous.id);
  expect(start.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
  expect(h.bindings.get('task:old-pi')?.accountId).toBe('second');
  expect(h.bindings.get('native:pi-history')?.accountId).toBe('second');
  await handle.close();
  h.pools.openai.accounts[1].paused = true;
  await expect(agent.startSession({ providerId: 'openai', model: 'chatgpt/gpt-6', sessionId: 'old-pi', resumeSessionId: previous.id } as StartSessionOptions)).rejects.toThrow();
  expect(start).toHaveBeenCalledTimes(2);
});

it('resumes unbound local Codex history with a matching account from the selected OpenAI pool', async () => {
  const providerId = 'openai-sub-12345678';
  h.pools.openai = { strategy: 'order', accounts: [account('default'), account('first'), account('second')] };
  h.created[providerId] = { kind: 'openai', name: 'Work Codex', account: 'first' };
  h.placement['openai:first'] = providerId;
  h.placement['openai:second'] = providerId;
  h.rpc.mockImplementation(async (directory: string) => ({
    data: [{ id: directory.endsWith('first') ? 'other-model' : 'gpt-6.3-astra' }], nextCursor: null,
  }));
  const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'codex-history', close: async () => {} } as unknown as AgentSessionHandle));
  const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
  const options = { providerId, model: 'gpt-6.3-astra', sessionId: 'old-task', resumeSessionId: 'codex-history' } as StartSessionOptions;
  const handle = await agent.startSession(options);
  const routed = start.mock.lastCall![0];
  expect(routed).toMatchObject({ ...options, providerId: 'openai' });
  expect(resolveAgentCredentialMode({ agentKind: 'codex', providerId: routed.providerId, model: routed.model })).toBe('oauth-bearer');
  expect(routed[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
  expect(readPoolSessionExecution(options.sessionId)).toMatchObject({ providerId, connectionId: 'openai' });
  const binding = { providerId: 'openai', accountId: 'second', via: providerId };
  expect(h.bindings.get('task:old-task')).toEqual(binding);
  expect(h.bindings.get('native:codex-history')).toEqual(binding);
  await handle.close();
  expect(readPoolSessionExecution(options.sessionId)).toBeUndefined();
});

it.each(['paused', 'missing'])('stops an unbound local Codex resume when the selected OpenAI pool is %s', async state => {
  const providerId = 'openai-sub-12345678';
  if (state === 'paused')
    h.pools.openai = { strategy: 'order', accounts: [account('default'), { ...account('second'), paused: true }] };
  h.created[providerId] = { kind: 'openai', name: 'Work Codex', account: 'second' };
  h.placement['openai:second'] = providerId;
  const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'codex-history', close: async () => {} } as unknown as AgentSessionHandle));
  const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
  await expect(agent.startSession({
    providerId, model: 'gpt-6.3-astra', sessionId: 'old-task', resumeSessionId: 'codex-history',
  } as StartSessionOptions)).rejects.toThrow('No subscription account is available');
  expect(start).not.toHaveBeenCalled();
  expect(h.bindings.size).toBe(0);
});

it('reports a Pi subscription catalog miss when discovery contracts during startup', async () => {
  const providerId = 'openai-sub-12345678';
  const model = 'chatgpt/gpt-6.3-astra';
  h.pools.openai = { strategy: 'order', disconnected: true, accounts: [account('first')] };
  h.created[providerId] = { kind: 'openai', name: 'Work', account: 'first' };
  h.placement['openai:first'] = providerId;
  h.rpc.mockResolvedValue({ data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.2-sol' }], nextCursor: null });
  setSubscriptionPoolProviders([{ id: providerId, kind: 'openai', name: 'Work' }]);
  const catalog = (routing: boolean) => projectSubscriptionPoolCatalog(getActiveCatalog(), {
    readPool, accountProviderId, readMergedProviderAccount, readProviderBoundAccountIds,
    readSubscriptionPoolCodexModels, readSubscriptionPoolClaudeModels, getActiveCatalogWithCodexModels,
    getActiveCatalogWithClaudeModels, codexAccountState: () => ({ authenticated: true }),
  }, routing, undefined, !routing);
  const endpoint = 'https://proxy.invalid';
  const getState = vi.fn(async () => { throw new Error('unexpected dispatch'); });
  const resolvePiNativeProviders = vi.fn(async () => {
    h.modelCacheRead.mockRejectedValue(Object.assign(new Error('missing native cache'), { code: 'ENOENT' }));
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-6.2-sol' }], nextCursor: null });
    await refreshSubscriptionPoolCodexModels(true);
    return buildPiSubscriptionNativeProviders(catalog(true), endpoint);
  });
  try {
    await refreshSubscriptionPool(providerId);
    await refreshSubscriptionPoolCodexModels();
    const visible = () => catalog(false).providers.find(p => p.id === providerId)?.models.pi?.map(m => m.id);
    expect(readSubscriptionPoolCodexModels(providerId)?.map(m => m.id)).toContain('gpt-6.3-astra');
    expect(visible()).toContain(model);
    const native = () => buildPiSubscriptionNativeProviders(catalog(true), endpoint).providers
      .find(p => p.sourceProviderId === providerId)?.models.map(m => m.id);
    expect(native()).toContain(model);
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const agent = withSubscriptionAccounts(new PiAgent({
      runtimeConfig: { endpoint }, logger,
      auth: { getState, triggerLogin: getState, logout: async () => {}, getAuthEnv: async () => ({}) },
      binaryPath: 'pi', resolvePiNativeProviders,
    }));
    await expect(agent.startSession({ sessionId: 'pi-pool', workingDir: process.cwd(), providerId, model }))
      .rejects.toMatchObject({ message: `Model '${model}' is unavailable in the current Pi catalog.` });
    expect(resolvePiNativeProviders).toHaveBeenCalledOnce();
    expect(visible()).toContain(model);
    expect(native()).not.toContain(model);
    expect(native()).toContain('chatgpt/gpt-6.2-sol');
    for (const sessionId of ['pi-pool', 'pi-pool-new']) {
      await expect.soft(agent.startSession({ sessionId, workingDir: process.cwd(), providerId, model }))
        .rejects.toMatchObject({
          name: 'AgentStartupStoppedError',
          message: `Model '${model}' is unavailable in the current Pi catalog.`,
        });
    }
    await expect.soft(agent.startSession({
      sessionId: 'pi-legacy', workingDir: process.cwd(), providerId, model: 'gpt-6.3-astra',
    })).rejects.toMatchObject({ message: 'No subscription account is available' });
    const failure = await agent.startSession({ sessionId: 'pi-scheduled', workingDir: process.cwd(), providerId, model })
      .catch((error: unknown) => error);
    if (!(failure instanceof AgentStartupStoppedError)) throw new Error('expected a stopped Pi startup');
    const t = (key: string) => key;
    for (const errorMsg of [
      failure.message,
      `LAZY_CREATE_FAILED: ${failure.message}`,
      `REHYDRATE_FAILED: ${failure.message}`,
    ]) {
      const run = { failureKind: 'execution' as const, errorMsg };
      expect.soft(classifyScheduleFailureReason(run)).toEqual({ category: 'subscription-auth' });
      expect.soft(localizeScheduleSubscriptionError(run, t)).toBe('chat.subscriptionAccountError.poolUnavailable');
      expect.soft(localizeSubscriptionSelectionError(errorMsg, t))
        .toBe('chat.subscriptionAccountError.poolUnavailable');
    }

    const resetAtMs = Date.now() + 3_600_000;
    const attempted: string[] = [];
    const tidy = await executeGlobalTidyPrompt({
      getMaker: () => ({
        async createSession(opts) {
          attempted.push(opts.agentKind);
          if (opts.agentKind === 'pi') throw failure;
          if (opts.agentKind === 'codex') throw new Error('No subscription account is available');
          throw new Error(`[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${resetAtMs}`);
        },
        async closeSession() {},
      }),
      resolveRoutes: async () => [
        { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-sonnet-4-6' },
        { agentKind: 'pi', providerId, model },
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
      ],
      async hide() {}, async archive() {}, warn() {}, assertCleanupCurrent() {},
    }, { prompt: 'tidy', workingDir: process.cwd(), extraDirs: [], writableDirs: [] });
    expect(attempted).toEqual(['claude-code', 'pi', 'codex']);
    expect(tidy).toMatchObject({ reason: 'usage-limited', output: expect.stringContaining(`resetAtMs=${resetAtMs}`) });
    expect(resolvePiNativeProviders).toHaveBeenCalledOnce();
    expect(visible()).toContain(model);
    expect(getState).not.toHaveBeenCalled();
  } finally {
    setSubscriptionPoolProviders([]);
  }
});

it('keeps the selected created or legacy OpenAI subscription providerId for Pi sessions', async () => {
  const createdId = 'openai-sub-12345678';
  const legacyId = 'openai-old';
  const apiId = 'openai-api';
  h.pools.openai = {
    strategy: 'order',
    disconnected: true,
    legacyCodexAccounts: { [legacyId]: 'legacy-own' },
    accounts: [account('first'), account('legacy-own'), account('legacy-extra')],
  };
  h.created[createdId] = { kind: 'openai', name: 'Work Codex', account: 'first' };
  h.placement['openai:first'] = createdId;
  h.placement['openai:legacy-own'] = legacyId;
  h.placement['openai:legacy-extra'] = legacyId;
  h.rpc.mockImplementation(async () => ({
    data: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.1-terra' }, { id: 'gpt-6-luna' }],
    nextCursor: null,
  }));

  const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'pi-pool', close: async () => {} } as unknown as AgentSessionHandle));
  const fork = vi.fn<BaseAgent['forkSdkSession']>(async () => ({ newSdkSessionId: 'pi-pool-fork', uuidMap: new Map() }));
  const agent = withSubscriptionAccounts({ kind: 'pi', startSession: start, forkSdkSession: fork } as unknown as BaseAgent);

  const createdHandle = await agent.startSession({
    sessionId: 'pi-created-pool',
    providerId: createdId,
    model: 'chatgpt/gpt-6.3-astra',
  } as StartSessionOptions);
  expect(start.mock.lastCall?.[0].providerId).toBe(createdId);
  expect(start.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/first');
  await agent.forkSdkSession({
    sourceSdkSessionId: 'pi-pool',
    workingDir: '/tmp',
    providerId: createdId,
    model: 'chatgpt/gpt-6.3-astra',
  } as ForkSdkSessionOptions);
  expect(fork.mock.lastCall?.[0].providerId).toBe(createdId);
  expect(fork.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/first');
  await createdHandle.close();

  h.pools.openai.accounts[1].paused = true;
  const legacyHandle = await agent.startSession({
    sessionId: 'pi-legacy-pool',
    providerId: legacyId,
    model: 'chatgpt/gpt-6.1-terra',
  } as StartSessionOptions);
  expect(start.mock.lastCall?.[0].providerId).toBe(legacyId);
  expect(start.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/legacy-extra');
  await legacyHandle.close();

  h.pools.openai.accounts[0].paused = true;
  h.apiMembers = [{ ...account('mixed-key'), connectionId: apiId, providerId: createdId }];
  setCustomProviderKeyReader(id => id === apiId ? 'synthetic-key' : null);
  try {
    const mixedHandle = await agent.startSession({
      sessionId: 'pi-mixed-key',
      providerId: createdId,
      model: 'chatgpt/gpt-6-luna',
    } as StartSessionOptions);
    expect(start.mock.lastCall?.[0].providerId).toBe(apiId);
    expect(start.mock.lastCall?.[0].model).toBe('gpt-6-luna');
    await mixedHandle.close();
  } finally { setCustomProviderKeyReader(() => null); }
});

it('does not fall back to legacy authentication for an unbound Pi resume with a disconnected pool', async () => {
  h.pools.openai = { strategy: 'order', disconnected: true, accounts: [account('default')] };
  const start = vi.fn<BaseAgent['startSession']>();
  const agent = withSubscriptionAccounts({ kind: 'pi', startSession: start } as unknown as BaseAgent);
  await expect(agent.startSession({ providerId: 'openai', model: 'chatgpt/gpt-6', sessionId: 'old-pi', resumeSessionId: 'pi-history' } as StartSessionOptions)).rejects.toThrow('disconnected');
  expect(start).not.toHaveBeenCalled();
  expect(h.bindings.size).toBe(0);
});

it('admits a remote Key with the source Pi model and blocks an ungranted alias or member', async () => {
  const connection = 'remote-pi-key';
  const model = 'chatgpt/gpt-6';
  h.pools.openai = { strategy: 'order', accounts: [] };
  h.apiMembers = [{ ...account('remote-key'), connectionId: connection, providerId: 'openai' }];
  setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
  const acquire = (id: string) => acquireSubscriptionAccount('openai', id, [], false, { includeApiKeys: true, remote: true, agent: 'pi' });
  h.routeAllowed.mockImplementation((id, _options, source) => id === model && (source === 'openai' || source === connection));
  try {
    const lease = await acquire(model);
    expect(lease?.apiConnectionId).toBe(connection);
    expect(() => lease?.assertDispatchable('gpt-6')).not.toThrow();
    h.routeAllowed.mockImplementation((id, _options, source) => id === model && source === connection);
    expect(() => lease?.assertDispatchable('gpt-6')).toThrow();
    await expect(acquire(model)).rejects.toThrow();
    h.routeAllowed.mockImplementation((id, _options, source) => id === model && source === 'openai');
    await expect(acquire(model)).rejects.toThrow();
    await expect(acquire('gpt-6')).rejects.toThrow();
    lease?.release();
  } finally { setCustomProviderKeyReader(() => null); }
});

it('forks pinned API key history without changing the source binding or selecting a new account', async () => {
  const connection = 'fork-key-fixture';
  const model = 'gpt-6';
  const member = { ...account('fork-member'), connectionId: connection, providerId: 'openai', paused: true };
  h.pools.openai = { strategy: 'order', accounts: [account('default')] };
  h.apiMembers = [member];
  h.apiAllowed = false;
  const binding = { providerId: 'openai' as const, accountId: member.id };
  h.bindings.set('native:original-key-thread', binding);
  setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
  const forkSdkSession = vi.fn<BaseAgent['forkSdkSession']>(async () => ({
    newSdkSessionId: 'forked-key-thread', uuidMap: new Map<string, string>(),
  }));
  const startSession = vi.fn<BaseAgent['startSession']>(async () => ({
    id: 'forked-key-thread', send: vi.fn(async () => {}), close: async () => {},
  } as unknown as AgentSessionHandle));
  const agent = withSubscriptionAccounts({ kind: 'codex', forkSdkSession, startSession } as unknown as BaseAgent);
  const options = { providerId: 'openai', sourceSdkSessionId: 'original-key-thread', model, upToMessageId: undefined };
  try {
    const fork = await agent.forkSdkSession(options);
    expect(forkSdkSession.mock.lastCall?.[0]).toMatchObject({ providerId: connection, model });
    expect(h.bindings.get('native:original-key-thread')).toEqual(binding);
    expect(h.bindings.get('native:forked-key-thread')).toEqual(binding);
    expect(h.read).not.toHaveBeenCalled();
    h.apiMembers = [{ ...member, paused: false, providerId: connection }];
    h.apiAllowed = true;
    const resumed = await agent.startSession({ providerId: 'openai', model, resumeSessionId: fork.newSdkSessionId } as StartSessionOptions);
    expect(startSession.mock.lastCall?.[0]).toMatchObject({ providerId: connection, resumeSessionId: fork.newSdkSessionId });
    await resumed.close();
    await expect(agent.forkSdkSession({ ...options, hostedGuestHome: '/synthetic-guest' })).rejects.toThrow('unavailable');
    await expect(agent.forkSdkSession({ ...options, model: 'model-not-on-key' })).rejects.toThrow('unavailable');
    h.apiMembers = [];
    await expect(agent.forkSdkSession(options)).rejects.toThrow('unavailable');
    expect(forkSdkSession).toHaveBeenCalledTimes(1);
  } finally {
    setCustomProviderKeyReader(() => null);
  }
});

it.each([
  { status: 429, signals: { errorStatus: 429, sdkError: 'rate_limit' }, duration: 30 * 60_000, scope: 'model:gpt-6' },
  { status: 529, signals: { errorStatus: 529, reason: 'upstream-overload' }, duration: 2 * 60_000, scope: '' },
])('moves a local subscription task after HTTP $status and preserves the replacement after expiry', async ({ signals, duration, scope }) => {
  const model = 'gpt-6';
  const connection = 'local-failover-key';
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.75);
  const row = { status: 'active', providerId: 'openai', agentKind: 'codex', model, sdkSessionId: 'old-native' as string | null };
  const deps = { readSession: async () => row, isRunning: () => false, rebuild: vi.fn(async (_id, assertCurrent) => {
    assertCurrent();
    row.sdkSessionId = null;
  }) } satisfies Parameters<typeof prepareSubscriptionAccountFailover>[1];
  h.pools.openai = { strategy: 'weighted', accounts: [{ ...account('default'), weight: 100 }] };
  h.apiMembers = [{ ...account('replacement-key'), connectionId: connection, providerId: 'openai' }];
  h.modelCacheRead.mockRejectedValue(Object.assign(new Error('synthetic missing file'), { code: 'ENOENT' }));
  setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
  try {
    const first = await acquireSubscriptionAccount('openai', model, [], false, { includeApiKeys: true });
    expect(first?.accountId).toBe('default');
    await first!.bind(['task:old', 'native:old-native']);
    expect(first!.observeFailure(signals, model, 'run')).toBe(true);
    first!.release();
    expect(h.writeCooling).toHaveBeenCalledWith({ openai: { default: { [scope]: now + duration } } });
    h.cooling = h.writeCooling.mock.lastCall![0];
    h.owner = 'owner-a:' + ++generation;
    expect(readSubscriptionAccountBlocked('openai', 'default', 'gpt-other')).toBe(scope === '');
    h.apiAllowed = false;
    expect(await prepareSubscriptionAccountFailover('old', deps)).toBe(false);
    expect(deps.rebuild).not.toHaveBeenCalled();
    expect(h.bindings.get('task:old')?.accountId).toBe('default');
    h.apiAllowed = true;
    expect(await prepareSubscriptionAccountFailover('old', deps)).toBe(true);
    const replacement = await acquireSubscriptionAccount('openai', model, ['task:old'], false, { includeApiKeys: true, resuming: false });
    expect(replacement?.apiConnectionId).toBe(connection);
    expect(h.bindings.get('native:old-native')?.accountId).toBe('default');
    await replacement!.bind(['task:old', 'native:new-native']);
    replacement!.release();
    clock.mockReturnValue(now + duration);
    const [existing, fresh] = await Promise.all([
      acquireSubscriptionAccount('openai', model, ['task:old', 'native:new-native'], false, { includeApiKeys: true, resuming: true }),
      acquireSubscriptionAccount('openai', model, ['task:new'], false, { includeApiKeys: true }),
    ]);
    expect(existing?.apiConnectionId).toBe(connection);
    expect(fresh?.accountId).toBe('default');
    existing?.release();
    fresh?.release();
  } finally {
    clock.mockRestore();
    random.mockRestore();
    setCustomProviderKeyReader(() => null);
  }
});

it.skipIf(process.env.CINDY_VERIFY_POOL_LOOPBACK !== '1').each([
  { mode: 'guest', rejection: 401, code: 'invalid_api_key' },
  { mode: 'guest', rejection: 429, code: 'credit_balance_exhausted' },
  { mode: 'paired', rejection: 401, code: 'invalid_api_key' },
  { mode: 'paired', rejection: 429, code: 'credit_balance_exhausted' },
  { mode: 'guest', rejection: 429, code: 'rate_limit_exceeded', nativeFirst: true },
  { mode: 'paired', rejection: 429, code: 'rate_limit_exceeded', nativeFirst: true },
  { mode: 'guest', rejection: 429, code: 'rate_limit_exceeded', nativeFirst: true, partialOutput: true },
  { mode: 'guest', rejection: 429, code: 'rate_limit_exceeded', nativeFirst: true, piFork: true },
  { mode: 'paired', rejection: 429, code: 'rate_limit_exceeded', nativeFirst: true, piFork: true },
])('handles a mixed $mode task over loopback after HTTP $rejection ($code, output=$partialOutput, piFork=$piFork)', async ({ mode, rejection, code, nativeFirst, partialOutput, piFork }) => {
  const invited = mode === 'guest';
  const share = { id: 'fixture-share', host: 'fixture-host', guest: 'fixture-guest', member: 'fixture-member' };
  const relay = await createRelayFixture(invited ? share : undefined);
  expect(new URL(relay.url).origin).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
  const executor = createClient(relay.url, share.host, true);
  const controller = createClient(relay.url, share.guest, false, { desktop: true });
  const destination = invited ? providerShareHostPeer(share.id, share.host) : share.host;
  const controllerPeer = invited ? providerShareGuestPeer(share.id, share.member, share.guest) : share.guest;
  const requests: Array<{ account: string; text: string; status: number }> = [];
  const upstream = createServer(async (req, res) => {
    if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== `127.0.0.1:${(upstream.address() as { port: number }).port}`) {
      res.writeHead(403).end();
      return;
    }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    const text = Buffer.concat(parts).toString();
    const account = req.url === '/key' ? (nativeFirst ? 'B' : 'A') : req.url === '/subscription' ? (nativeFirst ? 'A' : 'B') : '?';
    const status = account === '?' ? 400 : account === 'A' && text.includes('fixture-second-marker') ? rejection : 200;
    requests.push({ account, text, status });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? { text: `fixture-reply-${account}` } : { error: { code } }));
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const kind = piFork ? 'pi' as const : 'codex' as const;
  const model = piFork ? 'chatgpt/gpt-6' : 'gpt-6';
  const task = 'fixture-scoped-task';
  const providerId = 'openai';
  const credential = 'fixture-openai-key';
  const route = invited ? `share:${share.id}` : share.host;
  h.modelCacheRead.mockRejectedValue(Object.assign(new Error('synthetic missing file'), { code: 'ENOENT' }));
  h.pools.openai = { strategy: 'weighted', accounts: [{ ...account('default'), weight: nativeFirst ? 100 : 1 }] };
  h.apiMembers = [{ ...account('key-fixture'), weight: nativeFirst ? 1 : 100, connectionId: credential, providerId }];
  setCustomProviderKeyReader(id => id === credential ? 'synthetic-key' : null);
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.75);
  const offers = createProviderGroupGuestSwitch();
  const history: HandoffSourceMessage[] = [];
  const replies: string[] = [];
  const terminalErrors: Array<string | undefined> = [];
  let native = 0;
  let authorized = true;
  let live: Session | undefined;
  const pendingHandoff = createAgentHandoffPendingRegistry(async () => null, undefined,
    piFork ? async () => handoff => composeForkOriginHandoff('synthetic-parent', handoff) : undefined);
  if (piFork) {
    h.routeAllowed.mockImplementation((id, _options, caller) =>
      id === model && (caller === providerId || caller === credential));
    history.push({ role: 'assistant', content: 'earlier branch '.repeat(110_000), createdAt: 1 });
  }
  let sdkSessionId: string | null = null;
  const row = () => ({ id: task, status: 'active', agentKind: kind, model, providerId,
    agentDeviceId: route, remoteHostId: null, orcaRole: null, sdkSessionId });
  const log: Logger = { trace() {}, debug() {}, info: console.info, warn: console.warn, error: console.error, fatal() {}, child: () => log };
  const agent = withSubscriptionAccounts({ kind, startSession: async (options: StartSessionOptions) => {
    const events: AgentEvent[] = [];
    const path = options.providerId === credential ? '/key' : '/subscription';
    expect(options.model).toBe(piFork && path === '/key' ? 'gpt-6' : model);
    const url = new URL(path, `http://127.0.0.1:${(upstream.address() as { port: number }).port}`);
    if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw new Error('non-loopback fixture upstream');
    let closed = false;
    let wake: (() => void) | undefined;
    return { id: `loopback-native-${++native}`, agentKind: kind, model,
      setInteractionResolver() {}, abort: async () => {},
      close: async () => { closed = true; wake?.(); },
      send: async (input: { content: unknown }) => {
        const result = await fetch(url, { method: 'POST', body: extractPlainText(input.content), redirect: 'error' });
        const payload = await result.json() as { text?: string; error?: { code: string } };
        if (!result.ok) {
          if (path === '/key') h.apiAllowed = false;
          if (partialOutput)
            events.push({ type: 'text', source: kind, data: { text: 'fixture-visible-partial' } } as AgentEvent);
          events.push({ type: 'error', source: kind, data: { message: JSON.stringify(payload), errorStatus: result.status,
            ...(nativeFirst ? { sdkError: 'rate_limit' } : {}), isTerminal: true } } as AgentEvent);
        } else {
          events.push({ type: 'text', source: kind, data: { text: payload.text } } as AgentEvent,
            { type: 'done', source: kind, data: {} } as AgentEvent);
        }
        wake?.();
      },
      events: async function* () {
        while (!closed) {
          if (events.length) yield events.shift()!;
          else await new Promise<void>(resolve => { wake = resolve; });
        }
      },
    } as unknown as AgentSessionHandle;
  } } as unknown as BaseAgent);
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    runsRoot: '/synthetic-mixed-loopback', isAgentAvailable: () => true,
    isControllerAuthorized: peer => authorized && peer === controllerPeer, controllerTrust: () => invited ? 'guest' : 'owner',
    providerAccess: { resolve: async () => authorized ? providerId : null, isAllowed: () => authorized },
    bindGuestProviderRoute: async () => ({ routeToken: 'synthetic-route', modelIds: [model], release() {} }),
    captureOwner: () => h.owner, isOwnerCurrent: owner => owner === h.owner,
    canSwitchLocalAccount: ({ providerId: id, hostSessionId, model: name }) => canSwitchHostedSubscriptionAccount(id, hostSessionId, name),
    groupRelay: { plan: async () => null, connect: () => { throw new Error('no computer group'); },
      noteStartFailure: () => false, noteRunFailure: () => false,
      trackRun: () => ({ setRunning() {}, release() {} }), forget: async () => {} },
    startHosted: input => agent.startSession({ ...input.options, sessionId: input.hostSessionId,
      workingDir: input.shadowDir, deviceHosted: { ...input.workspace, guest: invited } } as StartSessionOptions),
  });
  executor.client.onFrame(frame => {
    if (!frame.src || !frame.id) return;
    const { src, id } = frame;
    if (frame.kind === 'link-open') executor.client.sendLinkAccept(src, id, { appVersion: 'fixture', allowlistHash: 'fixture' });
    if (frame.kind !== 'invoke') return;
    const payload = frame.payload as InvokePayload;
    if (payload.channel === 'maker:subscription-accounts') {
      const query = payload.args[0] as Parameters<typeof readSubscriptionSessionAccount>[1];
      void readSubscriptionSessionAccount('openai', query, { remote: true, ownComputer: true }).then(result => {
        executor.client.sendInvokeResult(src, id, { ok: true, result });
      });
      return;
    }
    void host.handle(src, payload.args[0]).then(result => {
      executor.client.sendInvokeResult(src, id, { ok: true, result: result ?? null });
    }, error => {
      executor.client.sendInvokeResult(src, id, { ok: false, error: { code: 'IPC_ERROR', message: String(error) } });
    });
  });
  const invoke: ConstructorParameters<typeof RemoteAgentPoller>[0] = async (args, options) => {
    const reply = await controller.client.invoke(destination, { channel: 'maker:remote-agent', args }, undefined,
      { beforeDispatch: options?.beforeDispatch });
    if (!reply.ok) throw new Error(reply.error.message);
    return reply.result;
  };
  const invokeAccount: Parameters<typeof probeSubscriptionAccountHandoff>[2] = (id, channel, args, options) =>
    controller.client.invoke(id, { channel, args }, undefined, { preSend: options?.preSend });
  const poller = new RemoteAgentPoller(invoke);
  const open = async () => {
    const handle = await startRemoteAgentSession(kind, { sessionId: task, model, providerId, workingDir: '/controller/work' }, {
      invoke, poller, log, rgPath: 'rg', newId: randomUUID,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [], isGitRepo: async () => false,
      ...(invited ? { groupSwitch: { token: offers.takeForOpen(task), offer: token => offers.offer(task, token) } } : {}),
    });
    offers.release(task);
    sdkSessionId = handle.id;
    const session = new Session({ id: task, agentKind: kind, permissionMode: 'bypassPermissions',
      workDir: '/controller/work', agentDeviceId: route, handle, capabilities: {} as never, logger: log });
    live = session;
    session.onEvent(event => {
      if (event.type === 'text') {
        const text = (event.data as { text: string }).text;
        if (text) {
          replies.push(text);
          history.push({ role: 'assistant', content: text, createdAt: Date.now() });
        }
      }
      if (event.type === 'done') coordinator.onTurnEvent(task, 'done', undefined, undefined, event);
      if (event.type === 'error' && (event.data as { isTerminal?: boolean }).isTerminal) {
        const { message, ...signals } = event.data as { message?: string; errorStatus?: number };
        terminalErrors.push(message);
        coordinator.onTurnEvent(task, 'error', message, signals, event);
      }
    });
    return session;
  };
  const directory = createProviderGroupDirectory({ listLocalProviders: async () => [], localDeviceName: () => 'guest',
    listDevices: async () => [], readDeviceProviders: async () => [], listReceivedShares: () => [],
    isMobilePlatform: () => false, now: Date.now });
  const router = createProviderGroupRouter({ directory, readGroup: () => null, listBindings: () => ({}),
    isTurnRunning: () => false, now: Date.now });
  const relocate = async (retryClientId?: string, assertCurrent?: () => void) => {
    const current = live;
    await relocateForFreshStart({
      getSessionRow: async () => row(), listMessagesForHandoff: async () => history,
      applyAgentSwitchToDb: async (_task, patch) => { sdkSessionId = patch.sdkSessionId ?? null; },
      setSessionProvider() {},
      insertBoundaryMessage: async () => 'boundary', setPendingHandoff: pendingHandoff.set,
      applyResumeFallbackAtomically: async () => {}, log,
    }, { sessionId: task, agentDeviceId: route, providerId, sharedRelocation: true, retryClientId, assertCurrent });
    await current?.close();
    live = undefined;
  };
  const service = createProviderGroupService({ router, directory, readGroup: () => null,
    readBinding: () => null, writeBinding: async () => {}, isReleased: () => false, markReleased: async () => {},
    readSessionRow: async () => row(), resolveImplicitProvider: async () => providerId,
    persistRoute: async () => {}, hasAssistantHistory: async () => replies.length > 0, isFailoverEligible: async () => authorized,
    leaseRecovery: (...args) => coordinator.leaseUsageLimitRecovery(...args),
    isLeaseCurrent: (...args) => coordinator.isRecoveryLeaseCurrent(...args),
    rearmContinue: (...args) => coordinator.rearmUsageLimitWait(...args),
    cancelContinue: (...args) => coordinator.cancelUsageLimitWait(...args),
    isTurnRunning: () => live?.isTurnRunning() ?? false, hasLiveSession: () => !!live,
    continueSession: (id, token, info) => coordinator.continueAfterProviderGroupRecovery(id, token, info),
    readAccountSwitch: async () => readSubscriptionAccountSwitch(task, async () => row(), invokeAccount),
    fallback: () => {}, readResetAt: () => null, now: Date.now, guestSwitch: offers, log,
    switchAgentLocation: async (_id, _route, options) => {
      const recovery = options?.recoveryToken === undefined ? null
        : coordinator.snapshotUsageLimitRecovery(task, options.recoveryToken);
      await relocate(recovery?.item.retrySourceClientId ?? recovery?.item.clientId,
        () => { if (!options?.isCurrent?.()) throw new Error('superseded'); });
    },
  });
  const tx = sharedAccountSendTransaction({
    getSession: () => live,
    bootstrapSession: async () => ({ session: await open(), didInjectOrcaInstructions: false, didInjectProjectContext: false }),
    prepareUnhealthySession: async (_id, retry) => {
      if (!invited && await probeSubscriptionAccountHandoff(task, row(), invokeAccount))
        await relocate(retry?.userClientId);
    },
    peekPendingHandoff: pendingHandoff.peek, consumePendingHandoff: pendingHandoff.consume,
    createDbMessage: async (_id, message) => {
      if (message.role === 'user') history.push({ role: 'user', clientId: message.clientId, content: message.content, createdAt: Date.now() });
    },
    readScheduledPermissions: async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false }),
  });
  const coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: async (...args) => (await tx.sendToAgentAccepted(...args)).outcome,
    steerToAgent: async () => {}, abortSession: async () => {}, touchUserSend: async () => {}, createUserMessage: vi.fn(),
    isTurnRunning: () => live?.isTurnRunning() ?? false, hasPendingInteraction: () => false,
    getAgentKind: () => kind, getSdkSessionId: async () => sdkSessionId ?? undefined,
    getTurnGeneration: () => live?.getTurnGeneration() ?? null, getTurnSessionIdentity: () => live ?? null,
    hasAssistantProgressAfter: async () => false, emitProjection: () => {}, persistTerminalSendError: vi.fn(),
    providerGroupSwitchCandidate: (id, signals) => service.mayHandleTurnError(id, signals) ? providerGroupSwitchCause(signals, 'run') : null,
    onUsageLimitedTurnError: (id, signals, _item, token) => { void service.onTurnError(id, signals, token); },
  });
  const enqueue = (clientId: string, text: string) => coordinator.enqueue(task, {
    clientId, text, persistedContent: text, model, effort: 'medium', permissionMode: 'default', workingDir: '/controller/work',
    createOpts: { agentKind: kind, model, workingDir: '/controller/work', permissionMode: 'bypassPermissions' },
    chatMessage: { clientId, role: 'user', content: text, isStreaming: false, createdAt: new Date().toISOString() },
  }, { manualUiSend: true });
  try {
    executor.client.start();
    controller.client.start();
    await vi.waitFor(() => expect([executor.client.getStatus(), controller.client.getStatus()]).toEqual(['online', 'online']));
    await open();
    enqueue('first', 'fixture-first-marker');
    await vi.waitFor(() => expect(replies).toEqual(['fixture-reply-A']));
    await vi.waitFor(() => expect(live?.isTurnRunning()).toBe(false));
    enqueue('second', 'fixture-second-marker');
    if (partialOutput) {
      await vi.waitFor(() => expect(terminalErrors).toHaveLength(1));
      expect(replies).toEqual(['fixture-reply-A', 'fixture-visible-partial']);
      expect(requests.map(({ account, status }) => [account, status])).toEqual([['A', 200], ['A', rejection]]);
      expect(h.bindings.get(`task:${hostSessionIdFor(controllerPeer, task)}`)?.accountId).toBe('default');
      expect(offers.hasOffer(task)).toBe(false);
      return;
    }
    await vi.waitFor(() => expect(replies).toEqual(['fixture-reply-A', 'fixture-reply-B']), { timeout: 5_000 });
    expect(requests.map(({ account, status }) => [account, status])).toEqual([['A', 200], ['A', rejection], ['B', 200]]);
    expect(requests[2].text).toContain('fixture-first-marker');
    expect(requests[2].text).toContain('fixture-reply-A');
    if (piFork) expect(requests[2].text).toContain('synthetic-parent');
    expect(requests[2].text.match(/fixture-second-marker/g)).toHaveLength(1);
    expect(h.bindings.get(`task:${hostSessionIdFor(controllerPeer, task)}`)?.accountId).toBe(nativeFirst ? 'key-fixture' : 'default');
    await vi.waitFor(() => expect(live?.isTurnRunning()).toBe(false));
    authorized = false;
    await expect(live!.send('fixture-revoked-existing')).rejects.toThrow(/REMOTE_AGENT_UNAVAILABLE|REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
    await expect(open()).rejects.toThrow(/REMOTE_AGENT_UNAVAILABLE|REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
    expect(requests).toHaveLength(3);
    expect(relay.frames.some(frame => frame.kind === 'invoke' && (invited
      ? frame.providerShare?.shareId === share.id : !frame.providerShare))).toBe(true);
    console.info('mixed pool loopback', { mode, kind, upstream: requests.map(({ account, status }) => [account, status]),
      frames: relay.frames.filter(frame => frame.kind === 'invoke').length, revokedRequests: requests.length - 3 });
  } finally {
    await live?.close();
    await host.dispose();
    random.mockRestore();
    setCustomProviderKeyReader(() => null);
    controller.close();
    executor.close();
    await relay.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
}, 20_000);

it.each(['guest-auth', 'guest-credit', 'paired-credit'] as const)(
  'continues a mixed account task through the remote host (%s)', async scenario => {
    h.modelCacheRead.mockRejectedValue(Object.assign(new Error('synthetic missing file'), { code: 'ENOENT' }));
    const guest = scenario.startsWith('guest');
    const model = 'gpt-6';
    const credential = 'fixture-openai-key';
    const task = 'mixed-controller-task';
    const peer = guest ? providerShareGuestPeer('fixture-share', 'fixture-member', 'fixture-device') : 'paired-fixture';
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.apiMembers = [{ ...account('key-fixture'), connectionId: credential, providerId: 'openai' }];
    setCustomProviderKeyReader(id => id === credential ? 'synthetic-key' : null);
    const requests: Array<{ connection: string; text: string }> = [];
    let authorized = true;
    let token: string | undefined;
    let sequence = 0;
    const clients: RemoteAgentRunClient[] = [];
    const events: AgentEvent[] = [];
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async (options: StartSessionOptions) => {
      const queue: AgentEvent[] = [];
      let wake: (() => void) | undefined;
      let closed = false;
      const connection = options[NATIVE_SUBSCRIPTION_ACCOUNT] ? 'subscription' : options.providerId!;
      return { id: `mixed-native-${++sequence}`, agentKind: 'codex', model,
        setInteractionResolver() {}, abort: async () => {},
        close: async () => { closed = true; wake?.(); },
        send: async (input: { content: string }) => {
          requests.push({ connection, text: input.content });
          if (connection === credential && input.content === 'second-input') {
            h.apiAllowed = false;
            queue.push({ type: 'error', source: 'codex', data: { isTerminal: true,
              ...(scenario === 'guest-auth' ? { errorStatus: 401, message: 'invalid_api_key' }
                : { errorStatus: 429, message: '{"error":{"code":"credit_balance_exhausted"}}' }),
            } } as AgentEvent);
          } else queue.push({ type: 'done', source: 'codex', data: {} } as AgentEvent);
          wake?.();
        },
        events: async function* () {
          while (!closed) {
            if (queue.length) yield queue.shift()!;
            else await new Promise<void>(resolve => { wake = resolve; });
          }
        },
      } as unknown as AgentSessionHandle;
    } } as unknown as BaseAgent);
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot: '/synthetic-mixed-group', isAgentAvailable: () => true,
      isControllerAuthorized: () => authorized, controllerTrust: () => guest ? 'guest' : 'owner',
      providerAccess: { resolve: async () => authorized ? 'openai' : null, isAllowed: () => authorized },
      bindGuestProviderRoute: async () => ({ routeToken: 'synthetic-route', modelIds: [model], release() {} }),
      captureOwner: () => h.owner, isOwnerCurrent: owner => owner === h.owner,
      canSwitchLocalAccount: ({ providerId, hostSessionId, model }) => canSwitchHostedSubscriptionAccount(providerId, hostSessionId, model),
      groupRelay: { plan: async () => null, connect: () => { throw new Error('no computer group'); },
        noteStartFailure: () => false, noteRunFailure: () => false,
        trackRun: () => ({ setRunning() {}, release() {} }), forget: async () => {} },
      startHosted: input => agent.startSession({ ...input.options, sessionId: input.hostSessionId,
        workingDir: input.shadowDir, deviceHosted: { ...input.workspace, guest } } as StartSessionOptions),
    });
    const poller = new RemoteAgentPoller(async args => {
      const result = await host.handle(peer, JSON.parse(JSON.stringify(args[0])));
      return JSON.parse(JSON.stringify(result ?? null));
    });
    const open = async (selectedModel = model, capability?: string) => {
      const active = new RemoteAgentRunClient(randomUUID(), poller, {
        onEvent: event => events.push(event as AgentEvent),
        onState: state => takeGroupSwitchState(state, value => { token = value; }),
        onRequest: async () => ({ type: 'callback', value: undefined }), onWs() {}, onClosed() {},
      }, randomUUID);
      clients.push(active);
      await active.open('codex', { sessionId: task, virtualWorkspace: true,
        options: { model: selectedModel, providerId: 'openai' },
        ...(guest ? { acceptsGroupSwitch: true, ...(capability ? { groupSwitchToken: capability } : {}) } : {}),
        workspace: { workingDir: '/controller/work', platform: 'darwin', shell: 'bash' },
        projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [] });
      return active;
    };
    try {
      const first = await open();
      await first.call('send', [{ type: 'user', content: 'first-input' }]);
      await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
      await first.call('send', [{ type: 'user', content: 'second-input' }]);
      await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
      if (guest) expect(token).toBeTypeOf('string');
      await first.close('close', 'navigation');
      const replacement = await open(model, token);
      await replacement.call('send', [{ type: 'user', content: 'first-input\nsecond-input' }]);
      expect(requests).toEqual([
        { connection: credential, text: 'first-input' },
        { connection: credential, text: 'second-input' },
        { connection: 'subscription', text: 'first-input\nsecond-input' },
      ]);
      expect(h.bindings.get('native:mixed-native-1')?.accountId).toBe('key-fixture');
      expect(h.bindings.get('native:mixed-native-2')?.accountId).toBe('default');
      await replacement.close('close', 'navigation');
      authorized = false;
      await expect(open()).rejects.toThrow();
      expect(requests).toHaveLength(3);
    } finally {
      for (const client of clients) client.abandon('test-finished');
      await host.dispose();
      setCustomProviderKeyReader(() => null);
    }
  },
);
describe('accepted subscription route handoff before queued dispatch', () => {
  it.each(['executor', null])('keeps the remote-group source when execution is on %s', async agentDeviceId => {
    const id = 'remote-assignment';
    clearAllSessionRuntimeControlStates();
    try {
      acceptSessionRuntimeMutation({ sessionId: id, source: 'fallback', deferred: false, profile: {
        agentKind: 'claude-code', agentDeviceId, providerId: 'controller-provider',
        model: 'claude-model', effort: null, fastMode: false,
      } });
      const probe = vi.fn(async () => false);
      const row = { status: 'active', agentKind: 'cc', agentDeviceId, remoteHostId: null,
        providerId: 'assigned-provider', model: 'claude-model', sdkSessionId: 'remote-native', clearedAt: null };
      await sharedAccountHandoffProbe(probe, 'group-owner')(id, row);
      expect(probe).toHaveBeenCalledWith(id, expect.objectContaining(row), expect.any(Function));
    } finally { clearAllSessionRuntimeControlStates(); }
  });
  it.each(['agent', 'fallback', 'unchanged', 'deferred', 'unavailable', 'cancelled', 'owner-changed', 'worker', 'worker-retry'] as const)(
    'preserves native ownership and dispatches the queue head once (%s)', async mode => {
      const id = 'accepted-route';
      clearAllSessionRuntimeControlStates();
      h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
      await runSubscriptionAccountCommand({ action: 'place', providerId: 'anthropic', accountId: 'second', target: null });
      const target = Object.keys(h.created)[0]!;
      const old = await acquireSubscriptionAccount('anthropic', 'claude-model', [`task:${id}`]);
      await old!.bind([`task:${id}`, 'native:old-native']);
      old!.release();
      const row = { id, status: 'active', source: 'desktop', agentKind: 'cc', providerId: 'anthropic',
        model: 'claude-model', sdkSessionId: 'old-native' as string | null, clearedAt: null, remoteHostId: null,
        agentDeviceId: null, contextTokens: 10, contextWindow: 200_000, workingDir: '/synthetic/work' };
      const profile = { agentKind: 'claude-code' as const, providerId: target, model: row.model, effort: null, fastMode: false };
      const worker = mode === 'worker' || mode === 'worker-retry';
      const unavailable = mode === 'unavailable' || mode === 'worker-retry';
      if (mode !== 'unchanged' && !worker) acceptSessionRuntimeMutation({ sessionId: id,
        source: mode === 'agent' ? 'agent' : 'fallback', profile, deferred: mode === 'deferred' });
      if (unavailable) h.pools.anthropic.accounts[1]!.paused = true;
      let handoff: string | null = null;
      let live: Session | undefined;
      let endEvents!: () => void;
      const eventsEnded = new Promise<void>(resolve => { endEvents = resolve; });
      const sent = vi.fn(async () => {});
      const nativeStart = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'new-native',
        send: sent, close: async () => { endEvents(); }, abort: async () => {}, events: async function* () { await eventsEnded; },
        setInteractionResolver() {},
      } as unknown as AgentSessionHandle));
      const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: nativeStart } as unknown as BaseAgent);
      const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
      const commits = vi.fn(async (_id: string, _handoff: string) => { row.sdkSessionId = null; });
      const rollover = createContextOverflowRollover({
        getSessionRow: async () => ({ ...row }),
        needsNativeSessionHandoff: sharedAccountHandoffProbe((taskId, state) => {
          const result = probeSubscriptionAccountHandoff(taskId, state);
          if (mode === 'owner-changed') {
            h.owner = 'next-owner';
            clearAllSessionRuntimeControlStates();
          }
          return result;
        }),
        listMessages: async () => {
          if (mode === 'cancelled') rollover.cancelRecovery(id);
          return [{ role: 'user', content: 'Remember prior work', clientId: 'prior-user', createdAt: 1 },
            { role: 'assistant', content: 'Step one completed', clientId: 'prior-reply', createdAt: 2 }];
        },
        findLatestRebuildMeta: async () => null, getLiveSession: () => live,
        closeSession: async () => { await live?.close(); live = undefined; },
        drainPersistQueue: async () => {}, commitRebuild: commits,
        setPendingHandoff: (_id, text) => { handoff = text; },
        replayUserMessage: async () => { throw new Error('Pre-send handoff must not replay'); },
        withCloseSuppressed: (_id, run) => run(), log: { info() {}, warn() {} },
      });
      const persisted = vi.fn(async () => {});
      const wiring = sharedAccountRegisterWiring({
        getSessionRowSnapshotStrict: async () => row,
        setSdkSessionId: nativeId => { row.sdkSessionId = nativeId; },
        applySessionRuntimeOverrideForStart,
        admitLocalSessionRoute: async () => {},
        createSessionWithRuntimePlugins: async (opts: StartSessionOptions) => {
          const handle = await agent.startSession({ ...opts, sessionId: id });
          return live = new Session({ id, agentKind: 'claude-code', permissionMode: 'bypassPermissions',
            workDir: row.workingDir, handle, capabilities: {} as never,
            logger });
        },
      });
      const pendingSwitches = createPendingAgentSwitchRegistry();
      const switchDeps = {
        pendingSwitches,
        getLiveSession: () => live,
        selectSameAgentModel: async () => {
          acceptSessionRuntimeMutation({ sessionId: id, source: 'agent', profile, deferred: false });
          return {};
        },
        bootstrapSwitchedSession: async () => {
          await agent.startSession({ sessionId: id, providerId: target, model: row.model,
            workingDir: row.workingDir, resumeSessionId: row.sdkSessionId ?? undefined } as StartSessionOptions);
        },
        log: logger,
      } as unknown as MakerSessionAgentSwitchHandlerDeps;
      const transaction = sharedAccountSendTransaction({ ...wiring,
        applyPendingAgentSwitch: taskId => applyPendingAgentSwitchIfIdle(switchDeps, taskId),
        getSession: () => live, prepareUnhealthySession: taskId => rollover.prepareUnhealthySession(taskId),
        readScheduledPermissions: async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false }),
        peekPendingHandoff: async () => handoff, consumePendingHandoff: () => { handoff = null; },
        createDbMessage: persisted, reconcileCreateOptsWithDb: async (_id, opts) => {
          opts.providerId = row.providerId; opts.resumeSessionId = row.sdkSessionId ?? undefined;
        },
      });
      const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (...args) => (await transaction.sendToAgentAccepted(...args)).outcome);
      const coordinator = new AgentInputCoordinator({ sendToAgent: send, steerToAgent: async () => {}, closeSessionForRebuild: async () => {},
        abortSession: async () => {}, touchUserSend: async () => {},
        createUserMessage: async () => { throw new Error('The send transaction owns user persistence'); },
        isTurnRunning: () => live?.isTurnRunning() ?? false, hasPendingInteraction: () => false,
        getAgentKind: () => 'claude-code', getSdkSessionId: async () => live?.sdkSessionId,
        getTurnGeneration: () => live?.getTurnGeneration() ?? null, getTurnSessionIdentity: () => live ?? null,
        emitProjection() {},
      });
      try {
        const text = worker ? 'ORCA-15609-UNIQUE' : 'Continue remaining work';
        if (worker) {
          await pendingSwitches.set(id, { sameAgentSelection: true, runtimeSource: 'agent',
            targetAgentKind: 'claude-code', model: row.model, providerId: target });
          const createOpts = { agentKind: 'claude-code' as const, workingDir: row.workingDir,
            model: row.model, permissionMode: 'bypassPermissions' as const, orcaRole: 'worker' as const };
          const dispatcher = createOrcaInterAgentDispatcher({
            planOrcaRosterNote: async () => null,
            createId: () => 'head-once', getSessionMeta: async () => createOpts,
            getSessionRowSnapshot: async () => ({ title: null, status: 'active', userSendAt: null }),
            getLiveSession: () => live, hasSavedModelChoice: async () => false,
            hasPendingSameAgentSelection: taskId => pendingSwitches.get(taskId)?.sameAgentSelection === true,
            hasPendingAgentSwitch: taskId => !!pendingSwitches.get(taskId),
            applyPendingAgentSwitch: taskId => applyPendingAgentSwitchIfIdle(switchDeps, taskId, { bootstrapAfterSwitch: true }),
            shouldQueueNewTurn: () => false, hasSendToSessionLock: () => false,
            buildCreateOptsForQueuedSession: async () => createOpts,
            enqueueQueuedMessage: (taskId, item) => { coordinator.enqueue(taskId, item); },
            reserveNextQueuedMessage: vi.fn(), sendToSessionInternal: vi.fn(),
            createDbMessage: persisted, beginDirectTurnChangeSet: vi.fn(), abortDirectTurnChangeSet: vi.fn(),
            resolveWorkerSenderLabel: async (_id, fallback) => fallback, isSessionRunningError: () => false,
            log: logger,
          });
          expect(await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: id, rawContent: text, source: 'lead', senderLabel: 'Lead', workerId: 'w1',
            meta: { source: 'orca', context: 'worker-account-handoff' },
          })).toMatchObject({ ok: true, mode: 'queued', clientId: 'head-once' });
        } else coordinator.enqueue(id, { clientId: 'head-once', text, persistedContent: text,
          model: row.model, effort: 'medium', workingDir: row.workingDir, permissionMode: 'bypassPermissions',
          createOpts: { agentKind: 'claude-code', model: row.model, providerId: row.providerId,
            workingDir: row.workingDir, permissionMode: 'bypassPermissions' },
          chatMessage: { clientId: 'head-once', role: 'user', content: text, isStreaming: false, createdAt: new Date().toISOString() },
        }, { manualUiSend: true });
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        const outcome = await send.mock.results[0]!.value.catch((error: Error) => error);
        if (unavailable || mode === 'cancelled' || mode === 'owner-changed') {
          expect(outcome).toBeInstanceOf(Error);
          expect((outcome as Error).message).toMatch(unavailable ? /No subscription account/
            : mode === 'cancelled' ? /aborted/ : /owner changed/);
          expect(nativeStart).not.toHaveBeenCalled();
          expect(commits).not.toHaveBeenCalled();
          expect(sent).not.toHaveBeenCalled();
          expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual(['head-once']);
          if (unavailable) {
            h.pools.anthropic.accounts[1]!.paused = false;
            await coordinator.retryLastError(id);
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
            await send.mock.results[1]!.value;
            expect(nativeStart).toHaveBeenCalledOnce();
            expect(nativeStart.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/second');
            expect(nativeStart.mock.calls[0]![0].resumeSessionId).toBeUndefined();
            expect(commits).toHaveBeenCalledOnce();
            expect(sent).toHaveBeenCalledOnce();
            expect(JSON.stringify(sent.mock.calls)).toContain(text);
            expect(persisted).toHaveBeenCalledOnce();
            expect(persisted.mock.calls[0]).toEqual(expect.arrayContaining([
              id, expect.objectContaining({ clientId: 'head-once' }),
            ]));
            expect(coordinator.getProjection(id).pendingQueue).toEqual([]);
          }
        } else {
          expect(nativeStart, JSON.stringify(outcome)).toHaveBeenCalledOnce();
          const switched = mode === 'agent' || mode === 'fallback' || worker;
          expect(commits).toHaveBeenCalledTimes(switched ? 1 : 0);
          expect(nativeStart.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir)
            .toBe(switched ? 'anthropic/second' : 'anthropic/default');
          expect(nativeStart.mock.calls[0]![0].resumeSessionId).toBe(switched ? undefined : 'old-native');
          expect(sent, JSON.stringify(outcome)).toHaveBeenCalledOnce();
          expect(JSON.stringify(sent.mock.calls)).toContain(text);
          if (switched) expect(JSON.stringify(sent.mock.calls)).toContain('Step one completed');
          expect(persisted).toHaveBeenCalledOnce();
          expect(persisted.mock.calls[0]).toEqual(expect.arrayContaining([
            id, expect.objectContaining({ clientId: 'head-once' }),
          ]));
          expect(coordinator.getProjection(id).pendingQueue).toEqual([]);
          expect(h.bindings.get('native:new-native')?.accountId).toBe(switched ? 'second' : 'default');
        }
        expect(row.providerId).toBe('anthropic');
        expect(h.bindings.get('native:old-native')?.accountId).toBe('default');
      } finally {
        endEvents();
        await live?.close();
        clearAllSessionRuntimeControlStates();
      }
    });
});

it('dispatches to the idle sibling through the real remote host rather than the busier single account', async () => {
  h.pools.anthropic!.accounts = ['default', 'second', 'third'].map(id => ({ ...account(id), limit: 16 }));
  h.created['anthropic-single'] = { kind: 'anthropic', name: 'Single', account: 'third' };
  h.placement['anthropic:third'] = 'anthropic-single';
  const held = await Promise.all([
    ...Array.from({ length: 4 }, (_, i) => acquireSubscriptionAccount('anthropic', 'claude-sonnet-5', [`a${i}`], false, { accountId: 'default' })),
    ...Array.from({ length: 3 }, (_, i) => acquireSubscriptionAccount('anthropic-single', 'claude-sonnet-5', [`b${i}`])),
  ]);
  const config = normalizeProviderGroupConfig({ members: [{ kind: 'local' },
    { kind: 'device', agentDeviceId: 'b', providerId: 'anthropic-single' }] }, 'anthropic')!;
  const views = (id: string) => [{ id, name: id, connected: true, agents: ['claude-code'],
    models: { 'claude-code': [{ id: 'claude-sonnet-5', name: 'Sonnet', efforts: [], defaultEffort: null }] },
    runningTurns: id === 'anthropic' ? 4 : 3, routing: { 'claude-code': {} },
  } as unknown as ProviderView];
  const directory = createProviderGroupDirectory({ listLocalProviders: async () => views('anthropic'),
    localDeviceName: () => 'A', localRunning: async () => 4,
    listDevices: async () => [{ deviceId: 'b', name: 'B', online: true, platform: 'darwin', appVersion: '1.0.0',
      lastSeenAt: null, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false }],
    readDeviceProviders: async () => views('anthropic-single'), listReceivedShares: () => [],
    isMobilePlatform: () => false, now: () => Date.now(),
  });
  const router = createProviderGroupRouter({ directory, readGroup: () => config,
    listBindings: () => ({}), isTurnRunning: () => false, now: () => Date.now(),
    readPoolScheduling: (m, model, options) => readSubscriptionPoolScheduling(m.providerId, model, options),
  });
  let selected: string | undefined;
  const hosted: { lease: Awaited<ReturnType<typeof acquireSubscriptionAccount>> } = { lease: null };
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const,  isAgentAvailable: () => true, isControllerAuthorized: () => true,
    captureOwner: () => h.owner, isOwnerCurrent: owner => owner === h.owner, runsRoot: '/synthetic-host',
    startHosted: async input => {
      hosted.lease = await acquireSubscriptionAccount(input.options.providerId!, input.options.model, [], false, { remote: true, ownComputer: true });
      selected = hosted.lease?.accountId;
      return { id: 'native-synthetic', agentKind: input.kind, model: input.options.model,
        send: async () => {}, close: async () => { hosted.lease?.release(); }, abort: async () => {},
        events: async function* () {}, setInteractionResolver() {},
      } as unknown as AgentSessionHandle;
    },
  });
  try {
    const pick = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-sonnet-5', localTask: true });
    expect(pick.kind).toBe('member');
    if (pick.kind !== 'member') return;
    await host.handle('controller', { op: 'open', runId: '11111111-1111-4111-8111-111111111111', agentKind: 'claude-code',
      payload: { json: { sessionId: 'new-task', options: { providerId: pick.member.providerId, model: 'claude-sonnet-5' },
        workspace: { workingDir: '/controller/work', platform: 'darwin', shell: 'bash' }, projectFiles: [], ancestorFiles: [],
        personal: { files: [] }, mcpServers: [] } } });
    await vi.waitFor(() => expect(selected).toBeDefined());
    expect(selected).toBe('second');
    hosted.lease?.release();
    for (const entry of held) entry?.release();
    config.strategy = 'rotate';
    h.pools.anthropic!.strategy = 'rotate';
    const counts: Record<string, number> = { default: 0, second: 0, third: 0 };
    for (let i = 0; i < 60; i++) {
      const pick = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: 'claude-sonnet-5', localTask: true });
      expect(pick.kind).toBe('member');
      if (pick.kind !== 'member') continue;
      const lease = await acquireSubscriptionAccount(pick.member.providerId, 'claude-sonnet-5', []);
      expect(lease).not.toBeNull();
      if (lease) { counts[lease.accountId]++; lease.release(); }
    }
    expect(counts).toEqual({ default: 20, second: 20, third: 20 });
  } finally {
    await host.dispose();
    hosted.lease?.release();
    for (const entry of held) entry?.release();
  }
});

it.each(['paused', 'removed', 'signed-out', 'unknown', 'exhausted', 'cooling', 'full', 'all-full'] as const)(
  'excludes %s accounts from scheduling without hiding their quota', async state => {
    const model = 'claude-sonnet-5';
    const held: Array<Awaited<ReturnType<typeof acquireSubscriptionAccount>>> = [];
    if (state === 'paused') h.pools.anthropic!.accounts[0].paused = true;
    if (state === 'removed') h.pools.anthropic!.accounts.shift();
    h.read.mockImplementation(async (_kind: string, dir: string) => {
      if (dir.endsWith('default') && state === 'unknown') throw Error('unavailable');
      return { authenticated: !(dir.endsWith('default') && state === 'signed-out'), identity: dir };
    });
    const now = Date.now();
    h.usage.mockImplementation(async (_kind: string, dir: string) => ({ claudeUsage: {
      updatedAt: now, fiveHour: { utilization: state === 'exhausted' && dir.endsWith('default') ? 100 : 10,
        resetsAt: now / 1000 + 3600 }, sevenDay: null, scoped: [],
    } }));
    if (state === 'cooling') h.cooling = { anthropic: { default: { 'claude:sonnet': now + 60_000 } } };
    if (state === 'full' || state === 'all-full') {
      held.push(await acquireSubscriptionAccount('anthropic', model, [], false, { accountId: 'default' }));
      if (state === 'all-full') held.push(await acquireSubscriptionAccount('anthropic', model, [], false, { accountId: 'second' }));
    }
    try {
      expect(await readSubscriptionPoolScheduling('anthropic', model)).toMatchObject({
        accounts: state === 'all-full' ? 0 : 1, running: 0, totalRunning: held.length, full: state === 'all-full',
      });
      if (state === 'full') expect((await readSubscriptionPoolUsage('anthropic'))?.claudeUsage?.fiveHour?.utilization).toBe(10);
      if (state !== 'all-full') {
        const next = await acquireSubscriptionAccount('anthropic', model, []);
        expect(next?.accountId).toBe('second');
        next?.release();
      }
    } finally { for (const lease of held) lease?.release(); }
  },
);

it('explains an unbound task blocked by a model limit and a signed-out account', async () => {
  const until = Date.now() + 60_000;
  h.cooling = { anthropic: { default: { 'claude:fable': until } } };
  h.read.mockImplementation(async (_kind: string, dir: string) => ({
    authenticated: dir.endsWith('default'), identity: dir,
  }));
  await expect(acquireSubscriptionAccount('anthropic', 'claude-fable-5-2', []))
    .rejects.toThrow(new Error(`[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model\nresetAtMs=${until}\notherAccountSignedOut=true`));
  const lease = await acquireSubscriptionAccount('anthropic', 'claude-opus-5-5', []);
  expect(lease?.accountId).toBe('default');
  lease?.release();
});

it('keeps reserve checks in both account previews and actual assignment', async () => {
  const model = 'claude-sonnet-5';
  const now = Date.now();
  h.usage.mockImplementation(async (_kind: string, dir: string) => ({ claudeUsage: {
    updatedAt: now,
    fiveHour: { utilization: dir.endsWith('default') ? 95 : 20, resetsAt: now / 1000 + 3600 },
    sevenDay: null, scoped: [],
  } }));
  const reservePercent = 10;

  expect(await readSubscriptionPoolScheduling('anthropic', model)).toMatchObject({ accounts: 2, minWindowLeft: 5 });
  expect(await readSubscriptionPoolScheduling('anthropic', model, { reservePercent })).toMatchObject({
    accounts: 1, minWindowLeft: 80,
  });
  const lease = await acquireSubscriptionAccount('anthropic', model, [], false, { reservePercent });
  expect(lease?.accountId).toBe('second');
  lease?.release();
  await expect(acquireSubscriptionAccount('anthropic', model, [], false, { reservePercent, accountId: 'default' }))
    .rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
});

it('reads round capacity without advancing the account cursor or reserving a slot', async () => {
  h.pools.anthropic!.strategy = 'rotate';
  for (let i = 0; i < 2; i++) expect(await readSubscriptionPoolScheduling('anthropic', 'claude-sonnet-5'))
    .toMatchObject({ accounts: 2, running: 0, totalRunning: 0 });
  const first = await acquireSubscriptionAccount('anthropic', 'claude-sonnet-5', []);
  expect(first?.accountId).toBe('default');
  first?.release();
});

it.each(['full', 'cooling'] as const)('keeps %s account quota visible without using its urgency for new assignments', async state => {
  const now = Date.now();
  const model = 'claude-sonnet-5';
  h.usage.mockImplementation(async (_kind: string, dir: string) => ({ claudeUsage: {
    updatedAt: now, fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
    sevenDay: { utilization: dir.endsWith('default') ? 10 : 90, resetsAt: now / 1000 + 86400 }, scoped: [],
  } }));
  if (state === 'cooling') h.cooling = { anthropic: { default: { 'claude:sonnet': now + 60_000 } } };
  const held = state === 'full'
    ? await acquireSubscriptionAccount('anthropic', model, [], false, { accountId: 'default' }) : null;
  try {
    expect((await readSubscriptionPoolUsage('anthropic'))?.claudeUsage?.sevenDay?.utilization).toBe(10);
    const summary = await readSubscriptionPoolScheduling('anthropic', model);
    expect(summary).toMatchObject({ accounts: 1, running: 0 });
    expect(summary?.urgency).toBeLessThan(1);
  } finally { held?.release(); }
});

it.each(['anthropic', 'openai'] as const)('persists and restores every %s account with its own plan metadata', async provider => {
  h.pools[provider] = { strategy: 'rotate', accounts: [account('default'), account('second')] };
  h.read.mockImplementation(async (_provider: string, directory: string) => ({
    authenticated: true, identity: directory, plan: provider === 'anthropic' ? 'max' : 'plus',
    ...(provider === 'anthropic' ? { planTier: 'max_20x', planDisplayName: 'Ultra' } : { planType: 'plus' }),
  }));
  h.usage.mockImplementation(async (_provider: string, directory: string) => {
    const used = directory.endsWith('second') ? 42 : 12;
    const updatedAt = Date.now();
    return provider === 'anthropic'
      ? { claudeUsage: { updatedAt, fiveHour: { utilization: used }, sevenDay: null, scoped: [] } }
      : { codexUsage: { appServerBuckets: { codex: { limitId: 'codex', limitName: null, updatedAt,
        primary: { usedPercent: used, resetsAt: null, windowMinutes: 300 }, secondary: null } }, webSnapshot: null } };
  });
  const initial = await readSubscriptionPool(provider);
  expect(h.storedUsage.has(`${provider}:default`)).toBe(true);
  expect(h.storedUsage.has(`${provider}:second`)).toBe(true);
  if (provider === 'anthropic') expect(h.storedUsage.get('anthropic:second')).toMatchObject({
    subscriptionType: 'max', planTier: 'max_20x', planDisplayName: 'Ultra',
  });
  h.owner += ':restart';
  const authorized = h.read.getMockImplementation()!;
  h.read.mockRejectedValue(new Error('temporary authentication read failure'));
  expect((await readSubscriptionPool(provider)).accounts.every(a => a.usage === undefined)).toBe(true);
  h.read.mockImplementation(authorized);
  h.usage.mockRejectedValue(new Error('temporarily offline'));
  const restored = await refreshSubscriptionPool(provider, true);
  expect(restored.accounts.map(a => a.usage)).toEqual(initial.accounts.map(a => a.usage));
  expect(restored.accounts[1]).toMatchObject(provider === 'anthropic'
    ? { planTier: 'max_20x', planDisplayName: 'Ultra' } : { planType: 'plus' });
  h.owner += ':replacement';
  h.read.mockResolvedValue({ authenticated: true, identity: 'different-account' });
  expect((await readSubscriptionPool(provider)).accounts.every(a => a.usage === undefined)).toBe(true);
});

it.each(['Pro', undefined])('updates or clears the Claude display name without refreshing quota (%s)', async nextName => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  try {
    h.pools.anthropic = { strategy: 'order', accounts: [account('second')] };
    let planDisplayName: string | undefined = 'Ultra';
    h.read.mockImplementation(async () => ({ authenticated: true, identity: 'same@example.test',
      plan: 'pro', planTier: 'pro', planDisplayName }));
    h.usage.mockResolvedValue({ claudeUsage: { source: 'oauth-endpoint', updatedAt: now,
      fiveHour: { utilization: 10 }, scoped: [] } });
    expect((await readSubscriptionPool('anthropic')).accounts[0]).toMatchObject({ planDisplayName: 'Ultra' });
    planDisplayName = nextName;
    vi.setSystemTime(now + 31_000);
    const view = (await readSubscriptionPool('anthropic')).accounts[0];
    expect(view.planDisplayName).toBe(nextName);
    expect(view.usage?.claude?.planDisplayName).toBe(nextName);
    expect(h.storedUsage.get('anthropic:second')).toMatchObject({ subscriptionType: 'pro', planTier: 'pro', planDisplayName: nextName });
    expect(h.usage).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('distinguishes usage and load changes from sign-in, pause and removal', async () => {
  h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
  h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: true, identity: directory }));
  h.usage.mockImplementation(async (_kind: string, directory: string) => ({ claudeUsage: {
    updatedAt: Date.now(), fiveHour: { utilization: directory.endsWith('second') ? 10 : 100,
      resetsAt: Date.now() / 1000 + 3600 }, sevenDay: null, scoped: [],
  } }));
  const changed = vi.fn();
  const unsubscribe = onSubscriptionAccountsChanged(changed);
  const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet-5', []);
  try {
    expect(lease?.account.id).toContain('anthropic:second');
    expect(changed).toHaveBeenLastCalledWith('anthropic', undefined, 'load');
    observeSubscriptionAccountUsage(lease!.account, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.2 });
    expect(changed).toHaveBeenLastCalledWith('anthropic', undefined, 'usage');
    lease!.running(false);
    expect(changed).toHaveBeenLastCalledWith('anthropic', undefined, 'load');
    for (const command of [
      { action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'test-login' },
      { action: 'configure', providerId: 'anthropic', accountId: 'second', paused: true },
      { action: 'remove', providerId: 'anthropic', accountId: 'second' },
    ] satisfies SubscriptionAccountCommand[]) {
      changed.mockClear();
      await runSubscriptionAccountCommand(command);
      expect(changed).toHaveBeenLastCalledWith('anthropic', undefined, undefined);
    }
  } finally { lease?.release(); unsubscribe(); }
});

it('finishes account removal when clearing its custom name fails', async () => {
  h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
  h.accountNames['anthropic:second'] = '主力号';
  h.accountNameWriteFails = true;
  const changed = vi.fn();
  const unsubscribe = onSubscriptionAccountsChanged(changed);
  try {
    await expect(runSubscriptionAccountCommand({ action: 'remove', providerId: 'anthropic', accountId: 'second' }))
      .resolves.toBeDefined();
    expect(h.pools.anthropic?.accounts.map(a => a.id)).toEqual(['default']);
    expect(changed).toHaveBeenLastCalledWith('anthropic', undefined, undefined);
  } finally { unsubscribe(); }
});

describe('read-only subscription usage', () => {
  it('keeps catalog, cooling and usage reads available while provider writes are frozen', async () => {
    h.pools.anthropic = { strategy: 'rotate', accounts: [account('default')] };
    h.pools.openai = { strategy: 'rotate', accounts: [account('default')] };
    const { freezeDesktopProviders, runDesktopProviderWork } = await import('../../provider-group/writeBarrierCore.js');
    const freeze = freezeDesktopProviders();
    try {
      expect(() => isSubscriptionPoolAccountCooling('anthropic', 'default')).not.toThrow();
      expect(() => readSubscriptionPoolCodexModels('openai')).not.toThrow();
      expect(() => readSubscriptionPoolClaudeModels('anthropic')).not.toThrow();
      await expect(readSubscriptionPoolResetAt('anthropic', { agentKind: 'claude-code' })).resolves.toSatisfy(value => value === null || typeof value === 'number');
      await expect(runDesktopProviderWork(async () => 'write')).rejects.toThrow(/Provider writer not drained/);
    } finally {
      freeze.resume();
    }
  });

  it.each(['anthropic', 'openai'] as const)('projects each %s account without native identity or secret fields', async provider => {
    h.pools[provider] = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: true,
      identity: `${directory}@private.test`, plan: provider === 'anthropic' ? 'max' : 'plus',
      planTier: provider === 'anthropic' ? 'max_20x' : undefined,
      planDisplayName: provider === 'anthropic' ? 'Ultra' : undefined, accessToken: 'must-not-leak' }));
    const observedAt = Date.now() - 10_000;
    h.usage.mockImplementation(async (_kind: string, directory: string) => {
      const used = directory.endsWith('second') ? 74 : 12;
      return provider === 'anthropic'
        ? { claudeUsage: { source: 'oauth-endpoint', updatedAt: observedAt, fiveHour: { utilization: used, resetsAt: 9_999_999_999 },
          scoped: [{ modelDisplayName: 'Sonnet', utilization: used + 1 }], accountFingerprint: 'must-not-leak', accessToken: 'must-not-leak' } }
        : { codexUsage: { appServerBuckets: { codex: { limitId: 'codex', limitName: null, updatedAt: observedAt,
          primary: { usedPercent: used, windowMinutes: 300, resetsAt: 9_999_999_999 }, secondary: null,
          accessToken: 'must-not-leak' } }, webSnapshot: null } };
    });
    const result = await readSubscriptionUsage(provider);
    expect(result.accounts.map(a => [a.accountId, a.windows[0].usedPercent])).toEqual([['default', 12], ['second', 74]]);
    expect(result.accounts[0]).toMatchObject({ providerId: provider, provider, status: 'connected',
      plan: { type: provider === 'anthropic' ? 'max' : 'plus', tier: provider === 'anthropic' ? 'max_20x' : null }, usageStatus: 'available' });
    if (provider === 'anthropic') expect(result.accounts[0].plan).toHaveProperty('displayName', 'Ultra');
    else expect(result.accounts[0].plan).not.toHaveProperty('displayName');
    expect(result.accounts[0].windows[0]).toMatchObject({ windowMinutes: 300, resetsAt: 9_999_999_999 });
    expect(JSON.stringify(result)).not.toMatch(/must-not-leak|private\.test|directory|accountKey|accountFingerprint|accessToken/);
    const reads = h.usage.mock.calls.length;
    expect(await readSubscriptionUsage(provider)).toEqual(result);
    expect(h.usage).toHaveBeenCalledTimes(reads);
  });

  it('preserves unknown and stale readings without refreshing the observation time', async () => {
    h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: true, identity: directory }));
    const old = Date.now() - 600_000;
    h.usage.mockImplementation(async (_kind: string, directory: string) => directory.endsWith('second') ? {}
      : { claudeUsage: { source: 'oauth-endpoint', updatedAt: old, fiveHour: { utilization: 27, resetsAt: 1 } } });
    const result = await readSubscriptionUsage('anthropic');
    expect(result.accounts[0]).toMatchObject({ usageStatus: 'stale', updatedAt: old, windows: [{ usedPercent: 27, updatedAt: old }] });
    expect(result.accounts[1]).toMatchObject({ usageStatus: 'unavailable', updatedAt: null, windows: [], plan: { type: null, tier: null } });
    h.read.mockResolvedValue({ authenticated: false });
    await refreshSubscriptionPool('anthropic', true);
    expect((await readSubscriptionUsage('anthropic')).accounts.every(a => a.status === 'signed-out' && !a.windows.length)).toBe(true);
  });

  it.each(['anthropic', 'openai'] as const)('marks retained %s windows stale after partial events and an endpoint failure', async provider => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    try {
      h.pools[provider] = { strategy: 'rotate', accounts: [account('default')] };
      h.usage.mockResolvedValue(provider === 'anthropic'
        ? { claudeUsage: { source: 'oauth-endpoint', updatedAt: now,
          fiveHour: { utilization: 20, resetsAt: now / 1000 + 3600 },
          scoped: [{ modelDisplayName: 'Sonnet', utilization: 60, resetsAt: now / 1000 + 86400 }] } }
        : { codexUsage: { appServerBuckets: { codex: { limitId: 'codex', limitName: null, updatedAt: now,
          primary: { usedPercent: 20, windowMinutes: 300, resetsAt: now / 1000 + 3600 },
          secondary: { usedPercent: 60, windowMinutes: 10080, resetsAt: now / 1000 + 86400 } } }, webSnapshot: null } });
      expect((await readSubscriptionUsage(provider)).accounts[0].usageStatus).toBe('available');
      const lease = (await acquireSubscriptionAccount(provider, undefined, []))!;
      try {
        vi.setSystemTime(now + 600_000);
        observeSubscriptionAccountUsage(lease.account, provider === 'anthropic'
          ? { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: now / 1000 + 3600 }
          : { limitId: 'codex', primary: { usedPercent: 30, windowMinutes: 300, resetsAt: now / 1000 + 3600 } });
        h.usage.mockRejectedValue(new Error('endpoint unavailable'));
        const result = (await readSubscriptionUsage(provider)).accounts[0];
        const expectedUpdatedAt = provider === 'anthropic' ? now : null;
        expect(result).toMatchObject({ usageStatus: 'stale', updatedAt: expectedUpdatedAt });
        expect(result.windows.find(window => window.id === (provider === 'anthropic' ? 'weekly:Sonnet' : 'codex:secondary')))
          .toMatchObject({ usedPercent: 60, updatedAt: expectedUpdatedAt });
      } finally { lease.release(); }
    } finally { vi.useRealTimers(); }
  });

  it('keeps managed Claude accounts available with their original endpoint timestamp after partial SDK events within TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    const reset5h = Math.floor(now / 1000) + 3600;
    const reset7d = Math.floor(now / 1000) + 86400;
    try {
      h.pools.anthropic = { strategy: 'rotate', accounts: [account('second')] };
      h.usage.mockResolvedValue({
        claudeUsage: {
          source: 'oauth-endpoint',
          updatedAt: now,
          fiveHour: { utilization: 20, resetsAt: reset5h },
          sevenDay: { utilization: 45, resetsAt: reset7d },
          scoped: [{ modelDisplayName: 'Sonnet', utilization: 60, resetsAt: reset7d }],
        },
      });
      expect((await readSubscriptionUsage('anthropic')).accounts[0]).toMatchObject({
        accountId: 'second', usageStatus: 'available', updatedAt: now,
      });
      const lease = (await acquireSubscriptionAccount('anthropic', undefined, []))!;
      try {
        vi.setSystemTime(now + 30_000);
        observeSubscriptionAccountUsage(lease.account, {
          status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: reset5h,
        });
        vi.setSystemTime(now + 60_000);
        const withinTtl = (await readSubscriptionUsage('anthropic')).accounts[0];
        expect(withinTtl).toMatchObject({
          accountId: 'second',
          usageStatus: 'available',
          updatedAt: now,
          windows: [
            { id: 'five_hour', usedPercent: 20, updatedAt: now },
            { id: 'seven_day', usedPercent: 45, updatedAt: now },
            { id: 'weekly:Sonnet', usedPercent: 60, updatedAt: now },
          ],
        });
        vi.setSystemTime(now + 180_000);
        h.usage.mockRejectedValue(new Error('endpoint unavailable'));
        const expired = (await readSubscriptionUsage('anthropic')).accounts[0];
        expect(expired).toMatchObject({
          accountId: 'second',
          usageStatus: 'stale',
          updatedAt: now,
        });
      } finally { lease.release(); }
    } finally { vi.useRealTimers(); }
  });

  it('keeps header-only managed Claude accounts stale with null updatedAt when no oauth-endpoint read succeeded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    try {
      h.pools.anthropic = { strategy: 'rotate', accounts: [account('second')] };
      h.usage.mockRejectedValue(new Error('endpoint unavailable'));
      const lease = (await acquireSubscriptionAccount('anthropic', undefined, []))!;
      try {
        observeSubscriptionAccountUsage(lease.account, {
          status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: now / 1000 + 3600,
        });
        const result = (await readSubscriptionUsage('anthropic')).accounts[0];
        expect(result).toMatchObject({
          accountId: 'second',
          usageStatus: 'stale',
          updatedAt: null,
          windows: [{ id: 'five_hour', usedPercent: 30, updatedAt: null }],
        });
      } finally { lease.release(); }
    } finally { vi.useRealTimers(); }
  });

  it('keeps scoped windows of event-owned long-lived token accounts stale after partial SDK events', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    const reset7d = Math.floor(now / 1000) + 86400;
    try {
      h.pools.anthropic = { strategy: 'rotate', accounts: [account('second')] };
      h.read.mockResolvedValue({
        authenticated: true, identity: 'second@example.test',
        longLivedToken: { source: 'descriptor', storedLogin: false, version: 'descriptor:v1' },
      });
      h.usage.mockResolvedValue({
        claudeUsage: parseClaudeOAuthUsageResponse({
          limits: [{ kind: 'weekly_scoped', percent: 60, resets_at: reset7d, scope: { model: { display_name: 'Sonnet' } } }],
        }, now),
      });
      expect((await readSubscriptionUsage('anthropic')).accounts[0]).toMatchObject({
        accountId: 'second', usageStatus: 'available', updatedAt: now,
        windows: [{ id: 'weekly:Sonnet', usedPercent: 60, updatedAt: now }],
      });
      const lease = (await acquireSubscriptionAccount('anthropic', undefined, []))!;
      try {
        vi.setSystemTime(now + 30_000);
        observeSubscriptionAccountUsage(lease.account, {
          status: 'rejected', rateLimitType: 'seven_day', resetsAt: reset7d,
        });
        vi.setSystemTime(now + 60_000);
        const afterEvent = (await readSubscriptionUsage('anthropic')).accounts[0];
        expect(afterEvent).toMatchObject({
          accountId: 'second', usageStatus: 'stale', updatedAt: null,
          windows: [{ id: 'weekly:Sonnet', usedPercent: 60, updatedAt: null }],
        });
      } finally { lease.release(); }
    } finally { vi.useRealTimers(); }
  });

  it('matches UI deduplication only within the same provider and ChatGPT workspace', async () => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    h.read.mockResolvedValue({ authenticated: true, identity: 'same@example.test' });
    h.tokens.mockResolvedValue({ chatgptAccountId: 'same-workspace', canDispatch: () => true });
    expect((await readSubscriptionUsage('openai')).accounts.map(a => a.accountId)).toEqual(['default']);
    h.placement['openai:second'] = 'separate';
    expect((await readSubscriptionUsage()).accounts.filter(a => a.provider === 'openai')
      .map(a => [a.providerId, a.accountId])).toEqual([['openai', 'default'], ['separate', 'second']]);
  });

  it('only reads connected owner accounts and keeps custom provider placement', async () => {
    h.bound = false;
    h.placement['anthropic:second'] = 'my-claude';
    h.created['my-claude'] = { kind: 'anthropic', name: 'Private name', account: 'second' };
    expect((await readSubscriptionUsage()).accounts.map(a => [a.providerId, a.accountId])).toEqual([['my-claude', 'second']]);
    expect(h.read).toHaveBeenCalledTimes(1);
    expect((await readSubscriptionUsage('anthropic')).accounts).toEqual([]);
    expect((await readSubscriptionUsage('xai')).accounts).toEqual([]);
    await expect(readSubscriptionUsage('not-a-local-provider')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(readSubscriptionUsage('anthropic-sub-00000000')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each(['anthropic', 'openai'] as const)('reads a %s account through the provider id it had before joining the main pool', async provider => {
    const alias = `${provider}-sub-a1b2c3d4`;
    h.created[alias] = { kind: provider, name: 'Work', account: 'second' };
    h.placement[`${provider}:second`] = provider;
    const updatedAt = Date.now();
    h.pools[provider] = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: true, identity: directory,
      plan: provider === 'anthropic' ? 'max' : 'plus' }));
    h.usage.mockImplementation(async (_kind: string, directory: string) => {
      const used = directory.endsWith('second') ? 35 : 5;
      return provider === 'anthropic'
        ? { claudeUsage: { source: 'oauth-endpoint', updatedAt, fiveHour: { utilization: used, resetsAt: 9_999_999_999 } } }
        : { codexUsage: { appServerBuckets: { codex: { limitId: 'codex', limitName: null, updatedAt,
          primary: { usedPercent: used, windowMinutes: 300, resetsAt: 9_999_999_999 }, secondary: null } }, webSnapshot: null } };
    });
    const { accounts } = await readSubscriptionUsage(alias);
    expect(accounts).toMatchObject([{ accountId: 'second', providerId: provider, status: 'connected', windows: [{ usedPercent: 35 }] }]);
    const pooled = await readSubscriptionPoolUsage(alias);
    expect(provider === 'anthropic' ? pooled?.claudeUsage?.fiveHour?.utilization
      : pooled?.codexUsage?.appServerBuckets?.codex?.primary?.usedPercent).toBe(35);
    h.pools[provider]!.disconnected = true;
    expect((await readSubscriptionUsage(alias)).accounts).toEqual([]);
    expect(await readSubscriptionPoolUsage(alias)).toBeNull();
  });

  it.each(['remove', 'move', 'revoke'] as const)('drops a %s during another account read', async change => {
    let release!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    h.read.mockImplementation(async (_kind: string, directory: string) => {
      if (directory.endsWith('second')) { reached(); await pending; }
      return { authenticated: true, identity: directory };
    });
    const result = readSubscriptionUsage('anthropic');
    await waiting;
    if (change === 'remove') h.pools.anthropic!.accounts = [account('second')];
    else if (change === 'move') h.placement['anthropic:default'] = 'moved';
    else h.bound = false;
    release();
    expect((await result).accounts.map(a => a.accountId)).toEqual(['second']);
  });

  it('rejects a late read after the Cindy owner changes', async () => {
    h.read.mockImplementation(async () => { h.owner = 'another-owner'; return { authenticated: true }; });
    await expect(readSubscriptionUsage('anthropic')).rejects.toThrow('owner changed');
  });
});

it.each(['anthropic', 'openai'] as const)('leaves an emptied %s provider unavailable to fresh tasks after moving its only account', async provider => {
  h.pools[provider] = { strategy: 'expiring', accounts: [account('default')] };
  const old = await acquireSubscriptionAccount(provider, undefined, ['task:original']);
  await old!.bind(['task:original', 'native:original']); old!.release();
  await runSubscriptionAccountCommand({ action: 'place', providerId: provider, accountId: 'default', target: null });
  expect(hasConnectedSubscriptionPool(provider)).toBe(false);
  expect((await readSubscriptionPool(provider)).accounts).toEqual([]);
  await expect(acquireSubscriptionAccount(provider, undefined, [], false, { resuming: false })).rejects.toThrow();
  const start = vi.fn(async () => ({ id: 'resumed-original', send: async () => {}, close: async () => {} }));
  const agent = withSubscriptionAccounts({ kind: provider === 'anthropic' ? 'claude-code' : 'codex', startSession: start } as unknown as BaseAgent);
  await expect(agent.startSession({ providerId: provider, sessionId: 'brand-new' } as StartSessionOptions)).rejects.toThrow();
  expect(start).not.toHaveBeenCalled();
  const historical = await agent.startSession({ providerId: provider, sessionId: 'original', resumeSessionId: 'original' } as StartSessionOptions);
  await historical.close();
  expect(start).toHaveBeenCalledOnce();
  const resumed = await acquireSubscriptionAccount(provider, undefined, ['task:original', 'native:original'], false, { resuming: true });
  expect(resumed?.account.configDir).toBe(`${provider}/default`); resumed!.release();
});

it.each(['anthropic', 'openai'] as const)('removes the CLI-origin %s account and hands its task to the remaining account', async provider => {
  h.pools[provider] = { strategy: 'rotate', accounts: [account('default'), account('second')] };
  h.bindings.set('task:existing', { providerId: provider, accountId: 'default' });
  h.bindings.set('native:old', { providerId: provider, accountId: 'default' });
  const after = await runSubscriptionAccountCommand({ action: 'remove', providerId: provider, accountId: 'default' });
  expect(after.accounts.map(a => a.id)).toEqual(['second']);
  expect(h.storedUsage.get(`${provider}:default`)).toBeNull();
  let rebuilt = false;
  const row = { status: 'idle', providerId: provider, agentKind: provider === 'openai' ? 'codex' : 'claude-code',
    sdkSessionId: 'old', model: null } as SessionRowSnapshot;
  expect(await prepareSubscriptionAccountForSend('existing', {
    readSession: async () => row, isRunning: () => false,
    rebuild: async (_id, assertCurrent) => { assertCurrent(); rebuilt = true; },
  })).toBe(true);
  expect(rebuilt).toBe(true);
  expect(h.bindings.get('task:existing')?.accountId).toBe('second');
  expect(h.bindings.get('native:old')?.accountId).toBe('default');
});

it.each(['anthropic', 'openai'] as const)('moves the CLI-origin %s account without relogin or changing task history', async provider => {
  h.pools[provider] = { strategy: 'rotate', accounts: [account('default'), account('second')] };
  const original = await acquireSubscriptionAccount(provider, undefined, ['task:moving']);
  expect(original?.accountId).toBe('default');
  await original!.bind(['task:moving', 'native:moving']);
  original!.release();
  await runSubscriptionAccountCommand({ action: 'place', providerId: provider, accountId: 'default', target: null });
  const destination = h.placement[`${provider}:default`];
  expect((await readSubscriptionPool(provider)).accounts.map(a => a.id)).toEqual(['second']);
  const moved = await acquireSubscriptionAccount(destination, undefined, ['task:moving', 'native:moving']);
  expect(moved?.account.configDir).toBe(`${provider}/default`);
  moved!.release();
  expect(h.bindings.get('native:moving')?.accountId).toBe('default');
  h.bound = false;
  await expect(acquireSubscriptionAccount(destination, undefined, [])).rejects.toThrow();
  h.bound = true;
  await runSubscriptionAccountCommand({ action: 'place', providerId: destination, accountId: 'default', target: provider });
  expect((await readSubscriptionPool(provider)).accounts.map(a => a.id)).toEqual(['default', 'second']);
});

it.each([
  { provider: 'anthropic', shared: true },
  { provider: 'openai', shared: true },
  { provider: 'openai', shared: false },
] as const)('moves the implicit $provider default before an account pool exists (shared=$shared)', async ({ provider, shared }) => {
  h.pools = {};
  h.shared = shared;
  h.legacyRead.mockResolvedValue({ authenticated: true, identity: 'account' });
  const send = vi.fn(async () => {});
  const agent = withSubscriptionAccounts({ kind: provider === 'anthropic' ? 'claude-code' : 'codex',
    startSession: async () => ({ id: 'implicit', send, close: async () => {} }) } as unknown as BaseAgent);
  const live = await agent.startSession({ providerId: provider, sessionId: 'implicit' } as StartSessionOptions);
  const before = await readSubscriptionPool(provider);
  expect(before).toMatchObject({ configured: false, accounts: [{ id: 'default', status: 'ready' }] });
  expect(h.pools).toEqual({});
  await runSubscriptionAccountCommand({ action: 'place', providerId: provider, accountId: 'default', target: null });
  const destination = h.placement[`${provider}:default`];
  expect(destination).toMatch(new RegExp(`^${provider}-sub-`));
  expect(h.pools[provider]?.legacyCodexDefault).toBe(shared ? undefined : true);
  expect((await readSubscriptionPool(provider)).accounts).toEqual([]);
  expect((await readSubscriptionPool(destination)).accounts).toMatchObject([
    { id: 'default', status: 'ready', directory: before.accounts[0].directory },
  ]);
  const lease = await acquireSubscriptionAccount(destination, undefined, []);
  expect(lease?.accountId).toBe('default');
  lease!.release();
  await live.send({ type: 'user', content: 'continue' });
  expect(send).toHaveBeenCalledOnce();
  await live.close();
});

it.each(['anthropic', 'openai'] as const)('keeps the implicit %s default in place when separating it fails', async provider => {
  h.pools = {};
  h.copyOverrides.mockImplementationOnce(() => { throw new Error('settings unavailable'); });
  await expect(runSubscriptionAccountCommand({ action: 'place', providerId: provider, accountId: 'default', target: null }))
    .rejects.toThrow('settings unavailable');
  expect(h.placement[`${provider}:default`]).toBeUndefined();
  expect((await readSubscriptionPool(provider)).accounts).toMatchObject([{ id: 'default', status: 'ready' }]);
});

it.each(['unbound', 'unknown-target', 'owner-change'] as const)('does not save an implicit default for an invalid move (%s)', async reason => {
  h.pools = {};
  if (reason === 'unbound') h.bound = false;
  if (reason === 'owner-change') h.read.mockImplementation(async () => {
    h.owner += '-next';
    return { authenticated: true, identity: 'account' };
  });
  await expect(runSubscriptionAccountCommand({ action: 'place', providerId: 'anthropic', accountId: 'default',
    target: reason === 'unknown-target' ? 'anthropic-sub-00000000' : null })).rejects.toThrow();
  expect(h.pools).toEqual({});
  expect(h.placement['anthropic:default']).toBeUndefined();
});

it.each(['anthropic', 'openai'] as const)('does not authorize a moved unbound %s CLI placeholder', async provider => {
  h.bound = false;
  h.pools[provider] = { strategy: 'expiring', accounts: [account('default')] };
  await runSubscriptionAccountCommand({ action: 'place', providerId: provider, accountId: 'default', target: null });
  const destination = h.placement[`${provider}:default`];
  expect((await readSubscriptionPool(destination)).accounts[0].status).toBe('signed-out');
  await expect(acquireSubscriptionAccount(destination, undefined, [])).rejects.toThrow();
});

it.each(['anthropic', 'openai'].flatMap(provider => [false, true].map(resume => ({ provider, resume }))))
('retains the moved second $provider account of an implicit builtin binding (resume=$resume)', async ({ provider: kind, resume }) => {
  const provider = kind as SubscriptionProvider;
  h.pools[provider] = { strategy: 'expiring', accounts: [account('default'), account('second')] };
  const old = await acquireSubscriptionAccount(provider, undefined, ['task:old-second'], false, { accountId: 'second' });
  await old!.bind(['task:old-second', 'native:old-second']); old!.release();
  await runSubscriptionAccountCommand({ action: 'place', providerId: provider, accountId: 'default', target: null });
  await runSubscriptionAccountCommand({ action: 'place', providerId: provider, accountId: 'second', target: h.placement[`${provider}:default`] });
  const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'continued-second', send: async () => {}, close: async () => {} }));
  const agent = withSubscriptionAccounts({ kind: provider === 'anthropic' ? 'claude-code' : 'codex', startSession: start } as unknown as BaseAgent);
  const handle = await agent.startSession({ providerId: provider, sessionId: 'old-second',
    ...(resume ? { resumeSessionId: 'old-second' } : {}),
  } as StartSessionOptions);
  expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(`${provider}/second`);
  await handle.close();
});

it.each(['anthropic', 'openai'].flatMap(provider => ['remove', 'remove-provider'].map(action => ({ provider, action }))))
('stops $provider $action quota cleanup when the config write crosses owners', async ({ provider: kind, action }) => {
  const provider = kind as SubscriptionProvider;
  const providerId = action === 'remove' ? provider : `${provider}-sub-12345678`;
  h.pools[provider] = { strategy: 'expiring', accounts: [account('default')] };
  if (action === 'remove-provider') {
    h.created[providerId] = { kind: provider, name: 'Moved account', account: 'default' };
    h.placement[`${provider}:default`] = providerId;
  }
  await readSubscriptionPool(providerId);
  const sentinel = { accountFingerprint: 'new-owner-sentinel', used: 44 };
  h.storedUsage.set(`${provider}:default`, sentinel);
  h.afterPoolWrite = () => {
    if (!h.pools[provider]?.accounts.length) h.owner += '-new-owner';
  };
  const command = action === 'remove' ? { action: 'remove' as const, providerId, accountId: 'default' }
    : { action: 'remove-provider' as const, providerId };
  await expect(runSubscriptionAccountCommand(command)).rejects.toThrow('owner changed');
  expect(h.storedUsage.get(`${provider}:default`)).toEqual(sentinel);
});
describe('owner-only subscription identity', () => {
  it('reads persistent support only from the selected Codex account and its current workspace', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.tokens.mockResolvedValue({ chatgptAccountId: 'workspace-a', canDispatch: () => true });
    const model = 'gpt-6.3-astra';
    h.rpc.mockResolvedValue({ data: [{
      id: model, supportedReasoningEfforts: ['high', 'persistent'].map(reasoningEffort => ({ reasoningEffort })),
    }] });
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    const lease = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'second' });
    try {
      expect(lease!.account.readCodexModelEfforts?.(model)).toEqual(['high', 'persistent']);
      expect(lease!.account.readCodexModelEfforts?.(`chatgpt/${model}`)).toEqual(['high', 'persistent']);
      expect(lease!.account.readCodexModelEfforts?.('other')).toBeUndefined();
      h.tokens.mockResolvedValue({ chatgptAccountId: 'workspace-b', canDispatch: () => true });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      try {
        await refreshSubscriptionPool('openai');
        expect(lease!.account.readCodexModelEfforts?.(model)).toBeUndefined();
      } finally { clock.mockRestore(); }
    } finally { lease?.release(); }
  });

  it('does not reuse models across same-email workspace changes', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.tokens.mockResolvedValue({ chatgptAccountId: 'workspace-a', canDispatch: () => true });
    h.rpc.mockResolvedValue({ data: [{ id: 'workspace-a-model' }] });
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    h.tokens.mockResolvedValue({ chatgptAccountId: 'workspace-b', canDispatch: () => true });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      await refreshSubscriptionPool('openai');
      h.rpc.mockRejectedValue(new Error('timed out'));
      await refreshSubscriptionPoolCodexModels();
      expect(readSubscriptionPoolCodexModels()).toEqual([]);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('marks a failed model read as unreachable only when the service could not be reached', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'sol' }] });
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(isSubscriptionPoolReadUnreachable('openai')).toBe(false);
    h.rpc.mockRejectedValueOnce(new AccountServiceUnreachableError('Codex account read timed out'));
    await refreshSubscriptionPoolCodexModels(true);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    expect(isSubscriptionPoolReadUnreachable('openai')).toBe(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['sol']);
    h.rpc.mockRejectedValueOnce(new Error('Invalid Codex model list'));
    await refreshSubscriptionPoolCodexModels(true);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    expect(isSubscriptionPoolReadUnreachable('openai')).toBe(false);
    await refreshSubscriptionPoolCodexModels(true);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
    expect(isSubscriptionPoolReadUnreachable('openai')).toBe(false);
  });

  it('rechecks conflicting first discovery without publishing disk-only models', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'sol' }] });
    h.modelCacheRead.mockResolvedValue(JSON.stringify({ fetched_at: new Date().toISOString(),
      models: ['sol', 'astra'].map(slug => ({ slug, supported_in_api: true, visibility: 'list' })) }));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['sol']);
    h.rpc.mockRejectedValueOnce(new Error('retry timeout'));
    await refreshSubscriptionPoolCodexModels(true);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['sol']);
    await refreshSubscriptionPoolCodexModels(true);
    await refreshSubscriptionPoolCodexModels(true);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['sol']);
  });

  it('discards the staged model list when the owner changes before publication', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'astra' }] });
    await refreshSubscriptionPool('openai');
    h.onSnapshotStage = () => {
      h.owner = 'another-owner';
      readSubscriptionPoolCodexModels();
    };
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    expect(h.savedModelFiles.size).toBe(0);
  });

  it.each(['an owner switch', 'a pending owner boundary'])('preserves saved models when logout cleanup is interrupted by %s', async transition => {
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    const ownerFile = `${h.owner}/model-discovery/codex-pool-default.json`;
    const nextOwnerFile = 'another-owner/model-discovery/codex-pool-default.json';
    const saved = h.savedModelFiles.get(ownerFile);
    expect(saved).toBeDefined();
    h.savedModelFiles.set(nextOwnerFile, saved!);

    resetDefaultSubscriptionCodexDiscovery(false);
    if (transition === 'an owner switch') h.owner = 'another-owner';
    else h.ownerBoundaryPending = true;
    await Promise.resolve();
    expect(h.savedModelFiles.get(ownerFile)).toBe(saved);
    expect(h.savedModelFiles.get(nextOwnerFile)).toBe(saved);
  });

  it('recovers persisted membership without confirming repeated conflicting fallback lists', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'astra' }, { id: 'sol', supportedReasoningEfforts: [] }] });
    h.modelCacheRead.mockResolvedValue(JSON.stringify({ models: ['astra', 'sol'].map(slug => ({
      slug, supported_in_api: true, visibility: 'list',
    })) }));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    const owner = h.owner;
    h.owner = 'another-owner';
    readSubscriptionPoolCodexModels();
    h.owner = owner;
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['astra', 'sol']);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.discoveredMetadata?.efforts)).toEqual([undefined, []]);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    h.rpc.mockResolvedValue({ data: [{ id: 'sol' }] });
    await refreshSubscriptionPoolCodexModels(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['astra', 'sol']);
    await refreshSubscriptionPoolCodexModels(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['astra', 'sol']);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    h.modelCacheRead.mockResolvedValue(JSON.stringify({ models: ['astra', 'sol', 'new-model', 'disk-only']
      .map(slug => ({ slug, supported_in_api: true, visibility: 'list' })) }));
    h.rpc.mockResolvedValue({ data: [{ id: 'sol' }, { id: 'new-model' }] });
    await refreshSubscriptionPoolCodexModels(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['astra', 'sol', 'new-model']);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    h.rpc.mockResolvedValue({ data: [{ id: 'sol' }] });
    h.modelCacheRead.mockResolvedValue(JSON.stringify({ models: [{ slug: 'sol', supported_in_api: true, visibility: 'list' }] }));
    await refreshSubscriptionPoolCodexModels(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['sol']);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
    h.modelCacheRead.mockResolvedValue(JSON.stringify({ models: ['sol', 'disk-only'].map(slug => ({
      slug, supported_in_api: true, visibility: 'list',
    })) }));
    h.rpc.mockResolvedValue({ data: [{ id: 'sol' }, { id: 'new-model' }] });
    await refreshSubscriptionPoolCodexModels(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['sol', 'new-model']);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
  });

  it.each(['confirmed contraction', 'confirmed empty'])(
    'keeps the last display catalog through a missing-cache contraction until %s', async outcome => {
      h.pools.openai = { strategy: 'order', accounts: [account('second')] };
      h.rpc.mockResolvedValue({ data: [{ id: 'legacy' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }], nextCursor: null });
      await refreshSubscriptionPool('openai');
      await refreshSubscriptionPoolCodexModels();
      const saved = [...h.savedModelFiles.values()];
      expect(saved).toHaveLength(1);
      const savedAt = JSON.parse(saved[0]).confirmedAt;
      h.modelCacheRead.mockRejectedValue(Object.assign(new Error('missing native cache'), { code: 'ENOENT' }));
      h.rpc.mockResolvedValue({ data: [{ id: 'legacy' }], nextCursor: null });
      for (let attempt = 0; attempt < 2; attempt++) await refreshSubscriptionPoolCodexModels(true);
      expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(model => model.id))
        .toEqual(['legacy', 'gpt-6.2-sol', 'gpt-6.2-astra']);
      expect(readSubscriptionPoolCodexModels()?.map(model => model.id)).toEqual(['legacy']);
      expect(readSubscriptionPoolCodexModels('openai', { includeBoundAccounts: true })?.map(model => model.id))
        .toEqual(['legacy']);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      expect(lastConfirmedSubscriptionModelsAt('openai')).toBe(savedAt);
      const savedFallback = [...h.savedModelFiles.values()];
      expect(savedFallback).not.toEqual(saved);

      const owner = h.owner;
      h.owner = 'another-owner';
      readSubscriptionPoolCodexModels();
      h.owner = owner;
      await refreshSubscriptionPool('openai');
      h.rpc.mockRejectedValueOnce(new Error('model read failed'));
      await refreshSubscriptionPoolCodexModels();
      expect(readSubscriptionPoolCodexModels('openai', { includeBoundAccounts: true })?.map(model => model.id))
        .toEqual(['legacy']);
      expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(model => model.id))
        .toEqual(['legacy', 'gpt-6.2-sol', 'gpt-6.2-astra']);
      expect(lastConfirmedSubscriptionModelsAt('openai')).toBe(savedAt);

      h.modelCacheRead.mockResolvedValue(JSON.stringify({
        models: ['legacy', 'gpt-6.2-sol', 'gpt-6.2-astra', 'new-model']
          .map(slug => ({ slug, supported_in_api: true, visibility: 'list' })),
      }));
      h.rpc.mockResolvedValue({ data: [{ id: 'legacy' }, { id: 'new-model' }], nextCursor: null });
      await refreshSubscriptionPoolCodexModels(true);
      expect(readSubscriptionPoolCodexModels('openai', { includeBoundAccounts: true })?.map(model => model.id))
        .toEqual(['legacy', 'new-model']);
      expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(model => model.id))
        .toEqual(['legacy', 'new-model', 'gpt-6.2-sol', 'gpt-6.2-astra']);

      h.modelCacheRead.mockRejectedValue(Object.assign(new Error('missing native cache'), { code: 'ENOENT' }));
      h.rpc.mockResolvedValue({ data: [{ id: 'legacy' }], nextCursor: null });
      await refreshSubscriptionPoolCodexModels(true);
      expect(readSubscriptionPoolCodexModels()?.map(model => model.id)).toEqual(['legacy']);
      expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(model => model.id))
        .toEqual(['legacy', 'new-model', 'gpt-6.2-sol', 'gpt-6.2-astra']);
      expect(lastConfirmedSubscriptionModelsAt('openai')).toBe(savedAt);

      if (outcome === 'confirmed empty') h.rpc.mockResolvedValue({ data: [], nextCursor: null });
      if (outcome === 'confirmed contraction') {
        h.rpc.mockResolvedValue({ data: [{ id: 'legacy' }], nextCursor: null });
        h.modelCacheRead.mockResolvedValue(JSON.stringify({
          models: [{ slug: 'legacy', supported_in_api: true, visibility: 'list' }],
        }));
      }
      await refreshSubscriptionPoolCodexModels(true);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(model => model.id))
        .toEqual(outcome === 'confirmed empty' ? [] : ['legacy']);
      expect(JSON.parse([...h.savedModelFiles.values()][0]).retainedDisplay).toBeUndefined();
    },
  );

  it('publishes the same-workspace disk snapshot before discovery finishes', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'astra' }] });
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    const owner = h.owner;
    h.owner = 'another-owner';
    readSubscriptionPoolCodexModels();
    h.owner = owner;
    await refreshSubscriptionPool('openai');
    let finish!: (value: unknown) => void;
    h.rpc.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = refreshSubscriptionPoolCodexModels();
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['astra']);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    } finally {
      finish({ data: [{ id: 'astra' }] });
      await pending;
    }
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
  });

  it('repairs an older disk snapshot on the next unchanged successful refresh', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'astra' }] });
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();

    h.rejectSnapshotRename = true;
    h.rpc.mockResolvedValue({ data: [] });
    await refreshSubscriptionPoolCodexModels(true);
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);

    h.rejectSnapshotRename = false;
    await refreshSubscriptionPoolCodexModels(true);
    const owner = h.owner;
    h.owner = 'another-owner';
    readSubscriptionPoolCodexModels();
    h.owner = owner;
    h.rpc.mockRejectedValueOnce(new Error('timeout'));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
  });

  it('does not carry quota across same-email workspace changes', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.read.mockResolvedValue({ authenticated: true, identity: 'same@example.test' });
    h.tokens.mockResolvedValue({ chatgptAccountId: 'workspace-a', canDispatch: () => true });
    const quota = (usedPercent: number) => ({ codexUsage: { appServerBuckets: { codex: { primary: null,
      secondary: { usedPercent, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 } } } } });
    h.usage.mockResolvedValue(quota(20));
    const first = await refreshSubscriptionPool('openai');
    h.tokens.mockResolvedValue({ chatgptAccountId: 'workspace-b', canDispatch: () => true });
    h.usage.mockResolvedValue(quota(70));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      const next = await refreshSubscriptionPool('openai');
      expect(next.accounts[0].accountKey).not.toBe(first.accounts[0].accountKey);
      expect(next.accounts[0].usage?.codex?.buckets.codex.secondary?.usedPercent).toBe(70);
    } finally { clock.mockRestore(); }
  });

  it('distinguishes workspaces and never publishes raw workspace ids or tokens', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.read.mockResolvedValue({ authenticated: true, identity: 'same@example.test' });
    h.tokens.mockImplementation(async (directory: string) => ({ accessToken: 'secret-token', chatgptAccountId: directory, canDispatch: () => true }));
    await refreshSubscriptionPool('openai');
    const keys = subscriptionProviderAccountKeys('openai')!;
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys.every(key => /^[a-f0-9]{64}$/.test(key))).toBe(true);
    const view = await readSubscriptionPool('openai');
    expect(view.accounts.map(a => a.accountKey).sort()).toEqual(keys);
    expect(JSON.stringify(keys)).not.toContain('secret-token');
    h.pools.openai.accounts[1].paused = true;
    expect(subscriptionProviderAccountKeys('openai')).toBeUndefined();
  });

  it('keeps bound default slot on cold start and drops it only after cache confirms signed-out', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    h.owner += ':cold-sources';
    const cold = listSubscriptionPoolSources('openai');
    expect(cold?.map(a => a.id)).toEqual(['default', 'second']);

    h.read.mockImplementation(async (_provider: string, directory: string) => (
      directory.endsWith('/second')
        ? { authenticated: true, identity: 'second@example.test' }
        : { authenticated: false }
    ));
    h.tokens.mockResolvedValue({ chatgptAccountId: 'ws-second', canDispatch: () => true });
    await readSubscriptionPool('openai');
    const warmed = listSubscriptionPoolSources('openai');
    expect(warmed?.map(a => ({ id: a.id, label: a.label }))).toEqual([
      { id: 'second', label: 'second@example.test' },
    ]);
  });
});

describe('duplicate subscription account profiles', () => {
  beforeEach(() => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('duplicate'), account('other')] };
    h.tokens.mockImplementation(async (directory: string) => ({
      chatgptAccountId: directory.endsWith('/other') ? 'workspace-b' : 'workspace-a', canDispatch: () => true,
    }));
  });

  it('counts verified duplicate homes once in anonymous scheduling and respects model membership', async () => {
    expect(await readSubscriptionPoolScheduling('openai', 'gpt-6')).toMatchObject({ accounts: 2, totalRunning: 0 });
    h.owner += ':models';
    h.rpc.mockImplementation(async (directory: string, method: string) => method === 'model/list'
      ? { data: [{ id: directory.endsWith('/other') ? 'model-b' : 'gpt-6' }], nextCursor: null } : undefined);
    expect(await readSubscriptionPoolScheduling('openai', 'gpt-6')).toMatchObject({ accounts: 1, totalRunning: 0 });
    expect(await readSubscriptionPoolScheduling('openai', 'model-b')).toMatchObject({ accounts: 1, totalRunning: 0 });
    expect(await readSubscriptionPoolScheduling('openai', 'openai/gpt-image-2', { capability: 'image.generate' }))
      .toMatchObject({ accounts: 2, totalRunning: 0 });
  });

  it('uses the image model for remote legacy account authorization without chat catalog membership', async () => {
    const model = 'openai/gpt-image-2';
    const options = { remote: true, capability: 'image.generate' as const };
    h.pools.openai = { strategy: 'order', accounts: [account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    let allowed = true;
    h.accountAllowed.mockImplementation((_id, requested) => allowed && requested === model);

    expect(await readSubscriptionPoolScheduling('openai', model, options)).toMatchObject({ accounts: 1 });
    const lease = await acquireSubscriptionAccount('openai', model, [], false, options);
    expect(lease?.accountId).toBe('imported');
    try {
      expect(() => lease?.assertDispatchable()).not.toThrow();
      allowed = false;
      expect(() => lease?.assertDispatchable()).toThrow('Subscription account remote access was revoked');
    } finally {
      lease?.release();
    }
  });

  it('uses only the selected provider’s image account and stops if it moves before dispatch', async () => {
    const providerId = 'openai-sub-image-fixture';
    const model = `${providerId}/gpt-image-2`;
    const image = 'iVBORw0KGgo=';
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.created[providerId] = { kind: 'openai', name: 'Independent', account: 'second' };
    h.placement['openai:second'] = providerId;
    let imageAuth = false;
    h.tokens.mockImplementation(async (directory: string) => {
      if (directory === 'openai/second' && !imageAuth) throw new Error('No native OAuth material');
      return { accessToken: `fixture-token:${directory}`, chatgptAccountId: `fixture-workspace:${directory}`, canDispatch: () => true };
    });
    const provider = {
      ...BUNDLED_CATALOG.providers.find(candidate => candidate.id === 'openai')!,
      id: providerId, subscriptionPool: 'openai' as const,
    };
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: image }] }));
    let moveOnSecondRead = false;
    let reads = 0;
    const legacy = vi.fn(async () => { throw new Error('Unexpected legacy credential read'); });
    const observed = vi.fn(() => hasCreatedOpenAiImageAuth(providerId));
    const unsubscribe = onSubscriptionPoolCodexModelsChanged(observed);
    setCodexImageAuthBinding({
      hasPoolImageAuth: hasCreatedOpenAiImageAuth,
      getAuth: legacy,
      onAuthFailure: vi.fn(),
      acquireAuth: createCodexImageAuthAcquirer({
        resolveSubscriptionPoolProvider, acquireSubscriptionAccount, readSubscriptionAccountReserveHold,
        async getChatgptBridgeAuthForDispatch(family, selected) {
          if (family !== 'openai' || !selected?.readCodexTokens) {
            throw new Error('Image dispatch did not bind a native OpenAI account');
          }
          const tokens = await selected.readCodexTokens();
          if (++reads === 2 && moveOnSecondRead) delete h.placement['openai:second'];
          return { accessToken: tokens.accessToken, accountId: tokens.chatgptAccountId, canDispatch: tokens.canDispatch! };
        },
        invalidateChatgptBridgeAuth: async () => false,
      }),
    });
    try {
      const channel = createAccountCodexImageChannel(providerId, () => provider, { fetchImplementation });
      const params = { model, prompt: 'Draw a circle' };
      await refreshSubscriptionPool('openai', true);
      await refreshSubscriptionPool(providerId, true);
      expect(hasConnectedSubscriptionPool(providerId)).toBe(true);
      expect(channel.ready()).toBe(false);
      await expect(channel.generateImage(params)).rejects.toThrow('No subscription account is available');
      expect(fetchImplementation).not.toHaveBeenCalled();

      imageAuth = true;
      await refreshSubscriptionPool(providerId, true);
      expect(channel.ready()).toBe(true);
      expect(observed).toHaveLastReturnedWith(true);
      await expect(channel.generateImage(params)).resolves.toEqual({ data: [{ b64_json: image }] });
      const [url, init] = fetchImplementation.mock.calls[0]!;
      expect(url).toBe('https://chatgpt.com/backend-api/codex/images/generations');
      expect(init?.headers).toMatchObject({
        Authorization: 'Bearer fixture-token:openai/second',
        'ChatGPT-Account-Id': 'fixture-workspace:openai/second',
      });
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'gpt-image-2' });

      reads = 0;
      moveOnSecondRead = true;
      await expect(channel.generateImage(params)).rejects.toThrow('Subscription image account was moved');
      expect(channel.ready()).toBe(false);
      await expect(channel.generateImage(params)).rejects.toThrow('No subscription account is available');
      expect(fetchImplementation).toHaveBeenCalledTimes(1);
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      setCodexImageAuthBinding(null);
    }
  });

  it('applies the owner’s share reserve to remote image generation on a login without an account pool', async () => {
    delete h.pools.openai;
    const model = 'openai/gpt-image-2';
    let now = 1_800_000_000_000;
    let reserve = 20;
    let usedPercent: number | null = null;
    const readUsage = async () => ({
      codexUsage: usedPercent === null ? null : {
        appServerBuckets: { codex: {
          limitId: 'codex', updatedAt: now, secondary: null,
          primary: { usedPercent, windowMinutes: 300, resetsAt: now / 1000 + 7200 },
        } },
        webSnapshot: null, nativeAccountPool: true,
      },
    });
    const failUsage = async () => { throw new Error('usage endpoint unavailable'); };
    h.usage.mockImplementation(readUsage);
    let authorized = true;
    const readLogin = vi.fn(async () => ({
      accessToken: 'fixture-login-token', accountId: 'fixture-login', canDispatch: () => authorized,
    }));
    const acquireAuth = createCodexImageAuthAcquirer({
      resolveSubscriptionPoolProvider, acquireSubscriptionAccount, readSubscriptionAccountReserveHold,
      getChatgptBridgeAuthForDispatch: readLogin,
      invalidateChatgptBridgeAuth: async () => false,
      readRemoteReservePercent: () => reserve,
    });
    const fetchImplementation = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: 'iVBORw0KGgo=' }] }));
    const generate = () => runLocalSharedImage(async () => {
      const auth = await acquireAuth('openai', model, true);
      try {
        return await createCodexImageChannel({
          providerId: 'openai', hasOAuthLogin: () => true, getAuth: auth.getAuth,
          onAuthFailure: async failure => { await auth.onAuthFailure(failure); },
          fetchImplementation, beforeDispatch: () => auth.assertDispatchable(),
        }).generateImage({ model, prompt: 'Draw a circle' });
      } finally {
        auth.release();
      }
    });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await expect(generate()).resolves.toMatchObject({ data: [{ b64_json: 'iVBORw0KGgo=' }] });
      expect(fetchImplementation).toHaveBeenCalledTimes(1);

      usedPercent = 70;
      now += 11 * 60_000;
      await generate();
      expect(fetchImplementation).toHaveBeenCalledTimes(2);

      authorized = false;
      await expect(generate()).rejects.toMatchObject({ notSent: false });
      expect(fetchImplementation).toHaveBeenCalledTimes(2);

      authorized = true;
      readLogin.mockClear();
      usedPercent = 80;
      now += 11 * 60_000;
      await expect(generate()).rejects.toMatchObject({ reason: 'below-reserve', notSent: true });

      h.usage.mockClear().mockImplementation(failUsage);
      now += 11 * 60_000;
      await expect(generate()).rejects.toMatchObject({ reason: 'source-unavailable', notSent: true });
      expect(h.usage).toHaveBeenCalledTimes(2);
      expect(readLogin).not.toHaveBeenCalled();
      expect(fetchImplementation).toHaveBeenCalledTimes(2);

      reserve = 0;
      await generate();
      expect(fetchImplementation).toHaveBeenCalledTimes(3);

      reserve = 20;
      usedPercent = 70;
      now += 11 * 60_000;
      h.usage.mockClear().mockImplementation(readUsage).mockImplementationOnce(failUsage);
      await generate();
      expect(h.usage).toHaveBeenCalledTimes(2);
      expect(fetchImplementation).toHaveBeenCalledTimes(4);
    } finally {
      clock.mockRestore();
    }
  });

  it('respects a merged legacy account’s own image model disable switch', async () => {
    const providerId = 'openai-sub-image-fixture';
    const legacyId = 'openai-imported';
    const model = `${providerId}/gpt-image-2`;
    h.pools.openai = {
      strategy: 'order', accounts: [account('default'), account('second')],
      legacyCodexAccounts: { [legacyId]: 'second' },
    };
    h.created[providerId] = { kind: 'openai', name: 'Independent', account: 'second' };
    h.placement['openai:second'] = providerId;
    h.tokens.mockResolvedValue({
      accessToken: 'fixture-token', chatgptAccountId: 'fixture-workspace', canDispatch: () => true,
    });
    await refreshSubscriptionPool(providerId, true);
    expect(hasCreatedOpenAiImageAuth(providerId)).toBe(true);
    const options = { capability: 'image.generate' as const };
    const lease = await acquireSubscriptionAccount(providerId, model, [], false, options);
    try {
      expect(lease?.accountId).toBe('second');
      h.accountAllowed.mockImplementation((provider: string, modelId: string) =>
        provider !== legacyId || modelId !== `${legacyId}/gpt-image-2`);
      expect(hasCreatedOpenAiImageAuth(providerId)).toBe(false);
      expect(() => lease?.assertDispatchable()).toThrow('does not allow this model');
      await expect(acquireSubscriptionAccount(providerId, model, [], false, options))
        .rejects.toThrow('No subscription account is available');
    } finally {
      lease?.release();
    }
  });

  it('merges into two accounts, empties the source and retains the old task directory', async () => {
    const source = 'openai-sub-duplicate';
    h.created[source] = { kind: 'openai', name: 'Original', account: 'duplicate' };
    h.placement['openai:duplicate'] = source;
    h.bindings.set('task:old', { providerId: 'openai', accountId: 'duplicate', via: source });
    const old = await acquireSubscriptionAccount(source, 'gpt-6', ['task:old'], false, { resuming: true });
    try {
      const merged = await runSubscriptionAccountCommand({ action: 'merge', providerId: source, target: 'openai' });
      expect(merged.accounts.map(a => a.id)).toEqual(['default', 'other']);
      expect(merged.accounts[0].running).toBe(1);
      expect((await readSubscriptionPool(source)).accounts).toEqual([]);
      expect(h.pools.openai!.accounts.map(a => a.id)).toEqual(['default', 'duplicate', 'other']);
      const taskView = await readSubscriptionPool('openai', false, 'old');
      expect(taskView.boundAccountId).toBe('duplicate');
      expect(taskView.accounts.map(a => a.id)).toEqual(['duplicate', 'other']);
      h.bindings.set('native:old-only', { providerId: 'openai', accountId: 'duplicate', via: source });
      const nativeView = await readSubscriptionPool('openai', false, 'unrecorded-task', 'old-only');
      expect(nativeView.boundAccountId).toBe('duplicate');
      expect(nativeView.accounts.map(a => a.id)).toEqual(['duplicate', 'other']);
      const resumed = await acquireSubscriptionAccount(source, 'gpt-6', ['task:old'], false, { resuming: true });
      expect(resumed?.account.configDir).toBe('openai/duplicate');
      resumed?.release();
      expect(await readSubscriptionPoolAccountUsages('openai')).toHaveLength(2);
    } finally { old?.release(); }
  });

  it.each(['expiring', 'rotate', 'weighted'] as const)('counts identity once for %s distribution and capacity', async strategy => {
    h.pools.openai!.strategy = strategy;
    const first = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    try {
      expect(first?.accountId).toBe('default');
      const second = await acquireSubscriptionAccount('openai', 'gpt-6', []);
      try {
        expect(second?.accountId).toBe('other');
        await expect(acquireSubscriptionAccount('openai', 'gpt-6', [])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
      } finally { second?.release(); }
    } finally { first?.release(); }
  });

  it('excludes all copies on retry and does not inherit another profile\'s remote permission', async () => {
    const retry = await acquireSubscriptionAccount('openai', 'gpt-6', [], false, { exclude: new Set(['default']) });
    expect(retry?.accountId).toBe('other');
    retry?.release();
    h.pools.openai!.legacyCodexAccounts = { 'codex-old': 'duplicate' };
    h.importedRead.mockResolvedValue({ authenticated: true, identity: 'account' });
    h.accountAllowed.mockReturnValue(false);
    h.rpc.mockImplementation(async (directory: string) => ({
      data: directory.endsWith('/duplicate') ? [{ id: 'special-model' }] : [{ id: 'gpt-6' }], nextCursor: null,
    }));
    await refreshSubscriptionPoolCodexModels(true);
    await expect(acquireSubscriptionAccount('openai', 'special-model', [], false, { remote: true }))
      .rejects.toThrow('No subscription account is available');
  });

  it('applies account controls to all copies and moves them together without merging independent providers', async () => {
    h.pools.openai!.accounts = [account('first'), account('duplicate'), account('other'), account('independent')];
    const destination = 'openai-sub-target';
    h.created[destination] = { kind: 'openai', name: 'Target', account: 'other' };
    h.placement['openai:other'] = destination;
    h.placement['openai:independent'] = destination;
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'first', paused: true, limit: 3 });
    expect(h.pools.openai!.accounts.slice(0, 2).map(a => [a.paused, a.limit])).toEqual([[true, 3], [true, 3]]);
    expect(h.pools.openai!.accounts[2].paused).toBe(false);
    expect(h.pools.openai!.accounts[3].paused).toBe(false);
    await runSubscriptionAccountCommand({ action: 'place', providerId: 'openai', accountId: 'first', target: null });
    const separate = h.placement['openai:first'];
    expect(h.placement['openai:duplicate']).toBe(separate);
    expect((await readSubscriptionPool(separate)).accounts.map(a => a.id)).toEqual(['first']);
    await runSubscriptionAccountCommand({ action: 'place', providerId: separate, accountId: 'first', target: destination });
    expect((await readSubscriptionPool('openai')).accounts).toEqual([]);
    expect((await readSubscriptionPool(destination)).accounts.map(a => a.id)).toEqual(['first', 'other']);
    await runSubscriptionAccountCommand({ action: 'remove', providerId: destination, accountId: 'first' });
    expect(h.pools.openai!.accounts.map(a => a.id)).toEqual(['other']);
  });

  it('shares real failure cooling, preserves bound-account numbering and keeps unknown identities separate', async () => {
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    lease!.observeFailure(new Error('usage limit exceeded'), 'gpt-6', 'run');
    lease!.release();
    expect(readSubscriptionAccountBlocked('openai', 'duplicate', 'gpt-6')).toBe(true);
    const next = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    expect(next?.accountId).toBe('other');
    next?.release();
    h.bindings.set('task:b', { providerId: 'openai', accountId: 'other' });
    expect(await readSubscriptionSessionAccount('openai', { sessionId: 'b' }))
      .toMatchObject({ state: 'bound', account: { kind: 'subscription', number: 3 } });
    h.pools.openai!.accounts = h.pools.openai!.accounts.filter(a => a.id !== 'other');
    expect(readSubscriptionAccountBlocked('openai', 'duplicate', 'gpt-6')).toBe(false);
    h.tokens.mockResolvedValue({ canDispatch: () => false });
    expect((await refreshSubscriptionPool('openai', true)).accounts).toHaveLength(2);
  });

  it('does not fold a different workspace when a concurrent refresh changes the cached identity', async () => {
    h.pools.openai!.accounts = [account('default'), account('other')];
    let finishOther!: (usage: object) => void;
    let otherStarted!: () => void;
    const started = new Promise<void>(resolve => { otherStarted = resolve; });
    h.usage.mockImplementation(async (_kind: string, directory: string) => {
      if (directory.endsWith('/other')) {
        otherStarted();
        return new Promise(resolve => { finishOther = resolve; });
      }
      return {};
    });
    const pending = readSubscriptionPool('openai');
    await started;
    h.tokens.mockResolvedValue({ chatgptAccountId: 'workspace-b', canDispatch: () => true });
    h.bindings.set('task:changed', { providerId: 'openai', accountId: 'default' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      await readSubscriptionSessionAccount('openai', { sessionId: 'changed' });
      finishOther({});
      const view = await pending;
      expect(view.accounts.map(a => a.id)).toEqual(['default', 'other']);
      expect(view.accounts[0].accountKey).not.toBe(view.accounts[1].accountKey);
    } finally { finishOther({}); clock.mockRestore(); }
  });

  it('restores a hidden legacy home and preserves switches of providers hosting other accounts', async () => {
    let legacyPaused = true;
    h.pools.openai!.accounts[1].paused = true;
    h.pools.openai!.legacyCodexAccounts = { 'codex-old': 'duplicate' };
    h.importedRead.mockResolvedValue({ authenticated: true, identity: 'account' });
    h.accountAllowed.mockImplementation(() => !legacyPaused);
    h.setLegacyPaused.mockImplementation((_id: string, paused: boolean) => { legacyPaused = paused; });
    h.rpc.mockImplementation(async (directory: string) => ({
      data: [{ id: directory.endsWith('/duplicate') ? 'special-model' : 'gpt-6' }], nextCursor: null,
    }));
    await expect(acquireSubscriptionAccount('openai', 'special-model', [])).rejects.toThrow('No subscription account is available');
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'default', paused: false });
    expect(h.setLegacyPaused).toHaveBeenCalledWith('codex-old', false);
    const lease = await acquireSubscriptionAccount('openai', 'special-model', []);
    expect(lease?.accountId).toBe('duplicate');
    lease?.release();
    h.placement['openai:other'] = 'codex-old';
    h.setLegacyPaused.mockClear();
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'default', paused: true });
    expect(h.setLegacyPaused).not.toHaveBeenCalled();
  });

  it('numbers a bound account consistently when the task is read before the pool on a cold cache', async () => {
    h.bindings.set('task:cold', { providerId: 'openai', accountId: 'other' });
    expect(await readSubscriptionSessionAccount('openai', { sessionId: 'cold' }))
      .toMatchObject({ state: 'bound', account: { number: 3 } });
    expect(h.usage).toHaveBeenCalledExactlyOnceWith('openai', 'openai/other');
    expect((await readSubscriptionPool('openai')).accounts.map(a => a.id)).toEqual(['default', 'other']);
    expect(await readSubscriptionSessionAccount('openai', { sessionId: 'cold' }))
      .toMatchObject({ state: 'bound', account: { number: 3 } });
  });
});

describe('pooled Claude model discovery', () => {
  const model = (id: string) => ({ id, name: id, contextWindow: 200_000, efforts: [], defaultEffort: null });

  it.each([false, true])('keeps a saved Claude task on its original account with resume=%s when discovery changes', async resume => {
    h.bindings.set('task:saved', { providerId: 'anthropic', accountId: 'second' });
    h.bindings.set('native:saved-native', { providerId: 'anthropic', accountId: 'second' });
    const probe = vi.fn(async () => [model('claude-new-model')]);
    const send = vi.fn(async () => {});
    const setModel = vi.fn<(model: string) => Promise<void>>(async () => {});
    const start = vi.fn<(options: StartSessionOptions) => Promise<unknown>>(async () => ({ id: 'saved-native', send, setModel, close: async () => {} }));
    const fork = vi.fn<(options: ForkSdkSessionOptions) => Promise<unknown>>(async () => ({ newSdkSessionId: 'saved-fork' }));
    const engine = withSubscriptionAccounts({ kind: 'claude-code', startSession: start, forkSdkSession: fork } as unknown as BaseAgent);
    setSubscriptionPoolClaudeModelProbe(probe);
    try {
      await refreshSubscriptionPoolClaudeModels();
      expect(readSubscriptionAccountBlocked('anthropic', 'second', 'claude-historical-model')).toBe(false);
      const handle = await engine.startSession({ providerId: 'anthropic', sessionId: 'saved', model: 'claude-historical-model',
        ...(resume ? { resumeSessionId: 'saved-native' } : {}) } as StartSessionOptions);
      expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/second');
      await handle.send({ type: 'user', content: 'continue' });
      await handle.setModel!('sonnet');
      expect(setModel.mock.calls[0]?.[0]).toBe('sonnet');
      await engine.forkSdkSession({ providerId: 'anthropic', sourceSdkSessionId: 'saved-native' } as ForkSdkSessionOptions);
      expect(fork.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/second');
      await handle.close();

      h.owner += ':restart';
      probe.mockRejectedValue(new Error('discovery offline'));
      expect(await refreshSubscriptionPoolClaudeModels()).toBe(false);
      expect(readSubscriptionPoolClaudeModels()).toBeNull();
      const reopened = await engine.startSession({ providerId: 'anthropic', sessionId: 'saved', model: 'claude-historical-model',
        ...(resume ? { resumeSessionId: 'saved-native' } : {}) } as StartSessionOptions);
      await reopened.send({ type: 'user', content: 'continue after restart' });
      expect(send).toHaveBeenCalledTimes(2);
      expect(h.bindings.get('task:saved')?.accountId).toBe('second');
      await reopened.close();
    } finally { setSubscriptionPoolClaudeModelProbe(null); }
  });

  it('retains the same-login Claude list when the SDK returns no usable models', async () => {
    h.pools.anthropic!.accounts = [account('second')];
    let raw: unknown[] = [{ value: 'claude-opus-4-8', displayName: 'Opus 4.8' }];
    setAnthropicModelProbe(async callback => { callback(raw); return true; });
    try {
      expect(await refreshAnthropicModelsFromProbe()).toBe(true);
      raw = [];
      expect(await refreshAnthropicModelsFromProbe()).toBe(false);
      expect(readSubscriptionPoolClaudeModels()?.map(m => m.id)).toEqual(['claude-opus-4-8']);
    } finally { setAnthropicModelProbe(null); }
  });

  it('preserves Claude membership while applying explicit capabilities from a partial reply', async () => {
    h.pools.anthropic!.accounts = [account('second')];
    let raw: unknown[] = [
      { value: 'claude-opus-4-8', supportsEffort: true, supportedEffortLevels: ['low', 'high'], supportsFastMode: true },
      { value: 'claude-sonnet-4-5' }, { value: 'claude-haiku-4-5' },
    ];
    setAnthropicModelProbe(async callback => { callback(raw); return true; });
    try {
      expect(await refreshAnthropicModelsFromProbe()).toBe(true);
      raw = [{ value: 'claude-opus-4-8', supportsEffort: true,
        supportedEffortLevels: ['low', 'high', 'xhigh'], supportsFastMode: false }];
      expect(await refreshAnthropicModelsFromProbe()).toBe(true);
      expect(readSubscriptionPoolClaudeModels()).toHaveLength(3);
      expect(readSubscriptionPoolClaudeModels()?.find(entry => entry.id === 'claude-opus-4-8'))
        .toMatchObject({ efforts: ['low', 'high', 'xhigh'], supportsFastMode: false });
      raw = [{ value: 'claude-opus-4-8' }];
      await refreshAnthropicModelsFromProbe();
      expect(readSubscriptionPoolClaudeModels()).toHaveLength(3);
      expect(readSubscriptionPoolClaudeModels()?.find(entry => entry.id === 'claude-opus-4-8'))
        .toMatchObject({ efforts: ['low', 'high', 'xhigh'], supportsFastMode: false });
    } finally { setAnthropicModelProbe(null); }
  });

  it('finishes concurrent cold Claude reads when their first CLI result publishes a login notification', async () => {
    h.pools.anthropic!.accounts = [account('default')];
    h.read.mockImplementationOnce(async () => {
      await Promise.resolve();
      syncAnthropicModelsWithClaudeLogin({ loggedIn: true, email: 'account' });
      return { authenticated: true, identity: 'account' };
    });
    const probe = vi.fn(async (onModels: (models: unknown[]) => void) => {
      onModels([{ value: 'claude-opus-4-8', displayName: 'Opus 4.8' }]);
      return true;
    });
    setAnthropicModelProbe(probe);
    try {
      const [ready] = await Promise.all([refreshSubscriptionPoolClaudeModels(), refreshSubscriptionPool('anthropic')]);
      expect(ready).toBe(true);
      expect(hasConnectedSubscriptionPool('anthropic')).toBe(true);
      expect(readSubscriptionPoolClaudeModels()?.map(m => m.id)).toEqual(['claude-opus-4-8']);
      expect(probe).toHaveBeenCalledOnce();
    } finally { setAnthropicModelProbe(null); }
  });

  it('ignores a late Claude default auth read after logout while retaining the second account', async () => {
    setSubscriptionPoolClaudeModelProbe(async profile => [model(profile.configDir)]);
    try {
      await refreshSubscriptionPoolClaudeModels();
      let finish!: (value: unknown) => void;
      h.read.mockImplementation(async (_kind: string, directory: string) => directory.endsWith('default')
        ? new Promise(resolve => { finish = resolve; }) : { authenticated: true, identity: 'account' });
      const reading = refreshSubscriptionPool('anthropic', true);
      resetDefaultSubscriptionClaudeDiscovery(false);
      finish({ authenticated: true, identity: 'account' });
      await reading;
      await refreshSubscriptionPoolClaudeModels();
      expect(readSubscriptionPoolClaudeModels()?.map(m => m.id)).toEqual(['anthropic/second']);
    } finally { setSubscriptionPoolClaudeModelProbe(null); }
  });

  it('does not erase a successful Claude snapshot on a temporary auth read failure', async () => {
    h.pools.anthropic!.accounts = [account('second')];
    const probe = vi.fn(async () => [model('claude-owned')]);
    setSubscriptionPoolClaudeModelProbe(probe);
    const availability: boolean[] = [];
    const stop = onSubscriptionPoolClaudeModelsChanged(() => {
      availability.push(hasUnavailableSubscriptionPoolAccount('anthropic'));
    });
    try {
      await refreshSubscriptionPoolClaudeModels();
      availability.length = 0;
      h.read.mockRejectedValueOnce(new Error('CLI read unavailable'));
      await refreshSubscriptionPool('anthropic', true);
      expect(availability).toEqual([true]);
      h.read.mockRejectedValueOnce(new Error('CLI read still unavailable'));
      await refreshSubscriptionPool('anthropic', true);
      expect(availability).toEqual([true]);
      expect(await refreshSubscriptionPoolClaudeModels()).toBe(false);
      expect(readSubscriptionPoolClaudeModels('anthropic', { includeLastConfirmed: true })?.map(m => m.id)).toEqual(['claude-owned']);
      expect(lastConfirmedSubscriptionModelsAt('anthropic')).toEqual(expect.any(Number));
      expect(readSubscriptionPoolClaudeModels('anthropic', { includeBoundAccounts: true })).toEqual([]);
      await refreshSubscriptionPool('anthropic', true);
      expect(availability).toEqual([true, false]);
      expect(await refreshSubscriptionPoolClaudeModels()).toBe(true);
      expect(probe).toHaveBeenCalledOnce();
      expect(readSubscriptionPoolClaudeModels()?.map(m => m.id)).toEqual(['claude-owned']);
    } finally {
      stop();
      setSubscriptionPoolClaudeModelProbe(null);
    }
  });

  it('discovers each account on its own profile with the built-in disconnected and survives provider renames', async () => {
    const providerId = 'anthropic-sub-12345678';
    h.pools.anthropic!.disconnected = true;
    h.created[providerId] = { kind: 'anthropic', name: 'My OpenAI', account: 'second' };
    h.placement['anthropic:second'] = providerId;
    h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: !directory.endsWith('default'), identity: directory }));
    const probe = vi.fn(async (options?: import('@cindy/maker-core').RefreshLocalModelsOptions) => {
      options?.[NATIVE_SUBSCRIPTION_ACCOUNT]?.assertCurrent();
      options?.onSupportedModels?.([{ value: 'claude-opus-4-8', displayName: 'Opus 4.8' }]);
      return true;
    });
    const engine = withSubscriptionAccounts({ kind: 'claude-code', refreshLocalModels: probe } as unknown as BaseAgent);
    setAnthropicModelProbe((onSupportedModels, profile) => engine.refreshLocalModels({
      onSupportedModels, ...(profile ? { [NATIVE_SUBSCRIPTION_ACCOUNT]: profile } : {}),
    }));
    try {
      expect(await refreshAnthropicModelsFromProbe()).toBe(true);
      expect(probe).toHaveBeenCalledOnce();
      expect(probe.mock.calls[0]![0]?.[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/second');
      expect(readSubscriptionPoolClaudeModels()).toEqual([]);
      expect(readSubscriptionPoolClaudeModels(providerId)?.map(m => m.id)).toEqual(['claude-opus-4-8']);
      const lease = await acquireSubscriptionAccount(providerId, 'claude-opus-4-8', [], false, { resuming: false });
      expect(lease?.account.configDir).toBe('anthropic/second');
      lease?.release();
      h.created[providerId]!.name = 'Renamed again';
      expect(await refreshSubscriptionPoolClaudeModels(false, providerId)).toBe(true);
      expect(probe).toHaveBeenCalledOnce();
      expect(readSubscriptionPoolClaudeModels(providerId)?.map(m => m.id)).toEqual(['claude-opus-4-8']);
      resetDefaultSubscriptionClaudeDiscovery(false);
      expect(readSubscriptionPoolClaudeModels(providerId)?.map(m => m.id)).toEqual(['claude-opus-4-8']);
      h.read.mockResolvedValue({ authenticated: false });
      await refreshSubscriptionPool(providerId, true);
      expect(readSubscriptionPoolClaudeModels(providerId)).toEqual([]);
    } finally { setAnthropicModelProbe(null); }
  });

  it.each(['removal', 'owner change'] as const)('retains only the same login on probe failure and rejects late results after %s', async boundary => {
    const providerId = 'anthropic-sub-12345678';
    h.created[providerId] = { kind: 'anthropic', name: 'Anything', account: 'second' };
    h.placement['anthropic:second'] = providerId;
    const probe = vi.fn(async () => [model('claude-owned')]);
    setSubscriptionPoolClaudeModelProbe(probe);
    try {
      await refreshSubscriptionPoolClaudeModels(false, providerId);
      probe.mockRejectedValueOnce(new Error('offline'));
      expect(await refreshSubscriptionPoolClaudeModels(true, providerId)).toBe(false);
      expect(readSubscriptionPoolClaudeModels(providerId)?.map(m => m.id)).toEqual(['claude-owned']);
      let finish!: (models: ReturnType<typeof model>[]) => void;
      probe.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const flight = refreshSubscriptionPoolClaudeModels(true, providerId);
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      if (boundary === 'removal') h.pools.anthropic!.accounts = h.pools.anthropic!.accounts.filter(a => a.id !== 'second');
      else h.owner += '-switched';
      finish([model('late-account-model')]);
      expect(await flight).toBe(false);
      expect(readSubscriptionPoolClaudeModels(providerId)).toEqual([]);
    } finally { setSubscriptionPoolClaudeModelProbe(null); }
  });
});

describe('pooled Codex model discovery', () => {
  describe('manual refresh of a Codex source holding moved accounts', () => {
    const sub = 'openai-sub-12345678';
    const legacyAccounts = { 'openai-old': 'imported', 'openai-two': 'two' };
    const nativeOnly = { id: 'gpt-native' };
    function setup(target: string, ids: string[], paused: string[] = []) {
      h.pools.openai = { strategy: 'order', legacyCodexAccounts: legacyAccounts,
        accounts: ids.map(id => ({ ...account(id), paused: paused.includes(id) })) };
      if (target === sub) h.created[sub] = { kind: 'openai', name: 'Separate', account: 'default' };
      for (const id of ids) h.placement[`openai:${id}`] = target;
      h.importedRead.mockImplementation(async (id: string) => ({ authenticated: true, identity: `${id}@example.test` }));
      h.rpc.mockResolvedValue({ data: [nativeOnly], nextCursor: null });
      const native = vi.fn<BaseAgent['refreshLocalModels']>(async options => { options?.assertCurrent?.(); return true; });
      const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: native } as unknown as BaseAgent);
      const refresh = (assertCurrent?: () => void) => refreshCodexSourceModels(
        { providerId: target, credentialMode: 'oauth-bearer', ...(assertCurrent && { assertCurrent }) },
        options => agent.refreshLocalModels(options));
      return { native, agent, refresh, queried: () => native.mock.calls.map(([options]) => options?.providerId).sort(),
        directories: () => h.rpc.mock.calls.map(([directory]) => directory) };
    }

    it.each([
      ['separate source with a native account', sub, ['default', 'imported', 'two'], ['openai-old', 'openai-two'], ['openai/default']],
      ['separate source with only legacy accounts', sub, ['imported', 'two'], ['openai-old', 'openai-two'], []],
      ['original connection with other accounts', 'openai-old', ['default', 'imported', 'two'], ['openai-old', 'openai-two'], ['openai/default']],
      ['original connection with only a native account', 'openai-old', ['default'], [], ['openai/default']],
    ] as const)('queries every current account of a %s once', async (_name, target, ids, legacy, native) => {
      const source = setup(target, [...ids]);
      expect(await source.refresh()).toBe(true);
      expect(source.queried()).toEqual(legacy);
      expect(source.directories()).toEqual(native);
      expect(h.bindings.size).toBe(0);
    });

    it('leaves an original connection without moved accounts on its existing path', async () => {
      const source = setup('openai-old', ['imported']);
      expect(await source.refresh()).toBe(true);
      expect(source.native).toHaveBeenCalledExactlyOnceWith({ providerId: 'openai-old', credentialMode: 'oauth-bearer' });
      expect(h.rpc).not.toHaveBeenCalled();
    });

    it('does not query accounts placed in another source', async () => {
      const source = setup(sub, ['default', 'imported', 'two']);
      h.placement['openai:two'] = 'openai-two';
      expect(await source.refresh()).toBe(true);
      expect(source.queried()).toEqual(['openai-old']);
    });

    it('skips paused and signed-out accounts and fails when no account was queried', async () => {
      const source = setup(sub, ['default', 'imported', 'two'], ['default', 'two']);
      expect(await source.refresh()).toBe(true);
      expect(source.queried()).toEqual(['openai-old']);
      expect(h.rpc).not.toHaveBeenCalled();
      h.pools.openai!.accounts = h.pools.openai!.accounts.map(entry => ({ ...entry, paused: true }));
      expect(await source.refresh()).toBe(false);
      expect(source.native).toHaveBeenCalledOnce();
    });

    it.each([
      ['with an active moved account', ['default'], ['openai-old']],
      ['with every account paused', ['default', 'imported'], []],
    ] as const)('keeps querying a paused native account bound to a task %s', async (_name, paused, legacy) => {
      const source = setup(sub, ['default', 'imported'], [...paused]);
      h.bindings.set('task:bound', { providerId: 'openai', accountId: 'default', via: sub });
      expect(await source.refresh()).toBe(true);
      expect(source.directories()).toEqual(['openai/default']);
      expect(source.queried()).toEqual(legacy);
      expect(readSubscriptionPoolCodexModels(sub, { includeBoundAccounts: true })?.map(model => model.id)).toEqual(['gpt-native']);
      expect(readSubscriptionPoolCodexModels(sub)).toEqual([]);
      expect(h.pools.openai!.accounts.filter(entry => entry.paused).map(entry => entry.id)).toEqual(paused);
    });

    it('does not query bound paused accounts that are legacy, signed out, or placed in another source', async () => {
      const source = setup(sub, ['default', 'imported', 'second'], ['default', 'imported', 'second']);
      h.placement['openai:second'] = 'openai';
      for (const id of ['default', 'imported', 'second']) h.bindings.set(`task:${id}`, { providerId: 'openai', accountId: id });
      h.read.mockResolvedValue({ authenticated: false });
      expect(await source.refresh()).toBe(false);
      expect(source.native).not.toHaveBeenCalled();
      expect(h.rpc).not.toHaveBeenCalled();
    });

    it('keeps querying a paused original connection without querying other paused accounts', async () => {
      const source = setup('openai-old', ['default', 'imported', 'two'], ['default', 'imported', 'two']);
      h.bindings.set('task:bound', { providerId: 'openai', accountId: 'default' });
      expect(await source.refresh()).toBe(true);
      expect(source.queried()).toEqual(['openai-old']);
      expect(h.rpc).not.toHaveBeenCalled();
      source.native.mockResolvedValue(false);
      expect(await source.refresh()).toBe(false);
    });

    it('fails without a query when the only moved account is signed out', async () => {
      const source = setup(sub, ['imported']);
      h.importedRead.mockResolvedValue({ authenticated: false });
      expect(await source.refresh()).toBe(false);
      expect(source.native).not.toHaveBeenCalled();
    });

    it('reports a failed account after the remaining accounts finish', async () => {
      const source = setup(sub, ['default', 'imported', 'two']);
      source.native.mockImplementation(async options => options?.providerId !== 'openai-old');
      expect(await source.refresh()).toBe(false);
      expect(source.queried()).toEqual(['openai-old', 'openai-two']);
      let finished = false;
      source.native.mockImplementation(async options => {
        if (options?.providerId === 'openai-old') throw new Error('synthetic read failure');
        await new Promise(resolve => setTimeout(resolve, 5));
        return finished = true;
      });
      await expect(source.refresh()).rejects.toThrow('synthetic read failure');
      expect(finished).toBe(true);
      source.native.mockResolvedValue(true);
      h.rpc.mockRejectedValueOnce(new Error('native read failure'));
      expect(await source.refresh()).toBe(false);
      expect(await source.refresh()).toBe(true);
    });

    it.each(['moved', 'paused', 'owner', 'login', 'caller'] as const)('rejects results after the account changes: %s', async reason => {
      const source = setup(sub, ['default', 'imported']);
      let callerCurrent = true;
      const published = vi.fn();
      source.native.mockImplementation(async options => {
        if (reason === 'moved') h.placement['openai:imported'] = 'openai-old';
        if (reason === 'paused') h.pools.openai!.accounts = h.pools.openai!.accounts.map(entry => ({ ...entry, paused: true }));
        if (reason === 'owner') h.owner += '-switched';
        if (reason === 'caller') callerCurrent = false;
        if (reason === 'login') {
          h.importedRead.mockResolvedValue({ authenticated: true, identity: 'replacement@example.test' });
          await refreshSubscriptionPool(sub, true);
        }
        options?.assertCurrent?.();
        published();
        return true;
      });
      await expect(source.refresh(() => { if (!callerCurrent) throw new Error('caller changed'); })).rejects.toThrow(/changed/);
      expect(published).not.toHaveBeenCalled();
    });

    it('keeps concurrent refreshes of different sources separate and joins native reads of one source', async () => {
      const source = setup(sub, ['default', 'imported', 'two']);
      h.placement['openai:two'] = 'openai-two';
      const other = refreshCodexSourceModels({ providerId: 'openai-two', credentialMode: 'oauth-bearer' },
        options => source.agent.refreshLocalModels(options));
      expect(await Promise.all([source.refresh(), source.refresh(), other])).toEqual([true, true, true]);
      expect(source.queried()).toEqual(['openai-old', 'openai-old', 'openai-two']);
      expect(source.directories()).toEqual(['openai/default']);
    });

    it('reaches moved accounts through provider rediscovery', async () => {
      const source = setup(sub, ['default', 'imported']);
      const rediscover = createSubscriptionModelRediscovery({
        resolvePoolProvider: resolveSubscriptionPoolProvider, isCodexAccountProvider: () => false,
        codexAccountState: () => ({ authenticated: true }), getScopeKey: () => h.owner,
        refreshAgentLocalModels: (_agent, options) => refreshCodexSourceModels(options, next => source.agent.refreshLocalModels(next)),
      });
      await expect(rediscover(sub)).resolves.toBeNull();
      expect(source.queried()).toEqual(['openai-old']);
      source.native.mockResolvedValue(false);
      await expect(rediscover(sub)).rejects.toThrow(/current snapshot/);
    });
  });

  it.each(['openai', undefined])('refreshes the serving legacy catalog with a paused default (source: %s)', async providerId => {
    h.pools.openai = { strategy: 'order', accounts: [{ ...account('default'), paused: true }, account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    let discovered = 'stale-model';
    const refresh = vi.fn<BaseAgent['refreshLocalModels']>(async options => {
      if (options?.providerId !== 'openai-old' || options.credentialMode !== 'oauth-bearer') return false;
      discovered = 'gpt-new-from-account';
      return true;
    });
    const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: refresh } as unknown as BaseAgent);
    const listed = () => {
      const legacy = buildUserProvider({ id: 'openai-old', name: 'Legacy account', auth: { method: 'oauth', native: 'codex' },
        runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [{ id: discovered, name: discovered }] } },
      }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      const catalog = projectSubscriptionPoolCatalog({ ...BUNDLED_CATALOG, providers: [...BUNDLED_CATALOG.providers, legacy] }, {
        readPool, accountProviderId, readMergedProviderAccount, readProviderBoundAccountIds,
        readSubscriptionPoolCodexModels, readSubscriptionPoolClaudeModels, getActiveCatalogWithCodexModels,
        getActiveCatalogWithClaudeModels, codexAccountState: () => ({ authenticated: true }),
      });
      return catalog.providers.find(row => row.id === 'openai')?.models.codex?.map(model => model.id);
    };
    expect(listed()).toContain('stale-model');
    expect(await agent.refreshLocalModels({ providerId, credentialMode: 'oauth-bearer' })).toBe(true);
    expect(refresh).toHaveBeenCalledOnce();
    expect(h.rpc).not.toHaveBeenCalled();
    expect(listed()).toContain('gpt-new-from-account');
    expect(listed()).not.toContain('stale-model');
    expect(h.bindings.size).toBe(0);
  });

  it('refreshes native and merged accounts together without probing paused or separately placed legacy accounts', async () => {
    h.pools.openai = { strategy: 'order',
      accounts: [account('default'), account('one'), account('two'), { ...account('paused'), paused: true }, account('elsewhere')],
      legacyCodexAccounts: { 'openai-one': 'one', 'openai-two': 'two', 'openai-paused': 'paused', 'openai-elsewhere': 'elsewhere' } };
    h.placement['openai:elsewhere'] = 'openai-sub-12345678';
    h.created['openai-sub-12345678'] = { kind: 'openai', name: 'Separate', account: 'elsewhere' };
    const refresh = vi.fn<BaseAgent['refreshLocalModels']>().mockResolvedValue(true);
    const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: refresh } as unknown as BaseAgent);
    expect(await agent.refreshLocalModels({ providerId: 'openai' })).toBe(true);
    expect(refresh.mock.calls.map(([options]) => options?.providerId).sort()).toEqual(['openai-one', 'openai-two']);
    expect(h.rpc.mock.calls.map(([directory]) => directory)).toEqual(['openai/default']);
    expect(await agent.refreshLocalModels({ providerId: 'openai-sub-12345678' })).toBe(true);
    expect(refresh.mock.lastCall?.[0]?.providerId).toBe('openai-elsewhere');
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(h.rpc).toHaveBeenCalledOnce();
  });

  it('targets the merged provider without a native account and preserves isolated API discovery', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('imported')], legacyCodexAccounts: { 'openai-old': 'imported' } };
    const refresh = vi.fn<BaseAgent['refreshLocalModels']>().mockResolvedValue(true);
    const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: refresh } as unknown as BaseAgent);
    expect(await agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).toBe(true);
    expect(refresh).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: 'openai-old', credentialMode: 'oauth-bearer' }));
    const onModelsListed = vi.fn();
    await agent.refreshLocalModels({ credentialMode: 'provider-oauth', onModelsListed });
    expect(refresh).toHaveBeenLastCalledWith({ credentialMode: 'provider-oauth', onModelsListed });
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.bindings.size).toBe(0);
  });

  it('keeps a late Codex phase under the backfill that started it once discovery is running', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('one'), account('two')],
      legacyCodexAccounts: { 'openai-one': 'one', 'openai-two': 'two' } };
    let at = 0;
    const timings = createReadinessStageTimings(() => at);
    const starts: Array<{ providerId?: string; resolve: () => void; reject: (error: Error) => void }> = [];
    const refresh = vi.fn<BaseAgent['refreshLocalModels']>(async options => {
      const observe = options!.observePhases!();
      await observe('codex-host-start', () => new Promise<void>((resolve, reject) => {
        starts.push({ providerId: options?.providerId, resolve, reject });
      }));
      await observe('codex-model-list', async () => undefined);
      return true;
    });
    const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: refresh } as unknown as BaseAgent);
    const refreshModels = (observePhases?: LocalModelRefreshPhaseSource) =>
      agent.refreshLocalModels({ credentialMode: 'oauth-bearer', observePhases });
    const coordinator = createCodexModelBackfillCoordinator({
      hasCodexLogin: async () => true, hasCodexModels: () => false, refreshLive: refreshModels,
      onApplied: vi.fn(), log: { info: vi.fn(), warn: vi.fn() },
    });

    const backfill = timings.observe('codex-model-backfill',
      observePhases => coordinator.request({ observePhases }), { outcome: outcome => outcome });
    await vi.waitFor(() => expect(starts).toHaveLength(2));
    const [failing, late] = ['openai-one', 'openai-two'].map(id => starts.find(start => start.providerId === id)!);
    at = 100;
    failing!.reject(new Error('account one failed'));
    expect(await backfill).toBe('error');

    at = 200;
    const discovery = refreshBuiltinProviderModels('openai', {
      refreshXd: async () => undefined, refreshAnthropic: async () => true, refreshOpenAi: refreshModels,
      refreshOpenAiMedia: async () => true, refreshXai: async () => true, refreshXaiMedia: async () => true,
    }, timings.observe);
    await vi.waitFor(() => expect(starts).toHaveLength(4));
    const lists = () => timings.snapshot().filter(({ stage }) => stage === 'codex-model-list');
    at = 300;
    late!.resolve();
    await vi.waitFor(() => expect(lists()).toHaveLength(1));
    at = 400;
    for (const start of starts.slice(2)) start.resolve();
    await discovery;

    const [lateList, ...discoveryLists] = lists();
    expect(lateList).toMatchObject({ atMs: 300, parent: 'codex-model-backfill' });
    expect(discoveryLists).toEqual([
      expect.objectContaining({ atMs: 400, parent: 'openai-chat-models' }),
      expect.objectContaining({ atMs: 400, parent: 'openai-chat-models' }),
    ]);
    const phases = timings.snapshot().filter(({ parent }) => parent);
    expect(phases.map(({ stage, parent, refresh: run }) => [run, parent, stage]).sort()).toEqual([
      [1, 'codex-model-backfill', 'codex-host-start'],
      [2, 'codex-model-backfill', 'codex-host-start'], [2, 'codex-model-backfill', 'codex-model-list'],
      [3, 'openai-chat-models', 'codex-host-start'], [3, 'openai-chat-models', 'codex-model-list'],
      [4, 'openai-chat-models', 'codex-host-start'], [4, 'openai-chat-models', 'codex-model-list'],
    ]);
    expect(JSON.stringify(timings.snapshot())).not.toMatch(/openai-one|openai-two/);
  });

  it('does not refresh a paused legacy login during automatic account discovery', async () => {
    h.pools.openai = { strategy: 'order', accounts: [{ ...account('imported'), paused: true }],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    const refresh = vi.fn<BaseAgent['refreshLocalModels']>().mockResolvedValue(true);
    const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: refresh } as unknown as BaseAgent);
    expect(await agent.refreshLocalModels({ credentialMode: 'oauth-bearer' })).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it.each(['paused', 'signed-out', 'disconnected', 'failed', 'moved', 'owner'] as const)(
    'does not report a successful legacy rediscovery after %s', async reason => {
      h.pools.openai = { strategy: 'order', disconnected: reason === 'disconnected',
        accounts: [{ ...account('default'), paused: true }, { ...account('imported'), paused: reason === 'paused' }],
        legacyCodexAccounts: { 'openai-old': 'imported' } };
      if (reason === 'signed-out') h.importedRead.mockResolvedValue({ authenticated: false });
      const refresh = vi.fn<BaseAgent['refreshLocalModels']>(async options => {
        if (reason === 'moved') h.placement['openai:imported'] = 'openai-sub-12345678';
        if (reason === 'owner') h.owner += '-switched';
        options?.assertCurrent?.();
        return reason !== 'failed';
      });
      const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: refresh } as unknown as BaseAgent);
      const refreshing = agent.refreshLocalModels({ providerId: 'openai', credentialMode: 'oauth-bearer' });
      if (reason === 'moved' || reason === 'owner') await expect(refreshing).rejects.toThrow(/changed/);
      else expect(await refreshing).toBe(false);
      expect(refresh).toHaveBeenCalledTimes(['failed', 'moved', 'owner'].includes(reason) ? 1 : 0);
      expect(h.rpc).not.toHaveBeenCalled();
    },
  );

  it('manually refreshes a renamed independent source without using the disconnected default', async () => {
    const providerId = 'openai-sub-12345678';
    h.pools.openai = { strategy: 'expiring', disconnected: true, accounts: [account('default'), account('second')] };
    h.created[providerId] = { kind: 'openai', name: 'Claude', account: 'second' };
    h.placement['openai:second'] = providerId;
    h.rpc.mockImplementation(async (directory: string) => ({ data: [{ id: `${directory}-model` }] }));
    const fallback = vi.fn(async () => false);
    const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: fallback } as unknown as BaseAgent);
    expect(await agent.refreshLocalModels({ providerId, credentialMode: 'oauth-bearer' })).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
    expect(h.rpc.mock.calls.map(call => call[0])).toEqual(['openai/second']);
    expect(readSubscriptionPoolCodexModels(providerId)?.map(model => model.id)).toEqual(['openai/second-model']);
    h.pools.openai.legacyCodexAccounts = { 'legacy-codex': 'third' };
    h.pools.openai.accounts.push(account('third'));
    expect(await agent.refreshLocalModels({ providerId: 'legacy-codex', credentialMode: 'oauth-bearer' })).toBe(false);
    expect(fallback).toHaveBeenCalledExactlyOnceWith({ providerId: 'legacy-codex', credentialMode: 'oauth-bearer' });
    expect(h.rpc).toHaveBeenCalledOnce();
  });

  it('publishes effective changes to existing agent capabilities and ignores unchanged or stale reads', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const byAgent = new Map<string, { availableModels: import('@cindy/maker-core').ModelDescriptor[] }>();
    const target = { getCapabilities(kind: string) {
      if (!byAgent.has(kind)) byAgent.set(kind, { availableModels: [] });
      return byAgent.get(kind)!;
    } };
    const capabilities = target.getCapabilities('codex');
    const push = vi.fn(() => refreshCatalogDerivedModels(target,
      getActiveCatalogWithCodexModels(readSubscriptionPoolCodexModels() ?? [])));
    const stop = onSubscriptionPoolCodexModelsChanged(push);
    try {
      h.rpc.mockImplementation(async (directory: string) => ({ data: [{ id: directory.endsWith('default')
        ? 'gpt-default-only' : 'gpt-second-only' }], nextCursor: null }));
      await refreshSubscriptionPool('openai');
      await refreshSubscriptionPoolCodexModels();
      expect(capabilities.availableModels.map(m => m.id)).toContain('gpt-second-only');
      const broadcasts = push.mock.calls.length;
      await refreshSubscriptionPoolCodexModels(true);
      expect(push).toHaveBeenCalledTimes(broadcasts);
      resetDefaultSubscriptionCodexDiscovery(false);
      expect(capabilities.availableModels.map(m => m.id)).not.toContain('gpt-default-only');
      expect(capabilities.availableModels.map(m => m.id)).toContain('gpt-second-only');
      await runSubscriptionAccountCommand({ providerId: 'openai', action: 'configure', accountId: 'second', paused: true });
      expect(capabilities.availableModels.map(m => m.id)).not.toContain('gpt-second-only');
      await runSubscriptionAccountCommand({ providerId: 'openai', action: 'configure', accountId: 'second', paused: false });
      expect(capabilities.availableModels.map(m => m.id)).toContain('gpt-second-only');
      let complete!: (value: unknown) => void;
      h.rpc.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
      const pending = refreshSubscriptionPoolCodexModels(true);
      await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
      h.owner = 'next-owner';
      const beforeLate = push.mock.calls.length;
      complete({ data: [{ id: 'stale-model' }], nextCursor: null });
      await pending;
      expect(push).toHaveBeenCalledTimes(beforeLate);
    } finally { stop(); }
  });

  it.each(['pages', 'items'] as const)('bounds discovery by %s without publishing a partial list', async budget => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    await refreshSubscriptionPool('openai');
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-complete' }], nextCursor: null });
    await refreshSubscriptionPoolCodexModels();
    let calls = 0;
    h.rpc.mockImplementation(async () => {
      if (calls >= 10) throw new Error('fixture ends after the expected page budget');
      return {
        data: Array.from({ length: budget === 'items' ? 1001 : 1 }, (_, i) => ({ id: `partial-${i}` })),
        nextCursor: budget === 'pages' ? `unique-${++calls}` : null,
      };
    });
    const before = h.rpc.mock.calls.length;
    await refreshSubscriptionPoolCodexModels(true);
    expect(h.rpc.mock.calls.length - before).toBe(budget === 'pages' ? 10 : 1);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['gpt-complete']);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-recovered' }], nextCursor: null });
    await refreshSubscriptionPoolCodexModels(true);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['gpt-recovered']);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
  });

  it.each(['order', 'expiring', 'rotate'] as const)('uses account membership for %s selection and replacement', async strategy => {
    h.pools.openai = { strategy, accounts: [account('default'), account('second')] };
    h.rpc.mockImplementation(async (directory: string) => ({
      data: [{ id: directory.endsWith('default') ? 'default-only' : 'gpt-second-only' }], nextCursor: null,
    }));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionAccountBlocked('openai', 'default', 'gpt-second-only')).toBe(true);
    for (const model of ['gpt-second-only', 'chatgpt/gpt-second-only']) {
      const lease = await acquireSubscriptionAccount('openai', model, []);
      expect(lease?.accountId).toBe('second');
      const apply = vi.fn(async () => {});
      await expect(lease?.changeModel('default-only', apply)).rejects.toThrow('does not offer this model');
      expect(apply).not.toHaveBeenCalled();
      lease?.release();
      h.bindings.set('task:replace', { providerId: 'openai', accountId: 'default' });
      const replacement = await acquireSubscriptionAccount('openai', model, ['task:replace'], false, { resuming: false });
      expect(replacement?.accountId).toBe('second');
      replacement?.release();
    }
  });

  it.each([true, false])('keeps the active Codex catalog through a same-plan quota notification (workspace known: %s)', async workspaceKnown => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockResolvedValue({ authenticated: true, identity: 'same-login', plan: 'pro' });
    if (!workspaceKnown) h.tokens.mockRejectedValue(new Error('native-only login'));
    const model = 'gpt-6.2-sol';
    h.rpc.mockResolvedValue({ data: [{ id: model }] });
    const lease = await acquireSubscriptionAccount('openai', model, []);
    try {
      expect(readSubscriptionPoolCodexModels()?.map(entry => entry.id)).toEqual([model]);
      h.rpc.mockImplementationOnce(async () => {
        observeSubscriptionAccountUsage(lease!.account, { limitId: 'codex', planType: 'pro',
          primary: { usedPercent: 10, windowMinutes: 300 } });
        return { data: [{ id: model }, { id: 'new-model' }] };
      });
      await refreshSubscriptionPoolCodexModels(true);
      expect(readSubscriptionPoolCodexModels()?.map(entry => entry.id)).toEqual([model, 'new-model']);
    } finally { lease?.release(); }
  });

  it('recovers transient model reads in the same auth snapshot and supports manual retry', async () => {
    vi.useFakeTimers();
    try {
      h.pools.openai = { strategy: 'order', accounts: [{ ...account('default'), paused: true }, account('second')] };
      await refreshSubscriptionPool('openai');
      h.rpc.mockRejectedValueOnce(new Error('temporary read failure'))
        .mockResolvedValue({ data: [{ id: 'gpt-recovered' }], nextCursor: null });
      await refreshSubscriptionPoolCodexModels();
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
      expect(readSubscriptionAccountBlocked('openai', 'second', 'gpt-recovered')).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      await refreshSubscriptionPoolCodexModels();
      expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['gpt-recovered']);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      const before = h.read.mock.calls.length;
      const nativeRefresh = vi.fn();
      const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: nativeRefresh } as unknown as BaseAgent);
      let started!: () => void;
      const entered = new Promise<void>(resolve => { started = resolve; });
      let complete!: (value: unknown) => void;
      h.rpc.mockImplementationOnce(() => { started(); return new Promise(resolve => { complete = resolve; }); });
      const callsBeforeRefresh = h.rpc.mock.calls.length;
      const manual = agent.refreshLocalModels();
      const joined = agent.refreshLocalModels();
      await entered;
      complete({ data: [{ id: 'gpt-recovered' }], nextCursor: null });
      expect(await Promise.all([manual, joined])).toEqual([true, true]);
      expect(h.rpc).toHaveBeenCalledTimes(callsBeforeRefresh + 1);
      h.rpc.mockRejectedValueOnce(new Error('another temporary failure'));
      expect(await agent.refreshLocalModels()).toBe(false);
      expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['gpt-recovered']);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
      expect(await agent.refreshLocalModels()).toBe(true);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      expect(h.read).toHaveBeenCalledTimes(before);
      h.rpc.mockResolvedValue({ data: [], nextCursor: null });
      expect(await agent.refreshLocalModels()).toBe(true);
      expect(readSubscriptionPoolCodexModels()).toEqual([]);
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      const calls = h.rpc.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3_000);
      await refreshSubscriptionPoolCodexModels();
      expect(h.rpc).toHaveBeenCalledTimes(calls);
    } finally { vi.useRealTimers(); }
  });

  it('publishes only healthy saved accounts, restores the default, and fails closed without a healthy account', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    let defaultHealthy = false;
    let secondHealthy = true;
    h.read.mockImplementation(async (_provider: string, directory: string) => ({
      authenticated: directory.endsWith('default') ? defaultHealthy : secondHealthy,
      identity: directory,
    }));
    h.rpc.mockImplementation(async (directory: string, method: string, params: { cursor: string | null }) => {
      expect(method).toBe('model/list');
      return { data: [{ id: directory.endsWith('default') ? 'default-model' : params.cursor ? 'second-page' : 'healthy-model' }],
        nextCursor: directory.endsWith('second') && !params.cursor ? 'page-2' : null };
    });
    h.modelCacheRead.mockImplementation(async (file: string) => JSON.stringify({ models: [{
      slug: 'healthy-model', visibility: 'list', supported_in_api: true,
      context_window: file.includes('second') ? 600_000 : 100_000,
      input_modalities: ['text', 'image'],
    }, { slug: 'cache-only-model', visibility: 'list', supported_in_api: true }] }));
    await refreshSubscriptionPool('openai');
    await Promise.all([refreshSubscriptionPoolCodexModels(), refreshSubscriptionPoolCodexModels()]);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['healthy-model', 'second-page']);
    expect(readSubscriptionPoolCodexModels()?.[0]).toMatchObject({ contextWindow: 600_000, supportsImageInput: true });
    expect(h.rpc).toHaveBeenCalledTimes(2);
    const lease = await acquireSubscriptionAccount('openai', 'healthy-model', [], false, { remote: true });
    expect(lease?.account.configDir).toBe('openai/second');
    lease?.release();
    defaultHealthy = true;
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['default-model', 'healthy-model', 'second-page']);
    resetDefaultSubscriptionCodexDiscovery(false);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['healthy-model', 'second-page']);
    resetDefaultSubscriptionCodexDiscovery(true);
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    h.pools.openai.accounts[1].paused = true;
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['default-model']);
    defaultHealthy = false;
    secondHealthy = false;
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    await expect(acquireSubscriptionAccount('openai', 'healthy-model', [])).rejects.toThrow('No subscription account');
    h.owner = 'other-owner';
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
  });

  it('preserves supportsAudioInput from cache fallback, live model/list overrides, and snapshot restore', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({
      data: [
        { id: 'cache-audio' },
        { id: 'live-audio-only', inputModalities: ['text', 'audio'] },
        { id: 'live-no-audio', inputModalities: ['text', 'image'] },
      ],
      nextCursor: null,
    });
    h.modelCacheRead.mockResolvedValue(JSON.stringify({
      models: [
        { slug: 'cache-audio', visibility: 'list', supported_in_api: true, input_modalities: ['text', 'image', 'audio'] },
        { slug: 'live-no-audio', visibility: 'list', supported_in_api: true, input_modalities: ['text', 'image', 'audio'] },
      ],
    }));

    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();

    const live = new Map(readSubscriptionPoolCodexModels()?.map(model => [model.id, model]));
    expect(live.get('cache-audio')).toMatchObject({
      supportsImageInput: true,
      supportsAudioInput: true,
      discoveredMetadata: { supportsImageInput: true, supportsAudioInput: true },
    });
    expect(live.get('live-audio-only')).toMatchObject({
      supportsImageInput: false,
      supportsAudioInput: true,
      discoveredMetadata: { supportsImageInput: false, supportsAudioInput: true },
    });
    expect(live.get('live-no-audio')).toMatchObject({
      supportsImageInput: true,
      supportsAudioInput: false,
      discoveredMetadata: { supportsImageInput: true, supportsAudioInput: false },
    });

    const owner = h.owner;
    h.owner = 'another-owner';
    readSubscriptionPoolCodexModels();
    h.owner = owner;
    h.rpc.mockRejectedValueOnce(new Error('offline'));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();

    const restored = new Map(readSubscriptionPoolCodexModels()?.map(model => [model.id, model]));
    expect(restored.get('cache-audio')).toMatchObject({
      supportsImageInput: true,
      supportsAudioInput: true,
      discoveredMetadata: { supportsImageInput: true, supportsAudioInput: true },
    });
    expect(restored.get('live-audio-only')).toMatchObject({
      supportsImageInput: false,
      supportsAudioInput: true,
      discoveredMetadata: { supportsImageInput: false, supportsAudioInput: true },
    });
    expect(restored.get('live-no-audio')).toMatchObject({
      supportsImageInput: true,
      supportsAudioInput: false,
      discoveredMetadata: { supportsImageInput: true, supportsAudioInput: false },
    });
  });

  it('discovers only each provider models and keeps independent discovery alive when OpenAI is disconnected', async () => {
    const providerId = 'openai-sub-12345678';
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.created[providerId] = { kind: 'openai', name: 'Separate', account: 'second' };
    h.placement['openai:second'] = providerId;
    let revision = 1;
    h.rpc.mockImplementation(async (directory: string) => ({ data: [{ id: `${directory}-${revision}` }] }));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPool(providerId);
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['openai/default-1']);
    expect(readSubscriptionPoolCodexModels(providerId)?.map(m => m.id)).toEqual(['openai/second-1']);
    const before = readSubscriptionPoolCodexModels(providerId);
    expect(readSubscriptionPoolCodexModels(providerId)).toBe(before);
    h.pools.openai.disconnected = true;
    await refreshSubscriptionPoolCodexModels();
    const changed = vi.fn();
    const stop = onSubscriptionPoolCodexModelsChanged(changed);
    try {
      revision = 2;
      await refreshSubscriptionPoolCodexModels(true);
      expect(readSubscriptionPoolCodexModels()).toEqual([]);
      expect(readSubscriptionPoolCodexModels(providerId)?.map(m => m.id)).toEqual(['openai/second-2']);
      expect(changed).toHaveBeenCalledOnce();
    } finally { stop(); }
  });

  it('retains only bound account models in the full routing view of a merged provider', async () => {
    const providerId = 'openai-sub-12345678';
    h.pools.openai = { strategy: 'order', accounts: ['default', 'second', 'third', 'unrelated'].map(account) };
    h.created[providerId] = { kind: 'openai', name: 'Merged', account: 'second' };
    h.bindings.set('native:old-third', { providerId: 'openai', via: providerId, accountId: 'third' });
    h.rpc.mockImplementation(async (directory: string) => ({ data: [{ id: `${directory}-model` }] }));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels(providerId)?.map(m => m.id)).toEqual(['openai/second-model']);
    const full = readSubscriptionPoolCodexModels(providerId, { includeBoundAccounts: true });
    expect(full?.map(m => m.id)).toEqual(['openai/second-model', 'openai/third-model']);
    expect(readSubscriptionPoolCodexModels(providerId, { includeBoundAccounts: true })).toBe(full);
    expect(readSubscriptionPoolCodexModels(providerId)?.map(m => m.id)).toEqual(['openai/second-model']);
    h.pools.openai.accounts.find(a => a.id === 'third')!.paused = true;
    expect(readSubscriptionPoolCodexModels(providerId, { includeBoundAccounts: true })?.map(m => m.id)).toEqual(['openai/second-model', 'openai/third-model']);
    h.owner += '-restart';
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels(providerId)?.map(m => m.id)).toEqual(['openai/second-model']);
    expect(readSubscriptionPoolCodexModels(providerId, { includeBoundAccounts: true })?.map(m => m.id)).toEqual(['openai/second-model', 'openai/third-model']);
    h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: !directory.endsWith('second'), identity: directory }));
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels();
    expect(hasConnectedSubscriptionPool(providerId)).toBe(false);
    expect(hasConnectedSubscriptionPool(providerId, { includeBoundAccounts: true })).toBe(true);
    h.bindings.set('native:builtin-old', { providerId: 'openai', accountId: 'third' });
    h.placement['openai:third'] = 'openai-sub-87654321';
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).not.toContain('openai/third-model');
    expect(readSubscriptionPoolCodexModels('openai', { includeBoundAccounts: true })?.map(m => m.id)).toContain('openai/third-model');
    h.pools.openai.disconnected = true;
    expect(hasConnectedSubscriptionPool('openai')).toBe(false);
    expect(hasConnectedSubscriptionPool('openai', { includeBoundAccounts: true })).toBe(true);
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    expect(readSubscriptionPoolCodexModels('openai', { includeBoundAccounts: true })?.map(m => m.id)).toEqual(['openai/third-model']);
  });

  it('drops stale in-flight discovery on owner/login changes and never publishes partial or failed lists', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('second')] };
    await refreshSubscriptionPool('openai');
    let complete!: (value: unknown) => void;
    h.rpc.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const old = refreshSubscriptionPoolCodexModels();
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    h.owner = 'next-owner';
    complete({ data: [{ id: 'old-owner-model' }], nextCursor: null });
    await old;
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    await refreshSubscriptionPool('openai');
    h.rpc.mockImplementation(async (_directory: string, _method: string, params: { cursor: string | null }) => {
      if (params.cursor) throw new Error('model list failed');
      return { data: [{ id: 'partial-model' }], nextCursor: 'next' };
    });
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    const calls = h.rpc.mock.calls.length;
    await refreshSubscriptionPoolCodexModels();
    expect(h.rpc).toHaveBeenCalledTimes(calls);
    await refreshSubscriptionPool('openai', true);
    h.rpc.mockResolvedValue({ data: [{ id: 'new-owner-model' }], nextCursor: null });
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['new-owner-model']);
    await refreshSubscriptionPool('openai', true);
    h.rpc.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const callsBeforeLogin = h.rpc.mock.calls.length;
    const beforeLogin = refreshSubscriptionPoolCodexModels();
    await vi.waitFor(() => expect(h.rpc.mock.calls.length).toBeGreaterThan(callsBeforeLogin));
    h.read.mockResolvedValue({ authenticated: true, identity: 'different-login' });
    await refreshSubscriptionPool('openai', true);
    complete({ data: [{ id: 'stale-login-model' }], nextCursor: null });
    await beforeLogin;
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    h.pools.openai.disconnected = true;
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
  });

  it('keeps a revoked default excluded when an earlier auth read finishes late', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    h.rpc.mockImplementation(async (directory: string) => ({ data: [{ id: directory }], nextCursor: null }));
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    let finishAuth!: (value: unknown) => void;
    h.read.mockImplementation(async (_provider: string, directory: string) => directory.endsWith('default')
      ? new Promise(resolve => { finishAuth = resolve; }) : { authenticated: true, identity: 'account' });
    const reading = refreshSubscriptionPool('openai', true);
    resetDefaultSubscriptionCodexDiscovery(false);
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['openai/second']);
    finishAuth({ authenticated: true, identity: 'account' });
    await reading;
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['openai/second']);
  });
});

describe('pooled Codex resets', () => {
  it.each([
    { scope: 'openai', accountId: 'default', configured: true },
    { scope: 'openai-old', accountId: 'second', configured: true },
    { scope: 'openai', accountId: 'default', configured: false },
  ])('publishes fresh quota after resetting $scope (configured pool: $configured)', async ({ scope, accountId, configured }) => {
    if (configured) h.pools.openai = {
      strategy: 'expiring',
      accounts: [account('default'), account('second')],
      legacyCodexAccounts: { 'openai-old': 'second' },
    };
    let redeemed = false;
    const resetsAt = Math.floor(Date.now() / 1000) + 86_400;
    h.usage.mockImplementation(async (_provider, directory: string) => ({
      codexUsage: providerGroupCodexUsageFromReads(null, {
        rateLimits: {
          limitId: 'codex',
          secondary: {
            usedPercent: redeemed && directory.endsWith(accountId) ? 0 : 100,
            windowDurationMins: 10_080,
            resetsAt,
          },
        },
      }, Date.now()),
    }));
    const weeklyUsage = (view: Awaited<ReturnType<typeof readSubscriptionPool>>) =>
      Object.fromEntries(view.accounts.map(entry =>
        [entry.id, entry.usage?.codex?.buckets.codex.secondary?.usedPercent]));
    const initialUsage = configured ? { default: 100, second: 100 } : { default: 100 };
    expect(weeklyUsage(await readSubscriptionPool('openai'))).toEqual(initialUsage);
    const updates: Promise<Awaited<ReturnType<typeof readSubscriptionPool>>>[] = [];
    const unsubscribe = onSubscriptionAccountsChanged((provider, resetAccountId) => {
      if (provider === 'openai' && resetAccountId === accountId) updates.push(readSubscriptionPool('openai'));
    });
    try {
      redeemed = true;
      await refreshCodexSubscriptionAccountAfterReset(scope);
      expect((await Promise.all(updates)).map(weeklyUsage)).toEqual([{ ...initialUsage, [accountId]: 0 }]);
      expect(h.usage.mock.calls).toHaveLength(configured ? 3 : 2);
    } finally {
      unsubscribe();
    }
  });

  it('publishes renewed default Codex quota after a pre-reset refresh finishes', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    const now = Date.now();
    const quota = (usedPercent: number, remainingDays: number) => ({
      codexUsage: providerGroupCodexUsageFromReads(null, {
        rateLimits: {
          limitId: 'codex',
          secondary: {
            usedPercent,
            windowDurationMins: 10_080,
            resetsAt: Math.floor(now / 1000) + remainingDays * 86_400,
          },
        },
      }, now),
    });
    const exhausted = quota(100, 2);
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    let finish!: (value: typeof exhausted) => void;
    const pending = new Promise<typeof exhausted>(resolve => { finish = resolve; });
    h.usage.mockImplementationOnce(() => {
      started();
      return pending;
    });
    h.usage.mockResolvedValue(quota(0, 7));
    const weeklyUsed = (view: Awaited<ReturnType<typeof readSubscriptionPool>>) =>
      view.accounts[0]?.usage?.codex?.buckets.codex.secondary?.usedPercent;
    const updates: Promise<Awaited<ReturnType<typeof readSubscriptionPool>>>[] = [];
    const unsubscribe = onSubscriptionAccountsChanged((provider, accountId) => {
      if (provider === 'openai' && accountId === 'default') updates.push(readSubscriptionPool('openai'));
    });
    try {
      const preResetRefresh = refreshSubscriptionPool('openai', true);
      await reading;
      const resetRefresh = refreshCodexSubscriptionAccountAfterReset('openai');
      finish(exhausted);
      expect(weeklyUsed(await preResetRefresh)).toBe(100);
      await resetRefresh;
      expect((await Promise.all(updates)).map(weeklyUsed)).toEqual([0]);
    } finally {
      unsubscribe();
    }
  });

  it('reads, automatically redeems and refreshes only the selected account', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second'), account('third')] };
    const redeemed = new Set<string>();
    const now = Date.now();
    const response = (directory: string) => ({
      rateLimits: { secondary: { usedPercent: redeemed.has(directory) ? 0 : 100,
        windowDurationMins: 10080, resetsAt: now / 1000 + 4 * 86400 } },
      rateLimitsByLimitId: null,
      rateLimitResetCredits: { availableCount: redeemed.has(directory) ? 0 : 1, credits: redeemed.has(directory) ? [] : [{
        id: directory + '-credit', status: 'available', resetType: 'codexRateLimits',
        grantedAt: 1, expiresAt: now / 1000 + 86400, title: null, description: null,
      }] },
    });
    h.rpc.mockImplementation(async (directory: string, method: string) => {
      if (method === 'account/rateLimits/read') return response(directory);
      redeemed.add(directory);
      return { outcome: 'reset' };
    });
    const second = pooledCodexResetTarget('openai-account:second')!;
    const third = pooledCodexResetTarget('openai-account:third')!;
    const services = new Map([
      ['openai-account:second', createCodexRateLimitResetService(second)],
      ['openai-account:third', createCodexRateLimitResetService(third)],
    ]);
    const record = vi.fn();
    const engine = new CodexResetAutoUse({
      scope: () => h.owner, now: () => now,
      read: async scope => ({ ...await services.get(scope)!.read(), autoUse: {
        accountKey: scope, settings: { ...DEFAULT_CODEX_RESET_AUTO_USE, enabled: scope.endsWith(':second') },
        customized: true, lastUsedAt: null,
      } }),
      authorized: (_scope, value) => value.autoUse!.settings.enabled,
      consume: (scope, key, authorized) => services.get(scope)!.consume(key, authorized),
      record, refreshWeb: () => second.refresh(), restored: async () => {}, warn: vi.fn(),
    });
    await Promise.all([engine.check('openai-account:second'), engine.check('openai-account:third')]);
    expect([...redeemed]).toEqual(['openai/second']);
    expect(record).toHaveBeenCalledOnce();
    expect(h.usage).toHaveBeenCalledWith('openai', 'openai/second');
    const thirdOffer = (await services.get('openai-account:third')!.read()).resetOffer!;
    await services.get('openai-account:third')!.consume(thirdOffer.idempotencyKey);
    expect([...redeemed]).toEqual(['openai/second', 'openai/third']);
    expect(h.rpc.mock.calls.filter(([, method]) => method === 'account/rateLimitResetCredit/consume')
      .map(([directory, , params]) => [directory, params.creditId])).toEqual([
        ['openai/second', 'openai/second-credit'], ['openai/third', 'openai/third-credit'],
      ]);
    expect(h.rpc.mock.calls.some(([directory]) => directory === 'openai/default')).toBe(false);
  });

  it.each(['removed', 'disconnected', 'owner', 'login'] as const)('rejects a retained reset target after %s', async reason => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    const target = pooledCodexResetTarget('openai-account:second')!;
    if (reason === 'removed') h.pools.openai.accounts.pop();
    if (reason === 'disconnected') h.pools.openai.disconnected = true;
    if (reason === 'owner') h.owner += '-changed';
    if (reason === 'login') {
      h.login.mockImplementation(() => new Promise(() => {}));
      void runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'reset-test' }).catch(() => {});
      await Promise.resolve();
    }
    await expect(target.consumeResetCredit({ creditId: 'credit', idempotencyKey: 'key' })).rejects.toThrow();
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('keeps imported connections on their original reset lock and preference key', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')], legacyCodexAccounts: { 'openai-old': 'second' } };
    const view = await readSubscriptionPool('openai');
    expect(view.accounts[1].codexResetProviderId).toBe('openai-old');
    expect(codexResetProviderIdForAccount('default')).toBe('openai');
    expect(codexResetProviderIdForAccount('second')).toBe('openai-old');
    expect(codexResetProviderIdForAccount('third')).toBe('openai-account:third');
    expect(() => pooledCodexResetTarget('openai-account:second')).toThrow('original account connection');
  });

  it('wakes only a task bound to the restored account and requires known quota', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    h.bindings.set('task:mine', { providerId: 'openai', accountId: 'second' });
    expect(await hasRestoredPooledCodexQuota('openai-account:second', 'other', null)).toBe(false);
    expect(await hasRestoredPooledCodexQuota('openai-account:second', 'mine', null)).toBe(false);
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: { limitId: 'codex',
      updatedAt: Date.now(), primary: null, secondary: { usedPercent: 5, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
    } } } });
    await pooledCodexResetTarget('openai-account:second')!.refresh();
    expect(await hasRestoredPooledCodexQuota('openai-account:second', 'mine', null)).toBe(true);
  });

  it('emits a routine usage notification instead of resetAccountId when announceReset is false', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    const events: Array<{ provider: string; resetAccountId?: string; change?: string }> = [];
    const unsubscribe = onSubscriptionAccountsChanged((provider, resetAccountId, change) => {
      events.push({ provider, resetAccountId, change });
    });
    try {
      await pooledCodexResetTarget('openai-account:second')!.refresh({ announceReset: false });
      await pooledCodexResetTarget('openai-account:second')!.refresh({ announceReset: true });
      expect(events).toEqual([
        { provider: 'openai', resetAccountId: undefined, change: 'usage' },
        { provider: 'openai', resetAccountId: 'second', change: undefined },
      ]);
    } finally {
      unsubscribe();
    }
  });
});

it.each([
  { nextWorkspace: 'another-workspace', expected: 'warming' },
  { nextWorkspace: 'original-workspace', expected: 'ready' },
])('keeps Codex slot capacity only for the same verified workspace ($expected)', async ({ nextWorkspace, expected }) => {
  h.pools.openai = { strategy: 'expiring', accounts: [account('second')] };
  h.login.mockClear();
  let workspace = 'original-workspace';
  let usedPercent = 20;
  const now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 86_400;
  h.tokens.mockImplementation(async () => ({ chatgptAccountId: workspace, canDispatch: () => true }));
  h.usage.mockImplementation(async () => ({ codexUsage: { appServerBuckets: { codex: {
    limitId: 'codex', updatedAt: Date.now(), primary: null,
    secondary: { usedPercent, windowMinutes: 10_080, resetsAt },
  } } } }));
  await readSubscriptionPool('openai');

  const store = getSubscriptionCapacityStore();
  const accountScopeKey = codexCapacityAccountKey('second');
  const poolKey = 'weekly';
  store.clearAccount(accountScopeKey);
  store.observeQuota({ accountScopeKey, poolKey, usedPercent: 0, atMs: now - 2_000,
    resetsAtMs: resetsAt * 1_000, windowMinutes: 10_080 });
  store.recordTurn({ accountScopeKey, poolKey, usd: 10, tokens: 100_000, cacheReadTokens: 0, atMs: now - 1_000 });
  store.observeQuota({ accountScopeKey, poolKey, usedPercent, atMs: now,
    resetsAtMs: resetsAt * 1_000, windowMinutes: 10_080 });
  expect(store.readEstimate(accountScopeKey, poolKey)?.status).toBe('ready');

  h.login.mockImplementationOnce(async () => { workspace = nextWorkspace; usedPercent = 5; });
  await runSubscriptionAccountCommand({
    providerId: 'openai', action: 'login', accountId: 'second', loginKey: 'capacity-relogin',
  });
  expect(store.readEstimate(accountScopeKey, poolKey)?.status).toBe(expected);
});

it.each([
  { nextWorkspace: 'another-workspace', expected: 'warming' },
  { nextWorkspace: 'original-workspace', expected: 'ready' },
])('applies the same verified-workspace rule to the native default Codex slot ($expected)', async ({ nextWorkspace, expected }) => {
  h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
  h.login.mockClear();
  let workspace = 'original-workspace';
  let usedPercent = 20;
  const now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 86_400;
  h.tokens.mockImplementation(async () => ({ chatgptAccountId: workspace, canDispatch: () => true }));
  h.usage.mockImplementation(async () => ({ codexUsage: { appServerBuckets: { codex: {
    limitId: 'codex', updatedAt: Date.now(), primary: null,
    secondary: { usedPercent, windowMinutes: 10_080, resetsAt },
  } } } }));
  await readSubscriptionPool('openai');

  const store = getSubscriptionCapacityStore();
  const accountScopeKey = codexCapacityAccountKey('default');
  const poolKey = 'weekly';
  store.clearAccount(accountScopeKey);
  store.observeQuota({ accountScopeKey, poolKey, usedPercent: 0, atMs: now - 2_000,
    resetsAtMs: resetsAt * 1_000, windowMinutes: 10_080 });
  store.recordTurn({ accountScopeKey, poolKey, usd: 10, tokens: 100_000, cacheReadTokens: 0, atMs: now - 1_000 });
  store.observeQuota({ accountScopeKey, poolKey, usedPercent, atMs: now,
    resetsAtMs: resetsAt * 1_000, windowMinutes: 10_080 });
  expect(store.readEstimate(accountScopeKey, poolKey)?.status).toBe('ready');

  h.login.mockImplementationOnce(async () => { workspace = nextWorkspace; usedPercent = 5; });
  await runSubscriptionAccountCommand({
    providerId: 'openai', action: 'login', accountId: 'default', loginKey: 'capacity-relogin-default',
  });
  expect(store.readEstimate(accountScopeKey, poolKey)?.status).toBe(expected);
});

describe('Claude account renewal', () => {
  const firstExpiry = '2030-02-01T00:00:00.000Z';
  const secondExpiry = '2030-01-05T00:00:00.000Z';
  const renewedExpiry = '2030-02-05T00:00:00.000Z';
  it('keeps the last confirmed identity across logout and restart before renewal', async () => {
    let secondIdentity: string | undefined = 'second@example.test';
    h.read.mockImplementation(async (_provider, directory) => ({
      authenticated: directory === 'anthropic/default' || !!secondIdentity,
      identity: directory === 'anthropic/default' ? 'first@example.test' : secondIdentity,
    }));
    await readSubscriptionPool('anthropic');
    secondIdentity = undefined;
    h.owner = 'owner-a:' + ++generation;
    expect((await readSubscriptionPool('anthropic')).accounts[1]).toMatchObject({
      status: 'signed-out', identity: 'second@example.test',
    });
    h.login.mockImplementationOnce(async () => { secondIdentity = 'wrong@example.test'; });
    await expect(runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'after-restart' }))
      .rejects.toThrow('account_mismatch');
    expect(h.login).toHaveBeenCalledExactlyOnceWith('anthropic', 'anthropic/second', expect.any(AbortSignal),
      { renew: true, expectedEmail: 'second@example.test' });
    expect(h.clearCooling).not.toHaveBeenCalled();
    expect((await readSubscriptionPool('anthropic')).accounts[1].status).toBe('signed-out');
  });

  it('refuses renewal with no known identity before changing the CLI profile', async () => {
    h.read.mockResolvedValue({ authenticated: false });
    await expect(runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'unknown' }))
      .rejects.toThrow('account_identity_unknown');
    expect(h.login).not.toHaveBeenCalled();
    expect(h.clearCooling).not.toHaveBeenCalled();
  });

  it('does not save a late CLI identity after the owner changes', async () => {
    h.pools.anthropic!.accounts = [account('default')];
    let finish!: (auth: { authenticated: boolean; identity: string }) => void;
    h.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = readSubscriptionPool('anthropic');
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce());
    h.owner = 'different-owner:' + ++generation;
    h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
    finish({ authenticated: true, identity: 'previous-owner@example.test' });
    await expect(pending).rejects.toThrow('owner changed');
    expect(h.pools.anthropic.accounts[0]).not.toHaveProperty('lastConfirmedIdentity');
  });

  it('rechecks an externally linked subscription before a live task sends again', async () => {
    h.pools.anthropic!.accounts = [{ ...account('second'), linkedLogin: { directory: '/fixture', identity: 'original' } }];
    h.read.mockResolvedValue({ authenticated: true, identity: 'original' });
    const nativeSend = vi.fn(async () => {});
    const handle = await withSubscriptionAccounts({
      kind: 'claude-code', startSession: async () => ({
        id: 'linked', send: nativeSend, close: async () => {},
        events: async function* () { yield { type: 'done', data: {} }; },
      }),
    } as unknown as BaseAgent).startSession({ providerId: 'anthropic', sessionId: 'linked' } as StartSessionOptions);
    h.read.mockResolvedValue({ authenticated: true, identity: 'replacement' });
    await expect(handle.send({ type: 'user', content: 'continue' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
    expect(nativeSend).not.toHaveBeenCalled();
    await handle.close();
  });

  it.each(['account_mismatch', 'login_cancelled'])('protects an existing handle during renewal and after %s', async reason => {
    h.pools.anthropic!.accounts = [account('second')];
    let identity = 'second@example.test';
    h.read.mockImplementation(async () => ({ authenticated: true, identity }));
    const nativeSend = vi.fn(async () => {});
    const handle = await withSubscriptionAccounts({
      kind: 'claude-code', startSession: async () => ({
        id: 'existing', send: nativeSend, close: async () => {},
        events: async function* () { yield { type: 'done', data: {} }; },
      }),
    } as unknown as BaseAgent).startSession({ providerId: 'anthropic', sessionId: 'existing' } as StartSessionOptions);
    for await (const event of handle.events()) expect(event.type).toBe('done');
    let finish!: () => void;
    h.login.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      if (reason === 'account_mismatch') identity = 'wrong@example.test';
      throw new Error(reason);
    });
    const renewal = runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'existing-renewal' });
    await vi.waitFor(() => expect(h.login).toHaveBeenCalledOnce());
    await expect(handle.send({ type: 'user', content: 'during renewal' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_SIGNING_IN');
    finish();
    await expect(renewal).rejects.toThrow(reason);
    await readSubscriptionPool('anthropic');
    if (reason === 'account_mismatch') {
      await expect(handle.send({ type: 'user', content: 'after wrong login' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      expect(nativeSend).not.toHaveBeenCalled();
    } else {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      try {
        await handle.send({ type: 'user', content: 'original identity confirmed after cancellation' });
        expect(nativeSend).toHaveBeenCalledOnce();
        for await (const event of handle.events()) expect(event.type).toBe('done');
      } finally { clock.mockRestore(); }
    }
    h.login.mockImplementationOnce(async () => { identity = 'second@example.test'; });
    await runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'restore' });
    await handle.send({ type: 'user', content: 'original account restored' });
    expect(nativeSend).toHaveBeenCalledTimes(reason === 'account_mismatch' ? 1 : 2);
    await handle.close();
  });

  it('renews only the selected account and keeps the other expiry and settings', async () => {
    let renewed = false;
    h.read.mockImplementation(async (_provider, directory) => ({
      authenticated: true,
      identity: directory === 'anthropic/default' ? 'first@example.test' : 'second@example.test',
      loginExpiresAt: directory === 'anthropic/default' ? firstExpiry : renewed ? renewedExpiry : secondExpiry,
    }));
    const before = await readSubscriptionPool('anthropic');
    h.login.mockImplementation(async () => { renewed = true; });
    const after = await runSubscriptionAccountCommand({
      action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'renew-second',
    });
    expect(h.login).toHaveBeenCalledExactlyOnceWith('anthropic', 'anthropic/second', expect.any(AbortSignal),
      { renew: true, expectedEmail: 'second@example.test' });
    expect(after.accounts[0]).toEqual(before.accounts[0]);
    expect(after.accounts[1]).toMatchObject({ identity: 'second@example.test', loginExpiresAt: renewedExpiry, status: 'ready' });
    expect(h.pools.anthropic?.accounts[1].reloginIdentity).toBeUndefined();
    expect(h.clearCooling).toHaveBeenCalledExactlyOnceWith('anthropic', 'second');
  });

  it.each(['account_mismatch', 'login_cancelled'])('keeps the selected identity after %s, including a restart and retry', async reason => {
    let secondIdentity = 'second@example.test';
    h.read.mockImplementation(async (_provider, directory) => ({
      authenticated: true,
      identity: directory === 'anthropic/default' ? 'first@example.test' : secondIdentity,
      loginExpiresAt: firstExpiry,
    }));
    await readSubscriptionPool('anthropic');
    h.usage.mockClear();
    h.login.mockImplementationOnce(async () => {
      secondIdentity = 'wrong@example.test';
      throw new Error(reason);
    });
    await expect(runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'wrong' }))
      .rejects.toThrow(reason);
    h.owner = 'owner-a:' + ++generation;
    const after = await readSubscriptionPool('anthropic');
    expect(after.accounts[0]).toMatchObject({ status: 'ready', identity: 'first@example.test', loginExpiresAt: firstExpiry });
    expect(after.accounts[1]).toMatchObject({ status: 'signed-out', identity: 'second@example.test', authIssue: 'claude-account-mismatch' });
    expect(after.accounts[1].loginExpiresAt).toBeUndefined();
    expect(h.usage).not.toHaveBeenCalledWith('anthropic', 'anthropic/second');
    const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    expect(lease?.account.configDir).toBe('anthropic/default');
    lease?.release();
    h.login.mockImplementationOnce(async (_provider, _directory, _signal, options) => {
      expect(options.expectedEmail).toBe('second@example.test');
      secondIdentity = 'second@example.test';
    });
    const retried = await runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'correct' });
    expect(retried.accounts[1]).toMatchObject({ status: 'ready', identity: 'second@example.test' });
    expect(retried.accounts[1].authIssue).toBeUndefined();
    expect(h.pools.anthropic?.accounts[1].reloginIdentity).toBeUndefined();
  });
});

describe('quota overview account reads', () => {
  it('refreshes after an older account read already in flight instead of joining its stale result', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    const quota = (used: number) => ({ codexUsage: { appServerBuckets: { codex: { primary: null,
      secondary: { usedPercent: used, windowMinutes: 10_080, resetsAt: Date.now() / 1000 + 3600 },
    } } } });
    let finish!: (value: ReturnType<typeof quota>) => void;
    h.usage.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const normal = readSubscriptionPool('openai');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    h.usage.mockResolvedValue(quota(70));
    const refresh = refreshSubscriptionPool('openai', true);
    finish(quota(20));
    await normal;
    expect((await refresh).accounts[0].usage?.codex?.buckets.codex.secondary?.usedPercent).toBe(70);
    expect(h.usage).toHaveBeenCalledTimes(2);
  });

  it.each(['anthropic', 'openai'] as const)('refreshes cached %s quota and coalesces concurrent refreshes', async provider => {
    h.pools[provider] = { strategy: 'expiring', accounts: [account('default')] };
    const quota = (used: number) => provider === 'anthropic'
      ? { claudeUsage: { sevenDay: { utilization: used, resetsAt: Date.now() / 1000 + 3600 } } }
      : { codexUsage: { appServerBuckets: { codex: { primary: null, secondary: {
          usedPercent: used, windowMinutes: 10_080, resetsAt: Date.now() / 1000 + 3600,
        } } } } };
    h.usage.mockResolvedValue(quota(20));
    await readSubscriptionPool(provider);
    const count = h.usage.mock.calls.length;
    h.usage.mockResolvedValue(quota(70));
    await readSubscriptionPool(provider);
    expect(h.usage).toHaveBeenCalledTimes(count);
    const [first, second] = await Promise.all([
      refreshSubscriptionPool(provider, true), refreshSubscriptionPool(provider, true),
    ]);
    const used = (view: typeof first) => provider === 'anthropic'
      ? view.accounts[0].usage?.claude?.sevenDay?.utilization
      : view.accounts[0].usage?.codex?.buckets.codex.secondary?.usedPercent;
    expect([used(first), used(second)]).toEqual([70, 70]);
    expect(h.usage).toHaveBeenCalledTimes(count + 1);
    expect(used(await readSubscriptionPool(provider))).toBe(70);
  });

  it('keeps the legacy default plan from its own quota in the menu bar', async () => {
    h.pools.openai = { strategy: 'expiring', legacyCodexDefault: true, accounts: [account('default')] };
    h.usage.mockResolvedValue({ codexPlan: 'pro', codexUsage: { appServerBuckets: { codex: {
      primary: null, secondary: { usedPercent: 40, windowMinutes: 10_080, resetsAt: Date.now() / 1000 + 3600 },
    } } } });
    const view = await readSubscriptionPool('openai');
    expect(subscriptionPoolSources({ id: 'openai' } as ProviderView, view, Date.now())).toMatchObject([
      { account: 'original@example.com', plan: 'Pro', windows: [{ usedPercent: 40 }] },
    ]);
    expect(h.usage).toHaveBeenCalledWith('openai', '/existing-cindy/codex-home');
    expect(h.read).not.toHaveBeenCalled();
  });
});

describe('account handoff concurrency', () => {
  it.each(['quota', 'paused'] as const)('keeps the %s handoff reserved through runtime takeover and the first message', async cause => {
    h.pools.anthropic!.accounts = h.pools.anthropic!.accounts.map(a => ({ ...a, limitSet: true }));
    const original = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    await original!.bind(['task:moving']);
    original!.observeFailure({ sdkError: 'rate_limit' }, 'claude-sonnet', 'run');
    original!.release();
    if (cause === 'paused') h.pools.anthropic!.accounts[0].paused = true;
    const row = { status: 'active', providerId: 'anthropic', agentKind: 'cc', model: 'claude-sonnet', sdkSessionId: null,
      title: null, userSendAt: null, workingDir: null, workspaceKind: null };
    const deps = { readSession: async () => row, isRunning: () => false, rebuild: async () => {} };
    const prepare = cause === 'quota' ? prepareSubscriptionAccountFailover : prepareSubscriptionAccountForSend;
    expect(await prepare('moving', deps)).toBe(true);
    await expect(acquireSubscriptionAccount('anthropic', row.model, ['task:competing'])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async () => ({
      id: 'replacement', send: async () => {}, close: async () => {},
      events: async function* () { yield { type: 'done', data: {} }; },
    }) } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'anthropic', model: row.model, sessionId: 'moving' } as StartSessionOptions);
    expect((await readSubscriptionPool('anthropic')).accounts.map(a => a.running)).toEqual([0, 1]);
    await expect(acquireSubscriptionAccount('anthropic', row.model, ['task:competing'])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
    await handle.send({ type: 'user', content: 'continue' });
    for await (const event of handle.events()) expect(event.type).toBe('done');
    const next = await acquireSubscriptionAccount('anthropic', row.model, ['task:competing']);
    expect(next?.accountId).toBe('second');
    next?.release();
    await handle.close();
  });

  it('expires an abandoned handoff and rechecks its limit before a late takeover', async () => {
    vi.useFakeTimers();
    try {
      h.pools.anthropic!.accounts = h.pools.anthropic!.accounts.map(a => ({ ...a, limitSet: true }));
      h.bindings.set('task:moving', { providerId: 'anthropic', accountId: 'default' });
      h.pools.anthropic!.accounts[0].paused = true;
      await prepareSubscriptionAccountForSend('moving', {
        readSession: async () => ({ status: 'active', providerId: 'anthropic', agentKind: 'cc' } as SessionRowSnapshot),
        isRunning: () => false, rebuild: async () => {},
      });
      await vi.advanceTimersByTimeAsync(30_001);
      const competing = await acquireSubscriptionAccount('anthropic', undefined, ['task:competing']);
      expect(competing?.accountId).toBe('second');
      await expect(acquireSubscriptionAccount('anthropic', undefined, ['task:moving'])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
      competing?.release();
      const takeover = await acquireSubscriptionAccount('anthropic', undefined, ['task:moving']);
      expect(takeover?.accountId).toBe('second');
      takeover?.release();
    } finally { vi.useRealTimers(); }
  });

  it('clears persisted cooling when an account reconnects', async () => {
    h.cooling = { anthropic: { second: { '': Date.now() + 60_000 } } };
    await runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'reconnect' });
    expect(h.clearCooling).toHaveBeenCalledExactlyOnceWith('anthropic', 'second');
  });
});

const needsSubscriptionAccountHandoff = (id: string, row: Parameters<typeof probeSubscriptionAccountHandoff>[1]) => probeSubscriptionAccountHandoff(id, row, h.remote);

describe('paused account next-turn handoff', () => {
  it.each(['anthropic', 'openai'] as const)('moves a fresh %s context while preserving native history ownership', async provider => {
    h.pools[provider] = { strategy: 'order', accounts: [account('default'), account('second')] };
    const first = await acquireSubscriptionAccount(provider, undefined, []);
    await first!.bind(['task:task-a', 'native:old-history']);
    first!.release();
    h.pools[provider]!.accounts[0].paused = true;
    expect(await needsSubscriptionAccountHandoff('task-a', { providerId: provider, agentKind: provider === 'anthropic' ? 'cc' : 'codex', sdkSessionId: 'old-history' })).toBe(true);
    const next = await acquireSubscriptionAccount(provider, undefined, ['task:task-a'], false, { resuming: false });
    expect(next!.account.configDir).toBe(`${provider}/second`);
    await next!.bind(['task:task-a', 'native:new-history']);
    expect(h.bindings.get('native:old-history')?.accountId).toBe('default');
    expect(h.bindings.get('task:task-a')?.accountId).toBe('second');
    next!.release();
    h.pools[provider]!.accounts[1].paused = true;
    await expect(needsSubscriptionAccountHandoff('task-a', { providerId: provider, agentKind: provider === 'anthropic' ? 'cc' : 'codex', sdkSessionId: 'new-history' })).rejects.toThrow('No subscription account');
  });

  it('shares an executor decision only within one send and checks paused accounts again on retry', async () => {
    const { withRemoteAccountReads } = await import('../remotePreflight.js');
    const row = { providerId: 'anthropic', model: 'claude-sonnet', agentKind: 'cc', sdkSessionId: 'native-a', agentDeviceId: 'peer' };
    const reply = (paused: boolean) => ({ ok: true, result: { providerId: 'anthropic', routeProviderId: 'anthropic', state: 'bound',
      account: { isDefault: true, number: 1, paused, status: 'ready', switchAvailable: false } } });
    h.remote.mockResolvedValueOnce(reply(false)).mockResolvedValueOnce(reply(true));
    await withRemoteAccountReads(async () => {
      expect(await needsSubscriptionAccountHandoff('task', row)).toBe(false);
      expect(await needsSubscriptionAccountHandoff('task', row)).toBe(false);
    });
    await expect(withRemoteAccountReads(() => needsSubscriptionAccountHandoff('task', row))).rejects.toThrow('No subscription account');
    expect(h.remote).toHaveBeenCalledTimes(2);
  });

  it('marks only a transient read during send preparation as waiting for the executor', async () => {
    const { RemoteAccountReadUnavailable, withRemoteAccountReads } = await import('../remotePreflight.js');
    const row = { providerId: 'anthropic', model: 'claude-sonnet', agentKind: 'cc', sdkSessionId: 'native-a', agentDeviceId: 'peer' };
    const check = () => needsSubscriptionAccountHandoff('task', row);
    const timeout = Object.assign(new Error('no result within 30000ms'), { code: 'INVOKE_TIMEOUT' });
    const denied = Object.assign(new Error('not allowed'), { code: 'FORBIDDEN' });
    h.remote.mockRejectedValueOnce(timeout).mockRejectedValueOnce(denied).mockRejectedValueOnce(timeout);
    await expect(withRemoteAccountReads(check)).rejects.toBeInstanceOf(RemoteAccountReadUnavailable);
    await expect(withRemoteAccountReads(check)).rejects.toBe(denied);
    await expect(check()).rejects.toBe(timeout);
  });

  it('checks the executing computer for a paused remote task and leaves shared providers alone', async () => {
    h.remote.mockResolvedValueOnce({ ok: true, result: { providerId: 'anthropic', state: 'bound',
      account: { isDefault: false, number: 2, paused: true, status: 'ready' } } })
      .mockResolvedValueOnce({ ok: true, result: { providerId: 'anthropic', model: 'claude-sonnet', available: true } });
    const row = { providerId: 'anthropic', model: 'claude-sonnet', agentKind: 'cc', sdkSessionId: 'remote-native', agentDeviceId: 'my-other-computer' };
    expect(await needsSubscriptionAccountHandoff('task', row)).toBe(true);
    expect(h.remote.mock.calls[0][2]).toEqual([{ action: 'session', providerId: 'anthropic', routeProviderId: 'anthropic', nativeSessionId: 'remote-native', model: 'claude-sonnet' }]);
    expect(h.bindings.size).toBe(0);
    h.remote.mockClear();
    expect(await needsSubscriptionAccountHandoff('task', { ...row, agentDeviceId: 'share:someone' })).toBe(false);
    expect(h.remote).not.toHaveBeenCalled();
  });

  it('keeps the legacy API alias when a downgraded executor omits route admission', async () => {
    const row = { providerId: 'legacy-api', model: 'gpt-6', agentKind: 'codex',
      sdkSessionId: 'remote-native', agentDeviceId: 'my-other-computer' };
    h.remote.mockResolvedValue({ ok: true, result: { providerId: 'openai', state: 'bound',
      account: { isDefault: false, number: 2, paused: false, blocked: true, status: 'ready', switchAvailable: true } } });
    expect(await needsSubscriptionAccountHandoff('task', row)).toBe(false);
    expect(h.remote).toHaveBeenCalledOnce();
    expect(h.remote.mock.calls[0][2]).toEqual([{ action: 'session', providerId: 'openai', legacyProviderId: 'legacy-api',
      nativeSessionId: 'remote-native', model: 'gpt-6' }]);
  });

  it('allows only the owning computer to hand off a blocked API alias to its admitted pool', async () => {
    const alias = 'merged-key';
    const model = 'gpt-6';
    const accountId = 'key-fixture';
    const nativeSessionId = 'remote-native';
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.apiMembers = [{ ...account(accountId), connectionId: alias, providerId: 'openai' }];
    h.apiAllowed = false;
    h.bindings.set(`native:${nativeSessionId}`, { providerId: 'openai', accountId, via: alias });
    h.modelCacheRead.mockRejectedValue(Object.assign(new Error('synthetic missing file'), { code: 'ENOENT' }));
    const query = { nativeSessionId, legacyProviderId: alias, model };
    const owner = { remote: true, ownComputer: true };
    await expect(readSubscriptionSessionAccount('openai', query, { remote: true })).resolves.toMatchObject({ state: 'unavailable' });
    h.remote.mockImplementation(async () => ({ ok: true, result: await readSubscriptionSessionAccount('openai', query, owner) }));
    const row = { providerId: alias, model, agentKind: 'codex', sdkSessionId: nativeSessionId, agentDeviceId: 'my-other-computer' };
    expect(await needsSubscriptionAccountHandoff('task', row)).toBe(true);
    expect(await readSubscriptionSessionAccount('openai', query, owner)).toMatchObject({
      state: 'bound', routeProviderId: alias, replacementProviderId: 'openai', account: { kind: 'apiKey', blocked: true, switchAvailable: true },
    });
    h.routeAllowed.mockImplementation((_model, _options, provider) => provider !== 'openai');
    expect(await needsSubscriptionAccountHandoff('task', row)).toBe(false);
    expect(h.bindings.get(`native:${nativeSessionId}`)).toMatchObject({ accountId, via: alias });
  });

  it('checks imported replacement permissions as a new route', async () => {
    h.pools.openai = { strategy: 'order', accounts: [{ ...account('default'), paused: true }, account('blocked'), account('allowed')], legacyCodexAccounts: { 'old-blocked': 'blocked' } };
    h.bindings.set('task:paused', { providerId: 'openai', accountId: 'default' });
    h.accountAllowed.mockImplementation((id, model, options) => id !== 'old-blocked' || model !== 'gpt-6' || !options.newRoute);
    const next = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:paused'], false, { resuming: false });
    expect(next!.account.configDir).toBe('openai/allowed');
    expect(h.accountAllowed).toHaveBeenCalledWith('old-blocked', 'gpt-6', expect.objectContaining({ newRoute: true }));
    next!.release();
  });

  it.each([
    { limited: false, allowed: true },
    { limited: true, allowed: true },
    { limited: false, allowed: false },
  ])('uses executor quota and permissions before handoff (%j)', async ({ limited, allowed }) => {
    const model = 'gpt-5.3-codex-spark';
    const bucket = (usedPercent: number, limitName: string) => ({ limitName, updatedAt: Date.now(), primary: { usedPercent, windowMinutes: 300, resetsAt: Date.now() / 1000 + 3600 }, secondary: null });
    h.pools.openai = { strategy: 'order', accounts: [{ ...account('default'), paused: true }, account('imported')], legacyCodexAccounts: { 'old-imported': 'imported' } };
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: bucket(limited ? 5 : 100, 'Codex'), spark: bucket(limited ? 100 : 5, 'GPT-5.3-Codex-Spark') }, webSnapshot: null } });
    h.accountAllowed.mockReturnValue(allowed);
    h.remote.mockResolvedValueOnce({ ok: true, result: { providerId: 'openai', state: 'bound', account: { isDefault: false, number: 1, paused: true, status: 'ready' } } })
      .mockImplementationOnce(async () => ({ ok: true, result: { providerId: 'openai', model, available: await readSubscriptionPoolModelAvailability('openai', model, { remote: true }) } }));
    const result = needsSubscriptionAccountHandoff('task', { providerId: 'openai', agentKind: 'codex', model, sdkSessionId: 'native', agentDeviceId: 'mini' });
    if (!allowed) await expect(result).rejects.toThrow('No subscription account');
    else expect(await result).toBe(true);
    expect(h.remote.mock.calls[1].slice(0, 3)).toEqual(['mini', 'maker:subscription-pool:quota', ['openai', model]]);
    expect(h.accountAllowed).toHaveBeenCalledWith('old-imported', model, { remote: true, ownComputer: false, newRoute: true });
    expect(h.bindings.size).toBe(0);
  });

  it.each([
    { ok: false },
    { ok: true, result: { providerId: 'openai', pooled: true, usage: {} } },
    { ok: true, result: { providerId: 'openai', model: 'other', available: true } },
  ])('keeps the native recovery path when executor confirmation is absent (%j)', async reply => {
    h.remote.mockResolvedValueOnce({ ok: true, result: { providerId: 'openai', state: 'bound', account: { isDefault: false, number: 1, paused: true, status: 'ready' } } }).mockResolvedValueOnce(reply);
    await expect(needsSubscriptionAccountHandoff('task', { providerId: 'openai', agentKind: 'codex', model: 'gpt-6', sdkSessionId: 'native', agentDeviceId: 'mini' })).rejects.toThrow('No subscription account');
    expect(h.bindings.size).toBe(0);
  });

  it('starts a new task on an enabled account even when its draft already has a paused binding', async () => {
    h.bindings.set('task:draft', { providerId: 'anthropic', accountId: 'default' });
    h.pools.anthropic!.accounts[0].paused = true;
    const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'new-native', close: async () => {} } as unknown as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'anthropic', model: 'claude-sonnet', sessionId: 'draft', workingDir: '.' });
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/second');
    expect(h.bindings.get('task:draft')?.accountId).toBe('second');
    await handle.close();
  });

  it('blocks the next send on an old handle but allows a turn already in progress to finish', async () => {
    const send = vi.fn(async () => {});
    const native = { kind: 'claude-code', startSession: async () => ({ id: 'native', send, close: async () => {} }) } as unknown as BaseAgent;
    const agent = withSubscriptionAccounts(native);
    const handle = await agent.startSession({ providerId: 'anthropic', model: 'claude-sonnet', sessionId: 'task-a', workingDir: '.' });
    await handle.send({ type: 'user', content: 'first' });
    h.pools.anthropic!.accounts[0].paused = true;
    expect(() => getSessionSubscriptionAccount('task-a')?.assertCurrent()).not.toThrow();
    await expect(handle.send({ type: 'user', content: 'next' })).rejects.toThrow('disabled');
    expect(send).toHaveBeenCalledOnce();
    await handle.close();
  });
});

describe('tasks using imported Codex connections', () => {
  it.each(['codex', 'claude-code', 'pi'] as const)('pins a saved %s connection to its imported account', async kind => {
    h.pools.openai = {
      strategy: 'expiring', accounts: [account('default'), account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    const close = vi.fn(async () => {});
    const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'native-old', close } as unknown as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind, startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'openai-old', sessionId: 'old-task', resumeSessionId: 'native-old' } as StartSessionOptions);
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
    expect(h.bindings.get('task:old-task')?.accountId).toBe('imported');
    expect(h.importedRead).toHaveBeenCalledWith('openai-old', 'openai/imported');
    await handle.close();
    h.pools.openai.accounts = [account('default')];
    await expect(agent.startSession({ providerId: 'openai-old', sessionId: 'old-task' } as StartSessionOptions)).rejects.toThrow();
    expect(start).toHaveBeenCalledOnce();
  });

  it.each([
    { providerId: 'openai', nativeId: null },
    { providerId: 'openai-api', nativeId: 'default' },
    { providerId: 'openai-sub-12345678', nativeId: 'second' },
    { providerId: 'openai-old', nativeId: 'second' },
    { providerId: 'openai-old', nativeId: 'first' },
  ] as const)('keeps the live writer for a mixed pool owned by $providerId, native member $nativeId', async ({ providerId, nativeId }) => {
    const connection = 'openai-api';
    const native = nativeId !== null;
    const expectedEngineProvider = providerId === 'openai-old' && nativeId === 'first' ? providerId : native ? 'openai' : connection;
    const member = { ...account('writer-key'), connectionId: connection, providerId };
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    if (providerId === 'openai-sub-12345678' || providerId === 'openai-old') {
      h.pools.openai.accounts.push(account('first'), account('second'));
      h.placement['openai:first'] = providerId;
      h.placement['openai:second'] = providerId;
      if (providerId === 'openai-sub-12345678') h.created[providerId] = { kind: 'openai', name: 'Mixed', account: 'first' };
      else h.pools.openai.legacyCodexAccounts = { [providerId]: 'first' };
    }
    h.apiMembers = [member];
    if (native) {
      h.placement[`openai:${nativeId}`] = providerId;
      h.bindings.set('task:mixed-writer', { providerId: 'openai', accountId: nativeId });
    }
    setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
    const setModel = vi.fn(async () => {});
    const start = vi.fn<BaseAgent['startSession']>(async () => ({
      id: 'writer-thread', close: async () => {}, send: async () => {}, setModel,
    } as unknown as AgentSessionHandle));
    const check = vi.fn<BaseAgent['requiresCodexThreadHostTransfer']>(async options => {
      const running = start.mock.calls[0]![0];
      return options.providerId !== running.providerId
        || options[NATIVE_SUBSCRIPTION_ACCOUNT] !== running[NATIVE_SUBSCRIPTION_ACCOUNT];
    });
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start,
      requiresCodexThreadHostTransfer: check } as unknown as BaseAgent);
    const previousCatalog = getActiveCatalog();
    try {
      if (providerId === 'openai-old') {
        const legacy = buildUserProvider({ id: providerId, name: 'Legacy account',
          auth: { method: 'oauth', native: 'codex' },
          runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', models: [] } },
        }, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
        setActiveCatalog({ ...previousCatalog, providers: [...previousCatalog.providers, legacy] });
      }
      const view = (id: string) => ({ id, name: id, source: 'user', connected: true, agents: ['codex'],
        routing: { codex: { enabled: true } }, models: { codex: [{ id: 'gpt-6', name: 'GPT', mode: 'chat' }] },
      }) as unknown as ProviderView;
      const resolver = createModelGroupResolver({
        config: () => ({ routes: [{ id: 'mixed-route', name: 'Mixed route', strategy: 'order',
          candidates: [providerId, 'other-provider'].map(id => ({ agentKind: 'codex', providerId: id, model: 'gpt-6' })) }] }),
        views: async () => [view(providerId), view('other-provider')], agents: () => ['codex'],
        harnessInstalled: async () => true, quotaWindows: async () => new Map(), scope: () => h.owner,
        now: Date.now,
        innerQuota: async source => {
          if (source.providerId !== providerId) return null;
          const summary = await readSubscriptionPoolScheduling(source.providerId, source.model, { agent: 'codex' });
          return summary && { limited: summary.accounts === 0 && !summary.full,
            urgency: summary.urgency, fiveHourTight: summary.fiveHourTight, headroom: summary.headroom ?? null };
        },
      });
      const picked = await resolver.resolve({ selection: { type: 'route', id: 'mixed-route' } });
      expect(picked).toMatchObject({ outcome: 'routed', route: { providerId, model: 'gpt-6' } });
      if (picked.outcome !== 'routed') throw new Error('fixture must select the pool');
      const selection = picked.route;
      setSessionProvider('mixed-writer', selection.providerId);
      const handle = await agent.startSession({ sessionId: 'mixed-writer', providerId: selection.providerId,
        model: selection.model } as StartSessionOptions);
      try {
        const running = start.mock.calls[0]![0];
        expect(running.providerId).toBe(expectedEngineProvider);
        if (native) expect(running[NATIVE_SUBSCRIPTION_ACCOUNT]?.id).toMatch(new RegExp(`:openai:${nativeId}$`));
        else expect(running[NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
        const query = { sessionId: 'mixed-writer', providerId, model: 'gpt-6', threadId: handle.id };
        await expect(agent.requiresCodexThreadHostTransfer(query)).resolves.toBe(false);
        expect(check.mock.lastCall?.[0].providerId).toBe(running.providerId);
        expect(check.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBe(running[NATIVE_SUBSCRIPTION_ACCOUNT]);
        const closeSession = vi.fn(async () => {});
        const modelSwitch = await applyRuntimeSetModelChange({
          sessionId: 'mixed-writer', model: selection.model, providerId: selection.providerId,
          maker: { getSession: () => ({ agentKind: 'codex', model: selection.model, codexProxyActive: true,
            codexThreadModelProviderId: native ? 'cindy_openai' : 'cindy_gateway',
            setModel: handle.setModel!, requiresModelSwitchRebuild: handle.requiresModelSwitchRebuild }),
            listActiveSessions: () => [], closeSession },
          requiresCodexThreadRelink: () => agent.requiresCodexThreadHostTransfer(query),
        });
        expect(modelSwitch.status).toBe('applied');
        expect(closeSession).not.toHaveBeenCalled();
        expect(setModel).toHaveBeenCalledExactlyOnceWith(selection.model, { providerId: running.providerId });
        expect(getSessionProvider('mixed-writer')).toBe(selection.providerId);
        await expect(agent.requiresCodexThreadHostTransfer({ ...query, providerId: 'independent-provider' })).resolves.toBe(true);
        expect(check.mock.lastCall?.[0].providerId).toBe('independent-provider');
        if (nativeId === 'second') {
          h.pools.openai.legacyCodexAccounts = { ...h.pools.openai.legacyCodexAccounts, 'old-member-alias': nativeId };
          await expect(agent.requiresCodexThreadHostTransfer({ ...query, providerId: 'old-member-alias' })).resolves.toBe(true);
          expect(check.mock.lastCall?.[0].providerId).toBe('old-member-alias');
        }
      } finally { await handle.close(); }
    } finally {
      clearSessionProvider('mixed-writer'); setCustomProviderKeyReader(() => null);
      if (providerId === 'openai-old') setActiveCatalog(previousCatalog);
    }
  });

  it('checks the thread writer host with the account the session runs on, only for that account', async () => {
    h.pools.openai = {
      strategy: 'rotate', accounts: [account('default'), account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    const check = vi.fn<BaseAgent['requiresCodexThreadHostTransfer']>(async () => false);
    const agent = withSubscriptionAccounts({ kind: 'codex', requiresCodexThreadHostTransfer: check } as unknown as BaseAgent);
    const running = { id: 'imported', configDir: 'openai/imported', assertCurrent() {}, readState: async () => ({ authenticated: true }) };
    const release = registerSessionSubscriptionAccount('lane', running);
    try {
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'openai-old', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBe(running);
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'openai', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[1][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBe(running);
      h.pools.openai.legacyCodexAccounts = { 'openai-old': 'default' };
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'openai-old', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[2][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'other', providerId: 'openai', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[3][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
    } finally { release(); }
  });

  it('keeps the running account when it is a later account of the target provider', async () => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('second'), account('third'), account('elsewhere')] };
    h.created.cprov = { kind: 'openai', name: 'Team', account: 'second' };
    h.placement['openai:second'] = 'cprov';
    h.placement['openai:third'] = 'cprov';
    const check = vi.fn<BaseAgent['requiresCodexThreadHostTransfer']>(async () => false);
    const agent = withSubscriptionAccounts({ kind: 'codex', requiresCodexThreadHostTransfer: check } as unknown as BaseAgent);
    const running = (id: string) => ({ id, configDir: `openai/${id}`, assertCurrent() {}, readState: async () => ({ authenticated: true }) });
    const third = running('third');
    let release = registerSessionSubscriptionAccount('lane', third);
    try {
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'cprov', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBe(third);
    } finally { release(); }
    release = registerSessionSubscriptionAccount('lane', running('elsewhere'));
    try {
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'cprov', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[1][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
    } finally { release(); }
  });

  it('checks another target normally when the running account was removed', async () => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('default')] };
    const check = vi.fn<BaseAgent['requiresCodexThreadHostTransfer']>(async () => true);
    const agent = withSubscriptionAccounts({ kind: 'codex', requiresCodexThreadHostTransfer: check } as unknown as BaseAgent);
    let removed = false;
    const running = { id: 'gone', configDir: 'openai/gone', readState: async () => ({ authenticated: true }),
      assertCurrent() { if (removed) throw new Error('Subscription account was disconnected'); } };
    const release = registerSessionSubscriptionAccount('lane', running);
    removed = true;
    try {
      await expect(agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'anthropic-api', model: 'm', threadId: 't' }))
        .resolves.toBe(true);
      await expect(agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'openai', model: 'gpt-5.4', threadId: 't' }))
        .resolves.toBe(true);
      expect(check.mock.calls.map(([options]) => options[NATIVE_SUBSCRIPTION_ACCOUNT])).toEqual([undefined, undefined]);
    } finally { release(); }
  });

  it('matches the running account when registered with the runtime prefixed native account id', async () => {
    h.pools.openai = {
      strategy: 'rotate',
      accounts: [account('default'), account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    h.created.cprov = { kind: 'openai', name: 'Named Pool', account: 'imported' };
    h.placement['openai:imported'] = 'openai';
    const check = vi.fn<BaseAgent['requiresCodexThreadHostTransfer']>(async () => false);
    const agent = withSubscriptionAccounts({ kind: 'codex', requiresCodexThreadHostTransfer: check } as unknown as BaseAgent);
    const running = {
      id: 'local:openai:imported',
      configDir: 'openai/imported',
      assertCurrent() {},
      readState: async () => ({ authenticated: true }),
    };
    const release = registerSessionSubscriptionAccount('lane', running, 'imported');
    try {
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'openai-old', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBe(running);
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'cprov', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[1][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBe(running);
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'openai', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[2][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBe(running);
      h.pools.openai.legacyCodexAccounts = { 'openai-old': 'default' };
      await agent.requiresCodexThreadHostTransfer({ sessionId: 'lane', providerId: 'openai-old', model: 'gpt-5.4', threadId: 't' });
      expect(check.mock.calls[3][0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
    } finally { release(); }
  });

  it.each([false, true])('keeps the validated account when resuming a merged legacy Codex alias (hosted=%s)', async deviceHosted => {
    const model = 'gpt-5.4';
    h.pools.openai = {
      strategy: 'rotate',
      accounts: [account('imported'), account('second')],
      legacyCodexAccounts: { 'openai-old': 'imported', 'openai-other': 'second' },
    };
    h.bindings.set('task:lane', { providerId: 'openai', accountId: 'imported', via: 'openai' });
    h.bindings.set('native:thread', { providerId: 'openai', accountId: 'imported', via: 'openai' });
    const start = vi.fn<BaseAgent['startSession']>(async () =>
      ({ id: 'thread', close: async () => {} } as AgentSessionHandle));
    const check = vi.fn<BaseAgent['requiresCodexThreadHostTransfer']>(async () => false);
    const agent = withSubscriptionAccounts({
      kind: 'codex', startSession: start, requiresCodexThreadHostTransfer: check,
    } as unknown as BaseAgent);
    const options = { sessionId: 'lane', model, resumeSessionId: 'thread', workingDir: '.' };
    const execution = deviceHosted ? { deviceHosted: { guest: false } as NonNullable<StartSessionOptions['deviceHosted']> } : {};
    const expectedEngineRoute = deviceHosted ? 'openai-old' : 'openai';
    const current = await agent.startSession({ ...options, ...execution, providerId: 'openai' });
    try {
      const running = start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT];
      expect(running?.configDir).toBe('openai/imported');
      await agent.requiresCodexThreadHostTransfer({ ...options, threadId: 'thread', providerId: 'openai-old' });
      expect(check).toHaveBeenLastCalledWith(expect.objectContaining({
        providerId: expectedEngineRoute, [NATIVE_SUBSCRIPTION_ACCOUNT]: running,
      }));
      await agent.requiresCodexThreadHostTransfer({ ...options, threadId: 'thread', providerId: 'openai-other' });
      expect(check.mock.lastCall?.[0].providerId).toBe('openai-other');
      expect(check.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
    } finally {
      await current.close();
    }
    const resumed = await agent.startSession({ ...options, ...execution, providerId: 'openai-old' });
    try {
      expect(resumed.id).toBe('thread');
      expect(start.mock.calls[1][0]).toMatchObject({ providerId: expectedEngineRoute, resumeSessionId: 'thread' });
      expect(start.mock.calls[1][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
      expect(h.bindings.get('task:lane')?.accountId).toBe('imported');
      expect(h.bindings.get('native:thread')?.accountId).toBe('imported');
      if (!deviceHosted) {
        setSessionProvider('lane', 'openai-old');
        const query = { ...options, threadId: 'thread', providerId: 'openai' };
        const boundAccount = start.mock.calls[1][0][NATIVE_SUBSCRIPTION_ACCOUNT];
        await agent.requiresCodexThreadHostTransfer(query);
        expect(check).toHaveBeenLastCalledWith(expect.objectContaining({
          providerId: 'openai', [NATIVE_SUBSCRIPTION_ACCOUNT]: boundAccount,
        }));
        await agent.requiresCodexThreadHostTransfer({ ...query, providerId: 'openai-other' });
        expect(check.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
        check.mockImplementationOnce(async () => {
          setSessionProvider('lane', 'independent-provider');
          return false;
        });
        check.mockImplementationOnce(async () => true);
        await expect(agent.requiresCodexThreadHostTransfer(query)).resolves.toBe(true);
        expect(check.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
      }
    } finally {
      clearSessionProvider('lane');
      await resumed.close();
    }
    await expect(agent.startSession({ ...options, ...execution, providerId: 'openai-other' }))
      .rejects.toThrow('The task subscription account changed');
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('hands a retained Codex thread to a separate subscription without moving the original history', async () => {
    const model = 'gpt-6.1-sol';
    const providerId = 'openai-sub-target';
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.created[providerId] = { kind: 'openai', name: 'Target', account: 'second' };
    h.placement['openai:second'] = providerId;
    const first = await acquireSubscriptionAccount('openai', model, []);
    await first!.bind(['task:lane', 'native:old-thread']);
    first!.release();
    const row = { agentKind: 'codex', model, sdkSessionId: 'old-thread' };
    expect(await probeSubscriptionAccountHandoff('lane', { ...row, providerId: 'openai' })).toBe(false);
    expect(await probeSubscriptionAccountHandoff('lane', { ...row, providerId })).toBe(true);
    const start = vi.fn<BaseAgent['startSession']>(async () =>
      ({ id: 'new-thread', close: async () => {} } as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
    const options = { sessionId: 'lane', providerId, model, workingDir: '.' };
    await expect(agent.startSession({ ...options, resumeSessionId: row.sdkSessionId }))
      .rejects.toThrow('The task subscription account changed');
    const fresh = await agent.startSession(options);
    try {
      expect(start).toHaveBeenCalledOnce();
      expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
      expect(h.bindings.get('task:lane')?.accountId).toBe('second');
      expect(h.bindings.get('native:old-thread')?.accountId).toBe('default');
    } finally {
      await fresh.close();
    }
  });

  it('allows a fresh start on a merged legacy alias with a cross-provider task binding while rejecting resumes', async () => {
    const model = 'gpt-5.4';
    const target = 'openai-sub-target';
    h.pools.openai = {
      strategy: 'order',
      accounts: [account('imported'), account('second')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    h.created[target] = { kind: 'openai', name: 'Target Pool', account: 'second' };
    h.placement['openai:imported'] = target;
    h.placement['openai:second'] = target;
    h.bindings.set('task:cross', { providerId: 'openai', accountId: 'second', via: target });
    const start = vi.fn<BaseAgent['startSession']>(async () =>
      ({ id: 'fresh-thread', close: async () => {} } as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
    await expect(agent.startSession({
      sessionId: 'cross', model, providerId: 'openai-old', resumeSessionId: 'old-thread', workingDir: '.',
    })).rejects.toThrow('The task subscription account changed');
    expect(start).not.toHaveBeenCalled();
    const fresh = await agent.startSession({
      sessionId: 'cross', model, providerId: 'openai-old', workingDir: '.',
    });
    try {
      expect(start).toHaveBeenCalledOnce();
      expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
      expect(h.bindings.get('task:cross')).toMatchObject({ accountId: 'imported', via: 'openai-old' });
    } finally {
      await fresh.close();
    }
  });

  it.each([false, true])('forks old history through its saved legacy route (hosted=%s)', async hosted => {
    h.pools.openai = {
      strategy: 'rotate', accounts: [account('default'), account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    const fork = vi.fn<(options: ForkSdkSessionOptions) => Promise<{ newSdkSessionId: string }>>(async () => ({ newSdkSessionId: 'forked' }));
    const agent = withSubscriptionAccounts({ kind: 'codex', forkSdkSession: fork } as unknown as BaseAgent);
    const hostedForkAccess = hosted ? { ownComputer: true, assertCurrent() {} } : undefined;
    await agent.forkSdkSession({ providerId: 'openai-old', sourceSdkSessionId: 'old-native', upToMessageId: 'fixture-anchor', hostedForkAccess });
    expect(fork.mock.calls[0][0]).toMatchObject({ providerId: 'openai-old', hostedForkAccess });
    expect(fork.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
    expect(h.bindings.get('native:forked')?.accountId).toBe('imported');
    await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'imported', loginKey: 'reconnect' });
    expect(h.importedLogin).toHaveBeenCalledWith('openai-old', expect.any(AbortSignal));
    expect(h.login).not.toHaveBeenCalled();
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'imported', paused: false });
    expect(h.setLegacyPaused).toHaveBeenCalledWith('openai-old', false);
  });

  it('does not lend an imported account whose old connection disallows remote use', async () => {
    h.pools.openai = {
      strategy: 'expiring', accounts: [account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    h.accountAllowed.mockImplementation((_provider, _model, options) => !options.remote);
    await expect(acquireSubscriptionAccount('openai', 'gpt-model', [], false, { remote: true })).rejects.toThrow('No subscription account');
    const local = await acquireSubscriptionAccount('openai', 'gpt-model', []);
    expect(local?.account.configDir).toBe('openai/imported');
    local?.release();
    h.accountAllowed.mockReturnValue(true);
    const remote = await acquireSubscriptionAccount('openai', 'gpt-model', [], false, { remote: true });
    h.accountAllowed.mockImplementation((_provider, _model, options) => !options.remote);
    await expect(remote!.account.readState()).rejects.toThrow('remote access was revoked');
    remote?.release();
  });

  it.each([false, true])('checks imported-account grants before recovering pool cooling (remote=%s)', async (remote) => {
    const model = 'chatgpt/gpt-6-astra';
    h.pools.openai = {
      strategy: 'order', accounts: [account('default'), account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    let grant = 'all';
    h.read.mockImplementation(async (_provider, directory) => ({ authenticated: !directory.endsWith('default') }));
    h.accountAllowed.mockImplementation((_provider, target, options) =>
      !options.newRoute || (target === model && (grant === 'all' || (grant === 'local' && !options.remote))));
    h.usage.mockImplementation(async (_provider, dir) => {
      if (dir.endsWith('imported')) grant = 'denied';
      return { codexUsage: {
        appServerBuckets: { codex: { limitId: 'codex', updatedAt: Date.now(),
          primary: { usedPercent: dir.endsWith('default') ? 100 : 10,
            resetsAt: Date.now() / 1000 + 3600, windowMinutes: 300 }, secondary: null } },
        webSnapshot: null, nativeAccountPool: true,
      } };
    });
    const options = { remote };
    expect(await readSubscriptionPoolModelAvailability('openai', model, options)).toBe(false);
    await expect(acquireSubscriptionAccount('openai', model, [], false, options)).rejects.toThrow('No subscription account');
    grant = 'local';
    expect(await readSubscriptionPoolModelAvailability('openai', model, options)).toBe(!remote);
    grant = 'all';
    expect(await readSubscriptionPoolModelAvailability('openai', model, options)).toBe(true);
    expect(h.bindings.size).toBe(0);
    const lease = await acquireSubscriptionAccount('openai', model, [], false, options);
    expect(lease?.account.configDir).toBe('openai/imported');
    lease?.release();
    grant = 'denied';
    expect(await readSubscriptionPoolModelAvailability('openai', model, options)).toBe(false);
  });

  it('pins an explicit old connection without task keys and does not persist a denied assignment', async () => {
    h.pools.openai = {
      strategy: 'expiring', accounts: [account('default'), account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'native-keys', close: async () => {} } as unknown as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'openai-old' } as StartSessionOptions);
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
    await handle.close();
    h.bindings.clear();
    h.accountAllowed.mockReturnValue(false);
    await expect(agent.startSession({ providerId: 'openai-old', sessionId: 'denied-new-task' } as StartSessionOptions)).rejects.toThrow();
    expect(h.bindings.size).toBe(0);
    expect(start).toHaveBeenCalledOnce();
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('checks the current and target remote model for %s', async kind => {
    h.pools.openai = {
      strategy: 'expiring', accounts: [account('imported'), { ...account('second'), paused: true }],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: 10, windowMinutes: 300, resetsAt: Date.now() / 1000 + 3600 },
      secondary: null,
    } }, webSnapshot: null } });
    const allowed = new Set(['model-a']);
    h.accountAllowed.mockImplementation((_provider, model, options) => !options.remote || allowed.has(model));
    const setModel = vi.fn<NonNullable<AgentSessionHandle['setModel']>>(async () => {});
    const send = vi.fn<AgentSessionHandle['send']>(async () => {});
    const start = vi.fn<BaseAgent['startSession']>(async () => ({
      id: 'switch-native', setModel, send, close: async () => {},
    } as unknown as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind, startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({
      providerId: 'openai', model: 'model-a', workingDir: '.', sessionId: 'switch-task',
      deviceHosted: {
        workingDir: '.', extraDirs: [], writableDirs: [], platform: process.platform,
        shell: 'fixture', isGitRepo: false, tunnelUrl: 'http://127.0.0.1',
        tunnelToken: 'fixture-unused', mcpServers: [],
      },
    });
    await expect(handle.setModel!('model-b')).rejects.toThrow('remote access was revoked');
    expect(setModel).not.toHaveBeenCalled();
    allowed.add('model-b');
    setModel.mockRejectedValueOnce(new Error('switch failed'));
    await expect(handle.setModel!('model-b')).rejects.toThrow('switch failed');
    allowed.delete('model-b');
    await handle.send({ type: 'user', content: 'still model a' });
    allowed.add('model-b');
    await handle.setModel!('model-b');
    allowed.delete('model-a');
    await handle.send({ type: 'user', content: 'now model b' });
    expect(send).toHaveBeenCalledTimes(2);
    allowed.delete('model-b');
    await expect(handle.send({ type: 'user', content: 'revoked' })).rejects.toThrow('remote access was revoked');
    expect(send).toHaveBeenCalledTimes(2);
    expect(() => start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]!.assertCurrent())
      .toThrow('remote access was revoked');
    allowed.add('model-b');
    allowed.add('model-c');
    setModel.mockImplementationOnce(async () => { allowed.delete('model-c'); });
    await expect(handle.setModel!('model-c')).rejects.toThrow('remote access was revoked');
    await expect(handle.send({ type: 'user', content: 'revoked during switch' })).rejects.toThrow('remote access was revoked');
    expect(send).toHaveBeenCalledTimes(2);
    allowed.add('model-c');
    send.mockRejectedValueOnce(Object.assign(new Error('usage limit'), { codexErrorInfo: 'usageLimitExceeded' }));
    await expect(handle.send({ type: 'user', content: 'restored model c' })).rejects.toThrow('usage limit');
    expect(await readSubscriptionPoolModelAvailability('openai', 'model-c')).toBe(false);
    expect(await readSubscriptionPoolModelAvailability('openai', 'model-b')).toBe(true);
    await handle.close();
  });

  it('checks the imported connection model exclusion before a local switch', async () => {
    h.pools.openai = {
      strategy: 'expiring', accounts: [account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    h.accountAllowed.mockImplementation((_provider, model, options) => !options.modelSwitch || model !== 'model-b');
    const setModel = vi.fn<NonNullable<AgentSessionHandle['setModel']>>(async () => {});
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async () => ({
      id: 'local-switch', setModel, close: async () => {},
    } as unknown as AgentSessionHandle) } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'openai', model: 'model-a', workingDir: '.' });
    await expect(handle.setModel!('model-b')).rejects.toThrow('does not allow this model');
    expect(setModel).not.toHaveBeenCalled();
    await handle.setModel!('model-a');
    expect(setModel).toHaveBeenCalledOnce();
    await handle.close();
  });

  const model = 'gpt-6';
  it.each([
    { cause: 'exhausted', route: 'openai', bound: true, denied: false },
    { cause: 'exhausted', route: 'openai-old', bound: false, denied: false },
    { cause: 'paused', route: 'openai-old', bound: false, denied: false },
    { cause: 'exhausted', route: 'openai-old', bound: false, denied: true },
  ] as const)('moves a $route task off a $cause merged account before sending (merged route denied=$denied)',
    async ({ cause, route, bound, denied }) => {
      h.pools.openai = {
        strategy: 'order', accounts: [{ ...account('imported'), limit: 4 }, { ...account('second'), limit: 4 }],
        legacyCodexAccounts: { 'openai-old': 'imported' },
      };
      if (cause === 'paused') h.pools.openai.accounts[0].paused = true;
      else {
        const lease = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'imported' });
        if (bound) await lease!.bind(['task:t', 'native:old']);
        lease!.observeFailure(Object.assign(new Error('Request stopped'), { codexErrorInfo: 'usageLimitExceeded' }), model, 'run');
        lease!.release();
      }
      h.routeAllowed.mockReturnValue(!denied);
      const row = { status: 'active', providerId: route as string, agentKind: 'codex', model, sdkSessionId: 'old' } as SessionRowSnapshot;
      const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => { assertCurrent(); });
      const moveRoute = vi.fn(async (_id: string, providerId: string, assertCurrent: () => void) => {
        assertCurrent();
        row.providerId = providerId;
      });
      const deps = { readSession: async () => row, isRunning: () => false, rebuild, moveRoute };
      if (cause === 'exhausted') expect(await canSwitchSubscriptionAccount('t', deps.readSession)).toBe(!denied);
      const moved = cause === 'paused'
        ? await prepareSubscriptionAccountForSend('t', deps)
        : await prepareSubscriptionAccountFailover('t', deps);
      expect(moved).toBe(!denied);
      expect(rebuild).toHaveBeenCalledTimes(denied ? 0 : 1);
      expect(row.providerId).toBe(denied ? route : 'openai');
      expect(moveRoute).toHaveBeenCalledTimes(denied || route === 'openai' ? 0 : 1);
      expect(h.bindings.get('task:t')?.accountId).toBe(denied ? (bound ? 'imported' : undefined) : 'second');
      if (bound) expect(h.bindings.get('native:old')?.accountId).toBe('imported');
    });

  it('reports and starts a fresh session of an openai task bound to an exhausted merged account elsewhere', async () => {
    h.pools.openai = {
      strategy: 'order', accounts: [{ ...account('imported'), limit: 4 }, { ...account('second'), limit: 4 }],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    const failed = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'imported' });
    await failed!.bind(['task:fresh', 'native:old']);
    failed!.observeFailure(Object.assign(new Error('usage limit'), { codexErrorInfo: 'usageLimitExceeded' }), model, 'run');
    failed!.release();
    expect(await readSubscriptionSessionAccount('openai', { sessionId: 'fresh', model }))
      .toMatchObject({ state: 'bound', account: { blocked: true, switchAvailable: true } });
    const start = vi.fn(async () => ({ id: 'native-new', close: async () => {} }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'openai', sessionId: 'fresh', model } as StartSessionOptions);
    expect((start.mock.calls[0] as unknown as [StartSessionOptions])[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
    expect(h.bindings.get('task:fresh')?.accountId).toBe('second');
    expect(h.bindings.get('native:old')?.accountId).toBe('imported');
    await handle.close();
  });

  it('keeps tasks on an account restored to its own connection and stops OpenAI from assigning it', async () => {
    h.pools.openai = {
      strategy: 'order', accounts: [{ ...account('imported'), limit: 4 }, { ...account('second'), limit: 4 }],
      legacyCodexAccounts: { 'openai-old': 'imported' },
    };
    h.placement = { 'openai:imported': 'openai-old' };
    const failed = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'imported' });
    await failed!.bind(['task:fresh', 'native:old']);
    failed!.observeFailure(Object.assign(new Error('usage limit'), { codexErrorInfo: 'usageLimitExceeded' }), model, 'run');
    failed!.release();
    expect(await readSubscriptionSessionAccount('openai', { sessionId: 'fresh', model }))
      .toMatchObject({ state: 'bound', account: { number: 1 } });
    expect(await readSubscriptionSessionAccount('openai', { sessionId: 'fresh', model }))
      .not.toHaveProperty('account.blocked');
    const start = vi.fn(async () => ({ id: 'native-new', close: async () => {} }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'openai', sessionId: 'fresh', model } as StartSessionOptions);
    expect((start.mock.calls[0] as unknown as [StartSessionOptions])[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
    expect(h.bindings.get('task:fresh')?.accountId).toBe('imported');
    await handle.close();
    expect(await canSwitchSubscriptionAccount('fresh', async () => ({
      status: 'active', providerId: 'openai', agentKind: 'codex', model, sdkSessionId: 'old',
    }))).toBe(false);
    const fresh = await acquireSubscriptionAccount('openai', 'gpt-6-astra', [], false);
    expect(fresh?.accountId).toBe('second');
    fresh?.release();
    expect((await readSubscriptionPool('openai')).accounts.map((a) => a.id)).toEqual(['second']);
    h.pools.openai.disconnected = true;
    const own = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'imported' });
    expect(own?.accountId).toBe('imported');
    own?.release();
    await expect(acquireSubscriptionAccount('openai', model, [], false)).rejects.toThrow('disconnected');
  });

  it.each(['exhausted', 'paused', 'removed', 'fresh'] as const)('hands a remote legacy task off a %s account on its executor', async cause => {
    h.pools.openai = { strategy: 'order', accounts: [account('imported'), account('second')],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    const old = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'imported' });
    await old!.bind(['task:remote', 'native:remote-old']);
    if (cause === 'exhausted' || cause === 'fresh') old!.observeFailure(Object.assign(new Error('usage limit'), { codexErrorInfo: 'usageLimitExceeded' }), model, 'run');
    old!.release();
    if (cause === 'paused') {
      h.setLegacyPaused.mockImplementation((id: string, paused: boolean) => {
        h.routeAllowed.mockImplementation((route: string) => route !== id || !paused);
      });
      await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'imported', paused: true });
    }
    if (cause === 'removed') h.pools.openai.accounts.shift();
    h.remote.mockImplementation(async (_device, _channel, args) => ({ ok: true,
      result: await readSubscriptionSessionAccount('openai', args[0], { remote: true, ownComputer: true }) }));
    const row = { status: 'active', providerId: 'openai-old', agentKind: 'codex', model,
      sdkSessionId: cause === 'fresh' ? null : 'remote-old' as string | null, agentDeviceId: 'executor' };
    expect(await canSwitchSubscriptionAccount('remote', async () => row, h.remote)).toBe(true);
    h.remote.mockClear();
    const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => { assertCurrent(); row.sdkSessionId = null; });
    const moveRoute = vi.fn(async (_id: string, providerId: string, assertCurrent: () => void) => { assertCurrent(); row.providerId = providerId; });
    expect(await prepareSubscriptionAccountFailover('remote', {
      readSession: async () => row, isRunning: () => false, rebuild, moveRoute, invokeRemote: h.remote,
    })).toBe(true);
    expect(h.remote).toHaveBeenCalledTimes(1);
    expect(h.remote.mock.calls[0][2]).toEqual([{ action: 'session', providerId: 'openai',
      ...(cause === 'fresh' ? {} : { nativeSessionId: 'remote-old' }), model, legacyProviderId: 'openai-old' }]);
    expect(rebuild).toHaveBeenCalledTimes(cause === 'fresh' ? 0 : 1);
    expect(row).toMatchObject({ providerId: 'openai', agentDeviceId: 'executor', sdkSessionId: null });
    const start = vi.fn(async () => ({ id: 'remote-new', close: async () => {} }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: row.providerId, sessionId: 'remote', model,
      deviceHosted: { guest: false } } as unknown as StartSessionOptions);
    expect((start.mock.calls[0] as unknown as [StartSessionOptions])[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
    expect(h.bindings.get('task:remote')?.accountId).toBe('second');
    expect(h.bindings.get('native:remote-old')?.accountId).toBe('imported');
    await handle.close();
  });

  it('requires explicit executor admission for a remote legacy route and rejects stale responses', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('imported'), account('second')],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    const old = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'imported' });
    await old!.bind(['native:remote-old']);
    old!.observeFailure(Object.assign(new Error('usage limit'), { codexErrorInfo: 'usageLimitExceeded' }), model, 'run');
    old!.release();
    const query = { nativeSessionId: 'remote-old', model, legacyProviderId: 'openai-old' };
    for (const options of [{}, { remote: true }, { remote: true, ownComputer: false }])
      expect(await readSubscriptionSessionAccount('openai', query, options)).not.toHaveProperty('replacementProviderId');
    h.routeAllowed.mockReturnValue(false);
    expect(await readSubscriptionSessionAccount('openai', query, { remote: true, ownComputer: true })).not.toHaveProperty('replacementProviderId');
    h.routeAllowed.mockReturnValue(true);
    h.accountAllowed.mockReturnValue(false);
    expect(await readSubscriptionSessionAccount('openai', query, { remote: true, ownComputer: true })).not.toHaveProperty('replacementProviderId');
    h.accountAllowed.mockReturnValue(true);
    expect(await readSubscriptionSessionAccount('openai', { ...query, legacyProviderId: 'unknown' }, { remote: true, ownComputer: true })).not.toHaveProperty('replacementProviderId');
    h.bindings.set('native:remote-old', { providerId: 'openai', accountId: 'second' });
    expect(await readSubscriptionSessionAccount('openai', query, { remote: true, ownComputer: true })).not.toHaveProperty('replacementProviderId');
    h.bindings.set('native:remote-old', { providerId: 'openai', accountId: 'imported' });
    h.remote.mockImplementation(async () => ({ ok: true,
      result: await readSubscriptionSessionAccount('openai', { nativeSessionId: 'remote-old', model }) }));
    const row = { status: 'active', providerId: 'openai-old', agentKind: 'codex', model,
      sdkSessionId: 'remote-old', agentDeviceId: 'executor' };
    const rebuild = vi.fn();
    const moveRoute = vi.fn();
    const deps = { readSession: async () => row, isRunning: () => false, rebuild, moveRoute, invokeRemote: h.remote };
    expect(await prepareSubscriptionAccountFailover('remote', deps)).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
    h.remote.mockImplementation(async () => {
      const result = await readSubscriptionSessionAccount('openai', query, { remote: true, ownComputer: true });
      row.sdkSessionId = 'newer-native';
      return { ok: true, result };
    });
    await expect(prepareSubscriptionAccountFailover('remote', deps)).rejects.toThrow('route changed');
    expect(rebuild).not.toHaveBeenCalled();
    expect(moveRoute).not.toHaveBeenCalled();
    h.remote.mockClear();
    expect(await prepareSubscriptionAccountFailover('remote', { ...deps,
      readSession: async () => ({ ...row, agentDeviceId: 'share:someone' }) })).toBe(false);
    expect(h.remote).not.toHaveBeenCalled();
  });
});

describe('native account assignment on the executing computer', () => {
  it.each(['ready-peer', 'all-pending'] as const)('projects only confirmed accounts with %s status', async stage => {
    vi.useFakeTimers();
    h.pools.anthropic = { strategy: 'expiring', accounts: ['default', 'second'].map(account) };
    let finish!: () => void;
    const barrier = new Promise<void>(resolve => { finish = resolve; });
    h.read.mockImplementation(async (_kind, directory: string) => {
      if (stage === 'all-pending' || directory.endsWith('/default')) await barrier;
      return { authenticated: true, identity: directory };
    });
    const result: { value?: Awaited<ReturnType<typeof readSubscriptionPoolScheduling>> } = {};
    const pending = readSubscriptionPoolScheduling('anthropic', 'claude-sonnet-5').then(value => { result.value = value; });
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      if (stage === 'ready-peer') expect(result.value).toMatchObject({ accounts: 1, running: 0, full: false });
      else expect(result.value).toBeUndefined();
      expect(h.bindings.size).toBe(0);
      finish();
      await pending;
      expect(await readSubscriptionPoolScheduling('anthropic', 'claude-sonnet-5'))
        .toMatchObject({ accounts: 2, running: 0, full: false });
    } finally {
      finish();
      await pending;
      vi.useRealTimers();
    }
  });

  it.each(['anthropic', 'openai'] as const)('reads paused %s control accounts without admitting a new task or reserving capacity', async provider => {
    const ids = provider === 'anthropic' ? ['default', 'second'] : ['first', 'second'];
    h.pools[provider] = { strategy: 'expiring', accounts: ids.map(id => ({ ...account(id), paused: true })),
      ...(provider === 'openai' ? { legacyCodexAccounts: { 'old-first': 'first', 'old-second': 'second' } } : {}) };
    if (provider === 'anthropic') {
      const lease = await acquireSubscriptionAccount(provider, undefined, [], true);
      expect(lease?.account.configDir).toBe('anthropic/default');
      lease!.release();
    } else {
      const modelRefresh = vi.fn<BaseAgent['refreshLocalModels']>().mockResolvedValue(true);
      const agent = withSubscriptionAccounts({ kind: 'codex', refreshLocalModels: modelRefresh } as unknown as BaseAgent);
      expect(await agent.refreshLocalModels()).toBe(true);
      expect(modelRefresh.mock.calls[0][0]?.[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/first');
    }
    expect((await readSubscriptionPool(provider)).accounts.map(entry => [entry.paused, entry.running]))
      .toEqual([[true, 0], [true, 0]]);
    expect(h.bindings.size).toBe(0);
    await expect(acquireSubscriptionAccount(provider, undefined, [])).rejects.toThrow('No subscription account is available');
  });

  it.each(['anthropic', 'openai'] as const)('resumes a healthy %s task while its sibling status never answers', async provider => {
    vi.useFakeTimers();
    h.pools[provider] = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    h.bindings.set('task:healthy', { providerId: provider, accountId: 'second' });
    h.bindings.set('native:healthy-native', { providerId: provider, accountId: 'second' });
    let finish!: (value: object) => void;
    const slow = new Promise<object>(resolve => { finish = resolve; });
    h.read.mockImplementation(async (_kind, directory: string) => directory.endsWith('/default')
      ? slow : { authenticated: true, identity: 'healthy@example.test' });
    const native = { id: 'healthy-native', close: vi.fn(async () => {}) } as unknown as AgentSessionHandle;
    const start = vi.fn<(options: StartSessionOptions) => Promise<AgentSessionHandle>>().mockResolvedValue(native);
    const agent = withSubscriptionAccounts({ kind: provider === 'openai' ? 'codex' : 'claude-code', startSession: start } as unknown as BaseAgent);
    let handle: AgentSessionHandle | undefined;
    const pending = agent.startSession({ providerId: provider, sessionId: 'healthy', resumeSessionId: 'healthy-native', model: 'gpt-6' } as StartSessionOptions)
      .then(result => { handle = result; return result; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(handle).toBeDefined();
      expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir).toBe(`${provider}/second`);
      expect(await readSubscriptionSessionAccount(provider, { sessionId: 'healthy' }))
        .toMatchObject({ state: 'bound', account: { number: 2, status: 'ready' } });
    } finally {
      finish({ authenticated: false });
      await (await pending).close();
      vi.useRealTimers();
    }
  });

  it.each(['status', 'models'] as const)('bounds new assignment waiting for sibling %s without racing the fastest account', async stage => {
    vi.useFakeTimers();
    h.pools.openai = { strategy: 'order', accounts: ['default', 'second', 'third'].map(account) };
    let finish!: (value: object) => void;
    const slow = new Promise<object>(resolve => { finish = resolve; });
    h.read.mockImplementation(async (_kind, directory: string) => stage === 'status' && directory.endsWith('/default')
      ? slow : { authenticated: true, identity: directory });
    h.rpc.mockImplementation(async (directory: string) => {
      if (directory.endsWith('/default')) return slow;
      if (directory.endsWith('/second')) await new Promise(resolve => setTimeout(resolve, 500));
      return { data: [{ id: 'gpt-6' }], nextCursor: null };
    });
    let selected: string | undefined;
    const pending = acquireSubscriptionAccount('openai', 'gpt-6', []).then(lease => { selected = lease?.accountId; return lease; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(selected).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(selected).toBe('second');
      (await pending)!.release();
      finish(stage === 'status' ? { authenticated: false } : { data: [{ id: 'gpt-6' }], nextCursor: null });
      await vi.advanceTimersByTimeAsync(0);
      if (stage === 'models') {
        const recovered = await acquireSubscriptionAccount('openai', 'gpt-6', []);
        expect(recovered?.accountId).toBe('default');
        recovered!.release();
      }
    } finally {
      finish(stage === 'status' ? { authenticated: false } : { data: [{ id: 'gpt-6' }], nextCursor: null });
      (await pending)?.release();
      vi.useRealTimers();
    }
  });

  it('keeps independent providers and paused historical model discovery out of dispatch and model switches', async () => {
    vi.useFakeTimers();
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second'), { ...account('historical'), paused: true }] };
    h.placement['openai:second'] = 'separate';
    h.created.separate = { kind: 'openai', name: 'Separate', account: 'second' };
    h.bindings.set('native:old', { providerId: 'openai', accountId: 'historical' });
    await readSubscriptionPool('openai');
    await readSubscriptionPool('separate');
    let finish!: (value: object) => void;
    const slow = new Promise<object>(resolve => { finish = resolve; });
    h.rpc.mockImplementation(async (directory: string) => directory.endsWith('/default')
      ? { data: [{ id: 'gpt-6' }, { id: 'model-b' }], nextCursor: null } : slow);
    const discovery = refreshSubscriptionPoolCodexModels(true);
    let lease: Awaited<ReturnType<typeof acquireSubscriptionAccount>> | undefined;
    const pending = acquireSubscriptionAccount('openai', 'gpt-6', []).then(value => { lease = value; return value; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(lease?.accountId).toBe('default');
      const apply = vi.fn(async () => {});
      await lease!.changeModel('model-b', apply);
      expect(apply).toHaveBeenCalledOnce();
      expect(h.rpc.mock.calls.filter(([directory]) => directory === 'openai/second')).toHaveLength(1);
    } finally {
      finish({ data: [{ id: 'gpt-6' }], nextCursor: null });
      await discovery;
      (await pending)?.release();
      vi.useRealTimers();
    }
  });

  it.each(['cold-single', 'owner-change', 'model-not-offered'] as const)
  ('preserves %s admission while a native read is pending', async state => {
    vi.useFakeTimers();
    h.pools.openai = { strategy: 'order', accounts: state === 'cold-single' ? [account('second')] : [account('default'), account('second')] };
    let finish!: (value: object) => void;
    const slow = new Promise<object>(resolve => { finish = resolve; });
    h.rpc.mockImplementation(async (directory: string) => directory.endsWith('/second') ? slow
      : { data: [{ id: 'different-model' }], nextCursor: null });
    let settled = false;
    const pending = acquireSubscriptionAccount('openai', 'gpt-6', []);
    void pending.then(() => { settled = true; }, () => { settled = true; });
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBe(false);
      if (state === 'owner-change') h.owner += '-changed';
      finish({ data: [{ id: state === 'model-not-offered' ? 'different-model' : 'gpt-6' }], nextCursor: null });
      if (state === 'owner-change') await expect(pending).rejects.toThrow('owner changed');
      else if (state === 'model-not-offered') await expect(pending).rejects.toThrow('No subscription account');
      else { const lease = await pending; expect(lease?.accountId).toBe('second'); lease!.release(); }
    } finally {
      finish({ data: [], nextCursor: null });
      await pending.catch(() => {});
      vi.useRealTimers();
    }
  });

  it.each(['cancel', 'failure'] as const)('preserves the original unreadable account and history after Add %s', async state => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    h.bindings.set('native:old', { providerId: 'openai', accountId: 'default' });
    const original = structuredClone(h.pools.openai);
    h.read.mockImplementation(async (_kind, directory: string) => {
      if (directory.endsWith('/default')) throw new Error('CLI unavailable');
      return { authenticated: false };
    });
    let started!: () => void;
    const loginStarted = new Promise<void>(resolve => { started = resolve; });
    h.login.mockImplementation(async (_kind, _directory, signal: AbortSignal) => {
      started();
      if (state === 'failure') throw new Error('login_failed');
      await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('login_cancelled')), { once: true }));
    });
    const command = runSubscriptionAccountCommand({ action: 'add', providerId: 'openai', loginKey: 'another' });
    const rejected = expect(command).rejects.toThrow(state === 'cancel' ? 'login_cancelled' : 'login_failed');
    await loginStarted;
    if (state === 'cancel') await runSubscriptionAccountCommand({ action: 'cancel', providerId: 'openai', loginKey: 'another' });
    await rejected;
    expect(h.pools.openai).toEqual(original);
    expect(h.placement).toEqual({});
    expect(h.bindings.get('native:old')?.accountId).toBe('default');
    expect(h.clearCooling).not.toHaveBeenCalled();
    expect(h.login.mock.calls[0][1]).not.toBe('openai/default');
  });

  it.each(['empty', 'missing'] as const)('keeps legacy first-use Add compatible with a confirmed %s default directory', async state => {
    h.pools = {};
    h.bound = false;
    if (state === 'missing') h.directoryEntries.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    let signedIn = false;
    h.read.mockImplementation(async () => ({ authenticated: signedIn }));
    h.login.mockImplementation(async () => { signedIn = true; });
    const view = await runSubscriptionAccountCommand({ action: 'add', providerId: 'openai', loginKey: 'first' });
    expect(view.accounts.map(a => [a.id, a.status])).toEqual([['default', 'ready']]);
    expect(h.login).toHaveBeenCalledExactlyOnceWith('openai', 'openai/default', expect.any(AbortSignal));
  });

  it('does not turn a disappearing detected login into Add overwriting the default home', async () => {
    h.pools = {};
    h.bound = false;
    h.read.mockResolvedValueOnce({ authenticated: true, identity: 'original@example.test' })
      .mockResolvedValue({ authenticated: false });
    await expect(runSubscriptionAccountCommand({ action: 'add', providerId: 'openai', loginKey: 'changed' }))
      .rejects.toThrow('login_failed');
    expect(h.login).not.toHaveBeenCalled();
    expect(h.clearCooling).not.toHaveBeenCalled();
  });

  it('rechecks a binding paused during its own status read before deciding whether to inspect replacements', async () => {
    h.bindings.set('task:changed', { providerId: 'anthropic', accountId: 'default' });
    h.read.mockImplementation(async (_kind, directory: string) => {
      if (directory.endsWith('/default')) h.pools.anthropic!.accounts[0].paused = true;
      return { authenticated: true, identity: 'account' };
    });
    const lease = await acquireSubscriptionAccount('anthropic', 'claude-model', ['task:changed'], false, { resuming: false });
    expect(lease?.accountId).toBe('second');
    lease!.release();
    expect(h.bindings.get('task:changed')?.accountId).toBe('default');
  });

  it.each(['owner-change', 'cancel'] as const)('does not commit a %s during post-login verification', async state => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('second')] };
    let verifying!: () => void;
    const verificationStarted = new Promise<void>(resolve => { verifying = resolve; });
    let finish!: (value: object) => void;
    const verified = new Promise<object>(resolve => { finish = resolve; });
    let loggedIn = false;
    h.read.mockImplementation(async () => {
      if (loggedIn) { verifying(); return verified; }
      return { authenticated: false };
    });
    h.login.mockImplementation(async () => { loggedIn = true; });
    const command = runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'verifying' });
    const rejected = expect(command).rejects.toThrow(state === 'cancel' ? 'login_cancelled' : 'owner changed');
    await verificationStarted;
    let cancellation: Promise<unknown> | undefined;
    if (state === 'owner-change') h.owner += '-changed';
    else cancellation = runSubscriptionAccountCommand({ action: 'cancel', providerId: 'openai', loginKey: 'verifying' });
    finish({ authenticated: true, identity: 'second@example.test' });
    await rejected;
    await cancellation;
    expect(h.clearCooling).not.toHaveBeenCalled();
    expect(h.pools.openai!.accounts.map(a => a.id)).toEqual(['second']);
  });

  it.each((['anthropic', 'openai'] as const).flatMap(provider =>
    ['unavailable', 'signed-out', 'authorized', 'history', 'unreadable-directory'].map(state => ({ provider, state }))))
  ('adds another $provider account without borrowing a $state default home', async ({ provider, state }) => {
    h.pools = state === 'unavailable' || state === 'signed-out'
      ? { [provider]: { strategy: 'expiring', accounts: [account('default')] } } : {};
    h.bound = state === 'unavailable' || state === 'signed-out' || state === 'authorized';
    if (state === 'signed-out') h.bindings.set('native:retained-history', { providerId: provider, accountId: 'default' });
    if (state === 'history') h.directoryEntries.mockResolvedValue(['sessions']);
    if (state === 'unreadable-directory') h.directoryEntries.mockRejectedValue(new Error('EACCES'));
    const signedIn = new Set<string>();
    h.read.mockImplementation(async (_kind, directory: string) => {
      if (directory.endsWith('/default') && state === 'unavailable') throw new Error('CLI unavailable');
      return { authenticated: signedIn.has(directory), identity: signedIn.has(directory) ? 'new@example.test' : undefined };
    });
    h.login.mockImplementation(async (_kind, directory: string) => { signedIn.add(directory); });
    const view = await runSubscriptionAccountCommand({ action: 'add', providerId: provider, loginKey: 'another' });
    const added = view.accounts.find(a => a.id !== 'default');
    expect(added).toMatchObject({ status: 'ready', identity: 'new@example.test' });
    expect(h.login).toHaveBeenCalledExactlyOnceWith(provider, `${provider}/${added!.id}`, expect.any(AbortSignal));
    if (state === 'signed-out') expect(h.bindings.get('native:retained-history')?.accountId).toBe('default');
    expect(h.pools[provider]!.accounts.map(a => a.id)).toEqual(['default', added!.id]);
  });

  it.each(['unavailable', 'signed-out', 'authenticated'] as const)
  ('commits OpenAI login and clears cooling only after %s verification', async verification => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('second')] };
    let loggedIn = false;
    h.read.mockImplementation(async () => {
      if (loggedIn && verification === 'unavailable') throw new Error('CLI unavailable');
      return { authenticated: loggedIn && verification === 'authenticated', identity: 'second@example.test' };
    });
    h.login.mockImplementation(async () => { loggedIn = true; });
    const command = runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'verify' });
    if (verification === 'authenticated') {
      expect((await command).accounts[0].status).toBe('ready');
      expect(h.clearCooling).toHaveBeenCalledWith('openai', 'second');
    } else {
      await expect(command).rejects.toThrow(verification === 'unavailable' ? 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' : 'login_failed');
      expect(h.clearCooling).not.toHaveBeenCalled();
      expect((await readSubscriptionPool('openai')).accounts[0].status)
        .toBe(verification === 'unavailable' ? 'unavailable' : 'signed-out');
    }
    expect(h.pools.openai!.accounts.map(a => a.id)).toEqual(['second']);
  });

  it('retains rejected-credential evidence when post-login verification is unavailable', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('second')] };
    h.tokens.mockResolvedValue({ accessToken: 'rejected-fixture-token', chatgptAccountId: 'fixture-workspace', canDispatch: () => true });
    const lease = await acquireSubscriptionAccount('openai', undefined, [], false, { accountId: 'second' });
    lease!.account.invalidateAuth!('token_revoked', 'rejected-fixture-token');
    lease!.release();
    let verifying = false;
    h.login.mockImplementation(async () => { verifying = true; });
    h.read.mockImplementation(async () => {
      if (verifying) throw new Error('CLI unavailable');
      return { authenticated: true, identity: 'account' };
    });
    await expect(runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'uncertain' }))
      .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    verifying = false;
    expect((await readSubscriptionPool('openai')).accounts[0].status).toBe('signed-out');
    expect(h.clearCooling).not.toHaveBeenCalled();
  });
  it.each([
    { hasCredits: true, unlimited: false, balance: '52768.87' },
    null,
    { hasCredits: false, unlimited: false, balance: '0' },
  ])('leaves ChatGPT credit admission to upstream for new, resumed and explicit accounts (%j)', async credits => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: 10, windowMinutes: 300, resetsAt: Date.now() / 1000 + 3600 },
      secondary: { usedPercent: 100, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
    } }, webSnapshot: null }, codexCredits: credits });
    h.bindings.set('task:existing', { providerId: 'openai', accountId: 'default' });
    for (const [keys, options] of [
      [[], {}],
      [['task:existing'], { resuming: true }],
      [[], { accountId: 'second', resuming: true, remote: true, ownComputer: true }],
    ] as const) {
      const lease = await acquireSubscriptionAccount('openai', 'gpt-6', [...keys], false, options);
      expect(lease?.account.configDir).toBe('accountId' in options ? 'openai/second' : 'openai/default');
      lease!.release();
    }
    const row = { status: 'active', providerId: 'openai', agentKind: 'codex', model: 'gpt-6', sdkSessionId: 'thread-old' };
    const rebuild = vi.fn(async () => {});
    expect(await readSubscriptionAccountSwitch('existing', async () => row)).toBeNull();
    expect(await prepareSubscriptionAccountFailover('existing', {
      readSession: async () => row, isRunning: () => false, rebuild,
    })).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
    expect(h.bindings.get('task:existing')?.accountId).toBe('default');
  });

  it('prefers ChatGPT accounts with plan quota over credits for new and bound tasks', async () => {
    let secondUsedPercent = 20;
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: dir.endsWith('default') ? 100 : secondUsedPercent, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
      secondary: null,
    } }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '32402.89' } }));
    const fresh = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:new']);
    expect(fresh?.accountId).toBe('second');
    await expect(acquireSubscriptionAccount('openai', 'gpt-6', ['task:other'])).rejects.toThrow(SUBSCRIPTION_ACCOUNTS_FULL_ERROR);
    expect(h.bindings.has('task:other')).toBe(false);
    expect(await readSubscriptionPoolScheduling('openai', 'gpt-6')).toMatchObject({ accounts: 0, full: true });
    expect(await readSubscriptionPoolScheduling('openai', 'gpt-6', { excludeCreditsFallback: true })).toMatchObject({ accounts: 0, full: true });
    fresh!.release();

    h.bindings.set('task:existing', { providerId: 'openai', accountId: 'default' });
    const row = { status: 'active', providerId: 'openai', agentKind: 'codex', model: 'gpt-6', sdkSessionId: 'thread-old' };
    const rebuild = vi.fn(async () => {});
    expect(await readSubscriptionAccountSwitch('existing', async () => row)).toBe('local#openai:default');
    expect(await prepareSubscriptionAccountFailover('existing', {
      readSession: async () => row, isRunning: () => false, rebuild,
    })).toBe(true);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(h.bindings.get('task:existing')?.accountId).toBe('second');
    const moved = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:existing'], false, { resuming: false });
    expect(moved?.accountId).toBe('second');
    moved!.release();

    secondUsedPercent = 100;
    await refreshSubscriptionPool('openai', true);
    expect(await readSubscriptionPoolScheduling('openai', 'gpt-6')).toMatchObject({ accounts: 2, full: false });
    expect(await readSubscriptionPoolScheduling('openai', 'gpt-6', { excludeCreditsFallback: true })).toMatchObject({ accounts: 0, full: false });
    const creditsFallback = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:last-resort']);
    expect(creditsFallback?.accountId).toBe('default');
    creditsFallback!.release();
  });

  it('tells routing which ChatGPT accounts still have credits to go on with', async () => {
    const credits: Record<string, unknown> = {
      default: { hasCredits: true, unlimited: false, balance: '32884.07' },
      second: { hasCredits: false, unlimited: false, balance: '0' },
      third: { hasCredits: true, unlimited: false, balance: '0' },
      fourth: { hasCredits: false, unlimited: true, balance: null },
      fifth: null,
    };
    h.pools.openai = { strategy: 'order', accounts: Object.keys(credits).map((id) => account(id)) };
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: 100, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
      secondary: null,
    } }, webSnapshot: null }, codexCredits: credits[dir.split('/').at(-1)!] }));
    await refreshSubscriptionPool('openai', true);
    expect(Object.keys(credits).map((id) => readSubscriptionAccountCreditsAvailable('openai', id)))
      .toEqual([true, false, false, true, false]);
    expect(readSubscriptionAccountCreditsAvailable('anthropic', 'default')).toBe(false);
  });

  it('spends an expiring Codex reset card before a card-less account that resets a little earlier', async () => {
    const now = Date.now();
    const day = 86_400_000;
    let cardExpiresAt = now + 6 * day;
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    h.usage.mockImplementation(async (_provider: string, dir: string) => {
      const second = dir.endsWith('second');
      return {
        codexUsage: { appServerBuckets: { codex: {
          limitId: 'codex', updatedAt: Date.now(),
          primary: { usedPercent: 40, windowMinutes: 10080, resetsAt: (now + 4 * day + (second ? 600_000 : 0)) / 1000 },
          secondary: null,
        } }, webSnapshot: null },
        codexResetCreditExpiries: second ? [cardExpiresAt] : [],
      };
    });
    const withCard = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:card']);
    expect(withCard?.accountId).toBe('second');
    withCard!.release();

    cardExpiresAt = now + 60 * day;
    await refreshSubscriptionPool('openai', true);
    const farCard = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:far-card']);
    expect(farCard?.accountId).toBe('default');
    farCard!.release();
  });

  it('allows Credits fallback when only a metered API key is at its concurrency limit', async () => {
    const connection = 'fixture-metered-openai';
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.apiMembers = [{
      ...account('key-fixture'), limitSet: true, connectionId: connection, providerId: 'openai',
    }];
    h.usage.mockImplementation(async () => ({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: 100, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
      secondary: null,
    } }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '10' } }));
    setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
    const options = { includeApiKeys: true, resuming: false };
    try {
      expect(await readSubscriptionPoolScheduling('openai', 'gpt-6', { excludeCreditsFallback: true }))
        .toMatchObject({ accounts: 1, full: false });
      const metered = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:metered'], false, options);
      try {
        expect(metered?.apiConnectionId).toBe(connection);
        expect(await readSubscriptionPoolScheduling('openai', 'gpt-6')).toMatchObject({ accounts: 1, full: false });
        expect(await readSubscriptionPoolScheduling('openai', 'gpt-6', { excludeCreditsFallback: true }))
          .toMatchObject({ accounts: 0, full: true });
        const fallback = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:credits'], false, options);
        fallback?.release();
        expect(fallback?.accountId).toBe('default');
      } finally {
        metered?.release();
      }
    } finally {
      setCustomProviderKeyReader(() => null);
    }
  });

  it('blocks credits fallback while a plan-quota sibling is in transient overload cooling, but allows it on auth cooling', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: dir.endsWith('default') ? 100 : 15, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
      secondary: null,
    } }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '10000' } }));

    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:a']);
    expect(lease?.accountId).toBe('second');
    expect(lease!.observeFailure(Object.assign(new Error('Currently overloaded'), { codexErrorInfo: 'serverOverloaded' }), 'gpt-6', 'run')).toBe(true);
    lease!.release();
    expect(isSubscriptionPoolAccountCooling('openai', 'second', 'gpt-6')).toBe(true);

    await expect(acquireSubscriptionAccount('openai', 'gpt-6', ['task:b'])).rejects.toThrow();
    expect(h.bindings.has('task:b')).toBe(false);

    expect(lease!.observeFailure(new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] login expired'), 'gpt-6', 'run')).toBe(true);
    const fallback = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:c']);
    expect(fallback?.accountId).toBe('default');
    fallback!.release();
  });

  it('avoids bouncing plan-exhausted ChatGPT tasks onto an overloading sibling until it recovers', async () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
      h.usage.mockImplementation(async (_provider: string, dir: string) => ({
        codexUsage: { appServerBuckets: { codex: {
          limitId: 'codex', updatedAt: Date.now(),
          primary: { usedPercent: dir.endsWith('default') ? 100 : 20, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
          secondary: null,
        } }, webSnapshot: null },
        codexCredits: { hasCredits: true, unlimited: false, balance: '32402.89' },
      }));
      let eventsToYield: AgentEvent[] = [];
      const makeAgent = (kind: 'codex' | 'pi') => withSubscriptionAccounts({
        kind,
        startSession: async (options: StartSessionOptions) => ({
          id: `native-${options.sessionId}`, close: async () => {}, send: async () => {},
          events: async function* () { for (const event of eventsToYield) yield event; },
        }),
      } as unknown as BaseAgent);
      const agent = makeAgent('codex');
      const consume = async (handle: AgentSessionHandle) => {
        for await (const _event of handle.events()) { }
      };

      h.bindings.set('task:task-b', { providerId: 'openai', accountId: 'default' });
      const overloaded = await agent.startSession({ sessionId: 'overloaded', providerId: 'openai', model: 'gpt-6.1-sol' } as StartSessionOptions);
      expect(h.bindings.get('task:overloaded')?.accountId).toBe('second');
      eventsToYield = [{
        type: 'error',
        data: { message: 'Selected model is at capacity', reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded', isTerminal: true },
      }, {
        type: 'done',
        data: { type: 'codex/event/task_complete' },
      }];
      await overloaded.send({ type: 'user', content: 'go' });
      await consume(overloaded);
      await overloaded.close();

      const row = { status: 'active', providerId: 'openai', agentKind: 'codex', model: 'gpt-6.1-sol', sdkSessionId: 'thread-1' };
      const rebuild = vi.fn(async () => {});
      expect(await prepareSubscriptionAccountFailover('overloaded', {
        readSession: async () => row, isRunning: () => false, rebuild,
      })).toBe(false);
      expect(h.bindings.get('task:overloaded')?.accountId).toBe('second');
      expect(rebuild).not.toHaveBeenCalled();

      vi.setSystemTime(t0 + 2 * 60_000 + 1);
      expect(await readSubscriptionPoolScheduling('openai', 'gpt-6.1-sol', { excludeCreditsFallback: true }))
        .toMatchObject({ accounts: 1, full: false });
      expect(await readSubscriptionAccountSwitch('task-b', async () => row)).toBeNull();
      expect(await prepareSubscriptionAccountFailover('task-b', {
        readSession: async () => row, isRunning: () => false, rebuild,
      })).toBe(false);
      expect(h.bindings.get('task:task-b')?.accountId).toBe('default');
      expect(rebuild).not.toHaveBeenCalled();

      const probe = await agent.startSession({ sessionId: 'probe-1', providerId: 'openai', model: 'gpt-6.1-sol' } as StartSessionOptions);
      expect(h.bindings.get('task:probe-1')?.accountId).toBe('second');
      eventsToYield = [{ type: 'done', data: { type: 'codex/event/task_complete', cancelled: true } }];
      await probe.send({ type: 'user', content: 'probe' });
      await consume(probe);
      expect(await readSubscriptionAccountSwitch('task-b', async () => row)).toBeNull();

      const piProbe = await makeAgent('pi').startSession({
        sessionId: 'pi-probe', providerId: 'openai', model: 'chatgpt/gpt-6.1-sol',
      } as StartSessionOptions);
      expect(h.bindings.get('task:pi-probe')?.accountId).toBe('second');
      for (const data of [
        { type: 'pi/agent_settled', status: 'cancelled' },
        { type: 'pi/auto_retry_end', status: 'failed' },
        { type: 'pi/extension_command', result: '' },
      ]) {
        eventsToYield = [{ type: 'done', data, source: 'pi' }];
        await piProbe.send({ type: 'user', content: 'probe' });
        await consume(piProbe);
        expect(await readSubscriptionAccountSwitch('task-b', async () => row), data.type).toBeNull();
      }
      await piProbe.close();

      eventsToYield = [{
        type: 'error',
        data: { message: 'Selected model is at capacity', reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded', isTerminal: true },
      }];
      await probe.send({ type: 'user', content: 'probe-2' });
      await consume(probe);
      await probe.close();
      vi.setSystemTime(t0 + 22 * 60_000 + 1);
      expect(await readSubscriptionAccountSwitch('task-b', async () => row)).toBeNull();

      const healthyProbe = await makeAgent('pi').startSession({
        sessionId: 'pi-probe-2', providerId: 'openai', model: 'chatgpt/gpt-6.1-sol',
      } as StartSessionOptions);
      expect(h.bindings.get('task:pi-probe-2')?.accountId).toBe('second');
      eventsToYield = [{ type: 'done', data: { type: 'pi/agent_settled', status: 'completed' }, source: 'pi' }];
      await healthyProbe.send({ type: 'user', content: 'ok' });
      await consume(healthyProbe);
      await healthyProbe.close();

      expect(await readSubscriptionAccountSwitch('task-b', async () => row)).toBe('local#openai:default');
      expect(await prepareSubscriptionAccountFailover('task-b', {
        readSession: async () => row, isRunning: () => false, rebuild,
      })).toBe(true);
      expect(h.bindings.get('task:task-b')?.accountId).toBe('second');
      expect(rebuild).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([null, 3600])('reports the bound account limit and only its trusted reset (%s)', async delay => {
    const now = Date.now();
    const resetAt = delay === null ? null : Math.floor(now / 1000) + delay;
    h.bindings.set('task:existing', { providerId: 'anthropic', accountId: 'second' });
    h.usage.mockImplementation(async (_provider, directory) => directory === 'anthropic/second'
      ? { claudeUsage: { updatedAt: now, fiveHour: { utilization: 100, resetsAt: resetAt }, sevenDay: null, scoped: [] } }
      : {});
    const error = await acquireSubscriptionAccount('anthropic', 'claude-sonnet-4-6', ['task:existing']).catch(e => e);
    expect(error.message).toContain('[SUBSCRIPTION_ACCOUNT_LIMITED]');
    if (resetAt) expect(error.message).toContain(`resetAtMs=${resetAt * 1000}`);
    else expect(error.message).not.toContain('resetAtMs=');
    expect(h.bindings.get('task:existing')?.accountId).toBe('second');
  });

  it.each(['signed-out', 'unavailable', 'removed'] as const)('distinguishes %s from exhaustion', async state => {
    h.bindings.set('task:existing', { providerId: 'anthropic', accountId: 'second' });
    if (state === 'removed') h.pools.anthropic!.accounts = [account('default')];
    else h.read.mockImplementation(async (_provider, directory) => {
      if (directory !== 'anthropic/second') return { authenticated: true };
      if (state === 'unavailable') throw new Error('temporary CLI failure');
      return { authenticated: false };
    });
    await expect(acquireSubscriptionAccount('anthropic', undefined, ['task:existing']))
      .rejects.toThrow(state === 'signed-out' ? '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED]' : '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  });

  it('exposes fixed Codex read reasons in account rows without exposing unknown errors', async () => {
    h.bound = true;
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second'), account('third')] };
    h.read.mockImplementation(async (_provider, directory: string) => {
      if (directory === 'openai/default') throw new Error('codex_config_invalid');
      if (directory === 'openai/second') return { authenticated: false, errorReason: 'codex_auth_mode_apikey' };
      throw new Error('private fixture detail');
    });
    const { accounts } = await runSubscriptionAccountCommand({ action: 'read', providerId: 'openai' });
    expect(accounts).toMatchObject([
      { id: 'default', status: 'unavailable', codexErrorReason: 'codex_config_invalid' },
      { id: 'second', status: 'signed-out', codexErrorReason: 'codex_auth_mode_apikey' },
      { id: 'third', status: 'unavailable' },
    ]);
    expect(accounts[2]).not.toHaveProperty('codexErrorReason');
    expect(JSON.stringify(accounts)).not.toContain('private fixture detail');
  });

  it('preserves confirmed sign-in when a quota read fails with a fixed Codex error', async () => {
    h.bound = true;
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    h.read.mockResolvedValue({ authenticated: true, identity: 'signed-in@example.test' });
    h.usage.mockRejectedValue(new Error('codex_rpc_error'));
    const { accounts } = await runSubscriptionAccountCommand({ action: 'read', providerId: 'openai' });
    expect(accounts[0]).toMatchObject({
      status: 'ready', identity: 'signed-in@example.test', codexErrorReason: 'codex_rpc_error',
    });
  });

  it('re-reads a failed account snapshot instead of serving it for the whole success window', async () => {
    vi.useFakeTimers();
    try {
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
      h.bindings.set('task:existing', { providerId: 'openai', accountId: 'second' });
      let cliReady = false;
      h.read.mockImplementation(async (_provider, directory: string) => {
        if (directory !== 'openai/second') return { authenticated: true, identity: 'first@example.test' };
        if (!cliReady) throw new Error('Codex CLI unavailable');
        return { authenticated: true, identity: 'second@example.test' };
      });
      const send = () => acquireSubscriptionAccount('openai', 'gpt-6.1-sol', ['task:existing']);
      await expect(send()).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
      h.pools.openai.disconnected = true;
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      delete h.pools.openai.disconnected;
      h.pools.openai.accounts[1].paused = true;
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      h.pools.openai.accounts[1].paused = false;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(send()).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
      cliReady = true;
      await vi.advanceTimersByTimeAsync(3_001);
      const lease = await send();
      expect(lease?.accountId).toBe('second');
      expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
      lease?.release();
    } finally { vi.useRealTimers(); }
  });

  it('projects the task binding without selecting, reserving or unpausing an account', async () => {
    h.pools.anthropic!.accounts[0].paused = true;
    h.bindings.set('task:existing', { providerId: 'anthropic', accountId: 'default' });
    const bound = await readSubscriptionPool('anthropic', false, 'existing');
    expect(bound.boundAccountId).toBe('default');
    expect(bound.accounts[0]).toMatchObject({ paused: true, running: 0 });
    expect((await readSubscriptionPool('anthropic', false, 'new-task')).boundAccountId).toBeNull();
    expect(await readSubscriptionPool('anthropic')).not.toHaveProperty('boundAccountId');
    h.pools.anthropic!.accounts = [account('second')];
    expect((await readSubscriptionPool('anthropic', false, 'existing')).boundAccountId).toBe('default');
    expect(h.bindings.size).toBe(1);
  });

  it.each([
    { bound: true, configured: true },
    { bound: false, configured: true },
    { bound: false, configured: false },
  ])('adds an isolated account for a managed default (bound=$bound, configured=$configured)', async ({ bound, configured }) => {
    h.bound = bound;
    if (configured) h.pools.openai = { strategy: 'expiring', accounts: [account('default')], disconnected: !bound };
    const signedIn = new Set<string>();
    h.read.mockImplementation(async (_provider, directory: string) =>
      directory === 'openai/default'
        ? { authenticated: false, errorReason: 'codex_provider_managed_auth' }
        : { authenticated: signedIn.has(directory), identity: 'new@example.test' },
    );
    h.login.mockImplementation(async (_provider, directory: string) => { signedIn.add(directory); });

    const result = await runSubscriptionAccountCommand({ action: 'add', providerId: 'openai', loginKey: 'recover' });

    expect(h.login).toHaveBeenCalledOnce();
    const newAccount = result.accounts.find((entry) => entry.id !== 'default');
    expect(newAccount).toMatchObject({ status: 'ready', identity: 'new@example.test' });
    expect(h.login).toHaveBeenCalledWith('openai', `openai/${newAccount!.id}`, expect.any(AbortSignal));
    expect(h.pools.openai!.accounts.map((entry) => entry.id)).toEqual(['default', newAccount!.id]);
    expect(result.accounts[0]).toMatchObject({ id: 'default', status: 'signed-out' });
    expect(result.accounts[0].authIssue).toBe(bound ? 'codex-provider-managed-auth' : undefined);
    expect(h.pools.openai!.disconnected).toBe(false);
    expect(h.legacyLogin).not.toHaveBeenCalled();
  });

  it('cancels isolated recovery without reconnecting the unbound default and can retry', async () => {
    h.bound = false;
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')], disconnected: true };
    h.read.mockImplementation(async (_provider, directory: string) => directory === 'openai/default'
      ? { authenticated: false, errorReason: 'codex_provider_managed_auth' }
      : { authenticated: false });
    let started!: () => void;
    const loginStarted = new Promise<void>((resolve) => { started = resolve; });
    h.login.mockImplementationOnce((_provider, _directory, signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('login_cancelled')), { once: true });
      started();
    }));
    const pending = runSubscriptionAccountCommand({ action: 'add', providerId: 'openai', loginKey: 'cancel-new' });
    const cancelled = expect(pending).rejects.toThrow('login_cancelled');
    await loginStarted;
    await runSubscriptionAccountCommand({ action: 'cancel', providerId: 'openai', loginKey: 'cancel-new' });
    await cancelled;
    expect(h.login.mock.calls[0][1]).not.toBe('openai/default');
    expect(h.pools.openai!.disconnected).toBe(true);
    h.login.mockImplementation(async (_provider, directory: string) => {
      h.read.mockImplementation(async (_kind, home: string) => home === directory
        ? { authenticated: true, identity: 'new@example.test' }
        : { authenticated: false, errorReason: 'codex_provider_managed_auth' });
    });
    await runSubscriptionAccountCommand({ action: 'add', providerId: 'openai', loginKey: 'retry-new' });
    expect(h.login).toHaveBeenCalledTimes(2);
    expect(h.login.mock.calls[1][1]).not.toBe('openai/default');
  });

  it.each([
    { action: 'connect', target: 'default', providerId: 'openai', loginKey: 'provider' },
    { action: 'add', providerId: 'openai', loginKey: 'provider' },
    { action: 'login', accountId: 'second', providerId: 'openai', loginKey: 'provider' },
  ] as const)('does not relaunch login for provider-managed authentication ($action)', async (command) => {
    h.bound = false;
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    h.read.mockResolvedValue({ authenticated: false, errorReason: 'codex_provider_managed_auth' });
    if (command.action === 'connect') {
      const preview = await runSubscriptionAccountCommand({ action: 'preview', providerId: 'openai' });
      expect(preview.accounts[0]).toMatchObject({ status: 'signed-out', authIssue: 'codex-provider-managed-auth' });
      expect(h.usage).not.toHaveBeenCalled();
    }
    await expect(runSubscriptionAccountCommand(command)).rejects.toThrow('codex_provider_managed_auth');
    expect(h.login).not.toHaveBeenCalled();
    h.read.mockImplementation(async (_provider, directory) => ({
      authenticated: !directory.endsWith('/default'),
      ...(directory.endsWith('/default') ? { errorReason: 'codex_provider_managed_auth' } : {}),
    }));
    const next = await runSubscriptionAccountCommand({ action: 'connect', target: 'new', providerId: 'openai', loginKey: 'next' });
    expect(h.login).toHaveBeenCalledOnce();
    expect(h.login.mock.calls[0][1]).not.toBe('openai/default');
    expect(next.accounts.at(-1)?.status).toBe('ready');
  });

  it.each(['anthropic', 'openai'] as const)('names the account a %s task is pinned to', async (provider) => {
    h.pools[provider] = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.read.mockImplementation(async (_p: string, directory: string) => ({
      authenticated: true, identity: directory.endsWith('second') ? 'second@example.test' : 'first@example.test',
      ...(provider === 'anthropic' ? { plan: 'pro', planTier: 'pro',
        planDisplayName: directory.endsWith('second') ? 'Ultra' : 'Pro' } : {}),
    }));
    const now = Date.now();
    h.usage.mockImplementation(async (_p: string, directory: string) => {
      const used = directory.endsWith('second') ? 30 : 90;
      const bucket = { limitId: 'codex', limitName: null, updatedAt: now,
        primary: { usedPercent: used, windowMinutes: 300, resetsAt: now / 1000 + 3600 }, secondary: null };
      return provider === 'anthropic'
        ? { claudeUsage: { updatedAt: now, fiveHour: { utilization: used, resetsAt: now / 1000 + 3600 }, sevenDay: null, scoped: [] } }
        : { codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: bucket } };
    });
    const read = (keys: { sessionId?: string; nativeSessionId?: string }) =>
      readSubscriptionSessionAccount(provider, keys);
    h.bindings.set('task:task-1', { providerId: provider, accountId: 'second' });
    const bound = await read({ sessionId: 'task-1', nativeSessionId: 'unbound-native' });
    expect(bound).toMatchObject({ state: 'bound', account: {
      isDefault: false, number: 2, identity: 'second@example.test', status: 'ready',
    } });
    if (provider === 'anthropic') expect(parseSubscriptionSessionAccountView(bound, provider))
      .toMatchObject({ account: { plan: 'pro', planTier: 'pro', planDisplayName: 'Ultra' } });
    expect(bound.state === 'bound' && (provider === 'anthropic'
      ? bound.account.usage?.claude?.fiveHour?.utilization
      : bound.account.usage?.codex?.buckets.codex.primary?.usedPercent)).toBe(30);
    h.bindings.set('native:sdk-2', { providerId: provider, accountId: 'second' });
    expect(await read({ sessionId: 'controller-id', nativeSessionId: 'sdk-2' }))
      .toMatchObject({ state: 'bound', account: { number: 2 } });
    h.bindings.set('task:task-3', { providerId: provider, accountId: 'default' });
    expect(await read({ sessionId: 'task-3' }))
      .toMatchObject({ state: 'bound', account: { isDefault: true, identity: 'first@example.test' } });
    expect(await read({ sessionId: 'new' })).toEqual({ providerId: provider, state: 'unassigned' });
    expect(await read({ sessionId: 'old', nativeSessionId: 'pre-pool' }))
      .toEqual({ providerId: provider, state: 'legacy' });
    h.pools[provider]!.accounts = [account('default')];
    expect(await read({ sessionId: 'task-1' })).toEqual({ providerId: provider, state: 'unavailable' });
    expect(await read({ sessionId: 'task-3' })).toMatchObject({ providerId: provider, state: 'bound', account: { number: 1 } });
    h.pools = {};
    expect(await read({ sessionId: 'task-1' })).toEqual({ providerId: provider, state: 'legacy' });
  });

  it('requires a stored binding for implicit Claude display even after a pool move', async () => {
    h.pools.anthropic = { strategy: 'order', accounts: [account('default')] };
    h.placement['anthropic:default'] = 'anthropic-sub-12345678';
    const query = { sessionId: 'implicit-claude', nativeSessionId: 'sdk-implicit-claude' };
    expect(await readSubscriptionSessionAccount('anthropic', query)).toMatchObject({ state: 'bound' });
    h.usage.mockClear();
    expect(await readSubscriptionSessionAccount('anthropic', { ...query, bindingOnly: true }))
      .toEqual({ providerId: 'anthropic', state: 'legacy' });
    expect(h.usage).not.toHaveBeenCalled();
    h.bindings.set('native:sdk-implicit-claude', { providerId: 'anthropic', accountId: 'default' });
    expect(await readSubscriptionSessionAccount('anthropic', { ...query, bindingOnly: true }))
      .toMatchObject({ state: 'bound', account: { isDefault: true } });
  });

  it.each([
    { label: 'no account pool', accounts: null, state: 'legacy' },
    { label: 'only the default account', accounts: ['default'], state: 'legacy' },
    { label: 'several accounts', accounts: ['default', 'second'], state: 'unassigned' },
  ] as const)('tells an unbound Claude task apart in a binding-only read: $label', async ({ accounts, state }) => {
    h.pools = accounts ? { anthropic: { strategy: 'order', accounts: accounts.map(id => account(id)) } } : {};
    const keys = { sessionId: 'unbound-task', nativeSessionId: 'unbound-native' };
    expect(await readSubscriptionSessionAccount('anthropic', { ...keys, bindingOnly: true }))
      .toEqual({ providerId: 'anthropic', state });
    expect(await readSubscriptionSessionAccount('anthropic', keys)).toEqual({ providerId: 'anthropic', state: 'legacy' });
    expect(h.usage).not.toHaveBeenCalled();
  });

  it.each([
    ['anthropic', 'default'], ['anthropic', 'second'], ['openai', 'default'], ['openai', 'second'],
  ] as const)('reads only the bound %s/%s quota for a native task', async (provider, accountId) => {
    h.pools[provider] = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.bindings.set('native:limited-task', { providerId: provider, accountId });
    const now = Date.now();
    const reset = now / 1000 + 3600;
    const bucket = { limitId: 'codex', limitName: null, updatedAt: now,
      primary: { usedPercent: 100, resetsAt: reset, windowMinutes: 300 }, secondary: null };
    h.usage.mockResolvedValue(provider === 'anthropic'
      ? { claudeUsage: { updatedAt: now, fiveHour: { utilization: 100, resetsAt: reset }, sevenDay: null, scoped: [] } }
      : { codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: bucket } });
    const scope = { subscriptionSessionId: 'limited-task' };
    const channel = provider === 'anthropic' ? 'maker:usage:claude-subscription' : 'maker:usage:account';
    const args = provider === 'anthropic' ? [provider, true, scope] : ['codex', provider, scope];
    const result = await readLegacySubscriptionQuota(readLegacySubscriptionPoolUsage, channel, args, readSubscriptionSessionUsage);
    expect(result).toMatchObject(provider === 'anthropic' ? { fiveHour: { utilization: 100, resetsAt: reset } }
      : { primary: { usedPercent: 100, resetsAt: reset }, nativeAccountPool: true });
    expect(h.usage).toHaveBeenCalledExactlyOnceWith(provider, `${provider}/${accountId}`);
    h.pools[provider]!.accounts = h.pools[provider]!.accounts.filter(a => a.id !== accountId);
    expect(await readSubscriptionSessionUsage(provider, 'limited-task')).toBeNull();
    expect(await readSubscriptionSessionUsage(provider, 'pre-pool-task')).toBeUndefined();
    expect(h.usage).toHaveBeenCalledTimes(1);
  });

  it.each(['anthropic', 'openai'] as const)('keeps old %s quota readers usable without changing the default account card', async (provider) => {
    h.pools[provider] = { strategy: 'order', accounts: [account('default'), account('second')] };
    if (provider === 'anthropic') h.read.mockImplementation(async (_kind: string, directory: string) => ({
      authenticated: true, identity: directory, plan: 'pro', planTier: 'pro',
      planDisplayName: directory.endsWith('second') ? 'Ultra' : 'Pro',
    }));
    const now = Date.now();
    h.usage.mockImplementation(async (_provider: string, directory: string) => {
      const used = directory.endsWith('default') ? 100 : 12;
      const bucket = { limitId: 'codex', limitName: null, updatedAt: now,
        primary: { usedPercent: used, windowMinutes: 300, resetsAt: now / 1000 + 3600 }, secondary: null };
      return provider === 'anthropic'
        ? { claudeUsage: { updatedAt: now, fiveHour: { utilization: used, resetsAt: now / 1000 + 3600 }, sevenDay: null, scoped: [], accountFingerprint: 'private-identity' } }
        : { codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: bucket } };
    });
    const read = (channel: string, args: unknown[]) => readLegacySubscriptionQuota(readLegacySubscriptionPoolUsage, channel, args);
    if (provider === 'anthropic') {
      const usage = await read('maker:usage:claude-subscription', []);
      expect(usage).toMatchObject({ fiveHour: { utilization: 12 }, providerId: 'anthropic',
        subscriptionType: 'pro', planTier: 'pro', planDisplayName: 'Ultra' });
      expect(providerGroupMemberUsageState({ claudeUsage: providerGroupUsageSnapshot(usage, now) }, undefined, now, 'claude-code').limited).toBe(false);
      expect(JSON.stringify(usage)).not.toContain('private-identity');
    } else {
      const usage = await read('maker:usage:account', ['codex']);
      const limits = await read('maker:usage:codex-rate-limits', []);
      const combined = providerGroupCodexUsageFromReads(usage, limits, now);
      for (const kind of ['codex', 'claude-code', 'pi'])
        expect(providerGroupMemberUsageState({ codexUsage: combined }, undefined, now, kind).limited).toBe(false);
      expect(limits).toMatchObject({ rateLimits: { primary: { usedPercent: 12 } }, resetOffer: null, rateLimitResetCredits: null });
    }
    const original = (await readSubscriptionPool(provider)).accounts[0];
    expect(provider === 'anthropic' ? original.usage?.claude?.fiveHour?.utilization
      : original.usage?.codex?.buckets.codex.primary?.usedPercent).toBe(100);
    const lease = await acquireSubscriptionAccount(provider, undefined, []);
    expect(lease).toMatchObject({ account: { configDir: `${provider}/second` } });
    lease?.release();
  });

  it('preserves legacy, named and explicit default-account reads, and never revives a disconnected pool', async () => {
    const read = vi.fn(readLegacySubscriptionPoolUsage);
    for (const [channel, args] of [
      ['maker:usage:claude-subscription', ['anthropic', false, 'default-subscription-account']],
      ['maker:usage:account', ['codex', 'openai', 'default-subscription-account']],
      ['maker:usage:codex-rate-limits', ['openai', 'default-subscription-account']],
      ['maker:usage:account', ['codex', 'openai-second']],
      ['maker:usage:claude-subscription', ['anthropic-second']],
      ['maker:usage:account', ['claude-code']],
    ] as Array<[string, unknown[]]>) expect(await readLegacySubscriptionQuota(read, channel, args)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    h.pools = {};
    expect(await readLegacySubscriptionQuota(read, 'maker:usage:account', ['codex'])).toBeUndefined();
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    expect(await readLegacySubscriptionQuota(read, 'maker:usage:account', ['codex'])).toMatchObject({ providerId: 'openai' });
    h.pools.openai = { strategy: 'order', disconnected: true, accounts: [account('default')] };
    expect(await readLegacySubscriptionQuota(read, 'maker:usage:account', ['codex'])).toBeNull();
  });

  it.each([0, 11 * 60_000])('keeps model-only quota separate and rejects %i ms old native reads', async (age) => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    const now = Date.now();
    const bucket = { limitId: 'spark', limitName: 'Spark', updatedAt: now - age,
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: now / 1000 + 3600 }, secondary: null };
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { spark: bucket }, webSnapshot: null } });
    const usage = await readLegacySubscriptionQuota(readLegacySubscriptionPoolUsage, 'maker:usage:account', ['codex']);
    expect(usage).toMatchObject({ webSnapshot: null, appServerBuckets: { spark: { updatedAt: now - age } } });
    expect(usage).not.toHaveProperty('primary');
    const limits = await readLegacySubscriptionQuota(readLegacySubscriptionPoolUsage, 'maker:usage:codex-rate-limits', []);
    if (age) expect(limits).toBeNull();
    else expect(limits).toMatchObject({ rateLimits: { primary: null }, rateLimitsByLimitId: { spark: { primary: { usedPercent: 100 } } } });
  });
  it.each([true, false])('does not probe implicit OpenAI accounts on configured-only reads (bound: %s)', async bound => {
    h.bound = bound;
    const read = () => runSubscriptionAccountCommand({ action: 'read', providerId: 'openai', configuredOnly: true });
    await expect(read()).resolves.toMatchObject({ configured: false, accounts: [] });
    h.pools.openai = { strategy: 'expiring', accounts: [] };
    await expect(read()).resolves.toMatchObject({ configured: true, accounts: [] });
    h.pools.openai.accounts.push(account('second'));
    await expect(read()).resolves.toMatchObject({ accounts: [{ id: 'second', status: 'ready' }] });
    await read();
    expect(h.read).toHaveBeenCalledExactlyOnceWith('openai', 'openai/second');
    expect(h.usage).toHaveBeenCalledTimes(1);
    expect(h.legacyRead).not.toHaveBeenCalled();
  });

  it('shares a delayed OpenAI picker read, backs off after close and recovers the bound default', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    const read = () => runSubscriptionAccountCommand({ action: 'read', providerId: 'openai', configuredOnly: true });
    vi.useFakeTimers();
    try {
      let close!: (error: Error) => void;
      h.read.mockImplementationOnce(() => new Promise((_, reject) => { close = reject; }));
      const pending = Promise.all([read(), read()]);
      close(new CodexAccountReadClosedError('codex_cli_exited'));
      await pending;
      await read();
      expect(h.read).toHaveBeenCalledTimes(1);
      expect(h.usage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_001);
      await expect(read()).resolves.toMatchObject({ accounts: [{ id: 'default', status: 'ready' }] });
      await read();
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.usage).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(['anthropic', 'openai'] as const)(
    'previews an unbound %s login without authorizing it',
    async (providerId) => {
      h.bound = false;
      h.pools = {};
      const preview = await runSubscriptionAccountCommand({ action: 'preview', providerId });
      expect(preview.accounts[0]).toMatchObject({
        id: 'default',
        identity: 'account',
        status: 'ready',
      });
      expect(preview.defaultAdded).toBe(false);
      expect(h.pools).toEqual({});
      expect(h.login).not.toHaveBeenCalled();
      expect((await readSubscriptionPool(providerId)).accounts[0].status).toBe('signed-out');
      expect(await acquireSubscriptionAccount(providerId, undefined, [])).toBeNull();
    },
  );
  it.each(['anthropic', 'openai'] as const)(
    'restores the %s shortcut after disconnecting the same-identity built-in account',
    async (providerId) => {
      h.bound = false;
      h.pools[providerId] = { strategy: 'expiring', accounts: [account('default'), account('second')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'same@example.com' });
      const preview = () => runSubscriptionAccountCommand({ action: 'preview', providerId });
      expect((await preview()).defaultAdded).toBe(true);
      await disconnectSubscriptionPool(providerId);
      expect((await preview()).defaultAdded).toBe(false);
      h.placement[`${providerId}:second`] = `${providerId}-sub-12345678`;
      expect((await preview()).defaultAdded).toBe(true);
    },
  );
  it.each(['anthropic', 'openai'] as const)(
    'recognizes an implicit %s default login already connected before account pools',
    async (providerId) => {
      h.bound = true;
      h.pools = {};
      expect((await runSubscriptionAccountCommand({ action: 'preview', providerId })).defaultAdded).toBe(true);
      expect(h.pools).toEqual({});
      h.pools[providerId] = { strategy: 'expiring', accounts: [] };
      const preview = await runSubscriptionAccountCommand({ action: 'preview', providerId });
      expect(preview.defaultAdded).toBe(false);
      expect(preview.accounts[0]).toMatchObject({ id: 'default', status: 'ready' });
      expect(h.login).not.toHaveBeenCalled();
    },
  );
  it.each(
    ['anthropic', 'openai'].flatMap((providerId) =>
      [true, false].map((bound) => ({ providerId: providerId as SubscriptionProvider, bound })),
    ),
  )(
    'keeps explicit new $providerId login isolated with default binding=$bound',
    async ({ providerId, bound }) => {
      h.bound = bound;
      h.pools = {};
      h.read.mockImplementation(async (_provider, directory) => ({
        authenticated: !directory.endsWith('default') || !bound,
        identity: directory.endsWith('default') ? 'original@example.com' : 'new@example.com',
      }));
      await runSubscriptionAccountCommand({
        action: 'connect',
        target: 'new',
        providerId,
        loginKey: 'new',
      });
      const ids = h.pools[providerId]!.accounts.map((a) => a.id);
      expect(ids).toEqual(['default', expect.stringMatching(/^cindy-/)]);
      expect(h.placement[`${providerId}:${ids[1]}`]).toBe(providerId);
      expect(h.login).toHaveBeenCalledExactlyOnceWith(
        providerId,
        `${providerId}/${ids[1]}`,
        expect.any(AbortSignal),
      );
      const preview = () => runSubscriptionAccountCommand({ action: 'preview', providerId });
      expect((await preview()).defaultAdded).toBe(bound);
      h.read.mockImplementation(async (_provider, directory) => ({
        authenticated: true,
        identity: directory.endsWith('default') ? 'New@Example.com' : 'new@example.com',
      }));
      expect((await preview()).defaultAdded).toBe(true);
    },
  );
  it.each(['anthropic', 'openai'].flatMap(providerId =>
    ['connect', 'add'].map(action => ({ providerId: providerId as SubscriptionProvider, action: action as 'connect' | 'add' }))))(
    'connects the detected $providerId default through $action without another browser login',
    async ({ providerId, action }) => {
      h.bound = false;
      h.pools = {};
      await runSubscriptionAccountCommand({
        action,
        target: 'default',
        providerId,
        loginKey: 'existing',
      } as SubscriptionAccountCommand);
      expect(h.pools[providerId]!.accounts.map((a) => a.id)).toEqual(['default']);
      expect(h.login).not.toHaveBeenCalled();
      h.bound = true;
      h.pools[providerId]!.disconnected = true;
      expect((await runSubscriptionAccountCommand({ action: 'preview', providerId })).defaultAdded).toBe(false);
    },
  );
  it('keeps the private legacy Codex default when the wizard connects it', async () => {
    h.shared = false;
    h.pools = {};
    const preview = await runSubscriptionAccountCommand({
      action: 'preview',
      providerId: 'openai',
    });
    expect(preview.accounts[0]).toMatchObject({ identity: 'original@example.com', legacy: true });
    await runSubscriptionAccountCommand({
      action: 'connect',
      target: 'default',
      providerId: 'openai',
      loginKey: 'legacy',
    });
    expect(h.pools.openai!.legacyCodexDefault).toBe(true);
    expect(h.login).not.toHaveBeenCalled();
    expect(h.legacyLogin).not.toHaveBeenCalled();
    expect((await readSubscriptionPool('openai')).accounts[0].directory).toBe(
      '/existing-cindy/codex-home',
    );
  });
  it.each(['close', 'detach'] as const)(
    'keeps an account protected through %s failure and late terminal events until retry succeeds',
    async (method) => {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('second')] };
      let rejectClose!: (error: Error) => void;
      const teardown = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              rejectClose = reject;
            }),
        )
        .mockResolvedValue(undefined);
      const nativeHandle = {
        id: 'closing-thread',
        send: vi.fn(async () => {}),
        close: teardown,
        detach: teardown,
        events: async function* () {
          yield { type: 'done', data: {} };
        },
      } as unknown as AgentSessionHandle;
      const agent = withSubscriptionAccounts({
        kind: 'claude-code',
        startSession: async () => nativeHandle,
      } as unknown as BaseAgent);
      const handle = await agent.startSession({
        providerId: 'anthropic',
        sessionId: 'closing-task',
      } as StartSessionOptions);
      await handle.send({ type: 'user', content: 'hello' });
      const closing = expect(handle[method]!()).rejects.toThrow('shutdown failed');
      for await (const event of handle.events()) expect(event.type).toBe('done');
      const login = {
        action: 'login' as const,
        providerId: 'anthropic' as const,
        accountId: 'second',
        loginKey: 'blocked',
      };
      await expect(runSubscriptionAccountCommand(login)).rejects.toThrow('in use');
      rejectClose(new Error('shutdown failed'));
      await closing;
      expect((await readSubscriptionPool('anthropic')).accounts[0].running).toBe(1);
      expect(getSessionSubscriptionAccount('closing-task')).toBeDefined();
      await expect(
        runSubscriptionAccountCommand({
          action: 'remove',
          providerId: 'anthropic',
          accountId: 'second',
        }),
      ).rejects.toThrow('in use');
      await expect(handle.send({ type: 'user', content: 'late' })).rejects.toThrow('closing');
      await handle[method]!();
      expect((await readSubscriptionPool('anthropic')).accounts[0].running).toBe(0);
      expect(getSessionSubscriptionAccount('closing-task')).toBeUndefined();
      await runSubscriptionAccountCommand(login);
      expect(h.login).toHaveBeenCalledOnce();
    },
  );
  it('does not interpret a consumer leaving the event iterator as runtime shutdown', async () => {
    const nativeHandle = {
      id: 'live-thread',
      send: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      events: async function* () {
        yield { type: 'text', data: { text: 'still working' } };
      },
    } as unknown as AgentSessionHandle;
    const agent = withSubscriptionAccounts({
      kind: 'claude-code',
      startSession: async () => nativeHandle,
    } as unknown as BaseAgent);
    const handle = await agent.startSession({
      providerId: 'anthropic',
      sessionId: 'live-task',
    } as StartSessionOptions);
    await handle.send({ type: 'user', content: 'hello' });
    for await (const event of handle.events()) {
      expect(event.type).toBe('text');
      break;
    }
    expect((await readSubscriptionPool('anthropic')).accounts[0].running).toBe(1);
    expect(getSessionSubscriptionAccount('live-task')).toBeDefined();
    await handle.close();
    expect((await readSubscriptionPool('anthropic')).accounts[0].running).toBe(0);
  });
  it.each(['stopped', 'unauthenticated', 'pending', 'opaque'] as const)(
    'only releases a %s startup reservation when its process is confirmed stopped',
    async (kind) => {
      let stopped!: () => void;
      const whenStopped = new Promise<void>((resolve) => {
        stopped = resolve;
      });
      const error =
        kind === 'stopped'
          ? new AgentStartupStoppedError('failed')
          : kind === 'unauthenticated'
            ? new AgentNotAuthenticatedError('claude-code')
            : kind === 'pending'
              ? new AgentStartupCleanupPendingError('failed', { cause: 'failed', whenStopped })
              : new Error('opaque failure');
      const agent = withSubscriptionAccounts({
        kind: 'claude-code',
        startSession: async () => {
          throw error;
        },
      } as unknown as BaseAgent);
      await expect(
        agent.startSession({
          providerId: 'anthropic',
          sessionId: 'failed-task',
        } as StartSessionOptions),
      ).rejects.toBe(error);
      expect((await readSubscriptionPool('anthropic')).accounts[0].running).toBe(
        kind === 'pending' || kind === 'opaque' ? 1 : 0,
      );
      if (kind === 'pending') {
        expect(getSessionSubscriptionAccount('failed-task')).toBeDefined();
        stopped();
        await whenStopped;
        expect((await readSubscriptionPool('anthropic')).accounts[0].running).toBe(0);
        expect(getSessionSubscriptionAccount('failed-task')).toBeUndefined();
      }
    },
  );
  it('moves a new task that fails to start to the next account and remembers the failure across restarts', async () => {
    const limit = new AgentStartupStoppedError('usage limit exceeded');
    const start = vi.fn(async (options: StartSessionOptions) => {
      if (options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir === 'anthropic/default') throw limit;
      return { id: 'native-second', events: async function* () {}, send: vi.fn(), close: vi.fn() } as unknown as AgentSessionHandle;
    });
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'anthropic', sessionId: 'moved', model: 'claude-sonnet' } as StartSessionOptions);
    expect(handle.id).toBe('native-second');
    expect(start).toHaveBeenCalledTimes(2);
    expect(h.bindings.get('task:moved')).toMatchObject({ accountId: 'second' });
    expect(h.writeCooling).toHaveBeenLastCalledWith({ anthropic: { default: expect.any(Object) } });
    h.cooling = h.writeCooling.mock.calls.at(-1)![0];
    h.owner = 'owner-a:restarted';
    h.pools.anthropic!.accounts[1].limit = 4;
    const next = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    expect(next!.accountId).toBe('second');
    next!.release();
  });
  it('returns the original start failure once every account was tried, and never moves a pinned task', async () => {
    const failure = new AgentNotAuthenticatedError('claude-code');
    const start = vi.fn(async () => { throw failure; });
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
    await expect(agent.startSession({ providerId: 'anthropic', sessionId: 'all-fail' } as StartSessionOptions)).rejects.toBe(failure);
    expect(start).toHaveBeenCalledTimes(2);
    start.mockClear();
    h.bindings.set('task:pinned', { providerId: 'anthropic', accountId: 'second' });
    await expect(agent.startSession({ providerId: 'anthropic', sessionId: 'pinned' } as StartSessionOptions)).rejects.toBe(failure);
    expect(start).toHaveBeenCalledTimes(1);
  });
  it('moves a task off an exhausted bound account before sending, and only when another account can take it', async () => {
    h.pools.anthropic!.accounts = [{ ...account('default'), limit: 4 }, { ...account('second'), limit: 4 }];
    const exhausted = new Set<string>();
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({ claudeUsage: { updatedAt: Date.now(),
      fiveHour: { utilization: [...exhausted].some(id => dir.endsWith(id)) ? 100 : 10, resetsAt: Date.now() / 1000 + 3600 },
      sevenDay: { utilization: 20, resetsAt: Date.now() / 1000 + 86400 }, scoped: [] } }));
    h.bindings.set('task:t', { providerId: 'anthropic', accountId: 'default' });
    const row = { status: 'active', providerId: 'anthropic', agentKind: 'cc', model: 'claude-sonnet', sdkSessionId: 'native-a' };
    let running = false;
    const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => { assertCurrent(); });
    const deps = { readSession: async () => row, isRunning: () => running, rebuild };
    const freshOwner = async () => { h.owner += '-fresh'; await refreshSubscriptionPool('anthropic', true); };
    expect(await prepareSubscriptionAccountFailover('t', deps)).toBe(false);
    exhausted.add('default'); await freshOwner();
    running = true;
    expect(await prepareSubscriptionAccountFailover('t', deps)).toBe(false);
    running = false;
    h.pools.anthropic!.accounts[0].paused = true;
    expect(await prepareSubscriptionAccountFailover('t', deps)).toBe(false);
    h.pools.anthropic!.accounts[0].paused = false;
    exhausted.add('second'); await freshOwner();
    expect(await canSwitchSubscriptionAccount('t', deps.readSession)).toBe(false);
    expect(await prepareSubscriptionAccountFailover('t', deps)).toBe(false);
    expect(rebuild).not.toHaveBeenCalled();
    exhausted.delete('second'); await freshOwner();
    expect(await canSwitchSubscriptionAccount('t', deps.readSession)).toBe(true);
    expect(await prepareSubscriptionAccountFailover('t', deps)).toBe(true);
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(h.bindings.get('task:t')).toMatchObject({ accountId: 'second' });
    expect((await readSubscriptionPool('anthropic')).accounts.map((a) => a.running)).toEqual([0, 1]);
    for (const other of [{ agentDeviceId: 'mac' }, { remoteHostId: 'ssh' }]) {
      expect(await prepareSubscriptionAccountFailover('t', { ...deps, readSession: async () => ({ ...row, ...other }) })).toBe(false);
    }
  });
  it('routes a new Pi child away from the parent’s limited account after two minutes', async () => {
    const model = 'chatgpt/gpt-6.1-sol';
    const primary = { agentKind: 'pi', providerId: 'openai', model, accountId: 'default' } as const;
    const backup = { agentKind: 'pi', providerId: 'backup', model } as const;
    const reserve = { ...backup, providerId: 'reserve' };
    const route: ModelGroupRoute = { id: 'pi-child', name: 'Auto', strategy: 'order', candidates: [primary, backup, reserve] };
    const selection = { type: 'route', id: route.id } as const;
    vi.doMock('../../localDb/sessionDispatchSnapshot.js', async importOriginal => ({
      ...await importOriginal<typeof import('../../localDb/sessionDispatchSnapshot.js')>(),
      getSessionRowSnapshot: async () => ({ ...primary, source: 'desktop' }),
    }));
    vi.doMock('../../model-groups/sessionBindings.js', async importOriginal => ({
      ...await importOriginal<typeof import('../../model-groups/sessionBindings.js')>(),
      readModelGroupSessionBinding: () => ({ pickedKey: modelGroupCandidateKey(primary), selection, at: Date.now() }),
    }));
    const view = (id: string) => ({
      id, name: id, source: 'user', connected: true, agents: ['pi'],
      routing: { pi: { enabled: true } }, models: { pi: [{ id: model, name: 'GPT' }] },
    }) as unknown as ProviderView;
    vi.doMock('../../model-groups/store.js', () => ({
      readModelGroupsConfigForSelected: () => ({ routes: [route] }), setModelGroupSourceCatalog: () => {},
    }));
    vi.doMock('../../maker-host/createDesktopProviderService.js', () => ({
      getDesktopProviderService: () => ({ listProviders: async () => route.candidates.map(candidate => view(candidate.providerId)) }),
    }));
    vi.doMock('../../cindy-brain/ghostModelPicker.js', () => ({
      getPluginModelPickerAgents: () => ['pi'], isPluginRouteHarnessInstalled: async () => true,
    }));
    vi.doMock('../../maker-ipc/pluginEnginesIpc.js', () => ({
      listPluginEngineViewsWithDetails: () => [], onPluginEnginesChanged: () => {},
    }));
    vi.doMock('../../maker-ipc/workerAgentLocations.js', () => ({ readWorkerAgentLocations: async () => ({ locations: [] }) }));
    vi.doMock('../../quota-overview/service.js', () => ({
      getQuotaOverviewService: () => ({ lease() {}, latest: () => null, fresh: async () => null }),
    }));
    vi.doMock('../../agent-island/service.js', () => ({ getAgentIslandService: () => null }));
    vi.doMock('../../device-link/providerShareGuest.js', () => ({
      onReceivedShareCatalogChanged: () => () => {},
      onProviderShareReceivedChanged: () => () => {},
    }));
    vi.doMock('../../provider-group/store.js', () => ({ readProviderGroup: () => null, onProviderGroupChanged: () => {} }));
    vi.doMock('../../goal-host/index.js', () => ({ getGoalController: () => null }));
    vi.doMock('../../plugin-engine-accounts/runtime.js', () => ({
      listPluginEnginePoolSources: () => null, onPluginEngineAccountsChanged: () => {},
      warmPluginEnginePoolAccounts: async () => {}, readSessionBoundPluginEngineAccount: () => undefined,
    }));
    vi.doMock('../../device-link/sharedTaskDispatch.js', () => ({ isSessionSharedTaskActive: () => false }));
    vi.doMock('../../remote-agent/controller/deviceCatalog.js', () => ({ readDeviceProviderCatalog: async () => ({ views: [] }) }));
    vi.doMock('../../remote-agent/controller/deviceCatalog.desktop.js', () => ({ readRemotePluginEngines: async () => [] }));
    vi.doMock('../../provider-group/runtime.js', () => ({}));
    vi.doMock('../../provider-group/bindings.desktop.js', () => ({ readProviderGroupBinding: () => null }));
    vi.doMock('../../device-link/remoteModelAccess.js', () => ({}));
    vi.doMock('../../usage/modelPricing.js', () => ({}));
    vi.doMock('../../usage/referenceModelPricing.js', () => ({}));
    vi.doMock('../../scheduler-host/billingHolds.js', () => ({}));
    const { resolver, desktopModelGroupRuntime, readModelGroupRecoveryOffer } = await import('../../model-groups/desktopResolver.js');
    const { createModelGroupSessionStart } = await import('../../model-groups/sessionStart.js');
    const { recordRouteSourceFailure, clearRouteSourceFailure, routeSourceCooldownUntil } = await import('../../model-groups/sourceCooldown.js');
    const start = createModelGroupSessionStart({
      resolve: resolver.resolve, commit: resolver.commit, bind: vi.fn(), writeNote: vi.fn(),
      t: key => key, locale: () => 'en', locationName: id => id, now: Date.now, createToken: randomUUID,
    });
    const prepare = () => start.prepare(route.id, { keptModelName: model, throwOnResolveError: true });
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const resetAtMs = now + 60 * 60_000;
    const rejection = JSON.stringify({ error: { code: 'insufficient_quota', resetAtMs } });
    const request = vi.fn();
    const pi = withSubscriptionAccounts({
      kind: 'pi',
      startSession: async ({ providerId }: StartSessionOptions) => ({
        id: 'native-fixture',
        send: async () => { request(providerId); },
        close: async () => {},
        async *events() {
          if (providerId === primary.providerId) {
            yield { type: 'error', source: 'pi', data: { message: rejection, errorStatus: 429, isTerminal: true } };
          }
        },
      }),
    } as unknown as BaseAgent);
    let handle: AgentSessionHandle | undefined;
    const message = { type: 'user', content: 'fixture request' } as const;
    try {
      await readSubscriptionPool('openai');
      expect((await prepare())?.route).toMatchObject(primary);
      handle = await pi.startSession({ providerId: primary.providerId, model, workingDir: '/fixture', sessionId: 'pi-parent' });
      await handle.send(message);
      for await (const event of handle.events()) {
        expect(event).toMatchObject({ type: 'error', data: { errorStatus: 429 } });
      }
      await handle.close();
      handle = undefined;
      const replacement = await readModelGroupRecoveryOffer('pi-parent', {
        current: primary, accountUnavailable: true, visited: new Set(),
        recordUnavailable: candidate => { recordRouteSourceFailure(h.owner, candidate, 'connection'); },
      });
      expect(replacement).toMatchObject(backup);
      expect(routeSourceCooldownUntil(h.owner, primary, Date.now())).toBe(now + 120_000);
      if (!replacement) throw new Error('Expected the parent to have a replacement source');
      handle = await pi.startSession({
        providerId: replacement.providerId, model: replacement.model, workingDir: '/fixture', sessionId: 'pi-parent',
      });
      await handle.send(message);
      clock.mockReturnValue(now + 120_000);
      expect(routeSourceCooldownUntil(h.owner, primary, Date.now())).toBeNull();
      expect(readSubscriptionPoolAccountCoolingScopes(primary.providerId, primary.accountId, Date.now())).toEqual({
        'model:gpt-6.1-sol': resetAtMs,
      });
      expect(isSubscriptionPoolAccountCooling(primary.providerId, primary.accountId, model)).toBe(true);
      expect((await prepare())?.route).toMatchObject(backup);
      expect(request.mock.calls).toEqual([[primary.providerId], [backup.providerId]]);
    } finally {
      await handle?.close();
      clearRouteSourceFailure(h.owner, primary);
      desktopModelGroupRuntime.dispose();
      clock.mockRestore();
    }
  }, 30_000);

  it.each([
    { prefix: 'HTTP 429: ', errorStatus: undefined },
    { prefix: '429: ', errorStatus: undefined },
    { prefix: 'cindy API error (429): ', errorStatus: undefined },
    { prefix: 'cindy API error (429): ', errorStatus: 429 },
    { prefix: '', errorStatus: 429 },
  ])('keeps the matching Pi subscription model limited with gateway prefix $prefix and status $errorStatus', async ({ prefix, errorStatus }) => {
    vi.useFakeTimers();
    const now = Date.now();
    const resetAt = now + 60 * 60_000;
    const model = 'chatgpt/gpt-6.1-sol';
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const lease = await acquireSubscriptionAccount('openai', model, []);
    try {
      expect(lease?.accountId).toBe('default');
      const message = `${prefix}{"error":{"code":"insufficient_quota","resetAtMs":${resetAt}}}`;
      expect(lease!.observeFailure({ message, errorStatus }, model, 'run')).toBe(true);
      expect(h.writeCooling).toHaveBeenCalledWith(expect.objectContaining({
        openai: { default: { 'model:gpt-6.1-sol': resetAt } },
      }));
      for (const minutes of [2, 31]) {
        vi.setSystemTime(now + minutes * 60_000);
        const next = await acquireSubscriptionAccount('openai', model, []);
        try {
          expect(next?.accountId).toBe('second');
        } finally {
          next?.release();
        }
      }
    } finally {
      lease?.release();
      vi.useRealTimers();
    }
  });

  it.each([
    { prefix: 'cindy API error (400): 429 ', errorStatus: undefined },
    { prefix: 'cindy API error (400): 429 ', errorStatus: 400 },
    { prefix: 'HTTP 402 (err 429): ', errorStatus: 402 },
    { prefix: 'HTTP 500 request 429: ', errorStatus: undefined },
    { prefix: 'HTTP 500 request 429: ', errorStatus: 500 },
    { prefix: 'model gpt-429 failed: ', errorStatus: undefined },
    { prefix: 'cindy API error (429): ', errorStatus: 402 },
    { prefix: '', errorStatus: undefined },
  ])('keeps the default cooldown when a quota rejection has no 429 status: $prefix (status $errorStatus)', async ({ prefix, errorStatus }) => {
    vi.useFakeTimers();
    const now = Date.now();
    const resetAt = now + 60 * 60_000;
    const model = 'chatgpt/gpt-6.1-sol';
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const lease = await acquireSubscriptionAccount('openai', model, []);
    try {
      expect(lease?.accountId).toBe('default');
      const message = `${prefix}{"error":{"code":"insufficient_quota","resetAtMs":${resetAt}}}`;
      expect(lease!.observeFailure({ message, errorStatus }, model, 'run')).toBe(true);
      lease?.release();
      const expectedCooling = errorStatus === 402
        ? {
            '': now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS,
            'model:__account_billing_limit__': now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS,
          }
        : { 'model:gpt-6.1-sol': now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS };
      expect(h.writeCooling).toHaveBeenCalledWith(expect.objectContaining({
        openai: { default: expectedCooling },
      }));
      vi.setSystemTime(now + 2 * 60_000);
      const during = await acquireSubscriptionAccount('openai', model, []);
      try {
        expect(during?.accountId).toBe('second');
      } finally {
        during?.release();
      }
      vi.setSystemTime(now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS + 1);
      const after = await acquireSubscriptionAccount('openai', model, []);
      try {
        expect(after?.accountId).toBe('default');
      } finally {
        after?.release();
      }
    } finally {
      lease?.release();
      vi.useRealTimers();
    }
  });

  it('switches a Pi task after its selected-account login rejection', async () => {
    const message = '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login';
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const model = 'chatgpt/gpt-6.1-sol';
    const lease = await acquireSubscriptionAccount('openai', model, []);
    expect(lease!.accountId).toBe('default');
    await lease!.bind(['task:pi-login', 'native:pi-old']);
    expect(lease!.observeFailure({ message, sdkError: message }, model, 'run')).toBe(true);
    lease!.release();
    expect(h.writeCooling).toHaveBeenCalledWith(expect.objectContaining({ openai: {
      default: { '': expect.any(Number) },
    } }));
    const row = { status: 'active', providerId: 'openai', agentKind: 'pi', model, sdkSessionId: 'pi-old' };
    const rebuild = vi.fn(async () => undefined);
    expect(await prepareSubscriptionAccountFailover('pi-login', { readSession: async () => row, isRunning: () => false, rebuild })).toBe(true);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(h.bindings.get('task:pi-login')).toMatchObject({ accountId: 'second' });
    expect(h.bindings.get('native:pi-old')).toMatchObject({ accountId: 'default' });
  });

  it('does not turn a request-time account read failure into a signed-out state', async () => {
    vi.useFakeTimers();
    let lease: Awaited<ReturnType<typeof acquireSubscriptionAccount>> = null;
    try {
      h.pools.openai = { strategy: 'order', accounts: [account('default')] };
      lease = await acquireSubscriptionAccount('openai', 'chatgpt/gpt-6.1-sol', []);
      h.read.mockRejectedValue(new Error('temporary CLI failure'));
      await vi.advanceTimersByTimeAsync(30_001);
      const failure = await lease!.account.readState().catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable');
      expect(lease!.observeFailure(failure, 'chatgpt/gpt-6.1-sol', 'run')).toBe(true);
      expect(h.writeCooling).not.toHaveBeenCalled();
    } finally {
      lease?.release();
      vi.useRealTimers();
    }
  });

  it.each(['pool', 'alias'] as const)('offers a hosted replacement only inside the original shared provider: %s', async route => {
    h.pools.anthropic!.accounts = [account('default'), account('second')];
    const a = 'anthropic-sub-aaaaaaaa';
    const b = 'anthropic-sub-bbbbbbbb';
    h.created[a] = { kind: 'anthropic', name: 'A', account: route === 'pool' ? 'default' : 'second' };
    h.created[b] = { kind: 'anthropic', name: 'B', account: route === 'pool' ? 'second' : 'default' };
    h.placement['anthropic:default'] = a;
    h.placement['anthropic:second'] = a;
    const model = 'claude-sonnet';
    const original = await acquireSubscriptionAccount(a, model, [], false, { accountId: 'default' });
    await original!.bind(['task:guest-a']);
    original!.observeFailure({ sdkError: 'rate_limit' }, model, 'run');
    original!.release();
    const published = route === 'pool' ? a : b;
    if (route === 'alias') h.bindings.set('task:guest-a', { providerId: 'anthropic', accountId: 'default', via: b });
    const view = await readSubscriptionSessionAccount('anthropic', {
      sessionId: 'guest-a', model, routeProviderId: published,
    }, { remote: true });
    expect(view).toMatchObject({ state: 'bound', account: { blocked: true, switchAvailable: true } });
    if (route === 'alias') expect(view).toHaveProperty('replacementProviderId', a);
    expect(await canSwitchHostedSubscriptionAccount(published, 'guest-a', model)).toBe(route === 'pool');
    h.pools.anthropic!.accounts[1].paused = true;
    expect(await canSwitchHostedSubscriptionAccount(a, 'guest-a', model)).toBe(false);
    expect(h.bindings.get('task:guest-a')?.accountId).toBe('default');
  });

  it('moves a task off an account that remembers a real failure for its model', async () => {
    h.pools.anthropic!.accounts = [{ ...account('default'), limit: 4 }, { ...account('second'), limit: 4 }];
    const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    expect(lease!.accountId).toBe('default');
    await lease!.bind(['task:cooled']);
    expect(lease!.observeFailure({ sdkError: 'rate_limit' }, 'claude-sonnet', 'run')).toBe(true);
    lease!.release();
    const row = { status: 'active', providerId: 'anthropic', agentKind: 'cc', model: 'claude-sonnet', sdkSessionId: 'native-c' };
    const rebuild = vi.fn(async () => undefined);
    expect(await prepareSubscriptionAccountFailover('cooled', { readSession: async () => row, isRunning: () => false, rebuild })).toBe(true);
    expect(h.bindings.get('task:cooled')).toMatchObject({ accountId: 'second' });
    h.bindings.set('task:other-model', { providerId: 'anthropic', accountId: 'default' });
    expect(await prepareSubscriptionAccountFailover('other-model', { readSession: async () => ({ ...row, model: 'claude-opus' }),
      isRunning: () => false, rebuild })).toBe(false);
  });
  it('starts a fresh native session of a bound task on another account when the bound one is blocked', async () => {
    h.pools.anthropic!.accounts = [{ ...account('default'), limit: 4 }, { ...account('second'), limit: 4 }];
    const model = 'claude-sonnet';
    const failed = await acquireSubscriptionAccount('anthropic', model, []);
    await failed!.bind(['task:moved', 'native:old']);
    failed!.observeFailure({ sdkError: 'rate_limit' }, model, 'run');
    failed!.release();
    expect(await readSubscriptionSessionAccount('anthropic', { sessionId: 'moved', model }))
      .toMatchObject({ state: 'bound', account: { number: 1, blocked: true, switchAvailable: true } });
    expect(await readSubscriptionSessionAccount('anthropic', { sessionId: 'moved' })).not.toHaveProperty('account.blocked');
    const start = vi.fn(async () => ({ id: 'native-new', events: async function* () {}, send: vi.fn(), close: vi.fn() }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
    await agent.startSession({ providerId: 'anthropic', sessionId: 'moved', model } as StartSessionOptions);
    expect((start.mock.calls[0] as unknown as [StartSessionOptions])[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/second');
    expect(h.bindings.get('task:moved')).toMatchObject({ accountId: 'second' });
    expect(h.bindings.get('native:old')).toMatchObject({ accountId: 'default' });
    const second = await acquireSubscriptionAccount('anthropic', model, ['task:moved']);
    second!.observeFailure({ sdkError: 'rate_limit' }, model, 'run');
    second!.release();
    h.bindings.set('task:stay', { providerId: 'anthropic', accountId: 'default' });
    await agent.startSession({ providerId: 'anthropic', sessionId: 'stay', model } as StartSessionOptions);
    expect((start.mock.calls[1] as unknown as [StartSessionOptions])[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/default');
  });
  it('never moves a Smart Routing account source to another pool account at start', async () => {
    h.pools.anthropic!.accounts = [{ ...account('default'), limit: 4 }, { ...account('second'), limit: 4 }];
    const model = 'claude-sonnet';
    const failed = await acquireSubscriptionAccount('anthropic', model, []);
    await failed!.bind(['task:routed']);
    failed!.observeFailure({ sdkError: 'rate_limit' }, model, 'run');
    failed!.release();
    const start = vi.fn(async () => ({ id: 'native-new', events: async function* () {}, send: vi.fn(), close: vi.fn() }) as unknown as AgentSessionHandle);
    const routedAccount = vi.fn(async (sessionId: string, providerId: string) =>
      sessionId === 'routed' && providerId === 'anthropic' ? 'default' : undefined);
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent,
      { getState: vi.fn(), routedAccount } as never);
    await agent.startSession({ providerId: 'anthropic', sessionId: 'routed', model } as StartSessionOptions).catch(() => undefined);
    expect(routedAccount).toHaveBeenCalledWith('routed', 'anthropic');
    expect(start.mock.calls.map(call => (call as unknown as [StartSessionOptions])[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir))
      .not.toContain('anthropic/second');
    expect(h.bindings.get('task:routed')).toMatchObject({ accountId: 'default' });
  });
  it('hands a remote task off an account its computer reports blocked, only when that computer can continue', async () => {
    const row = { status: 'active', providerId: 'anthropic', agentKind: 'cc', model: 'claude-sonnet',
      sdkSessionId: 'remote-native', agentDeviceId: 'mac-mini' };
    const bound = (extra: object) => ({ ok: true, result: { providerId: 'anthropic', state: 'bound',
      account: { isDefault: true, number: 1, paused: false, status: 'ready', ...extra } } });
    h.remote.mockImplementation(async (_device, channel) => {
      if (channel !== 'maker:subscription-accounts') throw new Error('quota timeout');
      return bound({ blocked: true, switchAvailable: true });
    });
    expect(await needsSubscriptionAccountHandoff('t', row)).toBe(true);
    expect(h.remote.mock.calls[0][2]).toEqual([{ action: 'session', providerId: 'anthropic', routeProviderId: 'anthropic',
      nativeSessionId: 'remote-native', model: 'claude-sonnet' }]);
    h.remote.mockResolvedValueOnce(bound({ blocked: true, switchAvailable: false }));
    expect(await needsSubscriptionAccountHandoff('t', row)).toBe(false);
    for (const extra of [{}, { blocked: true }, { blocked: true, switchAvailable: 'true' }]) {
      h.remote.mockReset().mockResolvedValueOnce(bound(extra));
      expect(await needsSubscriptionAccountHandoff('t', row)).toBe(false);
      expect(h.remote).toHaveBeenCalledTimes(1);
    }
    h.remote.mockResolvedValueOnce(bound({ blocked: true, switchAvailable: true }));
    expect(await canSwitchSubscriptionAccount('t', async () => row, h.remote)).toBe(true);
    expect(await canSwitchSubscriptionAccount('t', async () => ({ ...row, agentDeviceId: 'share:someone' }), h.remote)).toBe(false);
    expect(h.remote).toHaveBeenCalledTimes(2);
    h.remote.mockImplementationOnce(async () => {
      h.owner += '-changed';
      return bound({ blocked: true, switchAvailable: true });
    });
    await expect(needsSubscriptionAccountHandoff('t', row)).rejects.toThrow('owner changed');
  });
  it('preserves a remote native session when every replacement account is full', async () => {
    const model = 'claude-sonnet';
    h.pools.anthropic!.accounts = [account('default'), { ...account('second'), limitSet: true }];
    const failed = await acquireSubscriptionAccount('anthropic', model, []);
    await failed!.bind(['task:remote-full', 'native:remote-full']);
    failed!.observeFailure({ sdkError: 'rate_limit' }, model, 'run');
    failed!.release();
    const competing = await acquireSubscriptionAccount('anthropic', model, ['task:competing']);
    const now = Date.now();
    h.usage.mockResolvedValue({ claudeUsage: { updatedAt: now,
      fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
      sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 }, scoped: [] } });
    h.remote.mockImplementation(async (_device, channel, args) => ({ ok: true,
      result: channel === 'maker:subscription-accounts'
        ? await readSubscriptionSessionAccount('anthropic', args[0] as { nativeSessionId: string; model: string })
        : { providerId: 'anthropic', model, available: true },
    }));
    const row = { status: 'active', providerId: 'anthropic', agentKind: 'cc', model,
      sdkSessionId: 'remote-full', agentDeviceId: 'other-computer' };
    expect(await needsSubscriptionAccountHandoff('remote-full', row)).toBe(false);
    expect(await canSwitchSubscriptionAccount('remote-full', async () => row, h.remote)).toBe(false);
    competing!.release();
    expect(await needsSubscriptionAccountHandoff('remote-full', row)).toBe(true);
    expect(h.bindings.get('native:remote-full')?.accountId).toBe('default');
    expect((await readSubscriptionPool('anthropic')).accounts.map(a => a.running)).toEqual([0, 0]);
  });
  it.each([0, 15_000])('bounds optional replacement admission after a %s ms bound-account read', async (accountDelay) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
    try {
      const model = 'claude-sonnet';
      const failed = await acquireSubscriptionAccount('anthropic', model, []);
      await failed!.bind(['task:slow-probe', 'native:slow-probe']);
      failed!.observeFailure({ sdkError: 'rate_limit' }, model, 'run');
      failed!.release();
      await vi.advanceTimersByTimeAsync(31_000);
      h.read.mockImplementation(async (_provider, directory) => {
        await new Promise(resolve => setTimeout(resolve, directory.endsWith('default') ? accountDelay : 20_000));
        if (directory.endsWith('default') && accountDelay) throw new Error('native status timed out');
        return { authenticated: true, identity: 'fixture@example.test' };
      });
      let view: unknown;
      const query = readSubscriptionSessionAccount('anthropic', { nativeSessionId: 'slow-probe', model })
        .then(result => { view = result; });
      await vi.advanceTimersByTimeAsync(Math.max(accountDelay, 2_000));
      expect(view).toMatchObject({ state: 'bound', account: { blocked: true, switchAvailable: false } });
      await vi.runAllTimersAsync();
      await query;
      expect(h.bindings.get('task:slow-probe')?.accountId).toBe('default');
      expect(h.bindings.get('native:slow-probe')?.accountId).toBe('default');
    } finally {
      await vi.runAllTimersAsync();
      vi.useRealTimers();
    }
  });
  it('classifies an unavailable pool as a stopped startup without calling the native agent', async () => {
    h.pools.anthropic!.disconnected = true;
    const start = vi.fn();
    const agent = withSubscriptionAccounts({
      kind: 'claude-code',
      startSession: start,
    } as unknown as BaseAgent);
    await expect(
      agent.startSession({ providerId: 'anthropic' } as StartSessionOptions),
    ).rejects.toBeInstanceOf(AgentStartupStoppedError);
    expect(start).not.toHaveBeenCalled();
  });
  it('forks and binds a secondary Claude profile without moving to the default account', async () => {
    h.bindings.set('native:source-second', { providerId: 'anthropic', accountId: 'second' });
    const fork = vi.fn(async (options: ForkSdkSessionOptions) => {
      expect(options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/second');
      return { newSdkSessionId: 'fork-second', uuidMap: new Map() };
    });
    const agent = withSubscriptionAccounts({
      kind: 'claude-code',
      forkSdkSession: fork,
    } as unknown as BaseAgent);
    await agent.forkSdkSession({
      providerId: 'anthropic',
      sourceSdkSessionId: 'source-second',
      upToMessageId: 'message-second',
      workingDir: '/work',
    });
    expect(fork).toHaveBeenCalledOnce();
    expect(h.bindings.get('native:fork-second')?.accountId).toBe('second');
  });
  it('merges direct Codex quota events by bucket without blocking pool credit admission for any engine', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    const window = (usedPercent: number) => ({
      usedPercent,
      windowMinutes: 300,
      resetsAt: Date.now() / 1000 + 7200,
    });
    h.usage.mockResolvedValue({
      codexUsage: {
        appServerBuckets: {
          codex: {
            limitId: 'codex',
            limitName: 'Codex',
            updatedAt: Date.now(),
            primary: window(10),
            secondary: null,
          },
          spark: {
            limitId: 'spark',
            limitName: 'special-model',
            updatedAt: Date.now(),
            primary: window(20),
            secondary: null,
          },
        },
        webSnapshot: null,
      },
    });
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    observeSubscriptionAccountUsage(lease!.account, { limitId: 'codex', primary: window(100) });
    const pooled = await readSubscriptionPoolUsage('openai');
    expect(pooled?.codexUsage?.appServerBuckets?.spark.primary?.usedPercent).toBe(20);
    expect(pooled?.codexUsage?.appServerBuckets?.codex.limitName).toBe('Codex');
    for (const kind of ['codex', 'pi', 'claude-code']) {
      expect(
        providerGroupMemberUsageState(pooled!, 'chatgpt/gpt-6', Date.now(), kind).limited,
      ).toBe(false);
      expect(
        providerGroupMemberUsageState(pooled!, 'chatgpt/special-model', Date.now(), kind).limited,
      ).toBe(false);
    }
    lease?.release();
    const next = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    expect(next?.account.configDir).toBe('openai/default');
    next?.release();
  });
  it('passes existing single-account sessions through unchanged until a pool is configured', async () => {
    h.pools = {};
    for (const [kind, providerId] of [
      ['claude-code', 'anthropic'],
      ['codex', 'openai'],
      ['claude-code', 'openai'],
      ['pi', 'openai'],
    ]) {
      const start = vi.fn(async () => ({ id: 'existing' }));
      const agent = withSubscriptionAccounts({ kind, startSession: start } as unknown as BaseAgent);
      const options = { providerId, sessionId: 'existing-task' } as StartSessionOptions;
      await agent.startSession(options);
      expect(start).toHaveBeenCalledExactlyOnceWith(options);
    }
    expect(h.read).not.toHaveBeenCalled();
    expect(h.legacyRead).not.toHaveBeenCalled();
    expect(h.login).not.toHaveBeenCalled();
    expect(h.pools).toEqual({});
  });
  it('keeps the authorized private Codex account after adding a second account fails, and then balances both after success', async () => {
    h.pools = {};
    h.shared = false;
    h.read.mockResolvedValue({ authenticated: false });
    h.login.mockRejectedValueOnce(new Error('login_cancelled'));
    const before = await readSubscriptionPool('openai');
    expect(before.configured).toBe(false);
    expect(before.accounts[0]).toMatchObject({
      status: 'ready',
      identity: 'original@example.com',
      directory: '/existing-cindy/codex-home',
    });
    await expect(
      runSubscriptionAccountCommand({
        action: 'add',
        providerId: 'openai',
        loginKey: 'cancelled-second',
      }),
    ).rejects.toThrow('login_cancelled');
    expect(h.pools.openai?.legacyCodexDefault).toBe(true);
    expect(h.placement).toEqual({});
    const after = await readSubscriptionPool('openai');
    expect(after.accounts.map((a) => a.status)).toEqual(['ready']);
    const original = await acquireSubscriptionAccount('openai', undefined, []);
    expect(original?.account.configDir).toBe('/existing-cindy/codex-home');
    original?.release();
    h.login.mockImplementation(async () => {
      h.read.mockResolvedValue({ authenticated: true, identity: 'second@example.com' });
    });
    await runSubscriptionAccountCommand({
      action: 'add',
      providerId: 'openai',
      loginKey: 'retry-second',
    });
    const addedId = h.pools.openai!.accounts[1].id;
    expect(h.placement[`openai:${addedId}`]).toBe('openai');
    await runSubscriptionAccountCommand({
      action: 'configure',
      providerId: 'openai',
      strategy: 'rotate',
    });
    const next = await acquireSubscriptionAccount('openai', undefined, []);
    expect(next?.account.configDir).toBe('openai/' + addedId);
    next?.release();
    expect(h.legacyLogin).not.toHaveBeenCalled();
    expect(h.legacyRead).toHaveBeenCalled();
  });
  it('shares OpenAI accounts across Codex, Claude Code and Pi, including secondary-only login', async () => {
    h.pools.openai = { strategy: 'rotate', accounts: [{ ...account('default'), limit: 2 }, account('second')] };
    const selected: string[] = [];
    const handles: AgentSessionHandle[] = [];
    for (const kind of ['codex', 'claude-code', 'pi']) {
      const sessionId = 'pool-' + kind;
      const wrapped = withSubscriptionAccounts({
        kind,
        startSession: async (options: StartSessionOptions) => {
          expect(getSessionSubscriptionAccount(sessionId)).toBe(
            options[NATIVE_SUBSCRIPTION_ACCOUNT],
          );
          selected.push(options[NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir);
          return {
            id: sessionId,
            close: async () => {},
            setModel: vi.fn(),
          } as unknown as AgentSessionHandle;
        },
      } as unknown as BaseAgent);
      handles.push(
        await wrapped.startSession({ providerId: 'openai', sessionId } as StartSessionOptions),
      );
    }
    expect(selected).toEqual(['openai/default', 'openai/second', 'openai/default']);
    expect(await handles[1].requiresModelSwitchRebuild?.('m', { providerId: 'xd' })).toBe(true);
    await Promise.all(handles.map((handle) => handle.close()));
    expect(getSessionSubscriptionAccount('pool-claude-code')).toBeUndefined();
    h.bound = false;
    h.owner = 'owner-a:' + ++generation;
    const secondary = await acquireSubscriptionAccount('openai', undefined, []);
    expect(secondary?.account.configDir).toBe('openai/second');
    secondary?.release();
  });
  it.each(['anthropic', 'openai'].flatMap(providerId =>
    [true, false].map(bound => ({ providerId: providerId as SubscriptionProvider, bound }))))('reconnects the signed-out $providerId default folder explicitly with binding=$bound', async ({ providerId, bound }) => {
    h.bound = bound;
    h.pools[providerId] = { strategy: 'expiring', accounts: [account('default')] };
    h.read.mockResolvedValue({ authenticated: false });
    h.login.mockImplementation(async () => {
      h.read.mockResolvedValue({ authenticated: true });
    });
    await runSubscriptionAccountCommand({
      action: 'connect',
      target: 'default',
      providerId,
      loginKey: 'reconnect-first',
    });
    expect(h.login).toHaveBeenCalledWith(providerId, `${providerId}/default`, expect.any(AbortSignal));
    expect(h.pools[providerId]!.accounts.map((a) => a.id)).toEqual(['default']);
  });
  it('only marks the selected account disconnected after a rejected bridge credential', async () => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    const selected = await acquireSubscriptionAccount('openai', undefined, []);
    selected!.account.invalidateAuth!('token_revoked', 'fixture-token');
    expect((await readSubscriptionPool('openai')).accounts.map((a) => a.status)).toEqual([
      'signed-out',
      'ready',
    ]);
    const next = await acquireSubscriptionAccount('openai', undefined, []);
    expect(next?.account.configDir).toBe('openai/second');
    selected?.release();
    next?.release();
  });
  it('reserves concurrent starts before another picker can select, and counts running turns until release', async () => {
    const [first, second] = await Promise.all([
      acquireSubscriptionAccount('anthropic', 'claude-sonnet', ['task:a']),
      acquireSubscriptionAccount('anthropic', 'claude-sonnet', ['task:b']),
    ]);
    expect(first!.account.configDir).not.toBe(second!.account.configDir);
    expect((await readSubscriptionPool('anthropic')).accounts.map((a) => a.running)).toEqual([
      1, 1,
    ]);
    first!.running(false);
    const third = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', ['task:c']);
    expect(third!.account.id).toBe(first!.account.id);
    first!.release();
    second!.release();
    third!.release();
    expect((await readSubscriptionPool('anthropic')).accounts.map((a) => a.running)).toEqual([
      0, 0,
    ]);
  });
  it('uses the group round and order policies and refuses new tasks once every account is full', async () => {
    h.pools.anthropic!.strategy = 'rotate';
    const a = await acquireSubscriptionAccount('anthropic', undefined, []);
    const b = await acquireSubscriptionAccount('anthropic', undefined, []);
    expect([a!.account.configDir, b!.account.configDir]).toEqual(['anthropic/default', 'anthropic/second']);
    await expect(acquireSubscriptionAccount('anthropic', undefined, [])).rejects.toThrow('[SUBSCRIPTION_ACCOUNTS_FULL]');
    await a!.bind(['task:pinned']);
    const pinned = await acquireSubscriptionAccount('anthropic', undefined, ['task:pinned']);
    expect(pinned!.account.configDir).toBe('anthropic/default');
    pinned!.release();
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'anthropic', accountId: 'second', limit: null });
    expect(h.pools.anthropic!.accounts[1]).toMatchObject({ limit: 4 });
    const extra = await acquireSubscriptionAccount('anthropic', undefined, []);
    expect(extra!.account.configDir).toBe('anthropic/second');
    a!.release();
    b!.release();
    extra!.release();
    h.pools.anthropic!.strategy = 'order';
    const ordered = await acquireSubscriptionAccount('anthropic', undefined, []);
    expect(ordered!.account.configDir).toBe('anthropic/default');
    ordered!.release();
  });
  it.each(['anthropic', 'openai'] as const)('takes out, moves, merges and deletes %s providers by account', async kind => {
    h.pools[kind] = {
      strategy: 'order',
      accounts: ['default', 'second', 'third'].map(id => ({ ...account(id), limit: 4 })),
    };
    const ids = async (providerId: string) => (await readSubscriptionPool(providerId)).accounts.map(a => a.id);
    const pick = async (providerId: string) => {
      const lease = await acquireSubscriptionAccount(providerId, undefined, []);
      lease?.release();
      return lease?.account.configDir;
    };
    await runSubscriptionAccountCommand({ action: 'place', providerId: kind, accountId: 'third', target: null });
    const [created] = Object.keys(h.created);
    expect(created).toMatch(new RegExp(`^${kind}-sub-`));
    const copiedOverrides = kind === 'openai'
      ? [kind, created, { source: 'openai/gpt-image-2', target: `${created}/gpt-image-2` }]
      : [kind, created];
    expect(h.copyOverrides).toHaveBeenCalledWith(...copiedOverrides);
    expect(await ids(kind)).toEqual(['default', 'second']);
    expect(await pick(created!)).toBe(`${kind}/third`);
    const first = await acquireSubscriptionAccount(kind, undefined, ['task:switch']);
    await first!.bind(['task:switch']);
    first!.release();
    await expect(acquireSubscriptionAccount(created!, undefined, ['task:switch'])).rejects.toThrow('changed');
    const row = (providerId: string) => ({ providerId, agentKind: kind === 'anthropic' ? 'cc' : 'codex', sdkSessionId: 'switch-history' });
    expect(await needsSubscriptionAccountHandoff('switch', row(kind))).toBe(false);
    expect(await needsSubscriptionAccountHandoff('switch', row(created!))).toBe(true);
    expect(await needsSubscriptionAccountHandoff('switch', { ...row(created!), sdkSessionId: null })).toBe(false);
    h.pools[kind]!.accounts[0]!.paused = true;
    expect(await needsSubscriptionAccountHandoff('switch', { ...row(kind), sdkSessionId: null })).toBe(false);
    h.pools[kind]!.accounts[0]!.paused = false;
    expect((await readSubscriptionPool(kind, false, 'switch')).boundAccountId).toBe('default');
    expect((await readSubscriptionPool(created!, false, 'switch')).boundAccountId).toBeNull();
    const fresh = await acquireSubscriptionAccount(created!, undefined, ['task:switch'], false, { resuming: false });
    expect(fresh!.account.configDir).toBe(`${kind}/third`);
    fresh!.release();
    await runSubscriptionAccountCommand({ action: 'place', providerId: kind, accountId: 'second', target: created! });
    expect(await ids(kind)).toEqual(['default']);
    expect(await ids(created!)).toEqual(['second', 'third']);
    h.pools[kind]!.accounts[1]!.paused = true;
    expect(await pick(created!)).toBe(`${kind}/third`);
    expect(await pick(kind)).toBe(`${kind}/default`);
    await runSubscriptionAccountCommand({ action: 'merge', providerId: created!, target: kind });
    expect(await ids(kind)).toEqual(['default', 'second', 'third']);
    expect(await ids(created!)).toEqual([]);
    expect(hasConnectedSubscriptionPool(created!)).toBe(true);
    await runSubscriptionAccountCommand({ action: 'place', providerId: kind, accountId: 'third', target: null });
    expect(h.copyOverrides).toHaveBeenLastCalledWith(...copiedOverrides);
    await runSubscriptionAccountCommand({ action: 'remove-provider', providerId: created! });
    expect(h.pools[kind]!.accounts.map(a => a.id)).toEqual(['default', 'second']);
    expect(h.created).toEqual({});
    await expect(runSubscriptionAccountCommand({ action: 'remove-provider', providerId: kind })).rejects.toThrow();
    h.pools[kind]!.accounts = [{ ...account('second'), limit: 4 }, { ...account('fourth'), limit: 4 }];
    await runSubscriptionAccountCommand({ action: 'place', providerId: kind, accountId: 'fourth', target: null });
    const [other] = Object.keys(h.created);
    await expect(runSubscriptionAccountCommand({ action: 'merge', providerId: kind, target: other! }))
      .rejects.toThrow('built-in');
    expect(await ids(kind)).toEqual(['second']);
  });
  it('dispatches the saved teammate Claude provider only, including when its Max account is paused', async () => {
    const max = 'anthropic-sub-12345678';
    const alias = 'anthropic-sub-87654321';
    h.pools.anthropic = { strategy: 'order', accounts: [
      account('default'), { ...account('second'), paused: true }, account('third'),
    ] };
    h.created[max] = { kind: 'anthropic', name: 'Claude Max', account: 'third' };
    h.created[alias] = { kind: 'anthropic', name: 'Claude Max', account: 'second' };
    h.placement['anthropic:third'] = max;
    h.read.mockImplementation(async (_kind: string, directory: string) => ({
      authenticated: true, identity: directory.endsWith('default') ? 'team@example.test' : 'max@example.test',
    }));
    const calls: string[] = [];
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async (opts: StartSessionOptions) => {
      const directory = opts[NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir;
      return { id: opts.sessionId, send: async () => { calls.push(directory); }, close: async () => {} };
    } } as unknown as BaseAgent);
    const dispatch = async (providerId: string, sessionId: string) => {
      const handle = await agent.startSession({ model: 'claude-sonnet', providerId, sessionId } as StartSessionOptions);
      await handle.send({ type: 'user', content: 'fixture message' });
      await handle.close();
    };
    await dispatch('anthropic', 'team-first');
    await dispatch(max, 'max-first');
    await expect(dispatch(alias, 'paused-historical-alias')).rejects.toThrow();
    await runSubscriptionAccountCommand({ action: 'configure', providerId: max, accountId: 'third', paused: true });
    await expect(dispatch(max, 'max-blocked')).rejects.toThrow();
    await dispatch('anthropic', 'team-still-ready');
    expect(calls).toEqual(['anthropic/default', 'anthropic/third', 'anthropic/default']);
  });
  it.each([
    { kind: 'anthropic' as const, providerId: 'anthropic-sub-12345678' },
    { kind: 'openai' as const, providerId: 'openai-sub-12345678' },
    { kind: 'openai' as const, providerId: 'openai-old' },
  ])('keeps second-account history after merging $providerId', async ({ kind, providerId }) => {
    h.pools[kind] = { strategy: 'order', accounts: ['default', 'second', 'third'].map(account) };
    if (providerId.endsWith('-old')) h.pools[kind]!.legacyCodexAccounts = { [providerId]: 'second' };
    else h.created[providerId] = { kind, name: 'Multiple', account: 'second' };
    h.placement = { [`${kind}:second`]: providerId, [`${kind}:third`]: providerId };
    const lease = await acquireSubscriptionAccount(providerId, undefined, [], false, { accountId: 'third' });
    await lease!.bind(['task:merged-second', 'native:merged-second']);
    lease!.release();
    await runSubscriptionAccountCommand({ action: 'merge', providerId, target: kind });
    const start = vi.fn<(options: StartSessionOptions) => Promise<AgentSessionHandle>>(async () =>
      ({ id: 'resumed-second', close: async () => {} }) as unknown as AgentSessionHandle);
    const fork = vi.fn<(options: ForkSdkSessionOptions) => Promise<{ newSdkSessionId: string }>>(async () => ({ newSdkSessionId: 'forked-second' }));
    const agent = withSubscriptionAccounts({ kind: kind === 'openai' ? 'codex' : 'claude-code', startSession: start, forkSdkSession: fork } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId, sessionId: 'merged-second', resumeSessionId: 'merged-second' } as StartSessionOptions);
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(`${kind}/third`);
    if (kind === 'anthropic') {
      expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.contextProviderId).toBe(providerId);
    }
    await handle.close();
    await agent.forkSdkSession({ providerId, sourceSdkSessionId: 'merged-second' } as ForkSdkSessionOptions);
    expect(fork.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(`${kind}/third`);
    expect(h.bindings.get('native:forked-second')?.accountId).toBe('third');
    const query = { nativeSessionId: 'merged-second', model: kind === 'openai' ? 'gpt-6' : 'claude-sonnet',
      ...(providerId.endsWith('-old') ? { legacyProviderId: providerId } : { routeProviderId: providerId }) };
    expect(await readSubscriptionSessionAccount(kind, query, { remote: true, ownComputer: true }))
      .toMatchObject({ state: 'bound', account: { number: 3 } });
  });
  it.each(['anthropic', 'openai'] as const)('keeps a built-in %s task on its account after that account is split out', async kind => {
    h.pools[kind] = { strategy: 'order', accounts: ['default', 'second'].map(account) };
    h.read.mockImplementation(async (_kind: string, directory: string) =>
      ({ authenticated: !directory.endsWith('default'), identity: directory }));
    const model = kind === 'openai' ? 'gpt-6' : 'claude-sonnet';
    const lease = await acquireSubscriptionAccount(kind, model, [], false, { accountId: 'second' });
    await lease!.bind(['task:old-task', 'native:old-native']);
    lease!.release();
    const providerId = `${kind}-sub-12345678`;
    h.created[providerId] = { kind, name: 'Split', account: 'second' };
    h.placement[`${kind}:second`] = providerId;
    await refreshSubscriptionPool(kind, true);
    expect(hasConnectedSubscriptionPool(kind)).toBe(false);
    expect(hasConnectedSubscriptionPool(kind, { includeBoundAccounts: true })).toBe(true);
    expect(await readSubscriptionSessionAccount(kind, { sessionId: 'old-task', nativeSessionId: 'old-native', model }))
      .toMatchObject({ state: 'bound', account: { status: 'ready', paused: false, ownerProviderId: providerId } });
    expect(await readSubscriptionSessionAccount(kind, { sessionId: 'old-task', model }, { remote: true, ownComputer: true }))
      .not.toHaveProperty('account.ownerProviderId');
    const start = vi.fn<(options: StartSessionOptions) => Promise<AgentSessionHandle>>(async () =>
      ({ id: 'old-native', close: async () => {} }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: kind === 'openai' ? 'codex' : 'claude-code', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: kind, sessionId: 'old-task', resumeSessionId: 'old-native', model } as StartSessionOptions);
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(`${kind}/second`);
    expect(h.bindings.get('task:old-task')?.accountId).toBe('second');
    expect(h.bindings.get('native:old-native')?.accountId).toBe('second');
    await handle.close();
    delete h.placement[`${kind}:second`];
    expect(await readSubscriptionSessionAccount(kind, { sessionId: 'old-task', model }))
      .not.toHaveProperty('account.ownerProviderId');
  });
  it.each([true, false])('hands an explicitly reselected Codex task to the remaining account (task binding=%s)', async taskBound => {
    const sessionId = 'explicit-openai-reselection';
    const oldNative = 'old-codex-account-thread';
    const newNative = 'new-codex-account-thread';
    const model = 'gpt-6.1-sol';
    h.pools.openai = { strategy: 'order', accounts: ['second', 'third'].map(account) };
    h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: true, identity: directory }));
    h.usage.mockImplementation(async () => ({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: 10, windowMinutes: 300, resetsAt: Date.now() / 1000 + 3600 },
      secondary: null,
    } }, webSnapshot: null } }));
    const lease = await acquireSubscriptionAccount('openai', model, [], false, { accountId: 'second' });
    await lease!.bind([`native:${oldNative}`, ...(taskBound ? [`task:${sessionId}`] : [])]);
    lease!.release();
    await runSubscriptionAccountCommand({ action: 'place', providerId: 'openai', accountId: 'second', target: null });

    const row = { status: 'active', agentKind: 'codex', providerId: 'openai', model, sdkSessionId: oldNative as string | null } as SessionRowSnapshot;
    const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => {
      assertCurrent();
      row.sdkSessionId = null;
    });
    const prepare = () => prepareSubscriptionAccountForSend(sessionId, { readSession: async () => row, isRunning: () => false, rebuild });
    expect(await prepare()).toBe(false);
    const choice = captureCodexSourceReselection(sessionId, model, oldNative);
    expect(choice && recordCodexSourceReselection(sessionId, choice)).toBe(true);
    expect(await prepare()).toBe(true);

    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: newNative, close: async () => {} }))
      .mockRejectedValueOnce(new AgentStartupStoppedError(new Error('synthetic startup failure')));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
    const options = { providerId: 'openai', sessionId, model } as StartSessionOptions;
    await expect(agent.startSession({ ...options, resumeSessionId: oldNative })).rejects.toThrow('account changed');
    expect(start).not.toHaveBeenCalled();
    await expect(agent.startSession(options)).rejects.toThrow('synthetic startup failure');
    expect(readAccountBinding(`task:${sessionId}`, 'openai')?.accountId).toBe('second');
    expect(readAccountBinding(`native:${newNative}`, 'openai')).toBeUndefined();
    expect(await prepare()).toBe(true);
    expect(rebuild).toHaveBeenCalledOnce();

    const handle = await agent.startSession(options);
    try {
      expect(start.mock.calls.map(([call]) => [call[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir, call.resumeSessionId]))
        .toEqual([['openai/third', undefined], ['openai/third', undefined]]);
      expect(readAccountBinding(`task:${sessionId}`, 'openai')?.accountId).toBe('third');
      expect(readAccountBinding(`native:${newNative}`, 'openai')?.accountId).toBe('third');
      expect(readAccountBinding(`native:${oldNative}`, 'openai')?.accountId).toBe('second');
      expect(await prepare()).toBe(false);
    } finally {
      await handle.close();
    }
  });
  it.each([false, true])('retires an invalid cold Codex choice while preserving a concurrent pick (%s)', async concurrentPick => {
    const sessionId = 'cold-openai-reselection';
    const oldNative = 'original-codex-thread';
    const model = 'gpt-6.1-sol';
    const separateProvider = 'openai-sub-12345678';
    const original = { providerId: 'openai' as const, accountId: 'second' };
    h.pools.openai = { strategy: 'order', accounts: ['second', 'third'].map(account) };
    h.read.mockImplementation(async (_kind: string, directory: string) => ({ authenticated: true, identity: directory }));
    h.bindings.set(`task:${sessionId}`, original);
    h.bindings.set(`native:${oldNative}`, original);
    h.created[separateProvider] = { kind: 'openai', name: 'Separate', account: original.accountId };

    const database = new Database(':memory:');
    const client = { drizzle: drizzle(database, { schema: localDbSchema }) } as unknown as DbClient;
    const store = createSessionModelChoiceStore(() => client);
    setCurrentDbClient(client, h.owner);
    try {
      database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, pending_model_choice TEXT, scheduled_model_baseline TEXT)');
      const insertSession = database.prepare('INSERT INTO sessions (id, status) VALUES (?, ?)');
      insertSession.run(sessionId, 'active');
      const intent = {
        targetAgentKind: 'codex', targetAgentDeviceId: null, providerId: 'openai', model, sameAgentSelection: true,
      } as const;
      const staged = await store.write(sessionId, { kind: 'manual', intent: { ...intent, reselectBuiltinCodexSource: true } });
      await store.commit(sessionId, { expected: staged, binding: null, codexSourceReselection: {
        dataOwnerId: h.owner, model, accountId: original.accountId, accountProvider: separateProvider, nativeSessionId: oldNative,
      } });

      let replacement: string | null = null;
      if (concurrentPick) {
        insertSession.run('replacement', 'active');
        replacement = await store.write('replacement', { kind: 'manual', intent: { ...intent, model: 'gpt-6' } });
        const update = client.drizzle.update.bind(client.drizzle);
        vi.spyOn(client.drizzle, 'update').mockImplementationOnce(table => {
          database.prepare('UPDATE sessions SET pending_model_choice = ? WHERE id = ?').run(replacement, sessionId);
          return update(table);
        });
      }

      const row = { status: 'active', agentKind: 'codex', providerId: 'openai', model, sdkSessionId: oldNative } as SessionRowSnapshot;
      const rebuild = vi.fn(async () => {});
      const send = vi.fn(async () => {});
      const start = vi.fn(async (_options: StartSessionOptions) => ({ id: oldNative, send, close: async () => {} }));
      const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent);
      const resume = async () => {
        expect(await prepareSubscriptionAccountForSend(sessionId, {
          readSession: async () => row, isRunning: () => false, rebuild,
        })).toBe(false);
        const handle = await agent.startSession({ sessionId, providerId: 'openai', model, resumeSessionId: oldNative } as StartSessionOptions);
        try {
          await handle.send({ type: 'user', content: 'Ordinary continuation' });
        } finally {
          await handle.close();
        }
      };

      await resume();
      expect((await store.read(sessionId))?.raw ?? null).toBe(replacement);
      await runSubscriptionAccountCommand({ action: 'place', providerId: 'openai', accountId: original.accountId, target: null });
      expect(h.placement['openai:second']).toBe(separateProvider);
      await resume();
      expect(start.mock.calls.map(([options]) => [options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir, options.resumeSessionId]))
        .toEqual([['openai/second', oldNative], ['openai/second', oldNative]]);
      expect(send).toHaveBeenCalledTimes(2);
      expect(rebuild).not.toHaveBeenCalled();
      expect((await store.read(sessionId))?.raw ?? null).toBe(replacement);
      expect(readAccountBinding(`task:${sessionId}`, 'openai')).toEqual(original);
      expect(readAccountBinding(`native:${oldNative}`, 'openai')).toEqual(original);
    } finally {
      clearCurrentDbClient(client);
      database.close();
    }
  });
  it.each(['anthropic', 'openai'] as const)('hands off within a created %s provider after failure or pause', async kind => {
    const providerId = `${kind}-sub-12345678`;
    h.created[providerId] = { kind, name: 'Separate', account: 'second' };
    h.placement = { [`${kind}:second`]: providerId, [`${kind}:third`]: providerId };
    h.pools[kind] = { strategy: 'order', accounts: ['default', 'second', 'third'].map(id => ({ ...account(id), limit: 4 })) };
    const model = kind === 'openai' ? 'gpt-6' : 'claude-sonnet';
    const old = await acquireSubscriptionAccount(providerId, model, []);
    await old!.bind(['task:created', 'native:created-old']);
    expect(old!.observeFailure(new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login'), model, 'run')).toBe(true);
    old!.release();
    const row = { status: 'active', providerId, agentKind: kind === 'openai' ? 'codex' : 'cc', model, sdkSessionId: 'created-old',
      title: null, userSendAt: null, workingDir: null, workspaceKind: null };
    const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => { assertCurrent(); });
    const deps = { readSession: async () => row, isRunning: () => false, rebuild };
    expect(await canSwitchSubscriptionAccount('created', deps.readSession)).toBe(true);
    expect(await prepareSubscriptionAccountFailover('created', deps)).toBe(true);
    expect(h.bindings.get('task:created')?.accountId).toBe('third');
    expect(h.bindings.get('native:created-old')?.accountId).toBe('second');
    h.pools[kind]!.accounts.find(a => a.id === 'third')!.paused = true;
    h.owner += '-renewed';
    expect(await prepareSubscriptionAccountForSend('created', deps)).toBe(true);
    expect(h.bindings.get('task:created')?.accountId).toBe('second');
    expect(rebuild).toHaveBeenCalledTimes(2);
  });
  it('keeps the local subscription context separate from the native Codex route and guest grant', async () => {
    const providerId = 'openai-sub-12345678';
    h.created[providerId] = { kind: 'openai', name: 'Separate', account: 'second' };
    h.placement = { 'openai:second': providerId };
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const startSession = vi.fn(async (options: StartSessionOptions) => ({ id: options.sessionId, close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession } as unknown as BaseAgent);
    const handle = await agent.startSession({ sessionId: 'local-context', providerId, model: 'gpt-6' } as StartSessionOptions);
    try {
      const invoked = startSession.mock.calls[0]![0];
      expect(invoked.providerId).toBe('openai');
      const profile = invoked[NATIVE_SUBSCRIPTION_ACCOUNT];
      expect(profile?.configDir).toBe('openai/second');
      expect(profile?.sharedProviderId).toBeUndefined();
      expect(profile?.contextProviderId).toBe(providerId);
      expect(getSessionSubscriptionAccount('local-context')).toBe(profile);
    } finally {
      await handle.close();
    }
  });
  it.each(['anthropic', 'openai'] as const)('keeps shared %s starts within their original provider grant', async kind => {
    const providerId = `${kind}-sub-12345678`;
    h.created[providerId] = { kind, name: 'Separate', account: 'second' };
    h.placement = { [`${kind}:second`]: providerId };
    h.pools[kind] = { strategy: 'order', accounts: [account('default'), account('second')] };
    const start = vi.fn<(options: StartSessionOptions) => Promise<AgentSessionHandle>>(async () => ({ id: 'guest-native', close: async () => {} }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: kind === 'openai' ? 'codex' : 'claude-code', startSession: start } as unknown as BaseAgent);
    const guestProvider = { providerId, routeToken: 'fixture-route', modelIds: ['shared-model'] };
    const options = { sessionId: 'guest-task', providerId, model: 'shared-model',
      deviceHosted: { guest: true, guestProvider } } as unknown as StartSessionOptions;
    const handle = await agent.startSession(options);
    const invoked = start.mock.calls[0]![0];
    expect(invoked.deviceHosted?.guestProvider).toEqual({ ...guestProvider, providerId: invoked.providerId });
    expect(invoked[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(`${kind}/second`);
    expect(invoked[NATIVE_SUBSCRIPTION_ACCOUNT]?.sharedProviderId).toBe(kind === 'openai' ? providerId : undefined);
    expect(getSessionSubscriptionAccount('guest-task')).toBe(invoked[NATIVE_SUBSCRIPTION_ACCOUNT]);
    expect(options.deviceHosted?.guestProvider).toBe(guestProvider);
    expect(guestProvider.providerId).toBe(providerId);
    await handle.close();
    expect(getSessionSubscriptionAccount('guest-task')).toBeUndefined();
    start.mockClear();
    await expect(agent.startSession({ ...options, deviceHosted: { ...options.deviceHosted!,
      guestProvider: { ...guestProvider, providerId: 'unrelated' } } })).rejects.toThrow('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    expect(start).not.toHaveBeenCalled();
  });
  it.each([
    { kind: 'anthropic' as const, providerId: 'anthropic-sub-12345678' },
    { kind: 'openai' as const, providerId: 'openai-sub-12345678' },
    { kind: 'openai' as const, providerId: 'openai-old' },
  ])('hands off remote tasks within $providerId and requires a route-aware executor', async ({ kind, providerId }) => {
    h.pools[kind] = { strategy: 'order', accounts: ['default', 'second', 'third'].map(id => ({ ...account(id), limit: 4 })) };
    if (providerId.endsWith('-old')) h.pools[kind]!.legacyCodexAccounts = { [providerId]: 'second' };
    else h.created[providerId] = { kind, name: 'Separate', account: 'second' };
    h.placement = { [`${kind}:second`]: providerId, [`${kind}:third`]: providerId };
    const model = kind === 'openai' ? 'gpt-6' : 'claude-sonnet';
    const failed = await acquireSubscriptionAccount(providerId, model, []);
    await failed!.bind(['task:remote-created', 'native:remote-created-old']);
    failed!.observeFailure(new Error('[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] login expired'), model, 'run');
    failed!.release();
    const row = { status: 'active', providerId, agentKind: kind === 'openai' ? 'codex' : 'cc', model,
      sdkSessionId: 'remote-created-old' as string | null, agentDeviceId: 'other-computer' };
    const remote: NonNullable<Parameters<typeof probeSubscriptionAccountHandoff>[2]> = async (_device, _channel, args) => ({ ok: true,
      result: await readSubscriptionSessionAccount(kind, args[0] as Parameters<typeof readSubscriptionSessionAccount>[1],
        { remote: true, ownComputer: true }) });
    expect(await canSwitchSubscriptionAccount('remote-created', async () => row, remote)).toBe(true);
    const rebuild = vi.fn(async (_id: string, assertCurrent: () => void) => { assertCurrent(); row.sdkSessionId = null; });
    const moveRoute = vi.fn();
    expect(await prepareSubscriptionAccountFailover('remote-created', { readSession: async () => row,
      isRunning: () => false, rebuild, moveRoute, invokeRemote: remote })).toBe(true);
    expect(rebuild).toHaveBeenCalledOnce();
    expect(moveRoute).not.toHaveBeenCalled();
    const resumed = await acquireSubscriptionAccount(providerId, model, ['task:remote-created'], false, { resuming: false });
    expect(resumed?.accountId).toBe('third');
    resumed?.release();
    if (!providerId.endsWith('-old')) {
      row.sdkSessionId = 'remote-created-old';
      expect(await probeSubscriptionAccountHandoff('remote-created', row, async () => ({ ok: true, result: {
        providerId: kind, state: 'bound', account: { isDefault: false, number: 1, paused: false, status: 'limited',
          blocked: true, switchAvailable: true },
      } }))).toBe(false);
    }
  });
  it.each([
    { kind: 'anthropic' as const, providerId: 'anthropic-sub-12345678' },
    { kind: 'openai' as const, providerId: 'openai-sub-12345678' },
    { kind: 'openai' as const, providerId: 'openai-old' },
  ])('hands off remote history when the user selects $providerId', async ({ kind, providerId }) => {
    h.pools[kind] = { strategy: 'order', accounts: [account('default'), account('second')] };
    if (providerId.endsWith('-old')) h.pools[kind]!.legacyCodexAccounts = { [providerId]: 'second' };
    else h.created[providerId] = { kind, name: 'Separate', account: 'second' };
    h.placement[`${kind}:second`] = providerId;
    const model = kind === 'openai' ? 'gpt-6' : 'claude-sonnet';
    const original = await acquireSubscriptionAccount(kind, model, []);
    await original!.bind(['native:before-switch']);
    original!.release();
    const row = { providerId, agentKind: kind === 'openai' ? 'codex' : 'cc', model,
      sdkSessionId: 'before-switch', agentDeviceId: 'executor' };
    const remote: NonNullable<Parameters<typeof probeSubscriptionAccountHandoff>[2]> = async (_device, _channel, args) => ({ ok: true,
      result: await readSubscriptionSessionAccount(kind, args[0] as Parameters<typeof readSubscriptionSessionAccount>[1],
        { remote: true, ownComputer: true }) });
    expect(await probeSubscriptionAccountHandoff('switch', row, remote)).toBe(true);
    expect(await probeSubscriptionAccountHandoff('switch', { ...row, agentDeviceId: null })).toBe(true);
    h.routeAllowed.mockReturnValue(false);
    expect(await probeSubscriptionAccountHandoff('switch', row, remote)).toBe(false);
    expect(h.bindings.get('native:before-switch')?.accountId).toBe('default');
  });
  it('reports and replaces the second remote account of a legacy provider that owns multiple accounts', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('imported'), account('second')],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    h.placement = { 'openai:imported': 'openai-old', 'openai:second': 'openai-old' };
    h.bindings.set('native:second-legacy', { providerId: 'openai', accountId: 'second', via: 'openai-old' });
    const query = { nativeSessionId: 'second-legacy', legacyProviderId: 'openai-old', model: 'gpt-6' };
    const options = { remote: true, ownComputer: true };
    expect(await readSubscriptionSessionAccount('openai', query, options)).toMatchObject({ state: 'bound', account: { number: 2 } });
    h.pools.openai.accounts[1].paused = true;
    expect(await readSubscriptionSessionAccount('openai', query, options)).toMatchObject({
      state: 'bound', account: { number: 2, paused: true, switchAvailable: true },
    });
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai-old', accountId: 'imported', paused: true });
    expect(h.setLegacyPaused).not.toHaveBeenCalled();
  });
  it('rolls back cancelled additions and preserves placement when model settings cannot be copied', async () => {
    const providerId = 'anthropic-sub-12345678';
    h.created[providerId] = { kind: 'anthropic', name: 'Separate', account: 'second' };
    h.placement = { 'anthropic:second': providerId };
    h.login.mockRejectedValue(new Error('login_cancelled'));
    await expect(runSubscriptionAccountCommand({ action: 'add', providerId, loginKey: 'cancel' })).rejects.toThrow('login_cancelled');
    expect(h.pools.anthropic!.accounts.map(a => a.id)).toEqual(['default', 'second']);
    expect(h.placement).toEqual({ 'anthropic:second': providerId });
    h.pools.anthropic!.accounts.push(account('third'));
    h.copyOverrides.mockImplementation(() => { throw new Error('model settings unavailable'); });
    await expect(runSubscriptionAccountCommand({ action: 'place', providerId: 'anthropic', accountId: 'third', target: null }))
      .rejects.toThrow('model settings unavailable');
    expect(Object.keys(h.created)).toEqual([providerId]);
    expect(h.placement).toEqual({ 'anthropic:second': providerId });
  });
  it.each(['anthropic', 'openai'] as const)('applies saved order, concurrency and weight settings for %s', async providerId => {
    h.pools[providerId] = {
      strategy: 'expiring',
      accounts: [{ ...account('default'), limit: 4 }, { ...account('second'), limit: 4 }],
    };
    const leases: Array<NonNullable<Awaited<ReturnType<typeof acquireSubscriptionAccount>>>> = [];
    const acquire = async () => {
      const lease = (await acquireSubscriptionAccount(providerId, undefined, []))!;
      leases.push(lease);
      return lease;
    };
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
    try {
      const busy = await acquire();
      await runSubscriptionAccountCommand({ action: 'configure', providerId, strategy: 'order' });
      const ordered = await acquire();
      expect(ordered.account.configDir).toBe(`${providerId}/default`);
      ordered.release();
      await runSubscriptionAccountCommand({ action: 'configure', providerId, accountId: 'default', limit: 1 });
      const limited = await acquire();
      expect(limited.account.configDir).toBe(`${providerId}/second`);
      limited.release();
      busy.release();
      await runSubscriptionAccountCommand({ action: 'configure', providerId, strategy: 'weighted' });
      const equal = await acquire();
      expect(equal.account.configDir).toBe(`${providerId}/default`);
      equal.release();
      await runSubscriptionAccountCommand({ action: 'configure', providerId, accountId: 'second', weight: 100 });
      expect((await acquire()).account.configDir).toBe(`${providerId}/second`);
    } finally {
      random.mockRestore();
      for (const lease of leases) lease.release();
    }
  });
  it('refuses paused or removed native resumes instead of sending with disabled credentials', async () => {
    const original = await acquireSubscriptionAccount('anthropic', undefined, []);
    await original!.bind(['native:thread-a']);
    original!.release();
    h.pools.anthropic!.accounts[0].paused = true;
    await expect(acquireSubscriptionAccount('anthropic', undefined, ['native:thread-a'])).rejects.toThrow();
    const control = await acquireSubscriptionAccount('anthropic', undefined, ['native:thread-a'], true);
    expect(control!.account.id).toBe(original!.account.id);
    control!.release();
    h.pools.anthropic!.accounts.shift();
    await expect(
      acquireSubscriptionAccount('anthropic', undefined, ['native:thread-a']),
    ).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  });
  it('skips exhausted accounts with the same model-specific quota policy as provider groups', async () => {
    h.usage.mockImplementation(async (_provider: string, dir: string) =>
      dir.endsWith('default')
        ? {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 100, resetsAt: Date.now() / 1000 + 3600 },
              sevenDay: null,
              scoped: [],
            },
          }
        : {},
    );
    const selected = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    expect(selected!.account.configDir).toBe('anthropic/second');
    selected!.release();
  });
  it('does not silently fall back when the provider is disconnected', async () => {
    await disconnectSubscriptionPool('anthropic');
    await expect(acquireSubscriptionAccount('anthropic', undefined, [])).rejects.toThrow(
      'disconnected',
    );
  });
  it('fences late CLI results and leases at an owner boundary', async () => {
    let finish!: (value: unknown) => void;
    h.read.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    h.pools.anthropic!.accounts = [account('default')];
    const pending = acquireSubscriptionAccount('anthropic', undefined, []);
    h.owner = 'owner-b:1';
    finish({ authenticated: true });
    await expect(pending).rejects.toThrow('owner changed');
    expect(h.bindings.size).toBe(0);
  });
  it('reports usable pool quota to an outer group even when the default account is exhausted', async () => {
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: Date.now(),
        fiveHour: {
          utilization: dir.endsWith('default') ? 100 : 12,
          resetsAt: Date.now() / 1000 + 3600,
        },
        sevenDay: null,
        scoped: [],
      },
    }));
    expect((await readSubscriptionPoolUsage('anthropic'))?.claudeUsage?.fiveHour?.utilization).toBe(
      12,
    );
    expect((await readSubscriptionPool('anthropic')).accounts.map((a) => a.running)).toEqual([
      0, 0,
    ]);
  });
  it('reports remaining quota when the only healthy Claude account is full', async () => {
    h.usage.mockImplementation(async (...[, dir]: [string, string]) => ({ claudeUsage: {
      updatedAt: Date.now(), fiveHour: { utilization: dir.endsWith('default') ? 100 : 12,
        resetsAt: Date.now() / 1000 + 3600 }, sevenDay: null, scoped: [],
    } }));
    const busy = await acquireSubscriptionAccount('anthropic', undefined, ['task:busy']);
    try {
      expect(busy?.accountId).toBe('second');
      await expect(acquireSubscriptionAccount('anthropic', undefined, ['task:new'])).rejects.toThrow('SUBSCRIPTION_ACCOUNTS_FULL');
      expect((await readSubscriptionPoolUsage('anthropic'))?.claudeUsage?.fiveHour?.utilization).toBe(12);
    } finally { busy?.release(); }
  });
  it.each(['persisted', 'terminal', 'startup', 'current-week', 'missing-week', 'expired-week'] as const)('assigns a new same-model task to the healthy account: %s', async (failure) => {
    const now = Date.now();
    const fable = failure.endsWith('-week');
    const model = fable ? 'claude-fable-5-2' : 'claude-sonnet-5-5';
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({ claudeUsage: {
      updatedAt: now,
      fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
      sevenDay: failure === 'missing-week' ? null : {
        utilization: dir.endsWith('default') ? 100 : 20, resetsAt: now / 1000 + (failure === 'expired-week' ? -1 : 86400),
      },
      scoped: fable ? [{ modelDisplayName: 'Fable', modelId: model,
        utilization: dir.endsWith('default') ? 100 : 6, resetsAt: now / 1000 + 4 * 86400 }] : [],
    } }));
    h.bindings.set('native:old', { providerId: 'anthropic', accountId: 'default' });
    const config = normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, 'anthropic')!;
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [{ id: 'anthropic', name: 'Anthropic', connected: true,
        agents: ['claude-code'], auth: { method: 'oauth', native: 'claude' },
        models: { 'claude-code': [{ id: model, name: model, efforts: [], defaultEffort: null }] },
        routing: { 'claude-code': {} },
      } as unknown as ProviderView],
      localDeviceName: () => 'local', listDevices: async () => [], readDeviceProviders: async () => [],
      listReceivedShares: () => [], isMobilePlatform: () => false,
      readClaudeUsage: async () => (await readSubscriptionPoolUsage('anthropic'))?.claudeUsage ?? null,
      now: () => now,
    });
    const bindings = new Map<string, ProviderGroupBinding>();
    const router = createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => Object.fromEntries(bindings), isTurnRunning: () => false, now: () => now,
      readPoolModelAvailability: async () => readSubscriptionPoolModelAvailability('anthropic', model),
      readPoolScheduling: (member, requested, options) => readSubscriptionPoolScheduling(member.providerId, requested, options),
      coolingStore: { read: (): ProviderGroupPersistedCooling => fable
        ? { anthropic: { local: { 'claude:fable': now + 4 * 86400_000 } } } : failure === 'persisted'
        ? { anthropic: { local: { 'claude:sonnet': now + 1_800_000 } } } : {}, write: vi.fn() },
    });
    const row: ProviderGroupSessionRow = { agentKind: 'claude-code', model, providerId: 'anthropic',
      agentDeviceId: null, remoteHostId: null, sdkSessionId: null };
    const switchAgentLocation = vi.fn();
    const service = createProviderGroupService({ router, directory, readGroup: () => config,
      readBinding: (id) => bindings.get(id) ?? null,
      writeBinding: async (id, binding) => {
        if (binding) bindings.set(id, { providerId: binding.providerId, memberKey: binding.memberKey, at: now });
        else bindings.delete(id);
      },
      isReleased: () => false, markReleased: vi.fn(), readSessionRow: async (id) => ({ ...row, sdkSessionId: id === 'old' ? 'native:old' : null }),
      resolveImplicitProvider: async () => 'anthropic', persistRoute: vi.fn(), hasAssistantHistory: async () => false,
      isFailoverEligible: async () => true, leaseRecovery: () => ({}), isLeaseCurrent: () => true,
      rearmContinue: () => 2, cancelContinue: vi.fn(), switchAgentLocation, isTurnRunning: () => false, hasLiveSession: () => false,
      continueSession: async () => 'resumed', fallback: vi.fn(), readResetAt: () => null,
      now: () => now, sleep: async () => {}, log: { info: vi.fn(), warn: vi.fn() },
    });
    if (failure === 'startup' || failure === 'terminal') {
      bindings.set('old', { providerId: 'anthropic', memberKey: 'local', at: now });
      if (failure === 'terminal') await service.onTurnError('old', { sdkError: 'rate_limit' }, 1);
      else {
        const context = await service.assignBeforeStart({ sessionId: 'old', agentKind: 'claude-code', model });
        expect(context).not.toBeNull();
        await service.nextAfterStartFailure(context!, new Error("You've hit your usage limit"));
      }
      expect(router.coolingUntil('anthropic', 'local', model)).toBe(now + 1_800_000);
    }
    expect(await service.assignBeforeStart({ sessionId: 'new', agentKind: 'claude-code', model }))
      .toMatchObject({ member: { key: 'local' } });
    const next = await acquireSubscriptionAccount('anthropic', model, ['task:new']);
    expect(next?.account.configDir).toBe('anthropic/second');
    next?.release();
    await expect(acquireSubscriptionAccount('anthropic', model, ['native:old'])).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_LIMITED]');
    expect(h.bindings.get('native:old')?.accountId).toBe('default');
    expect(switchAgentLocation).not.toHaveBeenCalled();
  });

  it('recovers Fable across omitted, explicit, and model-group routes onto healthy B while preserving Opus and old A bindings', async () => {
    const now = Date.now();
    const fableModel = 'claude-fable-5-2';
    const opusModel = 'claude-opus-5-5';
    const coolUntil = now + 4 * 86_400_000;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: now,
        fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
        sevenDay: { utilization: dir.endsWith('default') ? 35 : 15, resetsAt: now / 1000 + 4 * 86400 },
        scoped: [
          {
            modelDisplayName: 'Fable',
            modelId: fableModel,
            utilization: dir.endsWith('default') ? 100 : 6,
            resetsAt: coolUntil / 1000,
          },
          {
            modelDisplayName: 'Opus',
            modelId: opusModel,
            utilization: dir.endsWith('default') ? 20 : 12,
            resetsAt: coolUntil / 1000,
          },
        ],
      },
    }));
    h.bindings.set('native:old-fable', { providerId: 'anthropic', accountId: 'default' });
    const config = normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, 'anthropic')!;

    for (const [entryLabel, entryProviderId] of [
      ['omitted', null],
      ['explicit-anthropic', 'anthropic'],
      ['model-group-anthropic', 'anthropic'],
    ] as const) {
      const coolingWrite = vi.fn();
      const directory = createProviderGroupDirectory({
        listLocalProviders: async () => [{
          id: 'anthropic',
          name: 'Anthropic',
          connected: true,
          agents: ['claude-code'],
          auth: { method: 'oauth', native: 'claude' },
          models: {
            'claude-code': [
              { id: fableModel, name: fableModel, efforts: [], defaultEffort: null },
              { id: opusModel, name: opusModel, efforts: [], defaultEffort: null },
            ],
          },
          routing: { 'claude-code': {} },
        } as unknown as ProviderView],
        localDeviceName: () => 'local',
        listDevices: async () => [],
        readDeviceProviders: async () => [],
        listReceivedShares: () => [],
        isMobilePlatform: () => false,
        readClaudeUsage: async () => (await readSubscriptionPoolUsage('anthropic'))?.claudeUsage ?? null,
        now: () => now,
      });
      const bindings = new Map<string, ProviderGroupBinding>();
      const router = createProviderGroupRouter({
        directory,
        readGroup: () => config,
        listBindings: () => Object.fromEntries(bindings),
        isTurnRunning: () => false,
        now: () => now,
        readPoolModelAvailability: async (_member, requested) => readSubscriptionPoolModelAvailability('anthropic', requested),
        readPoolScheduling: (member, requested, options) => readSubscriptionPoolScheduling(member.providerId, requested, options),
        coolingStore: {
          read: (): ProviderGroupPersistedCooling => ({ anthropic: { local: { 'claude:fable': coolUntil } } }),
          write: coolingWrite,
        },
      });
      const service = createProviderGroupService({
        router,
        directory,
        readGroup: () => config,
        readBinding: (id) => bindings.get(id) ?? null,
        writeBinding: async (id, binding) => {
          if (binding) bindings.set(id, { providerId: binding.providerId, memberKey: binding.memberKey, at: now });
          else bindings.delete(id);
        },
        isReleased: () => false,
        markReleased: vi.fn(),
        readSessionRow: async (id) => ({
          agentKind: 'claude-code',
          model: id.includes('opus') ? opusModel : fableModel,
          providerId: entryProviderId,
          agentDeviceId: null,
          remoteHostId: null,
          sdkSessionId: null,
        }),
        resolveImplicitProvider: async () => 'anthropic',
        persistRoute: vi.fn(),
        hasAssistantHistory: async () => false,
        isFailoverEligible: async () => true,
        leaseRecovery: () => ({}),
        isLeaseCurrent: () => true,
        rearmContinue: () => 2,
        cancelContinue: vi.fn(),
        switchAgentLocation: vi.fn(),
        isTurnRunning: () => false,
        hasLiveSession: () => false,
        continueSession: async () => 'resumed',
        fallback: vi.fn(),
        readResetAt: () => null,
        now: () => now,
        sleep: async () => {},
        log: { info: vi.fn(), warn: vi.fn() },
      });

      expect(await readSubscriptionPoolModelAvailability('anthropic', fableModel)).toBe(true);
      const preview = await router.pick({
        providerId: 'anthropic',
        agentKind: 'claude-code',
        model: fableModel,
        localTask: true,
        preview: true,
      });
      expect(preview).toMatchObject({ kind: 'member', member: { key: 'local' } });
      expect(coolingWrite).not.toHaveBeenCalled();

      const assigned = await service.assignBeforeStart({
        sessionId: `new-fable-${entryLabel}`,
        agentKind: 'claude-code',
        model: fableModel,
      });
      expect(assigned).toMatchObject({ groupProviderId: 'anthropic', member: { key: 'local' } });
      expect(router.coolingUntil('anthropic', 'local', fableModel)).toBeNull();
      const lease = await acquireSubscriptionAccount('anthropic', fableModel, [`task:new-fable-${entryLabel}`]);
      expect(lease?.account.configDir).toBe('anthropic/second');
      lease?.release();

      const opusAssigned = await service.assignBeforeStart({
        sessionId: `new-opus-${entryLabel}`,
        agentKind: 'claude-code',
        model: opusModel,
      });
      expect(opusAssigned).toMatchObject({ member: { key: 'local' } });
      const opusLease = await acquireSubscriptionAccount('anthropic', opusModel, [`task:new-opus-${entryLabel}`]);
      expect(opusLease).not.toBeNull();
      opusLease?.release();
      expect(h.bindings.get('native:old-fable')?.accountId).toBe('default');
    }
  });

  it('keeps Fable cooldown intact when both accounts are exhausted and emits cooling diagnostics when member cooling blocks routing', async () => {
    const now = Date.now();
    const fableModel = 'claude-fable-5-2';
    const opusModel = 'claude-opus-5-5';
    const coolUntil = Math.ceil(now / 1000) * 1000 + 4 * 86_400_000;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: now,
        fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
        sevenDay: { utilization: dir.endsWith('default') ? 35 : 15, resetsAt: now / 1000 + 4 * 86400 },
        scoped: [
          {
            modelDisplayName: 'Fable',
            modelId: fableModel,
            utilization: 100,
            resetsAt: coolUntil / 1000,
          },
          {
            modelDisplayName: 'Opus',
            modelId: opusModel,
            utilization: 15,
            resetsAt: coolUntil / 1000,
          },
        ],
      },
    }));
    const config = normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, 'anthropic')!;

    const buildWiring = (
      readUsage: Parameters<typeof createProviderGroupDirectory>[0]['readClaudeUsage'],
    ) => {
      const coolingWrite = vi.fn();
      const directory = createProviderGroupDirectory({
        listLocalProviders: async () => [{
          id: 'anthropic',
          name: 'Anthropic',
          connected: true,
          agents: ['claude-code'],
          auth: { method: 'oauth', native: 'claude' },
          models: {
            'claude-code': [
              { id: fableModel, name: fableModel, efforts: [], defaultEffort: null },
              { id: opusModel, name: opusModel, efforts: [], defaultEffort: null },
            ],
          },
          routing: { 'claude-code': {} },
        } as unknown as ProviderView],
        localDeviceName: () => 'local',
        listDevices: async () => [],
        readDeviceProviders: async () => [],
        listReceivedShares: () => [],
        isMobilePlatform: () => false,
        readClaudeUsage: readUsage,
        now: () => now,
      });
      const bindings = new Map<string, ProviderGroupBinding>();
      const router = createProviderGroupRouter({
        directory,
        readGroup: () => config,
        listBindings: () => Object.fromEntries(bindings),
        isTurnRunning: () => false,
        now: () => now,
        readPoolModelAvailability: async (_member, requested) => readSubscriptionPoolModelAvailability('anthropic', requested),
        readPoolScheduling: (member, requested, options) => readSubscriptionPoolScheduling(member.providerId, requested, options),
        coolingStore: {
          read: (): ProviderGroupPersistedCooling => ({ anthropic: { local: { 'claude:fable': coolUntil } } }),
          write: coolingWrite,
        },
      });
      const service = createProviderGroupService({
        router,
        directory,
        readGroup: () => config,
        readBinding: (id) => bindings.get(id) ?? null,
        writeBinding: async (id, binding) => {
          if (binding) bindings.set(id, { providerId: binding.providerId, memberKey: binding.memberKey, at: now });
          else bindings.delete(id);
        },
        isReleased: () => false,
        markReleased: vi.fn(),
        readSessionRow: async (id) => ({
          agentKind: 'claude-code',
          model: id.includes('opus') ? opusModel : fableModel,
          providerId: null,
          agentDeviceId: null,
          remoteHostId: null,
          sdkSessionId: null,
        }),
        resolveImplicitProvider: async () => 'anthropic',
        persistRoute: vi.fn(),
        hasAssistantHistory: async () => false,
        isFailoverEligible: async () => true,
        leaseRecovery: () => ({}),
        isLeaseCurrent: () => true,
        rearmContinue: () => 2,
        cancelContinue: vi.fn(),
        switchAgentLocation: vi.fn(),
        isTurnRunning: () => false,
        hasLiveSession: () => false,
        continueSession: async () => 'resumed',
        fallback: vi.fn(),
        readResetAt: () => null,
        now: () => now,
        sleep: async () => {},
        log: { info: vi.fn(), warn: vi.fn() },
      });
      return { router, service, coolingWrite };
    };

    expect(await readSubscriptionPoolModelAvailability('anthropic', fableModel)).toBe(false);
    const dual = buildWiring(async () => (await readSubscriptionPoolUsage('anthropic'))?.claudeUsage ?? null);
    const dualPick = await dual.router.pick({
      providerId: 'anthropic',
      agentKind: 'claude-code',
      model: fableModel,
      localTask: true,
    });
    expect(dualPick).toMatchObject({ kind: 'unavailable', usageLimit: { resetAtMs: coolUntil } });
    expect(dual.router.coolingUntil('anthropic', 'local', fableModel)).toBe(coolUntil);
    expect(dual.coolingWrite).not.toHaveBeenCalled();
    expect(
      await dual.service.assignBeforeStart({
        sessionId: 'opus-while-fable-dual-exhausted',
        agentKind: 'claude-code',
        model: opusModel,
      }),
    ).toMatchObject({ member: { key: 'local' } });

    const coolingOnly = buildWiring(async () => null);
    await expect(
      coolingOnly.service.assignBeforeStart({
        sessionId: 'fable-member-cooling-diagnostic',
        agentKind: 'claude-code',
        model: fableModel,
      }),
    ).rejects.toThrow(
      `[REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=${fableModel}\nresetAtMs=${coolUntil}`,
    );
    expect(coolingOnly.router.coolingUntil('anthropic', 'local', fableModel)).toBe(coolUntil);
    expect(coolingOnly.coolingWrite).not.toHaveBeenCalled();
  });
  it('continues a failed group task on another account of the same computer before giving up', async () => {
    const now = Date.now();
    const model = 'claude-sonnet-5-5';
    h.pools.anthropic!.accounts = [{ ...account('default'), limit: 4 }, { ...account('second'), limit: 4 }];
    h.usage.mockResolvedValue({ claudeUsage: { updatedAt: now, fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
      sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 }, scoped: [] } });
    const failed = await acquireSubscriptionAccount('anthropic', model, []);
    await failed!.bind(['task:old', 'native:old']);
    failed!.observeFailure({ sdkError: 'rate_limit' }, model, 'run');
    failed!.release();
    const config = normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, 'anthropic')!;
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [{ id: 'anthropic', name: 'Anthropic', connected: true,
        agents: ['claude-code'], auth: { method: 'oauth', native: 'claude' },
        models: { 'claude-code': [{ id: model, name: model, efforts: [], defaultEffort: null }] },
        routing: { 'claude-code': {} },
      } as unknown as ProviderView],
      localDeviceName: () => 'local', listDevices: async () => [], readDeviceProviders: async () => [],
      listReceivedShares: () => [], isMobilePlatform: () => false,
      readClaudeUsage: async () => (await readSubscriptionPoolUsage('anthropic'))?.claudeUsage ?? null,
      now: () => now,
    });
    const bindings = new Map<string, ProviderGroupBinding>([['old', { providerId: 'anthropic', memberKey: 'local', at: now }]]);
    const router = createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => Object.fromEntries(bindings), isTurnRunning: () => false, now: () => now,
      readPoolModelAvailability: async () => readSubscriptionPoolModelAvailability('anthropic', model),
      coolingStore: { read: (): ProviderGroupPersistedCooling => ({}), write: vi.fn() },
    });
    const taskRow = { status: 'active', providerId: 'anthropic', agentKind: 'cc', model, sdkSessionId: 'old',
      agentDeviceId: null, remoteHostId: null };
    const continueSession = vi.fn(async () => 'resumed' as const);
    const accountProbe = vi.fn((id: string) => readSubscriptionAccountSwitch(id, async () => taskRow));
    const arm = vi.fn(() => true);
    const waiting = new UsageLimitAutoResume({
      now: () => now, random: () => 0, setTimer: vi.fn(), clearTimer: vi.fn(),
      isEligible: async () => true, resolveResetAt: async () => now + 60_000,
      canSwitchAccount: async id => (await accountProbe(id)) !== null,
      arm, isCurrent: () => true, cancel: vi.fn(), continueSession, log: vi.fn(),
    });
    let fallbackRun: Promise<boolean> | undefined;
    const fallback = vi.fn((id: string, signals: Parameters<UsageLimitAutoResume['onTurnError']>[1], token: number,
      options?: { accountSwitchChecked?: true }) => { fallbackRun = waiting.onTurnError(id, signals, token, options); });
    const switchAgentLocation = vi.fn();
    const service = createProviderGroupService({ router, directory, readGroup: () => config,
      readBinding: (id) => bindings.get(id) ?? null,
      writeBinding: async (id, binding) => {
        if (binding) bindings.set(id, { providerId: binding.providerId, memberKey: binding.memberKey, at: now });
        else bindings.delete(id);
      },
      isReleased: () => false, markReleased: vi.fn(),
      readSessionRow: async () => ({ agentKind: 'claude-code', model, providerId: 'anthropic',
        agentDeviceId: null, remoteHostId: null, sdkSessionId: 'old' }),
      resolveImplicitProvider: async () => 'anthropic', persistRoute: vi.fn(), hasAssistantHistory: async () => true,
      isFailoverEligible: async () => true, leaseRecovery: () => ({}), isLeaseCurrent: () => true,
      rearmContinue: () => 2, cancelContinue: vi.fn(), switchAgentLocation, isTurnRunning: () => false, hasLiveSession: () => false,
      readAccountSwitch: accountProbe,
      continueSession, fallback, readResetAt: () => null,
      now: () => now, sleep: async () => {}, log: { info: vi.fn(), warn: vi.fn() },
    });
    await service.onTurnError('old', { sdkError: 'rate_limit' }, 1);
    expect(continueSession).toHaveBeenCalledTimes(1);
    expect((continueSession.mock.calls[0] as unknown[])[2]).not.toHaveProperty('agentSwitch');
    expect(switchAgentLocation).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(router.coolingUntil('anthropic', 'local', model)).toBeNull();
    const rebuild = vi.fn(async () => undefined);
    expect(await prepareSubscriptionAccountFailover('old', { readSession: async () => taskRow, isRunning: () => false, rebuild })).toBe(true);
    expect(h.bindings.get('task:old')).toMatchObject({ accountId: 'second' });
    h.bindings.set('task:old', { providerId: 'anthropic', accountId: 'default' });
    await service.onTurnError('old', { sdkError: 'rate_limit' }, 2);
    await fallbackRun;
    expect(continueSession).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(accountProbe).toHaveBeenCalledTimes(2);
    expect(arm).toHaveBeenCalledWith('old', 2, now + 60_000 + USAGE_LIMIT_RESUME_BUFFER_MS);
  });
  it.each([
    ['startup', 'exhausted'], ['terminal', 'unknown'], ['send', 'healthy'], ['structured-send', 'healthy'],
  ] as const)('does not reuse the failed account after %s with a %s backup', async (failure, backup) => {
    const model = 'claude-sonnet-5-5';
    const now = Date.now();
    h.pools.anthropic!.strategy = 'order';
    h.usage.mockImplementation(async (_provider: string, dir: string) =>
      dir.endsWith('second') && backup === 'unknown' ? {} : { claudeUsage: {
        updatedAt: now, fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
        sevenDay: { utilization: dir.endsWith('second') ? backup === 'exhausted' ? 100 : 40 : 20,
          resetsAt: now / 1000 + 86400 },
      } });
    const error = failure === 'structured-send'
      ? Object.assign(new Error('Request stopped'), { sdkError: 'rate_limit', usageResetAt: now + 3600_000 })
      : new AgentStartupStoppedError(new Error("You've hit your usage limit"));
    const sends: Array<string | undefined> = [];
    const start = vi.fn(async (opts: StartSessionOptions) => {
      const directory = opts[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir;
      if (failure === 'startup') throw error;
      return { id: directory === 'anthropic/default' ? 'failed-native' : 'fresh-native', close: async () => {},
        send: async () => {
          sends.push(directory);
          if (directory === 'anthropic/default' && (failure === 'send' || failure === 'structured-send')) throw error;
        },
        events: async function* () { yield { type: 'error', data: { sdkError: 'rate_limit' } }; },
      } as unknown as AgentSessionHandle;
    });
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
    const options: StartSessionOptions = { providerId: 'anthropic', model, sessionId: 'failed-task', workingDir: '/work',
      ...(failure === 'terminal' ? { deviceHosted: { workingDir: '/controller/work', extraDirs: [], writableDirs: [],
        platform: 'win32' as const, shell: 'powershell', isGitRepo: false, tunnelUrl: 'http://127.0.0.1:1',
        tunnelToken: 'unused-test-token', mcpServers: [] } } : {}) };
    if (failure === 'startup') await expect(agent.startSession(options)).rejects.toThrow('usage limit');
    else {
      const handle = await agent.startSession(options);
      if (failure === 'send' || failure === 'structured-send') await expect(handle.send({ type: 'user', content: 'hello' })).rejects.toBe(error);
      else for await (const _event of handle.events()) { }
      await handle.close();
      expect(h.bindings.get('native:failed-native')?.accountId).toBe('default');
      const pinned = await acquireSubscriptionAccount('anthropic', model, ['native:failed-native']);
      expect(pinned?.account.configDir).toBe('anthropic/default');
      pinned?.release();
    }
    expect(await readSubscriptionPoolModelAvailability('anthropic', model)).toBe(backup === 'healthy');
    if (backup === 'healthy') {
      const fresh = await acquireSubscriptionAccount('anthropic', model, ['task:new']);
      expect(fresh?.account.configDir).toBe('anthropic/second');
      fresh?.release();
      const readSession = async () => ({ status: 'active', providerId: 'anthropic', agentKind: 'claude-code', model, sdkSessionId: 'failed-native' });
      expect(await prepareSubscriptionAccountFailover('failed-task', { readSession, isRunning: () => false,
        rebuild: async () => {} })).toBe(true);
      const next = await agent.startSession(options);
      await next.send({ type: 'user', content: 'continue' });
      expect(sends).toEqual(['anthropic/default', 'anthropic/second']);
      await next.close();
    } else if (backup === 'exhausted') {
      await expect(acquireSubscriptionAccount('anthropic', model, ['task:new'])).rejects.toThrow('[SUBSCRIPTION_POOL_MODEL_LIMITED]');
    }
    expect(await readSubscriptionPoolModelAvailability('anthropic', 'claude-opus-5-5')).toBe(true);
  });

  it.each([60_000, null])('expires account failure evidence after %s ms and ignores stale-owner events', async (resetDelay) => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const sonnet = 'claude-sonnet-5-5';
      const opus = 'claude-opus-5-5';
      h.pools.anthropic!.accounts[1].paused = true;
      h.usage.mockImplementation(async () => ({ claudeUsage: { updatedAt: Date.now(),
        fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
        sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 },
      } }));
      let data: Record<string, unknown> = { sdkError: 'rate_limit', willRetry: true };
      const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async () => ({
        id: 'switching', close: async () => {}, setModel: async () => {},
        events: async function* () { yield { type: 'error', data }; },
      }) } as unknown as BaseAgent);
      const handle = await agent.startSession({ providerId: 'anthropic', model: sonnet } as StartSessionOptions);
      await handle.setModel!(opus);
      const consume = async () => { for await (const _event of handle.events()) { } };
      await consume();
      expect(await readSubscriptionPoolModelAvailability('anthropic', opus)).toBe(true);
      data = { sdkError: 'rate_limit', errorStatus: 529 };
      await consume();
      expect(await readSubscriptionPoolModelAvailability('anthropic', opus)).toBe(false);
      expect(await readSubscriptionPoolModelAvailability('anthropic', sonnet)).toBe(false);
      const later = now + 120_000;
      vi.setSystemTime(later);
      expect(await readSubscriptionPoolModelAvailability('anthropic', opus)).toBe(true);
      data = { sdkError: 'rate_limit', ...(resetDelay === null ? {} : { usageResetAt: later + resetDelay }) };
      await consume();
      expect(await readSubscriptionPoolModelAvailability('anthropic', opus)).toBe(false);
      expect(await readSubscriptionPoolModelAvailability('anthropic', sonnet)).toBe(true);
      const duration = resetDelay ?? 1_800_000;
      vi.setSystemTime(later + duration - 1);
      expect(await readSubscriptionPoolModelAvailability('anthropic', opus)).toBe(false);
      vi.setSystemTime(later + duration);
      expect(await readSubscriptionPoolModelAvailability('anthropic', opus)).toBe(true);
      h.owner += '-new';
      await consume();
      expect(await readSubscriptionPoolModelAvailability('anthropic', opus)).toBe(true);
      await handle.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares account failure evidence across native OpenAI model aliases', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: Date.now() / 1000 + 3600 },
      secondary: null,
    } }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '52768.87' } });
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async () => ({
      id: 'codex-failed', close: async () => {},
      events: async function* () { yield { type: 'error', data: { codexErrorInfo: 'usageLimitExceeded' } }; },
    }) } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'openai', model: 'gpt-6-astra' } as StartSessionOptions);
    for await (const _event of handle.events()) { }
    expect(readSubscriptionAccountBlocked('openai', 'default', 'gpt-6-astra')).toBe(true);
    await handle.close();
    const next = await acquireSubscriptionAccount('openai', 'chatgpt/gpt-6-astra', []);
    expect(next?.account.configDir).toBe('openai/second');
    next?.release();
    h.pools.openai!.accounts[1].paused = true;
    expect(await readSubscriptionPoolModelAvailability('openai', 'chatgpt/gpt-6-astra')).toBe(false);
    await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'default', loginKey: 'reconnect' });
    expect(await readSubscriptionPoolModelAvailability('openai', 'chatgpt/gpt-6-astra')).toBe(true);
  });

  it.each(['paused', 'removed', 'auth', 'unknown', 'exhausted', 'disconnected', 'single',
    'expired-model', 'other-model', 'overage'] as const)(
    'does not recover a member when the alternate account is %s', async (reason) => {
      const now = Date.now();
      h.usage.mockImplementation(async (_provider: string, dir: string) => reason === 'unknown' && dir.endsWith('second') ? {} : ({ claudeUsage: {
        updatedAt: now, fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
        sevenDay: dir.endsWith('second') ? null : { utilization: 100, resetsAt: now / 1000 + 86400 },
        scoped: [{ modelDisplayName: reason === 'other-model' ? 'Opus' : 'Sonnet',
          utilization: reason === 'exhausted' ? 100 : 6, resetsAt: now / 1000 + (reason === 'expired-model' ? -1 : 86400) }],
        usingOverage: reason === 'overage',
      } }));
      h.read.mockImplementation(async (_provider: string, dir: string) => {
        if (reason === 'paused') h.pools.anthropic!.accounts[1].paused = true;
        if (reason === 'removed') h.pools.anthropic!.accounts = h.pools.anthropic!.accounts.slice(0, 1);
        if (reason === 'disconnected') h.pools.anthropic!.disconnected = true;
        return { authenticated: !(reason === 'auth' && dir.endsWith('second')) };
      });
      if (reason === 'single') h.pools.anthropic!.accounts = [account('default')];
      expect(await readSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-5-5'))
        .toBe(reason === 'single' ? null : false);
    },
  );
  it('publishes usable model-specific Claude quota instead of the first account’s exhausted bucket', async () => {
    h.pools.anthropic!.strategy = 'order';
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: Date.now(),
        fiveHour: { utilization: 10, resetsAt: Date.now() / 1000 + 3600 },
        sevenDay: null,
        scoped: [
          {
            modelId: 'claude-sonnet',
            modelDisplayName: 'Sonnet',
            utilization: dir.endsWith('default') ? 100 : 20,
            resetsAt: Date.now() / 1000 + 3600,
          },
        ],
      },
    }));
    const quota = await readSubscriptionPoolUsage('anthropic');
    expect(quota?.claudeUsage?.scoped?.[0]?.utilization).toBe(20);
  });
  it('publishes and resolves the earliest reset across an exhausted Claude pool', async () => {
    h.pools.anthropic!.strategy = 'order';
    const now = Date.now();
    const soonSec = Math.round(now / 1000) + 2220;
    const laterSec = Math.round(now / 1000) + 302400;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: dir.endsWith('default')
        ? {
            updatedAt: now,
            fiveHour: { utilization: 20, resetsAt: now / 1000 + 3600 },
            sevenDay: { utilization: 30, resetsAt: laterSec },
            scoped: [
              { modelId: 'claude-fable', modelDisplayName: 'Fable', utilization: 100, resetsAt: laterSec },
            ],
          }
        : {
            updatedAt: now,
            fiveHour: { utilization: 100, resetsAt: soonSec },
            sevenDay: { utilization: 25, resetsAt: laterSec },
            scoped: [
              { modelId: 'claude-fable', modelDisplayName: 'Fable', utilization: 40, resetsAt: laterSec },
            ],
          },
    }));
    const quota = await readSubscriptionPoolUsage('anthropic');
    expect(quota?.claudeUsage?.scoped?.[0]).toMatchObject({
      modelId: 'claude-fable',
      utilization: 100,
      resetsAt: soonSec,
    });
    const resetAt = await readSubscriptionPoolResetAt('anthropic', {
      providerId: 'anthropic',
      agentKind: 'cc',
      modelId: 'claude-fable-5-2',
    });
    expect(resetAt).toBe(soonSec * 1000);
  });
  it('returns null from readSubscriptionPoolResetAt when another account in the pool is still available', async () => {
    h.pools.anthropic!.strategy = 'order';
    const now = Date.now();
    const laterSec = Math.round(now / 1000) + 302400;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: now,
        fiveHour: { utilization: 20, resetsAt: now / 1000 + 3600 },
        sevenDay: null,
        scoped: [
          {
            modelId: 'claude-fable',
            modelDisplayName: 'Fable',
            utilization: dir.endsWith('default') ? 100 : 15,
            resetsAt: laterSec,
          },
        ],
      },
    }));
    const resetAt = await readSubscriptionPoolResetAt('anthropic', {
      providerId: 'anthropic',
      agentKind: 'cc',
      modelId: 'claude-fable-5-2',
    });
    expect(resetAt).toBeNull();
  });
  it.each(['already available', 'during refresh', 'later'] as const)(
    'schedules a local Codex wait from the latest admitted pool member: %s', async timing => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const start = Math.floor(Date.now() / 1000) * 1000;
        vi.setSystemTime(start);
        const later = start + 3 * 86_400_000;
        const soon = start + 37 * 60_000;
        const row = { status: 'active', providerId: 'openai', agentKind: 'codex' as const, model: 'gpt-6', sdkSessionId: 'thread' };
        h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
        h.bindings.set('task:limited', { providerId: 'openai', accountId: 'default' });
        h.usage.mockImplementation(async (_provider: string, dir: string) => {
          const bound = dir.endsWith('default');
          const available = !bound && (timing === 'already available' || (timing === 'during refresh' && Date.now() >= start + 500));
          return { codexUsage: { appServerBuckets: { codex: {
            limitId: 'codex', updatedAt: Date.now(),
            primary: { usedPercent: available ? 10 : 100, windowMinutes: 10080, resetsAt: (bound ? later : soon) / 1000 },
            secondary: null,
          } }, webSnapshot: null } };
        });
        const route = { ...row, sessionId: 'limited', modelId: row.model, agentDeviceId: null, remoteHostId: null };
        await readSubscriptionPoolResetAt('openai', route);
        const canSwitchAccount = vi.fn((id: string) => canSwitchSubscriptionAccount(id, async () => row));
        const saveWait = vi.fn(async () => true);
        const continueSession = vi.fn(async () => 'resumed' as const);
        const setTimer = vi.fn((_fn: () => void, _delay: number) => 1);
        const guard = new UsageLimitAutoResume({
          now: Date.now, random: () => 0, setTimer, clearTimer() {}, isEligible: async () => true,
          canSwitchAccount, saveWait, continueSession, arm: () => true, isCurrent: () => true, cancel() {}, log() {},
          resolveResetAt: (_id, signals) => resolveSessionUsageReset(route, signals, {
            now: Date.now, scopeKey: () => h.owner, localFamilyOf: () => 'codex',
            readRemoteProviders: vi.fn(), readRemoteLimit: vi.fn(), readLocalLimit: vi.fn(), unavailable: vi.fn(),
            readPoolReset: async (keys, _family, onAvailable) => {
              vi.setSystemTime(start + 1000);
              return readSubscriptionPoolResetAt('openai', keys, { fresh: true, onAvailable });
            },
          }),
        });
        expect(await guard.onTurnError('limited', { codexErrorInfo: 'usageLimitExceeded', usageResetAt: later }, 1)).toBe(true);
        const delay = timing === 'later' ? soon + USAGE_LIMIT_RESUME_BUFFER_MS - Date.now() : USAGE_LIMIT_ACCOUNT_SWITCH_DELAY_MS;
        expect(setTimer).toHaveBeenCalledExactlyOnceWith(expect.any(Function), delay);
        expect(canSwitchAccount).toHaveBeenCalledTimes(timing === 'during refresh' ? 2 : 1);
        expect(saveWait).toHaveBeenCalledExactlyOnceWith('limited', 1, Date.now() + delay, 0, false, ...(timing === 'later' ? [] : [true]));
        expect(h.bindings.get('task:limited')?.accountId).toBe('default');
        const fire = setTimer.mock.calls[0][0];
        fire();
        fire();
        await Promise.resolve();
        expect(continueSession).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('resolves the earliest OpenAI pool reset from native Codex buckets for Pi sessions too', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const nowSec = Math.round(Date.now() / 1000);
    const soonSec = nowSec + 2220;
    const laterSec = nowSec + 259200;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      codexUsage: {
        appServerBuckets: {
          codex: {
            limitId: 'codex',
            limitName: 'codex',
            updatedAt: Date.now(),
            primary: { usedPercent: 100, windowMinutes: 300, resetsAt: dir.endsWith('default') ? laterSec : soonSec },
            secondary: null,
          },
        },
        webSnapshot: null,
      },
    }));
    for (const agentKind of ['codex', 'pi']) {
      const resetAt = await readSubscriptionPoolResetAt('openai', {
        providerId: 'openai',
        agentKind,
        modelId: 'chatgpt/gpt-6-astra',
      });
      expect(resetAt).toBe(soonSec * 1000);
    }
  });
  it('uses native Codex quota for ChatGPT bridge models and aggregates each model bucket separately', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockImplementation(async (_provider: string, dir: string) => {
      const bucket = (limitId: string, usedPercent: number) => ({
        limitId,
        limitName: limitId,
        updatedAt: Date.now(),
        primary: { usedPercent, windowMinutes: 300, resetsAt: Date.now() / 1000 + 7200 },
        secondary: null,
      });
      return {
        codexUsage: {
          appServerBuckets: {
            codex: bucket('codex', dir.endsWith('default') ? 100 : 15),
            special: bucket('special', dir.endsWith('default') ? 5 : 100),
          },
          webSnapshot: null,
        },
      };
    });
    const chosen = await acquireSubscriptionAccount('openai', 'chatgpt/gpt-6-astra', []);
    expect(chosen?.account.configDir).toBe('openai/second');
    try {
      await expect(acquireSubscriptionAccount('openai', 'chatgpt/gpt-6-astra', ['task:new'])).rejects.toThrow(SUBSCRIPTION_ACCOUNTS_FULL_ERROR);
      const quota = (await readSubscriptionPoolUsage('openai'))?.codexUsage?.appServerBuckets;
      expect(quota?.codex.primary?.usedPercent).toBe(15);
      expect(quota?.special.primary?.usedPercent).toBe(5);
    } finally { chosen?.release(); }
  });
  it.each([false, true])('skips initially paused Codex quota reads (all paused: %s)', async allPaused => {
    h.pools.openai = { strategy: 'order', accounts: [
      { ...account('first'), paused: allPaused },
      { ...account('second'), paused: true },
    ] };
    const bucket = {
      limitId: 'codex',
      limitName: 'codex',
      updatedAt: Date.now(),
      primary: { usedPercent: 20, windowMinutes: 300, resetsAt: Math.round(Date.now() / 1000) + 7200 },
      secondary: null,
    };
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: null } });

    const quota = await readSubscriptionPoolUsage('openai');

    const expectedReads = allPaused ? [] : [['openai', 'openai/first']];
    expect(h.read.mock.calls).toEqual(expectedReads);
    expect(h.usage.mock.calls).toEqual(expectedReads);
    expect(quota).toEqual(allPaused ? null : {
      codexUsage: { appServerBuckets: { codex: bucket }, webSnapshot: bucket, nativeAccountPool: true },
    });
  });
  it.each(['aggregate', 'shared'] as const)('rechecks paused accounts after pending %s quota reads', async kind => {
    let finish!: (value: object) => void;
    const pending = new Promise<object>(resolve => { finish = resolve; });
    h.usage.mockReturnValue(pending);
    const read = kind === 'aggregate' ? readSubscriptionPoolUsage : readSubscriptionPoolAccountUsages;
    const result = read('anthropic');
    await vi.waitFor(() => expect(h.usage).toHaveBeenCalled());
    h.pools.anthropic = { ...h.pools.anthropic!, accounts: h.pools.anthropic!.accounts.map(a => ({ ...a, paused: true })) };
    finish({ claudeUsage: { updatedAt: Date.now(), fiveHour: { utilization: 10, resetsAt: Date.now() / 1000 + 3600 } } });
    expect(await result).toEqual(kind === 'aggregate' ? null : []);
  });

  it('omits a moved account from sharing after its pending quota read completes', async () => {
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    let finish!: (value: object) => void;
    const pending = new Promise<object>(resolve => { finish = resolve; });
    h.usage.mockImplementation(() => { started(); return pending; });
    const result = readSubscriptionPoolAccountUsages('anthropic');
    await reading;
    h.placement['anthropic:second'] = 'anthropic-sub-12345678';
    finish({ claudeUsage: { updatedAt: Date.now(), fiveHour: { utilization: 10, resetsAt: Date.now() / 1000 + 3600 } } });
    expect((await result)?.map(a => a.usage?.claudeUsage?.fiveHour?.utilization)).toEqual([10]);
  });

  it('reports every usage window per account and lists only assignable accounts for sharing', async () => {
    h.pools.anthropic!.accounts.push({ ...account('paused'), paused: true }, account('signed-out'));
    h.read.mockImplementation(async (_provider: string, dir: string) => ({
      authenticated: !dir.endsWith('signed-out'),
      identity: dir,
    }));
    const window = (utilization: number) => ({ utilization, resetsAt: Date.now() / 1000 + 3600 });
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: Date.now(),
        fiveHour: window(dir.endsWith('default') ? 2 : 30),
        sevenDay: window(dir.endsWith('default') ? 86 : 40),
        scoped: [{ modelId: 'claude-fable', modelDisplayName: 'Fable', ...window(16) }],
      },
    }));
    const view = await readSubscriptionPool('anthropic');
    expect(view.accounts.map((a) => a.usage?.claude?.sevenDay?.utilization)).toEqual([
      86,
      40,
      40,
      undefined,
    ]);
    expect(view.accounts[1].usage?.claude).toMatchObject({
      fiveHour: { utilization: 30 },
      scoped: [{ modelDisplayName: 'Fable', utilization: 16 }],
    });
    const shared = await readSubscriptionPoolAccountUsages('anthropic');
    expect(shared?.map(a => a.usage?.claudeUsage?.sevenDay?.utilization)).toEqual([86, 40]);
    expect(JSON.stringify(shared)).not.toContain('anthropic/');
    h.pools.anthropic!.disconnected = true;
    expect(await readSubscriptionPoolAccountUsages('anthropic')).toBeUndefined();
    expect((await readSubscriptionPool('anthropic')).accounts.every((a) => !a.usage)).toBe(true);
  });

  it('resolves the pinned serving account and authoritative kind for merged created providers', async () => {
    const providerId = 'anthropic-sub-a1b2c3d4';
    h.created[providerId] = { kind: 'anthropic', name: 'Claude · Ultra', account: 'second' };
    h.placement['anthropic:second'] = 'anthropic';
    const resetsAt = Date.now() / 1000 + 3600;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: Date.now(),
        fiveHour: { utilization: dir.endsWith('second') ? 35 : 5, resetsAt },
        sevenDay: { utilization: dir.endsWith('second') ? 60 : 10, resetsAt },
      },
    }));
    h.read.mockImplementation(async (_provider: string, dir: string) => ({
      authenticated: true, identity: dir, plan: 'team', planTier: dir.endsWith('second') ? 'max_5x' : 'pro', planDisplayName: 'Team',
    }));
    const shared = await readSubscriptionPoolAccountUsages(providerId);
    expect(shared).toEqual([
      expect.objectContaining({
        kind: 'anthropic',
        account: { plan: 'team', planTier: 'max_5x', planDisplayName: 'Team', planType: undefined },
        usage: expect.objectContaining({
          claudeUsage: expect.objectContaining({
            fiveHour: expect.objectContaining({ utilization: 35 }),
            sevenDay: expect.objectContaining({ utilization: 60 }),
          }),
        }),
      }),
    ]);
    h.pools.anthropic!.accounts = h.pools.anthropic!.accounts.map(a => a.id === 'second' ? { ...a, paused: true } : a);
    expect(await readSubscriptionPoolAccountUsages(providerId)).toEqual([]);
    h.pools.anthropic!.accounts = h.pools.anthropic!.accounts.map(a => ({ ...a, paused: false }));
    h.pools.anthropic!.disconnected = true;
    expect(await readSubscriptionPoolAccountUsages(providerId)).toEqual([]);
  });

  it('reads task-scoped and created-provider subscription usage for reset lookups', async () => {
    const providerId = 'anthropic-sub-a1b2c3d4';
    h.created[providerId] = { kind: 'anthropic', name: 'Claude · Ultra', account: 'second' };
    h.placement['anthropic:second'] = providerId;
    const resetsAt = Date.now() / 1000 + 7200;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: Date.now(),
        fiveHour: { utilization: dir.endsWith('second') ? 100 : 12, resetsAt },
      },
    }));
    h.bindings.set('task:task-1', { providerId: 'anthropic', accountId: 'second' });
    h.bindings.set('native:sdk-1', { providerId: 'anthropic', accountId: 'second' });

    const taskUsage = await readSubscriptionTaskUsage('anthropic', {
      sessionId: 'task-1',
      nativeSessionId: 'sdk-1',
      providerId,
    });
    expect(taskUsage?.claudeUsage?.fiveHour?.utilization).toBe(100);

    const withSession = await readLegacySubscriptionQuota(
      readLegacySubscriptionPoolUsage,
      'maker:usage:claude-subscription',
      [providerId, true, { subscriptionSessionId: 'sdk-1' }],
      readSubscriptionSessionUsage,
    );
    expect(withSession).toMatchObject({ providerId, fiveHour: { utilization: 100 } });

    const firstTurn = await readLegacySubscriptionQuota(
      readLegacySubscriptionPoolUsage,
      'maker:usage:claude-subscription',
      [providerId, true, 'default-subscription-account'],
      readSubscriptionSessionUsage,
    );
    expect(firstTurn).toMatchObject({ providerId, fiveHour: { utilization: 100 } });

    const unbound = await readLegacySubscriptionQuota(
      readLegacySubscriptionPoolUsage,
      'maker:usage:claude-subscription',
      [providerId, true, { subscriptionSessionId: 'unknown-sdk' }],
      readSubscriptionSessionUsage,
    );
    expect(unbound).toBeNull();

    h.pools.anthropic!.accounts = h.pools.anthropic!.accounts.filter(a => a.id !== 'second');
    expect(await readSubscriptionTaskUsage('anthropic', { sessionId: 'task-1', providerId })).toBeNull();
  });

  it('exempts a bound API-key member of a mixed pool from the route reserve', async () => {
    h.apiMembers = [{ ...account('key-fixture'), connectionId: 'openai-key-fixture', providerId: 'openai' }];
    h.bindings.set('task:bound-key', { providerId: 'openai', accountId: 'key-fixture' });
    await expect(readBoundSubscriptionBelowReserve('openai', 'bound-key', 'gpt-5', 10)).resolves.toBe(false);
    await expect(readBoundSubscriptionBelowReserve('openai', 'unbound', 'gpt-5', 10)).resolves.toBeUndefined();
  });

  it('reads the bound account window against the reserve with an inclusive boundary and task-before-native binding', async () => {
    const resetsAt = Date.now() / 1000 + 7200;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: { updatedAt: Date.now(), fiveHour: { utilization: dir.endsWith('second') ? 90 : 10, resetsAt } },
    }));
    h.bindings.set('task:task-1', { providerId: 'anthropic', accountId: 'second' });
    h.bindings.set('native:sdk-1', { providerId: 'anthropic', accountId: 'default' });
    await expect(readBoundSubscriptionBelowReserve('anthropic', 'task-1', 'claude-sonnet-5', 10, 'sdk-1')).resolves.toBe(true);
    await expect(readBoundSubscriptionBelowReserve('anthropic', 'task-1', 'claude-sonnet-5', 9, 'sdk-1')).resolves.toBe(false);
    await expect(readBoundSubscriptionBelowReserve('anthropic', 'other', 'claude-sonnet-5', 9, 'sdk-1')).resolves.toBe(false);
    await expect(readBoundSubscriptionBelowReserve('anthropic', 'other', 'claude-sonnet-5', 10)).resolves.toBeUndefined();
  });

  describe('Claude reserve on this computer', () => {
    const model = 'claude-sonnet-5';
    const hour = 3600;
    let now: number;
    let used: Record<string, number | null>;
    let clock: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      now = 1_800_000_000_000;
      used = { default: 20, second: 20 };
      clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      h.usage.mockImplementation(async (_provider: string, dir: string) => {
        const utilization = used[dir.endsWith('second') ? 'second' : 'default'];
        if (utilization === null) throw new Error('usage endpoint unavailable');
        return { claudeUsage: { updatedAt: now, fiveHour: null, sevenDay: { utilization, resetsAt: now / 1000 + 24 * hour }, scoped: [] } };
      });
    });
    afterEach(() => { clock.mockRestore(); vi.restoreAllMocks(); });

    it('separates a readable balance, a reached reserve and an unreadable quota', async () => {
      await expect(readSubscriptionAccountReserveHold('anthropic', 'default', model, 5)).resolves.toBeNull();
      used.second = 95;
      await expect(readSubscriptionAccountReserveHold('anthropic', 'second', model, 5)).resolves.toBe('belowReserve');
      used.default = null;
      now += 5 * 60_000;
      await expect(readSubscriptionAccountReserveHold('anthropic', 'default', model, 5)).resolves.toBeNull();
      now += 11 * 60_000;
      await expect(readSubscriptionAccountReserveHold('anthropic', 'default', model, 5)).resolves.toBe('quotaUnreadable');
      await expect(readSubscriptionAccountReserveHold('anthropic', 'default', model, 0)).resolves.toBeNull();
    });

    it('allows an account whose successful reading reports no quota windows', async () => {
      h.usage.mockImplementation(async () => ({ claudeUsage: { updatedAt: now, fiveHour: null, sevenDay: null, scoped: [] } }));
      await expect(readSubscriptionAccountReserveHold('anthropic', 'default', model, 5)).resolves.toBeNull();
    });

    it('does not repeat a failed quota read until its retry time', async () => {
      used.default = null;
      await expect(readSubscriptionAccountReserveHold('anthropic', 'default', model, 5)).resolves.toBe('quotaUnreadable');
      const calls = h.usage.mock.calls.length;
      now += 31_000;
      await expect(readSubscriptionAccountReserveHold('anthropic', 'default', model, 5)).resolves.toBe('quotaUnreadable');
      expect(h.usage).toHaveBeenCalledTimes(calls);
    });

    it('reports an unreadable bound account as held for remote callers', async () => {
      used.second = null;
      h.bindings.set('task:hosted', { providerId: 'anthropic', accountId: 'second' });
      await expect(readBoundSubscriptionReserveHold('anthropic', 'hosted', model, 5)).resolves.toBe('quotaUnreadable');
      await expect(readBoundSubscriptionBelowReserve('anthropic', 'hosted', model, 5)).resolves.toBe(true);
      await expect(readBoundSubscriptionBelowReserve('anthropic', 'unbound', model, 5)).resolves.toBeUndefined();
    });

    it('starts on an account with a readable balance and explains when none is readable', async () => {
      used.default = null;
      const lease = await acquireSubscriptionAccount('anthropic', model, [], false, { reservePercent: 5 });
      expect(lease?.accountId).toBe('second');
      lease?.release();
      used.second = null;
      now += 11 * 60_000;
      await expect(acquireSubscriptionAccount('anthropic', model, [], false, { reservePercent: 5 }))
        .rejects.toThrow('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["quotaUnreadable"]}');
      const unlimited = await acquireSubscriptionAccount('anthropic', model, [], false);
      expect(unlimited).not.toBeNull();
      unlimited?.release();
    });

    it.each(['pooled', 'single login'] as const)('checks a directly selected Claude task before every message (%s)', async mode => {
      if (mode === 'pooled') h.pools.anthropic = { strategy: 'order', accounts: [account('default')] };
      else delete h.pools.anthropic;
      let reserve: number | undefined = 5;
      vi.spyOn(modelGroupBindings, 'readModelGroupReserveForDispatch').mockImplementation(async () => reserve);
      const send = vi.fn(async () => {});
      const compactSession = vi.fn(async () => {});
      const startSession = vi.fn(async () => ({ id: 'direct', send, compactSession, close: async () => {} }));
      const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession } as unknown as BaseAgent, {
        getState: async () => ({ authenticated: true, authSource: 'oauth' }),
      });
      const options = { sessionId: 'direct-task', providerId: 'anthropic', model } as StartSessionOptions;
      const handle = await agent.startSession(options);
      await handle.send({ type: 'user', content: 'first' });
      expect(send).toHaveBeenCalledTimes(1);

      used.default = 96;
      now += 4 * 60_000;
      await expect(handle.send({ type: 'user', content: 'blocked' })).rejects.toThrow(/belowReserve/);
      await expect(handle.compactSession!()).rejects.toThrow(/belowReserve/);
      await expect(agent.startSession({ ...options, sessionId: 'direct-task-2' })).rejects.toThrow(/belowReserve/);

      used.default = null;
      now += 11 * 60_000;
      await expect(handle.send({ type: 'user', content: 'unreadable' })).rejects.toThrow(/quotaUnreadable/);
      expect(send).toHaveBeenCalledTimes(1);
      expect(compactSession).not.toHaveBeenCalled();
      expect(startSession).toHaveBeenCalledTimes(1);

      reserve = undefined;
      await handle.send({ type: 'user', content: 'no reserve' });
      expect(send).toHaveBeenCalledTimes(2);
      await handle.close();
    });
  });

  describe('ChatGPT reserve on this computer', () => {
    const model = 'gpt-6';
    let now: number;
    let used: Record<string, number | null>;
    let clock: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      now = 1_800_000_000_000;
      used = { default: 20, second: 20 };
      clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      h.usage.mockImplementation(async (_provider: string, dir: string) => {
        const usedPercent = used[dir.endsWith('second') ? 'second' : 'default'];
        if (usedPercent === null) throw new Error('usage endpoint unavailable');
        return { codexUsage: { webSnapshot: null, appServerBuckets: { codex: { limitId: 'codex', updatedAt: now,
          primary: { usedPercent, windowMinutes: 10_080, resetsAt: now / 1000 + 86_400 }, secondary: null } } } };
      });
    });
    afterEach(() => { clock.mockRestore(); vi.restoreAllMocks(); });

    it('separates a readable balance, a reached reserve and an unreadable quota', async () => {
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 5)).resolves.toBeNull();
      used.second = 95;
      await expect(readSubscriptionAccountReserveHold('openai', 'second', model, 5)).resolves.toBe('belowReserve');
      used.default = null;
      now += 5 * 60_000;
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 5)).resolves.toBeNull();
      now += 11 * 60_000;
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 5)).resolves.toBe('quotaUnreadable');
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 0)).resolves.toBeNull();
    });

    it('reads once more before holding a message and recovers when that read succeeds', async () => {
      const read = h.usage.getMockImplementation()!;
      h.usage.mockImplementationOnce(async () => { throw new Error('usage endpoint unavailable'); });
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 5)).resolves.toBeNull();
      expect(h.usage).toHaveBeenCalledTimes(2);
      h.usage.mockImplementation(read);
    });

    it.each([
      ['the next reading refreshes it', 'belowReserve'], ['it stays out of date', 'quotaUnreadable'],
    ] as const)('does not let the shared limit stand in for an old limit of the chosen model when %s', async (_name, expected) => {
      let reads = 0;
      h.usage.mockImplementation(async () => {
        const window = (usedPercent: number) => ({ usedPercent, windowMinutes: 10_080, resetsAt: now / 1000 + 86_400 });
        const fresh = ++reads > 1 && expected === 'belowReserve';
        return { codexUsage: { webSnapshot: null, appServerBuckets: {
          codex: { limitId: 'codex', updatedAt: now, primary: window(20), secondary: null },
          own: { limitId: 'own', limitName: model, updatedAt: fresh ? now : now - 11 * 60_000, primary: window(97), secondary: null },
        } } };
      });
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 5)).resolves.toBe(expected);
      expect(reads).toBe(2);
    });

    it('allows an account whose successful reading reports no quota windows', async () => {
      h.usage.mockImplementation(async () => ({ codexUsage: null }));
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 5)).resolves.toBeNull();
    });

    it.each(['signed-out state', 'read failure'] as const)('never holds a login that uses an API key (%s)', async mode => {
      for (const read of [h.read, h.legacyRead]) {
        if (mode === 'read failure') read.mockRejectedValue(new Error('codex_auth_mode_apikey'));
        else read.mockResolvedValue({ authenticated: false, errorReason: 'codex_auth_mode_apikey' });
      }
      await expect(readSubscriptionAccountReserveHold('openai', 'default', model, 5)).resolves.toBeNull();
      await expect(readLegacySubscriptionBelowReserve('openai', model, 5)).resolves.toBeUndefined();
    });

    it.each([
      ['reached its reserve', 96, /belowReserve/], ['has an unreadable quota', null, /quotaUnreadable/],
    ] as const)('restarts a task whose account %s on another subscription, never on the paid API key', async (_name, level, reason) => {
      h.apiMembers = [{ ...account('key-fixture'), connectionId: 'openai-key-fixture', providerId: 'openai' }];
      h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
      h.bindings.set('task:restart', { providerId: 'openai', accountId: 'default' });
      const start = () => acquireSubscriptionAccount('openai', model, ['task:restart'], false, {
        resuming: false, includeApiKeys: true, agent: 'codex', reservePercent: 5,
      });
      used = { default: level, second: 20 };
      const lease = await start();
      expect(lease?.accountId).toBe('second');
      lease?.release();

      used = { default: level, second: level };
      now += 11 * 60_000;
      await expect(start()).rejects.toThrow(reason);
    });

    it('never holds a pay-as-you-go API-key member', async () => {
      h.apiMembers = [{ ...account('key-fixture'), connectionId: 'openai-key-fixture', providerId: 'openai' }];
      await expect(readSubscriptionAccountReserveHold('openai', 'key-fixture', model, 5)).resolves.toBeNull();
      expect(h.usage).not.toHaveBeenCalled();
    });

    it.each(['pooled', 'single login'] as const)('checks a directly selected ChatGPT task before every message (%s)', async mode => {
      if (mode === 'pooled') h.pools.openai = { strategy: 'order', accounts: [account('default')] };
      else delete h.pools.openai;
      let reserve: number | undefined = 5;
      vi.spyOn(modelGroupBindings, 'readModelGroupReserveForDispatch').mockImplementation(async () => reserve);
      const send = vi.fn(async () => {});
      const compactSession = vi.fn(async () => {});
      const startSession = vi.fn(async () => ({ id: 'direct', send, compactSession, close: async () => {} }));
      const agent = withSubscriptionAccounts({ kind: 'codex', startSession } as unknown as BaseAgent, {
        getState: async () => ({ authenticated: true, authSource: 'oauth' }),
      });
      const options = { sessionId: 'direct-task', providerId: 'openai', model } as StartSessionOptions;
      const handle = await agent.startSession(options);
      await handle.send({ type: 'user', content: 'first' });
      expect(send).toHaveBeenCalledTimes(1);

      used.default = 96;
      now += 4 * 60_000;
      await expect(handle.send({ type: 'user', content: 'blocked' })).rejects.toThrow(/belowReserve/);
      await expect(handle.compactSession!()).rejects.toThrow(/belowReserve/);
      await expect(agent.startSession({ ...options, sessionId: 'direct-task-2' })).rejects.toThrow(/belowReserve/);

      used.default = null;
      now += 11 * 60_000;
      await expect(handle.send({ type: 'user', content: 'unreadable' })).rejects.toThrow(/quotaUnreadable/);
      expect(send).toHaveBeenCalledTimes(1);
      expect(compactSession).not.toHaveBeenCalled();
      expect(startSession).toHaveBeenCalledTimes(1);

      reserve = undefined;
      await handle.send({ type: 'user', content: 'no reserve' });
      expect(send).toHaveBeenCalledTimes(2);
      await handle.close();
    });
  });

  it('enforces the reserve on unpooled hosted Codex startup, send, and steer and rebinds reserve-depleted pool bindings', async () => {
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const resetsAt = Math.floor(now / 1000) + 7200;
      let usedPercent = 70;
      delete h.pools.openai;
      h.usage.mockImplementation(async () => ({
        codexUsage: {
          appServerBuckets: {
            codex: {
              limitId: 'codex',
              updatedAt: now,
              primary: { usedPercent, windowMinutes: 300, resetsAt },
              secondary: null,
            },
          },
          webSnapshot: null,
          nativeAccountPool: true,
        },
      }));
      const send = vi.fn(async () => {});
      const steer = vi.fn(async () => {});
      const abort = vi.fn(async () => {});
      const startSession = vi.fn(async () => ({ id: 'legacy-codex', send, steer, abort, close: async () => {} }));
      const agent = withSubscriptionAccounts({ kind: 'codex', startSession } as unknown as BaseAgent, {
        getState: async () => ({ authenticated: true, authSource: 'oauth' }),
      });
      const opts = {
        sessionId: 'hosted-legacy-codex',
        providerId: 'openai',
        model: 'gpt-5',
        subscriptionReservePercent: 20,
        deviceHosted: { workingDir: '/controller' },
      } as StartSessionOptions;

      const handle = await agent.startSession(opts);
      await handle.send({ type: 'user', content: 'first' });
      await handle.steer?.({ type: 'user', content: 'nudge' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(steer).toHaveBeenCalledTimes(1);

      let releaseUsage!: () => void;
      const usageDeferred = new Promise<void>(resolve => { releaseUsage = resolve; });
      let usageStarted!: () => void;
      const started = new Promise<void>(resolve => { usageStarted = resolve; });
      h.usage.mockImplementationOnce(async () => {
        usageStarted();
        await usageDeferred;
        return {
          codexUsage: {
            appServerBuckets: {
              codex: {
                limitId: 'codex',
                updatedAt: now,
                primary: { usedPercent: 50, windowMinutes: 300, resetsAt },
                secondary: null,
              },
            },
            webSnapshot: null,
            nativeAccountPool: true,
          },
        };
      });
      now += 120_000;
      const abortedSend = handle.send({ type: 'user', content: 'stopped-mid-probe' });
      await started;
      await handle.abort();
      expect(abort).toHaveBeenCalledTimes(1);
      releaseUsage();
      await expect(abortedSend).rejects.toThrow('Turn stopped before dispatch');
      expect(send).toHaveBeenCalledTimes(1);

      usedPercent = 95;
      now += 120_000;
      await expect(handle.send({ type: 'user', content: 'blocked' })).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
      await expect(handle.steer?.({ type: 'user', content: 'blocked' })).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
      await expect(agent.startSession({ ...opts, sessionId: 'hosted-legacy-codex-2' }))
        .rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
      await handle.close();

      h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
      h.usage.mockImplementation(async (_provider: string, dir: string) => ({
        claudeUsage: { updatedAt: now, fiveHour: { utilization: dir.endsWith('second') ? 10 : 95, resetsAt } },
      }));
      now += 120_000;
      h.bindings.set('task:rebind-reserve', { providerId: 'anthropic', accountId: 'default' });
      await expect(acquireSubscriptionAccount('anthropic', 'claude-sonnet-5', ['task:rebind-reserve'], false, { resuming: true, reservePercent: 10 }))
        .rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
      const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet-5', ['task:rebind-reserve'], false, { resuming: false, reservePercent: 10 });
      expect(lease?.accountId).toBe('second');
      lease?.release();
    } finally {
      clock.mockRestore();
    }
  });

  it('forces fresh usage on post-limit task lookup and preserves pre-pool default fallback', async () => {
    const resetsAt = Date.now() / 1000 + 7200;
    let secondUtilization = 40;
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({
      claudeUsage: {
        updatedAt: Date.now(),
        fiveHour: { utilization: dir.endsWith('second') ? secondUtilization : 100, resetsAt },
      },
    }));
    h.bindings.set('task:bound-task', { providerId: 'anthropic', accountId: 'second' });

    expect((await readSubscriptionTaskUsage('anthropic', { sessionId: 'bound-task', providerId: 'anthropic' }))
      ?.claudeUsage?.fiveHour?.utilization).toBe(40);
    secondUtilization = 100;
    expect((await readSubscriptionTaskUsage('anthropic', { sessionId: 'bound-task', providerId: 'anthropic' }, { fresh: true }))
      ?.claudeUsage?.fiveHour?.utilization).toBe(100);

    const mergedId = 'anthropic-sub-a1b2c3d4';
    h.created[mergedId] = { kind: 'anthropic', name: 'Claude · Merged', account: 'second' };
    h.placement['anthropic:second'] = 'anthropic';
    secondUtilization = 55;
    expect((await readSubscriptionTaskUsage('anthropic', { providerId: mergedId }, { fresh: true }))
      ?.claudeUsage?.fiveHour?.utilization).toBe(55);

    expect(await readSubscriptionTaskUsage('anthropic', {
      sessionId: 'pre-pool-task',
      nativeSessionId: 'pre-pool-sdk-id',
      providerId: 'anthropic',
    }, { fresh: true })).toBeUndefined();
  });
  it('refreshes authoritative Claude percentages despite continuous SDK events', async () => {
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.anthropic = { strategy: 'order', accounts: [account('default')] };
      const reset = now / 1000 + 604800;
      h.usage.mockResolvedValue({ claudeUsage: {
        source: 'oauth-endpoint', updatedAt: now, sevenDay: { utilization: 22, resetsAt: reset },
      } });
      const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
      for (let i = 0; i < 5; i++) {
        now += 31_000;
        observeSubscriptionAccountUsage(lease!.account, {
          rateLimitType: 'seven_day', utilization: 0.2, resetsAt: reset, status: 'allowed',
        });
        expect((await readSubscriptionPool('anthropic')).accounts[0].usage?.claude?.sevenDay?.utilization).toBe(22);
      }
      expect(h.usage).toHaveBeenCalledTimes(1);
      now += 31_000;
      h.usage.mockResolvedValue({ claudeUsage: {
        source: 'oauth-endpoint', updatedAt: now, sevenDay: { utilization: 24, resetsAt: reset },
      } });
      observeSubscriptionAccountUsage(lease!.account, {
        rateLimitType: 'seven_day', utilization: 0.2, resetsAt: reset, status: 'allowed',
      });
      expect((await readSubscriptionPool('anthropic')).accounts[0].usage?.claude?.sevenDay?.utilization).toBe(24);
      expect(h.usage).toHaveBeenCalledTimes(2);
      lease!.release();
    } finally { clock.mockRestore(); }
  });

  it.each(['anthropic', 'openai'] as const)('retains %s quota events during auth, endpoint and failed endpoint reads', async (provider) => {
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let releaseRead: (() => void) | undefined;
    try {
      h.pools[provider] = { strategy: 'order', accounts: [{ ...account('default'), limit: 2 }] };
      const reset = now / 1000 + 86400;
      const initial = provider === 'anthropic'
        ? { claudeUsage: { source: 'oauth-endpoint', updatedAt: now, fiveHour: { utilization: 20, resetsAt: reset } } }
        : { codexUsage: { appServerBuckets: {
            codex: { limitId: 'codex', updatedAt: now,
              primary: { usedPercent: 20, windowMinutes: 300, resetsAt: reset },
              secondary: { usedPercent: 25, windowMinutes: 10080, resetsAt: reset } },
            spark: { limitId: 'spark', updatedAt: now,
              primary: { usedPercent: 15, windowMinutes: 300, resetsAt: reset }, secondary: null },
          }, webSnapshot: null } };
      h.usage.mockResolvedValue(initial);
      const lease = await acquireSubscriptionAccount(provider, provider === 'anthropic' ? 'claude-sonnet' : 'gpt-6', []);
      for (const phase of ['auth', 'endpoint', 'failed-endpoint', 'new-window']) {
        now += phase === 'auth' ? 31_000 : 181_000;
        let started!: () => void;
        const reading = new Promise<void>(resolve => { started = resolve; });
        const paused = new Promise<void>(resolve => { releaseRead = resolve; });
        if (phase === 'auth') h.read.mockImplementationOnce(async () => {
          started(); await paused; return { authenticated: true, identity: 'account' };
        });
        else h.usage.mockImplementationOnce(async () => {
          started(); await paused;
          if (phase === 'failed-endpoint') throw new Error('endpoint unavailable');
          return provider === 'anthropic' ? { claudeUsage: {
            source: 'oauth-endpoint', updatedAt: now + 1,
            fiveHour: { utilization: 30, resetsAt: phase === 'new-window' ? reset + 18000 : reset },
            sevenDay: { utilization: 45, resetsAt: reset },
            scoped: [{ modelDisplayName: 'Opus', utilization: 60, resetsAt: reset }],
          } } : { codexUsage: { appServerBuckets: {
            codex: { limitId: 'codex', updatedAt: now + 1,
              primary: { usedPercent: 30, windowMinutes: 300, resetsAt: phase === 'new-window' ? reset + 18000 : reset },
              secondary: { usedPercent: 45, windowMinutes: 10080, resetsAt: reset } },
            spark: { limitId: 'spark', updatedAt: now + 1,
              primary: { usedPercent: 60, windowMinutes: 300, resetsAt: reset }, secondary: null },
          }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '8.50' } };
        });
        const view = readSubscriptionPool(provider);
        await reading;
        observeSubscriptionAccountUsage(lease!.account, provider === 'anthropic'
          ? { rateLimitType: 'five_hour', utilization: 1, resetsAt: reset, status: 'rejected' }
          : { limitId: 'codex', primary: { usedPercent: 100, windowMinutes: 300, resetsAt: reset } });
        releaseRead!();
        const usage = (await view).accounts[0].usage;
        if (phase === 'new-window') {
          if (provider === 'anthropic') {
            expect(usage?.claude?.fiveHour?.resetsAt).toBe(reset + 18000);
            expect(usage?.claude?.rateLimitStatus).toBeUndefined();
          } else expect(usage?.codex?.buckets.codex.primary).toMatchObject({ usedPercent: 30, resetsAt: reset + 18000 });
          const nextLease = await acquireSubscriptionAccount(provider, provider === 'anthropic' ? 'claude-sonnet' : 'gpt-6', []);
          expect(nextLease).toBeTruthy();
          nextLease!.release();
          continue;
        }
        if (provider === 'anthropic') expect(usage?.claude?.rateLimitStatus).toBe('rejected');
        else expect(usage?.codex?.buckets.codex.primary?.usedPercent).toBe(100);
        if (phase === 'endpoint') {
          if (provider === 'anthropic') expect(usage?.claude).toMatchObject({
            fiveHour: { utilization: 30 }, sevenDay: { utilization: 45 },
            scoped: [{ modelDisplayName: 'Opus', utilization: 60 }],
          });
          else expect(usage?.codex).toMatchObject({
            buckets: { codex: { secondary: { usedPercent: 45 } }, spark: { primary: { usedPercent: 60 } } },
            credits: { balance: '8.50' },
          });
          const readCount = h.usage.mock.calls.length;
          now += 31_000;
          await readSubscriptionPool(provider);
          expect(h.usage).toHaveBeenCalledTimes(readCount);
        }
        if (provider === 'anthropic') {
          await expect(acquireSubscriptionAccount(provider, 'claude-sonnet', []))
            .rejects.toThrow('[SUBSCRIPTION_POOL_MODEL_LIMITED]');
        } else {
          const next = await acquireSubscriptionAccount(provider, 'gpt-6', []);
          expect(next?.account.configDir).toBe('openai/default');
          next?.release();
        }
      }
      lease!.release();
    } finally { releaseRead?.(); clock.mockRestore(); }
  });

  it('keeps Codex credits for the account card when quota events update its buckets', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.usage.mockResolvedValue({
      codexUsage: {
        appServerBuckets: {
          codex: {
            limitId: 'codex',
            limitName: null,
            updatedAt: Date.now(),
            primary: { usedPercent: 10, windowMinutes: 300, resetsAt: Date.now() / 1000 + 600 },
            secondary: null,
          },
        },
        webSnapshot: null,
      },
      codexCredits: { hasCredits: true, unlimited: false, balance: '12.50' },
    });
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    observeSubscriptionAccountUsage(lease!.account, {
      limitId: 'codex',
      primary: { usedPercent: 55, windowMinutes: 300, resetsAt: Date.now() / 1000 + 600 },
    });
    lease!.release();
    expect((await readSubscriptionPool('openai')).accounts[0].usage?.codex).toMatchObject({
      buckets: { codex: { primary: { usedPercent: 55 } } },
      credits: { balance: '12.50' },
    });
  });

  describe('starting while an account quota read is still running', () => {
    let now = 1_800_000_000_000;
    const quotaFor = (directory: string, percent = directory.endsWith('/default') ? 90 : 10) => directory.startsWith('anthropic/')
      ? { claudeUsage: { source: 'oauth-endpoint', updatedAt: now,
        fiveHour: { utilization: percent, resetsAt: now / 1000 + 3 * 3600 } } }
      : { codexUsage: { appServerBuckets: { codex: { limitId: 'codex', limitName: null, updatedAt: now,
        primary: { usedPercent: percent, windowMinutes: 300, resetsAt: now / 1000 + 3 * 3600 }, secondary: null } },
      webSnapshot: null } };
    const holdNextQuotaRead = async (provider: SubscriptionProvider, ageMs: number, fresh: number) => {
      h.read.mockImplementation(async (_kind: string, directory: string) => ({
        authenticated: true, identity: `${directory.replace('/', '-')}@example.test`, plan: 'plus', planType: 'plus',
      }));
      h.usage.mockImplementation(async (_kind: string, directory: string) => quotaFor(directory));
      await readSubscriptionPool(provider);
      now += ageMs;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      h.usage.mockImplementation(async (_kind: string, directory: string) => { await gate; return quotaFor(directory, fresh); });
      return release;
    };
    const startAgent = (kind: 'codex' | 'claude-code', checkAuth = false) => {
      const spawned = vi.fn();
      const start = vi.fn(async (options: StartSessionOptions) => {
        if (checkAuth) expect(await options[NATIVE_SUBSCRIPTION_ACCOUNT]?.readState()).toMatchObject({ authenticated: true });
        spawned();
        return { id: 'task-native', close: async () => {} } as unknown as AgentSessionHandle;
      });
      return { start, spawned, agent: withSubscriptionAccounts({ kind, startSession: start } as unknown as BaseAgent) };
    };
    const shownQuota = async (provider: SubscriptionProvider, accountId: string) => {
      const usage = (await readSubscriptionPool(provider)).accounts.find((entry) => entry.id === accountId)?.usage;
      return provider === 'openai' ? usage?.codex?.buckets.codex.primary?.usedPercent : usage?.claude?.fiveHour?.utilization;
    };

    it.each([
      { name: 'a Codex task resuming on its account', kind: 'codex', provider: 'openai', accounts: ['default', 'second'],
        bound: 'second', ageMs: 4 * 60_000, waits: false, fresh: 50, account: 'second' },
      { name: 'a new Codex task with one account', kind: 'codex', provider: 'openai', accounts: ['default'],
        ageMs: 40 * 60_000, waits: false, fresh: 50, account: 'default' },
      { name: 'a new Codex task ordered by a quota read four minutes ago', kind: 'codex', provider: 'openai',
        accounts: ['default', 'second'], ageMs: 4 * 60_000, waits: false, fresh: 50, account: 'second' },
      { name: 'a new Codex task whose last quota is too old to order by', kind: 'codex', provider: 'openai',
        accounts: ['default', 'second'], ageMs: 6 * 60_000, waits: true, fresh: 50, account: 'default' },
      { name: 'a Claude task, whose quota decides whether it may start', kind: 'claude-code', provider: 'anthropic',
        accounts: ['default', 'second'], bound: 'second', ageMs: 4 * 60_000, waits: true, fresh: 100, account: null },
    ] as const)('$name: waits for the quota read = $waits', async (row) => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        h.pools[row.provider] = { strategy: 'expiring', accounts: row.accounts.map(account) };
        const bound: string | undefined = 'bound' in row ? row.bound : undefined;
        if (bound) for (const key of ['task:task', 'native:task-native'])
          h.bindings.set(key, { providerId: row.provider, accountId: bound });
        const release = await holdNextQuotaRead(row.provider, row.ageMs, row.fresh);
        const loginReads = h.read.mock.calls.length;
        const quotaReads = h.usage.mock.calls.length;
        const { start, agent } = startAgent(row.kind);
        const starting = agent.startSession({ providerId: row.provider, sessionId: 'task',
          model: row.kind === 'codex' ? 'gpt-6' : 'claude-sonnet',
          ...(bound ? { resumeSessionId: 'task-native' } : {}) } as StartSessionOptions);
        await vi.waitFor(() => expect(h.usage.mock.calls.length).toBeGreaterThan(quotaReads));
        if (!row.waits) await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
        expect(h.read.mock.calls.length).toBeGreaterThan(loginReads);
        release();
        if (row.account === null) {
          await expect(starting).rejects.toBeInstanceOf(AgentStartupStoppedError);
          expect(start).not.toHaveBeenCalled();
        } else {
          const handle = await starting;
          expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(`${row.provider}/${row.account}`);
          await handle.close();
        }
        expect(await shownQuota(row.provider, bound ?? row.account ?? 'default')).toBe(row.fresh);
      } finally { clock.mockRestore(); }
    });

    it('waits for an in-flight quota refresh before falling back to credits', async () => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      let releaseQuota = () => {};
      let starting: Promise<AgentSessionHandle> | undefined;
      try {
        h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
        h.read.mockImplementation(async (_kind: string, directory: string) => ({
          authenticated: true, identity: directory, plan: 'plus', planType: 'plus',
        }));
        h.usage.mockImplementation(async (_kind: string, directory: string) => quotaFor(directory, 100));
        await readSubscriptionPool('openai');
        now += 4 * 60_000;
        const gate = new Promise<void>(resolve => { releaseQuota = resolve; });
        const quotaReads = h.usage.mock.calls.length;
        h.usage.mockImplementation(async (_kind: string, directory: string) => {
          await gate;
          return quotaFor(directory, directory.endsWith('/default') ? 100 : 20);
        });

        const { start, agent } = startAgent('codex');
        starting = agent.startSession({ providerId: 'openai', sessionId: 'task', model: 'gpt-6' } as StartSessionOptions);
        void starting.catch(() => {});
        await vi.waitFor(() => expect(h.usage).toHaveBeenCalledTimes(quotaReads + 2));
        expect(start).not.toHaveBeenCalled();

        releaseQuota();
        await starting;
        expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
        expect(h.usage).toHaveBeenCalledTimes(quotaReads + 2);
      } finally {
        releaseQuota();
        await starting?.then(handle => handle.close(), () => {});
        clock.mockRestore();
      }
    });

    it('starts on the login of a view read that is still fetching quota, without a second read', async () => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
        const release = await holdNextQuotaRead('openai', 4 * 60_000, 50);
        const quotaReads = h.usage.mock.calls.length;
        let viewed = false;
        const viewing = readSubscriptionPool('openai').then((view) => { viewed = true; return view; });
        await vi.waitFor(() => expect(h.usage).toHaveBeenCalledTimes(quotaReads + 1));
        const { start, agent } = startAgent('codex');
        const starting = agent.startSession({ providerId: 'openai', sessionId: 'task', model: 'gpt-6' } as StartSessionOptions);
        await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
        expect(viewed).toBe(false);
        release();
        expect((await viewing).accounts[0].usage?.codex?.buckets.codex.primary?.usedPercent).toBe(50);
        expect(h.usage).toHaveBeenCalledTimes(quotaReads + 1);
        await (await starting).close();
      } finally { clock.mockRestore(); }
    });

    it.each([
      { legacy: false, finishQuotaFirst: true },
      { legacy: false, finishQuotaFirst: false },
      { legacy: true, finishQuotaFirst: true },
      { legacy: true, finishQuotaFirst: false },
    ])('starts with legacy=$legacy and quota finishing before models=$finishQuotaFirst', async ({ legacy, finishQuotaFirst }) => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      let releaseQuota: (() => void) | undefined;
      let listModels: (() => void) | undefined;
      let starting: Promise<AgentSessionHandle> | undefined;
      let existing: Awaited<ReturnType<typeof acquireSubscriptionAccount>> = null;
      try {
        h.pools.openai = { strategy: 'expiring', accounts: [{ ...account('default'), limit: 2 }], legacyCodexDefault: legacy };
        if (legacy && finishQuotaFirst) existing = await acquireSubscriptionAccount('openai', undefined, []);
        releaseQuota = await holdNextQuotaRead('openai', 4 * 60_000, 50);
        const originalUsage = h.usage.getMockImplementation()!;
        h.usage.mockImplementation(async (kind: string, directory: string) => ({
          ...await originalUsage(kind, directory), codexPlan: 'pro',
        }));
        const listed = new Promise<void>((resolve) => { listModels = resolve; });
        h.rpc.mockImplementation(async (_directory: string, method: string) => {
          if (method !== 'model/list') return undefined;
          await listed;
          return { data: [{ id: 'gpt-6' }], nextCursor: null };
        });
        const { start, spawned, agent } = startAgent('codex', true);
        starting = agent.startSession({ providerId: 'openai', sessionId: 'task', model: 'gpt-6' } as StartSessionOptions);
        void starting.catch(() => {});
        await vi.waitFor(() => expect(h.rpc.mock.calls.some((call) => call[1] === 'model/list')).toBe(true));
        if (finishQuotaFirst) {
          if (legacy) {
            expect(existing).not.toBeNull();
            observeSubscriptionAccountUsage(existing!.account, {
              limitId: 'codex-other', planType: 'pro',
              secondary: { usedPercent: 65, windowMinutes: 10_080, resetsAt: now / 1000 + 3600 },
            });
          }
          releaseQuota();
          expect(await shownQuota('openai', 'default')).toBe(50);
        }
        listModels!();
        await vi.waitFor(() => expect(spawned).toHaveBeenCalledOnce());
        await starting;
        expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir)
          .toBe(legacy ? '/existing-cindy/codex-home' : 'openai/default');
        releaseQuota();
        const view = await readSubscriptionPool('openai');
        expect(view.accounts[0].plan).toBe(legacy ? 'pro' : 'plus');
        expect(view.accounts[0].usage?.codex?.buckets.codex.primary?.usedPercent).toBe(50);
        if (legacy && finishQuotaFirst)
          expect(view.accounts[0].usage?.codex?.buckets['codex-other']?.secondary?.usedPercent).toBe(65);
      } finally {
        releaseQuota?.();
        listModels?.();
        await starting?.then((handle) => handle.close(), () => {});
        existing?.release();
        clock.mockRestore();
      }
    });

    it('keeps a rejected Codex login unavailable after its pending quota read completes', async () => {
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      let releaseQuota: (() => void) | undefined;
      try {
        h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
        releaseQuota = await holdNextQuotaRead('openai', 4 * 60_000, 50);
        const lease = await acquireSubscriptionAccount('openai', 'gpt-6', []);
        expect(lease).not.toBeNull();
        const viewing = readSubscriptionPool('openai');
        lease!.account.invalidateAuth?.('invalid_grant', 'test-token');
        releaseQuota();
        expect((await viewing).accounts[0].status).toBe('signed-out');
        await expect(lease!.account.readState()).resolves.toMatchObject({ authenticated: false });
        lease!.release();
      } finally {
        releaseQuota?.();
        clock.mockRestore();
      }
    });
  });
  it('reserves login before asynchronous writes, and an early cancellation never launches the CLI', async () => {
    const pending = runSubscriptionAccountCommand({
      action: 'login',
      providerId: 'anthropic',
      accountId: 'default',
      loginKey: 'first',
    });
    const rejected = expect(
      runSubscriptionAccountCommand({
        action: 'login',
        providerId: 'anthropic',
        accountId: 'second',
        loginKey: 'second',
      }),
    ).rejects.toThrow('login_in_progress');
    const cancelled = expect(pending).rejects.toThrow('login_cancelled');
    await runSubscriptionAccountCommand({
      action: 'cancel',
      providerId: 'anthropic',
      loginKey: 'first',
    });
    await rejected;
    await cancelled;
    expect(h.login).not.toHaveBeenCalled();
  });
  it('does not replace credentials while an account is running a turn', async () => {
    const active = await acquireSubscriptionAccount('anthropic', undefined, []);
    await expect(
      runSubscriptionAccountCommand({
        action: 'login',
        providerId: 'anthropic',
        accountId: 'default',
        loginKey: 'busy',
      }),
    ).rejects.toThrow('in use');
    expect(h.login).not.toHaveBeenCalled();
    active!.release();
  });
  it('keeps direct and device-hosted starts in the same pool and releases turn counts after terminal events', async () => {
    const routes: StartSessionOptions[] = [];
    const native = {
      kind: 'claude-code',
      startSession: async (options: StartSessionOptions) => {
        routes.push(options);
        return {
          id: `thread-${routes.length}`,
          send: async () => {},
          close: async () => {},
          events: async function* () {
            yield { type: 'done', data: {} };
          },
        } as unknown as AgentSessionHandle;
      },
    } as unknown as BaseAgent;
    const agent = withSubscriptionAccounts(native);
    const first = await agent.startSession({
      providerId: 'anthropic',
      sessionId: 'first',
      workingDir: '/work',
    } as StartSessionOptions);
    await first.send({ type: 'user', content: 'hello' });
    const second = await agent.startSession({
      providerId: 'anthropic',
      sessionId: 'hosted',
      workingDir: '/work',
      deviceHosted: true,
    } as unknown as StartSessionOptions);
    expect(routes[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).not.toBe(
      routes[1][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir,
    );
    expect((await readSubscriptionPool('anthropic')).accounts.map((a) => a.running)).toEqual([
      1, 1,
    ]);
    for await (const event of first.events()) {
      expect(event.type).toBe('done');
    }
    await second.close();
    expect((await readSubscriptionPool('anthropic')).accounts.map((a) => a.running)).toEqual([
      0, 0,
    ]);
  });
  it.each(['claude-code', 'codex'].flatMap(kind => [false, true].map(hosted => ({ kind, hosted }))))(
    'applies account settings to an implicit $kind subscription (hosted=$hosted)',
    async ({ kind, hosted }) => {
      const provider = kind === 'claude-code' ? 'anthropic' : 'openai';
      h.pools[provider] = { strategy: 'expiring', accounts: [account('default'), account('second')] };
      const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'implicit-native', close: async () => {} }));
      const auth = { getState: vi.fn(async () => ({ authenticated: true, authSource: 'oauth' as const })) };
      const agent = withSubscriptionAccounts({ kind, startSession: start } as unknown as BaseAgent, auth);
      const options = { workingDir: '/work', model: kind === 'claude-code' ? 'claude-sonnet' : 'gpt-6',
        ...(hosted ? { deviceHosted: { workingDir: '/controller' } } : {}) } as StartSessionOptions;
      await runSubscriptionAccountCommand({ action: 'configure', providerId: provider, strategy: 'rotate' });
      const profiles: Array<string | undefined> = [];
      for (const sessionId of ['implicit-a', 'implicit-b']) {
        const handle = await agent.startSession({ ...options, sessionId });
        if (kind === 'claude-code') {
          expect(start.mock.calls.at(-1)![0].providerId).toBeUndefined();
          expect(getSessionSubscriptionAccount(sessionId)?.contextProviderId).toBe('anthropic');
        }
        profiles.push(start.mock.calls.at(-1)![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir);
        await handle.close();
      }
      expect(profiles).toEqual([`${provider}/default`, `${provider}/second`]);
      await runSubscriptionAccountCommand({ action: 'configure', providerId: provider, accountId: 'default', paused: true });
      const next = await agent.startSession({ ...options, sessionId: 'implicit-c' });
      expect(start.mock.calls.at(-1)![0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe(`${provider}/second`);
      await next.close();
      await runSubscriptionAccountCommand({ action: 'configure', providerId: provider, accountId: 'second', paused: true });
      await expect(agent.startSession({ ...options, sessionId: 'implicit-d' })).rejects.toThrow('No subscription account');
      expect(start).toHaveBeenCalledTimes(3);
    },
  );
  it.each(['openai', 'custom', null])('awaits the connected Codex default %s before allocating an account', async source => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    const start = vi.fn<BaseAgent['startSession']>(async () => ({ id: 'connected-default', close: async () => {} }) as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent, {
      getState: async () => ({ authenticated: true, authSource: 'oauth' }),
      resolveDefaultProvider: async () => source,
    });
    const input = { model: 'shared-model', sessionId: 'default-task' } as StartSessionOptions;
    const handle = await agent.startSession(input);
    expect(Boolean(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT])).toBe(source !== 'custom');
    if (source === 'custom') expect(start).toHaveBeenCalledExactlyOnceWith(input);
    await handle.close();
  });
  it.each([
    { kind: 'claude-code', options: {}, nativeAuth: false },
    { kind: 'claude-code', options: { providerId: 'xd' }, nativeAuth: true },
    { kind: 'claude-code', options: { providerId: 'custom' }, nativeAuth: true },
    { kind: 'claude-code', options: { remoteHostId: 'ssh-host' }, nativeAuth: true },
    { kind: 'codex', options: { model: 'codex/gpt-6' }, nativeAuth: true },
    { kind: 'codex', options: { model: 'custom-model' }, nativeAuth: true },
    { kind: 'pi', options: {}, nativeAuth: true },
  ])('preserves non-pool default routes: $kind $options (native=$nativeAuth)', async ({ kind, options, nativeAuth }) => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'non-pool' }));
    const auth = {
      getState: vi.fn(async () => ({ authenticated: true, authSource: nativeAuth ? 'oauth' as const : 'api-key' as const })),
      resolveDefaultProvider: (model?: string) => model === 'custom-model' ? 'custom' : null,
    };
    const agent = withSubscriptionAccounts({ kind, startSession: start } as unknown as BaseAgent, auth);
    const input = { workingDir: '/work', model: 'claude-sonnet', ...options } as StartSessionOptions;
    await agent.startSession(input);
    expect(start).toHaveBeenCalledExactlyOnceWith(input);
    expect(h.read).not.toHaveBeenCalled();
  });
  it('rebuilds when a non-pool runtime switches to an implicit subscription', async () => {
    const setModel = vi.fn();
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async () => ({
      id: 'custom-runtime', setModel, requiresModelSwitchRebuild: async () => false,
    }) } as unknown as BaseAgent, {
      getState: async () => ({ authenticated: true, authSource: 'oauth' }),
    });
    const handle = await agent.startSession({ providerId: 'custom', model: 'claude-sonnet' } as StartSessionOptions);
    expect(await handle.requiresModelSwitchRebuild!('claude-sonnet', { providerId: null })).toBe(true);
    await expect(handle.setModel!('claude-sonnet', { providerId: null })).rejects.toThrow('requires rebuilding');
    expect(setModel).not.toHaveBeenCalled();
  });
  it('registers the selected account for an implicit ChatGPT bridge instead of using its default login', async () => {
    h.pools.openai = { strategy: 'order', accounts: [{ ...account('default'), paused: true }, account('second')] };
    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'bridge-native', close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
    const handle = await agent.startSession({ sessionId: 'implicit-bridge', model: 'chatgpt/gpt-6' } as StartSessionOptions);
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
    expect(getSessionSubscriptionAccount('implicit-bridge')).toBe(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]);
    await handle.close();
  });
  it('rejects an owner switch while resolving an implicit subscription', async () => {
    const start = vi.fn();
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent, {
      getState: async () => {
        h.owner = 'other-owner';
        return { authenticated: true, authSource: 'oauth' };
      },
    });
    await expect(agent.startSession({ model: 'claude-sonnet' } as StartSessionOptions)).rejects.toThrow('owner changed');
    expect(start).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
  });
  it.each(['resume', 'fork'].flatMap(operation => ['openai', null, '  '].map(providerId => ({ operation, providerId }))))('recovers the original imported account for an unbound $operation (provider=$providerId)', async ({ operation, providerId }) => {
    h.pools.openai = { strategy: 'order', accounts: [account('second'), account('imported')],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    h.legacyRead.mockResolvedValue({ authenticated: false, errorReason: 'no_oauth' });
    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'legacy', close: async () => {} }));
    const fork = vi.fn(async (_options: ForkSdkSessionOptions) => ({ newSdkSessionId: 'forked' }));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start, forkSdkSession: fork } as unknown as BaseAgent, {
      getState: h.legacyRead,
      resolveCodexHistoryHome: async () => 'openai/imported',
    });
    if (operation === 'resume') {
      const handle = await agent.startSession({ providerId, sessionId: 'old-task', resumeSessionId: 'legacy' } as StartSessionOptions);
      expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
      expect(h.bindings.get('task:old-task')?.accountId).toBe('imported');
      await handle.close();
    } else {
      await agent.forkSdkSession({ providerId, sourceSdkSessionId: 'legacy' } as ForkSdkSessionOptions);
      expect(fork.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
      expect(h.bindings.get('native:forked')?.accountId).toBe('imported');
    }
    expect(h.bindings.get('native:legacy')?.accountId).toBe('imported');
  });
  it.each(['resume', 'fork'].flatMap(operation => [
    { providerId: 'xd', model: 'gpt-6' },
    { providerId: 'custom', model: 'gpt-6' },
    { providerId: null, model: 'codex/gpt-6' },
    { providerId: null, model: 'custom-model' },
    { providerId: null, model: 'gpt-6', remoteHostId: 'ssh-host' },
  ].map(route => ({ operation, ...route }))))('preserves $operation route $providerId/$model/$remoteHostId', async ({ operation, ...route }) => {
    h.pools.openai = { strategy: 'order', accounts: [account('imported')], legacyCodexAccounts: { 'openai-old': 'imported' } };
    const start = vi.fn(async () => ({ id: 'legacy' }));
    const fork = vi.fn(async () => ({ newSdkSessionId: 'forked' }));
    const history = vi.fn(async () => 'openai/imported');
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start, forkSdkSession: fork } as unknown as BaseAgent, {
      getState: h.legacyRead,
      resolveDefaultProvider: model => model === 'custom-model' ? 'custom' : null,
      resolveCodexHistoryHome: history,
    });
    if (operation === 'resume') {
      const options = { ...route, sessionId: 'old-task', resumeSessionId: 'legacy' } as StartSessionOptions;
      await agent.startSession(options);
      expect(start).toHaveBeenCalledExactlyOnceWith(options);
    } else {
      const options = { ...route, sourceSdkSessionId: 'legacy' } as ForkSdkSessionOptions;
      await agent.forkSdkSession(options);
      expect(fork).toHaveBeenCalledExactlyOnceWith(options);
    }
    expect(history).not.toHaveBeenCalled();
    expect(h.bindings.size).toBe(0);
  });
  it.each(['resume', 'fork'] as const)('uses the recorded account for an implicit %s without the default login', async operation => {
    h.pools.openai = { strategy: 'order', accounts: [account('second'), account('imported')], legacyCodexAccounts: { 'openai-old': 'imported' } };
    h.bindings.set('native:legacy', { providerId: 'openai', accountId: 'imported' });
    h.legacyRead.mockResolvedValue({ authenticated: false, errorReason: 'no_oauth' });
    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'legacy', close: async () => {} }));
    const fork = vi.fn(async (_options: ForkSdkSessionOptions) => ({ newSdkSessionId: 'forked' }));
    const history = vi.fn(async () => 'openai/second');
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start, forkSdkSession: fork } as unknown as BaseAgent, {
      getState: h.legacyRead, resolveCodexHistoryHome: history,
    });
    if (operation === 'resume') {
      const handle = await agent.startSession({ providerId: null, sessionId: 'old-task', resumeSessionId: 'legacy' } as StartSessionOptions);
      expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
      await handle.close();
    } else {
      await agent.forkSdkSession({ providerId: null, sourceSdkSessionId: 'legacy' } as ForkSdkSessionOptions);
      expect(fork.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/imported');
    }
    expect(history).not.toHaveBeenCalled();
  });
  it.each(['removed', 'paused', 'signed-out', 'owner-changed', 'lookup-failed'].flatMap(failure => ['openai', null].map(providerId => ({ failure, providerId }))))('does not replace the historical account when $failure (provider=$providerId)', async ({ failure, providerId }) => {
    h.pools.openai = { strategy: 'order', accounts: [account('second'), ...(failure === 'removed' ? [] : [account('imported')])],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    if (failure === 'paused') h.pools.openai.accounts[1].paused = true;
    if (failure === 'signed-out') h.importedRead.mockResolvedValue({ authenticated: false });
    const start = vi.fn();
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent, {
      getState: h.legacyRead,
      resolveCodexHistoryHome: async () => {
        if (failure === 'lookup-failed') throw new Error('History index unavailable');
        if (failure === 'owner-changed') h.owner = 'other-owner';
        return 'openai/imported';
      },
    });
    await expect(agent.startSession({ providerId, sessionId: 'old-task', resumeSessionId: 'legacy' } as StartSessionOptions)).rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
    expect(h.bindings.size).toBe(0);
  });
  it('preserves a pre-pool Codex resume on its legacy home instead of silently selecting ~/.codex', async () => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    const start = vi.fn(async () => ({ id: 'legacy' }));
    const agent = withSubscriptionAccounts({
      kind: 'codex',
      startSession: start,
    } as unknown as BaseAgent, { getState: h.legacyRead, resolveCodexHistoryHome: async () => '/unregistered-private-home' });
    const options = {
      providerId: 'openai',
      resumeSessionId: 'legacy',
      sessionId: 'old-task',
    } as StartSessionOptions;
    await agent.startSession(options);
    expect(start).toHaveBeenCalledExactlyOnceWith(options);
    expect(h.read).not.toHaveBeenCalled();
  });
  it('keeps the shared-link reason on a legacy-home resume instead of falling back to another account', async () => {
    h.pools.openai = { strategy: 'rotate', accounts: [account('default'), account('second')] };
    const start = vi.fn(async (_options: StartSessionOptions): Promise<never> => {
      throw new AgentNotAuthenticatedError('codex', 'codex not authenticated: codex_shared_auth_link_unavailable');
    });
    const agent = withSubscriptionAccounts({
      kind: 'codex',
      startSession: start,
    } as unknown as BaseAgent, { getState: h.legacyRead, resolveCodexHistoryHome: async () => '/unregistered-private-home' });
    const options = {
      providerId: 'openai',
      resumeSessionId: 'legacy',
      sessionId: 'old-task',
    } as StartSessionOptions;
    await expect(agent.startSession(options)).rejects.toThrow('codex_shared_auth_link_unavailable');
    expect(start).toHaveBeenCalledExactlyOnceWith(options);
    expect(start.mock.calls[0]![0][NATIVE_SUBSCRIPTION_ACCOUNT]).toBeUndefined();
  });
});

describe('forced OpenAI subscription pause', () => {
  const options = { sessionId: 'task-pause', providerId: 'openai', model: 'gpt-6.1-sol', workingDir: '.' };
  function makeAgent(home?: string, close = async () => {}) {
    const send = vi.fn(async () => {});
    const steer = vi.fn(async () => {});
    const abort = vi.fn(async () => {});
    let admit: (() => AbortSignal | undefined) | undefined;
    const start = vi.fn(async (_opts: StartSessionOptions) => ({
      id: 'native-pause', send, steer, abort, close, detach: close,
      setSubscriptionTurnGuard(fn: () => AbortSignal | undefined) { admit = fn; },
    }));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent, {
      getState: h.legacyRead, resolveDefaultProvider: async () => 'openai', resolveCodexHistoryHome: async () => home,
    });
    return { agent, send, steer, abort, start, signal: () => admit?.() };
  }
  const pause = (paused = true, accountId = 'default') =>
    runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId, paused });
  const message = { type: 'user', content: 'offline' } as const;

  it.each(['default', 'pool'] as const)('interrupts %s and invalidates pending dispatches across re-enable', async mode => {
    if (mode === 'pool') h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const mock = makeAgent();
    const handle = await mock.agent.startSession(options);
    await handle.send(message);
    const signal = mock.signal();
    if (mode === 'pool') await pause(true, 'second');
    expect(mock.abort).not.toHaveBeenCalled();
    await pause();
    expect(mock.abort).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
    await expect(handle.send(message)).rejects.toThrow('disabled');
    await expect(handle.steer(message)).rejects.toThrow('disabled');
    expect(mock.send).toHaveBeenCalledOnce();
    expect(mock.steer).not.toHaveBeenCalled();
    await pause(false);
    expect(signal?.aborted).toBe(true);
    await handle.send(message);
    expect(mock.signal()?.aborted).toBe(false);
    await handle.close();
    await pause();
    expect(mock.abort).toHaveBeenCalledOnce();
  });

  it('does not revive a send waiting for linked login verification after re-enable', async () => {
    h.pools.openai = { strategy: 'order', accounts: [
      { ...account('second'), linkedLogin: { directory: '/fixture', identity: 'original' } },
    ] };
    const login = { authenticated: true, identity: 'original' };
    h.read.mockResolvedValue(login);
    const mock = makeAgent();
    const handle = await mock.agent.startSession(options);
    const verifying = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    h.read.mockImplementationOnce(async () => {
      verifying.resolve();
      await resume.promise;
      return login;
    });
    try {
      const pending = handle.send(message, { signal: new AbortController().signal });
      await verifying.promise;
      await pause(true, 'second');
      await pause(false, 'second');
      resume.resolve();
      await expect(pending).rejects.toThrow('disabled');
      expect(mock.send).not.toHaveBeenCalled();
      await handle.send(message);
      expect(mock.send).toHaveBeenCalledOnce();
    } finally {
      resume.resolve();
      await handle.close();
    }
  });

  it.each([true, false])('blocks unbound history without an eligible default (implicit=%s)', async implicit => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    const mock = makeAgent(implicit ? h.codexHome : undefined);
    const startup = mock.agent.startSession({ ...options, providerId: implicit ? undefined : 'openai',
      resumeSessionId: 'legacy' });
    await expect(startup).rejects.toBeInstanceOf(AgentStartupStoppedError);
    await expect(startup).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(mock.start).not.toHaveBeenCalled();
  });

  it('preserves unknown startup errors once the default runtime has been invoked', async () => {
    const mock = makeAgent();
    const failure = new Error('runtime may still be running');
    mock.start.mockRejectedValueOnce(failure);
    await expect(mock.agent.startSession(options)).rejects.toBe(failure);
    expect(mock.start).toHaveBeenCalledOnce();
  });

  it.each([true, false])('refuses a new task after first pause (implicit=%s)', async implicit => {
    const mock = makeAgent();
    await pause();
    await expect(mock.agent.startSession({ ...options, providerId: implicit ? undefined : 'openai' })).rejects.toThrow();
    expect(mock.start).not.toHaveBeenCalled();
  });

  it.each([undefined, 'legacy'])('does not fall back to an unbound default on ambiguous auth (%s)', async resumeSessionId => {
    const mock = makeAgent();
    await pause();
    h.legacyRead.mockResolvedValue({ authenticated: false, errorReason: 'oauth_not_bound' });
    await expect(mock.agent.startSession({ ...options, providerId: undefined, resumeSessionId }))
      .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(mock.start).not.toHaveBeenCalled();
  });

  it.each(['close', 'detach'] as const)('releases the pause listener after a failed %s', async operation => {
    const mock = makeAgent(undefined, async () => { throw new Error('teardown failed'); });
    const handle = await mock.agent.startSession(options);
    await handle.send(message);
    const pending = mock.signal();
    await expect(handle[operation]!()).rejects.toThrow('teardown failed');
    expect(pending?.aborted).toBe(true);
    expect(mock.abort).toHaveBeenCalledOnce();
    await pause();
    expect(mock.abort).toHaveBeenCalledOnce();
    expect(mock.signal).toThrow('disabled');
  });

  it('interrupts active OpenAI pool work on disconnect', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    const mock = makeAgent();
    const handle = await mock.agent.startSession(options);
    await handle.send(message);
    const signal = mock.signal();
    await disconnectSubscriptionPool('openai');
    expect(signal?.aborted).toBe(true);
    expect(mock.abort).toHaveBeenCalledOnce();
    await expect(handle.send(message)).rejects.toThrow('disabled');
    expect(mock.send).toHaveBeenCalledOnce();
    await handle.close();
  });

  it('revokes default subscription access for titles and summaries even when another account is available', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const write = vi.fn();
    const oneShot: BaseAgent['oneShot'] = async (_prompt, options) => {
      const signal = options?.admitDefaultSubscription?.();
      write();
      await pause();
      expect(signal?.aborted).toBe(true);
      return 'title';
    };
    const agent = withSubscriptionAccounts({ kind: 'codex', oneShot } as BaseAgent);
    await agent.oneShot('title', { providerId: 'openai' });
    await expect(agent.oneShot('summary')).rejects.toThrow('disabled');
    expect(write).toHaveBeenCalledOnce();
  });

  it('blocks an already prepared OpenAI bridge request when its account is paused', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    const lease = await acquireSubscriptionAccount('openai', options.model, [], false, { resuming: false });
    const prepared = await lease!.account.readCodexTokens!();
    expect(prepared.canDispatch!()).toBe(true);
    await pause();
    expect(prepared.canDispatch!()).toBe(false);
    lease!.release();
  });

  it('places new work on the other account and leaves it running', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    await pause();
    const mock = makeAgent();
    const handle = await mock.agent.startSession(options);
    await handle.send(message);
    await pause();
    expect(mock.start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
    expect(mock.abort).not.toHaveBeenCalled();
    await handle.close();
  });
});

describe('unbound Codex history account recovery', () => {
  function fixture() {
    h.pools.openai = { strategy: 'order', accounts: [account('second')],
      legacyCodexAccounts: { 'openai-old': 'imported' } };
    const row = { status: 'active', providerId: 'openai', agentKind: 'codex',
      model: 'gpt-6.1-sol', sdkSessionId: 'legacy' } as SessionRowSnapshot;
    const deps = {
      readSession: vi.fn(async () => row),
      isRunning: vi.fn(() => false),
      resolveCodexHistoryHome: vi.fn(async (): Promise<string | undefined> => 'openai/imported'),
      rebuild: vi.fn(async (_id: string, assertCurrent: () => void) => {
        assertCurrent();
        row.sdkSessionId = null;
      }),
    };
    return { row, deps };
  }
  it.each(['multiple', 'private', 'disconnected', 'mixed', 'moved'] as const)(
    'does not infer an active default from Cindy history for a %s pool', mode => {
      h.pools.openai = { strategy: 'order', accounts: [account('default')] };
      if (mode === 'multiple') h.pools.openai.accounts.push(account('second'));
      if (mode === 'private') h.shared = false;
      if (mode === 'disconnected') h.pools.openai.disconnected = true;
      if (mode === 'mixed') h.apiMembers = [{ ...account('key'), connectionId: 'api', providerId: 'openai' }];
      if (mode === 'moved') h.placement = { 'openai:default': 'other' };
      expect(codexSubscriptionAccountForHistoryHome(h.codexHome, 'old-task')).toBeUndefined();
    });
  it('resumes unbound Cindy home history through the sole shared OpenAI profile', async () => {
    const { row, deps } = fixture();
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    deps.resolveCodexHistoryHome.mockResolvedValue(h.codexHome);
    const start = vi.fn(async (_opts: StartSessionOptions) => ({ id: 'legacy', close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent,
      { getState: h.legacyRead, resolveCodexHistoryHome: deps.resolveCodexHistoryHome });
    const handle = await agent.startSession({
      sessionId: 'old-task', providerId: 'openai', model: row.model, resumeSessionId: 'legacy',
    } as StartSessionOptions);
    try {
      const [options] = start.mock.calls[0];
      expect(options.resumeSessionId).toBe('legacy');
      expect(options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/default');
      expect(h.bindings.get('task:old-task')?.accountId).toBe('default');
      expect(h.bindings.get('native:legacy')?.accountId).toBe('default');
    } finally {
      await handle.close();
    }
  });
  it.each(['removed', 'paused'] as const)('rebuilds Cindy home history when the system account is %s', async state => {
    const { row, deps } = fixture();
    deps.resolveCodexHistoryHome.mockResolvedValue(h.codexHome);
    if (state === 'paused') h.pools.openai!.accounts.push({ ...account('default'), paused: true });
    const start = vi.fn(async (_opts: StartSessionOptions) => ({ id: 'new-thread', close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent,
      { getState: h.legacyRead, resolveCodexHistoryHome: deps.resolveCodexHistoryHome });
    const options = { sessionId: 'old-task', providerId: 'openai', model: row.model } as StartSessionOptions;
    await expect(agent.startSession({ ...options, resumeSessionId: 'legacy' })).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(start).not.toHaveBeenCalled();
    expect(h.bindings.size).toBe(0);
    expect(await prepareSubscriptionAccountForSend('old-task', deps)).toBe(true);
    expect(deps.rebuild).toHaveBeenCalledOnce();
    const handle = await agent.startSession(options);
    expect(start.mock.calls[0][0].resumeSessionId).toBeUndefined();
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
    expect(h.bindings.get('task:old-task')?.accountId).toBe('second');
    expect(h.bindings.get('native:new-thread')?.accountId).toBe('second');
    expect(h.bindings.has('native:legacy')).toBe(false);
    await handle.close();
  });
  it.each(['connected-default', 'mixed', 'disconnected', 'unknown', 'ssh', 'remote', 'custom'] as const)(
    'does not infer a removed system account from Cindy home for %s', async mode => {
      const { row, deps } = fixture();
      deps.resolveCodexHistoryHome.mockResolvedValue(mode === 'unknown' ? '/private/custom-home' : h.codexHome);
      if (mode === 'connected-default') h.pools.openai!.accounts.push(account('default'));
      if (mode === 'mixed') h.apiMembers = [{ ...account('key'), connectionId: 'api', providerId: 'openai' }];
      if (mode === 'disconnected') h.pools.openai!.disconnected = true;
      if (mode === 'ssh') row.remoteHostId = 'other';
      if (mode === 'remote') row.agentDeviceId = 'other';
      if (mode === 'custom') row.providerId = 'custom';
      expect(await prepareSubscriptionAccountForSend('old-task', deps)).toBe(false);
      expect(deps.rebuild).not.toHaveBeenCalled();
      expect(h.bindings.size).toBe(0);
    });
  it('keeps the old thread when the only replacement has exhausted its plan', async () => {
    const { row, deps } = fixture();
    deps.resolveCodexHistoryHome.mockResolvedValue(h.codexHome);
    h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: 100, windowMinutes: 300, resetsAt: Date.now() / 1000 + 3600 },
      secondary: null,
    } }, webSnapshot: null } });
    await expect(prepareSubscriptionAccountForSend('old-task', deps)).rejects.toThrow();
    expect(deps.rebuild).not.toHaveBeenCalled();
    expect(row.sdkSessionId).toBe('legacy');
    expect(h.bindings.size).toBe(0);
  });
  it('does not switch away from a restored system account during handoff', async () => {
    const { deps } = fixture();
    deps.resolveCodexHistoryHome.mockResolvedValue(h.codexHome);
    deps.rebuild.mockImplementation(async (_id, assertCurrent) => {
      h.pools.openai!.accounts.push(account('default'));
      assertCurrent();
    });
    await expect(prepareSubscriptionAccountForSend('old-task', deps)).rejects.toThrow('account changed');
    expect(h.bindings.size).toBe(0);
  });
  it.each(['removed', 'paused'] as const)('hands off %s history before starting a fresh native session', async cause => {
    const { row, deps } = fixture();
    if (cause === 'paused') h.pools.openai!.accounts.push({ ...account('imported'), paused: true });
    const start = vi.fn(async (_options: StartSessionOptions) => ({ id: 'replacement-native', close: async () => {} }));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: start } as unknown as BaseAgent,
      { getState: h.legacyRead, resolveCodexHistoryHome: deps.resolveCodexHistoryHome });
    await expect(agent.startSession({ providerId: 'openai', sessionId: 'old-task',
      resumeSessionId: 'legacy', model: row.model! } as StartSessionOptions)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(start).not.toHaveBeenCalled();
    expect(await prepareSubscriptionAccountForSend('old-task', deps)).toBe(true);
    expect(row.sdkSessionId).toBeNull();
    expect(deps.rebuild).toHaveBeenCalledOnce();
    expect(h.bindings.get('task:old-task')?.accountId).toBe('second');
    expect(h.bindings.has('native:legacy')).toBe(false);
    expect(h.pools.openai!.legacyCodexAccounts).toEqual({ 'openai-old': 'imported' });
    const handle = await agent.startSession({ providerId: row.providerId, sessionId: 'old-task',
      resumeSessionId: row.sdkSessionId ?? undefined, model: row.model! } as StartSessionOptions);
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][0].resumeSessionId).toBeUndefined();
    expect(start.mock.calls[0][0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/second');
    await handle.close();
    expect(await prepareSubscriptionAccountForSend('old-task', deps)).toBe(false);
    expect(deps.rebuild).toHaveBeenCalledOnce();
  });
  it.each(['healthy', 'unknown', 'new-task', 'bound', 'ssh', 'remote-agent', 'other-provider', 'other-engine'] as const)(
    'preserves existing routing when %s', async condition => {
      const { row, deps } = fixture();
      if (condition === 'healthy') h.pools.openai!.accounts.push(account('imported'));
      if (condition === 'unknown') deps.resolveCodexHistoryHome.mockResolvedValue('/unregistered-private-home');
      if (condition === 'new-task') row.sdkSessionId = null;
      if (condition === 'bound') h.bindings.set('task:old-task', { providerId: 'openai', accountId: 'second' });
      if (condition === 'ssh') row.remoteHostId = 'ssh-host';
      if (condition === 'remote-agent') row.agentDeviceId = 'other-computer';
      if (condition === 'other-provider') row.providerId = 'custom';
      if (condition === 'other-engine') row.agentKind = 'pi';
      const before = new Map(h.bindings);
      expect(await prepareSubscriptionAccountForSend('old-task', deps)).toBe(false);
      expect(deps.rebuild).not.toHaveBeenCalled();
      expect(h.bindings).toEqual(before);
      if (!['healthy', 'unknown'].includes(condition)) expect(deps.resolveCodexHistoryHome).not.toHaveBeenCalled();
    });
  it('does not overwrite a task rebound within the same provider while preparing the handoff', async () => {
    const { row, deps } = fixture();
    deps.rebuild.mockImplementation(async (_id, assertCurrent) => {
      h.bindings.set('task:old-task', { providerId: 'openai', accountId: 'second' });
      assertCurrent();
    });
    await expect(prepareSubscriptionAccountForSend('old-task', deps)).rejects.toThrow('account changed');
    expect(row.sdkSessionId).toBe('legacy');
    expect(h.bindings.get('task:old-task')?.accountId).toBe('second');
    expect(h.bindings.has('native:legacy')).toBe(false);
  });
  it.each(['lookup-failed', 'owner-changed', 'route-changed', 'busy', 'no-replacement', 'rebuild-failed'] as const)(
    'keeps old history and task ownership on %s', async failure => {
      const { row, deps } = fixture();
      if (failure === 'lookup-failed') deps.resolveCodexHistoryHome.mockRejectedValue(new Error('history unavailable'));
      if (failure === 'owner-changed' || failure === 'route-changed') deps.resolveCodexHistoryHome.mockImplementation(async () => {
        if (failure === 'owner-changed') h.owner = 'other-owner';
        else row.providerId = 'custom';
        return 'openai/imported';
      });
      if (failure === 'busy') deps.isRunning.mockReturnValue(true);
      if (failure === 'no-replacement') h.pools.openai!.accounts[0].paused = true;
      if (failure === 'rebuild-failed') deps.rebuild.mockRejectedValue(new Error('handoff failed'));
      await expect(prepareSubscriptionAccountForSend('old-task', deps)).rejects.toThrow();
      expect(row.sdkSessionId).toBe('legacy');
      expect(h.bindings.size).toBe(0);
      if (failure !== 'rebuild-failed') expect(deps.rebuild).not.toHaveBeenCalled();
    });
});

describe('Desktop handoff to a Claude pool without default', () => {
  it('keeps the old account binding on an ordinary cold start after the named pool owner is removed', async () => {
    const task = 'named-pool-task';
    const oldNative = 'named-pool-native';
    const original = 'former-owner';
    h.pools.anthropic = { strategy: 'order', accounts: [account('second')] };
    const providerId = await createSubscriptionProvider('anthropic', original, 'Test pool',
      () => 'aaaaaaaa', undefined, ['second']);
    const binding = { providerId: 'anthropic' as const, accountId: original, via: providerId };
    h.bindings.set(`task:${task}`, binding);
    h.bindings.set(`native:${oldNative}`, binding);
    const nativeStart = vi.fn();
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: nativeStart } as unknown as BaseAgent);

    await expect(agent.startSession({ sessionId: task, providerId, workingDir: '/synthetic-project',
      model: 'claude-sonnet-5-5' })).rejects.toThrow('Subscription account was removed');
    expect(nativeStart).not.toHaveBeenCalled();
    expect(readAccountBinding(`task:${task}`, 'anthropic')).toEqual(binding);
    expect(readAccountBinding(`native:${oldNative}`, 'anthropic')).toEqual(binding);
  });

  it.each([
    { initial: 'unbound', reason: 'manual', candidate: 'same-pool' },
    { initial: 'removed-default', reason: 'quota', candidate: 'same-pool' },
    { initial: 'removed-default', reason: 'quota', candidate: 'signed-out' },
    { initial: 'removed-default', reason: 'quota', candidate: 'different-pool' },
    { initial: 'removed-default', reason: 'quota', candidate: 'outside-grant' },
  ] as const)('starts the replacement only when available ($initial, $reason, $candidate)', async ({
    initial, reason, candidate,
  }) => {
    const task = 'incoming-task';
    const oldNative = 'transferred-native';
    const newNative = 'replacement-native';
    const model = 'claude-sonnet-5-5';
    const history = 'Previous turn on the source computer.';
    const input = 'Continue from there.';
    const workingDir = '/synthetic-project';
    h.pools.anthropic = { strategy: 'order', accounts: [account('second')] };
    if (candidate === 'signed-out') h.read.mockResolvedValue({ authenticated: false });
    if (candidate === 'different-pool') h.placement['anthropic:second'] = 'anthropic-sub-bbbbbbbb';
    const originalBinding = initial === 'removed-default'
      ? { providerId: 'anthropic' as const, accountId: 'default' }
      : undefined;
    if (originalBinding) {
      h.bindings.set(`task:${task}`, originalBinding);
      h.bindings.set(`native:${oldNative}`, originalBinding);
    }
    const bindings = () => [`task:${task}`, `native:${oldNative}`]
      .map(key => readAccountBinding(key, 'anthropic')?.accountId);

    const send = vi.fn(async (_message: unknown) => {});
    const nativeStart = vi.fn(async (_options: StartSessionOptions) =>
      ({ id: newNative, send, close: async () => {} }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: nativeStart } as unknown as BaseAgent);
    const row: AgentSwitchSessionRow = {
      id: task, status: 'active', agentKind: 'cc', model, providerId: 'anthropic',
      agentDeviceId: 'source-computer', remoteHostId: null, orcaRole: null,
      sdkSessionId: 'source-native', workingDir,
    };
    let live: AgentSessionHandle | undefined;
    let pendingHandoff: string | undefined;
    const attempts: Array<{ resume: string | null; bindings: Array<string | undefined>; error?: string }> = [];
    const deps: MakerSessionAgentSwitchHandlerDeps = {
      getSessionRow: async () => ({ ...row }),
      getLiveSession: () => live && { sdkSessionId: live.id, isTurnRunning: () => false },
      closeSession: async () => { await live?.close(); live = undefined; },
      withCloseSuppressed: (_id, run) => run(),
      relocateNativeHistory: async () => oldNative,
      listMessagesForHandoff: async () => [{ role: 'assistant', content: history, createdAt: 1 }],
      applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); },
      setSessionProvider: (_id, providerId) => { row.providerId = providerId; },
      insertBoundaryMessage: async () => 'handoff-boundary',
      applyResumeFallbackAtomically: async () => { row.sdkSessionId = null; },
      setPendingHandoff: (_id, handoff) => { pendingHandoff = handoff; },
      bootstrapSwitchedSession: async () => {
        const resume = row.sdkSessionId;
        let error: string | undefined;
        try {
          live = await agent.startSession({ sessionId: task, providerId: row.providerId,
            workingDir, model, resumeSessionId: resume ?? undefined,
            ...(candidate === 'outside-grant' ? { deviceHosted: {
              workingDir, extraDirs: [], writableDirs: [], platform: 'darwin', shell: '/bin/zsh',
              isGitRepo: false, tunnelUrl: 'http://tunnel.invalid', tunnelToken: 'synthetic-token',
              mcpServers: [], guest: true,
              guestProvider: { providerId: 'other-provider', routeToken: 'synthetic-grant', modelIds: [model] },
            } } : {}),
          });
        } catch (failure) {
          error = failure instanceof Error ? failure.message : String(failure);
          throw failure;
        } finally {
          attempts.push({ resume, bindings: bindings(), error });
        }
      },
      log: { info() {}, warn() {} },
    };

    try {
      const result = await performSessionAgentSwitch(deps, {
        sessionId: task, targetAgentKind: 'claude-code', model, providerId: 'anthropic',
        agentDeviceId: null, applyNow: true,
        ...(reason === 'quota' ? { providerGroupSwitchReason: 'quota-rebalance' as const } : {}),
      });
      if (live && pendingHandoff) {
        const content = prependHandoffToUserMessage(input, pendingHandoff);
        if (typeof content !== 'string') throw new Error('Expected a text handoff');
        await live.send({ type: 'user', content });
      }
      const shouldStart = candidate === 'same-pool';
      expect.soft(result.engineReady, JSON.stringify(attempts)).toBe(shouldStart);
      expect.soft(attempts.map(attempt => attempt.resume)).toEqual([oldNative, null]);
      expect.soft(attempts[0]).toMatchObject({
        bindings: [originalBinding?.accountId, originalBinding?.accountId],
        error: expect.stringMatching(/SUBSCRIPTION_ACCOUNT_UNAVAILABLE|Subscription account was removed/),
      });
      expect.soft(bindings()).toEqual([shouldStart ? 'second' : originalBinding?.accountId, originalBinding?.accountId]);
      expect.soft(readAccountBinding(`native:${newNative}`, 'anthropic')?.accountId).toBe(shouldStart ? 'second' : undefined);
      expect.soft(nativeStart.mock.calls.map(([options]) => options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir))
        .toEqual(shouldStart ? ['anthropic/second'] : []);
      expect.soft(h.read.mock.calls.some(([, directory]) => directory === 'anthropic/default')).toBe(false);
      expect.soft(send.mock.calls).toHaveLength(shouldStart ? 1 : 0);
      if (shouldStart) {
        expect(send).toHaveBeenCalledWith({ type: 'user', content: expect.stringContaining(history) });
        expect(send).toHaveBeenCalledWith({ type: 'user', content: expect.stringContaining(input) });
      }
      if (candidate === 'outside-grant') expect(attempts[1]?.error).toContain('REMOTE_AGENT_PROVIDER_NOT_ALLOWED');
    } finally {
      await live?.close();
    }
  });

  it.each(['new-task', 'bound-resume'] as const)(
    'keeps the original start route for %s', async scenario => {
      const task = 'local-task';
      const native = 'local-native';
      const resumeSessionId = scenario === 'new-task' ? undefined : native;
      const originalBinding = { providerId: 'anthropic' as const, accountId: 'second' };
      if (scenario === 'bound-resume') {
        h.bindings.set(`task:${task}`, originalBinding);
        h.bindings.set(`native:${native}`, originalBinding);
      }
      h.pools.anthropic!.accounts.shift();
      const start = vi.fn(async (_options: StartSessionOptions) => ({ id: native, close: async () => {} }));
      const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: start } as unknown as BaseAgent);
      const handle = await agent.startSession({ sessionId: task, providerId: 'anthropic',
        workingDir: '/synthetic-project', model: 'claude-sonnet-5-5', resumeSessionId });
      try {
        expect(readAccountBinding(`task:${task}`, 'anthropic')).toEqual(originalBinding);
        expect(readAccountBinding(`native:${native}`, 'anthropic')).toEqual(originalBinding);
      } finally {
        await handle.close();
      }
      expect(start.mock.calls.map(([options]) => [options.resumeSessionId, options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir]))
        .toEqual([[resumeSessionId, 'anthropic/second']]);
    },
  );
});

describe('disabled task account recovery before send', () => {
  async function fixture() {
    const original = await acquireSubscriptionAccount('anthropic', 'claude-model', []);
    await original!.bind(['task:task-a', 'native:native-a']);
    original!.release();
    h.pools.anthropic!.accounts[0].paused = true;
    const row = { status: 'active', providerId: 'anthropic', agentKind: 'cc',
      model: 'claude-model', sdkSessionId: 'native-a' } as SessionRowSnapshot;
    const deps = {
      readSession: vi.fn(async () => row),
      isRunning: vi.fn(() => false),
      rebuild: vi.fn(async (_id: string, assertCurrent: () => void) => {
        assertCurrent();
        row.sdkSessionId = null;
      }),
    };
    return { row, deps, original: original! };
  }
  it.each(['paused', 'removed'] as const)('moves a %s task to a usable account while retaining original native history ownership', async cause => {
    const { row, deps } = await fixture();
    if (cause === 'removed') h.pools.anthropic!.accounts.shift();
    expect(await prepareSubscriptionAccountForSend('task-a', deps)).toBe(true);
    expect(row.sdkSessionId).toBeNull();
    expect(h.bindings.get('task:task-a')?.accountId).toBe('second');
    expect(h.bindings.get('native:native-a')?.accountId).toBe('default');
    const resumed = await acquireSubscriptionAccount('anthropic', row.model!, ['task:task-a']);
    expect(resumed?.account.configDir).toBe('anthropic/second');
    resumed?.release();
    await expect(acquireSubscriptionAccount('anthropic', row.model!, ['task:task-a', 'native:native-a']))
      .rejects.toThrow('account changed');
    expect(await prepareSubscriptionAccountForSend('task-a', deps)).toBe(false);
    expect(deps.rebuild).toHaveBeenCalledOnce();
  });
  it('recovers an older Claude task whose original default home has no persisted binding', async () => {
    const { deps } = await fixture();
    h.bindings.clear();
    expect(await prepareSubscriptionAccountForSend('task-a', deps)).toBe(true);
    expect(h.bindings.get('task:task-a')?.accountId).toBe('second');
    expect(h.bindings.has('native:native-a')).toBe(false);
  });
  it.each(['codex', 'cc', 'pi'])('uses the same account transfer for OpenAI %s tasks', async agentKind => {
    const { row, deps } = await fixture();
    row.providerId = 'openai';
    row.agentKind = agentKind;
    h.pools.openai = h.pools.anthropic;
    h.bindings.set('task:task-a', { providerId: 'openai', accountId: 'default' });
    h.bindings.set('native:native-a', { providerId: 'openai', accountId: 'default' });
    expect(await prepareSubscriptionAccountForSend('task-a', deps)).toBe(true);
    expect(h.bindings.get('task:task-a')).toEqual({ providerId: 'openai', accountId: 'second' });
    expect(h.bindings.get('native:native-a')?.accountId).toBe('default');
  });
  it.each(['no-replacement', 'busy', 'rebuild-failed', 'owner-changed', 'target-disabled'] as const)('preserves the original binding on %s', async failure => {
    const { row, deps } = await fixture();
    if (failure === 'no-replacement') h.pools.anthropic!.accounts[1].paused = true;
    if (failure === 'busy') deps.isRunning.mockReturnValue(true);
    if (failure === 'rebuild-failed') deps.rebuild.mockRejectedValueOnce(new Error('disk full'));
    if (failure === 'owner-changed') deps.readSession.mockImplementationOnce(async () => { h.owner = 'other-owner'; return row; });
    if (failure === 'target-disabled') deps.rebuild.mockImplementationOnce(async (_id, assertCurrent) => {
      h.pools.anthropic!.accounts[1].paused = true;
      assertCurrent();
    });
    await expect(prepareSubscriptionAccountForSend('task-a', deps)).rejects.toThrow();
    expect(row.sdkSessionId).toBe('native-a');
    expect(h.bindings.get('task:task-a')?.accountId).toBe('default');
    expect(h.bindings.get('native:native-a')?.accountId).toBe('default');
    if (failure !== 'owner-changed')
      expect((await readSubscriptionPool('anthropic')).accounts.every(a => a.running === 0)).toBe(true);
  });
  it.each(['enabled', 'ssh', 'remote-agent', 'different-provider'] as const)('does not transfer a task when %s', async kind => {
    const { row, deps } = await fixture();
    if (kind === 'enabled') h.pools.anthropic!.accounts[0].paused = false;
    if (kind === 'ssh') row.remoteHostId = 'remote-host';
    if (kind === 'remote-agent') row.agentDeviceId = 'other-computer';
    if (kind === 'different-provider') row.providerId = 'custom';
    expect(await prepareSubscriptionAccountForSend('task-a', deps)).toBe(false);
    expect(deps.rebuild).not.toHaveBeenCalled();
    expect(h.bindings.get('task:task-a')?.accountId).toBe('default');
  });
  it.each((['openai', 'anthropic'] as const).flatMap(provider => [false, true].flatMap(implicit =>
    [false, true].map(clearProvider => ({ provider, implicit, clearProvider })))))(
    'honors first-time pause on a live unpooled $provider task (implicit=$implicit, clear=$clearProvider)', async ({ provider, implicit, clearProvider }) => {
    delete h.pools[provider];
    const send = vi.fn(async () => {});
    const agent = withSubscriptionAccounts({ kind: provider === 'openai' ? 'codex' : 'claude-code',
      startSession: async () => ({ id: 'unpooled-native', send, setModel: async () => {}, close: async () => {} }),
    } as unknown as BaseAgent, { getState: async () => ({ authenticated: true, authSource: 'oauth' }) });
    const handle = await agent.startSession({ ...(implicit ? {} : { providerId: provider }), sessionId: 'unpooled-task',
      deviceHosted: { workingDir: '/controller' },
    } as StartSessionOptions);
    await handle.send({ type: 'user', content: 'before' });
    if (clearProvider) await handle.setModel!(provider === 'openai' ? 'gpt-6' : 'claude-sonnet', { providerId: null });
    await runSubscriptionAccountCommand({ action: 'configure', providerId: provider, accountId: 'default', paused: true });
    await expect(handle.send({ type: 'user', content: 'paused' })).rejects.toThrow('disabled');
    expect(send).toHaveBeenCalledTimes(1);
    await runSubscriptionAccountCommand({ action: 'configure', providerId: provider, accountId: 'default', paused: false });
    await handle.send({ type: 'user', content: 'enabled' });
    expect(send).toHaveBeenCalledTimes(2);
    await handle.close();
  });
  it.each(['api-key', 'custom-default'] as const)('does not attach a subscription pause to an unpooled %s route', async source => {
    delete h.pools.openai;
    const send = vi.fn(async () => {});
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async () => ({
      id: 'unpooled-api', send, close: async () => {},
    }) } as unknown as BaseAgent, {
      getState: async () => ({ authenticated: true, authSource: source === 'api-key' ? 'api-key' : 'oauth' }),
      resolveDefaultProvider: async () => source === 'custom-default' ? 'custom-api' : null,
    });
    const handle = await agent.startSession({ sessionId: 'unpooled-api' } as StartSessionOptions);
    expect(h.pools.openai).toBeUndefined();
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'default', paused: true });
    await handle.send({ type: 'user', content: 'api' });
    expect(send).toHaveBeenCalledTimes(1);
    await handle.close();
  });
  it.each(['anthropic', 'custom-api'])('honors first-time pause after switching from %s to OpenAI', async initial => {
    delete h.pools.openai;
    delete h.pools.anthropic;
    const send = vi.fn(async () => {});
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async () => ({
      id: 'switch-subscription', send, setModel: async () => {}, close: async () => {},
    }) } as unknown as BaseAgent, { getState: async () => ({ authenticated: true, authSource: 'oauth' }) });
    const handle = await agent.startSession({ ...(initial === 'anthropic' ? {} : { providerId: initial }) } as StartSessionOptions);
    const sendNext = handle.send.bind(handle);
    await sendNext({ type: 'user', content: 'before' });
    await handle.setModel!('gpt-6', { providerId: 'openai' });
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'default', paused: true });
    await expect(sendNext({ type: 'user', content: 'paused' })).rejects.toThrow('disabled');
    expect(send).toHaveBeenCalledTimes(1);
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'default', paused: false });
    await sendNext({ type: 'user', content: 'enabled' });
    expect(send).toHaveBeenCalledTimes(2);
    await handle.close();
  });
  it('does not apply a later subscription pause to a handle already switched to an API provider', async () => {
    delete h.pools.openai;
    const send = vi.fn(async () => {});
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: async () => ({
      id: 'unpooled-switch', send, setModel: async () => {}, close: async () => {},
    }) } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'openai' } as StartSessionOptions);
    await handle.setModel!('custom-model', { providerId: 'custom-api' });
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'openai', accountId: 'default', paused: true });
    await handle.send({ type: 'user', content: 'api' });
    expect(send).toHaveBeenCalledTimes(1);
    await handle.close();
  });
  it('blocks the next send on an already-live handle after its account is disabled', async () => {
    const send = vi.fn(async () => {});
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async () => ({
      id: 'native-a', send, close: async () => {},
    }) } as unknown as BaseAgent);
    const handle = await agent.startSession({ providerId: 'anthropic', sessionId: 'task-a' } as StartSessionOptions);
    await runSubscriptionAccountCommand({ action: 'configure', providerId: 'anthropic', accountId: 'default', paused: true });
    await expect(handle.send({ type: 'user', content: 'continue' })).rejects.toThrow('disabled');
    expect(send).not.toHaveBeenCalled();
    await handle.close();
  });
});

describe('shared subscription recovery through controller and account allocation', () => {
  it.each([
    { original: 'default', phase: 'run', boundary: 'group-assigned' },
    { original: 'default', phase: 'retry-after-limit', boundary: 'group-assigned' },
    { original: 'default', phase: 'cold', boundary: 'group-assigned' },
    { original: 'second', phase: 'cold-weekly', boundary: 'group-assigned' },
    { original: 'second', phase: 'cold-weekly', boundary: 'group-assigned-native-only' },
    { original: 'second', phase: 'live-weekly', boundary: 'group-assigned' },
    { original: 'second', phase: 'live-weekly', boundary: 'group-assigned-background' },
    { original: 'second', phase: 'live-weekly', boundary: 'group-assigned-background-retry' },
    { original: 'second', phase: 'reconnect', boundary: 'group-assigned' },
    { original: 'second', phase: 'session-reconnect', boundary: 'group-assigned' },
    { original: 'default', phase: 'run', boundary: 'none' },
    { original: 'default', phase: 'idle-send', boundary: 'none' },
    { original: 'second', phase: 'run', boundary: 'none' },
    { original: 'default', phase: 'run', boundary: 'all-run-limited' },
    { original: 'default', phase: 'cold', boundary: 'none' },
    { original: 'default', phase: 'auth-cold', boundary: 'none' },
    { original: 'default', phase: 'auth-send', boundary: 'none' },
    { original: 'default', phase: 'auth-send', boundary: 'no-spare' },
    { original: 'default', phase: 'auth-pending-start', boundary: 'none' },
    { original: 'default', phase: 'pre-pool', boundary: 'none' },
    { original: 'default', phase: 'pending-start', boundary: 'none' },
    { original: 'default', phase: 'cold', boundary: 'all-limited' },
    { original: 'second', phase: 'cold', boundary: 'old-share' },
    { original: 'second', phase: 'reconnect', boundary: 'none' },
    { original: 'second', phase: 'reconnect', boundary: 'edited-input' },
    { original: 'second', phase: 'reconnect', boundary: 'expired-host-token' },
    { original: 'second', phase: 'session-reconnect', boundary: 'none' },
    { original: 'second', phase: 'session-reconnect', boundary: 'shared-sender' },
    { original: 'second', phase: 'session-reconnect', boundary: 'own-device-sender' },
    { original: 'second', phase: 'session-reconnect', boundary: 'ssh-sender' },
    { original: 'second', phase: 'session-reconnect', boundary: 'host-quit-offline' },
    { original: 'second', phase: 'session-reconnect', boundary: 'connected-idle' },
    { original: 'second', phase: 'session-reconnect', boundary: 'running-target' },
    { original: 'second', phase: 'session-reconnect', boundary: 'cold-target' },
    { original: 'second', phase: 'session-reconnect', boundary: 'codex-target' },
    { original: 'second', phase: 'session-reconnect', boundary: 'pi-target' },
    { original: 'second', phase: 'session-reconnect', boundary: 'remote-session' },
    { original: 'second', phase: 'session-reconnect', boundary: 'remote-orca' },
    { original: 'second', phase: 'session-reconnect', boundary: 'mixed-merge' },
    { original: 'second', phase: 'session-reconnect', boundary: 'ghost-rewrite' },
    { original: 'second', phase: 'session-reconnect', boundary: 'withdraw-before-drain' },
    { original: 'second', phase: 'session-reconnect', boundary: 'stop-during-open' },
    { original: 'second', phase: 'session-reconnect', boundary: 'late-revoke' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-ack-timeout' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-closed-awaiting-ack' },
    { original: 'second', phase: 'session-reconnect', boundary: 'late-owner-change' },
    { original: 'second', phase: 'session-reconnect', boundary: 'late-generation-change' },
    { original: 'second', phase: 'session-reconnect', boundary: 'late-input' },
    { original: 'second', phase: 'session-reconnect', boundary: 'late-stale-input' },
    { original: 'second', phase: 'session-reconnect', boundary: 'late-stop' },
    { original: 'second', phase: 'session-reconnect', boundary: 'new-input-during-open' },
    { original: 'second', phase: 'session-reconnect', boundary: 'close-failed' },
    { original: 'second', phase: 'session-reconnect', boundary: 'close-not-closed' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-start-failed' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-send-rejected' },
    { original: 'second', phase: 'session-reconnect', boundary: 'original-send-rejected' },
    { original: 'second', phase: 'session-reconnect', boundary: 'original-not-written' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-not-written' },
    { original: 'second', phase: 'session-reconnect', boundary: 'original-ack-timeout' },
    { original: 'second', phase: 'session-reconnect', boundary: 'original-accepted' },
    { original: 'second', phase: 'session-reconnect', boundary: 'original-cancel-before-write' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-cancel-before-write' },
    { original: 'second', phase: 'session-reconnect', boundary: 'original-ack-timeout-returned' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-ack-timeout-returned' },
    { original: 'second', phase: 'session-reconnect', boundary: 'replacement-accepted-then-closed' },
    { original: 'second', phase: 'scheduled-reconnect', boundary: 'none' },
    { original: 'second', phase: 'legacy-reconnect', boundary: 'none' },
    { original: 'second', phase: 'reconnect', boundary: 'replacement-id-write-failed' },
    { original: 'second', phase: 'reconnect', boundary: 'boundary-write-failed' },
    { original: 'second', phase: 'reconnect', boundary: 'stop-during-open' },
    { original: 'second', phase: 'reconnect', boundary: 'new-input-during-open' },
    { original: 'second', phase: 'reconnect', boundary: 'registered-input-before-replay-rpc' },
    { original: 'second', phase: 'reconnect', boundary: 'stop-all-during-open' },
    { original: 'second', phase: 'reconnect', boundary: 'stop-all-after-id-write' },
    { original: 'second', phase: 'reconnect', boundary: 'all-limited' },
    { original: 'second', phase: 'reconnect', boundary: 'share-list-unknown' },
    { original: 'second', phase: 'reconnect', boundary: 'late-input' },
    { original: 'second', phase: 'reconnect', boundary: 'late-stop' },
    { original: 'second', phase: 'reconnect', boundary: 'late-route-change' },
    { original: 'second', phase: 'reconnect', boundary: 'late-revoke' },
    { original: 'second', phase: 'cold-weekly', boundary: 'none' },
    { original: 'default', phase: 'run', boundary: 'stopped' },
    { original: 'default', phase: 'run', boundary: 'revoked' },
  ] as const)('$phase: $original with $boundary', async ({ original, phase, boundary }) => {
    h.modelCacheRead.mockRejectedValue(Object.assign(new Error('synthetic missing file'), { code: 'ENOENT' }));
    const a = 'anthropic-sub-aaaaaaaa';
    const b = 'anthropic-sub-bbbbbbbb';
    const liveWeekly = phase === 'live-weekly';
    const weekly = phase.endsWith('reconnect') || phase === 'cold-weekly' || liveWeekly;
    const nextInputDuringOpen = boundary === 'new-input-during-open';
    const nextInputBeforeReplayRpc = boundary === 'registered-input-before-replay-rpc';
    let reachedReplayRpc!: () => void;
    let releaseReplayRpc!: () => void;
    const replayRpcReady = new Promise<void>(resolve => { reachedReplayRpc = resolve; });
    const replayRpcGate = new Promise<void>(resolve => { releaseReplayRpc = resolve; });
    let finishReplayTurn!: () => void;
    const replayTurnGate = new Promise<void>(resolve => { finishReplayTurn = resolve; });
    const supersededDuringOpen = nextInputDuringOpen || boundary === 'stop-during-open' || boundary === 'stop-all-during-open';
    const stopAfterIdWrite = boundary === 'stop-all-after-id-write';
    let receivedReplacementOpen!: () => void;
    let finishReplacementOpen!: () => void;
    const replacementOpened = new Promise<void>(resolve => { receivedReplacementOpen = resolve; });
    const replacementReply = new Promise<void>(resolve => { finishReplacementOpen = resolve; });
    const delayedOffer = boundary.startsWith('late-');
    let recoveryAllowed = true;
    let ownerMatches = true;
    let staleInput = false;
    let runtimeGeneration = 0;
    const replacesStoppedRun = ['replacement-start-failed', 'replacement-send-rejected', 'replacement-accepted-then-closed'].includes(boundary);
    const originalRejected = boundary === 'original-send-rejected';
    const notWritten = boundary === 'original-not-written' || boundary === 'replacement-not-written';
    const originalAckTimeout = boundary === 'original-ack-timeout' || boundary === 'original-ack-timeout-returned';
    const timeoutReturned = boundary.endsWith('ack-timeout-returned');
    const cancelBeforeWrite = boundary.endsWith('cancel-before-write');
    const sessionAbort = new AbortController();
    const returnedCancellation = vi.fn();
    const observeSessionCancellation = (session: Session) => {
      const send = session.send.bind(session);
      vi.spyOn(session, 'send').mockImplementationOnce(async (message, opts) => {
        const result = await send(message, { ...opts, signal: sessionAbort.signal });
        returnedCancellation(result);
        return result;
      });
    };
    const realSendTransport = notWritten || originalAckTimeout || timeoutReturned;
    const originalReconnectSucceeds = boundary.startsWith('original-');
    const targetKind = boundary === 'codex-target' ? 'codex' : boundary === 'pi-target' ? 'pi' : 'claude-code';
    const directFailure = targetKind !== 'claude-code';
    const releaseFailedHead = notWritten || originalRejected || cancelBeforeWrite || (phase === 'session-reconnect' && [
      'late-revoke', 'late-owner-change', 'late-generation-change', 'close-failed', 'close-not-closed',
      'replacement-start-failed', 'replacement-send-rejected',
    ].includes(boundary));
    const closesAwaitingAck = boundary === 'replacement-closed-awaiting-ack';
    const unknownDispatch = originalAckTimeout || boundary === 'replacement-ack-timeout' || timeoutReturned || closesAwaitingAck;
    const receivedBeforeClose = Promise.withResolvers<void>();
    const settleNativeSend = Promise.withResolvers<void>();
    let rejectedSend = false;
    const queueTailBeforeSettlement = releaseFailedHead || unknownDispatch;
    let shareListKnown = boundary !== 'share-list-unknown';
    const published = weekly ? 'anthropic' : boundary === 'old-share' ? b : a;
    const nextAccount = original === 'default' ? 'second' : 'default';
    const model = weekly ? 'claude-opus-5-5' : 'claude-sonnet-5-5';
    const task = `guest-${phase}-${original}-${boundary}`;
    const peer = weekly ? providerShareGuestPeer('fixture-share', 'fixture-member', 'fixture-laptop') : 'share-test-guest';
    const route = 'share:isolated-test';
    const assigned = boundary.startsWith('group-assigned');
    const group = assigned ? normalizeProviderGroupConfig({ autoSwitch: true, members: [
      { kind: 'local' }, { kind: 'share', agentDeviceId: route, providerId: published },
    ] }, 'anthropic') : null;
    const binding = assigned ? { providerId: 'anthropic', memberKey: group!.members.find(m => m.kind === 'share')!.key, at: 1 } : null;
    const senderId = 'local-sender';
    h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')].map(entry => ({ ...entry, limit: 4 })) };
    if (!weekly) h.created[a] = { kind: 'anthropic', name: 'A', account: 'default' };
    h.created[b] = { kind: 'anthropic', name: 'B', account: 'second' };
    h.placement['anthropic:default'] = published === 'anthropic' ? 'anthropic' : a;
    h.placement['anthropic:second'] = published === 'anthropic' ? 'anthropic' : a;
    h.read.mockImplementation(async (_kind: string, dir: string) => ({ authenticated: true, identity: dir }));
    const row: AgentSwitchSessionRow = { id: task, status: 'active', agentKind: 'cc', model,
      providerId: published, agentDeviceId: route, remoteHostId: null, orcaRole: null, sdkSessionId: null };
    const guestSwitch = createProviderGroupGuestSwitch();
    const wireOrder: string[] = [];
    const starts: StartSessionOptions[] = [];
    const received: unknown[] = [];
    const events: AgentEvent[] = [];
    const clients: RemoteAgentRunClient[] = [];
    const limited = new Set<string>();
    let authorized = true;
    let confirmStopped!: () => void;
    const whenStopped = new Promise<void>(resolve => { confirmStopped = resolve; });
    let probeEntered!: () => void;
    let resolveProbe: (() => void) | undefined;
    const probeGate = new Promise<void>(resolve => { probeEntered = resolve; });
    let nativeSequence = 0;
    const pendingStart = phase === 'pending-start' || phase === 'auth-pending-start';
    const agent = withSubscriptionAccounts({ kind: 'claude-code', startSession: async (options: StartSessionOptions) => {
      if (options.sessionId !== hostSessionIdFor(peer, senderId)) starts.push(options);
      if (phase === 'auth-cold' && options.resumeSessionId) throw new AgentNotAuthenticatedError('claude-code');
      if (phase === 'auth-pending-start') throw new AgentStartupCleanupPendingError('not authenticated', { cause: 'not authenticated', whenStopped });
      if (phase === 'pending-start') throw new AgentStartupCleanupPendingError('usage limit exceeded', { cause: 'usage limit exceeded', whenStopped });
      const id = `isolated-native-${++nativeSequence}`;
      const queue: AgentEvent[] = [];
      let ended = false;
      let wake: (() => void) | undefined;
      const emit = (event: AgentEvent) => { queue.push(event); wake?.(); wake = undefined; };
      return { id, agentKind: 'claude-code', model, setInteractionResolver() {}, abort: async () => {},
        send: async (message: unknown) => {
          if ((originalRejected || boundary === 'replacement-send-rejected') && received.length === 1 && !rejectedSend) {
            rejectedSend = true;
            throw new TurnDispatchRejectedError('Fixture provider rejected before dispatch');
          }
          received.push(message);
          if ((closesAwaitingAck || (realSendTransport && unknownDispatch)) && received.length === 2) {
            receivedBeforeClose.resolve();
            await settleNativeSend.promise;
            return;
          }
          const dir = options[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir ?? 'anthropic/default';
          if (phase !== 'idle-send' || !limited.size) emit({ type: 'text', data: { text: 'native started this turn' } } as AgentEvent);
          const terminal = limited.has(dir.split('/').at(-1)!)
            ? { type: 'error', data: { sdkError: 'rate_limit', message: 'usage limit exceeded', isTerminal: true } } as AgentEvent
            : { type: 'done', data: {} } as AgentEvent;
          if (received.length === 2 && (unknownDispatch || boundary === 'replacement-accepted-then-closed')) {
          } else if (nextInputBeforeReplayRpc && dir.endsWith('/default') && received.length === 2) {
            void replayTurnGate.then(() => emit(terminal));
          } else {
            emit(terminal);
          }
        },
        close: async () => { ended = true; wake?.(); },
        events: async function* () {
          while (!ended) {
            if (queue.length) yield queue.shift()!;
            else await new Promise<void>(resolve => { wake = resolve; });
          }
        },
      } as unknown as AgentSessionHandle;
    } } as unknown as BaseAgent);
    let hostNow = Date.now();
    const probeResults: boolean[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot: '/synthetic-shared-pool-integration', isAgentAvailable: () => true,
      ...(weekly ? { now: () => hostNow, readLimits: () => ({ perDevice: 16, total: 64, idleMinutes: 1 }) } : {}),
      isControllerAuthorized: () => authorized, controllerTrust: () => 'guest',
      providerAccess: { resolve: async () => published, isAllowed: () => authorized },
      bindGuestProviderRoute: async () => ({ routeToken: 'synthetic-route', modelIds: [model], release() {} }),
      captureOwner: () => h.owner, isOwnerCurrent: owner => owner === h.owner,
      canSwitchLocalAccount: async input => {
        if (delayedOffer || boundary === 'stopped' || boundary === 'revoked') {
          probeEntered();
          await new Promise<void>(resolve => { resolveProbe = resolve; });
        }
        const available = await canSwitchHostedSubscriptionAccount(
          input.providerId, input.hostSessionId, input.model, undefined, input.nativeSessionId,
        );
        probeResults.push(available);
        return available;
      },
      groupRelay: { plan: async () => null, connect: () => { throw new Error('no remote group member'); },
        noteStartFailure: () => false, noteRunFailure: () => false,
        trackRun: () => ({ setRunning() {}, release() {} }), forget: async () => {} },
      startHosted: input => agent.startSession({ ...input.options, sessionId: input.hostSessionId,
        workingDir: input.shadowDir, deviceHosted: { ...input.workspace, guest: true } } as StartSessionOptions),
    });
    const opens: RemoteAgentOpenPayload[] = [];
    let sendCalls = 0;
    let executorOnline = true;
    const offlineOpen = Promise.withResolvers<void>();
    const failOfflineOpen = Promise.withResolvers<void>();
    const invokeOffline = remoteAgentInvoker(route, async () => {
      offlineOpen.resolve();
      await failOfflineOpen.promise;
      return { ok: false, error: { code: 'DEVICE_OFFLINE', message: 'Fixture executor is offline' } };
    });
    const invokeTimeout = remoteAgentInvoker(route, async () => ({
      ok: false, error: { code: 'DEVICE_LINK_TIMEOUT', message: 'Fixture send acknowledgement timed out' },
    }));
    const enteredTransport = Promise.withResolvers<void>();
    const socket = Object.assign(new EventEmitter(), {
      bufferedAmount: 0,
      send: (data: string) => {
        const frame = JSON.parse(data) as Envelope;
        if (frame.kind === 'invoke' && frame.id) onSocketWrite?.(frame.id);
      },
      close: () => {},
    });
    let onSocketWrite: ((id: string) => void) | undefined;
    const writtenRequestIds = new Set<string>();
    const transportDevice = 'fixture-transport-peer';
    const relayFrame = (envelope: Omit<Envelope, 'v'>) => socket.emit('message', JSON.stringify({
      v: PROTOCOL_VERSION, ...envelope,
    }));
    const transport = realSendTransport ? new DeviceLinkClient({
      getWsUrl: () => 'ws://fixture.invalid',
      getToken: async () => 'fixture-token',
      getHello: () => ({ deviceName: 'Fixture', platform: 'darwin', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: () => socket,
      timing: { pingIntervalMs: 600_000 },
    }) : undefined;
    const invokeViaClient = transport && remoteAgentInvoker(transportDevice, (device, channel, args, opts) =>
      transport.invoke(device, { channel, args }, 100, opts));
    const poller = new RemoteAgentPoller(async (args, invokeOptions) => {
      const request = JSON.parse(JSON.stringify(args[0]));
      if (invokeViaClient && request.op === 'call' && request.method === 'send' && sendCalls === 1
        && !onSocketWrite) {
        onSocketWrite = id => {
          if (writtenRequestIds.has(id)) return;
          writtenRequestIds.add(id);
          sendCalls++;
          void host.handle(peer, request);
          if (timeoutReturned) sessionAbort.abort();
        };
        socket.bufferedAmount = notWritten ? 700 * 1024 : 0;
        try {
          return await invokeViaClient(args, { beforeDispatch: () => {
            invokeOptions?.beforeDispatch?.();
            enteredTransport.resolve();
          } });
        } finally {
          socket.bufferedAmount = 0;
        }
      }
      if (nextInputBeforeReplayRpc && opens.length === 3 && sendCalls === 1
        && request.op === 'call' && request.method === 'send') {
        expect(invokeOptions?.beforeDispatch).toBeTypeOf('function');
        reachedReplayRpc();
        await replayRpcGate;
      }
      if (executorOnline) invokeOptions?.beforeDispatch?.();
      if (request.op === 'open') {
        if (request.payload.json.sessionId !== senderId) opens.push(request.payload.json);
        if (boundary === 'expired-host-token' && request.payload.json.groupSwitchToken) {
          hostNow += GROUP_SWITCH_TOKEN_TTL_MS + 1;
        }
      }
      if (!executorOnline) return invokeOffline(args, invokeOptions);
      if (request.op === 'call' && request.method === 'send') sendCalls++;
      const response = await host.handle(peer, request);
      if (unknownDispatch && sendCalls === 2 && request.op === 'call' && request.method === 'send') {
        if (!closesAwaitingAck) return invokeTimeout(args);
        await receivedBeforeClose.promise;
        try {
          await host.abortAll('navigation');
        } finally {
          settleNativeSend.resolve();
        }
      }
      if (supersededDuringOpen && opens.length === 3 && request.op === 'open' && request.payload.json.groupSwitchToken) {
        receivedReplacementOpen();
        await replacementReply;
      }
      return JSON.parse(JSON.stringify(response ?? null));
    });
    let active!: RemoteAgentRunClient;
    let remoteHandle: AgentSessionHandle | undefined;
    let guestSession: Session | undefined;
    const guestLog: Logger = {
      trace() {}, debug() {}, info: vi.fn(), warn: vi.fn(), error() {}, fatal() {}, child: () => guestLog,
    };
    const openRemote = async (resumeSessionId?: string) => {
      remoteHandle = await startRemoteAgentSession('claude-code', {
        sessionId: task, workingDir: '/controller/work', model, providerId: published, resumeSessionId,
      }, {
        poller, invoke: poller.invoke, rgPath: 'rg', newId: randomUUID, log: guestLog,
        ...(assigned ? { groupAssigned: true } : {}),
        recoverSharedReconnect: true,
        prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
        collectProjectFiles: async () => [], isGitRepo: async () => false,
        groupSwitch: { token: guestSwitch.takeForOpen(task), offer: token => {
          wireOrder.push('token'); guestSwitch.offer(task, token);
        } },
      });
      row.sdkSessionId = remoteHandle.id;
      guestSwitch.release(task);
      return remoteHandle;
    };
    let handoff = '';
    const open = async (resume?: string) => {
      active = new RemoteAgentRunClient(randomUUID(), poller, {
        onEvent: event => { events.push(event as AgentEvent); wireOrder.push((event as AgentEvent).type); },
        onState: state => takeGroupSwitchState(state, token => { wireOrder.push('token'); guestSwitch.offer(task, token); }),
        onRequest: async () => ({ type: 'callback', value: undefined }), onWs() {}, onClosed() {},
      }, randomUUID);
      clients.push(active);
      try {
        const result = await active.open('claude-code', { sessionId: task, virtualWorkspace: true,
          ...(assigned ? { groupAssigned: true } : {}),
          options: { model, providerId: published, ...(resume ? { resumeSessionId: resume } : {}) },
          acceptsGroupSwitch: true, ...(guestSwitch.takeForOpen(task) ? { groupSwitchToken: guestSwitch.takeForOpen(task) } : {}),
          workspace: { workingDir: '/controller/work', platform: 'darwin', shell: 'bash' },
          projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [] });
        row.sdkSessionId = result.id as string;
        guestSwitch.release(task);
      } catch (error) { wireOrder.push('start-failed'); throw error; }
    };
    const relocate = async (isCurrent = () => true, deferSharedCommit?: true) => {
      expect(isCurrent()).toBe(true);
      if (!weekly) await active.close('close', 'navigation');
      const relocated = await relocateForFreshStart({
        getSessionRow: async () => ({ ...row }),
        listMessagesForHandoff: async () => [{ role: 'user', content: 'Keep the codeword PINEAPPLE-42.', createdAt: 1 },
          { role: 'assistant', content: 'Previous work is complete; continue remaining work.', createdAt: 2 }],
        applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); }, setSessionProvider() {},
        insertBoundaryMessage: async () => 'boundary', setPendingHandoff: (_id, text) => { handoff = text; },
        applyResumeFallbackAtomically: async () => {}, log: { info() {}, warn() {} },
      }, { sessionId: task, agentDeviceId: route, providerId: published, sharedRelocation: true, deferSharedCommit,
        assertCurrent: () => { if (!isCurrent()) throw new Error('superseded'); } });
      expect(relocated.nativeId).toBeNull();
      if (!deferSharedCommit) expect(row.sdkSessionId).toBeNull();
      return relocated;
    };
    const continueSession = vi.fn(async () => {
      if (weekly) {
        const fresh = await openRemote();
        const message = prependHandoffToUserMessage('Continue remaining work.', handoff);
        if (typeof message !== 'string') throw new Error('Expected a text handoff');
        await fresh.send({ type: 'user', content: message });
        for await (const event of fresh.events()) {
          events.push(event);
          if (event.type === 'done') break;
        }
        return 'resumed' as const;
      }
      await open();
      await active.call('send', [prependHandoffToUserMessage({ type: 'user', content: 'Continue remaining work.' }, handoff)]);
      return 'resumed' as const;
    });
    const fallback = vi.fn();
    const directory = createProviderGroupDirectory({ listLocalProviders: async () => [], localDeviceName: () => 'guest',
      listDevices: async () => [], readDeviceProviders: async () => [], listReceivedShares: () => [],
      isMobilePlatform: () => false, now: Date.now });
    const router = createProviderGroupRouter({ directory, readGroup: () => null, listBindings: () => ({}),
      isTurnRunning: () => false, now: Date.now});
    const service = createProviderGroupService({ router, directory, readGroup: () => group,
      readBinding: () => binding, writeBinding: async () => {}, isReleased: () => false, markReleased: async () => {},
      readSessionRow: async () => ({ ...row, agentDeviceId: row.agentDeviceId ?? null, agentKind: 'claude-code' }), resolveImplicitProvider: async () => published,
      persistRoute: async () => {}, hasAssistantHistory: async () => true, isFailoverEligible: async () => true,
      leaseRecovery: () => ({}), isLeaseCurrent: () => true, rearmContinue: () => 2, cancelContinue() {},
      switchAgentLocation: async (_id, _route, opts) => { await relocate(opts?.isCurrent); },
      isTurnRunning: () => false, hasLiveSession: () => true, continueSession, fallback,
      readResetAt: () => null, now: Date.now, sleep: async () => {}, guestSwitch, log: { info() {}, warn() {} },
    });
    let restoreBackgroundCommand: (() => void) | undefined;
    if (weekly) vi.useFakeTimers({ toFake: boundary === 'host-quit-offline' || realSendTransport
      ? ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']
      : ['Date', 'setInterval', 'clearInterval'] });
    try {
      if (transport) {
        transport.start();
        await vi.advanceTimersByTimeAsync(1);
        socket.emit('open');
        relayFrame({ kind: 'hello-ack', payload: { serverProtocolVersion: PROTOCOL_VERSION,
          deviceId: 'fixture-transport-self', userId: 'fixture-transport-account' } });
        transport.onFrame(frame => {
          if (frame.kind === 'link-open' && frame.src && frame.id) {
            transport.sendLinkAccept(frame.src, frame.id, { appVersion: '1', allowlistHash: 'fixture' });
          }
        });
        relayFrame({ kind: 'link-open', src: transportDevice, id: 'fixture-link', payload: {
          appVersion: '1', controllerName: 'Fixture', protocolVersion: PROTOCOL_VERSION,
          capabilities: [DEVICE_LINK_CAPABILITY_RELIABLE_TRANSPORT], transportStreamId: 'fixture-stream', transportBaseSeq: 1,
        } });
        await vi.advanceTimersByTimeAsync(0);
      }
      const hostTask = hostSessionIdFor(peer, task);
      if (phase !== 'pre-pool') h.bindings.set(`task:${hostTask}`, {
        providerId: 'anthropic', accountId: original, ...(weekly ? {} : { via: published }),
      });
      else delete h.pools.anthropic;
      if (weekly) {
        const originalHandle = await openRemote();
        const oldNative = originalHandle.id;
        guestSession = new Session({ id: task, agentKind: targetKind, permissionMode: 'bypassPermissions', workDir: '/controller/work',
          agentDeviceId: route, handle: originalHandle, capabilities: {} as never, logger: guestLog });
        const session = guestSession;
        const settled = new Promise<void>(resolve => session.onEvent(event => { if (event.type === 'done') resolve(); }));
        await session.send('Keep the codeword PINEAPPLE-42.');
        await settled;

        let checkBackgroundCommand: ((replacement: Session) => void) | undefined;
        const retryWithBackgroundCommand = boundary === 'group-assigned-background-retry';
        if (boundary === 'group-assigned-background' || retryWithBackgroundCommand) {
          const command = { taskId: 'build', taskType: 'local_bash', backgroundCommandKind: 'work' } as const;
          let owner: RemoteExecutor | undefined;
          const list = vi.spyOn(RemoteExecutor.prototype, 'listActiveBackgroundTasks').mockImplementation(function (this: RemoteExecutor) {
            owner ??= this;
            return owner === this ? [command] : [];
          });
          const transfer = vi.spyOn(RemoteExecutor.prototype, 'transferBackgroundJobsTo')
            .mockImplementation(function (this: RemoteExecutor, target) {
              expect(this).toBe(owner);
              owner = target;
            });
          const close = vi.spyOn(RemoteExecutor.prototype, 'close');
          restoreBackgroundCommand = () => { close.mockRestore(); transfer.mockRestore(); list.mockRestore(); };
          expect(session.listBackgroundTasks()).toEqual([command]);
          const source = owner!;
          checkBackgroundCommand = replacement => {
            expect(replacement).not.toBe(session);
            expect(transfer).toHaveBeenCalledOnce();
            expect(owner).not.toBe(source);
            expect(close.mock.contexts).toEqual([source]);
            expect(transfer).toHaveBeenCalledBefore(close);
            expect(source.listActiveBackgroundTasks()).toEqual([]);
            expect(replacement.listBackgroundTasks()).toEqual([command]);
            expect(getHeldCommands(task)).toBeUndefined();
          };
        }
        const connectedTarget = boundary === 'connected-idle' || boundary === 'cold-target';
        const resetAtMs = Date.now() + 3 * 86_400_000;
        if (boundary === 'host-quit-offline') {
          await host.abortAll('app-quit');
          await vi.advanceTimersByTimeAsync(5_000);
          await vi.waitFor(() => expect(session.hasReclaimedSharedRun()).toBe(true));
          expect(host.limitUsage().total).toBe(0);
          executorOnline = false;
        } else if (!connectedTarget && !liveWeekly) {
          hostNow += 61_000;
          await vi.advanceTimersByTimeAsync(5_000);
          await vi.waitFor(() => expect(guestLog.info).toHaveBeenCalledWith(
            'remote agent connection released by the other computer', expect.any(Object)));
          expect(host.limitUsage().total).toBe(0);
          hostNow += 13 * 60 * 60_000;
          await vi.advanceTimersByTimeAsync(5_000);
          vi.mocked(guestLog.info).mockClear();
        }
        if (!connectedTarget && boundary !== 'host-quit-offline') {
          if (boundary !== 'running-target' && !originalReconnectSucceeds) {
            if (!liveWeekly) {
              const exhausted = await acquireSubscriptionAccount(published, model, [], true, { accountId: original, remote: true });
              expect(exhausted!.observeFailure({ sdkError: 'rate_limit', usageResetAt: resetAtMs }, model, 'run')).toBe(true);
              exhausted!.release();
            }
            h.usage.mockImplementation(async (_kind: string, dir: string) => ({ claudeUsage: {
              updatedAt: Date.now(), fiveHour: dir.endsWith('/second') ? null : { utilization: 11, resetsAt: Date.now() / 1000 + 3600 },
              sevenDay: { utilization: dir.endsWith('/second') ? 100 : 3, resetsAt: resetAtMs / 1000 },
              scoped: [{ utilization: 0, resetsAt: resetAtMs / 1000, modelDisplayName: 'Fable', modelId: null }],
            } }));
            await refreshSubscriptionPool(published, true);
            const view = await readSubscriptionSessionAccount('anthropic',
              { sessionId: hostTask, model, routeProviderId: published }, { remote: true });
            expect(view).toMatchObject({ state: 'bound', account: { blocked: true, switchAvailable: true, status: 'limited' } });
            expect(view).not.toHaveProperty('replacementProviderId');
          }
        }

        let live: Session | undefined = session;
        session.onStatusChange(status => {
          if (status === 'closed' && live === session) live = undefined;
        });
        if (boundary === 'original-ack-timeout-returned') observeSessionCancellation(session);
        const persisted: string[] = [];
        const persistedError = vi.fn(() => {
          if (boundary === 'host-quit-offline') executorOnline = true;
        });
        const onUsageLimitedTurnError = vi.fn();
        const bootstrapped = vi.fn();
        const accepted = vi.fn();
        const emitProjection = vi.fn();
        if (boundary === 'all-limited') {
          const spare = await acquireSubscriptionAccount(published, model, [], true, { accountId: nextAccount, remote: true });
          expect(spare!.observeFailure({ sdkError: 'rate_limit', usageResetAt: resetAtMs }, model, 'run')).toBe(true);
          spare!.release();
        }
        if (phase === 'cold-weekly' || boundary === 'cold-target') {
          await session.close();
          live = undefined;
          if (boundary === 'group-assigned-native-only') {
            expect(h.bindings.delete(`task:${hostTask}`)).toBe(true);
            expect(h.bindings.get(`native:${oldNative}`)?.accountId).toBe(original);
            expect(await canSwitchHostedSubscriptionAccount(published, hostTask, model)).toBe(false);
          }
        }
        let coordinator: AgentInputCoordinator;
        let holdEditedInput = boundary === 'edited-input' || boundary === 'mixed-merge'
          || boundary === 'withdraw-before-drain';
        const attach = (current: Session) => {
          current.onEvent(event => {
            events.push(event);
            if (event.type === 'done') coordinator.onTurnEvent(task, 'done', undefined, undefined, event);
            if (closesAwaitingAck && event.type === 'error') {
              const data = event.data as { isTerminal?: boolean; message?: string };
              if (data.isTerminal) coordinator.onTurnEvent(task, 'error', data.message, undefined, event);
            }
          });
        };
        const insertBoundary = vi.fn(async (_id: string, body: MessageWriteBody, options: MessageWriteOptions) =>
          writeSharedAccountBoundary({ ...row, clearedAt: null }, body, {
            ...options,
            beforePublish: async () => {
              await options.beforePublish?.();
              if (boundary === 'boundary-write-failed') throw new Error('Synthetic handoff write failure');
            },
          }));
        const history = () => [
          { role: 'user', content: 'Keep the codeword PINEAPPLE-42.', createdAt: 1 },
          { role: 'assistant', content: 'Previous work is complete; continue remaining work.', createdAt: 2 },
          ...persisted.map(clientId => ({ role: 'user', content: 'Continue.', clientId, createdAt: 3 })),
        ];
        const stopAllHandlers = new Map<string, IpcHandler>();
        const maker = {
          getSession: () => live,
          closeSession: async () => { await live?.close(); live = undefined; },
          closeSessionIfCurrent: async (current: Session) => {
            if (bootstrapped.mock.calls.length === 0 && boundary === 'close-failed') throw new Error('Fixture close failed');
            if (bootstrapped.mock.calls.length === 0 && boundary === 'close-not-closed') return 'busy';
            if (live !== current || !await current.closeIfIdle()) return 'busy';
            live = undefined;
            return 'closed';
          },
        };
        const wiring = sharedAccountRegisterWiring({
          maker,
          persistAndHydrateSessionProvider: async () => {
            if (stopAfterIdWrite && opens.length === 3) {
              receivedReplacementOpen();
              await replacementReply;
            }
          },
          providerGroupService: service,
          providerShareAccessEpoch: () => recoveryAllowed ? 0 : 1,
          sessionRuntimeControlOwnerEpochMatches: () => ownerMatches,
          getSessionRuntimeControlSnapshot: () => ({ generation: runtimeGeneration }),
          findReceivedShareForExecution: () => ({ status: authorized ? 'active' : 'revoked' }),
          findReceivedShare: () => shareListKnown ? { status: authorized ? 'active' : 'revoked' } : null,
          getProviderGroupGuestSwitch: () => guestSwitch,
          getSessionRowSnapshotStrict: async () => ({ ...row, clearedAt: null }),
          setSdkSessionId: id => { row.sdkSessionId = id; },
          listMessagesForAgentHandoff: async () => history(),
          createDbMessage: insertBoundary,
          agentSwitchDeps: {
            getSessionRow: async () => ({ ...row }),
            listMessagesForHandoff: async () => history(),
            applyAgentSwitchToDb: async (_id: string, patch: object) => { Object.assign(row, patch); },
            setSessionProvider() {},
            insertBoundaryMessage: async () => 'cold-boundary',
            setPendingHandoff: (_id: string, note: string) => { handoff = note; },
            log: guestLog,
          },
          createSessionWithRuntimePlugins: async (opts: StartSessionOptions) => {
            const firstReplacement = replacesStoppedRun && bootstrapped.mock.calls.length === 1;
            if ((firstReplacement && boundary === 'replacement-start-failed') || retryWithBackgroundCommand)
              throw new Error('Fixture replacement startup failed');
            const handle = await openRemote(opts.resumeSessionId);
            if (boundary === 'replacement-id-write-failed') {
              row.sdkSessionId = oldNative;
              await handle.close({ reason: 'navigation' });
              throw new Error('Synthetic native ID write failure');
            }
            live = guestSession = new Session({ id: task, agentKind: 'claude-code', permissionMode: 'bypassPermissions',
              workDir: '/controller/work', agentDeviceId: route, handle, capabilities: {} as never, logger: guestLog });
            if (boundary === 'replacement-ack-timeout-returned' && bootstrapped.mock.calls.length === 1) {
              observeSessionCancellation(live);
            }
            if (firstReplacement && boundary === 'replacement-accepted-then-closed') {
              const replacement = live;
              const nativeSend = replacement.send.bind(replacement);
              vi.spyOn(replacement, 'send').mockImplementationOnce(async (...args) => {
                const result = await nativeSend(...args);
                await replacement.close();
                return result;
              });
            }
            attach(live);
            return live;
          },
        });
        registerSharedAccountStopAll({
          createElectronIpcHandlerRegistry: () => ({ handle: (channel: string, handler: IpcHandler) => stopAllHandlers.set(channel, handler) }),
          registerStopSessionBackgroundTasksHandler, maker, providerGroupService: service,
          clearClaudeSessionBackgroundActivity() {}, resetAutomaticRecoveryForExplicitStop() {}, pauseGoalBeforeExplicitStop() {},
        });
        const { sendToAgentAccepted } = sharedAccountSendTransaction({
          ...wiring,
          getSession: () => live,
          readScheduledPermissions: async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false }),
          peekPendingHandoff: async () => handoff || null,
          consumePendingHandoff: () => { handoff = ''; },
          createDbMessage: async (_id, msg) => { persisted.push(msg.clientId); },
          reconcileCreateOptsWithDb: async (_id, opts) => {
            opts.agentDeviceId = route;
            opts.providerId = published;
            opts.resumeSessionId = row.sdkSessionId ?? undefined;
          },
          onSharedReconnectClaimed: (id, clientId) => coordinator.markSharedReconnectPending(id, clientId),
          onSharedReconnectFinished: (id, clientId) => coordinator.clearSharedReconnectPending(id, clientId),
          bootstrapSession: async (...args) => {
            bootstrapped();
            return wiring.bootstrapSession(...args);
          },
        });
        if (phase === 'legacy-reconnect') {
          const handlers = new Map<string, IpcHandler>();
          registerMakerSessionSendHandler({ handle: (channel, handler) => handlers.set(channel, handler) }, {
            sendToAgentAccepted: (id, message, opts, sendOptions) => sendToAgentAccepted(id, message, opts, sendOptions),
          });
          await expect(handlers.get(MAKER_INVOKE.SEND)!(null, task, 'Continue.')).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
          expect(guestSwitch.hasOffer(task)).toBe(true);
          expect(wireOrder).toEqual(['token']);
          expect(opens).toHaveLength(2);
          expect(sendCalls).toBe(1);
          expect(received).toHaveLength(1);
          expect(bootstrapped).not.toHaveBeenCalled();
          return;
        }
        const send = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (...args) => {
          const dispatch = async () => {
            const [id, message, createOpts, opts] = args;
            const recovery = opts.reconnectRecovery;
            return (await sendToAgentAccepted(id, message, createOpts, boundary === 'late-stale-input' && recovery
              ? { ...opts, reconnectRecovery: { ...recovery, isCurrent: () => !staleInput && recovery.isCurrent() } }
              : opts)).outcome;
          };
          return boundary === 'host-quit-offline' || liveWeekly ? withSendToSessionLock(args[0], dispatch) : dispatch();
        });
        coordinator = new AgentInputCoordinator({
          closeSessionForRebuild: async () => {},
          sendToAgent: send, steerToAgent: async () => {}, abortSession: async () => {},
          touchUserSend: async () => {}, createUserMessage: vi.fn(),
          isTurnRunning: () => holdEditedInput || (live?.isTurnRunning() ?? false), hasPendingInteraction: () => false,
          getAgentKind: () => 'claude-code', getSdkSessionId: async () => live?.sdkSessionId,
          getTurnGeneration: () => live?.getTurnGeneration() ?? null, getTurnSessionIdentity: () => live ?? null,
          emitProjection, persistTerminalSendError: persistedError, onUsageLimitedTurnError,
          ...(cancelBeforeWrite ? {
            beforeDispatchUserTurn: async (_id, item) => {
              if (item.clientId === 'after-idle' && (boundary === 'original-cancel-before-write' || bootstrapped.mock.calls.length === 1)) {
                expect(live?.cancelPendingSend()).toBe(true);
              }
            },
          } : {}),
          onAcceptedQueuedMessage: async (id, item) => {
            accepted(id, item);
            if (queueTailBeforeSettlement && item.clientId === 'after-idle') {
              coordinator.enqueue(task, { ...inputItem('queued-tail', 'Pending separate input.'),
                origin: { kind: 'session', senderSessionId: 'another-task', displayText: 'Pending separate input.' } });
            }
          },
          ...(boundary === 'ghost-rewrite' ? {
            screenUserMessage: async () => ({
              action: 'rewrite' as const, ghostId: 'fixture', ghostName: 'Fixture', text: 'Rewritten input.',
            }),
          } : {}),
        }, () => {
          if (!liveWeekly || !live?.sdkSessionId || live.hasReclaimedSharedRun()) return undefined;
          const recovery = wiring.captureSharedReconnectRecovery?.(live);
          return recovery ? { session: live, nativeId: live.sdkSessionId, recovery } : undefined;
        });
        const registeredInput = nextInputBeforeReplayRpc ? createInputEnqueueHarness(coordinator, { remote: false }) : undefined;
        const inputItem = (clientId: string, body: string) => ({
          clientId, text: body, persistedContent: body, model, effort: 'medium',
          permissionMode: 'default', workingDir: '/controller/work',
          createOpts: { agentKind: 'claude-code', model, workingDir: '/controller/work', permissionMode: 'bypassPermissions' },
          ...(phase === 'scheduled-reconnect' ? {
            origin: { kind: 'scheduler', scheduleId: 'fixture-schedule', scheduleName: 'Fixture', runId: 'fixture-run' },
          } : {}),
          chatMessage: { clientId, role: 'user', content: body, isStreaming: false, createdAt: new Date().toISOString() },
        }) satisfies Parameters<AgentInputCoordinator['enqueue']>[1];
        const enqueue = (clientId: string, body: string) => coordinator.enqueue(task, inputItem(clientId, body), {
          manualUiSend: phase !== 'scheduled-reconnect',
        });
        if (phase === 'session-reconnect') {
          let nextToolClientId = 'after-idle';
          let sender: Session | undefined;
          const toolPorts = {
            isDeviceLinkInvoke, isProviderShareAgentDeviceId,
            maker: {
              ...maker,
              getSession: (id: string) => id === task ? live : id === senderId
                ? sender ?? { id, agentDeviceId: null, remoteHostId: null, getStatus: () => 'active' } : undefined,
              getSessionMeta: async (id: string) => ({
                id, agentKind: id === task ? targetKind : 'claude-code', workDir: '/controller/work', model, sdkSessionId: row.sdkSessionId,
              }),
            },
            getSessionRowSnapshot: async () => ({ ...row, status: 'active', title: 'Target', userSendAt: null }),
            buildCreateOptsForQueuedSession: async () => inputItem('after-idle', 'Continue.').createOpts,
            inputCoordinator: coordinator,
            createId: () => nextToolClientId,
            ...(boundary === 'host-quit-offline' ? {
              sendToSessionLocks, trackSendToSessionLockRun, waitForSendToSessionLock,
            } : {}),
            persistUserTurnMessage: async (_id: string, msg: { clientId: string }) => { persisted.push(msg.clientId); },
            buildCreateOptsWithStderr: (opts: object) => opts,
            synthesizeOrcaVendorOptionsFromDb: async () => {},
            readSessionExtraDirsFromDb: async () => [],
            readSessionWritableDirsFromDb: async () => [],
            ensureRemoteReadyForSessionStart: async () => {},
            bootstrapSession: async (opts: Parameters<typeof wiring.bootstrapSession>[0]) =>
              wiring.bootstrapSession({ ...opts, agentDeviceId: route }),
            markOrcaRoleIfNeeded: async () => {},
            sendUserMessageWithAwaitedGitBaseline: (current: Session, msg: string, _id: string, opts: SendOptions) =>
              current.send(msg, opts),
          };
          const sendTool = sharedAccountSessionTool(senderId, toolPorts);
          const sendFromHostedTask = async (agentDeviceId: string) => {
            const tunnel = Promise.withResolvers<TunnelHandlers['http']>();
            const bridgeUrl = 'http://mcp.invalid/fixture-sender';
            let bridgeTool: typeof sendTool | undefined;
            const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
              expect(url).toBe(bridgeUrl);
              expect(init?.body).toBeInstanceOf(Uint8Array);
              const params = JSON.parse(Buffer.from(init?.body as Uint8Array).toString()).params;
              expect(params.name).toBe('send_to_session');
              if (!bridgeTool) throw new Error('Missing hosted task MCP bridge');
              return Response.json(await bridgeTool(params.arguments.target_session_id, params.arguments.message));
            });
            try {
              h.captureTunnelHttp = tunnel.resolve;
              const handle = await startRemoteAgentSession('claude-code', {
                sessionId: senderId, workingDir: '/controller/work', model, providerId: published,
              }, {
                poller, invoke: poller.invoke, rgPath: 'rg', newId: randomUUID,
                prepareMcp: async ({ opts }) => {
                  expect(opts.sessionId).toBe(senderId);
                  bridgeTool = sharedAccountSessionTool(opts.sessionId!, toolPorts);
                  return { servers: new Map([['cindy_helper', { url: bridgeUrl, headers: {} }]]), dispose() {} };
                },
                collectProjectFiles: async () => [], isGitRepo: async () => false,
              });
              h.captureTunnelHttp = undefined;
              sender = new Session({ id: senderId, agentKind: 'claude-code', permissionMode: 'bypassPermissions',
                workDir: '/controller/work', agentDeviceId, handle, capabilities: {} as never, logger: guestLog });
              const http = await tunnel.promise;
              const response = await http({
                method: 'POST', path: '/mcp/cindy_helper',
                headers: [['content-type', 'application/json']],
                body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
                  params: { name: 'send_to_session', arguments: { target_session_id: task, message: 'Continue.' } } })),
              }, new AbortController().signal);
              expect(response.status).toBe(200);
              return JSON.parse(response.body!.toString());
            } finally {
              h.captureTunnelHttp = undefined;
              await sender?.close();
              fetch.mockRestore();
            }
          };
          const sendFromSshTask = async () => {
            const host = { id: 'fixture-ssh-host' } as RemoteHost;
            const handle = {
              id: 'ssh-native', agentKind: 'claude-code', model, send: vi.fn(), close: async () => {},
              setInteractionResolver() {},
            } as unknown as AgentSessionHandle;
            sender = new Session({ id: senderId, agentKind: 'claude-code', permissionMode: 'bypassPermissions',
              workDir: '/controller/work', remoteHostId: host.id, handle, capabilities: {} as never, logger: guestLog });
            const registered = new Map<string, LiziMcpSessionContext>();
            const bridge = {
              instanceId: 'fixture-bridge',
              registerSessionCtx: (id: string, context: LiziMcpSessionContext) => registered.set(id, context),
              unregisterSessionCtx: (id: string) => registered.delete(id),
            } as unknown as CodexHttpBridge;
            const injected = await buildCcRemoteHttpMcpServers({
              host, sessionId: sender.id, sessionInstanceId: sender.instanceId, workingDir: sender.workDir, vendorOptions: {},
            }, {
              ensureBridgeStarted: async () => ({ port: 38080, serverNames: ['cindy_helper'], bridge }),
              ensureForward: async () => 47921,
              getBridgeToken: () => 'fixture-ssh-bridge-token',
            });
            try {
              const url = new URL(injected.servers.cindy_helper.url);
              const context = registered.get(url.searchParams.get('session') ?? '');
              expect(context).toMatchObject({ sessionId: sender.id, sessionInstanceId: url.searchParams.get('instance'),
                remoteHostId: host.id, mcpCallerAttested: true });
              if (!context?.sessionId) throw new Error('Missing SSH MCP session context');
              return await sharedAccountSessionTool(context.sessionId, toolPorts)(task, 'Continue.');
            } finally {
              injected.cleanup();
              await sender.close();
            }
          };
          const remoteInput = createInputEnqueueHarness(coordinator, { remote: true });
          if (boundary === 'running-target') {
            attach(session);
            const reserved = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const busySend = session.send('A turn is already being sent.', { onAccepted: async () => {
              reserved.resolve();
              await release.promise;
            } });
            try {
              await reserved.promise;
              expect(session.isTurnRunning()).toBe(true);
              expect(session.hasReclaimedSharedRun()).toBe(true);
              await expect(sendTool(task, 'Continue.')).resolves.toMatchObject({
                ok: true, wake_kind: 'queued', queued_message_id: 'after-idle',
              });
              expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).toEqual(['after-idle']);
              expect(send).not.toHaveBeenCalled();
            } finally {
              release.resolve();
              await busySend;
            }
            await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
            await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
            expect(send.mock.calls[0][3].reconnectRecovery).toBeUndefined();
            expect(persisted).toEqual(['after-idle']);
            return;
          }
          const origin = boundary === 'remote-orca' ? { kind: 'orca' as const, senderLabel: 'Lead' }
            : { kind: 'session' as const, senderSessionId: 'local-sender', displayText: 'Continue.' };
          if (boundary === 'remote-session' || boundary === 'remote-orca') {
            await remoteInput.enqueue({}, task, { ...inputItem('after-idle', 'Continue.'), origin });
          } else {
            const sendFromSender = {
              'shared-sender': () => sendFromHostedTask(route),
              'own-device-sender': () => sendFromHostedTask('fixture-own-executor'),
              'ssh-sender': sendFromSshTask,
            };
            const receipt = boundary in sendFromSender
              ? await sendFromSender[boundary as keyof typeof sendFromSender]()
              : await sendTool(task, 'Continue.');
            if (directFailure) {
              expect(receipt, JSON.stringify(receipt)).toMatchObject({ ok: false, errorCode: 'INTERNAL' });
              expect(receipt).not.toHaveProperty('queued_message_id');
              expect(session.hasReclaimedSharedRun()).toBe(true);
              expect(coordinator.getProjection(task)).toMatchObject({ pendingQueue: [], recovery: null });
              expect(JSON.stringify(receipt)).toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
              expect(send).not.toHaveBeenCalled();
              expect(persisted).toEqual(['after-idle']);
              expect(received).toHaveLength(1);
              expect(insertBoundary).not.toHaveBeenCalled();
              expect(guestSwitch.hasOffer(task)).toBe(true);
              return;
            }
            expect(receipt, JSON.stringify(receipt)).toMatchObject({ ok: true, wake_kind: 'queued', queued_message_id: 'after-idle' });
            if (boundary === 'connected-idle' || boundary === 'cold-target' || boundary === 'ssh-sender') {
              await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
              const dispatched = send.mock.results[0].value;
              if (boundary === 'ssh-sender') {
                await expect(dispatched).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
                await vi.waitFor(() => expect(persistedError).toHaveBeenCalledExactlyOnceWith(task, expect.stringContaining('SUBSCRIPTION_ACCOUNT_LIMITED')));
                expect(send.mock.calls[0][3].reconnectRecovery).toBeUndefined();
                expect(session.hasReclaimedSharedRun()).toBe(true);
                expect(guestSwitch.hasOffer(task)).toBe(true);
                expect(sendCalls).toBe(1);
                expect(received).toHaveLength(1);
              } else {
                await expect(dispatched).resolves.toMatchObject({ dispatched: true });
                expect(sendCalls).toBe(2);
                expect(received.at(-1)).toMatchObject({ content: expect.stringContaining('Continue.') });
                expect(opens).toHaveLength(boundary === 'cold-target' ? 2 : 1);
                if (boundary === 'cold-target') expect(opens[1].options.resumeSessionId).toBe(oldNative);
              }
              expect(coordinator.getProjection(task).pendingQueue).toEqual([]);
              expect(persisted).toEqual(['after-idle']);
              expect(insertBoundary).not.toHaveBeenCalled();
              return;
            }
          }
          if (boundary === 'host-quit-offline') {
            attach(session);
            await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
            await Promise.race([
              offlineOpen.promise,
              send.mock.results[0].value.then(
                () => { throw new Error('Send settled before the offline request'); },
                (error: unknown) => { throw error; },
              ),
            ]);
            expect(hasSendToSessionLock(task)).toBe(true);
            expect(persisted).toEqual(['after-idle']);
            coordinator.enqueue(task, { ...inputItem('queued-behind-offline', 'Queued behind the offline input.'),
              origin: { kind: 'session', senderSessionId: 'another-task', displayText: 'Queued behind the offline input.' } });
            expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).toEqual(['queued-behind-offline']);
            const failed = expect(send.mock.results[0].value).rejects.toThrow('REMOTE_AGENT_OFFLINE');
            failOfflineOpen.resolve();
            await Promise.all([failed, vi.advanceTimersByTimeAsync(8_000)]);
            await vi.waitFor(() => expect(persistedError).toHaveBeenCalledExactlyOnceWith(task, expect.stringContaining('REMOTE_AGENT_OFFLINE')));
            expect(emitProjection).toHaveBeenCalledWith(expect.objectContaining({
              sessionId: task, error: expect.stringContaining('REMOTE_AGENT_OFFLINE'),
            }));
            expect(persisted.filter(id => id === 'after-idle')).toEqual(['after-idle']);
            expect(received.filter((item) => JSON.stringify(item).includes('Continue.'))).toEqual([]);
            expect(insertBoundary).not.toHaveBeenCalled();
            expect(guestSwitch.hasOffer(task)).toBe(false);
            await vi.waitFor(() => {
              expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId),
                'the already queued input must drain when the executor returns without another send').toEqual([]);
              expect(coordinator.getProjection(task).recovery).toBeNull();
              expect(received).toHaveLength(2);
              expect(hasSendToSessionLock(task)).toBe(false);
            });
            nextToolClientId = 'after-online';
            await expect(sendTool(task, 'Send after the executor returns.')).resolves.toMatchObject({
              ok: true, wake_kind: 'queued', queued_message_id: 'after-online',
            });
            const drained = () => {
              expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).toEqual([]);
              expect(persisted).toEqual(['after-idle', 'queued-behind-offline', 'after-online']);
              expect(received).toHaveLength(3);
              expect(sendCalls).toBe(3);
              expect(hasSendToSessionLock(task)).toBe(false);
            };
            await vi.waitFor(drained);
            expect(received.slice(1)).toEqual([
              expect.objectContaining({ content: expect.stringContaining('Queued behind the offline input.') }),
              expect.objectContaining({ content: expect.stringContaining('Send after the executor returns.') }),
            ]);
            return;
          }
          if (boundary === 'withdraw-before-drain') {
            coordinator.remove(task, 'after-idle');
            holdEditedInput = false;
            coordinator.resume(task);
            expect(coordinator.getProjection(task).pendingQueue).toEqual([]);
            expect(send).not.toHaveBeenCalled();
            expect(opens).toHaveLength(1);
            expect(persisted).toEqual([]);
            return;
          }
          if (boundary === 'mixed-merge') {
            await remoteInput.enqueue({}, task, { ...inputItem('no-eligibility', 'Other input.'), origin });
            expect(coordinator.mergeQueuedMessagesAtomically(task, ['after-idle', 'no-eligibility'],
              ([survivor]) => survivor).merged).toBe(true);
            holdEditedInput = false;
            coordinator.resume(task);
          }
          if (boundary === 'remote-session' || boundary === 'remote-orca' || boundary === 'mixed-merge'
            || boundary === 'ghost-rewrite') {
            await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
            expect(send.mock.calls[0][3].reconnectRecovery).toBeUndefined();
            if (boundary === 'ghost-rewrite') {
              expect(send.mock.calls[0][3].persistUserMessage).toMatchObject({ content: 'Rewritten input.' });
            }
            await expect(send.mock.results[0].value).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
            expect(opens).toHaveLength(2);
            expect(insertBoundary).not.toHaveBeenCalled();
            expect(guestSwitch.hasOffer(task)).toBe(true);
            return;
          }
        } else if (registeredInput) await registeredInput.enqueue({}, task, inputItem('after-idle', 'Continue.'));
        else enqueue('after-idle', 'Continue.');
        if (holdEditedInput) {
          expect(send).not.toHaveBeenCalled();
          coordinator.updateText(task, 'after-idle', 'Continue the edited input.');
          holdEditedInput = false;
          coordinator.resume(task);
        }
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        if (registeredInput) {
          try {
            await Promise.race([
              replayRpcReady,
              send.mock.results[0].value.then(() => { throw new Error('Expected recovery to reach the send RPC'); }),
            ]);
            expect(opens).toHaveLength(3);
            expect(opens[2]).toHaveProperty('groupSwitchToken', expect.any(String));
            expect(insertBoundary).toHaveBeenCalledOnce();
            const queued = await registeredInput.enqueue({}, task, inputItem('next-input', 'Send after the recovered input.'));
            expect(queued.pendingQueue.map(item => item.clientId)).toEqual(['next-input']);
            expect(send).toHaveBeenCalledOnce();
            expect(sendCalls).toBe(1);
            expect(received).toHaveLength(1);
          } finally {
            releaseReplayRpc();
          }
          try {
            await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
            expect(send).toHaveBeenCalledOnce();
            expect(sendCalls).toBe(2);
            expect(received).toHaveLength(2);
            expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).toEqual(['next-input']);
          } finally {
            finishReplayTurn();
          }
          await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
          await expect(send.mock.results[1].value).resolves.toMatchObject({ dispatched: true });
          await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(2));
          expect(opens).toHaveLength(3);
          expect(persisted).toEqual(['after-idle', 'next-input']);
          expect(sendCalls).toBe(3);
          expect(received.slice(1)).toEqual([
            expect.objectContaining({ content: expect.stringContaining('Continue.') }),
            expect.objectContaining({ content: 'Send after the recovered input.' }),
          ]);
          expect(JSON.stringify(received[1])).toContain('PINEAPPLE-42');
          expect(persistedError).not.toHaveBeenCalled();
          return;
        }
        if (realSendTransport) {
          await enteredTransport.promise;
          await vi.advanceTimersByTimeAsync(100);
          expect(writtenRequestIds.size).toBe(notWritten ? 0 : 1);
          if (originalAckTimeout && !timeoutReturned) {
            await vi.advanceTimersByTimeAsync(REMOTE_AGENT_INVOKE_TIMEOUT_MS);
          }
        }
        if (boundary === 'original-accepted') {
          await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
          expect(received).toHaveLength(2);
          expect(coordinator.getProjection(task).recovery).toBeNull();
          expect(bootstrapped).not.toHaveBeenCalled();
          expect(sendCalls).toBe(2);
          expect(persisted).toEqual(['after-idle']);
          return;
        }
        if (unknownDispatch) {
          const expectedError = closesAwaitingAck ? '[REMOTE_AGENT_EXPIRED]' : '[REMOTE_AGENT_TIMEOUT]';
          if (closesAwaitingAck) {
            await expect(send.mock.results[0].value).rejects.toThrow(expectedError);
          } else {
            await expect(send.mock.results[0].value).rejects.toMatchObject({
              code: realSendTransport ? 'INVOKE_TIMEOUT' : 'DEVICE_LINK_TIMEOUT',
              message: expect.stringContaining(expectedError),
            });
          }
          await vi.waitFor(() => expect(coordinator.getProjection(task).recovery).toMatchObject({
            kind: 'active-turn', item: { clientId: 'after-idle' },
          }));
          expect(coordinator.getQueueControlSnapshot(task).pendingQueue.map(item => item.clientId)).toEqual(['queued-tail']);
          if (!closesAwaitingAck) {
            expect(persistedError).toHaveBeenCalledExactlyOnceWith(task, expect.stringContaining(expectedError));
          }
          const visibleError = coordinator.getProjection(task).error;
          expect(visibleError).toContain(closesAwaitingAck ? 'controller-disconnected' : expectedError);
          expect(visibleError).not.toContain('SUBSCRIPTION_ACCOUNT_LIMITED');
          await vi.advanceTimersByTimeAsync(5_000);
          expect(coordinator.getProjection(task).recovery).toMatchObject({
            kind: 'active-turn', item: { clientId: 'after-idle' },
          });
          expect(coordinator.getQueueControlSnapshot(task).pendingQueue.map(item => item.clientId)).toEqual(['queued-tail']);
          expect(send).toHaveBeenCalledOnce();
          if (timeoutReturned) expect(returnedCancellation).toHaveBeenCalledExactlyOnceWith({
            accepted: false, reason: 'cancelled-before-dispatch',
          });
          expect(opens).toHaveLength(originalAckTimeout ? 2 : 3);
          if (originalAckTimeout) {
            expect(opens[1]).not.toHaveProperty('groupSwitchToken');
            expect(bootstrapped).not.toHaveBeenCalled();
          }
          expect(sendCalls).toBe(2);
          expect(received).toHaveLength(2);
          expect(accepted).toHaveBeenCalledOnce();
          expect(persisted).toEqual(['after-idle']);
          expect(insertBoundary).toHaveBeenCalledTimes(originalAckTimeout ? 0 : 1);
          expect(guestSwitch.hasOffer(task)).toBe(false);
          return;
        }
        if (boundary === 'replacement-accepted-then-closed') {
          await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: true });
          expect(sendCalls).toBe(2);
          expect(received).toHaveLength(2);
          expect(persisted).toEqual(['after-idle']);
          expect(insertBoundary).toHaveBeenCalledOnce();
          expect(persistedError).not.toHaveBeenCalled();
          expect(coordinator.getProjection(task).recovery).toBeNull();
          return;
        }
        if (releaseFailedHead) {
          if (delayedOffer) {
            await probeGate;
            if (boundary === 'late-owner-change') ownerMatches = false;
            else if (boundary === 'late-generation-change') runtimeGeneration += 1;
            else recoveryAllowed = false;
            resolveProbe!();
          }
          const errorText = originalRejected ? 'Fixture provider rejected before dispatch'
            : boundary === 'original-not-written' ? 'REMOTE_AGENT_LINK_BUSY'
              : boundary === 'original-cancel-before-write' ? 'cancelled before vendor dispatch' : 'SUBSCRIPTION_ACCOUNT_LIMITED';
          const firstOutcome = await send.mock.results[0].value.catch((error: unknown) => error);
          if (originalRejected) expect(rejectedSend).toBe(true);
          else if (notWritten) expect(writtenRequestIds.size).toBe(0);
          await vi.waitFor(() => expect(emitProjection).toHaveBeenCalledWith(expect.objectContaining({
            error: expect.stringContaining(errorText), recovery: null,
          })));
          expect(firstOutcome).toBeInstanceOf(Error);
          expect((firstOutcome as Error).message).toContain(errorText);
          expect(persistedError).toHaveBeenCalledWith(task, expect.stringContaining(errorText));
          await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
          await send.mock.results[1].value.catch(() => undefined);
          expect(send.mock.calls[1][3].persistUserMessage?.clientId).toBe('queued-tail');
          expect(persisted.filter(id => id === 'after-idle')).toEqual(['after-idle']);
          expect(received.some(item => JSON.stringify(item).includes('Continue.'))).toBe(false);
          return;
        }
        if (boundary === 'replacement-id-write-failed' || boundary === 'boundary-write-failed') {
          await expect(send.mock.results[0].value).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
          expect(opens).toHaveLength(3);
          expect(opens[2]).toHaveProperty('groupSwitchToken', expect.any(String));
          expect(insertBoundary).toHaveBeenCalledTimes(boundary === 'boundary-write-failed' ? 1 : 0);
          expect(row.sdkSessionId).toBe(oldNative);
          expect(live).toBeUndefined();
          expect(guestSwitch.takeForOpen(task)).toBeUndefined();
          expect(handoff).toBe('');
          expect(received).toHaveLength(1);
          expect(sendCalls).toBe(1);
          expect(persisted).toEqual(['after-idle']);
          return;
        }
        if (supersededDuringOpen || stopAfterIdWrite) {
          const queuesDuringQuotaReopen = nextInputDuringOpen && phase === 'reconnect';
          const firstSend = send.mock.results[0].value as Promise<unknown>;
          const settled = Promise.allSettled([firstSend]);
          try {
            await Promise.race([replacementOpened, firstSend.then(() => { throw new Error('Expected replacement open'); })]);
            expect(opens[2].groupSwitchToken).toEqual(expect.any(String));
            expect(wireOrder).toEqual(['token']);
            if (stopAfterIdWrite) expect(row.sdkSessionId).not.toBe(oldNative);
            if (nextInputDuringOpen) {
              enqueue('next-input', 'Send the next input.');
              if (queuesDuringQuotaReopen) {
                expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).toEqual(['next-input']);
                expect(sendCalls).toBe(1);
              } else await settled;
            } else if (boundary !== 'stop-during-open') {
              await expect(stopAllHandlers.get(MAKER_INVOKE.STOP_SESSION_BACKGROUND_TASKS)!(null, task)).resolves.toEqual({ ok: true });
            } else {
              coordinator.stop(task);
            }
          } finally {
            finishReplacementOpen();
          }
          if (queuesDuringQuotaReopen) {
            await expect(firstSend).resolves.toMatchObject({ dispatched: true });
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
            await expect(send.mock.results[1].value).resolves.toMatchObject({ dispatched: true });
            expect(received.slice(1)).toEqual([
              expect.objectContaining({ content: expect.stringContaining('Continue.') }),
              expect.objectContaining({ content: 'Send the next input.' }),
            ]);
            expect(opens).toHaveLength(3);
            expect(sendCalls).toBe(3);
            expect(persisted).toEqual(['after-idle', 'next-input']);
            expect(coordinator.getProjection(task).pendingQueue).toEqual([]);
            return;
          }
          await settled;
          expect(live).toBeUndefined();
          expect(row.sdkSessionId).toBe(oldNative);
          expect(insertBoundary).not.toHaveBeenCalled();
          expect(handoff).toBe('');
          expect(guestSwitch.hasOffer(task)).toBe(false);
          expect(guestSwitch.takeForOpen(task)).toBeUndefined();
          expect(sendCalls).toBe(1);
          expect(received).toHaveLength(1);
          if (!nextInputDuringOpen) enqueue('next-input', 'Send the next input.');
          await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
          const followUp = await send.mock.results[1].value.catch((error: unknown) => error);
          if (phase === 'session-reconnect') {
            expect(opens).toHaveLength(4);
            expect(opens[3]).not.toHaveProperty('groupSwitchToken');
            expect(received).toHaveLength(1);
            expect(coordinator.getProjection(task).pendingQueue.map(item => item.clientId)).not.toContain('after-idle');
            expect(persisted.filter(id => id === 'after-idle')).toEqual(['after-idle']);
            return;
          }
          expect(h.bindings.get(`task:${hostTask}`)?.accountId).toBe(nextAccount);
          expect(opens).toHaveLength(4);
          expect(opens[3].options.resumeSessionId).toBe(oldNative);
          expect(opens[3]).not.toHaveProperty('groupSwitchToken');
          expect(followUp).toMatchObject({
            accepted: false, code: 'LAZY_CREATE_FAILED', message: 'The task subscription account changed',
          });
          expect(sendCalls).toBe(1);
          expect(received).toHaveLength(1);
          expect(insertBoundary).not.toHaveBeenCalled();
          expect(persisted).toEqual(['after-idle']);
          if (boundary === 'stop-all-after-id-write') {
            await vi.advanceTimersByTimeAsync(120_000);
            expect(send).toHaveBeenCalledTimes(2);
            expect(opens).toHaveLength(4);
            const manualBoundaries: string[] = [];
            const pendingSwitches = createPendingAgentSwitchRegistry();
            const switchDeps: MakerSessionAgentSwitchHandlerDeps = {
              pendingSwitches,
              getSessionRow: async () => ({ ...row }),
              getLiveSession: () => live,
              closeSession: maker.closeSession,
              listMessagesForHandoff: async () => history(),
              applyAgentSwitchToDb: async (_id, patch) => { Object.assign(row, patch); },
              setSessionProvider() {},
              insertBoundaryMessage: async (_id, note) => {
                manualBoundaries.push(note.toProviderId!);
                return `manual-switch-${manualBoundaries.length}`;
              },
              applyResumeFallbackAtomically: async () => { throw new Error('Unexpected parked-history fallback'); },
              setPendingHandoff: (_id, note) => { handoff = note; },
              bootstrapSwitchedSession: async () => { throw new Error('Expected lazy startup on send'); },
              withCloseSuppressed: async (_id, run) => run(),
              log: guestLog,
            };
            registerMakerSessionAgentSwitchHandler({
              handle: (channel, handler) => stopAllHandlers.set(channel, handler),
            }, switchDeps);
            const selectProvider = stopAllHandlers.get(MAKER_INVOKE.SWITCH_SESSION_AGENT)!;
            await expect(selectProvider(null, task, 'claude-code', model, 'xd', undefined, undefined,
              { agentDeviceId: null })).resolves.toMatchObject({ deferred: true });
            await applyPendingAgentSwitchIfIdle(switchDeps, task);
            expect(row).toMatchObject({ providerId: 'xd', agentDeviceId: null, sdkSessionId: null });
            await expect(selectProvider(null, task, 'claude-code', model, published, undefined, undefined,
              { agentDeviceId: route })).resolves.toMatchObject({ deferred: true });
            await applyPendingAgentSwitchIfIdle(switchDeps, task);
            expect(row).toMatchObject({ providerId: published, agentDeviceId: route, sdkSessionId: null });

            const doneEvents = events.filter(event => event.type === 'done').length;
            enqueue('after-manual-switch', 'Send after switching back.');
            await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
            await expect(send.mock.results[2].value).resolves.toMatchObject({ dispatched: true });
            await vi.waitFor(() => expect(events.filter(event => event.type === 'done')).toHaveLength(doneEvents + 1));
            expect(opens).toHaveLength(5);
            expect(opens[4].options.resumeSessionId).toBeUndefined();
            expect(opens[4]).not.toHaveProperty('groupSwitchToken');
            expect(received).toHaveLength(2);
            expect(received.at(-1)).toMatchObject({ content: expect.stringContaining('Send after switching back.') });
            expect(starts.at(-1)?.[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/default');
            expect(sendCalls).toBe(2);
            expect(persisted).toEqual(['after-idle', 'after-manual-switch']);
            expect(manualBoundaries).toEqual(['xd', published]);
          }
          return;
        }
        if (delayedOffer) {
          await probeGate;
          if (boundary === 'late-stop') coordinator.stop(task);
          else if (boundary === 'late-input') enqueue('new-input', 'Use my latest instructions.');
          else if (boundary === 'late-stale-input') staleInput = true;
          else recoveryAllowed = false;
          resolveProbe!();
          if (boundary === 'late-stop') {
            await expect(send.mock.results[0].value).resolves.toMatchObject({ dispatched: false });
          } else if (boundary === 'late-input') {
            await expect(send.mock.results[0].value).rejects.toMatchObject({ name: 'AbortError' });
          } else {
            await expect(send.mock.results[0].value).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
          }
          if (boundary === 'late-stale-input') {
            expect(live).toBe(session);
            await vi.waitFor(() => expect(coordinator.getProjection(task).recovery).toMatchObject({
              kind: 'active-turn', item: { clientId: 'after-idle' },
            }));
          }
          expect(bootstrapped).not.toHaveBeenCalled();
          expect(sendCalls).toBe(1);
          expect(persisted.filter(id => id === 'after-idle')).toEqual(['after-idle']);
          expect(probeResults).toEqual([true]);
          expect(guestSwitch.hasOffer(task)).toBe(false);
          return;
        }
        if (boundary === 'share-list-unknown') {
          await expect(send.mock.results[0].value).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
          await vi.waitFor(() => expect(persistedError).toHaveBeenCalledWith(task, expect.stringContaining('SUBSCRIPTION_ACCOUNT_LIMITED')));
          expect(live).toBe(session);
          expect(session.getStatus()).toBe('active');
          expect(bootstrapped).not.toHaveBeenCalled();
          expect(insertBoundary).not.toHaveBeenCalled();
          expect(opens).toHaveLength(2);
          expect(sendCalls).toBe(1);
          expect(received).toHaveLength(1);
          expect(probeResults).toEqual([true]);
          expect(guestSwitch.hasOffer(task)).toBe(false);

          shareListKnown = true;
          hostNow += 31 * 60_000;
          await vi.waitFor(() => expect(live).toBeUndefined());
          enqueue('after-directory-recovery', 'Proceed after the directory recovers.');
          await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
          await expect(send.mock.results[1].value).resolves.toMatchObject({ dispatched: true });
          expect(bootstrapped).toHaveBeenCalledOnce();
          expect(opens).toHaveLength(4);
          expect(opens[2].options.resumeSessionId).toBe(oldNative);
          expect(opens[3].groupSwitchToken).toEqual(expect.any(String));
          expect(opens[3].options.resumeSessionId).toBeUndefined();
          expect(sendCalls).toBe(2);
          expect(persisted).toEqual(['after-idle', 'after-directory-recovery']);
          expect(JSON.stringify(received.at(-1))).toContain('Proceed after the directory recovers.');
          expect(JSON.stringify(received.at(-1))).toContain('PINEAPPLE-42');
          return;
        }
        if (boundary === 'all-limited') {
          await vi.waitFor(() => expect(persistedError).toHaveBeenCalledWith(task, expect.stringContaining('SUBSCRIPTION_ACCOUNT_LIMITED')));
          expect(persisted).toEqual(['after-idle']);
          expect(bootstrapped).not.toHaveBeenCalled();
          expect(opens).toHaveLength(2);
          expect(sendCalls).toBe(1);
          expect(probeResults).toEqual([false]);
          expect(guestSwitch.hasOffer(task)).toBe(false);
          return;
        }
        if (phase === 'scheduled-reconnect') {
          await expect(send.mock.results[0].value).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
          expect(bootstrapped).not.toHaveBeenCalled();
          expect(guestSwitch.hasOffer(task)).toBe(true);
          expect(wireOrder).toEqual(['token']);
          expect(opens).toHaveLength(2);
          expect(sendCalls).toBe(1);
          expect(received).toHaveLength(1);
          expect(handoff).toBe('');
          return;
        }
        const dispatched = await send.mock.results[0].value.catch((error: unknown) => error);
        expect(probeResults, 'the host must have an eligible spare').toEqual([true]);
        if (retryWithBackgroundCommand) {
          expect(dispatched).toBeInstanceOf(Error);
          expect(bootstrapped).toHaveBeenCalledOnce();
          expect(live).toBeUndefined();
          expect(received).toHaveLength(1);
          expect(getHeldCommands(task)?.listActiveBackgroundTasks()).toEqual([
            { taskId: 'build', taskType: 'local_bash', backgroundCommandKind: 'work' },
          ]);
          guestSession = new Session({ id: task, agentKind: 'claude-code', permissionMode: 'bypassPermissions',
            workDir: '/controller/work', agentDeviceId: route, handle: await openRemote(), capabilities: {} as never, logger: guestLog });
          checkBackgroundCommand!(guestSession);
          expect(starts.at(-1)?.[NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/default');
          expect(received).toHaveLength(1);
          return;
        }
        checkBackgroundCommand?.(guestSession!);
        expect(bootstrapped, 'the confirmed rejection must reopen the stale controller Session').toHaveBeenCalledOnce();
        expect(dispatched).toMatchObject({ dispatched: true });
        await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
        expect(persisted).toEqual(['after-idle']);
        if (phase === 'reconnect' || phase === 'session-reconnect') expect(insertBoundary).toHaveBeenCalledOnce();
        if (phase === 'session-reconnect') expect(accepted).toHaveBeenCalledOnce();
        expect(persistedError).not.toHaveBeenCalled();
        expect(onUsageLimitedTurnError).not.toHaveBeenCalled();
        expect(opens).toHaveLength(liveWeekly ? 2 : 3);
        if (!liveWeekly) expect(opens[1]).toMatchObject({ acceptsGroupSwitch: true, options: { resumeSessionId: oldNative } });
        if (assigned) expect(opens.every(open => open.groupAssigned)).toBe(true);
        else expect(opens[1]).not.toHaveProperty('groupAssigned');
        expect(opens.at(-1)).toHaveProperty('groupSwitchToken', expect.any(String));
        expect(opens.at(-1)!.options).not.toHaveProperty('resumeSessionId');
        expect(sendCalls).toBe(liveWeekly ? 3 : 2);
        expect(starts).toHaveLength(2);
        expect(starts[1][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('anthropic/default');
        expect(h.bindings.get(`native:${oldNative}`)?.accountId).toBe(original);
        expect(JSON.stringify(received.at(-1))).toContain('PINEAPPLE-42');
        const expectedInput = boundary === 'edited-input' ? 'Continue the edited input.' : 'Continue.';
        expect(JSON.stringify(received.at(-1)).split(expectedInput)).toHaveLength(2);
        if (boundary === 'edited-input') expect(JSON.stringify(received.at(-1))).not.toContain('Continue.');
        if (phase === 'session-reconnect') {
          enqueue('after-recovery', 'Next input after recovery.');
          await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
          await expect(send.mock.results[1].value).resolves.toMatchObject({ dispatched: true });
          expect(persisted).toEqual(['after-idle', 'after-recovery']);
          expect(sendCalls).toBe(3);
          expect(received.at(-1)).toMatchObject({ content: 'Next input after recovery.' });
          expect(coordinator.getProjection(task).pendingQueue).toEqual([]);
        }
        if (boundary === 'expired-host-token') {
          expect(wireOrder).toEqual(['token']);
          expect(received).toHaveLength(2);
          expect(events.filter(event => event.type === 'done')).toHaveLength(1);
        }
        return;
      }

      if (pendingStart) {
        await expect(open()).rejects.toThrow(phase === 'auth-pending-start' ? 'not authenticated' : 'usage limit exceeded');
        expect(await canSwitchHostedSubscriptionAccount(published, hostTask, model)).toBe(true);
        expect((await readSubscriptionPool(a)).accounts.map(entry => entry.running)).toEqual([1, 0]);
        expect(await service.prepareGuestStartSwitch(task)).toBeNull();
        expect(wireOrder).not.toContain('token');
        confirmStopped(); await whenStopped;
        expect((await readSubscriptionPool(a)).accounts.map(entry => entry.running)).toEqual([0, 0]);
        expect(starts).toHaveLength(1);
        expect(guestSwitch.hasOffer(task)).toBe(false);
        return;
      }
      await open();
      const oldNative = row.sdkSessionId!;
      expect(oldNative).toBe('isolated-native-1');
      await active.call('send', [{ type: 'user', content: 'Keep the codeword PINEAPPLE-42.' }]);
      await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
      if (phase === 'pre-pool') h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')].map(entry => ({ ...entry, limit: 4 })) };
      const originalLease = await acquireSubscriptionAccount(published, model, [`task:${hostTask}`], true,
        { accountId: original, remote: true });
      if (phase === 'auth-cold') {
        originalLease!.release();
        await active.close('close', 'navigation');
        await expect(open(oldNative)).rejects.toThrow('agent-not-authenticated:claude-code');
        expect(wireOrder).toContain('token');
        expect(wireOrder.indexOf('token')).toBeLessThan(wireOrder.indexOf('start-failed'));
        const recovery = await service.prepareGuestStartSwitch(task);
        expect(recovery).not.toBeNull();
        try { await relocate(recovery!.isCurrent); } finally { recovery!.dispose(); }
        await continueSession();
      } else if (phase === 'idle-send') {
        originalLease!.release();
        limited.add(original);
        expect(host.limitUsage().total).toBe(1);
        expect(received).toHaveLength(1);
        await active.call('send', [{ type: 'user', content: 'Continue remaining work.' }]);
        expect(received).toHaveLength(2);
        await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
        expect(wireOrder.filter(event => event === 'token')).toHaveLength(1);
        expect(wireOrder.indexOf('token')).toBeLessThan(wireOrder.indexOf('error'));
        await service.onTurnError(task, events.find(event => event.type === 'error')!.data as { message: string; usageLimit: boolean }, 1);
        expect(continueSession).toHaveBeenCalledOnce();
        expect(received).toHaveLength(3);
        expect(JSON.stringify(received.at(-1)).match(/Continue remaining work\./g)).toHaveLength(1);
      } else if (phase === 'retry-after-limit') {
        originalLease!.release();
        limited.add(original);
        await active.call('send', [{ type: 'user', content: 'Continue.' }]);
        await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
        expect(events.find(event => event.type === 'error')!.data).toMatchObject({ sdkError: 'rate_limit' });
        expect(guestSwitch.hasOffer(task)).toBe(true);
        service.noteUserAction(task);
        expect(guestSwitch.hasOffer(task)).toBe(false);
        const reset = Date.now() / 1000 + 3600;
        h.usage.mockImplementation(async (_kind: string, dir: string) => ({ claudeUsage: { updatedAt: Date.now(),
          fiveHour: { utilization: dir.endsWith(original) ? 100 : 10, resetsAt: reset },
          sevenDay: { utilization: 50, resetsAt: reset + 86400 }, scoped: [] } }));
        await refreshSubscriptionPool(published, true);
        const count = received.length;
        await expect(active.call('send', [{ type: 'user', content: 'Continue.' }, { groupNewRound: guestSwitch.takeNewRound(task) }]))
          .rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
        expect(received).toHaveLength(count);
        await active.close('close', 'navigation');
        const probe = await probeSharedReconnectQuota(task, () => openRemote(oldNative));
        expect(probe?.offer).toBeTypeOf('function');
        probe!.offer!();
        expect(guestSwitch.hasOffer(task)).toBe(true);
        const recovery = await service.prepareGuestStartSwitch(task, { offerOnly: true });
        expect(recovery).not.toBeNull();
        try { await relocate(recovery!.isCurrent); } finally { recovery!.dispose(); }
        await continueSession();
        expect(received).toHaveLength(count + 1);
      } else if (phase === 'auth-send') {
        originalLease!.release();
        h.pools.anthropic!.accounts[0].reloginIdentity = 'previous@example.invalid';
        if (boundary === 'no-spare') h.pools.anthropic!.accounts[1].paused = true;
        h.read.mockImplementation(async (_kind: string, dir: string) => ({ authenticated: !dir.endsWith(original), identity: dir }));
        await refreshSubscriptionPool(a, true);
        const count = received.length;
        await expect(active.call('send', [{ type: 'user', content: 'Continue.' }])).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
        expect(received).toHaveLength(count);
        if (boundary === 'no-spare') {
          expect(guestSwitch.hasOffer(task)).toBe(false);
          expect(wireOrder).not.toContain('token');
          expect(starts).toHaveLength(1);
          return;
        }
        expect(wireOrder).toContain('token');
        await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
        const authError = events.find(event => event.type === 'error')!.data as { message: string; usageLimit?: boolean };
        expect(authError.message).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
        expect(authError.usageLimit).not.toBe(true);
        expect(events.filter(event => event.type === 'error')).toHaveLength(1);
        expect(wireOrder.indexOf('token')).toBeLessThan(wireOrder.indexOf('error'));
        await service.onTurnError(task, authError, 1);
      } else if (phase === 'cold' || phase === 'pre-pool') {
        await active.close('close', 'navigation');
        expect(originalLease!.observeFailure({ sdkError: 'rate_limit' }, model, 'run')).toBe(true);
        expect(readSubscriptionAccountBlocked('anthropic', original, model)).toBe(true);
        originalLease!.release();
        limited.add(original);
        if (boundary === 'all-limited') {
          limited.add(nextAccount);
          const other = await acquireSubscriptionAccount(a, model, [], true, { accountId: nextAccount });
          other!.observeFailure({ sdkError: 'rate_limit' }, model, 'run'); other!.release();
        }
        h.usage.mockImplementation(async (_kind: string, dir: string) => ({ claudeUsage: { updatedAt: Date.now(),
          fiveHour: { utilization: limited.has(dir.split('/').at(-1)!) ? 100 : 10, resetsAt: Date.now() / 1000 + 3600 },
          sevenDay: null, scoped: [] } }));
        await refreshSubscriptionPool(a, true);
        await expect(open(oldNative)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LIMITED');
        if (boundary === 'none' || assigned) {
          expect(wireOrder.indexOf('token')).toBeLessThan(wireOrder.indexOf('start-failed'));
          const recovery = await service.prepareGuestStartSwitch(task);
          expect(recovery).not.toBeNull();
          await relocate(recovery!.isCurrent); recovery!.dispose();
          await continueSession();
        } else {
          expect(await service.prepareGuestStartSwitch(task)).toBeNull();
          expect(wireOrder).not.toContain('token');
          expect(starts).toHaveLength(1);
          return;
        }
      } else {
        originalLease!.release();
        limited.add(original);
        if (boundary === 'all-run-limited') limited.add(nextAccount);
        const errorsBefore = events.filter(event => event.type === 'error').length;
        await active.call('send', [{ type: 'user', content: 'Continue.' }]);
        if (boundary === 'stopped' || boundary === 'revoked') {
          await probeGate;
          if (boundary === 'stopped') { service.noteUserAction(task); await active.call('abort', []); }
          else { authorized = false; service.noteUserAction(task); await host.abortControllers(controller => controller === peer); }
          resolveProbe!();
          if (boundary === 'stopped') await vi.waitFor(() => expect(events.filter(event => event.type === 'error').length).toBeGreaterThan(errorsBefore));
          else expect(host.limitUsage().total).toBe(0);
          expect(wireOrder).not.toContain('token');
          expect(guestSwitch.hasOffer(task)).toBe(false);
          expect(continueSession).not.toHaveBeenCalled();
          return;
        }
        await vi.waitFor(() => expect(events.filter(event => event.type === 'error').length).toBeGreaterThan(errorsBefore));
        expect(wireOrder).toContain('token');
        expect(wireOrder.indexOf('token')).toBeLessThan(wireOrder.indexOf('error'));
        expect(service.mayHandleTurnError(task, { sdkError: 'rate_limit' })).toBe(true);
        await service.onTurnError(task, { sdkError: 'rate_limit' }, 1);
      }
      if (boundary === 'all-run-limited') {
        await vi.waitFor(() => expect(events.filter(event => event.type === 'error').length).toBe(2));
        expect(wireOrder.filter(item => item === 'token')).toHaveLength(1);
        expect(service.mayHandleTurnError(task, { sdkError: 'rate_limit' })).toBe(false);
        await service.onTurnError(task, { sdkError: 'rate_limit' }, 2);
        expect(fallback).toHaveBeenCalledOnce();
        expect(starts).toHaveLength(2);
        expect(h.bindings.get(`native:${oldNative}`)?.accountId).toBe(original);
        expect(h.bindings.get('native:isolated-native-2')?.accountId).toBe(nextAccount);
        return;
      }
      await vi.waitFor(() => expect(events.filter(event => event.type === 'done').length).toBe(2));
      expect(starts).toHaveLength(phase === 'auth-cold' ? 3 : 2);
      expect(starts.at(-1)![NATIVE_SUBSCRIPTION_ACCOUNT]!.configDir).toBe(`anthropic/${nextAccount}`);
      expect(starts.at(-1)!.resumeSessionId).toBeUndefined();
      expect(h.bindings.get(`native:${oldNative}`)?.accountId).toBe(original);
      expect(h.bindings.get('native:isolated-native-2')?.accountId).toBe(nextAccount);
      expect(h.bindings.get(`task:${hostTask}`)?.accountId).toBe(nextAccount);
      expect(row.agentDeviceId).toBe(route);
      expect(row.providerId).toBe(published);
      expect(JSON.stringify(received.at(-1))).toContain('PINEAPPLE-42');
      expect(JSON.stringify(received.at(-1))).toContain('Continue remaining work.');
      expect(fallback).not.toHaveBeenCalled();
      expect(guestSwitch.takeForOpen(task)).toBeUndefined();
    } finally {
      restoreBackgroundCommand?.();
      if (restoreBackgroundCommand) await discardHeldCommands(task);
      failOfflineOpen.resolve();
      settleNativeSend.resolve();
      confirmStopped();
      resolveProbe?.();
      await guestSession?.close();
      await remoteHandle?.close({ reason: 'navigation' });
      for (const client of clients) client.abandon('test-finished');
      transport?.stop();
      await host.dispose();
      if (weekly) vi.useRealTimers();
    }
  });
});

describe('unreachable account service', () => {
  const unreachable = () => new AccountServiceUnreachableError('Codex account request failed');

  it.each([
    ['refused with 403', 'failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 403 Forbidden; content-type=application/json; body={}', false],
    ['not reached', 'failed to fetch codex rate limits: error sending request for url (https://chatgpt.com/backend-api/wham/usage)', true],
  ] as const)('sends or waits by what the account read found: %s', async (_name, usageError, waits) => {
    h.codexUsageError = usageError;
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9');
    vi.doMock('../../agent-binaries/index.js', () => ({ getReadyBinaryPath: () => '/fixture/codex' }));
    vi.doMock('../../maker-host/codex-custom-context-catalog.js', () => ({ prepareCodexAccountReadCatalog: async () => [] }));
    vi.doMock('node:child_process', async importOriginal => ({
      ...await importOriginal<typeof import('node:child_process')>(),
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          pid: undefined, exitCode: null as number | null, signalCode: null, kill: () => true,
          stdout: new EventEmitter(), stderr: new EventEmitter(),
          stdin: Object.assign(new EventEmitter(), {
            end: () => { child.exitCode = 0; child.emit('exit', 0, null); child.emit('close', 0, null); },
            write: (line: string) => {
              const { id, method } = JSON.parse(line) as { id?: number; method: string };
              const reply = method === 'initialize' ? { result: {} } : { error: { code: -32603,
                message: method === 'account/read' ? 'workspace routing discovery failed' : h.codexUsageError } };
              if (id) queueMicrotask(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ id, ...reply }) + '\n')));
            },
          }),
        });
        return child;
      },
    }));
    const { readNativeAccount } = await vi.importActual<typeof import('../nativeCli.js')>('../nativeCli.js');
    vi.useFakeTimers();
    const id = 'account-read-' + waits;
    const { coordinator, nativeStart, sendToAgent, sent, sessions } = createCodexAccountRetryHarness();
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      h.read.mockClear().mockImplementation(readNativeAccount);
      enqueueCodexRetryInput(coordinator, id, 'question');
      await vi.advanceTimersByTimeAsync(100);
      expect(h.read).toHaveBeenCalled();
      const { error } = coordinator.getProjection(id);
      if (waits) expect(error).toContain('CODEX_ACCOUNT_READ_RETRY');
      else {
        expect(error).toBeTruthy();
        expect(error).not.toMatch(/CODEX_ACCOUNT/);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      if (waits) expect(sendToAgent.mock.calls.length).toBeGreaterThan(1);
      else expect(sendToAgent).toHaveBeenCalledOnce();
      expect(nativeStart).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.doUnmock('node:child_process');
      vi.doUnmock('../../agent-binaries/index.js');
      vi.doUnmock('../../maker-host/codex-custom-context-catalog.js');
    }
  });

  describe('background account reads', () => {
    const accountsById = ['second', 'third', 'fourth'];
    let failures: Map<string, Error>;
    let readAt: Map<string, number[]>;
    const refused = () => new CodexAccountReadRefusedError('codex_rpc_error');
    const poll = async (ms: number, everyMs = 10_000, onTick?: () => void) => {
      for (let elapsed = 0; elapsed < ms; elapsed += everyMs) {
        onTick?.();
        void readSubscriptionPool('openai').catch(() => undefined);
        await vi.advanceTimersByTimeAsync(everyMs);
      }
    };
    const readsOf = (id: string) => readAt.get(id)?.length ?? 0;
    const settleAtLongDelay = async () => {
      await poll(5 * 60_000);
      void readSubscriptionPool('openai', false, undefined, undefined, { forceRefresh: true });
      await vi.advanceTimersByTimeAsync(3_001);
      readAt = new Map();
    };
    beforeEach(() => {
      vi.useFakeTimers();
      readAt = new Map();
      failures = new Map();
      h.pools.openai = { strategy: 'order', accounts: accountsById.map(account) };
      h.read.mockImplementation(async (_provider: string, directory: string) => {
        const id = directory.split('/').at(-1)!;
        readAt.set(id, [...readAt.get(id) ?? [], Date.now()]);
        const failure = failures.get(id);
        if (failure) throw failure;
        return { authenticated: true, identity: id + '@example.test' };
      });
    });
    afterEach(() => { vi.useRealTimers(); });

    it.each([['unreachable', unreachable], ['refused', refused]] as const)('are spaced out while %s', async (_name, failure) => {
      failures.set('second', failure());
      await poll(10 * 60_000);
      expect(readsOf('second')).toBe(13);
    });

    it('lets a task check a refused account again although background reads wait', async () => {
      h.pools.openai = { strategy: 'order', accounts: [account('second')] };
      failures.set('second', refused());
      await settleAtLongDelay();
      await readSubscriptionPool('openai');
      expect(readsOf('second')).toBe(0);
      failures.clear();
      const lease = await acquireSubscriptionAccount('openai', 'gpt-6', [], false, { agent: 'codex' });
      expect(readsOf('second')).toBe(1);
      lease?.release();
    });

    it('read only unreachable accounts early, once for signals that arrive together, one account after another', async () => {
      failures.set('second', unreachable()).set('third', unreachable()).set('fourth', refused());
      await settleAtLongDelay();
      retryUnreachableSubscriptionAccounts();
      retryUnreachableSubscriptionAccounts();
      failures.clear();
      const recovering = readSubscriptionPool('openai');
      await vi.advanceTimersByTimeAsync(499);
      expect([readsOf('second'), readsOf('third'), readsOf('fourth')]).toEqual([1, 0, 0]);
      await vi.advanceTimersByTimeAsync(1);
      const { accounts } = await recovering;
      expect(accounts.map(item => item.status)).toEqual(['ready', 'ready', 'unavailable']);
      retryUnreachableSubscriptionAccounts();
      await readSubscriptionPool('openai');
      expect([readsOf('second'), readsOf('third'), readsOf('fourth')]).toEqual([1, 1, 0]);
    });

    it('try once more within 30 seconds when the first signal came before the network was usable', async () => {
      failures.set('second', unreachable());
      await settleAtLongDelay();
      retryUnreachableSubscriptionAccounts();
      await readSubscriptionPool('openai');
      await vi.advanceTimersByTimeAsync(2_000);
      failures.clear();
      retryUnreachableSubscriptionAccounts();
      await vi.advanceTimersByTimeAsync(27_999);
      await readSubscriptionPool('openai');
      expect(readsOf('second')).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect((await readSubscriptionPool('openai')).accounts[0].status).toBe('ready');
    });

    it('do not lose a signal that arrives while an account is being read', async () => {
      failures.set('second', unreachable());
      await settleAtLongDelay();
      await vi.advanceTimersByTimeAsync(60_000);
      const read = h.read.getMockImplementation()!;
      h.read.mockImplementationOnce(async (...args: Parameters<typeof read>) => {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        return read(...args);
      });
      const reading = readSubscriptionPool('openai');
      await vi.advanceTimersByTimeAsync(500);
      retryUnreachableSubscriptionAccounts();
      await vi.advanceTimersByTimeAsync(500);
      await reading;
      failures.clear();
      await vi.advanceTimersByTimeAsync(3_000);
      expect((await readSubscriptionPool('openai')).accounts[0].status).toBe('ready');
    });

    it('do not lose a second signal that arrives while the first one is being acted on', async () => {
      h.pools.openai = { strategy: 'order', accounts: [account('second')] };
      failures.set('second', unreachable());
      await settleAtLongDelay();
      const read = h.read.getMockImplementation()!;
      h.read.mockImplementationOnce(async (...args: Parameters<typeof read>) => {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        return read(...args);
      });
      retryUnreachableSubscriptionAccounts();
      const reading = readSubscriptionPool('openai');
      await vi.advanceTimersByTimeAsync(500);
      retryUnreachableSubscriptionAccounts();
      await vi.advanceTimersByTimeAsync(500);
      await reading;
      failures.clear();
      await vi.advanceTimersByTimeAsync(28_999);
      expect((await readSubscriptionPool('openai')).accounts[0].status).toBe('unavailable');
      await vi.advanceTimersByTimeAsync(1);
      expect((await readSubscriptionPool('openai')).accounts[0].status).toBe('ready');
    });

    it('let a manual refresh replace a read that is still waiting for its turn', async () => {
      failures.set('second', unreachable()).set('third', unreachable());
      await settleAtLongDelay();
      failures.clear();
      retryUnreachableSubscriptionAccounts();
      const background = readSubscriptionPool('openai');
      await vi.advanceTimersByTimeAsync(0);
      expect(readsOf('third')).toBe(0);
      const refreshed = await readSubscriptionPool('openai', false, undefined, undefined, { forceRefresh: true });
      expect(refreshed.accounts[1].status).toBe('ready');
      expect(readsOf('third')).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await background).accounts[1].status).toBe('ready');
      expect(readsOf('third')).toBe(1);
    });

    it('stay at least 30 seconds apart while the network keeps dropping', async () => {
      failures.set('second', unreachable());
      await settleAtLongDelay();
      await poll(10 * 60_000, 1_000, retryUnreachableSubscriptionAccounts);
      const times = readAt.get('second')!;
      expect(times.length).toBeLessThanOrEqual(21);
      expect(Math.min(...times.slice(1).map((at, index) => at - times[index]))).toBeGreaterThanOrEqual(29_000);
    });

    it('keep waiting when the signed-in owner is changing', async () => {
      failures.set('second', unreachable());
      await settleAtLongDelay();
      h.ownerBoundaryPending = true;
      retryUnreachableSubscriptionAccounts();
      h.ownerBoundaryPending = false;
      await readSubscriptionPool('openai');
      expect(readsOf('second')).toBe(0);
    });

    it.each([['unreachable', unreachable], ['refused', refused]] as const)('never hold back a manual refresh while %s', async (_name, failure) => {
      failures.set('second', failure());
      await settleAtLongDelay();
      await readSubscriptionPool('openai', false, undefined, undefined, { forceRefresh: true });
      expect(readsOf('second')).toBe(1);
    });
  });

  function createCodexAccountRetryHarness(
    queueStore?: Pick<AgentInputCoordinatorDeps, 'loadQueueSnapshot' | 'persistQueueSnapshot'>,
    prepareSendUserMessage?: Parameters<typeof sharedAccountSendTransaction>[0]['prepareSendUserMessage'],
    onNativeStart?: (opts: StartSessionOptions) => void,
    nativeSessionId?: (opts: StartSessionOptions) => string,
    options: {
      beforeSend?: (id: string) => Promise<unknown>; nativeId?: () => string | undefined;
      wire?: (agent: BaseAgent, sessions: Map<string, Session>, logger: Logger) => Partial<Parameters<typeof sharedAccountSendTransaction>[0]>;
    } = {},
  ) {
    const sessions = new Map<string, Session>();
    const setModel = vi.fn<NonNullable<AgentSessionHandle['setModel']>>(async () => {});
    const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const switchDeps: Partial<MakerSessionAgentSwitchHandlerDeps> = {
      pendingSwitches, log: logger,
      getLiveSession: (id: string) => sessions.get(id),
      selectSameAgentModel: async (sessionId, intent) => {
        const result = await applyRuntimeSetModelChange({
          sessionId, model: intent.model, providerId: intent.providerId, contextWindowBudget: 128000,
          maker: { getSession: id => sessions.get(id), listActiveSessions: () => [...sessions.values()],
            closeSession: async () => { throw new Error('Unexpected Codex rebuild'); } },
        });
        return { deferred: result.status !== 'applied' };
      },
    };
    const completeNativeTurn = new Map<string, () => void>();
    const sent: Array<[string, unknown]> = [];
    const nativeStart = vi.fn<BaseAgent['startSession']>(async opts => {
      let finish!: () => void;
      const closed = new Promise<void>(resolve => { finish = resolve; });
      const done = new Promise<boolean>(resolve => { completeNativeTurn.set(opts.sessionId!, () => resolve(true)); });
      onNativeStart?.(opts);
      return { id: nativeSessionId?.(opts) ?? opts.resumeSessionId ?? opts.sessionId!, agentKind: 'codex', model: opts.model!, setModel, steer: vi.fn(), getUsageSnapshot: vi.fn(),
        send: async message => { sent.push([opts.sessionId!, message]); },
        close: async () => finish(), abort: async () => {}, events: async function* () {
          if (await Promise.race([closed.then(() => false), done])) yield { type: 'done', data: {} };
          await closed;
        },
        setInteractionResolver() {},
      };
    });
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: nativeStart } as unknown as BaseAgent);
    const persisted = vi.fn<NonNullable<Parameters<typeof sharedAccountSendTransaction>[0]['createDbMessage']>>(async () => {});
    const transaction = sharedAccountSendTransaction({
      ...(prepareSendUserMessage ? { prepareSendUserMessage } : {}),
      applyPendingAgentSwitch: async id => {
        await applyPendingAgentSwitchIfIdle(switchDeps as MakerSessionAgentSwitchHandlerDeps, id);
        await options.beforeSend?.(id);
      },
      getSession: id => sessions.get(id),
      bootstrapSession: async opts => {
        const id = opts.id!;
        const handle = await agent.startSession({ ...opts, sessionId: id, providerId: 'openai',
          resumeSessionId: options.nativeId ? options.nativeId() : 'native-' + id } as StartSessionOptions);
        const session = new Session({ id, agentKind: 'codex', workDir: opts.workingDir,
          permissionMode: 'default', capabilities: { switchModel: { supported: true } } as never, handle, logger });
        sessions.set(id, session);
        session.onEvent(event => {
          if (event.type === 'done') coordinator.onTurnEvent(id, 'done', undefined, undefined, event);
        });
        return { session, didInjectOrcaInstructions: false, didInjectProjectContext: false };
      },
      createDbMessage: persisted,
      ...options.wire?.(agent, sessions, logger),
    });
    const steerToAgent = vi.fn<AgentInputCoordinatorDeps['steerToAgent']>(async () => {});
    const createUserMessage = vi.fn<AgentInputCoordinatorDeps['createUserMessage']>();
    const isTurnRunning = vi.fn(() => false);
    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(
      async (...args) => (await transaction.sendToAgentAccepted(...args)).outcome,
    );
    const coordinator = new AgentInputCoordinator({
      ...queueStore,
      describeQueueBehindDispatch: (_id, item, pending) => buildOrcaQueueDispatchNote(item, pending),
      closeSessionForRebuild: async () => {},
      sendToAgent,
      steerToAgent, abortSession: async () => {}, touchUserSend: async () => {},
      createUserMessage, isTurnRunning, hasPendingInteraction: () => false,
      getAgentKind: () => 'codex', getSdkSessionId: async () => undefined,
      getTurnGeneration: () => null, emitProjection() {},
    });
    return { coordinator, nativeStart, persisted, sent, sessions, sendToAgent, steerToAgent, createUserMessage, isTurnRunning, completeNativeTurn, setModel, pendingSwitches };
  }

  function enqueueCodexRetryInput(
    coordinator: AgentInputCoordinator, id: string, clientId: string, originKind?: 'session' | 'orca', expiresAtMs?: number,
  ) {
    const item: Parameters<AgentInputCoordinator['enqueue']>[1] = {
      clientId, text: clientId, persistedContent: clientId,
      model: 'gpt-6', effort: 'medium', workingDir: '/work', permissionMode: 'default',
      createOpts: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', workingDir: '/work' },
      chatMessage: { role: 'user', clientId, content: clientId, isStreaming: false, createdAt: new Date().toISOString() },
      origin: originKind ? { kind: originKind, senderSessionId: 'common-sender', senderLabel: 'Common sender', displayText: clientId } : undefined,
      expiresAtMs,
    };
    coordinator.enqueue(id, item);
    return item;
  }

  function bindCodexDuringCatalogOutage(task: string, thread: string) {
    const keys = [`task:${task}`, `native:${thread}`];
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    for (const key of keys) h.bindings.set(key, { providerId: 'openai', accountId: 'second' });
    h.tokens.mockResolvedValue({ identity: 'account', chatgptAccountId: 'second', canDispatch: () => true });
    h.rpc.mockRejectedValue(unreachable());
    return keys;
  }

  it.each([
    'reconnects', 'another entry evaluates routing', 'user switches', 'automatic switch after user switch',
    'computer group moves after user switch', 'companion settings change after user switch', 'plugin group moves after user switch',
    'login expires', 'source disabled', 'model disabled', 'model disabled beside another account', 'model disabled beside any account', 'already moved', 'new task',
  ] as const)('keeps a waiting Codex input on its source while the account service is unreachable: %s', async scenario => {
    vi.useFakeTimers();
    const id = 'keep-waiting-source';
    const clientId = 'waiting-input';
    const codex = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6', agentDeviceId: null };
    const claude = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'opus', agentDeviceId: null };
    const other = { ...claude, providerId: 'anthropic-other' };
    const pluginGroup = 'acp-plugin:example:ag';
    const plugin = { agentKind: 'acp' as const, providerId: 'acp-plugin:_root__example:ag', model: 'plugin-model', agentDeviceId: 'mini' as string | null };
    let route: { agentKind: 'codex' | 'cc' | 'acp'; providerId: string; model: string; agentDeviceId: string | null } = codex;
    let offline = false;
    let knownUnavailable = scenario === 'new task';
    let authenticated = true;
    const claudeSent = vi.fn();
    const makerKind = (kind: typeof route.agentKind) => kind === 'cc' ? 'claude-code' as const : kind;
    const recordMove = (by: 'user' | 'model-group' | 'provider-group' | 'config-sync', to: typeof route) => {
      recordSessionRuntimeRouteChange(id, { from: { ...route, agentKind: makerKind(route.agentKind) },
        to: { ...to, agentKind: makerKind(to.agentKind) }, by, reason: by === 'config-sync' ? 'config-sync' : 'explicit' });
      route = to;
    };
    const moveToClaude = (by: Parameters<typeof recordMove>[0], to: typeof route = claude) => {
      const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
      let finish!: () => void;
      const closed = new Promise<void>(resolve => { finish = resolve; });
      sessions.set(id, new Session({ id, agentKind: makerKind(to.agentKind), workDir: '/work', permissionMode: 'default',
        capabilities: {} as never, logger, handle: { id, agentKind: makerKind(to.agentKind), model: to.model, send: async (message: unknown) => { claudeSent(message); },
          close: async () => finish(), abort: async () => {}, events: async function* () { await closed; }, setInteractionResolver() {},
        } as unknown as AgentSessionHandle }));
      recordMove(by, to);
    };
    let leavesClaude = false;
    const performCrossSwitch = vi.fn(async () => {
      moveToClaude('model-group', leavesClaude ? other : claude);
      leavesClaude = false;
      return { switched: true };
    });
    const movesComputer = scenario === 'computer group moves after user switch';
    const beforeSend = async (taskId: string) => {
      const routed = await routeModelGroup(taskId);
      if (route === plugin) await pluginGroups.beforeSend(taskId);
      if (movesComputer && leavesClaude && !coordinator.isAwaitingCodexAccount(taskId, route)) {
        leavesClaude = false;
        moveToClaude('provider-group', other);
      }
      return routed;
    };
    const pluginConfig = normalizeLocalProviderGroupConfig({ autoSwitch: true, members: [
      { kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: plugin.providerId, paused: true },
    ] }, pluginGroup)!;
    const pluginGroups = createProviderGroupService({
      router: { markTried: () => new Set<string>(), pick: async () => ({ kind: 'member', member: pluginConfig.members[0]!, label: 'Local', resolved: [] }) },
      readGroup: () => pluginConfig,
      readBinding: () => ({ providerId: pluginGroup, memberKey: `device:mini:${plugin.providerId}`, at: 1 }),
      writeBinding: async () => {}, isTurnRunning: () => false, isFailoverEligible: async () => true,
      readPluginSessionRow: async () => ({ ...route, remoteHostId: null, sdkSessionId: null }),
      switchAgentLocation: async (_task: string, next: { providerId: string | null; agentDeviceId: string | null }) =>
        moveToClaude('provider-group', { ...plugin, providerId: next.providerId ?? pluginGroup, agentDeviceId: next.agentDeviceId }),
      log: { info() {}, warn() {}, error() {}, debug() {} },
    } as unknown as Parameters<typeof createProviderGroupService>[0]);
    const companion = createBotModelRouteReconciler({
      ownerEpoch: () => 'fixture',
      isAwaitingCodexAccount: (task, source) => coordinator.isAwaitingCodexAccount(task, source),
      read: async () => ({ hasRuntimeOverride: false, current: { ...route, agentKind: makerKind(route.agentKind), effort: null, fastMode: false },
        chain: [{ harness: 'claude', model: other.model, providerId: other.providerId, effort: '', fastMode: false }] }),
      apply: async () => moveToClaude('config-sync', other),
    });
    const changesAccount = scenario === 'model disabled beside another account' || scenario === 'model disabled beside any account';
    const disabledModelTarget = scenario === 'model disabled' || changesAccount ? { ...codex, model: 'gpt-6-next',
      ...(scenario === 'model disabled beside any account' ? {} : { accountId: changesAccount ? 'third' : 'second' }) } : undefined;
    const applySameEngineRoute = vi.fn(async () => { recordMove('model-group', { ...codex, model: 'gpt-6-next' }); return {}; });
    const routeModelGroup = (taskId: string) => runModelGroupBeforeSend({
      commitRoutePick() {},
      readSession: async () => route,
      isAwaitingCodexAccount: (task, source) => coordinator.isAwaitingCodexAccount(task, source),
      evaluateTurnRouting: async () => (route === codex ? knownUnavailable : leavesClaude && !movesComputer) ? {
        action: 'switch', cause: scenario === 'source disabled' || disabledModelTarget ? 'source-disabled' : 'preflight-unavailable', selection: { type: 'route', id: 'fixture' }, groupName: 'Fixture',
        fromLabel: 'Codex', toLabel: 'Claude', target: disabledModelTarget ?? (leavesClaude ? other : claude), crossEngine: !disabledModelTarget, crossAccount: changesAccount, crossLocation: false,
      } : { action: 'keep', reason: 'current-optimal' },
      applySameEngineRoute,
      performCrossSwitch,
    }, taskId);
    const { coordinator, nativeStart, persisted, sent, sessions, sendToAgent } = createCodexAccountRetryHarness(
      undefined, undefined, undefined, undefined, { beforeSend, ...(scenario === 'new task' ? { nativeId: () => undefined } : {}) });
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return authenticated ? { authenticated: true, identity: 'first@example.test' } : { authenticated: false };
    });
    h.tokens.mockImplementation(async () => ({ identity: 'first@example.test', chatgptAccountId: 'first-account', canDispatch: () => true }));
    const waiting = () => expect(coordinator.getProjection(id)).toMatchObject({
      error: expect.stringContaining('CODEX_ACCOUNT_READ_RETRY'), pendingQueue: [expect.objectContaining({ clientId })],
    });
    const stopped = async (error = 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED') => {
      expect(coordinator.getProjection(id).error).toContain(error);
      expect(coordinator.isAwaitingCodexAccount(id, codex)).toBe(false);
      const attempts = sendToAgent.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sendToAgent).toHaveBeenCalledTimes(attempts);
      expect([...sent, ...claudeSent.mock.calls]).toEqual([]);
      expect(persisted).not.toHaveBeenCalled();
    };
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      if (scenario !== 'new task') h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      enqueueCodexRetryInput(coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      if (scenario === 'new task') {
        expect(performCrossSwitch).toHaveBeenCalledOnce();
        expect(claudeSent).toHaveBeenCalledOnce();
        expect(persisted).toHaveBeenCalledOnce();
        return;
      }
      waiting();
      knownUnavailable = true;
      if (scenario === 'reconnects') {
        for (let elapsed = 0; elapsed < 600_000; elapsed += 10_000) {
          await vi.advanceTimersByTimeAsync(10_000);
          waiting();
        }
        offline = false;
        await vi.advanceTimersByTimeAsync(180_000);
      } else if (scenario === 'another entry evaluates routing') {
        await expect(beforeSend(id)).resolves.toEqual({ switched: false });
        offline = false;
        await vi.advanceTimersByTimeAsync(3_001);
      } else if (scenario === 'user switches' || scenario === 'automatic switch after user switch' || movesComputer) {
        await vi.advanceTimersByTimeAsync(10_000);
        waiting();
        moveToClaude('user');
        leavesClaude = scenario !== 'user switches';
        await coordinator.retryLastError(id, clientId);
        await vi.advanceTimersByTimeAsync(180_000);
        expect(claudeSent).toHaveBeenCalledOnce();
        expect(route).toBe(scenario === 'user switches' ? claude : other);
      } else if (scenario === 'companion settings change after user switch' || scenario === 'plugin group moves after user switch') {
        const movesPlugin = scenario === 'plugin group moves after user switch';
        moveToClaude('user', movesPlugin ? plugin : claude);
        if (!movesPlugin) await companion.profileChanged(id);
        await coordinator.retryLastError(id, clientId);
        await vi.advanceTimersByTimeAsync(180_000);
        expect(coordinator.getProjection(id).error).toBeNull();
        expect(claudeSent).toHaveBeenCalledOnce();
        expect(route).toEqual(movesPlugin ? { ...plugin, providerId: pluginGroup, agentDeviceId: null } : other);
      } else if (scenario === 'model disabled') {
        await vi.advanceTimersByTimeAsync(3_001);
        waiting();
        expect(applySameEngineRoute).toHaveBeenCalledOnce();
        offline = false;
        await vi.advanceTimersByTimeAsync(180_000);
        expect(nativeStart).toHaveBeenCalledOnce();
        expect(sent).toEqual([[id, { type: 'user', content: clientId }]]);
      } else if (scenario === 'source disabled' || changesAccount) {
        await vi.advanceTimersByTimeAsync(3_001);
        await stopped('MODEL_SELECTION_UNAVAILABLE');
        expect(route).toBe(codex);
        expect(applySameEngineRoute).not.toHaveBeenCalled();
        expect(h.bindings.get('task:' + id)).toEqual({ providerId: 'openai', accountId: 'second' });
      } else if (scenario === 'login expires') {
        await vi.advanceTimersByTimeAsync(10_000);
        waiting();
        offline = false;
        authenticated = false;
        await vi.advanceTimersByTimeAsync(60_000);
        await stopped();
      } else {
        moveToClaude('model-group');
        await vi.advanceTimersByTimeAsync(3_001);
        await stopped();
      }
      expect(performCrossSwitch).toHaveBeenCalledTimes(scenario === 'automatic switch after user switch' ? 1 : 0);
      if (scenario === 'reconnects' || scenario === 'another entry evaluates routing') {
        expect(nativeStart).toHaveBeenCalledOnce();
        expect(sent).toEqual([[id, { type: 'user', content: clientId }]]);
      }
      if (scenario !== 'login expires' && scenario !== 'already moved' && scenario !== 'source disabled' && !changesAccount) {
        expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([clientId]);
        expect(coordinator.getProjection(id).pendingQueue).toEqual([]);
        expect(coordinator.isAwaitingCodexAccount(id, codex)).toBe(false);
      }
    } finally {
      coordinator.clearSession(id);
      clearSessionRuntimeControlState(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([
    ['another computer, then back', 'same'], ['another computer, then back', 'changed'],
    ['straight back', 'same'], ['straight back', 'changed'],
    ['straight back', 'same after reconnecting'], ['straight back', 'changed after reconnecting'],
    ['stays away', 'same'], ['stays away', 'changed'],
  ] as const)('checks the waiting account whenever a failed computer start lands on its source: %s, %s account', async (path, login) => {
    vi.useFakeTimers();
    const id = 'start-fallback-source';
    const clientId = 'waiting-input';
    const group = normalizeProviderGroupConfig({ strategy: 'order', autoSwitch: true, members: [
      { kind: 'device', agentDeviceId: 'mini', providerId: 'openai' },
      ...(path === 'another computer, then back' ? [{ kind: 'device', agentDeviceId: 'studio', providerId: 'openai' }] : []),
      { kind: 'local' },
    ] }, 'openai')!;
    const member = (device: string | null) => group.members.find(entry => (entry.agentDeviceId ?? null) === device)!;
    const row: ProviderGroupSessionRow & { id: string; clearedAt: null } = { id, clearedAt: null, agentKind: 'codex', model: 'gpt-6',
      providerId: 'openai', agentDeviceId: null, remoteHostId: null, sdkSessionId: 'native-' + id };
    let binding: ProviderGroupBinding | null = null;
    let offline = false;
    let identity = 'first@example.test';
    const down = new Set<string>();
    const startedOn: Array<string | null> = [];
    const remoteSent = vi.fn();
    const move = (by: 'user' | 'provider-group', agentDeviceId: string) => {
      const from = { agentKind: 'codex' as const, providerId: 'openai', model: row.model, agentDeviceId: row.agentDeviceId };
      Object.assign(row, { agentDeviceId, sdkSessionId: null });
      binding = { providerId: 'openai', memberKey: member(agentDeviceId).key, at: 1 };
      recordSessionRuntimeRouteChange(id, { from, to: { ...from, agentDeviceId }, by, reason: 'explicit' });
    };
    const groups = createProviderGroupService({
      router: {
        markTried: (_id: string, key: string) => down.add(key), triedThisTurn: () => down, clearTried() {}, noteStart() {},
        pick: async ({ exclude }: { exclude?: ReadonlySet<string> }) => {
          const next = group.members.find(entry => !down.has(entry.key) && !exclude?.has(entry.key));
          return next ? { kind: 'member', member: next, label: next.key, resolved: [] } : { kind: 'unavailable' };
        },
        markCooling() {}, coolingInfo: () => null, isCooling: () => false,
      },
      directory: { invalidate() {}, memberLabel: (entry: { key: string }) => entry.key },
      isAwaitingCodexAccount: (task: string, source: Parameters<AgentInputCoordinator['isAwaitingCodexAccount']>[1]) =>
        coordinator.isAwaitingCodexAccount(task, source),
      readGroup: () => group, readBinding: () => binding, writeBinding: async (_id: string, next: ProviderGroupBinding | null) => { binding = next; },
      isReleased: () => false, markReleased: async () => {}, readSessionRow: async () => row,
      persistRoute: async (_id: string, route: { agentDeviceId: string | null; providerId: string | null }) => { Object.assign(row, route); },
      hasAssistantHistory: async () => false, isFailoverEligible: async () => true, isTurnRunning: () => false, hasLiveSession: () => false,
      readResetAt: () => null, now: () => Date.now(), log: { info() {}, warn() {}, error() {}, debug() {} },
    } as unknown as Parameters<typeof createProviderGroupService>[0]);
    const harness = createCodexAccountRetryHarness(undefined, undefined, undefined, undefined, {
      beforeSend: async () => { if (path === 'another computer, then back' && row.agentDeviceId === 'mini') {
        down.add(member('mini').key);
        move('provider-group', 'studio');
      } },
      wire: (agent, sessions, logger) => ({
        ...sharedAccountRegisterWiring({
          getSessionRowSnapshotStrict: async () => row,
          setSdkSessionId: nativeId => { row.sdkSessionId = nativeId; },
          admitLocalSessionRoute: async () => {},
          providerGroupService: groups,
          applyProviderGroupAssignment: async (opts: { providerId?: string | null; agentDeviceId?: string }) => {
            const context = binding ? await groups.assignBeforeStart({ sessionId: id, agentKind: 'codex', model: row.model! }) : null;
            if (context?.overrideRoute) Object.assign(opts, { providerId: context.route.providerId, agentDeviceId: context.route.agentDeviceId ?? undefined });
            return context;
          },
          createSessionWithRuntimePlugins: async (opts: StartSessionOptions & { agentDeviceId?: string }) => {
            startedOn.push(opts.agentDeviceId ?? null);
            if (opts.agentDeviceId && path !== 'stays away') throw new Error('[REMOTE_AGENT_UNAVAILABLE] failed to start');
            if (opts.agentDeviceId) (await acquireSubscriptionAccount('openai', 'gpt-6', [], false, { agent: 'codex' }))!.release();
            let finish!: () => void;
            const closed = new Promise<void>(resolve => { finish = resolve; });
            const handle = opts.agentDeviceId ? { id: 'remote-thread', agentKind: 'codex', model: row.model, send: async (message: unknown) => { remoteSent(message); },
              close: async () => finish(), abort: async () => {}, events: async function* () { await closed; }, setInteractionResolver() {},
            } as unknown as AgentSessionHandle : await agent.startSession({ ...opts, sessionId: id, resumeSessionId: row.sdkSessionId ?? undefined });
            const session = new Session({ id, agentKind: 'codex', workDir: '/work', permissionMode: 'default', capabilities: {} as never, handle, logger,
              ...(opts.agentDeviceId ? { agentDeviceId: opts.agentDeviceId } : {}) });
            sessions.set(id, session);
            return session;
          },
        }),
        reconcileCreateOptsWithDb: async (_id, opts) => {
          Object.assign(opts, { providerId: row.providerId, agentDeviceId: row.agentDeviceId ?? undefined });
        },
      }),
    });
    const { coordinator, nativeStart, persisted, sent, sessions } = harness;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId: identity, canDispatch: () => true }));
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      enqueueCodexRetryInput(coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      expect(startedOn).toEqual([null]);
      const reconnectsLater = login.endsWith('after reconnecting');
      const changed = login.startsWith('changed');
      const reconnect = async () => {
        offline = false;
        if (changed) identity = 'other@example.test';
        await refreshSubscriptionPool('openai', true);
      };
      if (!reconnectsLater) await reconnect();
      move('user', 'mini');
      if (path === 'straight back') h.bindings.delete('task:' + id);
      await coordinator.retryLastError(id, clientId);
      if (reconnectsLater) {
        await vi.advanceTimersByTimeAsync(1);
        expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
        expect([...sent, ...persisted.mock.calls]).toEqual([]);
        await reconnect();
      }
      await vi.advanceTimersByTimeAsync(180_000);
      if (reconnectsLater) expect(startedOn.slice(0, 3)).toEqual([null, 'mini', null]);
      else expect(startedOn).toEqual([null, ...(path === 'stays away' ? ['mini'] : path === 'straight back' ? ['mini', null] : ['studio', null])]);
      expect(row.agentDeviceId).toBe(path === 'stays away' ? 'mini' : null);
      const refused = path !== 'stays away' && changed;
      expect(nativeStart).toHaveBeenCalledTimes(path === 'stays away' || refused ? 0 : 1);
      expect(sent).toHaveLength(path === 'stays away' || refused ? 0 : 1);
      expect(remoteSent).toHaveBeenCalledTimes(path === 'stays away' ? 1 : 0);
      expect(persisted.mock.calls.map(([, message]) => message.clientId)).toEqual(refused ? [] : [clientId]);
      expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual(refused ? [clientId] : []);
      if (refused) expect(coordinator.getProjection(id).error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      else expect(coordinator.getProjection(id).error).toBeNull();
    } finally {
      coordinator.clearSession(id);
      clearSessionRuntimeControlState(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([
    ['merged into the previous message', 'same'], ['merged into the previous message', 'changed'],
    ['added to a running turn', 'same'], ['added to a running turn', 'changed'],
    ['followed by another waiting message', 'same'], ['followed by another waiting message', 'changed'],
  ] as const)('keeps a waiting input tied to its account after the user leaves and returns: %s, %s account', async (action, login) => {
    vi.useFakeTimers();
    const id = 'returned-waiting-input';
    const clientId = 'waiting-input';
    const nextId = 'next-input';
    let agentDeviceId: string | null = null;
    let nativeId = 'native-' + id;
    let offline = true;
    let identity = 'first@example.test';
    const move = (target: string | null) => {
      const from = { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6', agentDeviceId };
      recordSessionRuntimeRouteChange(id, { from, to: { ...from, agentDeviceId: target }, by: 'user', reason: 'explicit' });
      agentDeviceId = target;
    };
    const { coordinator, persisted, sent, sessions, steerToAgent, isTurnRunning, completeNativeTurn } = createCodexAccountRetryHarness(
      undefined, undefined, undefined, undefined, {
        beforeSend: async () => { currentCodexAccountReadRetryIdentity({ agentKind: 'codex', providerId: 'openai', agentDeviceId }); },
        nativeId: () => {
          if (agentDeviceId) throw new Error('[REMOTE_AGENT_UNAVAILABLE] failed to start');
          return nativeId;
        },
      });
    const reconnect = async () => {
      offline = false;
      if (login === 'changed') identity = 'other@example.test';
      await refreshSubscriptionPool('openai', true);
    };
    const finishTurn = async () => {
      isTurnRunning.mockReturnValue(false);
      completeNativeTurn.get(id)!();
      await vi.advanceTimersByTimeAsync(180_000);
    };
    const queued = () => coordinator.getProjection(id).pendingQueue.map(item => item.clientId);
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId: identity, canDispatch: () => true }));
    try {
      offline = false;
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      const waitingItem = enqueueCodexRetryInput(coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      enqueueCodexRetryInput(coordinator, id, nextId);
      move('mini');
      await coordinator.retryLastError(id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('REMOTE_AGENT_UNAVAILABLE');
      expect(queued()).toEqual([clientId, nextId]);
      move(null);
      nativeId = 'native-returned';
      const pair = action === 'followed by another waiting message';
      if (!pair) await reconnect();
      coordinator.move(id, nextId, 0);
      let merge: unknown;
      if (action === 'merged into the previous message') {
        try { merge = coordinator.mergeManualQueue(id, [nextId, clientId]); } catch (error) { merge = error; }
      }
      await coordinator.retryLastError(id);
      await vi.advanceTimersByTimeAsync(1);
      if (pair) {
        expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
        expect(sent).toEqual([]);
        await reconnect();
        await vi.advanceTimersByTimeAsync(180_000);
      } else expect(sent).toHaveLength(1);
      if (action === 'added to a running turn') {
        isTurnRunning.mockReturnValue(true);
        const steered = await coordinator.steer(id, waitingItem, { removeFromQueue: true });
        expect(steerToAgent).not.toHaveBeenCalled();
        expect(steered).toBe(false);
        expect(queued()).toEqual([clientId]);
      }
      if (sent.length) await finishTurn();
      const dispatched = login === 'same' ? [nextId, clientId] : pair ? [] : [nextId];
      expect(sent.map(([, message]) => message)).toEqual(dispatched.map(content => ({ type: 'user', content })));
      expect(persisted.mock.calls.map(([, message]) => message.clientId)).toEqual(dispatched);
      expect(queued()).toEqual([nextId, clientId].filter(entry => !dispatched.includes(entry)));
      if (login === 'changed') expect(coordinator.getProjection(id).error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      if (action === 'merged into the previous message') expect(merge).toEqual(new Error('Queue items cannot be merged'));
    } finally {
      coordinator.clearSession(id);
      clearSessionRuntimeControlState(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([false, true])('sends once after stopping a resumed Codex turn during a catalog outage (pending selection=%s)', async pending => {
    vi.useFakeTimers();
    const id = 'resume-during-catalog-outage';
    const { coordinator, nativeStart, sent, persisted, completeNativeTurn, sessions, setModel, pendingSwitches } = createCodexAccountRetryHarness();
    bindCodexDuringCatalogOutage(id, 'native-' + id);
    setSessionProvider(id, 'openai');
    try {
      enqueueCodexRetryInput(coordinator, id, 'original');
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toEqual([[id, { type: 'user', content: 'original' }]]);
      coordinator.stop(id);
      completeNativeTurn.get(id)!();
      await vi.advanceTimersByTimeAsync(1);
      if (pending) await pendingSwitches.set(id, {
        sameAgentSelection: true, targetAgentKind: 'codex', providerId: 'openai', model: 'gpt-6',
      });
      enqueueCodexRetryInput(coordinator, id, 'continue');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(coordinator.getProjection(id).error).toBeFalsy();
      expect(sent).toEqual(['original', 'continue'].map(content => [id, { type: 'user', content }]));
      expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual(['original', 'continue']);
      expect(nativeStart).toHaveBeenCalledOnce();
      expect(setModel).toHaveBeenCalledTimes(pending ? 1 : 0);
      if (pending) expect(setModel).toHaveBeenCalledWith('gpt-6', { providerId: 'openai', contextWindowBudget: 128000 });
      expect(pendingSwitches.get(id)).toBeFalsy();
    } finally {
      coordinator.clearSession(id);
      clearSessionProvider(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([
    ['different model', 'CODEX_ACCOUNT_SERVICE_UNREACHABLE'],
    ['engine changed', 'CODEX_ACCOUNT_SERVICE_UNREACHABLE'],
    ['thread changed', 'CODEX_ACCOUNT_SERVICE_UNREACHABLE'],
    ['account changed', 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'],
    ['task rebound', 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'],
    ['signed out', 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'],
    ['disabled', 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'],
    ['limited', 'SUBSCRIPTION_ACCOUNT_LIMITED'],
  ])('does not apply an unconfirmed Codex model when %s', async (scenario, code) => {
    const keys = bindCodexDuringCatalogOutage('resume', 'thread');
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', keys, false, { agent: 'codex', resuming: true });
    const apply = vi.fn(async () => {});
    const handle = { id: 'thread', model: 'gpt-6' };
    try {
      if (scenario === 'engine changed') handle.model = 'model-b';
      if (scenario === 'thread changed') handle.id = 'another-thread';
      if (scenario === 'task rebound') h.bindings.set('task:resume', { providerId: 'openai', accountId: 'default' });
      if (scenario === 'disabled') h.pools.openai!.accounts[0]!.paused = true;
      if (scenario === 'account changed') h.tokens.mockResolvedValue({
        identity: 'account', chatgptAccountId: 'different', canDispatch: () => true,
      });
      if (scenario === 'signed out') h.tokens.mockResolvedValue({
        identity: 'account', chatgptAccountId: 'second', canDispatch: () => false,
      });
      if (scenario === 'limited') lease!.observeFailure({ codexErrorInfo: 'usageLimitExceeded' }, 'gpt-6', 'run');
      await expect(lease!.changeModel(scenario === 'different model' ? 'model-b' : 'gpt-6', apply, handle)).rejects.toThrow(code);
      expect(apply).not.toHaveBeenCalled();
    } finally { lease?.release(); }
  });

  it('rejects rebinding while the live Codex model settings are being applied', async () => {
    const keys = bindCodexDuringCatalogOutage('resume', 'thread');
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', keys, false, { agent: 'codex', resuming: true });
    const apply = vi.fn(async () => { h.bindings.delete('native:thread'); });
    try {
      await expect(lease!.changeModel('gpt-6', apply, { id: 'thread', model: 'gpt-6' }))
        .rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      expect(apply).toHaveBeenCalledOnce();
    } finally { lease?.release(); }
  });

  it('honors recovered and retained Codex membership after an unreachable catalog', async () => {
    const keys = bindCodexDuringCatalogOutage('resume', 'thread');
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', keys, false, { agent: 'codex', resuming: true });
    const apply = vi.fn(async () => {});
    const handle = { id: 'thread', model: 'gpt-6' };
    try {
      await lease!.changeModel('gpt-6', apply, handle);
      h.rpc.mockResolvedValueOnce({ data: [], nextCursor: null });
      await refreshSubscriptionPoolCodexModels(true);
      await expect(lease!.changeModel('gpt-6', apply, handle)).rejects.toThrow('does not offer this model');
      await refreshSubscriptionPoolCodexModels(true);
      await expect(lease!.changeModel('gpt-6', apply, handle)).rejects.toThrow('does not offer this model');
      h.rpc.mockResolvedValueOnce({ data: [{ id: 'gpt-6' }], nextCursor: null });
      await refreshSubscriptionPoolCodexModels(true);
      await refreshSubscriptionPoolCodexModels(true);
      await lease!.changeModel('gpt-6', apply, handle);
      await expect(lease!.changeModel('model-b', apply, handle)).rejects.toThrow('does not offer this model');
      expect(apply).toHaveBeenCalledTimes(2);
    } finally { lease?.release(); }
  });

  it.each([true, false])('preserves the batch follower account after the deferred head expires (account changed=%s)', async changed => {
    vi.useFakeTimers();
    const id = 'expired-batch-head-codex';
    const original = 'expiring-original-input';
    const following = 'surviving-following-input';
    const { coordinator, nativeStart, persisted, sent, sendToAgent, sessions } = createCodexAccountRetryHarness();
    let identity = 'first@example.test';
    let chatgptAccountId = 'first-account';
    let offline = false;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId, canDispatch: () => true }));
    h.login.mockImplementation(async () => {
      if (changed) {
        identity = 'second@example.test';
        chatgptAccountId = 'second-account';
      }
      offline = false;
    });
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      coordinator.setInputWritePause(id, true);
      const startedAt = Date.now();
      enqueueCodexRetryInput(coordinator, id, original, 'session', startedAt + 1_000);
      enqueueCodexRetryInput(coordinator, id, following, 'session', startedAt + 60_000);
      coordinator.setInputWritePause(id, false);
      await vi.advanceTimersByTimeAsync(1);

      expect(sendToAgent).toHaveBeenCalledTimes(1);
      const request = JSON.stringify(sendToAgent.mock.calls[0]?.[1]);
      expect(request).toContain('[2 queued messages');
      expect(request).toContain(original);
      expect(request).toContain(following);
      expect(coordinator.getProjection(id)).toMatchObject({
        error: expect.stringContaining('CODEX_ACCOUNT_READ_RETRY'),
        recovery: { kind: 'queue-head', clientId: original },
      });
      expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([original, following]);
      expect(nativeStart).not.toHaveBeenCalled();
      expect(persisted).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second',
        loginKey: 'expired-batch-head-codex' });
      await vi.advanceTimersByTimeAsync(2_498);
      expect(sendToAgent).toHaveBeenCalledTimes(1);
      expect(coordinator.getProjection(id).recovery).toMatchObject({ kind: 'queue-head', clientId: original });
      expect(persisted).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4_000);
      expect(sendToAgent).toHaveBeenCalledTimes(2);
      const retry = JSON.stringify(sendToAgent.mock.calls[1]?.[1]);
      expect(retry).toContain(following);
      expect(retry).not.toContain(original);
      if (changed) {
        expect.soft(nativeStart).not.toHaveBeenCalled();
        expect.soft(persisted).not.toHaveBeenCalled();
        expect.soft(sent).toEqual([]);
        expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([following]);
        expect(coordinator.getProjection(id).error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      } else {
        expect(nativeStart).toHaveBeenCalledTimes(1);
        expect(persisted.mock.calls.map(([, row]) => [row.clientId, row.content])).toEqual([[following, following]]);
        expect(sent).toEqual([[id, { type: 'user', content: expect.stringMatching(/\nsurviving-following-input$/) }]]);
        expect(coordinator.getProjection(id).pendingQueue).toEqual([]);
      }
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([
    { moved: true, kind: 'session' },
    { moved: false, kind: 'session' },
    { moved: true, kind: 'orca' },
  ] as const)('keeps a pinned Codex input out of a queued batch and its notes ($kind, head moved=$moved)', async ({ moved, kind }) => {
    vi.useFakeTimers();
    const id = 'target';
    const original = 'original-account-input';
    const following = 'following-account-input';
    const { coordinator, persisted, sent, sessions, steerToAgent, createUserMessage, isTurnRunning } = createCodexAccountRetryHarness();
    let identity = 'first@example.test';
    let chatgptAccountId = 'first-account';
    let offline = false;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId, canDispatch: () => true }));
    h.login.mockImplementation(async () => {
      identity = 'second@example.test';
      chatgptAccountId = 'second-account';
      offline = false;
    });
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      const originalItem = enqueueCodexRetryInput(coordinator, id, original, kind);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');

      enqueueCodexRetryInput(coordinator, id, following, kind);
      if (moved) {
        await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'batch-retry' });
        coordinator.move(id, following, 0);
      } else {
        offline = false;
      }
      await vi.advanceTimersByTimeAsync(4_000);
      const dispatched = moved ? following : original;
      const retained = moved ? original : following;
      expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([dispatched]);
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent[0])).toContain(dispatched);
      expect(JSON.stringify(sent[0])).not.toContain(retained);
      expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([retained]);
      if (moved && kind === 'session') {
        expect(identity).toBe('second@example.test');
        isTurnRunning.mockReturnValue(true);
        const accepted = await coordinator.steer(id, originalItem, { removeFromQueue: true });
        expect.soft(accepted).toBe(false);
        expect.soft(steerToAgent).not.toHaveBeenCalled();
        expect.soft(createUserMessage).not.toHaveBeenCalled();
        expect.soft(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([following]);
        expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([original]);
      }
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([
    { scenario: 'manual merge after a switch', changed: true, merge: true },
    { scenario: 'settled live session on the original account', changed: false, merge: false },
    { scenario: 'settled live session on a different account', changed: true, merge: false },
  ])('keeps the original Codex retry identity after reordering: $scenario', async ({ changed, merge }) => {
    vi.useFakeTimers();
    const id = 'reordered-codex-target';
    const original = 'original-account-input';
    const following = 'following-account-input';
    const { coordinator, nativeStart, persisted, sent, sessions, completeNativeTurn } = createCodexAccountRetryHarness();
    let identity = 'first@example.test';
    let chatgptAccountId = 'first-account';
    let offline = false;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId, canDispatch: () => true }));
    h.login.mockImplementation(async () => {
      if (changed) {
        identity = 'second@example.test';
        chatgptAccountId = 'second-account';
      }
      offline = false;
    });
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      enqueueCodexRetryInput(coordinator, id, original);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      enqueueCodexRetryInput(coordinator, id, following);
      await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'manual-trial' });

      coordinator.setInputWritePause(id, true);
      coordinator.move(id, following, 0);
      if (merge) expect.soft(() => coordinator.mergeManualQueue(id, [following, original])).toThrow('Queue items cannot be merged');
      coordinator.setInputWritePause(id, false);
      await vi.advanceTimersByTimeAsync(4_000);
      expect.soft(persisted.mock.calls.map(([, row]) => [row.clientId, row.content])).toEqual([[following, following]]);
      expect.soft(sent).toEqual([[id, { type: 'user', content: following }]]);
      expect.soft(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([original]);
      if (merge) return;

      const live = sessions.get(id);
      expect(live?.sdkSessionId).toBe('native-' + id);
      completeNativeTurn.get(id)!();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessions.get(id)).toBe(live);
      expect(nativeStart).toHaveBeenCalledTimes(1);
      expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual(changed ? [following] : [following, original]);
      expect(sent).toEqual((changed ? [following] : [following, original]).map(text => [id, { type: 'user', content: text }]));
      expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual(changed ? [original] : []);
      if (changed) expect(coordinator.getProjection(id).error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('refreshes the recovered Codex credential from a startup callback after dispatch', async () => {
    vi.useFakeTimers();
    const id = 'refresh-codex-target';
    const identity = 'first@example.test';
    const chatgptAccountId = 'first-account';
    const accountKey = codexAccountDisplayKey(identity, chatgptAccountId);
    let offline = false;
    let revision = 0;
    const refreshed = vi.fn();
    const { coordinator, persisted, sent, sessions } = createCodexAccountRetryHarness(undefined, undefined, opts => {
      const account = opts[NATIVE_SUBSCRIPTION_ACCOUNT]!;
      setTimeout(AsyncResource.bind(() => {
        void account.readCodexTokens!(true).then(
          tokens => refreshed({ workspace: tokens.chatgptAccountId, current: tokens.canDispatch?.() }),
          error => refreshed({ error: String(error) }),
        );
      }), 100);
    });
    h.pools.openai = { strategy: 'order', accounts: [{
      ...account('second'),
      linkedLogin: { directory: '/fixture/linked', identity, accountKey },
    }] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity, accountKey };
    });
    h.tokens.mockImplementation(async (_directory, refresh) => {
      if (refresh) revision++;
      const captured = revision;
      return { identity, chatgptAccountId, accessToken: 'fixture-token', canDispatch: () => captured === revision };
    });
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      enqueueCodexRetryInput(coordinator, id, 'original-account-input');
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      offline = false;
      await vi.advanceTimersByTimeAsync(3_001);
      expect(sent).toHaveLength(1);
      expect(persisted).toHaveBeenCalledOnce();
      expect(refreshed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(150);
      expect(revision).toBe(1);
      expect(refreshed).toHaveBeenCalledExactlyOnceWith({ workspace: chatgptAccountId, current: true });
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([
    { failure: 'missing file', error: Object.assign(new Error('fixture missing path'), { code: 'ENOENT' }), code: undefined },
    { failure: 'permission denied', error: Object.assign(new Error('fixture private path'), { code: 'EACCES' }),
      code: 'CODEX_RETRY_CREDENTIAL_PERMISSION_DENIED' },
    { failure: 'invalid JSON', error: new SyntaxError('fixture private file contents'),
      code: 'CODEX_RETRY_CREDENTIAL_JSON_INVALID' },
  ])('diagnoses Codex retry credential read failure: $failure', async ({ error, code }) => {
    const nativeKey = 'task:retry-credential-diagnostic';
    const email = 'first@example.test';
    const chatgptAccountId = 'first-account';
    const identity = {
      owner: h.owner, providerId: 'openai', accountId: 'second', nativeKey,
      accountKey: codexAccountDisplayKey(email, chatgptAccountId)!,
    };
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.bindings.set(nativeKey, { providerId: 'openai', accountId: 'second' });
    h.read.mockResolvedValue({ authenticated: true, identity: email });
    h.tokens.mockResolvedValue({ identity: email, chatgptAccountId, canDispatch: () => true });
    await refreshSubscriptionPool('openai', true);
    const acquire = () => acquireSubscriptionAccount('openai', undefined, [nativeKey], false, { resuming: true });
    const live = await acquire();
    const publicError = '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The original Codex account requires login';
    h.tokens.mockClear().mockRejectedValue(error);
    h.accountWarn.mockClear();
    try {
      expect(live?.revalidateCodexAccountReadRetry).toBeTypeOf('function');
      await expect(live!.revalidateCodexAccountReadRetry!(identity)).rejects.toThrow(publicError);
    } finally {
      live?.release();
    }

    await expect(runCodexAccountReadRetry([{ identity }], acquire)).rejects.toThrow(publicError);
    expect(h.tokens).toHaveBeenCalledTimes(2);
    expect(h.accountWarn.mock.calls).toEqual(code ? [['Codex retry credential check failed', { code }]] : []);
  });

  it.each([
    ['another computer', true, true], ['another computer', false, false],
    ['this computer', true, false],
  ] as const)('matches a waiting account only for a start on its own computer: %s, left by user=%s', async (target, leftByUser, allowed) => {
    const nativeKey = 'native:hosted-thread';
    const email = 'first@example.test';
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.bindings.set('task:hosted', { providerId: 'openai', accountId: 'second' });
    h.read.mockResolvedValue({ authenticated: true, identity: email });
    h.tokens.mockResolvedValue({ identity: email, chatgptAccountId: 'current', canDispatch: () => true });
    await refreshSubscriptionPool('openai', true);
    const hosted = target === 'another computer';
    const nativeStart = vi.fn<BaseAgent['startSession']>(async options => ({
      id: 'hosted-thread', agentKind: 'codex', model: options.model!, send: async () => {}, close: async () => {}, abort: async () => {},
      events: async function* () {}, setInteractionResolver() {},
    }) as unknown as AgentSessionHandle);
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: nativeStart } as unknown as BaseAgent);
    const identity = { owner: h.owner, providerId: 'openai', accountId: 'second', nativeKey, accountKey: codexAccountDisplayKey(email, 'waiting')! };
    const retry = { identity, departure: { leftByUser, everLeft: leftByUser } };
    const acquired = runCodexAccountReadRetry([retry], async () => {
      const lease = await acquireSubscriptionAccount('openai', undefined, ['task:hosted'], false, { agent: 'codex', remote: hosted, ownComputer: hosted });
      lease?.release();
    });
    const started = runCodexAccountReadRetry([retry], async () => {
      const handle = await agent.startSession({ sessionId: 'hosted', providerId: 'openai', model: 'gpt-6', workingDir: '/work',
        ...(hosted ? { deviceHosted: { controllerDeviceId: 'controller' } } : {}) } as unknown as StartSessionOptions);
      await handle.close();
    });
    for (const attempt of [acquired, started]) {
      if (allowed) await expect(attempt).resolves.toBeUndefined();
      else await expect(attempt).rejects.toThrow('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
    }
    expect(nativeStart).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('releases a Codex retry lease when credentials become stale after registration', async () => {
    vi.useFakeTimers();
    const id = 'target';
    const clientId = 'original-account-input';
    const { coordinator, nativeStart, persisted, sent, sessions } = createCodexAccountRetryHarness();
    let offline = false;
    let registeredSignal: AbortSignal | undefined;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity: 'first@example.test' };
    });
    h.tokens.mockImplementation(async () => ({
      identity: 'first@example.test', chatgptAccountId: 'first-account',
      canDispatch: () => {
        const signal = getSessionSubscriptionAccountSignal(id);
        if (!signal) return true;
        registeredSignal = signal;
        return false;
      },
    }));
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      enqueueCodexRetryInput(coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      expect((await readSubscriptionPool('openai')).accounts.find(a => a.id === 'second')?.running).toBe(0);

      offline = false;
      await vi.advanceTimersByTimeAsync(3_001);
      expect(coordinator.getProjection(id).error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      expect(nativeStart).not.toHaveBeenCalled();
      expect(persisted).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([clientId]);
      expect(registeredSignal).toBeDefined();
      expect.soft(registeredSignal?.aborted).toBe(true);
      expect.soft(getSessionSubscriptionAccountSignal(id)).toBeUndefined();
      expect.soft((await readSubscriptionPool('openai')).accounts.find(a => a.id === 'second')?.running).toBe(0);
      await expect(runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second',
        loginKey: 'retry-lease-cleanup' })).resolves.toBeDefined();
      expect(h.login).toHaveBeenCalledOnce();
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([false, true])('revalidates a live Codex retry session after preparation fails (account changed=%s)', async changed => {
    vi.useFakeTimers();
    const id = 'target';
    const clientId = 'original-account-input';
    type PrepareSend = NonNullable<Parameters<typeof sharedAccountSendTransaction>[0]['prepareSendUserMessage']>;
    const prepare = vi.fn<PrepareSend>(async (_id, message) => message as Awaited<ReturnType<PrepareSend>>)
      .mockRejectedValueOnce(new Error('fixture attachment preparation failed'));
    const { coordinator, nativeStart, persisted, sent, sessions } = createCodexAccountRetryHarness(undefined, prepare);
    let identity = 'first@example.test';
    let chatgptAccountId = 'first-account';
    let fileRevision = 0;
    let offline = false;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => {
      const revision = fileRevision;
      return { identity, chatgptAccountId, canDispatch: () => fileRevision === revision };
    });
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      enqueueCodexRetryInput(coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      offline = false;
      await vi.advanceTimersByTimeAsync(3_001);
      expect(coordinator.getProjection(id).error).toContain('fixture attachment preparation failed');
      const live = sessions.get(id);
      expect(live?.sdkSessionId).toBe('native-' + id);
      expect(persisted).not.toHaveBeenCalled();
      expect(sent).toEqual([]);

      fileRevision++;
      if (changed) {
        identity = 'second@example.test';
        chatgptAccountId = 'second-account';
      }
      await coordinator.retryLastError(id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions.get(id)).toBe(live);
      expect(nativeStart).toHaveBeenCalledTimes(1);
      if (changed) {
        expect(coordinator.getProjection(id).error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
        expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([clientId]);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(persisted).not.toHaveBeenCalled();
        expect(sent).toEqual([]);
      } else {
        expect(prepare).toHaveBeenCalledTimes(2);
        expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([clientId]);
        expect(sent).toEqual([[id, { type: 'user', content: clientId }]]);
        expect(coordinator.getProjection(id).pendingQueue).toEqual([]);
      }
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('dispatches a Codex account retry when resuming forks the history to a new thread id', async () => {
    vi.useFakeTimers();
    const id = 'forked-target';
    const clientId = 'original-account-input';
    const { coordinator, nativeStart, persisted, sent, sessions } = createCodexAccountRetryHarness(
      undefined, undefined, undefined,
      opts => opts.resumeSessionId ? 'forked-' + opts.resumeSessionId : opts.sessionId!,
    );
    let offline = false;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity: 'first@example.test' };
    });
    h.tokens.mockImplementation(async () => ({
      identity: 'first@example.test', chatgptAccountId: 'first-account', canDispatch: () => true,
    }));
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      enqueueCodexRetryInput(coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      offline = false;
      await vi.advanceTimersByTimeAsync(3_001);
      expect(nativeStart).toHaveBeenCalledTimes(1);
      expect(sessions.get(id)?.sdkSessionId).toBe('forked-native-' + id);
      expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([clientId]);
      expect(sent).toEqual([[id, { type: 'user', content: clientId }]]);
      expect(coordinator.getProjection(id).pendingQueue).toEqual([]);
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('coalesces local Codex account retries and dispatches only the surviving original inputs', async () => {
    vi.useFakeTimers();
    const { coordinator, persisted, sent, sessions } = createCodexAccountRetryHarness();
    try {
      h.pools.openai = { strategy: 'order', accounts: [account('second')] };
      h.tokens.mockImplementation(async (directory: string) => ({
        identity: 'account', chatgptAccountId: directory, canDispatch: () => true,
      }));
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.read.mockClear().mockRejectedValue(unreachable());
      const enqueue = (id: string) => {
        h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
        coordinator.enqueue(id, { clientId: id, text: id, persistedContent: id, model: 'gpt-6',
          effort: 'medium', workingDir: '/work', permissionMode: 'default',
          createOpts: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', workingDir: '/work' },
          chatMessage: { role: 'user', clientId: id, content: id, isStreaming: false, createdAt: new Date().toISOString() },
        });
      };
      for (const id of ['first', 'second', 'cancelled']) enqueue(id);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection('first').error).toContain('CODEX_ACCOUNT_READ_RETRY');
      expect(h.read).toHaveBeenCalledTimes(1);
      coordinator.remove('cancelled', 'cancelled');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(h.read).toHaveBeenCalledTimes(2);
      h.read.mockResolvedValue({ authenticated: true, identity: 'account' });
      await vi.advanceTimersByTimeAsync(5_998);
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent.sort()).toEqual(['first', 'second'].map(id => [id, { type: 'user', content: id }]));
      expect(persisted).toHaveBeenCalledTimes(2);
      expect(h.read).toHaveBeenCalledTimes(3);
      h.read.mockResolvedValue({ authenticated: false });
      enqueue('signed-out');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(coordinator.getProjection('signed-out').error).toContain('SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED');
      expect(h.read).toHaveBeenCalledTimes(4);
      expect(sent).toHaveLength(2);
    } finally {
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each(['network', 'quota'] as const)('keeps the restored Codex retry paused when the %s wait supplies its head', async wait => {
    vi.useFakeTimers();
    type QueueSnapshot = Awaited<ReturnType<NonNullable<AgentInputCoordinatorDeps['loadQueueSnapshot']>>>;
    const disk: { queue: QueueSnapshot } = { queue: [] };
    const queueStore: Pick<AgentInputCoordinatorDeps, 'loadQueueSnapshot' | 'persistQueueSnapshot'> = {
      loadQueueSnapshot: async () => structuredClone(disk.queue),
      persistQueueSnapshot: (_id, items, orcaReportsStopped = false, queuePausedByUser) => {
        disk.queue = structuredClone({ items, orcaReportsStopped, queuePausedByUser });
      },
    };
    const id = 'restart-' + wait;
    const clientId = 'original-codex-retry';
    const original = createCodexAccountRetryHarness(queueStore);
    let restarted: ReturnType<typeof createCodexAccountRetryHarness> | undefined;
    let offline = false;
    let identity = 'first@example.test';
    let chatgptAccountId = 'first-account';
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId, canDispatch: () => true }));
    h.login.mockImplementation(async () => {
      identity = wait === 'network' ? 'second@example.test' : identity;
      chatgptAccountId = 'second-account';
      offline = false;
    });
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      h.bindings.set('task:' + id, { providerId: 'openai', accountId: 'second' });
      offline = true;
      await original.coordinator.ensureQueueRestored(id);
      enqueueCodexRetryInput(original.coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(original.coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      const snapshot = disk.queue;
      if (Array.isArray(snapshot)) throw new Error('Expected the saved queue with pause state');
      expect(snapshot.queuePausedByUser).toBe(true);
      expect(snapshot.items.map(item => item.clientId)).toEqual([clientId]);
      original.coordinator.clearSession(id);
      disk.queue = snapshot;

      const record = {
        kind: 'queue-head' as const, item: structuredClone(snapshot.items[0]!),
        error: wait === 'network' ? 'Network connection lost' : 'Weekly usage limit reached',
      };
      const recovery = { token: null as number | null };
      const restored = createCodexAccountRetryHarness({
        ...queueStore,
        loadQueueSnapshot: async (): Promise<QueueSnapshot> => {
          const coordinator = restored.coordinator;
          const generation = coordinator.getGeneration(id);
          const next = Date.now() + 60_000;
          if (wait === 'quota') {
            recovery.token = coordinator.restoreUsageLimitRecovery(id, record, generation);
            expect(coordinator.armUsageLimitWait(id, recovery.token!, next)).toBe(true);
          } else {
            recovery.token = coordinator.restoreNetworkRecovery(id, record, generation);
            expect(coordinator.armNetworkRecoveryWait(id, recovery.token!, next, 'network')).toBe(true);
          }
          return structuredClone(snapshot);
        },
      });
      restarted = restored;
      await restored.coordinator.ensureQueueRestored(id);
      expect(recovery.token).not.toBeNull();
      expect.soft(restored.coordinator.getProjection(id).queuePaused).toBe(true);
      expect(restored.coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([clientId]);
      expect(restored.coordinator.isPausedForUncertainDelivery(id)).toBe(true);
      expect(await restored.coordinator.steer(id, restored.coordinator.getProjection(id).pendingQueue[0]!, { removeFromQueue: true })).toBe(false);
      expect(disk.queue).toMatchObject({ queuePausedByUser: true });
      if (Array.isArray(disk.queue)) throw new Error('Expected saved queue with pause state');
      expect(disk.queue.items.map(item => item.codexAccountReadRetry)).toEqual([true]);

      await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second',
        loginKey: 'restart-retry-' + wait });
      expect(h.login).toHaveBeenCalledOnce();
      const info = { attempt: 1, maxAttempts: 1, sessionTotal: 1 };
      const continueWait = () => wait === 'quota'
        ? restored.coordinator.continueAfterUsageLimitReset(id, recovery.token!, { ...info, reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON })
        : restored.coordinator.continueAfterNetworkRecovery(id, recovery.token!, { ...info, reason: NETWORK_RECOVERY_AUTO_RESUME_REASON });
      expect(await continueWait()).toBe('resumed');
      await vi.advanceTimersByTimeAsync(2);
      expect.soft(restored.coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([clientId]);
      expect.soft(restored.nativeStart).not.toHaveBeenCalled();
      expect.soft(restored.persisted).not.toHaveBeenCalled();
      expect.soft(restored.sent).toEqual([]);

      restored.coordinator.resume(id);
      await vi.advanceTimersByTimeAsync(2);
      expect(restored.coordinator.getProjection(id).queuePaused).toBe(false);
      expect(restored.sent).toEqual([[id, { type: 'user', content: clientId }]]);
      expect(restored.persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([clientId]);
      expect(restored.coordinator.getProjection(id).pendingQueue).toEqual([]);
      expect(await continueWait()).toBe('superseded');
    } finally {
      original.coordinator.clearSession(id);
      restarted?.coordinator.clearSession(id);
      await Promise.all([...original.sessions.values(), ...(restarted?.sessions.values() ?? [])].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it.each([
    { profile: 'managed', email: 'second@example.test', workspace: 'second-account', shouldSend: false },
    { profile: 'linked', email: 'second@example.test', workspace: 'second-account', shouldSend: false },
    { profile: 'managed', email: 'first@example.test', workspace: 'second-account', shouldSend: false },
    { profile: 'managed', email: 'first@example.test', workspace: 'first-account', shouldSend: true },
    { profile: 'managed', email: 'second@example.test', workspace: 'second-account', shouldSend: false, restart: true },
  ])('keeps the original queue head tied to the confirmed identity across a $profile sign-in ($email, $workspace, restart=$restart)', async ({
    profile, email, workspace, shouldSend, restart,
  }) => {
    vi.useFakeTimers();
    type QueueSnapshot = Awaited<ReturnType<NonNullable<AgentInputCoordinatorDeps['loadQueueSnapshot']>>>;
    let savedQueue: QueueSnapshot = [];
    const queueStore: Pick<AgentInputCoordinatorDeps, 'loadQueueSnapshot' | 'persistQueueSnapshot'> = {
      loadQueueSnapshot: async () => savedQueue,
      persistQueueSnapshot: (_id, items, orcaReportsStopped = false, queuePausedByUser) => {
        savedQueue = structuredClone({ items, orcaReportsStopped, queuePausedByUser });
      },
    };
    const { coordinator, nativeStart, persisted, sent, sessions } = createCodexAccountRetryHarness(queueStore);
    const id = 'first';
    const clientId = 'original-head';
    const firstEmail = 'first@example.test';
    const firstWorkspace = 'first-account';
    let identity = firstEmail;
    let chatgptAccountId = firstWorkspace;
    let offline = false;
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId, canDispatch: () => true }));
    h.login.mockImplementation(async () => {
      identity = email;
      chatgptAccountId = workspace;
      offline = false;
    });
    h.pools.openai = { strategy: 'order', accounts: [{
      ...account('second'),
      ...(profile === 'linked' ? { linkedLogin: { directory: '/fixture/linked', identity: firstEmail } } : {}),
    }] };
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      offline = true;
      await coordinator.ensureQueueRestored(id);
      for (const key of ['task:' + id, 'native:native-' + id]) {
        h.bindings.set(key, { providerId: 'openai', accountId: 'second' });
      }
      coordinator.enqueue(id, { clientId, text: clientId, persistedContent: clientId, model: 'gpt-6',
        effort: 'medium', workingDir: '/work', permissionMode: 'default',
        createOpts: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', workingDir: '/work' },
        chatMessage: { role: 'user', clientId, content: clientId, isStreaming: false, createdAt: new Date().toISOString() },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      expect(nativeStart).not.toHaveBeenCalled();
      expect(persisted).not.toHaveBeenCalled();

      const login = runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'retry-profile' });
      if (profile === 'linked') await expect(login).rejects.toThrow('account_mismatch');
      else await login;
      expect(h.login).toHaveBeenCalledTimes(1);
      expect(sent).toEqual([]);
      if (restart) {
        expect(savedQueue).toMatchObject({ queuePausedByUser: true });
        const snapshot = savedQueue;
        coordinator.clearSession(id);
        savedQueue = snapshot;
        const restored = createCodexAccountRetryHarness(queueStore);
        try {
          await restored.coordinator.ensureQueueRestored(id);
          expect(restored.coordinator.resumeRestoredQueueForStartup(id)).toBe(false);
          await vi.advanceTimersByTimeAsync(120_000);
          expect(restored.coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([clientId]);
          expect(restored.sent).toEqual([]);
          expect(restored.persisted).not.toHaveBeenCalled();
          expect(restored.nativeStart).not.toHaveBeenCalled();
        } finally {
          restored.coordinator.clearSession(id);
          await Promise.all([...restored.sessions.values()].map(session => session.close()));
        }
        return;
      }
      await vi.advanceTimersByTimeAsync(120_000);

      if (shouldSend) {
        expect(sent).toEqual([[id, { type: 'user', content: clientId }]]);
        expect(persisted).toHaveBeenCalledTimes(1);
        expect(nativeStart).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resumeSessionId: 'native-' + id }));
        expect(coordinator.getProjection(id).pendingQueue).toEqual([]);
      } else {
        expect(sent).toEqual([]);
        expect(persisted).not.toHaveBeenCalled();
        expect(nativeStart).not.toHaveBeenCalled();
        expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([clientId]);
      }
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('keeps unverified cold-start Codex retries paused across restarts and isolated from auto-replay', async () => {
    vi.useFakeTimers();
    type QueueSnapshot = Awaited<ReturnType<NonNullable<AgentInputCoordinatorDeps['loadQueueSnapshot']>>>;
    const disk: { queue: QueueSnapshot } = { queue: [] };
    const queueStore: Pick<AgentInputCoordinatorDeps, 'loadQueueSnapshot' | 'persistQueueSnapshot'> = {
      loadQueueSnapshot: async () => structuredClone(disk.queue),
      persistQueueSnapshot: (_id, items, orcaReportsStopped = false, queuePausedByUser) => {
        disk.queue = structuredClone({ items, orcaReportsStopped, queuePausedByUser });
      },
    };
    const id = 'cold-unverified-codex-retry';
    const originalId = 'unverified-original';
    const followingId = 'unverified-following';
    const original = createCodexAccountRetryHarness(queueStore);
    let restarted: ReturnType<typeof createCodexAccountRetryHarness> | undefined;
    let offline = true;
    let identity = 'second@example.test';
    let chatgptAccountId = 'second-account';
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId, canDispatch: () => true }));
    h.login.mockImplementation(async () => {
      identity = 'switched@example.test';
      chatgptAccountId = 'switched-account';
      offline = false;
    });
    try {
      for (const key of ['task:' + id, 'native:native-' + id]) {
        h.bindings.set(key, { providerId: 'openai', accountId: 'second' });
      }
      await original.coordinator.ensureQueueRestored(id);
      original.coordinator.setInputWritePause(id, true);
      enqueueCodexRetryInput(original.coordinator, id, originalId, 'session');
      enqueueCodexRetryInput(original.coordinator, id, followingId, 'session');
      original.coordinator.setInputWritePause(id, false);
      await vi.advanceTimersByTimeAsync(1);
      expect(JSON.stringify(original.sendToAgent.mock.calls[0]?.[1])).toContain('[2 queued messages');

      expect(original.coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_SERVICE_UNREACHABLE');
      expect(original.coordinator.getProjection(id).error).not.toContain('CODEX_ACCOUNT_READ_RETRY');
      expect(original.nativeStart).not.toHaveBeenCalled();
      expect(original.persisted).not.toHaveBeenCalled();
      expect(disk.queue).toMatchObject({ queuePausedByUser: true });
      if (Array.isArray(disk.queue)) throw new Error('Expected saved queue with pause state');
      expect(disk.queue.items.map(item => item.clientId)).toEqual([originalId, followingId]);
      expect(disk.queue.items.map(item => item.codexAccountReadRetry)).toEqual([true, true]);

      expect(await original.coordinator.steer(id, original.coordinator.getProjection(id).pendingQueue[0]!, { removeFromQueue: true })).toBe(false);
      expect(() => original.coordinator.mergeManualQueue(id, [originalId, followingId])).toThrow('Queue items cannot be merged');

      const savedBeforeRemove = structuredClone(disk.queue);
      original.coordinator.remove(id, originalId);
      await vi.advanceTimersByTimeAsync(10);
      expect(original.coordinator.getProjection(id).queuePaused).toBe(true);
      expect(original.coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([followingId]);
      expect(original.nativeStart).not.toHaveBeenCalled();
      expect(original.sent).toEqual([]);

      offline = false;
      await vi.advanceTimersByTimeAsync(3_001);
      original.coordinator.resume(id);
      await vi.advanceTimersByTimeAsync(2);
      expect(original.sent).toEqual([[id, { type: 'user', content: expect.stringContaining(followingId) }]]);
      expect(original.persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([followingId]);

      original.coordinator.clearSession(id);
      await Promise.all([...original.sessions.values()].map(session => session.close()));
      original.sessions.clear();
      disk.queue = savedBeforeRemove;
      offline = true;
      await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'cold-unverified-switch' });
      restarted = createCodexAccountRetryHarness(queueStore);
      await restarted.coordinator.ensureQueueRestored(id);
      expect(restarted.coordinator.getProjection(id).queuePaused).toBe(true);
      expect(restarted.coordinator.isPausedForUncertainDelivery(id)).toBe(true);
      expect(restarted.coordinator.resumeRestoredQueueForStartup(id)).toBe(false);
      restarted.coordinator.resume(id, { approveUnverifiedCodexRetry: false });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(restarted.coordinator.getProjection(id).queuePaused).toBe(true);
      expect(restarted.nativeStart).not.toHaveBeenCalled();
      expect(restarted.persisted).not.toHaveBeenCalled();
      expect(restarted.sent).toEqual([]);

      restarted.coordinator.resume(id);
      await vi.advanceTimersByTimeAsync(2);
      expect(restarted.sent).toEqual([[id, { type: 'user', content: expect.stringContaining(originalId) }]]);
      expect(JSON.stringify(restarted.sent[0]?.[1])).not.toContain(followingId);
      expect(restarted.persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([originalId]);

      restarted.coordinator.resume(id, { approveUnverifiedCodexRetry: false });
      restarted.coordinator.resume(id);
      restarted.completeNativeTurn.get(id)?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(restarted.coordinator.getProjection(id).queuePaused).toBe(true);
      expect(restarted.coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([followingId]);
      expect(restarted.sent).toHaveLength(1);
    } finally {
      original.coordinator.clearSession(id);
      restarted?.coordinator.clearSession(id);
      await Promise.all([...original.sessions.values(), ...(restarted?.sessions.values() ?? [])].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('pauses a reordered unverified Codex retry when it becomes drainable after an unguarded turn finishes', async () => {
    vi.useFakeTimers();
    const id = 'reordered-unverified-codex-retry';
    const firstId = 'unverified-first';
    const secondId = 'unverified-second';
    const freshId = 'unguarded-fresh';
    const { coordinator, nativeStart, persisted, sent, sessions, completeNativeTurn } = createCodexAccountRetryHarness();
    let offline = true;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity: 'switched@example.test' };
    });
    h.tokens.mockResolvedValue({ identity: 'switched@example.test', chatgptAccountId: 'switched-account', canDispatch: () => true });
    try {
      for (const key of ['task:' + id, 'native:native-' + id]) {
        h.bindings.set(key, { providerId: 'openai', accountId: 'second' });
      }
      await coordinator.ensureQueueRestored(id);
      coordinator.setInputWritePause(id, true);
      enqueueCodexRetryInput(coordinator, id, firstId, 'session');
      enqueueCodexRetryInput(coordinator, id, secondId, 'session');
      coordinator.setInputWritePause(id, false);
      await vi.advanceTimersByTimeAsync(1);
      expect(coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_SERVICE_UNREACHABLE');
      expect(nativeStart).not.toHaveBeenCalled();

      offline = false;
      await vi.advanceTimersByTimeAsync(3_001);
      coordinator.setInputWritePause(id, true);
      enqueueCodexRetryInput(coordinator, id, freshId);
      coordinator.move(id, freshId, 0);
      coordinator.remove(id, firstId);
      coordinator.setInputWritePause(id, false);
      await vi.advanceTimersByTimeAsync(2);
      expect(sent).toEqual([[id, { type: 'user', content: freshId }]]);
      expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([freshId]);

      completeNativeTurn.get(id)?.();
      await vi.advanceTimersByTimeAsync(10);
      expect(coordinator.getProjection(id).queuePaused).toBe(true);
      expect(coordinator.getProjection(id).pendingQueue.map(item => item.clientId)).toEqual([secondId]);
      expect(sent).toHaveLength(1);
      expect(persisted).toHaveBeenCalledTimes(1);

      coordinator.resume(id);
      await vi.advanceTimersByTimeAsync(2);
      expect(sent).toHaveLength(2);
      expect(JSON.stringify(sent[1]?.[1])).toContain(secondId);
      expect(persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([freshId, secondId]);
    } finally {
      coordinator.clearSession(id);
      await Promise.all([...sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('allows manual Continue and unsent-input retry for unverified cold-start Codex retries', async () => {
    vi.useFakeTimers();
    const continueId = 'unverified-continue-session';
    const unsentId = 'unverified-unsent-session';
    const first = createCodexAccountRetryHarness();
    const second = createCodexAccountRetryHarness();
    let offline = true;
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity: 'switched@example.test' };
    });
    h.tokens.mockResolvedValue({ identity: 'switched@example.test', chatgptAccountId: 'switched-account', canDispatch: () => true });
    try {
      for (const sid of [continueId, unsentId]) {
        for (const key of ['task:' + sid, 'native:native-' + sid]) {
          h.bindings.set(key, { providerId: 'openai', accountId: 'second' });
        }
      }
      await first.coordinator.ensureQueueRestored(continueId);
      enqueueCodexRetryInput(first.coordinator, continueId, 'failed-head');
      await second.coordinator.ensureQueueRestored(unsentId);
      enqueueCodexRetryInput(second.coordinator, unsentId, 'retired-head');
      await vi.advanceTimersByTimeAsync(1);
      expect(first.coordinator.getProjection(continueId).error).toContain('CODEX_ACCOUNT_SERVICE_UNREACHABLE');
      expect(second.coordinator.getProjection(unsentId).error).toContain('CODEX_ACCOUNT_SERVICE_UNREACHABLE');

      offline = false;
      await vi.advanceTimersByTimeAsync(3_001);
      const staleRetry = await first.coordinator.retryLastErrorWithOutcome(continueId, undefined, undefined, {
        ownerConfirmed: true, confirmedRecoveryClientId: 'stale-other-head',
      });
      expect(staleRetry.outcome).toBe('superseded');
      await vi.advanceTimersByTimeAsync(2);
      expect(first.sent).toEqual([]);
      expect(first.coordinator.getProjection(continueId).recovery).toEqual({ kind: 'queue-head', clientId: 'failed-head' });

      first.coordinator.enqueue(continueId, {
        clientId: 'continue-click', text: CONTINUE_AFTER_ERROR_PROMPT, persistedContent: CONTINUE_AFTER_ERROR_PROMPT,
        model: 'gpt-6', effort: 'medium', workingDir: '/work', permissionMode: 'default',
        createOpts: { agentKind: 'codex', providerId: 'openai', model: 'gpt-6', workingDir: '/work' },
        chatMessage: { role: 'user', clientId: 'continue-click', content: CONTINUE_AFTER_ERROR_PROMPT, isStreaming: false, createdAt: new Date().toISOString() },
      });
      await vi.advanceTimersByTimeAsync(2);
      expect(first.coordinator.getProjection(continueId).queuePaused).toBe(false);
      expect(first.sent).toEqual([[continueId, { type: 'user', content: 'failed-head' }]]);
      expect(first.persisted.mock.calls.map(([, row]) => row.clientId)).toEqual(['failed-head']);

      enqueueCodexRetryInput(second.coordinator, unsentId, 'replacement-input');
      await vi.advanceTimersByTimeAsync(2);
      expect(second.sent).toEqual([[unsentId, { type: 'user', content: 'replacement-input' }]]);
      const retained = second.coordinator.getProjection(unsentId).unsentInputs?.find(entry => entry.item.clientId === 'retired-head');
      expect(retained).toBeDefined();

      second.completeNativeTurn.get(unsentId)?.();
      await vi.advanceTimersByTimeAsync(2);
      await second.coordinator.mutateUnsentInput(unsentId, {
        clientId: 'retired-head', generation: retained!.generation, action: 'retry',
      });
      await vi.advanceTimersByTimeAsync(2);
      expect(second.coordinator.getProjection(unsentId).queuePaused).toBe(false);
      expect(second.sent).toEqual([
        [unsentId, { type: 'user', content: 'replacement-input' }],
        [unsentId, { type: 'user', content: 'retired-head' }],
      ]);
      expect(second.persisted.mock.calls.map(([, row]) => row.clientId)).toEqual(['replacement-input', 'retired-head']);
    } finally {
      first.coordinator.clearSession(continueId);
      second.coordinator.clearSession(unsentId);
      await Promise.all([...first.sessions.values(), ...second.sessions.values()].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('honors the saved Codex retry pause when an external turn is running at restore time', async () => {
    vi.useFakeTimers();
    type QueueSnapshot = Awaited<ReturnType<NonNullable<AgentInputCoordinatorDeps['loadQueueSnapshot']>>>;
    const disk: { queue: QueueSnapshot } = { queue: [] };
    const queueStore: Pick<AgentInputCoordinatorDeps, 'loadQueueSnapshot' | 'persistQueueSnapshot'> = {
      loadQueueSnapshot: async () => structuredClone(disk.queue),
      persistQueueSnapshot: (_id, items, orcaReportsStopped = false, queuePausedByUser) => {
        disk.queue = structuredClone({ items, orcaReportsStopped, queuePausedByUser });
      },
    };
    const id = 'external-turn-codex-retry';
    const clientId = 'saved-codex-retry';
    const original = createCodexAccountRetryHarness(queueStore);
    let restarted: ReturnType<typeof createCodexAccountRetryHarness> | undefined;
    let offline = false;
    let identity = 'first@example.test';
    let chatgptAccountId = 'first-account';
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.read.mockImplementation(async () => {
      if (offline) throw unreachable();
      return { authenticated: true, identity };
    });
    h.tokens.mockImplementation(async () => ({ identity, chatgptAccountId, canDispatch: () => true }));
    h.login.mockImplementation(async () => {
      identity = 'second@example.test';
      chatgptAccountId = 'second-account';
      offline = false;
    });
    try {
      await refreshSubscriptionPool('openai', true);
      await vi.advanceTimersByTimeAsync(30_001);
      for (const key of ['task:' + id, 'native:native-' + id]) {
        h.bindings.set(key, { providerId: 'openai', accountId: 'second' });
      }
      offline = true;
      await original.coordinator.ensureQueueRestored(id);
      enqueueCodexRetryInput(original.coordinator, id, clientId);
      await vi.advanceTimersByTimeAsync(1);
      expect(original.coordinator.getProjection(id).error).toContain('CODEX_ACCOUNT_READ_RETRY');
      const snapshot = structuredClone(disk.queue);
      expect(snapshot).toMatchObject({ queuePausedByUser: true });
      original.coordinator.clearSession(id);
      disk.queue = snapshot;

      await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'external-turn-switch' });
      restarted = createCodexAccountRetryHarness(queueStore);
      restarted.isTurnRunning.mockReturnValue(true);
      await restarted.coordinator.ensureQueueRestored(id);
      expect(restarted.coordinator.getProjection(id).queuePaused).toBe(true);
      expect(disk.queue).toMatchObject({ queuePausedByUser: true });

      restarted.isTurnRunning.mockReturnValue(false);
      restarted.coordinator.onTurnEvent(id, 'done');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(restarted.coordinator.getProjection(id).queuePaused).toBe(true);
      expect(restarted.coordinator.resumeRestoredQueueForStartup(id)).toBe(false);
      expect(restarted.nativeStart).not.toHaveBeenCalled();
      expect(restarted.persisted).not.toHaveBeenCalled();
      expect(restarted.sent).toEqual([]);

      restarted.coordinator.resume(id);
      await vi.advanceTimersByTimeAsync(2);
      expect(restarted.sent).toEqual([[id, { type: 'user', content: clientId }]]);
      expect(restarted.persisted.mock.calls.map(([, row]) => row.clientId)).toEqual([clientId]);
    } finally {
      original.coordinator.clearSession(id);
      restarted?.coordinator.clearSession(id);
      await Promise.all([...original.sessions.values(), ...(restarted?.sessions.values() ?? [])].map(session => session.close()));
      vi.useRealTimers();
    }
  });

  it('still opens the browser login for a known account and reports an unconfirmed result as unreachable', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    h.read.mockRejectedValue(unreachable());
    await expect(runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'offline' }))
      .rejects.toBeInstanceOf(AccountServiceUnreachableError);
    expect(h.login).toHaveBeenCalledWith('openai', 'openai/second', expect.any(AbortSignal), { renew: true });
    expect((await readSubscriptionPool('openai')).accounts.find((entry) => entry.id === 'second')?.status).toBe('unavailable');
  });

  it.each(['codex_cli_exited', 'codex_config_invalid'])(
    'runs login for a known Codex account when the preliminary account read closes with %s',
    async (reason) => {
      h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
      h.read.mockRejectedValue(new CodexAccountReadClosedError(reason));
      await expect(runSubscriptionAccountCommand({
        action: 'login', providerId: 'openai', accountId: 'second', loginKey: 'closed',
      })).rejects.toThrow(reason);
      expect(h.login).toHaveBeenCalledExactlyOnceWith('openai', 'openai/second', expect.any(AbortSignal), { renew: true });
    },
  );

  it.each([
    { store: 'file', renewal: [{ renew: true }] },
    { store: 'keyring', renewal: [] },
  ])('renews a linked ChatGPT folder that keeps its login in a $store store', async ({ store, renewal }) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'cindy-codex-linked-'));
    try {
      writeFileSync(path.join(directory, 'config.toml'), `cli_auth_credentials_store = "${store}"\n`);
      h.pools.openai = { strategy: 'expiring', accounts: [account('default'),
        { ...account('linked'), linkedLogin: { directory, identity: 'linked@example.test' } }] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'linked@example.test' });
      await runSubscriptionAccountCommand({ action: 'login', providerId: 'openai', accountId: 'linked', loginKey: 'linked' });
      expect(h.login).toHaveBeenCalledExactlyOnceWith('openai', directory, expect.any(AbortSignal), ...renewal);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the last identity while unreadable and announces the change both ways', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    h.read.mockResolvedValue({ authenticated: true, identity: 'kept@example.test' });
    await refreshSubscriptionPool('openai', true);
    const events: string[] = [];
    const off = onSubscriptionAccountsChanged((provider) => events.push(provider));
    try {
      h.read.mockRejectedValue(unreachable());
      expect((await refreshSubscriptionPool('openai', true)).accounts[0])
        .toMatchObject({ status: 'unavailable', identity: 'kept@example.test' });
      expect(events).toEqual(['openai']);
      await refreshSubscriptionPool('openai', true);
      expect(events).toEqual(['openai']);
      h.read.mockResolvedValue({ authenticated: true, identity: 'kept@example.test' });
      expect((await refreshSubscriptionPool('openai', true)).accounts[0].status).toBe('ready');
      expect(events).toEqual(['openai', 'openai']);
    } finally {
      off();
    }
  });

  describe('auxiliary model chain', () => {
    const models = ['gpt-6', 'gpt-6-astra', 'gpt-6.1-sol'];

    async function auxiliaryHarness() {
      vi.useFakeTimers();
      h.pools.openai = { strategy: 'order', accounts: [account('second')] };
      await refreshSubscriptionPool('openai', true);
      await refreshSubscriptionPoolCodexModels(true);
      const chain = { source: 'custom' as const, refs: models.map(model => `cat:openai:codex:${model}`) };
      const getCatalog = () => projectDesktopSubscriptionPoolCatalog(getActiveCatalog(), false, undefined, false, true);
      const routes = createAuxiliaryModelRouteHealth({
        ownerScopeKey: () => h.owner, ownerPushStamp: () => ({ dataOwnerId: h.owner, ownerGeneration: 1 }),
        isSessionBoundaryPending: () => false, getEffectiveChain: () => chain, onSettingsRead: () => {},
      });
      const health = createAuxiliaryModelHealthService({
        getEffectiveRefs: () => chain.refs, getCatalog, hasCredential: hasAuxiliaryRoutingCredential,
        readModelDisableOverrides: () => undefined, readProviderOrder: () => [], isCindyAiPaymentRequired: () => false,
        cindyAiProviderName: () => 'Cindy AI', notify: () => {}, ownerKey: () => h.owner,
        log: { warn: (_message, { error }) => { throw error; } },
      });
      const fetch = vi.fn(async () => new Response(
        'data: {"type":"response.output_text.delta","delta":"Title"}\ndata: [DONE]\n', { status: 200 }));
      const oneShot = createOneShotCandidates({
        getCatalog, acquireSubscriptionAccount,
        getChatgptBridgeAuthForDispatch: async () => ({ accessToken: 'test-token', accountId: 'second', canDispatch: () => true }),
        undiciFetch: fetch as unknown as OneShotCandidatesPorts['undiciFetch'],
        getEffectiveAuxiliaryModelChain: () => chain,
        isAuxiliaryModelTemporarilyUnavailable: routes.isAuxiliaryModelTemporarilyUnavailable,
        captureAuxiliaryHealthObserver: routes.captureAuxiliaryHealthObserver,
        reportAuxiliaryChainOutcome: health.reportAuxiliaryChainOutcome,
      } as OneShotCandidatesPorts);
      const run = () => oneShot.requestUtilityText({} as Parameters<typeof oneShot.requestUtilityText>[0], 'Title', { source: 'title', sessionId: 'chat' });
      expect(await run()).toMatchObject({ ok: true, model: models[0] });
      return { run, routes, health, fetch };
    }

    afterEach(() => { vi.useRealTimers(); });

    it('debounces an outage across every candidate and recovers after the pause', async () => {
      const { run, routes, health, fetch } = await auxiliaryHarness();
      h.read.mockRejectedValue(unreachable());
      vi.advanceTimersByTime(31_000);
      for (let n = 1; n <= 5; n++) {
        const result = await run();
        expect(result.attempts?.map(attempt => [attempt.model, attempt.reason]))
          .toEqual(models.map(model => [model, 'auth_probe_failed']));
        expect(routes.getAuxiliaryModelHealthSnapshot().map(row => row.status))
          .toEqual(models.map(() => n < 3 ? 'monitoring' : n < 5 ? 'warning' : 'isolated'));
        expect(health.readAuxiliaryModelHealth()).toMatchObject(n < 3 ? { status: 'ok' } : { status: 'unavailable', kind: 'runtime' });
      }
      expect(projectDesktopSubscriptionPoolCatalog(getActiveCatalog()).providers.find(p => p.id === 'openai')?.models.codex).toEqual([]);
      const reads = h.read.mock.calls.length;
      expect((await run()).attempts?.every(attempt => attempt.paused)).toBe(true);
      expect(h.read).toHaveBeenCalledTimes(reads);
      expect(health.readAuxiliaryModelHealth()).toMatchObject({ status: 'unavailable', kind: 'runtime' });
      expect(fetch).toHaveBeenCalledOnce();

      h.read.mockResolvedValue({ authenticated: true, identity: 'account' });
      vi.advanceTimersByTime(60_001);
      expect(await run()).toMatchObject({ ok: true, model: models[0] });
      expect(h.read.mock.calls.length).toBeGreaterThan(reads);
      expect(routes.getAuxiliaryModelHealthSnapshot().find(row => row.model === models[0])?.status).toBe('recovered');
      expect(health.readAuxiliaryModelHealth()).toEqual({ status: 'ok' });
    });

    it('does not report missing credentials when only paused candidates remain', async () => {
      const { run, health } = await auxiliaryHarness();
      h.read.mockRejectedValue(unreachable());
      vi.advanceTimersByTime(31_000);
      for (let n = 1; n <= 5; n++) await run();
      health.reportAuxiliaryChainOutcome('success');
      expect((await run()).attempts?.every(attempt => attempt.paused)).toBe(true);
      expect(health.readAuxiliaryModelHealth()).toEqual({ status: 'ok' });
    });

    it('still reports a confirmed sign-out on the first request', async () => {
      const { run, routes, health } = await auxiliaryHarness();
      h.read.mockResolvedValue({ authenticated: false });
      vi.advanceTimersByTime(31_000);
      expect((await run()).attempts?.[0]).toMatchObject({ model: models[0], reason: 'not_authenticated' });
      expect(routes.getAuxiliaryModelHealthSnapshot().every(row => row.status === 'isolated')).toBe(true);
      expect(health.readAuxiliaryModelHealth()).toMatchObject({ status: 'unavailable', kind: 'config' });
    });
  });

  it('retains only confirmed models for auxiliary routing while the service is unreachable', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'kept' }, { id: 'removed' }], nextCursor: null });
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels(true);
    h.modelCacheRead.mockRejectedValue(Object.assign(new Error('missing native cache'), { code: 'ENOENT' }));
    h.rpc.mockResolvedValue({ data: [{ id: 'kept' }], nextCursor: null });
    await refreshSubscriptionPoolCodexModels(true);
    const ids = (options?: Parameters<typeof readSubscriptionPoolCodexModels>[1]) =>
      readSubscriptionPoolCodexModels('openai', options)?.map(model => model.id);

    h.read.mockRejectedValue(unreachable());
    await refreshSubscriptionPool('openai', true);
    expect(ids()).toEqual([]);
    expect(ids({ retainUnreachable: true })).toEqual(['kept']);
    expect(ids({ includeLastConfirmed: true })).toEqual(['kept', 'removed']);
    expect(ids({ includeBoundAccounts: true, retainUnreachable: true })).toEqual([]);
    expect(hasConnectedSubscriptionPool('openai')).toBe(false);
    expect(hasConnectedSubscriptionPool('openai', { retainUnreachable: true })).toBe(true);

    h.read.mockRejectedValue(new Error('CLI read unavailable'));
    await refreshSubscriptionPool('openai', true);
    expect(ids({ retainUnreachable: true })).toEqual([]);
    expect(hasConnectedSubscriptionPool('openai', { retainUnreachable: true })).toBe(false);

    h.read.mockResolvedValue({ authenticated: false });
    await refreshSubscriptionPool('openai', true);
    expect(ids({ retainUnreachable: true })).toEqual([]);
    expect(hasConnectedSubscriptionPool('openai', { retainUnreachable: true })).toBe(false);
  });

  it('keeps the provider connected and its last list with its time, without routing to it', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-kept' }], nextCursor: null });
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels(true);

    h.read.mockRejectedValue(unreachable());
    const rpcCalls = h.rpc.mock.calls.length;
    expect((await refreshSubscriptionPool('openai', true)).accounts[0].status).toBe('unavailable');
    await refreshSubscriptionPoolCodexModels();
    expect(h.rpc).toHaveBeenCalledTimes(rpcCalls);
    expect(hasConnectedSubscriptionPool('openai')).toBe(false);
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
    expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(m => m.id)).toEqual(['gpt-kept']);
    expect(lastConfirmedSubscriptionModelsAt('openai')).toEqual(expect.any(Number));
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    expect(hasConnectedSubscriptionPool('openai', { includeBoundAccounts: true })).toBe(false);
    expect(readSubscriptionPoolCodexModels('openai', { includeBoundAccounts: true })).toEqual([]);
    await expect(acquireSubscriptionAccount('openai', 'gpt-kept', [])).rejects.toThrow('CODEX_ACCOUNT_SERVICE_UNREACHABLE');

    h.read.mockResolvedValue({ authenticated: true, identity: 'account' });
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-fresh' }], nextCursor: null });
    expect((await refreshSubscriptionPool('openai', true)).accounts[0].status).toBe('ready');
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels()?.map(m => m.id)).toEqual(['gpt-fresh']);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(false);
  });

  it('publishes loss of the last usable account even if display models stay the same', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
    const offline = new Set<string>();
    h.read.mockImplementation(async (_provider: string, directory: string) => {
      if (offline.has(directory.split('/').at(-1)!)) throw unreachable();
      return { authenticated: true, identity: directory };
    });
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-shared' }], nextCursor: null });
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels(true);
    offline.add('default');
    await refreshSubscriptionPool('openai', true);
    expect(hasUnavailableSubscriptionPoolAccount('openai')).toBe(true);
    expect(hasConnectedSubscriptionPool('openai')).toBe(true);

    const observed: boolean[] = [];
    const stop = onSubscriptionPoolCodexModelsChanged(() => observed.push(hasConnectedSubscriptionPool('openai')));
    try {
      offline.add('second');
      await refreshSubscriptionPool('openai', true);
      expect(observed).toContain(false);
      expect(readSubscriptionPoolCodexModels()).toEqual([]);
      expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(m => m.id))
        .toEqual(['gpt-shared']);
    } finally { stop(); }
  });

  it('restores the saved list after an offline restart until a sign-out is confirmed', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-saved' }], nextCursor: null });
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels(true);
    const owner = h.owner;
    const restart = () => { h.owner = 'another-owner'; readSubscriptionPoolCodexModels(); h.owner = owner; };

    restart();
    h.read.mockRejectedValue(unreachable());
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })?.map(m => m.id)).toEqual(['gpt-saved']);
    expect(lastConfirmedSubscriptionModelsAt('openai')).toEqual(expect.any(Number));

    h.read.mockResolvedValue({ authenticated: false });
    await refreshSubscriptionPool('openai', true);
    expect(h.savedModelFiles.size).toBe(0);
    restart();
    h.read.mockRejectedValue(unreachable());
    await refreshSubscriptionPool('openai', true);
    await refreshSubscriptionPoolCodexModels();
    expect(hasConnectedSubscriptionPool('openai')).toBe(false);
    expect(readSubscriptionPoolCodexModels('openai', { includeLastConfirmed: true })).toEqual([]);
  });

  it('treats upstream-overload as switchable for mixed OpenAI pool API-key members', async () => {
    const connection = 'openai-key-overload';
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.apiMembers = [{ ...account('api:openai-key-1'), connectionId: connection, providerId: 'openai' }];
    setCustomProviderKeyReader(id => id === connection ? 'synthetic-key' : null);
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6.2-astra', [], false, {
      includeApiKeys: true,
      agent: 'codex',
      exclude: new Set(['default']),
    });
    expect(lease?.apiConnectionId).toBe(connection);
    try {
      expect(
        lease!.observeFailure(
          {
            message: 'Selected model is at capacity. Please try a different model.',
            reason: 'upstream-overload',
          },
          'gpt-6.2-astra',
          'run',
        ),
      ).toBe(true);
    } finally {
      lease?.release();
    }
  });

  it('does not invent a sign-in for an account that was never confirmed', async () => {
    h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
    h.read.mockRejectedValue(unreachable());
    expect((await refreshSubscriptionPool('openai', true)).accounts[0].status).toBe('unavailable');
    await refreshSubscriptionPoolCodexModels();
    expect(hasConnectedSubscriptionPool('openai')).toBe(false);
    expect(readSubscriptionPoolCodexModels()).toEqual([]);
  });
});

describe('Claude long-lived token', () => {
  const stored = {
    authenticated: true, identity: 'second@example.test', plan: 'max', planTier: 'max_20x',
    loginExpiresAt: '2030-01-05T00:00:00.000Z',
  };
  const onToken = (
    storedLogin: boolean,
    source: 'descriptor' | 'settings' = 'descriptor',
    version = `${source}:v1`,
  ) => storedLogin
    ? { ...stored, longLivedToken: { source, storedLogin: true, version } }
    : { authenticated: true, longLivedToken: { source, storedLogin: false, version } };
  let second: Record<string, unknown>;
  const restart = () => { h.owner = 'owner-a:' + ++generation; };
  beforeEach(() => {
    second = stored;
    h.read.mockImplementation(async (_provider, directory) => directory === 'anthropic/default'
      ? { authenticated: true, identity: 'first@example.test' } : second);
  });

  it('saves and verifies a long-lived token after replaying the Claude 2.1.337 success frame', async () => {
    const profile = mkdtempSync(path.join(tmpdir(), 'cindy-setup-token-337-'));
    try {
      const windows = process.platform === 'win32';
      const source = windows ? 'settings' : 'descriptor';
      const file = path.join(profile, windows ? 'settings.json' : 'cindy-long-lived-token');
      const cliSteps: string[] = [];
      const cli = createClaudeNativeCli({
        binaryPath: () => '/test/claude',
        resolveOutboundProxy: () => null,
        spawnTerminal: (_binary, args) => {
          cliSteps.push(args.join(' '));
          let emit!: (chunk: string) => void;
          return {
            onData: (listener) => { emit = listener; },
            onExit: (listener) => { queueMicrotask(() => {
              emit(CLAUDE_SETUP_TOKEN_337_SCREEN);
              listener({ exitCode: 0 });
            }); },
            kill: () => {},
          };
        },
        readStatus: async ({ oauthTokenFile }) => {
          const saved = existsSync(file);
          cliSteps.push(saved ? 'auth status (after save)' : 'auth status (before save)');
          if (saved) {
            const contents = readFileSync(file, 'utf8');
            expect(windows ? JSON.parse(contents).env.CLAUDE_CODE_OAUTH_TOKEN : contents.trim())
              .toBe(CLAUDE_SETUP_TOKEN_FIXTURE_VALUE);
            expect(oauthTokenFile).toBe(windows ? undefined : file);
          }
          return {
            loggedIn: true, email: stored.identity, subscriptionType: stored.plan,
            ...(saved ? { longLivedToken: source, storedLogin: true } : {}),
          };
        },
      });
      h.tokenCreate.mockImplementationOnce(async (_directory, signal) => {
        const result = await cli.runClaudeCliLongLivedToken(signal, profile);
        if (!result.ok) throw new Error(result.reason);
        second = onToken(result.status.storedLogin === true, result.status.longLivedToken);
      });
      const view = await runSubscriptionAccountCommand({
        action: 'token-login', providerId: 'anthropic', accountId: 'second', loginKey: 'mint-337',
      });
      expect(cliSteps).toEqual(['auth status (before save)', 'setup-token', 'auth status (after save)']);
      expect(view.accounts[1]).toMatchObject({
        identity: stored.identity, status: 'ready', longLivedToken: { storedLogin: true },
      });
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  it('moves a signed-in account onto a token and keeps who it is after the ordinary sign-in ends', async () => {
    h.tokenCreate.mockImplementation(async () => { second = onToken(true); });
    const view = await runSubscriptionAccountCommand({
      action: 'token-login', providerId: 'anthropic', accountId: 'second', loginKey: 'mint',
    });
    expect(h.tokenCreate).toHaveBeenCalledExactlyOnceWith('anthropic/second', expect.any(AbortSignal));
    expect(view.accounts[1]).toMatchObject({
      identity: 'second@example.test', status: 'ready', loginExpiresAt: stored.loginExpiresAt,
      longLivedToken: { storedLogin: true, verification: 'pending' },
    });
    expect(Date.parse(view.accounts[1].longLivedToken!.expiresAt!)).toBeGreaterThan(Date.now() + 364 * 86_400_000);
    expect(view.accounts[0].longLivedToken).toBeUndefined();

    second = onToken(false);
    restart();
    const later = await readSubscriptionPool('anthropic');
    expect(later.accounts[1]).toMatchObject({
      identity: 'second@example.test', plan: 'max', planTier: 'max_20x', status: 'ready',
      longLivedToken: { storedLogin: false, verification: 'pending' },
    });
    expect(later.accounts[1].loginExpiresAt).toBeUndefined();
  });

  it('refuses an account that has no ordinary sign-in to be identified by', async () => {
    second = { authenticated: false };
    await expect(runSubscriptionAccountCommand({
      action: 'token-login', providerId: 'anthropic', accountId: 'second', loginKey: 'mint',
    })).rejects.toThrow('not_signed_in');
    expect(h.tokenCreate).not.toHaveBeenCalled();
    expect(h.pools.anthropic?.accounts[1]).not.toHaveProperty('longLivedToken');
  });

  it.each([
    [0, 'verified'],
    [3_600, 'mismatch'],
  ] as const)('checks whose quota the token spends on its first task (windows %i s apart: %s)', async (offset, verdict) => {
    const now = Math.floor(Date.now() / 1000);
    const fiveHour = now + 3_600;
    const sevenDay = now + 3 * 86_400;
    second = onToken(true);
    h.pools.anthropic!.accounts[0].paused = true;
    h.usage.mockImplementation(async (_provider, directory) => directory === 'anthropic/second' ? { claudeUsage: {
      fiveHour: { utilization: 10, resetsAt: fiveHour }, sevenDay: { utilization: 20, resetsAt: sevenDay },
      source: 'oauth-endpoint', updatedAt: Date.now(),
    } } : {});
    const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    expect(lease?.account.configDir).toBe('anthropic/second');
    observeSubscriptionAccountUsage(lease!.account, { status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.3, resetsAt: fiveHour + offset },
      seven_day: { utilization: 0.2, resetsAt: sevenDay + offset },
    } }, { claudeTokenVersion: 'descriptor:v1' });
    await vi.waitFor(() => expect(h.pools.anthropic!.accounts[1].longLivedToken?.verification).toBe(verdict));
    lease!.release();
    const view = await readSubscriptionPool('anthropic');
    if (verdict === 'verified') {
      expect(view.accounts[1]).toMatchObject({ status: 'ready', longLivedToken: { verification: 'verified' } });
      return;
    }
    expect(view.accounts[1]).toMatchObject({
      status: 'signed-out', identity: 'second@example.test', authIssue: 'claude-token-account-mismatch',
      longLivedToken: { verification: 'mismatch' },
    });
    await expect(acquireSubscriptionAccount('anthropic', 'claude-sonnet', [])).rejects.toThrow('No subscription account is available');
    const renewed = await runSubscriptionAccountCommand({
      action: 'token-login', providerId: 'anthropic', accountId: 'second', loginKey: 'again',
    });
    expect(h.tokenCreate).toHaveBeenCalledExactlyOnceWith('anthropic/second', expect.any(AbortSignal));
    expect(renewed.accounts[1]).toMatchObject({ status: 'ready', longLivedToken: { verification: 'pending' } });
    expect(renewed.accounts[1].authIssue).toBeUndefined();
  });

  it('ignores usage events from older ordinary-login or replaced-token CLI processes during verification', async () => {
    const now = Math.floor(Date.now() / 1000);
    const fiveHour = now + 3_600;
    const sevenDay = now + 3 * 86_400;
    h.pools.anthropic!.accounts[0].paused = true;
    h.usage.mockImplementation(async (_provider, directory) => directory === 'anthropic/second' ? { claudeUsage: {
      fiveHour: { utilization: 10, resetsAt: fiveHour }, sevenDay: { utilization: 20, resetsAt: sevenDay },
      source: 'oauth-endpoint', updatedAt: Date.now(),
    } } : {});
    const oldLease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    h.tokenCreate.mockImplementationOnce(async () => { second = onToken(true, 'descriptor', 'descriptor:v1'); });
    await runSubscriptionAccountCommand({ action: 'token-login', providerId: 'anthropic', accountId: 'second', loginKey: 'mint-v1' });

    const matchingEvent = { status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.3, resetsAt: fiveHour }, seven_day: { utilization: 0.2, resetsAt: sevenDay },
    } };
    observeSubscriptionAccountUsage(oldLease!.account, matchingEvent, { claudeTokenVersion: null });
    observeSubscriptionAccountUsage(oldLease!.account, matchingEvent);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.pools.anthropic!.accounts[1].longLivedToken?.verification).toBeUndefined();

    h.tokenCreate.mockImplementationOnce(async () => { second = onToken(true, 'descriptor', 'descriptor:v2'); });
    await runSubscriptionAccountCommand({ action: 'token-login', providerId: 'anthropic', accountId: 'second', loginKey: 'mint-v2' });
    observeSubscriptionAccountUsage(oldLease!.account, matchingEvent, { claudeTokenVersion: 'descriptor:v1' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.pools.anthropic!.accounts[1].longLivedToken?.verification).toBeUndefined();

    observeSubscriptionAccountUsage(oldLease!.account, { status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.3, resetsAt: fiveHour + 3_600 }, seven_day: { utilization: 0.2, resetsAt: sevenDay + 3_600 },
    } }, { claudeTokenVersion: 'descriptor:v2' });
    await vi.waitFor(() => expect(h.pools.anthropic!.accounts[1].longLivedToken?.verification).toBe('mismatch'));
    oldLease!.release();
  });

  it('forces a fresh account and ordinary-login quota read before marking mismatch', async () => {
    const now = Math.floor(Date.now() / 1000);
    const oldFiveHour = now + 3_600;
    const updatedFiveHour = now + 7_200;
    const sevenDay = now + 3 * 86_400;
    second = onToken(true, 'descriptor', 'descriptor:v1');
    h.pools.anthropic!.accounts[0].paused = true;
    let usageCalls = 0;
    h.usage.mockImplementation(async (_provider, directory) => {
      if (directory !== 'anthropic/second') return {};
      usageCalls += 1;
      const fiveHour = usageCalls === 1 ? oldFiveHour : updatedFiveHour;
      return { claudeUsage: {
        fiveHour: { utilization: 10, resetsAt: fiveHour }, sevenDay: { utilization: 20, resetsAt: sevenDay },
        source: 'oauth-endpoint', updatedAt: Date.now(),
      } };
    });
    const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    const readsBefore = h.read.mock.calls.length;
    observeSubscriptionAccountUsage(lease!.account, { status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.3, resetsAt: updatedFiveHour }, seven_day: { utilization: 0.2, resetsAt: sevenDay },
    } }, { claudeTokenVersion: 'descriptor:v1' });
    await vi.waitFor(() => expect(h.pools.anthropic!.accounts[1].longLivedToken?.verification).toBe('verified'));
    expect(usageCalls).toBe(2);
    expect(h.read.mock.calls.length).toBeGreaterThan(readsBefore);
    expect(h.read.mock.calls.at(-1)?.[2]).toEqual({ force: true });
    lease!.release();
  });

  it('does not mark mismatch when the confirmation quota re-read fails', async () => {
    const now = Math.floor(Date.now() / 1000);
    const oldFiveHour = now + 3_600;
    const updatedFiveHour = now + 7_200;
    const sevenDay = now + 3 * 86_400;
    second = onToken(true, 'descriptor', 'descriptor:v1');
    h.pools.anthropic!.accounts[0].paused = true;
    let usageCalls = 0;
    h.usage.mockImplementation(async (_provider, directory) => {
      if (directory !== 'anthropic/second') return {};
      usageCalls += 1;
      if (usageCalls > 1) throw new Error('temporary network failure');
      return { claudeUsage: {
        fiveHour: { utilization: 10, resetsAt: oldFiveHour }, sevenDay: { utilization: 20, resetsAt: sevenDay },
        source: 'oauth-endpoint', updatedAt: Date.now(),
      } };
    });
    const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    observeSubscriptionAccountUsage(lease!.account, { status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.3, resetsAt: updatedFiveHour }, seven_day: { utilization: 0.2, resetsAt: sevenDay },
    } }, { claudeTokenVersion: 'descriptor:v1' });
    await vi.waitFor(() => expect(usageCalls).toBe(2));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(h.pools.anthropic!.accounts[1].longLivedToken?.verification).toBeUndefined();
    lease!.release();
  });

  it('does not let an in-flight mismatch check clobber a concurrent token renewal', async () => {
    const now = Math.floor(Date.now() / 1000);
    const oldFiveHour = now + 3_600;
    const updatedFiveHour = now + 7_200;
    const sevenDay = now + 3 * 86_400;
    second = onToken(true, 'descriptor', 'descriptor:v1');
    h.pools.anthropic!.accounts[0].paused = true;
    let finishReread!: () => void;
    let usageCalls = 0;
    h.usage.mockImplementation(async (_provider, directory) => {
      if (directory !== 'anthropic/second') return {};
      usageCalls += 1;
      if (usageCalls === 2) await new Promise<void>(resolve => { finishReread = resolve; });
      return { claudeUsage: {
        fiveHour: { utilization: 10, resetsAt: oldFiveHour }, sevenDay: { utilization: 20, resetsAt: sevenDay },
        source: 'oauth-endpoint', updatedAt: Date.now(),
      } };
    });
    const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    observeSubscriptionAccountUsage(lease!.account, { status: 'allowed', unifiedWindows: {
      five_hour: { utilization: 0.3, resetsAt: updatedFiveHour }, seven_day: { utilization: 0.2, resetsAt: sevenDay },
    } }, { claudeTokenVersion: 'descriptor:v1' });
    await vi.waitFor(() => expect(finishReread).toBeTypeOf('function'));
    h.tokenCreate.mockImplementationOnce(async () => { second = onToken(true, 'descriptor', 'descriptor:v2'); });
    const renewing = runSubscriptionAccountCommand({ action: 'token-login', providerId: 'anthropic', accountId: 'second', loginKey: 'race' });
    finishReread();
    const renewed = await renewing;
    expect(renewed.accounts[1]).toMatchObject({ status: 'ready', longLivedToken: { verification: 'pending' } });
    expect(h.pools.anthropic!.accounts[1].longLivedToken?.verification).toBeUndefined();
    lease!.release();
  });

  it('keeps a token stored in user settings away from sessions that start without them', async () => {
    second = onToken(false, 'settings');
    h.pools.anthropic!.accounts[0].paused = true;
    await expect(acquireSubscriptionAccount('anthropic', 'claude-sonnet', [], false, { userSettingsLoaded: false }))
      .rejects.toThrow('No subscription account is available');
    const local = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', []);
    expect(local?.account.configDir).toBe('anthropic/second');
    local?.release();
    expect((await readSubscriptionPool('anthropic')).accounts[1].longLivedToken).toMatchObject({ settingsOnly: true });

    second = onToken(false);
    restart();
    const hosted = await acquireSubscriptionAccount('anthropic', 'claude-sonnet', [], false, { userSettingsLoaded: false });
    expect(hosted?.account.configDir).toBe('anthropic/second');
    hosted?.release();
  });

  it('takes the token away again and forgets its notes', async () => {
    second = onToken(true);
    h.pools.anthropic!.accounts[1] = { ...account('second'), longLivedToken: { mintedAt: 1, verification: 'verified' } };
    h.tokenRemove.mockImplementation(async () => { second = stored; });
    const view = await runSubscriptionAccountCommand({ action: 'token-remove', providerId: 'anthropic', accountId: 'second' });
    expect(h.tokenRemove).toHaveBeenCalledExactlyOnceWith('anthropic/second');
    expect(view.accounts[1]).toMatchObject({ status: 'ready', identity: 'second@example.test', loginExpiresAt: stored.loginExpiresAt });
    expect(view.accounts[1].longLivedToken).toBeUndefined();
    expect(h.pools.anthropic!.accounts[1]).not.toHaveProperty('longLivedToken');
  });
});

describe('codexPoolResetAccountGone', () => {
  it('flags only pool-prefixed scopes whose account has left the pool', () => {
    h.pools.openai = {
      strategy: 'expiring',
      accounts: [account('default'), account('cindy-o-keep')],
      legacyCodexAccounts: { 'legacy-conn': 'cindy-o-legacy' },
    };
    expect(codexPoolResetAccountGone('openai-account:cindy-o-keep')).toBe(false);
    expect(codexPoolResetAccountGone('openai-account:cindy-o-gone')).toBe(true);
    expect(codexPoolResetAccountGone('openai-account:cindy-o-legacy')).toBe(false);
    expect(codexPoolResetAccountGone('openai-account:default')).toBe(false);
    expect(codexPoolResetAccountGone('openai')).toBe(false);

    const saved = h.pools.openai;
    h.pools = {};
    expect(codexPoolResetAccountGone('openai-account:cindy-o-gone')).toBe(false);
    h.pools.openai = saved;
    expect(codexPoolResetAccountGone('openai-account:cindy-o-gone')).toBe(true);
  });
});

describe('local credential directory hardening scope', () => {
  it('hardens only Cindy-created account directories and leaves default and externally linked directories untouched', async () => {
    const linkedDir = '/external/cli-home';
    h.pools.anthropic = {
      strategy: 'expiring',
      accounts: [
        account('default'),
        account('second'),
        { ...account('linked-ext'), linkedLogin: { directory: linkedDir, identity: 'linked@example.test' } },
      ],
    };
    h.read.mockImplementation(async (_provider: string, dir: string) => ({
      authenticated: true,
      identity: dir === linkedDir ? 'linked@example.test' : dir === 'anthropic/default' ? 'default@example.test' : 'second@example.test',
    }));

    await runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'linked-ext', loginKey: 'login-linked' });
    expect(h.hardenCredentialDir).not.toHaveBeenCalled();
    expect(h.mkdir).toHaveBeenCalledWith(linkedDir, { recursive: true, mode: 0o700 });

    h.mkdir.mockClear();
    await runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'default', loginKey: 'login-default' });
    expect(h.hardenCredentialDir).not.toHaveBeenCalled();
    expect(h.mkdir).toHaveBeenCalledWith('anthropic/default', { recursive: true, mode: 0o700 });

    h.mkdir.mockClear();
    await runSubscriptionAccountCommand({ action: 'login', providerId: 'anthropic', accountId: 'second', loginKey: 'login-cindy' });
    expect(h.hardenCredentialDir).toHaveBeenCalledExactlyOnceWith('anthropic/second', { writeMarkers: false });
    expect(h.mkdir).not.toHaveBeenCalled();
  });
});

describe('pooled Claude shared quota throttling and live-window retention', () => {
  let randomSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0); });
  afterEach(() => { randomSpy.mockRestore(); });

  const claudeQuota = (now: number, used: number) => ({
    claudeUsage: {
      source: 'oauth-endpoint',
      updatedAt: now,
      fiveHour: { utilization: used, resetsAt: now / 1000 + 5 * 86_400 },
      scoped: [],
    },
  });

  it('refreshes unattended panel reads on the idle schedule while an open panel keeps the short one', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockImplementation(async () => claudeQuota(now, 25));
      await readSubscriptionPoolInBackground('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(1);

      for (let tick = 0; tick < 5; tick++) {
        now += 5 * 60_000;
        await readSubscriptionPoolInBackground('anthropic');
      }
      expect(h.usage).toHaveBeenCalledTimes(1);
      now += 5 * 60_000;
      await readSubscriptionPoolInBackground('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(2);

      now += 5 * 60_000;
      await readSubscriptionPool('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { status: 401, retriesAfterHours: false },
    { status: 429, retriesAfterHours: true },
  ])('stops unattended retries after HTTP $status, including at a quota reset', async ({ status, retriesAfterHours }) => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockRejectedValue(new Error(`claude get_usage failed: Request failed with status code ${status}`));
      await readSubscriptionPoolInBackground('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 4 * 60_000;
      await readSubscriptionPool('anthropic');
      await readSubscriptionPoolInBackground('anthropic', true);
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 3 * 60 * 60_000;
      await readSubscriptionPoolInBackground('anthropic', true);
      expect(h.usage).toHaveBeenCalledTimes(retriesAfterHours ? 2 : 1);

      h.usage.mockImplementation(async () => claudeQuota(now, 35));
      const recovered = await refreshSubscriptionPool('anthropic', true);
      expect(recovered.accounts[0].usage?.claude?.fiveHour?.utilization).toBe(35);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps reads from another device from retrying a rejected Claude login', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const readFromDevice = () => runSubscriptionAccountCommand(
      { action: 'read', providerId: 'anthropic' }, undefined, undefined, { staleWhileRevalidate: true },
    );
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockRejectedValue(new Error('claude get_usage failed: Request failed with status code 401'));
      await readFromDevice();
      expect(h.usage).toHaveBeenCalledTimes(1);

      const readsBefore = h.read.mock.calls.length;
      now += 3 * 60 * 60_000;
      await readFromDevice();
      expect(h.read.mock.calls.length).toBeGreaterThan(readsBefore);
      expect(h.usage).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('skips unattended reads while the screen is locked and resumes after unlock', async () => {
    let now = 1_900_000_000_000;
    let locked = true;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stopSleepAware = installSleepAware({
      platform: 'win32', subscribe: () => () => {}, now: () => now, getSystemIdleTime: () => 0,
      isScreenLocked: () => locked, startSampling: () => () => {}, log: () => {},
    });
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockImplementation(async () => claudeQuota(now, 25));
      await readSubscriptionPool('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 2 * 60 * 60_000;
      const view = await readSubscriptionPoolInBackground('anthropic', true);
      expect(view.accounts[0].usage?.claude?.fiveHour?.utilization).toBe(25);
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 60_000;
      locked = false;
      await readSubscriptionPoolInBackground('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(2);
    } finally {
      stopSleepAware();
      clock.mockRestore();
    }
  });

  it('keeps attended quota resets from bypassing Claude 429 stop, 401 hold, and sleep pause', async () => {
    let now = 1_900_000_000_000;
    const listeners = new Map<string, Set<() => void>>();
    const emit = (event: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen') => {
      for (const listener of listeners.get(event) ?? []) listener();
    };
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stopSleepAware = installSleepAware({
      platform: 'darwin',
      subscribe: (event, listener) => {
        const set = listeners.get(event) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(event, set);
        return () => { set.delete(listener); };
      },
      now: () => now,
      getSystemIdleTime: () => 0,
      startSampling: () => () => {},
      log: () => {},
    });
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockRejectedValueOnce(new Error('claude get_usage failed: Request failed with status code 429'));
      await readSubscriptionPool('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 10 * 60_000;
      await refreshSubscriptionPool('anthropic', 'reset');
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 2 * 60 * 60_000;
      h.usage.mockRejectedValueOnce(new Error('claude get_usage failed: Request failed with status code 401'));
      await refreshSubscriptionPool('anthropic', 'reset');
      expect(h.usage).toHaveBeenCalledTimes(2);

      now += 2 * 60 * 60_000;
      await refreshSubscriptionPool('anthropic', 'reset');
      expect(h.usage).toHaveBeenCalledTimes(2);

      resetDefaultSubscriptionClaudeDiscovery(true);
      h.usage.mockImplementation(async () => claudeQuota(now, 40));
      emit('suspend');
      await refreshSubscriptionPool('anthropic', 'reset');
      await readSubscriptionPool('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(2);

      emit('resume');
      emit('unlock-screen');
      now += 30_000;
      await refreshSubscriptionPool('anthropic', 'reset');
      expect(h.usage).toHaveBeenCalledTimes(3);
    } finally {
      stopSleepAware();
      clock.mockRestore();
    }
  });

  it('still fetches fresh Claude usage during post-login verification in the wake window', async () => {
    const now = 1_900_000_000_000;
    const listeners = new Map<string, Set<() => void>>();
    const emit = (event: 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen') => {
      for (const listener of listeners.get(event) ?? []) listener();
    };
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stopSleepAware = installSleepAware({
      platform: 'darwin',
      subscribe: (event, listener) => {
        const set = listeners.get(event) ?? new Set<() => void>();
        set.add(listener);
        listeners.set(event, set);
        return () => { set.delete(listener); };
      },
      now: () => now,
      getSystemIdleTime: () => 0,
      startSampling: () => () => {},
      log: () => {},
    });
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('second')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'wake@example.test', plan: 'max' });
      h.usage.mockResolvedValue(claudeQuota(now, 42));
      emit('suspend');
      emit('resume');

      const view = await runSubscriptionAccountCommand({
        action: 'login',
        providerId: 'anthropic',
        accountId: 'second',
        loginKey: 'wake-login',
      });
      expect(h.usage).toHaveBeenCalledTimes(1);
      expect(view.accounts[0].usage?.claude?.fiveHour?.utilization).toBe(42);
    } finally {
      stopSleepAware();
      clock.mockRestore();
    }
  });

  it('preserves background Claude policy when a due reset waits on an in-flight read', async () => {
    const now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      let rejectFirst!: (err: Error) => void;
      h.usage.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));

      const first = readSubscriptionPoolInBackground('anthropic');
      await vi.waitFor(() => expect(h.usage).toHaveBeenCalledTimes(1));
      const waitingReset = readSubscriptionPoolInBackground('anthropic', true);

      rejectFirst(new Error('claude get_usage failed: Request failed with status code 401'));
      await Promise.all([first, waitingReset]);
      expect(h.usage).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('rechecks attended Claude refresh policy when overlapping a stricter background flight', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockResolvedValueOnce(claudeQuota(now, 10));
      await readSubscriptionPool('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 10 * 60_000;
      let releaseAuth!: (value: { authenticated: true; identity: string; plan: string }) => void;
      h.read.mockImplementationOnce(() => new Promise(resolve => { releaseAuth = resolve; }));
      const background = readSubscriptionPoolInBackground('anthropic');
      await vi.waitFor(() => expect(releaseAuth).toBeTypeOf('function'));

      h.usage.mockResolvedValueOnce(claudeQuota(now, 55));
      const attended = readSubscriptionPool('anthropic');
      releaseAuth({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      const [, attendedView] = await Promise.all([background, attended]);
      expect(h.usage).toHaveBeenCalledTimes(2);
      expect(attendedView.accounts[0].usage?.claude?.fiveHour?.utilization).toBe(55);
    } finally {
      clock.mockRestore();
    }
  });

  it('recovers a pooled Claude 401 immediately after overlapping or later Claude activity', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockResolvedValueOnce(claudeQuota(now, 15));
      const lease = await acquireSubscriptionAccount('anthropic', 'claude-sonnet-5', []);
      expect(lease).not.toBeNull();
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 60 * 60_000;
      let rejectInFlight!: (err: Error) => void;
      h.usage.mockImplementationOnce(() => new Promise((_, reject) => { rejectInFlight = reject; }));
      const pending = readSubscriptionPoolInBackground('anthropic');
      await vi.waitFor(() => expect(h.usage).toHaveBeenCalledTimes(2));

      observeSubscriptionAccountUsage(lease!.account, {
        status: 'allowed', rateLimitType: 'five_hour', utilization: 0.25,
      });
      rejectInFlight(new Error('claude get_usage failed: Request failed with status code 401'));
      await pending;

      now += 60_000;
      h.usage.mockResolvedValueOnce(claudeQuota(now, 30));
      const recovered = await readSubscriptionPoolInBackground('anthropic');
      expect(h.usage).toHaveBeenCalledTimes(3);
      expect(recovered.accounts[0].usage?.claude?.fiveHour?.utilization).toBe(30);
      lease!.running(false);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([false, true])('retries an empty Claude quota after backoff (expired prior window: %s)', async hasExpiredWindow => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      const quota = (used: number, resetsInSeconds: number) => ({
        claudeUsage: {
          source: 'oauth-endpoint',
          updatedAt: now,
          fiveHour: { utilization: used, resetsAt: now / 1000 + resetsInSeconds },
          scoped: [],
        },
      });
      if (hasExpiredWindow) {
        h.usage.mockResolvedValueOnce(quota(25, 180));
        await readSubscriptionPoolAccountUsages('anthropic');
        now += 181_000;
      }

      h.usage.mockResolvedValueOnce({ claudeUsage: null });
      const readQuota = async () => (await readSubscriptionPoolAccountUsages('anthropic'))?.[0]?.usage?.claudeUsage;
      expect(await readQuota()).toBeNull();

      h.usage.mockResolvedValue(quota(35, 3_600));
      now += 60_000;
      expect(await readQuota()).toBeNull();
      now += 4 * 60_000;
      expect(await readQuota()).toMatchObject({ fiveHour: { utilization: 35 } });
    } finally {
      clock.mockRestore();
    }
  });

  it('throttles idle passive reads, backs off failures, and preserves live windows when get_usage returns null', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const reset = now / 1000 + 86_400;
      h.pools.anthropic = { strategy: 'expiring', accounts: [account('default')] };
      h.read.mockResolvedValue({ authenticated: true, identity: 'shared@example.test', plan: 'max' });
      h.usage.mockResolvedValueOnce({
        claudeUsage: {
          source: 'oauth-endpoint',
          updatedAt: now,
          fiveHour: { utilization: 25, resetsAt: reset },
          sevenDay: { utilization: 40, resetsAt: reset },
          scoped: [],
        },
      });
      const first = await readSubscriptionPoolAccountUsages('anthropic');
      expect(first?.[0]?.usage?.claudeUsage?.fiveHour?.utilization).toBe(25);
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 10 * 60_000;
      const idle = await readSubscriptionPoolAccountUsages('anthropic');
      expect(idle?.[0]?.usage?.claudeUsage?.fiveHour?.utilization).toBe(25);
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 21 * 60_000;
      h.usage.mockResolvedValueOnce({ claudeUsage: null });
      const preserved = await readSubscriptionPoolAccountUsages('anthropic');
      expect(preserved?.[0]?.usage?.claudeUsage?.fiveHour?.utilization).toBe(25);
      expect(h.usage).toHaveBeenCalledTimes(2);

      now += 60_000;
      const backedOff = await readSubscriptionPoolAccountUsages('anthropic');
      expect(backedOff?.[0]?.usage?.claudeUsage?.fiveHour?.utilization).toBe(25);
      expect(h.usage).toHaveBeenCalledTimes(2);

      now += 4 * 60_000 + 1_000;
      h.usage.mockResolvedValueOnce({
        claudeUsage: {
          source: 'oauth-endpoint',
          updatedAt: now,
          fiveHour: { utilization: 35, resetsAt: reset },
          sevenDay: { utilization: 45, resetsAt: reset },
          scoped: [],
        },
      });
      const recovered = await readSubscriptionPoolAccountUsages('anthropic');
      expect(recovered?.[0]?.usage?.claudeUsage?.fiveHour?.utilization).toBe(35);
      expect(h.usage).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  it('identifies live local pure-subscription multi-account turns accurately', () => {
    const accountHandle = (provider: 'openai' | 'anthropic', id: string) => ({
      id: `local:owner:${provider}:${id}`,
      configDir: `/tmp/${provider}/${id}`,
      defaultProfile: id === 'default',
      assertCurrent: () => {},
      readState: async () => ({ authenticated: true, identity: `${id}@example.test` }),
    });
    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    const cleanSingle = registerSessionSubscriptionAccount('s-single', accountHandle('openai', 'default'), 'default');
    try {
      expect(isLocalSubscriptionMultiAccountTurn('s-single')).toBe(false);
    } finally {
      cleanSingle();
    }

    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    const cleanMulti = registerSessionSubscriptionAccount('s-multi', accountHandle('openai', 'default'), 'default');
    const cleanMixed = registerSessionSubscriptionAccount('s-mixed', accountHandle('openai', 'default'), 'default', { mixedOpenAiPool: true });
    const cleanHosted = registerSessionSubscriptionAccount('s-hosted', accountHandle('openai', 'default'), 'default', { deviceHosted: true });
    try {
      expect(isLocalSubscriptionMultiAccountTurn('s-multi')).toBe(true);
      expect(isLocalSubscriptionMultiAccountTurn('s-mixed')).toBe(false);
      expect(isLocalSubscriptionMultiAccountTurn('s-hosted')).toBe(false);
      h.pools.openai = { strategy: 'order', disconnected: true, accounts: [account('default'), account('second')] };
      expect(isLocalSubscriptionMultiAccountTurn('s-multi')).toBe(false);
    } finally {
      cleanMulti();
      cleanMixed();
      cleanHosted();
    }
  });
});

describe('pooled OpenAI passive quota snapshots', () => {
  it('reuses fresh passive snapshots without changing active or forced refresh behavior', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
      h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: { used: 1, limit: 10 } } } });

      await readSubscriptionPoolAccountUsages('openai');
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.usage).toHaveBeenCalledTimes(2);

      now += 45_000;
      await readSubscriptionPoolAccountUsages('openai');
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.usage).toHaveBeenCalledTimes(2);

      await readSubscriptionPool('openai');
      expect(h.read).toHaveBeenCalledTimes(4);
      expect(h.usage).toHaveBeenCalledTimes(2);

      await readSubscriptionPoolUsage('openai', { fresh: true });
      expect(h.read).toHaveBeenCalledTimes(6);
      expect(h.usage).toHaveBeenCalledTimes(4);

      now += 45_000;
      resetDefaultSubscriptionCodexDiscovery(true);
      await readSubscriptionPoolAccountUsages('openai');
      expect(h.read).toHaveBeenCalledTimes(7);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not passively refresh paused accounts', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      h.pools.openai = { strategy: 'expiring', accounts: [account('default'), account('second')] };
      h.usage.mockResolvedValue({ codexUsage: { appServerBuckets: { codex: { used: 1, limit: 10 } } } });
      await readSubscriptionPoolAccountUsages('openai');
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.usage).toHaveBeenCalledTimes(2);

      h.pools.openai.accounts[0]!.paused = true;
      now += 45_000;
      const result = await readSubscriptionPoolAccountUsages('openai');
      expect(result).toHaveLength(1);
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.usage).toHaveBeenCalledTimes(2);

      await readSubscriptionPoolUsage('openai', { fresh: true });
      expect(h.read).toHaveBeenCalledTimes(3);
      expect(h.usage).toHaveBeenCalledTimes(3);
      expect(h.read.mock.calls.slice(2).map(([, directory]) => directory)).toEqual(['openai/second']);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('stale-while-revalidate remote pool reads', () => {
  it('serves stale snapshots immediately within the SWR window, deduplicates background refresh, broadcasts usage updates, honors forceRefresh, and isolates owners', async () => {
    let now = 1_900_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const changes: Array<{ providerId?: string; change?: string }> = [];
    const unsubscribe = onSubscriptionAccountsChanged((providerId, _resetAccountId, change) => {
      changes.push({ providerId, change });
    });
    const quota = (usedPercent: number) => ({
      codexUsage: {
        appServerBuckets: {
          codex: {
            limitId: 'codex',
            updatedAt: now,
            primary: null,
            secondary: { usedPercent, windowMinutes: 10080, resetsAt: now / 1000 + 86400 },
          },
        },
        webSnapshot: null,
      },
    });
    const usedOf = (view: Awaited<ReturnType<typeof runSubscriptionAccountCommand>>) =>
      view.accounts[0]?.usage?.codex?.buckets.codex.secondary?.usedPercent;
    try {
      h.pools.openai = { strategy: 'expiring', accounts: [account('default')] };
      h.usage.mockResolvedValue(quota(10));

      const cold = await runSubscriptionAccountCommand(
        { action: 'read', providerId: 'openai' },
        undefined,
        undefined,
        { staleWhileRevalidate: true },
      );
      expect(cold.accounts).toHaveLength(1);
      expect(usedOf(cold)).toBe(10);
      expect(h.read).toHaveBeenCalledTimes(1);
      expect(h.usage).toHaveBeenCalledTimes(1);

      now += 60_000;
      const warm = await runSubscriptionAccountCommand(
        { action: 'read', providerId: 'openai' },
        undefined,
        undefined,
        { staleWhileRevalidate: true },
      );
      expect(usedOf(warm)).toBe(10);
      expect(h.read).toHaveBeenCalledTimes(1);
      expect(h.usage).toHaveBeenCalledTimes(1);

      let finishRefresh!: (value: unknown) => void;
      h.usage.mockImplementationOnce(() => new Promise(resolve => { finishRefresh = resolve; }));
      now += 130_000;

      const [stale1, stale2] = await Promise.all([
        runSubscriptionAccountCommand({ action: 'read', providerId: 'openai' }, undefined, undefined, { staleWhileRevalidate: true }),
        runSubscriptionAccountCommand({ action: 'read', providerId: 'openai' }, undefined, undefined, { staleWhileRevalidate: true }),
      ]);
      expect(usedOf(stale1)).toBe(10);
      expect(usedOf(stale2)).toBe(10);
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.usage).toHaveBeenCalledTimes(2);

      await new Promise(resolve => setTimeout(resolve, 0));
      const staggered = await runSubscriptionAccountCommand(
        { action: 'read', providerId: 'openai' },
        undefined,
        undefined,
        { staleWhileRevalidate: true },
      );
      expect(usedOf(staggered)).toBe(10);
      expect(h.read).toHaveBeenCalledTimes(2);
      expect(h.usage).toHaveBeenCalledTimes(2);

      finishRefresh(quota(40));
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(changes.some(event => event.providerId === 'openai' && event.change === 'usage')).toBe(true);

      const refreshed = await runSubscriptionAccountCommand(
        { action: 'read', providerId: 'openai' },
        undefined,
        undefined,
        { staleWhileRevalidate: true },
      );
      expect(usedOf(refreshed)).toBe(40);
      expect(h.read).toHaveBeenCalledTimes(2);

      h.usage.mockResolvedValueOnce(quota(70));
      const forced = await runSubscriptionAccountCommand(
        { action: 'read', providerId: 'openai', forceRefresh: true },
        undefined,
        undefined,
        { staleWhileRevalidate: true },
      );
      expect(usedOf(forced)).toBe(70);
      expect(h.read).toHaveBeenCalledTimes(3);
      expect(h.usage).toHaveBeenCalledTimes(3);

      h.owner = 'owner-b:2';
      h.storedUsage.clear();
      h.usage.mockResolvedValueOnce(quota(90));
      const isolated = await runSubscriptionAccountCommand(
        { action: 'read', providerId: 'openai' },
        undefined,
        undefined,
        { staleWhileRevalidate: true },
      );
      expect(usedOf(isolated)).toBe(90);
      expect(h.read).toHaveBeenCalledTimes(4);
      expect(h.usage).toHaveBeenCalledTimes(4);
    } finally {
      unsubscribe();
      clock.mockRestore();
    }
  });
});

it('does not lock out the sole unpaused subscription account with cooling when siblings are paused', async () => {
  h.pools.openai = {
    strategy: 'expiring',
    accounts: [{ ...account('default'), paused: true }, account('second')],
  };
  h.cooling = { openai: { second: { '': Date.now() + 60_000 } } };
  expect(readSubscriptionAccountBlocked('openai', 'second', 'gpt-6')).toBe(false);
  const solo = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  expect(solo?.accountId).toBe('second');
  solo?.release();

  h.pools.openai.accounts[0]!.paused = false;
  expect(readSubscriptionAccountBlocked('openai', 'second', 'gpt-6')).toBe(true);
  const failover = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  expect(failover?.accountId).toBe('default');
  failover?.release();
});

it('assigns separate private history homes to default and linked external OpenAI profiles', async () => {
  h.pools.openai = {
    strategy: 'order',
    accounts: [account('default')],
  };
  const externalDefault = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  expect(externalDefault?.account?.configDir).toBe('openai/default');
  expect(externalDefault?.account?.historyDir).toBe('/existing-cindy/codex-home');
  externalDefault?.release();

  h.pools.openai = {
    strategy: 'order',
    legacyCodexDefault: true,
    accounts: [account('default')],
  };
  const legacyDefault = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  expect(legacyDefault?.account?.configDir).toBe('/existing-cindy/codex-home');
  expect(legacyDefault?.account?.historyDir).toBeUndefined();
  legacyDefault?.release();

  h.pools.openai = {
    strategy: 'order',
    accounts: [{
      ...account('linked'),
      linkedLogin: { directory: '/external/.codex-work', identity: 'linked@example.test' },
    }],
  };
  h.read.mockResolvedValue({ authenticated: true, identity: 'linked@example.test', planType: 'plus' });
  const linkedExternal = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  const linkedHistoryPath = linkedExternal?.account?.historyDir?.split(path.sep).join('/');
  expect(linkedHistoryPath).toMatch(/^\/existing-cindy\/codex-accounts\/[a-f0-9]{64}\/linked-[a-f0-9]{32}$/);
  linkedExternal?.release();

  h.pools.openai = {
    strategy: 'order',
    accounts: [account('second')],
  };
  const managedPool = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  expect(managedPool?.account?.configDir).toBe('openai/second');
  expect(managedPool?.account?.historyDir).toBeUndefined();
  managedPool?.release();

  h.pools.anthropic = {
    strategy: 'order',
    accounts: [account('default')],
  };
  const claudeDefault = await acquireSubscriptionAccount('anthropic', 'claude-sonnet-4-6', []);
  expect(claudeDefault?.account?.historyDir).toBeUndefined();
  claudeDefault?.release();
});

it('allocates a distinct managed history home across symlink aliases and omits historyDir without file-backed tokens', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-codex-alias-'));
  try {
    const externalHome = path.join(root, 'external-codex');
    const cindyRoot = path.join(root, 'cindy-data');
    const aliasedAppHome = path.join(cindyRoot, 'codex-home');
    mkdirSync(externalHome, { recursive: true });
    mkdirSync(cindyRoot, { recursive: true });
    symlinkSync(externalHome, aliasedAppHome, process.platform === 'win32' ? 'junction' : 'dir');

    h.codexHome = aliasedAppHome;
    h.defaultAccountDir = externalHome;
    h.pools.openai = {
      strategy: 'order',
      accounts: [account('default')],
    };
    const aliased = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    expect(aliased?.account?.configDir).toBe(externalHome);
    const allocatedPath = aliased?.account?.historyDir?.split(path.sep).join('/');
    expect(allocatedPath).toMatch(/\/cindy-data\/codex-accounts\/[a-f0-9]{64}\/default-history$/);
    expect(aliased?.account?.historyDir).not.toBe(aliasedAppHome);
    aliased?.release();

    h.tokens.mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const keyringOnly = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    expect(keyringOnly?.account?.configDir).toBe(externalHome);
    expect(keyringOnly?.account?.historyDir).toBeUndefined();
    keyringOnly?.release();

    writeFileSync(path.join(externalHome, 'config.toml'), 'cli_auth_credentials_store = "keyring"\n');
    const keyringConfigured = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    expect(keyringConfigured?.account?.configDir).toBe(externalHome);
    expect(keyringConfigured?.account?.historyDir).toBeUndefined();
    keyringConfigured?.release();

    writeFileSync(path.join(externalHome, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    h.tokens.mockResolvedValueOnce({
      accessToken: 'stale-file-token',
      chatgptAccountId: externalHome,
      identity: 'stale-file@example.test',
      canDispatch: () => true,
    });
    const identityMismatch = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    expect(identityMismatch?.account?.configDir).toBe(externalHome);
    expect(identityMismatch?.account?.historyDir).toBeUndefined();
    identityMismatch?.release();
    rmSync(path.join(externalHome, 'config.toml'), { force: true });

    let resolveTokens!: (value: { chatgptAccountId: string; canDispatch: () => boolean }) => void;
    h.tokens.mockImplementationOnce(() => new Promise((resolve) => { resolveTokens = resolve; }));
    const pending = acquireSubscriptionAccount('openai', 'gpt-6', []);
    await vi.waitFor(() => { expect(resolveTokens).toBeTypeOf('function'); });
    h.pools.openai = { strategy: 'order', accounts: [] };
    resolveTokens({ chatgptAccountId: externalHome, canDispatch: () => true });
    await expect(pending).rejects.toThrow('Subscription account was disconnected');

    h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    const afterDisconnect = await acquireSubscriptionAccount('openai', 'gpt-6', []);
    expect(afterDisconnect?.accountId).toBe('default');
    afterDisconnect?.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('Claude Extra Usage pre-dispatch guard and hosted pause/remove switching', () => {
  it.each([
    ['100% allowed window', { status: 'allowed', rateLimitType: 'five_hour', utilization: 1 }],
    ['active overage flag', { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.9, isUsingOverage: true }],
  ] as const)('blocks next send on a live Claude pool handle after %s without calling the CLI', async (_label, event) => {
    const now = 1_800_000_000_000;
    const reset = now / 1000 + 3600;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      h.pools.anthropic = { strategy: 'order', accounts: [account('default')] };
      h.usage.mockResolvedValue({
        claudeUsage: {
          source: 'oauth-endpoint',
          updatedAt: now,
          fiveHour: { utilization: 60, resetsAt: reset },
          sevenDay: { utilization: 20, resetsAt: reset + 86_400 },
        },
      });
      const nativeSend = vi.fn(async () => undefined);
      let capturedAccount: StartSessionOptions[typeof NATIVE_SUBSCRIPTION_ACCOUNT];
      const agent = withSubscriptionAccounts({
        kind: 'claude-code',
        startSession: async (options: StartSessionOptions) => {
          capturedAccount = options[NATIVE_SUBSCRIPTION_ACCOUNT];
          return {
            id: 'native-claude-extra',
            model: options.model,
            send: nativeSend,
            events: () => ({ async *[Symbol.asyncIterator]() {} }),
            close: async () => undefined,
          };
        },
      } as unknown as BaseAgent);
      const handle = await agent.startSession({
        sessionId: 'claude-extra-live',
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        workingDir: '/tmp',
      } as StartSessionOptions);
      try {
        await handle.send({ type: 'user', content: 'turn-1' });
        expect(nativeSend).toHaveBeenCalledTimes(1);
        observeSubscriptionAccountUsage(capturedAccount!, { ...event, resetsAt: reset });
        await expect(handle.send({ type: 'user', content: 'turn-2' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_LIMITED]');
        expect(nativeSend).toHaveBeenCalledTimes(1);
      } finally {
        await handle.close();
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('blocks startSession and next send on an unpooled legacy Claude subscription when cached quota is exhausted', async () => {
    h.pools = {};
    const now = 1_800_000_000_000;
    const reset = now / 1000 + 3600;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      let currentSnapshot: {
        source: 'oauth-endpoint' | 'unified-headers';
        updatedAt: number;
        fiveHour?: { utilization: number; resetsAt: number };
        usingOverage?: boolean;
      } = {
        source: 'oauth-endpoint',
        updatedAt: now,
        fiveHour: { utilization: 50, resetsAt: reset },
      };
      const nativeSend = vi.fn(async () => undefined);
      const nativeStart = vi.fn(async (options: StartSessionOptions) => ({
        id: 'legacy-claude-1',
        model: options.model,
        send: nativeSend,
        events: () => ({ async *[Symbol.asyncIterator]() {} }),
        close: async () => undefined,
      }));
      const agent = withSubscriptionAccounts(
        { kind: 'claude-code', startSession: nativeStart } as unknown as BaseAgent,
        {
          getState: async () => ({ authenticated: true }),
          peekClaudeSubscriptionUsage: () => currentSnapshot,
        },
      );
      const handle = await agent.startSession({
        sessionId: 'legacy-claude-session',
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        workingDir: '/tmp',
      } as StartSessionOptions);
      try {
        await handle.send({ type: 'user', content: 'turn-1' });
        expect(nativeSend).toHaveBeenCalledTimes(1);
        currentSnapshot = { source: 'unified-headers', updatedAt: now, usingOverage: true };
        await expect(handle.send({ type: 'user', content: 'turn-2' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_LIMITED]');
        expect(nativeSend).toHaveBeenCalledTimes(1);
      } finally {
        await handle.close();
      }
      await expect(agent.startSession({
        sessionId: 'legacy-claude-new',
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        workingDir: '/tmp',
      } as StartSessionOptions)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_LIMITED]');
      expect(nativeStart).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['paused', 'removed'] as const)(
    'rejects live send with [SUBSCRIPTION_ACCOUNT_UNAVAILABLE] and reports hosted switch availability when account is %s',
    async (action) => {
      h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
      const nativeSend = vi.fn(async () => undefined);
      const agent = withSubscriptionAccounts({
        kind: 'claude-code',
        startSession: async (options: StartSessionOptions) => ({
          id: `native-${action}`,
          model: options.model,
          send: nativeSend,
          events: () => ({ async *[Symbol.asyncIterator]() {} }),
          close: async () => undefined,
        }),
      } as unknown as BaseAgent);
      const sessionId = `hosted-${action}-task`;
      const handle = await agent.startSession({
        sessionId,
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        workingDir: '/tmp',
        deviceHosted: { guest: true },
      } as StartSessionOptions);
      try {
        await handle.send({ type: 'user', content: 'turn-1' });
        expect(nativeSend).toHaveBeenCalledTimes(1);
        if (action === 'paused') {
          h.pools.anthropic = { strategy: 'order', accounts: [{ ...account('default'), paused: true }, account('second')] };
        } else {
          h.pools.anthropic = { strategy: 'order', accounts: [account('second')] };
        }
        await expect(handle.send({ type: 'user', content: 'turn-2' })).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
        expect(nativeSend).toHaveBeenCalledTimes(1);
        expect(await canSwitchHostedSubscriptionAccount('anthropic', sessionId, 'claude-sonnet-4-6')).toBe(true);
        const accountView = () => readSubscriptionSessionAccount('anthropic', {
          sessionId, model: 'claude-sonnet-4-6', routeProviderId: 'anthropic',
        }, { remote: true, ownComputer: true });
        if (action === 'removed') {
          await expect(accountView()).resolves.toMatchObject({
            state: 'unavailable', routeProviderId: 'anthropic', replacementProviderId: 'anthropic',
          });
        }

        h.pools.anthropic = { strategy: 'order', accounts: [{ ...account('second'), paused: true }] };
        expect(await canSwitchHostedSubscriptionAccount('anthropic', sessionId, 'claude-sonnet-4-6')).toBe(false);
        expect((await accountView()).replacementProviderId).toBeUndefined();
      } finally {
        await handle.close();
      }
    },
  );

  it('syncs created provider default names across merge/remove and exposes custom account labels in listSubscriptionPoolSources', async () => {
    const targetId = 'openai-sub-11111111';
    const donorId = 'openai-sub-22222222';
    h.pools.openai = {
      strategy: 'expiring',
      accounts: [
        { ...account('a1'), lastConfirmedIdentity: 'sub1@huang.co' },
        { ...account('a2'), lastConfirmedIdentity: 'dashhuang@gmail.com' },
      ],
    };
    h.created[targetId] = { kind: 'openai', name: 'OpenAI · sub1@huang.co', account: 'a1' };
    h.created[donorId] = { kind: 'openai', name: 'OpenAI · dashhuang@gmail.com', account: 'a2' };
    h.placement['openai:a1'] = targetId;
    h.placement['openai:a2'] = donorId;
    h.accountNames['openai:a2'] = '主号';
    h.read.mockImplementation(async (_provider: string, dir: string) => ({
      authenticated: true,
      identity: dir.includes('a2') ? 'dashhuang@gmail.com' : 'sub1@huang.co',
    }));

    await runSubscriptionAccountCommand({ action: 'merge', providerId: donorId, target: targetId });
    expect(h.created[targetId]?.name).toBe('OpenAI');
    expect(listSubscriptionPoolSources(targetId)?.map((item) => item.label)).toEqual(['sub1@huang.co', '主号']);

    await runSubscriptionAccountCommand({ action: 'remove', providerId: targetId, accountId: 'a1' });
    expect(h.created[targetId]?.name).toBe('OpenAI · dashhuang@gmail.com');
  });

  it('rebinds a fresh Codex task away from a bound account whose model discovery failed', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.rpc.mockImplementation(async (directory: string) => {
      if (directory.endsWith('default')) throw new Error('temporary model list failure');
      return { data: [{ id: 'gpt-6.3-astra' }], nextCursor: null };
    });
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();
    expect(readSubscriptionAccountBlocked('openai', 'default', 'gpt-6.3-astra', 'codex')).toBe(false);

    h.bindings.set('task:fresh-worker', { providerId: 'openai', accountId: 'default' });
    const lease = await acquireSubscriptionAccount('openai', 'gpt-6.3-astra', ['task:fresh-worker'], false, {
      resuming: false,
      agent: 'codex',
    });
    expect(lease?.accountId).toBe('second');
    lease?.release();

    h.rpc.mockRejectedValue(new Error('all model reads failed'));
    await refreshSubscriptionPoolCodexModels(true);
    h.bindings.set('task:fresh-all-failed', { providerId: 'openai', accountId: 'default' });
    await expect(
      acquireSubscriptionAccount('openai', 'gpt-never-discovered', ['task:fresh-all-failed'], false, {
        resuming: false,
        agent: 'codex',
      }),
    ).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
  });

  it('retries a sibling account on fresh startSession failure even when bound to the first account', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.rpc.mockResolvedValue({ data: [{ id: 'gpt-6.3-astra' }], nextCursor: null });
    await refreshSubscriptionPool('openai');
    await refreshSubscriptionPoolCodexModels();

    h.bindings.set('task:fresh-retry', { providerId: 'openai', accountId: 'default' });
    const attempted: string[] = [];
    const startSession = vi.fn<BaseAgent['startSession']>(async (options: StartSessionOptions) => {
      const accountConfig = options[NATIVE_SUBSCRIPTION_ACCOUNT];
      attempted.push(accountConfig?.configDir ?? '');
      if (accountConfig?.configDir?.endsWith('default')) {
        throw new AgentNotAuthenticatedError('codex', 'codex not authenticated: no_oauth');
      }
      return { id: 'thread-second', close: async () => {} } as unknown as AgentSessionHandle;
    });
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession } as unknown as BaseAgent);
    const handle = await agent.startSession({
      providerId: 'openai',
      model: 'gpt-6.3-astra',
      sessionId: 'fresh-retry',
      workingDir: '/work',
    } as StartSessionOptions);
    expect(handle.id).toBe('thread-second');
    expect(attempted).toEqual(['openai/default', 'openai/second']);
    expect(h.bindings.get('task:fresh-retry')?.accountId).toBe('second');
    await handle.close();

    h.bindings.set('task:fresh-both-fail', { providerId: 'openai', accountId: 'default' });
    const failAll = vi.fn<BaseAgent['startSession']>(async () => {
      throw new AgentNotAuthenticatedError('codex', 'codex not authenticated: no_oauth');
    });
    const failingAgent = withSubscriptionAccounts({ kind: 'codex', startSession: failAll } as unknown as BaseAgent);
    await expect(
      failingAgent.startSession({
        providerId: 'openai',
        model: 'gpt-6.3-astra',
        sessionId: 'fresh-both-fail',
        workingDir: '/work',
      } as StartSessionOptions),
    ).rejects.toThrow('codex not authenticated');
    expect(failAll).toHaveBeenCalledTimes(2);
  });
});

describe('subscription bindings at smart route source changes', () => {
  it.each([true, false])('sends from both sources repeatedly with a configured subscription pool=%s', async configured => {
    const sessionId = 'routed-roundtrip';
    const model = 'gpt-6';
    const connectionId = 'openai-route-key';
    const apiId = 'api-route-account';
    if (configured) h.pools.openai = { strategy: 'order', accounts: [account('default')] };
    h.apiMembers = [{ ...account(apiId), providerId: connectionId, connectionId }];
    h.bindings.set(`task:${sessionId}`, { providerId: 'openai', accountId: apiId });
    h.bindings.set('native:previous-thread', { providerId: 'openai', accountId: apiId });
    const starts = vi.fn<BaseAgent['startSession']>(async opts => ({
      id: 'thread-' + opts.providerId, send: vi.fn(async () => {}), close: async () => {},
    } as unknown as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession: starts } as unknown as BaseAgent);
    for (const [providerId, accountId] of [[connectionId, apiId], ['openai', 'default'], [connectionId, apiId], ['openai', 'default']] as const) {
      await resetRoutedTaskSubscriptionAccount(sessionId, providerId);
      const handle = await agent.startSession({ sessionId, model, providerId, workingDir: '/' });
      await handle.send({ type: 'user', content: 'ping' });
      expect(starts.mock.lastCall?.[0].providerId).toBe(providerId);
      expect(h.bindings.get(`task:${sessionId}`)?.accountId).toBe(configured ? accountId : undefined);
      expect(h.bindings.get('native:previous-thread')?.accountId).toBe(apiId);
      await handle.close();
    }
  });

  it.each([true, false])('cold starts a switched BYOK pool with a migrated key paused=%s', async paused => {
    const sessionId = 'routed-byok-pool';
    const providerId = 'byok-pool';
    const preferredConnection = 'second-byok';
    const taskKey = `task:${sessionId}`;
    const dir = mkdtempSync(path.join(tmpdir(), 'cindy-route-members-'));
    h.apiKeyMembersDir = dir;
    try {
      const legacy = { source: providerId, connectionId: providerId };
      writeFileSync(path.join(dir, 'subscription-api-key-members.json'), JSON.stringify({
        members: {
          [preferredConnection]: { providerId },
          [providerId]: { providerId, paused },
        },
        legacyBindings: { [sessionId]: legacy, 'same-source': legacy },
      }));
      const membership = await vi.importActual<typeof import('../apiKeyMembers.js')>('../apiKeyMembers.js');
      h.apiMembers = membership.apiKeyPoolMembers(providerId);
      const migrated = membership.apiKeyMemberForConnection(providerId)!.id;
      const preferred = membership.apiKeyMemberForConnection(preferredConnection)!.id;
      expect(legacyApiKeyPoolBinding(sessionId, providerId)).toBe(migrated);
      h.pools.openai = { strategy: 'order', accounts: [account('default')] };
      h.strategies[providerId] = 'order';
      const previous = { providerId: 'openai', accountId: 'default' } as const;
      h.bindings.set(taskKey, previous);
      setCustomProviderKeyReader(id => h.apiMembers.some(member => member.connectionId === id) ? 'synthetic-key' : null);

      const rollback = await resetRoutedTaskSubscriptionAccount(sessionId, providerId);
      await rollback();
      expect(h.bindings.get(taskKey)).toEqual(previous);
      expect(legacyApiKeyPoolBinding(sessionId, providerId)).toBe(migrated);

      await resetRoutedTaskSubscriptionAccount(sessionId, providerId);
      expect(h.bindings.get(taskKey)).toBeUndefined();
      const startSession = vi.fn<BaseAgent['startSession']>(async () => ({
        id: 'new-thread', send: vi.fn(async () => {}), close: async () => {},
      } as unknown as AgentSessionHandle));
      const agent = withSubscriptionAccounts({ kind: 'codex', startSession } as unknown as BaseAgent);
      const handle = await agent.startSession({ sessionId, providerId, model: 'gpt-6', workingDir: '/' });
      try {
        await handle.send({ type: 'user', content: 'ping' });
        expect(startSession.mock.lastCall?.[0].providerId).toBe(preferredConnection);
        expect(h.bindings.get(taskKey)?.accountId).toBe(preferred);
        expect(legacyApiKeyPoolBinding(sessionId, providerId)).toBeUndefined();
        expect(legacyApiKeyPoolBinding('same-source', providerId)).toBe(migrated);
      } finally {
        await handle.close();
      }
    } finally {
      setCustomProviderKeyReader(() => null);
      h.apiKeyMembersDir = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unavailable explicit sources before changing a task binding and restores it when the route fails to commit', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), { ...account('paused'), paused: true }] };
    const previous = { providerId: 'openai', accountId: 'old-key', via: 'openai' } as const;
    h.bindings.set('task:manual-route', previous);
    const switchSource = (accountId?: string) => resetRoutedTaskSubscriptionAccount('manual-route', 'openai', accountId);
    for (const invalid of ['missing', 'paused']) {
      expect(validateRoutedSubscriptionAccount('openai', invalid)).toBe(false);
      await expect(switchSource(invalid)).rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
      expect(h.bindings.get('task:manual-route')).toEqual(previous);
    }
    const restore = await switchSource('default');
    expect(h.bindings.get('task:manual-route')?.accountId).toBe('default');
    await restore();
    expect(h.bindings.get('task:manual-route')).toEqual(previous);
  });

  it.each(['openai', 'anthropic'] as const)('marks and rejects an unbound default account in a %s pool consistently before changing a task binding', async provider => {
    h.owner += `:unbound-default-${provider}`;
    h.bound = false;
    h.pools[provider] = {
      strategy: 'order',
      accounts: [
        provider === 'anthropic'
          ? { ...account('default'), lastConfirmedIdentity: 'old@example.test' }
          : account('default'),
        account('other'),
      ],
    };
    const previous = { providerId: provider, accountId: 'other' } as const;
    h.bindings.set('task:unbound-default-route', previous);
    const sourcesBefore = listSubscriptionPoolSources(provider);
    if (provider === 'anthropic') {
      expect(sourcesBefore?.map(({ id, usable }) => ({ id, usable }))).toEqual([
        { id: 'default', usable: false },
        { id: 'other', usable: true },
      ]);
    } else {
      expect(sourcesBefore?.map(({ id, usable }) => ({ id, usable }))).toEqual([
        { id: 'other', usable: true },
      ]);
    }
    expect(validateRoutedSubscriptionAccount(provider, 'default')).toBe(false);
    await expect(resetRoutedTaskSubscriptionAccount('unbound-default-route', provider, 'default'))
      .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(h.bindings.get('task:unbound-default-route')).toEqual(previous);
    expect(listSubscriptionPoolSources(provider)?.map(({ id, usable }) => ({ id, usable })))
      .toEqual(sourcesBefore?.map(({ id, usable }) => ({ id, usable })));
  });

  it('marks and rejects a sole unbound anthropic default account with lastConfirmedIdentity on cold start', async () => {
    h.owner += ':sole-unbound-default-anthropic';
    h.bound = false;
    h.pools.anthropic = {
      strategy: 'order',
      accounts: [{ ...account('default'), lastConfirmedIdentity: 'old@example.test' }],
    };
    const previous = { providerId: 'openai', accountId: 'other' } as const;
    h.bindings.set('task:sole-unbound-default', previous);
    expect(listSubscriptionPoolSources('anthropic')?.map(({ id, usable }) => ({ id, usable }))).toEqual([
      { id: 'default', usable: false },
    ]);
    expect(validateRoutedSubscriptionAccount('anthropic', 'default')).toBe(false);
    await expect(resetRoutedTaskSubscriptionAccount('sole-unbound-default', 'anthropic', 'default'))
      .rejects.toThrow('SUBSCRIPTION_ACCOUNT_UNAVAILABLE');
    expect(h.bindings.get('task:sole-unbound-default')).toEqual(previous);
  });

  it('preserves an existing native thread when starting again on its original account', async () => {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('other')] };
    h.bindings.set('task:same-source-resume', { providerId: 'openai', accountId: 'other' });
    h.bindings.set('native:same-source-thread', { providerId: 'openai', accountId: 'other' });
    const startSession = vi.fn<BaseAgent['startSession']>(async () => ({
      id: 'same-source-thread', close: async () => {},
    } as unknown as AgentSessionHandle));
    const agent = withSubscriptionAccounts({ kind: 'codex', startSession } as unknown as BaseAgent);
    const handle = await agent.startSession({ sessionId: 'same-source-resume', providerId: 'openai', model: 'gpt-6',
      resumeSessionId: 'same-source-thread', workingDir: '/' });
    expect(startSession.mock.lastCall?.[0][NATIVE_SUBSCRIPTION_ACCOUNT]?.configDir).toBe('openai/other');
    expect(h.bindings.get('task:same-source-resume')?.accountId).toBe('other');
    await handle.close();
  });

  it('clears stale Claude model cooling after mid-window full reset while keeping low-headroom, persisted fallback, and account-wide locks', async () => {
    vi.useFakeTimers();
    const events: Array<[string, string | undefined, string | undefined]> = [];
    const unsubscribe = onSubscriptionAccountsChanged((provider, resetAccountId, change) => {
      events.push([provider, resetAccountId, change]);
    });
    try {
      const now = Date.now();
      const sevenDayResetSec = Math.floor((now + 2 * 86_400_000) / 1000);
      const sevenDayResetMs = sevenDayResetSec * 1000;
      const fiveHourResetSec = Math.floor((now + 31 * 60_000) / 1000);
      const persistedFallbackUntil = now + 30 * 60_000;
      h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
      h.cooling = {
        anthropic: {
          default: {
            'claude:fable': sevenDayResetMs,
            'claude:opus': sevenDayResetMs,
            'claude:sonnet': sevenDayResetMs,
            'claude:haiku': persistedFallbackUntil,
            '': now + 120_000,
          },
        },
      };
      let defaultUpdatedAt = now - 5_000;
      h.usage.mockImplementation(async (_provider: string, dir: string) => {
        if (dir.endsWith('second')) {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 100, resetsAt: fiveHourResetSec },
              sevenDay: { utilization: 100, resetsAt: sevenDayResetSec },
              scoped: [],
            },
          };
        }
        return {
          claudeUsage: {
            updatedAt: defaultUpdatedAt,
            fiveHour: { utilization: 10, resetsAt: fiveHourResetSec },
            sevenDay: { utilization: 22, resetsAt: sevenDayResetSec },
            scoped: [
              { modelDisplayName: 'Fable', utilization: 3, resetsAt: sevenDayResetSec },
              { modelDisplayName: 'Sonnet', utilization: 97, resetsAt: sevenDayResetSec },
            ],
          },
        };
      });

      await refreshSubscriptionPool('anthropic', true);
      expect(h.clearCooling).not.toHaveBeenCalled();

      events.length = 0;
      defaultUpdatedAt = Date.now();
      await refreshSubscriptionPool('anthropic', true);
      expect(h.clearCooling).toHaveBeenCalledWith('anthropic', 'default', ['claude:fable', 'claude:opus']);
      expect(events).toEqual([['anthropic', undefined, 'usage']]);
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toEqual({
        'claude:sonnet': sevenDayResetMs,
        'claude:haiku': persistedFallbackUntil,
        '': now + 120_000,
      });

      vi.setSystemTime(now + 120_000);
      const fableLease = await acquireSubscriptionAccount('anthropic', 'claude-fable-5-2', []);
      expect(fableLease?.accountId).toBe('default');
      fableLease?.release();
      const opusLease = await acquireSubscriptionAccount('anthropic', 'claude-opus-5-5', []);
      expect(opusLease?.accountId).toBe('default');
      opusLease?.release();
      await expect(acquireSubscriptionAccount('anthropic', 'claude-sonnet-5-5', [])).rejects.toThrow('[SUBSCRIPTION_POOL_MODEL_LIMITED]');
      await expect(acquireSubscriptionAccount('anthropic', 'claude-haiku-4-5', [])).rejects.toThrow('[SUBSCRIPTION_POOL_MODEL_LIMITED]');
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('guards in-session Claude cooling reconciliation against in-flight/joined probes, partial windows, active short-window limits, mid-read overage/rejection, and unattributed fallbacks', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const sevenDayResetSec = Math.floor((now + 2 * 86_400_000) / 1000);
      const sevenDayResetMs = sevenDayResetSec * 1000;
      const fiveHourResetSec = Math.floor((now + 3 * 3_600_000) / 1000);
      const twoHourResetMs = now + 2 * 3_600_000;
      const fallbackAlignedResetSec = Math.floor((now + 30 * 60_000) / 1000);
      h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
      let mode: 'healthy' | 'inflight' | 'joined-earlier-probe' | 'five-hour-only' | 'seven-day-only' | 'five-hour-full' | 'mid-read-overage' | 'mid-read-rejected' | 'reset-null' = 'healthy';
      let failureAt = 0;
      let releaseInflight!: () => void;
      let inflightStarted!: () => void;
      const inflightGate = new Promise<void>(resolve => { releaseInflight = resolve; });
      const inflightReady = new Promise<void>(resolve => { inflightStarted = resolve; });
      let leaseAccount: NonNullable<Awaited<ReturnType<typeof acquireSubscriptionAccount>>>['account'] | undefined;
      h.usage.mockImplementation(async (_provider: string, dir: string) => {
        if (dir.endsWith('second')) {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 100, resetsAt: fiveHourResetSec },
              sevenDay: { utilization: 100, resetsAt: sevenDayResetSec },
              scoped: [],
            },
          };
        }
        if (mode === 'inflight') {
          inflightStarted();
          await inflightGate;
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 5, resetsAt: fiveHourResetSec },
              sevenDay: { utilization: 10, resetsAt: sevenDayResetSec },
              scoped: [{ modelDisplayName: 'Fable', utilization: 2, resetsAt: sevenDayResetSec }],
            },
          };
        }
        if (mode === 'joined-earlier-probe') {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 5, resetsAt: fiveHourResetSec },
              sevenDay: { utilization: 10, resetsAt: sevenDayResetSec },
              scoped: [{ modelDisplayName: 'Fable', utilization: 2, resetsAt: sevenDayResetSec }],
            },
            probeStartedAt: failureAt - 100,
          };
        }
        if (mode === 'five-hour-only') {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 10, resetsAt: fallbackAlignedResetSec },
              sevenDay: null,
              scoped: [],
            },
          };
        }
        if (mode === 'seven-day-only') {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: null,
              sevenDay: { utilization: 20, resetsAt: sevenDayResetSec },
              scoped: [{ modelDisplayName: 'Fable', utilization: 3, resetsAt: sevenDayResetSec }],
            },
          };
        }
        if (mode === 'five-hour-full') {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 100, resetsAt: fiveHourResetSec },
              sevenDay: { utilization: 22, resetsAt: sevenDayResetSec },
              scoped: [{ modelDisplayName: 'Fable', utilization: 3, resetsAt: sevenDayResetSec }],
            },
          };
        }
        if (mode === 'mid-read-overage' || mode === 'mid-read-rejected') {
          if (leaseAccount) {
            observeSubscriptionAccountUsage(leaseAccount, mode === 'mid-read-overage'
              ? { status: 'allowed', rateLimitType: 'five_hour', isUsingOverage: true }
              : { status: 'rejected', rateLimitType: 'five_hour', resetsAt: fiveHourResetSec });
          }
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 10, resetsAt: fiveHourResetSec },
              sevenDay: { utilization: 22, resetsAt: sevenDayResetSec },
              scoped: [{ modelDisplayName: 'Fable', utilization: 3, resetsAt: sevenDayResetSec }],
              source: 'oauth-endpoint',
            },
          };
        }
        if (mode === 'reset-null') {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 0, resetsAt: null },
              sevenDay: { utilization: 0, resetsAt: null },
              scoped: [],
            },
          };
        }
        return {
          claudeUsage: {
            updatedAt: Date.now(),
            fiveHour: { utilization: 10, resetsAt: fiveHourResetSec },
            sevenDay: { utilization: 20, resetsAt: sevenDayResetSec },
            scoped: [{ modelDisplayName: 'Fable', utilization: 5, resetsAt: sevenDayResetSec }],
          },
        };
      });

      const lease = await acquireSubscriptionAccount('anthropic', 'claude-fable-5-2', []);
      expect(lease?.accountId).toBe('default');
      leaseAccount = lease!.account;
      mode = 'inflight';
      const inflightRefresh = refreshSubscriptionPool('anthropic', true);
      await inflightReady;
      vi.advanceTimersByTime(1_000);
      failureAt = Date.now();
      expect(lease!.observeFailure({ sdkError: 'rate_limit', usageResetAt: sevenDayResetMs }, 'claude-fable-5-2', 'run')).toBe(true);
      expect(lease!.observeFailure({ sdkError: 'rate_limit' }, 'claude-fable-5-2', 'run')).toBe(true);
      expect(lease!.observeFailure({ sdkError: 'rate_limit', usageResetAt: twoHourResetMs }, 'claude-opus-5-5', 'run')).toBe(true);
      expect(lease!.observeFailure({ sdkError: 'rate_limit' }, 'claude-sonnet-5-5', 'run')).toBe(true);
      expect(lease!.observeFailure({ sdkError: 'rate_limit', usageResetAt: failureAt + 60_000 }, 'claude-sonnet-5-5', 'run')).toBe(true);
      vi.advanceTimersByTime(1_000);
      releaseInflight();
      await inflightRefresh;
      expect(h.clearCooling).not.toHaveBeenCalled();

      for (const blockedMode of ['joined-earlier-probe', 'five-hour-full', 'mid-read-overage', 'mid-read-rejected'] as const) {
        mode = blockedMode;
        vi.advanceTimersByTime(1_000);
        await refreshSubscriptionPool('anthropic', true);
        expect(h.clearCooling).not.toHaveBeenCalled();
        expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:fable', sevenDayResetMs);
        expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:opus', twoHourResetMs);
        expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:sonnet');
      }

      mode = 'five-hour-only';
      vi.advanceTimersByTime(1_000);
      await refreshSubscriptionPool('anthropic', true);
      expect(h.clearCooling).not.toHaveBeenCalled();
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:fable', sevenDayResetMs);
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:opus', twoHourResetMs);
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:sonnet');

      mode = 'seven-day-only';
      vi.advanceTimersByTime(1_000);
      await refreshSubscriptionPool('anthropic', true);
      expect(h.clearCooling).toHaveBeenCalledWith('anthropic', 'default', ['claude:fable']);
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:opus', twoHourResetMs);
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:sonnet');

      lease!.release();
      h.clearCooling.mockClear();
      mode = 'reset-null';
      vi.advanceTimersByTime(1_000);
      await refreshSubscriptionPool('anthropic', true);
      expect(h.clearCooling).toHaveBeenCalledWith('anthropic', 'default', ['claude:opus']);
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).not.toHaveProperty('claude:fable');
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).not.toHaveProperty('claude:opus');
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toHaveProperty('claude:sonnet');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['recent', 'known', 'auth-only', 'weekly', 'paused', 'mismatch', 'offline'] as const)(
    'rechecks a cooled Codex account after its exhausted window resets for a new task (%s)', async scenario => {
      let now = 1_800_000_000_000;
      const reset = now + 3_600_000;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const model = 'gpt-6-astra';
        const scope = 'model:' + model;
        const second = scenario === 'mismatch'
          ? { ...account('second'), linkedLogin: { directory: '/fixture/second', identity: 'second@example.test' } }
          : account('second');
        h.pools.openai = { strategy: 'expiring', accounts: [account('default'), second] };
        h.cooling = { openai: { default: { [scope]: now + 12_000_000 }, second: { [scope]: reset + 60_000 } } };
        h.read.mockImplementation(async (_provider: string, dir: string) => ({
          authenticated: true, plan: 'plus', identity: scenario === 'mismatch' && now >= reset && dir.endsWith('/second')
            ? 'other@example.test' : dir.split('/').at(-1) + '@example.test',
        }));
        h.usage.mockImplementation(async (_provider: string, dir: string) => {
          const isSecond = dir.endsWith('/second');
          const renewed = isSecond && now >= reset;
          if (renewed && scenario === 'offline') throw new Error('offline');
          return { codexUsage: { appServerBuckets: { codex: {
            limitId: 'codex', updatedAt: now,
            primary: { usedPercent: renewed ? 0 : 100, windowMinutes: 300,
              resetsAt: (isSecond && !renewed ? reset : now + 12_000_000) / 1000 },
            secondary: { usedPercent: scenario === 'weekly' ? 100 : 0, windowMinutes: 10080, resetsAt: now / 1000 + 86400 },
          } }, webSnapshot: null } };
        });
        await readSubscriptionPool('openai');
        now = reset - (scenario === 'known' ? 2_000 : 8_000);
        await refreshSubscriptionPool('openai', true);
        const choose = () => acquireSubscriptionAccount('openai', model, ['task:new'], false, {
          agent: 'codex', resuming: false, exclude: scenario === 'known' ? new Set(['default']) : undefined,
          excludeCreditsFallback: scenario === 'paused',
        });
        h.usage.mockClear();
        await expect(choose()).rejects.toThrow('No subscription account is available');
        expect(h.usage).not.toHaveBeenCalled();
        now = reset + 22_000;
        if (scenario === 'paused') second.paused = true;
        if (scenario === 'auth-only') await readSubscriptionPool('openai');
        const recovered = scenario === 'recent' || scenario === 'known' || scenario === 'auth-only';
        if (recovered) {
          const lease = await choose();
          try {
            expect(lease?.accountId).toBe('second');
            expect(h.clearCooling).toHaveBeenCalledWith('openai', 'second', [scope]);
          } finally {
            lease?.release();
          }
        } else {
          await expect(choose()).rejects.toThrow('No subscription account is available');
          if (scenario === 'offline') await expect(choose()).rejects.toThrow('No subscription account is available');
          expect(h.clearCooling).not.toHaveBeenCalled();
        }
        expect(h.usage.mock.calls.map(call => call[1])).toEqual(
          recovered || scenario === 'offline' ? ['openai/second'] : [],
        );
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('reconciles Codex cooling across profile peers while isolating exhausted and repeatedly omitted model-specific buckets', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const weekResetSec = Math.floor((now + 3 * 86_400_000) / 1000);
      const weekResetMs = weekResetSec * 1000;
      const fiveHourResetSec = Math.floor((now + 4 * 3_600_000) / 1000);
      h.pools.openai = { strategy: 'order', accounts: [account('default'), account('alias'), account('other')] };
      h.read.mockImplementation(async (_provider: string, dir: string) => ({
        authenticated: true,
        identity: dir.endsWith('other') ? 'other@example.com' : 'same@example.com',
        plan: 'pro',
        planType: 'pro',
      }));
      h.tokens.mockImplementation(async (dir: string) => ({
        accessToken: dir.endsWith('other') ? 'tok-other' : 'tok-same',
        chatgptAccountId: dir.endsWith('other') ? 'acct-other' : 'acct-same',
        canDispatch: () => true,
      }));
      h.cooling = {
        openai: {
          alias: {
            'model:gpt-6-astra': weekResetMs,
            'model:gpt-6-spark': weekResetMs,
          },
        },
      };
      let sparkState: 'exhausted' | 'omitted' | 'recovered' = 'exhausted';
      h.usage.mockImplementation(async () => ({
        codexUsage: {
          appServerBuckets: {
            codex: {
              limitId: 'codex',
              limitName: null,
              updatedAt: Date.now(),
              primary: { usedPercent: 15, windowMinutes: 300, resetsAt: fiveHourResetSec },
              secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt: weekResetSec },
            },
            ...(sparkState !== 'omitted' ? {
              codex_spark: {
                limitId: 'codex_spark',
                limitName: 'gpt-6-spark',
                updatedAt: Date.now(),
                primary: { usedPercent: sparkState === 'exhausted' ? 100 : 10, windowMinutes: 300, resetsAt: fiveHourResetSec },
                secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt: weekResetSec },
              },
            } : {}),
          },
          webSnapshot: null,
        },
        codexCredits: { hasCredits: true, unlimited: false, balance: '100' },
      }));

      await refreshSubscriptionPool('openai', true);
      expect(h.clearCooling).toHaveBeenCalledWith('openai', 'alias', ['model:gpt-6-astra']);
      expect(readSubscriptionPoolAccountCoolingScopes('openai', 'default')).toEqual({
        'model:gpt-6-spark': weekResetMs,
      });
      expect(readSubscriptionAccountBlocked('openai', 'default', 'gpt-6-astra')).toBe(false);
      expect(readSubscriptionAccountBlocked('openai', 'default', 'gpt-6-spark')).toBe(true);

      h.clearCooling.mockClear();
      sparkState = 'omitted';
      for (let attempt = 0; attempt < 2; attempt++) {
        vi.advanceTimersByTime(1_000);
        await refreshSubscriptionPool('openai', true);
        expect(h.clearCooling).not.toHaveBeenCalled();
        expect(readSubscriptionPoolAccountCoolingScopes('openai', 'default')).toEqual({
          'model:gpt-6-spark': weekResetMs,
        });
      }

      sparkState = 'recovered';
      vi.advanceTimersByTime(1_000);
      await refreshSubscriptionPool('openai', true);
      expect(h.clearCooling).toHaveBeenCalledWith('openai', 'alias', ['model:gpt-6-spark']);
      expect(readSubscriptionPoolAccountCoolingScopes('openai', 'default')).toBeUndefined();
      expect(readSubscriptionAccountBlocked('openai', 'default', 'gpt-6-spark')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains Claude scoped-window and Codex dedicated-bucket provenance across cold starts and repeated omissions', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const weekResetSec = Math.floor((now + 4 * 86_400_000) / 1000);
      const weekResetMs = weekResetSec * 1000;
      const fiveHourResetSec = Math.floor((now + 3 * 3_600_000) / 1000);
      h.pools.anthropic = { strategy: 'order', accounts: [account('default')] };
      h.pools.openai = { strategy: 'order', accounts: [account('default')] };
      h.read.mockImplementation(async (provider: string) => ({
        authenticated: true,
        identity: provider === 'anthropic' ? 'claude-scoped@example.com' : 'codex-cold@example.com',
        plan: provider === 'anthropic' ? 'max' : 'pro',
        ...(provider === 'openai' ? { planType: 'pro' } : {}),
      }));
      h.tokens.mockResolvedValue({
        accessToken: 'tok-cold',
        chatgptAccountId: 'acct-cold',
        canDispatch: () => true,
      });

      let claudeState: 'exhausted' | 'omitted' | 'recovered' = 'exhausted';
      let codexState: 'exhausted' | 'omitted' | 'recovered' = 'exhausted';
      h.usage.mockImplementation(async (provider: string) => {
        if (provider === 'anthropic') {
          return {
            claudeUsage: {
              updatedAt: Date.now(),
              fiveHour: { utilization: 10, resetsAt: fiveHourResetSec },
              sevenDay: { utilization: 20, resetsAt: weekResetSec },
              scoped: claudeState === 'omitted'
                ? []
                : [{ modelDisplayName: 'Opus', utilization: claudeState === 'exhausted' ? 100 : 8, resetsAt: weekResetSec }],
            },
          };
        }
        return {
          codexUsage: {
            appServerBuckets: {
              codex: {
                limitId: 'codex',
                limitName: null,
                updatedAt: Date.now(),
                primary: { usedPercent: 12, windowMinutes: 300, resetsAt: fiveHourResetSec },
                secondary: { usedPercent: 18, windowMinutes: 10080, resetsAt: weekResetSec },
              },
              ...(codexState !== 'omitted' ? {
                codex_spark: {
                  limitId: 'codex_spark',
                  limitName: 'gpt-6-spark',
                  updatedAt: Date.now(),
                  primary: { usedPercent: codexState === 'exhausted' ? 100 : 10, windowMinutes: 300, resetsAt: fiveHourResetSec },
                  secondary: { usedPercent: 15, windowMinutes: 10080, resetsAt: weekResetSec },
                },
              } : {}),
            },
            webSnapshot: null,
          },
          codexCredits: { hasCredits: true, unlimited: false, balance: '100' },
        };
      });

      await refreshSubscriptionPool('anthropic', true);
      await refreshSubscriptionPool('openai', true);
      expect(h.storedUsage.has('anthropic:default')).toBe(true);
      expect(h.storedUsage.has('openai:default')).toBe(true);

      h.cooling = {
        anthropic: { default: { 'claude:opus': weekResetMs } },
        openai: { default: { 'model:gpt-6-spark': weekResetMs } },
      };
      h.owner = 'cold-start-provenance-owner';
      h.clearCooling.mockClear();

      claudeState = 'omitted';
      codexState = 'omitted';
      for (let attempt = 0; attempt < 2; attempt++) {
        vi.advanceTimersByTime(1_000);
        await refreshSubscriptionPool('anthropic', true);
        await refreshSubscriptionPool('openai', true);
        expect(h.clearCooling).not.toHaveBeenCalled();
        expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toEqual({
          'claude:opus': weekResetMs,
        });
        expect(readSubscriptionPoolAccountCoolingScopes('openai', 'default')).toEqual({
          'model:gpt-6-spark': weekResetMs,
        });
      }

      claudeState = 'recovered';
      codexState = 'recovered';
      vi.advanceTimersByTime(1_000);
      await refreshSubscriptionPool('anthropic', true);
      await refreshSubscriptionPool('openai', true);
      expect(h.clearCooling).toHaveBeenCalledWith('anthropic', 'default', ['claude:opus']);
      expect(h.clearCooling).toHaveBeenCalledWith('openai', 'default', ['model:gpt-6-spark']);
      expect(readSubscriptionPoolAccountCoolingScopes('anthropic', 'default')).toBeUndefined();
      expect(readSubscriptionPoolAccountCoolingScopes('openai', 'default')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('pool scheduling and model availability parity with the shared Host core', () => {
  async function runPoolParity(scenario: PoolParityScenario): Promise<PoolParityOutcome> {
    const now = Date.now();
    const byId = new Map(scenario.accounts.map(entry => [entry.id, entry]));
    const entryOf = (directory: string) => byId.get(poolParityAccountId(directory));
    h.pools = { [scenario.provider]: {
      strategy: scenario.strategy ?? 'expiring',
      accounts: scenario.accounts.map(entry => ({ ...account(entry.id), paused: entry.paused === true, limit: entry.limit ?? 1 })),
      ...(scenario.disconnected ? { disconnected: true } : {}),
    } };
    h.bound = scenario.defaultUnbound !== true;
    h.cooling = { [scenario.provider]: Object.fromEntries(scenario.accounts.flatMap(entry => {
      const cooling = poolParityCooling(entry, now);
      return cooling ? [[entry.id, cooling]] : [];
    })) };
    let switchPending = false;
    h.read.mockImplementation(async (_kind: string, directory: string) => {
      if (switchPending) {
        switchPending = false;
        h.owner += ':switched';
      }
      const entry = entryOf(directory);
      if (!entry || entry.auth === 'unreadable') throw new Error('unavailable');
      return { authenticated: entry.auth !== 'signed-out', identity: poolParityIdentity(entry) };
    });
    h.tokens.mockImplementation(async (directory: string) => {
      const entry = entryOf(directory);
      return { chatgptAccountId: entry ? poolParityIdentity(entry) : directory, canDispatch: () => true };
    });
    h.usage.mockImplementation(async (_kind: string, directory: string) =>
      poolParityUsage(scenario.provider, entryOf(directory), now));
    h.rpc.mockImplementation(async (directory: string, method: string) => method === 'model/list'
      ? { data: (entryOf(directory)?.models ?? POOL_PARITY_MODELS).map(id => ({ id })), nextCursor: null } : undefined);
    const held: Array<Awaited<ReturnType<typeof acquireSubscriptionAccount>>> = [];
    for (const entry of scenario.accounts) {
      for (let index = 0; index < (entry.running ?? 0); index++) {
        held.push(await acquireSubscriptionAccount(scenario.provider, scenario.model, [], false, { accountId: entry.id }));
      }
    }
    try {
      switchPending = scenario.switchOwnerDuringRead === true;
      const availability = await readSubscriptionPoolModelAvailability(scenario.provider, scenario.model).catch(() => null);
      switchPending = scenario.switchOwnerDuringRead === true;
      const scheduling = await readSubscriptionPoolScheduling(scenario.provider, scenario.model,
        scenario.reservePercent ? { reservePercent: scenario.reservePercent } : {}).catch(() => null);
      return { availability, scheduling: normalizePoolParityScheduling(scheduling) };
    } finally {
      for (const lease of held) lease?.release();
    }
  }

  it.each(POOL_PARITY_SCENARIOS.map(scenario => [scenario.name, scenario] as const))('%s', async (name, scenario) => {
    const outcome = await runPoolParity(scenario);
    if (process.env.CINDY_POOL_PARITY_DUMP) console.log(`POOL_PARITY ${JSON.stringify([name, outcome])}`);
    else expect(outcome).toEqual(POOL_PARITY_GOLDEN[name]);
  });
});

it('keeps a payment-required subscription account out of selection for every model', async () => {
  h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
  const lease = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  expect(lease?.accountId).toBe('default');
  expect(lease!.observeFailure({ errorStatus: 402, message: 'Payment Required', isTerminal: true }, 'gpt-6', 'run')).toBe(true);
  lease!.release();
  expect(readSubscriptionPoolAccountCoolingScopes('openai', 'default')).toEqual({ '': expect.any(Number) });
  const sameModel = await acquireSubscriptionAccount('openai', 'gpt-6', []);
  expect(sameModel?.accountId).toBe('second');
  sameModel?.release();
  const otherModel = await acquireSubscriptionAccount('openai', 'gpt-6-astra', []);
  expect(otherModel?.accountId).toBe('second');
  otherModel?.release();
});

it('allows credits fallback while a plan-quota account is cooling for payment required', async () => {
  h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
  h.usage.mockImplementation(async (_provider: string, dir: string) => ({ codexUsage: { appServerBuckets: { codex: {
    limitId: 'codex', updatedAt: Date.now(),
    primary: { usedPercent: dir.endsWith('default') ? 100 : 15, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
    secondary: null,
  } }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '10000' } }));

  const lease = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:a']);
  expect(lease?.accountId).toBe('second');
  expect(lease!.observeFailure({ errorStatus: 402, message: 'Payment Required', isTerminal: true }, 'gpt-6', 'run')).toBe(true);
  lease!.release();

  const fallback = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:b']);
  expect(fallback?.accountId).toBe('default');
  fallback!.release();
});

it('allows credits fallback when failover excludes a payment-required account', async () => {
  h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
  h.usage.mockImplementation(async (_provider: string, dir: string) => ({ codexUsage: { appServerBuckets: { codex: {
    limitId: 'codex', updatedAt: Date.now(),
    primary: { usedPercent: dir.endsWith('default') ? 100 : 15, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
    secondary: null,
  } }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '10000' } }));

  const lease = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:a']);
  expect(lease?.accountId).toBe('second');
  expect(lease!.observeFailure({ errorStatus: 402, message: 'Payment Required', isTerminal: true }, 'gpt-6', 'run')).toBe(true);
  lease!.release();

  const fallback = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:b'], false, { exclude: new Set(['second']) });
  expect(fallback?.accountId).toBe('default');
  fallback!.release();
});

it('keeps payment-required cooling out of plan-quota protection after a restart', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockImplementation(async (_provider: string, dir: string) => ({ codexUsage: { appServerBuckets: { codex: {
      limitId: 'codex', updatedAt: Date.now(),
      primary: { usedPercent: dir.endsWith('default') ? 100 : 15, windowMinutes: 10080, resetsAt: Date.now() / 1000 + 86400 },
      secondary: null,
    } }, webSnapshot: null }, codexCredits: { hasCredits: true, unlimited: false, balance: '10000' } }));

    const lease = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:a']);
    expect(lease?.accountId).toBe('second');
    expect(lease!.observeFailure({ errorStatus: 402, message: 'Payment Required', isTerminal: true }, 'gpt-6', 'run')).toBe(true);
    lease!.release();
    h.cooling = h.writeCooling.mock.lastCall![0];
    clock.mockReturnValue(now + 29 * 60_000);
    h.owner = 'owner-a:restarted-payment';

    const fallback = await acquireSubscriptionAccount('openai', 'gpt-6', ['task:b']);
    expect(fallback?.accountId).toBe('default');
    fallback!.release();
    expect(readSubscriptionPoolAccountCoolingScopes('openai', 'second')).toEqual({ '': expect.any(Number) });
  } finally {
    clock.mockRestore();
  }
});

it('preserves unknown quota status in readSubscriptionPoolModelQuotaAvailability', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  let caseIndex = 0;
  const freshOwner = () => {
    h.owner = `tidy-quota-${++caseIndex}`;
    h.storedUsage.clear();
  };
  h.read.mockImplementation(async (_provider: string, dir: string) => ({
    authenticated: true,
    identity: dir.endsWith('default') ? 'a@example.test' : 'b@example.test',
  }));
  try {
    h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockResolvedValue({ claudeUsage: null });
    freshOwner();
    expect(await readSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6')).toBe(false);
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(null);

    h.usage.mockResolvedValue({
      claudeUsage: {
        updatedAt: now - 15 * 60_000,
        fiveHour: { utilization: 100, resetsAt: now / 1000 + 3600 },
        sevenDay: { utilization: 100, resetsAt: now / 1000 + 86400 },
      },
    });
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(null);

    h.usage.mockResolvedValue({
      claudeUsage: {
        updatedAt: now,
        fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
        sevenDay: null,
      },
    });
    freshOwner();
    expect(await readSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6')).toBe(false);
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(null);

    h.usage.mockImplementation(async (_provider: string, dir: string) => (
      dir.endsWith('default')
        ? {
          claudeUsage: {
            updatedAt: now,
            fiveHour: { utilization: 100, resetsAt: now / 1000 + 3600 },
            sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 },
          },
        }
        : { claudeUsage: null }
    ));
    freshOwner();
    expect(await readSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-4-6')).toBe(false);
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(null);

    h.usage.mockImplementation(async (_provider: string, dir: string) => (
      dir.endsWith('default')
        ? {
          claudeUsage: {
            updatedAt: now,
            fiveHour: { utilization: 100, resetsAt: now / 1000 + 3600 },
            sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 },
          },
        }
        : {
          claudeUsage: {
            updatedAt: now,
            fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
            sevenDay: { utilization: 100, resetsAt: now / 1000 + 86400 },
          },
        }
    ));
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(false);

    h.usage.mockImplementation(async (_provider: string, dir: string) => (
      dir.endsWith('default')
        ? {
          claudeUsage: {
            updatedAt: now,
            fiveHour: { utilization: 100, resetsAt: now / 1000 + 3600 },
            sevenDay: { utilization: 20, resetsAt: now / 1000 + 86400 },
          },
        }
        : {
          claudeUsage: {
            updatedAt: now,
            fiveHour: { utilization: 10, resetsAt: now / 1000 + 3600 },
            sevenDay: { utilization: 25, resetsAt: now / 1000 + 86400 },
          },
        }
    ));
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(true);

    h.pools.anthropic = { strategy: 'order', accounts: [{ ...account('default'), paused: true }, account('second')] };
    h.usage.mockResolvedValue({ claudeUsage: null });
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(null);

    h.usage.mockResolvedValue({
      claudeUsage: {
        updatedAt: now,
        fiveHour: { utilization: 100, resetsAt: now / 1000 + 3600 },
        sevenDay: null,
      },
    });
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(false);

    h.pools.anthropic = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockResolvedValue({
      claudeUsage: {
        updatedAt: now,
        fiveHour: null,
        sevenDay: null,
        scoped: [{ modelDisplayName: 'Sonnet', modelId: 'claude-sonnet-4-6', utilization: 20, resetsAt: now / 1000 + 86400 }],
      },
    });
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('anthropic', 'claude-sonnet-4-6')).toBe(true);

    h.pools.openai = { strategy: 'order', accounts: [account('default'), account('second')] };
    h.usage.mockResolvedValue({});
    freshOwner();
    expect(await readSubscriptionPoolModelAvailability('openai', 'gpt-6')).toBe(false);
    expect(await readSubscriptionPoolModelQuotaAvailability('openai', 'gpt-6')).toBe(null);

    h.usage.mockImplementation(async (_provider: string, dir: string) => (
      dir.endsWith('default')
        ? {
          codexUsage: {
            appServerBuckets: {
              codex: {
                limitId: 'codex',
                updatedAt: now,
                primary: { usedPercent: 100, windowMinutes: 300, resetsAt: null },
                secondary: null,
              },
            },
            webSnapshot: null,
          },
        }
        : {}
    ));
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('openai', 'gpt-6')).toBe(null);

    h.usage.mockResolvedValue({
      codexUsage: {
        appServerBuckets: {
          codex: {
            limitId: 'codex',
            updatedAt: now,
            primary: { usedPercent: 100, windowMinutes: 300, resetsAt: now / 1000 + 3600 },
            secondary: null,
          },
        },
        webSnapshot: null,
      },
    });
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('openai', 'gpt-6')).toBe(false);

    h.usage.mockImplementation(async (_provider: string, dir: string) => (
      dir.endsWith('default')
        ? {
          codexUsage: {
            appServerBuckets: {
              codex: {
                limitId: 'codex',
                updatedAt: now,
                primary: { usedPercent: 100, windowMinutes: 300, resetsAt: now / 1000 + 3600 },
                secondary: null,
              },
            },
            webSnapshot: null,
          },
        }
        : {
          codexUsage: {
            appServerBuckets: {
              codex: {
                limitId: 'codex',
                updatedAt: now,
                primary: { usedPercent: 15, windowMinutes: 300, resetsAt: now / 1000 + 3600 },
                secondary: null,
              },
            },
            webSnapshot: null,
          },
        }
    ));
    freshOwner();
    expect(await readSubscriptionPoolModelQuotaAvailability('openai', 'gpt-6')).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

describe('cacheOnly pool quota identity validation', () => {
  it('validates persisted and expired cached quota against current native identity without live quota probes', async () => {
    let now = 1_950_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let ownerSeq = 0;
    const clearMemoryCache = () => {
      ownerSeq += 1;
      h.owner = `cache-only-owner-${ownerSeq}`;
    };
    try {
      const resetsAt = Math.floor(now / 1000) + 3_600;
      h.pools.anthropic = { strategy: 'order', accounts: [account('default')] };
      h.pools.openai = { strategy: 'order', accounts: [account('default')] };
      let claudeAuth: { authenticated: boolean; identity?: string; plan?: string } = {
        authenticated: true,
        identity: 'alice@example.test',
        plan: 'pro',
      };
      let openaiAuth: { authenticated: boolean; identity?: string; planType?: string } = {
        authenticated: true,
        identity: 'alice@example.test',
        planType: 'plus',
      };
      let openaiAccountId = 'acct-alice';
      h.read.mockImplementation(async (provider: SubscriptionProvider) =>
        provider === 'anthropic' ? claudeAuth : openaiAuth,
      );
      h.tokens.mockImplementation(async () => ({
        accessToken: `tok-${openaiAccountId}`,
        chatgptAccountId: openaiAccountId,
        canDispatch: () => true,
      }));
      h.usage.mockImplementation(async (provider: SubscriptionProvider) =>
        provider === 'anthropic'
          ? { claudeUsage: { source: 'oauth-endpoint', updatedAt: now, sevenDay: { utilization: 25, resetsAt } } }
          : {
              codexUsage: {
                appServerBuckets: {
                  codex: {
                    limitId: 'codex',
                    updatedAt: now,
                    primary: { usedPercent: 30, windowMinutes: 300, resetsAt },
                    secondary: null,
                  },
                },
              },
            },
      );

      await readSubscriptionPoolAccountUsages('anthropic');
      await readSubscriptionPoolAccountUsages('openai');
      expect(h.storedUsage.has('anthropic:default')).toBe(true);
      expect(h.storedUsage.has('openai:default')).toBe(true);
      h.usage.mockClear();

      clearMemoryCache();
      const restoredClaude = await readSubscriptionPoolAccountUsages('anthropic', { cacheOnly: true });
      const restoredOpenAi = await readSubscriptionPoolAccountUsages('openai', { cacheOnly: true });
      expect(h.usage).not.toHaveBeenCalled();
      expect(restoredClaude?.[0]?.usage?.claudeUsage?.sevenDay?.utilization).toBe(25);
      expect(restoredOpenAi?.[0]?.usage?.codexUsage?.appServerBuckets?.codex?.primary?.usedPercent).toBe(30);

      claudeAuth = { authenticated: true, identity: 'bob@example.test', plan: 'max' };
      openaiAuth = { authenticated: true, identity: 'bob@example.test', planType: 'pro' };
      openaiAccountId = 'acct-bob';
      clearMemoryCache();
      const switchedClaude = await readSubscriptionPoolAccountUsages('anthropic', { cacheOnly: true });
      const switchedOpenAi = await readSubscriptionPoolAccountUsages('openai', { cacheOnly: true });
      expect(h.usage).not.toHaveBeenCalled();
      expect(switchedClaude).toHaveLength(1);
      expect(switchedClaude?.[0]?.usage).toBeUndefined();
      expect(switchedOpenAi).toHaveLength(1);
      expect(switchedOpenAi?.[0]?.usage).toBeUndefined();

      claudeAuth = { authenticated: false };
      openaiAuth = { authenticated: false };
      clearMemoryCache();
      expect(await readSubscriptionPoolAccountUsages('anthropic', { cacheOnly: true })).toEqual([]);
      expect(await readSubscriptionPoolAccountUsages('openai', { cacheOnly: true })).toEqual([]);
      expect(h.usage).not.toHaveBeenCalled();

      claudeAuth = { authenticated: true, identity: 'alice@example.test', plan: 'pro' };
      clearMemoryCache();
      await readSubscriptionPoolAccountUsages('anthropic');
      h.usage.mockClear();

      claudeAuth = { authenticated: true, identity: 'bob@example.test', plan: 'max' };
      now += 31_000;
      const expiredCacheSwitch = await readSubscriptionPoolAccountUsages('anthropic', { cacheOnly: true });
      expect(h.usage).not.toHaveBeenCalled();
      expect(expiredCacheSwitch).toHaveLength(1);
      expect(expiredCacheSwitch?.[0]?.usage).toBeUndefined();

      h.bound = false;
      expect(await readSubscriptionPoolAccountUsages('anthropic', { cacheOnly: true })).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });
});
