import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { storedCustomProviderId, type ProviderView } from '@cindy/model-providers';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';

import type { ModelSettingsSource } from '@/components/settings/modelSettingsSource';
import { localProvidersPageApi, type ProvidersPageApi } from '@/components/settings/providersPageApi';
import type {
  ProvidersPageFeature,
  ProvidersPageHooks,
  ProvidersPageSource,
  ProvidersPageSourceApi,
} from '@/components/settings/providersPageSource';
import type { ProviderSetupSource } from '@/components/settings/providerSetupSource';
import { useDeviceProviderSubscriptionCard } from '@/components/settings/useProviderSubscriptionCard';
import type { ProviderShareSource } from '@/features/provider-share/providerShareSource';
import {
  useProviderSharePendingRequests,
  type ReceivedSnapshot,
} from '@/features/provider-share/providerShareStore';
import { useCodexRateLimitReset } from '@/hooks/useCodexRateLimitReset';
import { RUN_LOCATION_LOCAL } from '@/lib/providerRunLocation';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { CodexLoginOutcome } from '@/hooks/useCodexAuth';
import type { ByokStatus, ModelAccessStatus } from '../../../shared/modelAccess';
import {
  MODEL_GROUPS_DEFAULTS,
  MODEL_GROUPS_IPC,
  modelGroupResolveResultFromRemote,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
} from '../../../shared/modelGroups';
import {
  SUBSCRIPTION_ACCOUNTS_CHANGED,
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionPoolView,
} from '../../../shared/subscriptionAccounts';
import type { ManagementItem, ManagementResult } from '../../../shared/settingsManagement';
import type { CustomProviderUpdateResult } from '../../../shared/customProviderUpdate';
import {
  CLOUD_PROVIDER_SETUP_ITEM,
  type CloudProviderSettingsOp,
  type CloudProviderSettingsRequest,
  type CloudProviderShareAction,
} from '../../../shared/cloudProviderSettings';
import type { CloudProviderWrite, useCloudProviderCatalog } from './cloudProviderCatalog';
import { isForeground } from './foreground';
import { CloudLoginPrompt, type useCloudProviderSetup } from './cloudProviderSetup';
import { CloudXdQuota } from './CloudXdQuota';
import type { useCloudAuthorization } from './useCloudAuthorization';
import type { RemoteModelGroupsStore } from './remoteModelGroupsStore';

type Catalog = ReturnType<typeof useCloudProviderCatalog>;
type Auth = ReturnType<typeof useCloudAuthorization>;
type Setup = ReturnType<typeof useCloudProviderSetup>;
type ShareCommand = Extract<CloudProviderSettingsRequest, { op: 'share' }>['command'];
type AccountUsageReader = NonNullable<ProvidersPageSourceApi['accountUsage']>;
type Maker = ProvidersPageApi['maker'];
type Phase = Extract<ManagementResult, { kind: 'operation' }>['phase'];

export const REMOTE_PROVIDERS_PAGE_READS = [
  'xd',
  'byok',
  'codex-limits',
  'account-usage',
  'share',
] as const satisfies readonly CloudProviderSettingsOp[];

export function remoteProvidersPageReadable(supportedOps: readonly string[], shareActions: readonly string[]): boolean {
  return REMOTE_PROVIDERS_PAGE_READS.every((op) => supportedOps.includes(op)) && shareActions.includes('insights');
}

const FEATURE_OPS: Partial<Record<ProvidersPageFeature, readonly CloudProviderSettingsOp[]>> = {
  order: ['order'],
  rename: ['presentation'],
  remove: ['presentation', 'custom-delete'],
  disable: ['model-disable'],
  remoteAccess: ['remote-access'],
  refreshModels: ['refresh', 'rediscover'],
  cliScan: ['cli-scan'],
  setup: ['setup-stage', 'setup-result'],
  disconnect: ['setup-stage', 'xd'],
  cindyAccess: ['xd'],
  byok: ['byok'],
  byokRefresh: ['byok'],
  codexLimits: ['codex-limits'],
  accountUsage: ['account-usage'],
  shareReceived: ['share'],
  modelSettings: ['visibility-set', 'visibility-reset', 'model-disable'],
  modelPanel: ['model-call', 'effort', 'model-edit'],
  deviceCredit: [],
};

export function remoteProvidersPageCan(
  supportedOps: readonly string[],
  shareActions: readonly string[] = [],
  smartRouting = false,
) {
  const supported = new Set(supportedOps);
  return (feature: ProvidersPageFeature): boolean => {
    if (feature === 'shareJoin') return shareActions.includes('join');
    if (feature === 'smartRouting') return smartRouting;
    const ops = FEATURE_OPS[feature];
    return ops !== undefined && ops.every((op) => supported.has(op));
  };
}

export function remoteProviderRows(
  catalog: Pick<Catalog, 'status' | 'providers' | 'providerOrder' | 'ownerGeneration' | 'reload'>,
) {
  return {
    providers: catalog.providers,
    providerOrder: catalog.providerOrder,
    disabledProviders: undefined,
    hiddenProviders: undefined,
    ownerGeneration: catalog.ownerGeneration,
    loading: catalog.status === 'loading',
    error: null,
    loadFailed: catalog.status === 'unavailable',
    refetch: async () => {
      await catalog.reload();
      return true;
    },
  };
}

const unsupported = () =>
  Promise.reject(new Error('[UNSUPPORTED] not available for another device'));
const noop = () => undefined;

function refusing<T>(answers: Record<string, unknown> = {}): T {
  return new Proxy(answers, {
    get(target, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (prop in target) return target[prop];
      return prop.startsWith('on') ? () => noop : unsupported;
    },
  }) as T;
}

export interface RemoteProvidersData {
  deviceId: string;
  online: boolean;
  active: boolean;
  catalog: Catalog;
  shares: ReceivedSnapshot;
  reloadShares: () => void;
  auth: Auth;
  setup: Setup;
  xdStatus: ModelAccessStatus;
  setXdStatus: (status: ModelAccessStatus) => void;
  loginFor: string | null;
  setLoginFor: (providerId: string | null) => void;
  modelGroups: RemoteModelGroupsStore;
}

const RemoteProvidersContext = createContext<RemoteProvidersData | null>(null);

function useRemote(): RemoteProvidersData {
  const data = useContext(RemoteProvidersContext);
  if (!data) throw new Error('remote providers page rendered without its data');
  return data;
}

type Hooks = ProvidersPageHooks;
type Result<K extends keyof Hooks> = ReturnType<Hooks[K]>;

const IDLE_ACCESS: ModelAccessStatus = {
  state: 'idle',
  source: null,
  endpoint: null,
  accountTier: null,
};
function useNoBorrow(provider: ProviderView | null | undefined): Result<'useProviderBorrow'> {
  return {
    candidates: [],
    location: RUN_LOCATION_LOCAL,
    borrowed: null,
    borrowedCatalog: null,
    routeProviderId: provider?.id,
  };
}
const NO_GROUPS: Result<'useLocalProviderGroupsState'> = {
  groups: {},
  ready: true,
  failed: false,
  loading: false,
};
const NO_SHARED_TASK_CATALOGUES: Result<'useSharedTaskCatalogues'> = {
  taskShareProviderCatalogues: new Map(),
  taskEngineShareCatalogues: new Map(),
};
const NO_TASKS: Result<'useProviderTasksInUse'> = {
  rows: [],
  summary: {
    counts: { running: 0, awaiting: 0, error: 0, idle: 0 },
    total: 0,
    truncated: false,
    status: 'idle',
    count: 0,
  },
};
const NO_ACCOUNT_GROUP: Result<'useOpenAiAccountGroup'> = {
  accounts: undefined,
  allocation: undefined,
  targets: undefined,
  readFailed: false,
  loading: false,
  refresh: noop,
};
const NO_DISABLE: Result<'useRemoteProviderDisable'> = {
  available: false,
  isDisabled: () => false,
  isHidden: () => false,
  setDisabled: unsupported,
  setHidden: unsupported,
};
const NO_OWN_REMOTE: Result<'useOwnRemoteProviderList'> = {
  entries: [],
  catalogs: new Map(),
  groups: { hidden: new Set(), groups: new Map(), memberOf: new Map() },
  ownedShares: new Map(),
  hiddenShareIds: new Set(),
  devices: [],
};
const NO_CREDIT: Result<'useModelAccessCreditUsageResult'> = {
  usage: null,
  loading: false,
  refresh: noop,
};
const NO_QUOTA: Result<'useClaudeAccountUsageResult'> = {
  usage: null,
  unlimited: false,
  loading: false,
  refresh: noop,
};
const NO_MODEL_GROUPS: Result<'useModelGroups'> = {
  config: MODEL_GROUPS_DEFAULTS,
  loaded: true,
  loadFailed: false,
};

export function useRemoteModelGroups(enabled = true, options: { includeHidden?: boolean } = {}): Result<'useModelGroups'> {
  const { modelGroups } = useRemote();
  const snapshot = useSyncExternalStore(modelGroups.subscribe, modelGroups.snapshot, modelGroups.snapshot);
  if (!enabled) return NO_MODEL_GROUPS;
  return {
    config: options.includeHidden ? snapshot.config : snapshot.visible,
    loaded: snapshot.status !== 'loading',
    loadFailed: snapshot.status === 'unavailable' || snapshot.status === 'unreadable',
  };
}

export function useRemoteReceivedShares(): ReceivedSnapshot {
  return useRemote().shares;
}

export function useRemoteProvidersDeviceId(): string {
  return useRemote().deviceId;
}

export async function resolveOnDevice(deviceId: string, request: ModelGroupResolveRequest): Promise<ModelGroupResolveResult> {
  const result = await window.electronAPI.deviceLink.invoke(deviceId, MODEL_GROUPS_IPC.RESOLVE, [request]);
  return modelGroupResolveResultFromRemote(result as ModelGroupResolveResult);
}

function deviceSubscriptionAccounts(deviceId: string): ProvidersPageApi['subscriptionAccounts'] {
  return refusing<ProvidersPageApi['subscriptionAccounts']>({
    command: async (request: { action: string; providerId?: string }) => {
      if (request.action !== 'read' || !request.providerId) return unsupported();
      const view = (await window.electronAPI.deviceLink.invoke(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [
        { action: 'read', providerId: request.providerId },
      ])) as SubscriptionPoolView | null;
      if (!view || view.providerId !== request.providerId || !Array.isArray(view.accounts))
        throw new Error('[UNAVAILABLE] accounts were not read');
      return view;
    },
    onChanged: (listener: (event: { providerId: string }) => void) =>
      window.electronAPI.deviceLink.onRemotePush?.((push, stamp) => {
        const payload = push.payload as { providerId?: unknown } | null | undefined;
        if (push.deviceId !== deviceId || push.channel !== SUBSCRIPTION_ACCOUNTS_CHANGED) return;
        if (typeof payload?.providerId !== 'string' || !isDeviceLinkRemotePushCurrent(push, stamp)) return;
        listener({ providerId: payload.providerId });
      }) ?? noop,
  });
}
const NOTHING_RESHARED: Result<'useProviderSharePendingReshares'> = [];
const NO_ENGINES: Result<'usePluginEngines'> = [];
const NO_REMOTE_ENGINES: Result<'useOwnRemotePluginEngines'> = [];

function useRemoteCodexAuth(): Result<'useCodexAuth'> {
  const data = useRemote();
  const { catalog, loginFor } = data;
  const latest = useRef(data);
  latest.current = data;
  const connected = catalog.providers.some(
    (provider) => provider.id === 'openai' && provider.connected,
  );
  const pending = loginFor === 'openai';
  const triggerLogin = useCallback(
    async (): Promise<CodexLoginOutcome> =>
      signIn(latest.current, 'openai', () => latest.current.setup.nativeLogin('codex')).then(
        (result) =>
          result.ok
            ? 'authenticated'
            : result.reason === 'login_cancelled'
              ? 'cancelled'
              : 'failed',
        () => 'failed' as const,
      ),
    [],
  );
  const cancelLogin = useCallback(async () => cancelSignIn(latest.current), []);
  return useMemo(
    () => ({
      state: pending
        ? { kind: 'login-pending' as const, mode: 'browser' as const }
        : connected
          ? { kind: 'authenticated' as const }
          : { kind: 'unauthenticated' as const },
      reconnectCredentialScope: undefined,
      recoveryCheck: 'idle' as const,
      refresh: async () => {
        await latest.current.catalog.load();
      },
      triggerLogin,
      cancelLogin,
      logout: unsupported,
    }),
    [connected, pending, triggerLogin, cancelLogin],
  );
}

function useRemoteApiKey(): Result<'useApiKey'> {
  const data = useRemote();
  const latest = useRef(data);
  latest.current = data;
  const clearKey = useCallback(async () => {
    const data = latest.current;
    try {
      const receipt = await data.catalog.send({ op: 'xd', action: 'disconnect' });
      data.setXdStatus((receipt.value as ModelAccessStatus | null) ?? IDLE_ACCESS);
      return true;
    } catch {
      await data.catalog.load();
      return false;
    }
  }, []);
  return useMemo(
    () => ({ key: '', hasSavedKey: false, canReadKey: false, isReconciling: false, clearKey }),
    [clearKey],
  );
}

function useRemoteCodexRateLimits(
  enabled: boolean,
  providerId = 'openai',
): Result<'useCodexRateLimits'> {
  const { catalog } = useRemote();
  const readable = enabled && catalog.supportedOps.includes('codex-limits');
  const [snapshot, setSnapshot] = useState<MobileCodexRateLimitsResult | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const send = useRef(catalog.send);
  send.current = catalog.send;
  const refresh = useCallback(() => {
    if (!readable) return;
    const id = ++sequence.current;
    setRefreshing(true);
    void send
      .current({ op: 'codex-limits', ...(providerId !== 'openai' ? { providerId } : {}) })
      .then(
        (receipt) => {
          const next = receipt.value as MobileCodexRateLimitsResult | null;
          if (id !== sequence.current) return;
          setFailed(false);
          if (!next || (providerId !== 'openai' && next.providerId !== providerId)) return;
          setSnapshot(next);
        },
        () => {
          if (id === sequence.current) setFailed(true);
        },
      )
      .finally(() => {
        if (id === sequence.current) setRefreshing(false);
      });
  }, [readable, providerId]);
  useEffect(() => {
    setSnapshot(null);
    setFailed(false);
    refresh();
  }, [refresh]);
  return {
    snapshot: readable ? snapshot : null,
    refresh,
    refreshing: readable && refreshing,
    failed: readable && failed,
  };
}

function useRemoteCodexRateLimitReset(
  snapshot: MobileCodexRateLimitsResult | null,
  refresh: () => void,
  providerId = 'openai',
): Result<'useCodexRateLimitReset'> {
  const { catalog } = useRemote();
  const supported = catalog.supportedOps.includes('codex-reset');
  const send = useRef(catalog.send);
  send.current = catalog.send;
  const reset = useCodexRateLimitReset(
    supported ? snapshot : null,
    refresh,
    providerId,
    async (idempotencyKey, target) =>
      (
        await send.current({
          op: 'codex-reset',
          idempotencyKey,
          ...(target && target !== 'openai' ? { providerId: target } : {}),
        })
      ).value as never,
  );
  return reset;
}

function useRemoteSubscriptionCard(provider: ProviderView | undefined) {
  const { deviceId } = useRemote();
  return useDeviceProviderSubscriptionCard(provider, deviceId);
}

export function useRemoteProviderRows(): Result<'useProviders'> {
  const { catalog } = useRemote();
  const { status, providers, providerOrder, ownerGeneration, reload } = catalog;
  return useMemo(
    () => remoteProviderRows({ status, providers, providerOrder, ownerGeneration, reload }),
    [status, providers, providerOrder, ownerGeneration, reload],
  );
}

function useRemotePendingShareRequests(): Result<'useProviderSharePendingRequests'> {
  const { deviceId } = useRemote();
  const all = useProviderSharePendingRequests();
  return useMemo(
    () =>
      all
        .filter((item) => item.hostDeviceId === deviceId)
        .map((item) => without(item, 'hostDeviceId')),
    [all, deviceId],
  );
}

function useRemoteLoginPrompt(providerId: string | undefined): ReactNode {
  const { auth, loginFor, online } = useRemote();
  if (!providerId || loginFor !== providerId) return null;
  if (auth.operationItem !== CLOUD_PROVIDER_SETUP_ITEM || !(auth.prompt || auth.settling))
    return null;
  return <CloudLoginPrompt auth={auth} disabled={!online} />;
}

function useRemoteOAuthDeviceCode(providerId: string | null): Result<'useProviderOAuthDeviceCode'> {
  const data = useRemote();
  const latest = useRef(data);
  latest.current = data;
  return useMemo(
    () => ({
      deviceCode: null,
      browserUrl: null,
      clearDeviceCode: noop,
      beginOwnedLogin: () => ({
        ownerId: 'remote-providers-page',
        providerId: providerId ?? '',
        finish: noop,
      }),
      cancelOwnedLogin: () => cancelSignIn(latest.current),
    }),
    [providerId],
  );
}

const remoteHooks: ProvidersPageHooks = {
  useProviders: useRemoteProviderRows,
  useCodexAuth: useRemoteCodexAuth,
  useApiKey: useRemoteApiKey,
  useModelAccessStatus: () => useRemote().xdStatus,
  useModelGroups: useRemoteModelGroups,
  useProviderBorrow: useNoBorrow,
  useLocalProviderGroupsState: () => NO_GROUPS,
  usePluginEngines: () => NO_ENGINES,
  usePluginEnginesSettled: () => true,
  useProviderTasksInUse: () => NO_TASKS,
  useSharedTaskCatalogues: () => NO_SHARED_TASK_CATALOGUES,
  useRemoteControlEnabled: () => true,
  useCodexRateLimits: useRemoteCodexRateLimits,
  useCodexRateLimitReset: useRemoteCodexRateLimitReset,
  useProviderSubscriptionCard: useRemoteSubscriptionCard,
  useOpenAiAccountGroup: () => NO_ACCOUNT_GROUP,
  useProviderSharePendingRequests: useRemotePendingShareRequests,
  useProviderSharePendingReshares: () => NOTHING_RESHARED,
  useProviderShareReceived: () => useRemote().shares,
  useRemoteProviderDisable: () => NO_DISABLE,
  useProviderOAuthDeviceCode: useRemoteOAuthDeviceCode,
  useOwnRemoteProviderList: () => NO_OWN_REMOTE,
  useOwnRemotePluginEngines: () => NO_REMOTE_ENGINES,
  useModelAccessCreditUsageResult: () => NO_CREDIT,
  useClaudeAccountUsageResult: () => NO_QUOTA,
  useXdAssetPrimaryAction: () => null,
  useProviderLoginPrompt: useRemoteLoginPrompt,
};

async function whenIdle(data: { current: RemoteProvidersData }): Promise<void> {
  for (const until = Date.now() + 60_000; Date.now() < until; ) {
    const { auth } = data.current;
    if (!auth.requesting && !auth.busy) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('SETUP_BUSY');
}

async function signIn<T>(
  data: RemoteProvidersData,
  providerId: string,
  run: () => Promise<T>,
): Promise<T> {
  data.setLoginFor(providerId);
  try {
    return await run();
  } finally {
    data.setLoginFor(null);
    void data.catalog.load();
  }
}

function cancelSignIn(data: RemoteProvidersData): void {
  data.setup.source?.cancelLocalAccountLogin?.();
}

function setupOf(data: RemoteProvidersData): ProviderSetupSource {
  const setup = data.setup.source;
  if (!setup) throw new Error('[UNSUPPORTED] the instance runs no setup tickets');
  return setup;
}

async function disconnectOnInstance(
  latest: { current: RemoteProvidersData },
  providerId: string,
): Promise<void> {
  const find = (items: readonly ManagementItem[] | undefined) => {
    const item = items?.find(
      (entry) => entry.id === `provider:${providerId}` || entry.id === `builtin-key:${providerId}`,
    );
    const action = item?.actions.find((entry) => entry.intent === 'disconnect');
    return item && action && action.expiresAt > Date.now() + 30_000 ? { item, action } : null;
  };
  await whenIdle(latest);
  const ticket = find(latest.current.auth.items) ?? find(await latest.current.auth.load());
  if (!ticket) throw new Error('[UNSUPPORTED] the instance offers no disconnect for this provider');
  const phase = await new Promise<Phase>(
    (resolve) =>
      void latest.current.auth.run(ticket.item, ticket.action, {}, {
        confirmed: true,
        settled: resolve,
      }),
  );
  const list = await latest.current.catalog.load();
  if (phase !== 'succeeded') throw new Error(`DISCONNECT_${phase.toUpperCase()}`);
  const after = (list?.providers as ProviderView[] | undefined)?.find((provider) => provider.id === providerId);
  if (after?.connected) throw new Error('[PRECONDITION_FAILED] the instance kept the connection');
}

function byokStatusReader(
  read: () => Promise<ByokStatus>,
  shown: { current: { online: boolean; active: boolean } },
): () => Promise<ByokStatus> {
  let last: { at: number; status: ByokStatus } | null = null;
  let reading: Promise<ByokStatus> | null = null;
  return () => {
    if (reading) return reading;
    const { online, active } = shown.current;
    const pending = !last || last.status.providers.some((item) => item.state === 'pending');
    const due = !last || Date.now() - last.at >= (pending ? 5_000 : 15_000);
    if (!online || !active || !isForeground() || !due)
      return last ? Promise.resolve(last.status) : Promise.reject(new Error('[UNAVAILABLE] not read yet'));
    reading = read()
      .then((status) => {
        last = { at: Date.now(), status };
        return status;
      })
      .finally(() => {
        reading = null;
      });
    return reading;
  };
}

function remoteApi(latest: { current: RemoteProvidersData }): ProvidersPageSourceApi {
  const send = async (request: CloudProviderWrite, scope?: { ownerGeneration?: number | null }) => {
    const { catalog } = latest.current;
    if (
      scope?.ownerGeneration !== undefined &&
      scope.ownerGeneration !== null &&
      scope.ownerGeneration !== catalog.ownerGeneration
    ) {
      void catalog.load();
      throw new Error('[OWNER_CHANGED] the instance list changed; refresh');
    }
    try {
      return (await catalog.send(request)).value;
    } catch (error) {
      void catalog.load();
      throw error;
    }
  };
  const read = async (request: CloudProviderWrite) =>
    (await latest.current.catalog.send(request)).value;
  const accountUsage: AccountUsageReader = async ({ providerId, forceRefresh }) =>
    (await read({ op: 'account-usage', providerId, forceRefresh })) as Awaited<
      ReturnType<AccountUsageReader>
    >;
  const byok = async (action: 'status' | 'retry') =>
    (await (action === 'status' ? read : send)({ op: 'byok', action })) as ByokStatus;
  const xd = async (action: 'retry' | 'rotate') => {
    const status = (await send({ op: 'xd', action })) as ModelAccessStatus;
    latest.current.setXdStatus(status);
    return status;
  };
  const disconnect = (providerId: string) => disconnectOnInstance(latest, providerId);
  const deleteCustom = async (
    providerId: string,
    scope?: { ownerGeneration?: number | null },
  ): Promise<CustomProviderUpdateResult> => {
    const result = (await send(
      { op: 'custom-delete', providerId: storedCustomProviderId(providerId) },
      scope,
    )) as CustomProviderUpdateResult | undefined;
    if (result && result.ok === false)
      throw new Error('[PRECONDITION_FAILED] the instance has running tasks using it');
    return result ?? { ok: true };
  };
  type UpdateArgs = Parameters<ProvidersPageSourceApi['customProviders']['update']>;
  const updateCustom = async (...[config, keys, options]: UpdateArgs) => {
    const { source, codexImageGenerationRestartPolicy, ...local } = options ?? {};
    if (Object.keys(keys ?? {}).length || Object.values(local).some((value) => value !== undefined))
      return unsupported();
    return (await send({
      op: 'custom-update',
      config: { ...config, id: storedCustomProviderId(config.id) } as never,
      ...(source || codexImageGenerationRestartPolicy
        ? { options: { ...(source ? { source } : {}), ...(codexImageGenerationRestartPolicy ? { codexImageGenerationRestartPolicy } : {}) } }
        : {}),
    })) as Awaited<ReturnType<ProvidersPageSourceApi['customProviders']['update']>>;
  };

  const maker = refusing<Maker>({
    auth: refusing<Maker['auth']>({
      logout: async () => disconnect('openai'),
    }),
    listProviders: async () => {
      const { catalog } = latest.current;
      if (catalog.ownerGeneration === null) throw new Error('[UNAVAILABLE] the list is not read');
      return {
        dataOwnerId: null,
        ownerGeneration: catalog.ownerGeneration,
        providers: catalog.providers,
        providerOrder: catalog.providerOrder,
      };
    },
    listProviderPresets: () => read({ op: 'presets' }),
    setProviderPresentation: async (input: Parameters<Maker['setProviderPresentation']>[0]) => {
      const { providerId, action, name } = input;
      if (!providerId) return unsupported();
      const rename = action === 'rename' || (action === 'appearance' && input.icon === undefined);
      if (rename && name)
        return void (await send({ op: 'presentation', providerId, action: 'rename', name }, input));
      if (action === 'remove' || action === 'restore')
        return void (await send({ op: 'presentation', providerId, action }, input));
      return unsupported();
    },
    setProviderOrder: async (_owner: string | null, ownerGeneration: number, providerIds: string[]) =>
      void (await send({ op: 'order', providerIds }, { ownerGeneration })),
    setProviderRemoteAccess: async ({ providerId, enabled }: { providerId: string; enabled: boolean }) =>
      void (await send({ op: 'remote-access', providerId, enabled })),
    setModelDisable: async (input: Parameters<Maker['setModelDisable']>[0]) => {
      if (input.kind === 'provider-hidden') return unsupported();
      return void (await send({ op: 'model-disable', ...input }));
    },
    refreshBuiltinProviderModels: async (providerId: string) =>
      void (await send({ op: 'refresh', providerId })),
    rediscoverModels: async (providerId: string) =>
      (await send({ op: 'rediscover', providerId })) as Awaited<ReturnType<Maker['rediscoverModels']>>,
    requestProviderModelsAutoRefresh: async () => undefined,
    scanLocalCli: () => read({ op: 'cli-scan' }),
    claudeOAuthLogin: () =>
      signIn(latest.current, 'anthropic', () => latest.current.setup.nativeLogin('claude')),
    claudeOAuthCancel: async () => cancelSignIn(latest.current),
    claudeOAuthLogout: async () => disconnect('anthropic'),
    xaiOAuthLogin: (method?: 'browser' | 'device') =>
      signIn(latest.current, 'xai', () => latest.current.setup.nativeLogin('xai', method)),
    xaiOAuthCancel: async () => cancelSignIn(latest.current),
    xaiOAuthLogout: async () => disconnect('xai'),
    providerOAuthLogin: (providerId: string, options?: { method?: 'browser' | 'device' }) =>
      signIn(latest.current, providerId, () =>
        setupOf(latest.current).providerOAuthLogin(
          providerId,
          options?.method ? { method: options.method } : undefined,
        ),
      ),
    providerOAuthCancel: async () => {
      cancelSignIn(latest.current);
      return { ok: true as const };
    },
    providerOAuthLogout: async (providerId: string) => disconnect(providerId),
    disconnectCustomProvider: async (providerId: string) => disconnect(providerId),
  });

  return refusing<ProvidersPageSourceApi>({
    maker,
    modelAccess: refusing<ProvidersPageApi['modelAccess']>({
      getByokStatus: byokStatusReader(() => byok('status'), latest),
      retryByok: () => byok('retry'),
      retry: () => xd('retry'),
      rotate: () => xd('rotate'),
    }),
    modelGroups: refusing<ProvidersPageApi['modelGroups']>({
      resolve: (request: ModelGroupResolveRequest) => resolveOnDevice(latest.current.deviceId, request),
    }),
    subscriptionAccounts: deviceSubscriptionAccounts(latest.current.deviceId),
    providerGroup: refusing(),
    builtinApiKeyStore: async (providerId: string, apiKey: string) => {
      await setupOf(latest.current).builtinApiKeyStore(providerId, apiKey);
      void latest.current.catalog.load();
      return { success: true };
    },
    builtinApiKeyRemove: async (providerId: string) => {
      if (providerId === 'openai-images') return { success: true };
      await disconnect(providerId);
      return { success: true };
    },
    openExternal: (url: string) => localProvidersPageApi.openExternal(url),
    openPath: unsupported,
    openChatGPTApp: unsupported,
    customProviders: {
      update: updateCustom,
      delete: async (providerId: string, scope?: { ownerGeneration?: number | null }) =>
        deleteCustom(providerId, scope),
      readKey: () => {
        throw new Error('[UNSUPPORTED] keys stay on the instance');
      },
      fetchModelsForRefresh: unsupported,
    },
    resetModelVisibilities: async (
      providerId: string,
      targets: Parameters<ModelSettingsSource['resetModelVisibilities']>[1],
    ) => latest.current.catalog.source?.resetModelVisibilities(providerId, targets) ?? false,
    accountUsage,
    readProvider: async (providerId: string) => setupOf(latest.current).readProvider(providerId),
  });
}

function remoteShareSource(
  latest: { current: RemoteProvidersData },
  received: ReceivedSnapshot,
  shareActions: readonly CloudProviderShareAction[],
): ProviderShareSource {
  return {
    received,
    readOnly: true,
    allows: (action) => shareActions.includes(action),
    command: (async (command: ShareCommand) => {
      if (command.action === 'received' || !shareActions.includes(command.action))
        throw new Error('[UNSUPPORTED] not available for another device');
      const value = (await latest.current.catalog.send({ op: 'share', command })).value;
      if (command.action === 'leave') latest.current.reloadShares();
      return value;
    }) as ProviderShareSource['command'],
  };
}

function useRemoteShares(catalog: Catalog, deviceId: string) {
  const [shares, setShares] = useState<ReceivedSnapshot>({ received: [], loaded: false });
  const [revision, setRevision] = useState(0);
  const readable = catalog.status === 'ready' && catalog.supportedOps.includes('share');
  const send = useRef(catalog.send);
  send.current = catalog.send;
  useEffect(() => {
    if (!readable) return;
    let cancelled = false;
    void send
      .current({ op: 'share', command: { action: 'received' } })
      .then((receipt) => {
        if (!cancelled && Array.isArray(receipt.value))
          setShares({ received: receipt.value as ReceivedSnapshot['received'], loaded: true });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [readable, deviceId, revision]);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  return { shares, reload };
}

function useRemoteXdStatus(catalog: Catalog, deviceId: string) {
  const [status, setStatus] = useState<ModelAccessStatus>(IDLE_ACCESS);
  const readable = catalog.status === 'ready' && catalog.supportedOps.includes('xd');
  const send = useRef(catalog.send);
  send.current = catalog.send;
  useEffect(() => {
    if (!readable) return;
    let cancelled = false;
    void send
      .current({ op: 'xd', action: 'status' })
      .then((receipt) => {
        if (!cancelled && receipt.value) setStatus(receipt.value as ModelAccessStatus);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [readable, deviceId, catalog.providers]);
  return [status, setStatus] as const;
}

function without<T extends object, K extends keyof T>(value: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

export function remoteModelSettings(
  source: ModelSettingsSource | null,
  supportedOps: readonly string[],
): ModelSettingsSource | null {
  if (!source) return null;
  if (supportedOps.includes('model-call')) return source;
  const maker = without(source.maker, 'getModelImageInputOverride', 'setModelImageInputOverride');
  return {
    ...source,
    maker: {
      ...maker,
      getModelContextLimit: unsupported,
      setModelContextLimit: unsupported,
      resetModelContextLimit: unsupported,
      setModelCompaction: unsupported,
      getModelPriceOverride: unsupported,
      setModelPriceOverride: unsupported,
      resetModelPriceOverride: unsupported,
    },
  };
}

function RemoteDeviceCredit() {
  const { deviceId, online } = useRemote();
  return <CloudXdQuota deviceId={deviceId} online={online} />;
}

export function useRemoteProvidersPageSource({
  deviceId,
  deviceName,
  online,
  active,
  catalog,
  auth,
  setup,
  modelGroups,
  smartRouting,
}: {
  deviceId: string;
  deviceName: string;
  online: boolean;
  active: boolean;
  catalog: Catalog;
  auth: Auth;
  setup: Setup;
  modelGroups: RemoteModelGroupsStore;
  smartRouting: boolean;
}) {
  const { shares, reload: reloadShares } = useRemoteShares(catalog, deviceId);
  const [xdStatus, setXdStatus] = useRemoteXdStatus(catalog, deviceId);
  const [loginFor, setLoginFor] = useState<string | null>(null);
  const data = useMemo<RemoteProvidersData>(
    () => ({
      deviceId,
      online,
      active,
      catalog,
      shares,
      reloadShares,
      auth,
      setup,
      xdStatus,
      setXdStatus,
      loginFor,
      setLoginFor,
      modelGroups,
    }),
    [deviceId, online, active, catalog, shares, reloadShares, auth, setup, xdStatus, setXdStatus, loginFor, modelGroups],
  );
  const latest = useRef(data);
  latest.current = data;
  const supportedKey = catalog.supportedOps.join(',');
  const shareKey = catalog.shareActions.join(',');
  const source = useMemo<ProvidersPageSource>(
    () => ({
      target: { kind: 'remote', deviceId, deviceName },
      api: remoteApi(latest),
      hooks: remoteHooks,
      can: remoteProvidersPageCan(
        supportedKey ? supportedKey.split(',') : [],
        shareKey ? shareKey.split(',') : [],
        smartRouting,
      ),
      DeviceCredit: RemoteDeviceCredit,
    }),
    [deviceId, deviceName, supportedKey, shareKey, smartRouting],
  );
  const modelSettings = useMemo(
    () => remoteModelSettings(catalog.source, supportedKey.split(',')),
    [catalog.source, supportedKey],
  );
  const shareSource = useMemo(
    () =>
      supportedKey.split(',').includes('share')
        ? remoteShareSource(
            latest,
            shares,
            (shareKey ? shareKey.split(',') : []) as CloudProviderShareAction[],
          )
        : null,
    [supportedKey, shareKey, shares],
  );
  return { source, data, modelSettings, shareSource };
}

export function RemoteProvidersDataProvider({
  data,
  children,
}: {
  data: RemoteProvidersData;
  children: ReactNode;
}) {
  return <RemoteProvidersContext.Provider value={data}>{children}</RemoteProvidersContext.Provider>;
}
