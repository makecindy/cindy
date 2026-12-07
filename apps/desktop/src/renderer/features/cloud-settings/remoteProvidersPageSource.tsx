import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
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
import type { CodexLoginOutcome } from '@/hooks/useCodexAuth';
import type { ByokStatus, ModelAccessStatus } from '../../../shared/modelAccess';
import { MODEL_GROUPS_DEFAULTS } from '../../../shared/modelGroups';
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

type Catalog = ReturnType<typeof useCloudProviderCatalog>;
type Auth = ReturnType<typeof useCloudAuthorization>;
type Setup = ReturnType<typeof useCloudProviderSetup>;
type ShareCommand = Extract<CloudProviderSettingsRequest, { op: 'share' }>['command'];
type AccountUsageReader = NonNullable<ProvidersPageSourceApi['accountUsage']>;
type Maker = ProvidersPageApi['maker'];
type Phase = Extract<ManagementResult, { kind: 'operation' }>['phase'];

/**
 * Reads the page needs from the instance beyond its list, and the share's usage. An instance
 * missing any of them keeps the previous providers page, so an older computer looks as it did.
 */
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

/**
 * The operations behind each part the page shows for the instance. A part shows only when the
 * instance runs all of them; parts not listed are this computer's alone. Credentials and sign-ins
 * run on the instance's setup tickets (`setup-stage`), never in a channel request.
 */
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
  // The panel saves effort and protocol edits besides its own calls.
  modelPanel: ['model-call', 'effort', 'model-edit'],
  // Read over the instance's own usage call, as the previous page did.
  deviceCredit: [],
};

export function remoteProvidersPageCan(
  supportedOps: readonly string[],
  shareActions: readonly string[] = [],
) {
  const supported = new Set(supportedOps);
  return (feature: ProvidersPageFeature): boolean => {
    // Joining by link is a guest action the instance would have to list; none does today.
    if (feature === 'shareJoin') return shareActions.includes('join');
    const ops = FEATURE_OPS[feature];
    return ops !== undefined && ops.every((op) => supported.has(op));
  };
}

/** The instance's list in the shape of this computer's provider snapshot. */
export function remoteProviderRows(
  catalog: Pick<Catalog, 'status' | 'providers' | 'providerOrder' | 'ownerGeneration' | 'reload'>,
) {
  return {
    providers: catalog.providers,
    providerOrder: catalog.providerOrder,
    disabledProviders: undefined,
    hiddenProviders: undefined,
    // Writes carry it and the instance refuses them once its settings owner changed.
    ownerGeneration: catalog.ownerGeneration,
    loading: catalog.status === 'loading',
    error: null,
    loadFailed: catalog.status === 'unavailable',
    // A change's own reread already shows its result; the page's reread after it joins that one.
    refetch: async () => {
      await catalog.reload();
      return true;
    },
  };
}

const unsupported = () =>
  Promise.reject(new Error('[UNSUPPORTED] not available for another device'));
const noop = () => undefined;

/**
 * Calls the page makes that the instance does not answer: they reject, and every subscription is
 * a no-op, so nothing reaches this computer.
 */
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
  /** The page's section is the one shown. */
  active: boolean;
  catalog: Catalog;
  shares: ReceivedSnapshot;
  reloadShares: () => void;
  auth: Auth;
  setup: Setup;
  xdStatus: ModelAccessStatus;
  setXdStatus: (status: ModelAccessStatus) => void;
  /** The provider whose sign-in runs on the instance's setup ticket. */
  loginFor: string | null;
  setLoginFor: (providerId: string | null) => void;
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
/** Models run where the instance runs them. */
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
const NOTHING_RESHARED: Result<'useProviderSharePendingReshares'> = [];
const NO_ENGINES: Result<'usePluginEngines'> = [];
const NO_REMOTE_ENGINES: Result<'useOwnRemotePluginEngines'> = [];

/** The instance's Codex sign-in: connected per its list, signing in while its ticket runs. */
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

/** Cindy AI's key stays on the instance; only removing it is offered. */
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

/** The instance's Codex limits, read like the local panel's (no push updates). */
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

/** Resetting runs on the instance, with this computer's confirmation and feedback. */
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

function useRemoteProviderRows(): Result<'useProviders'> {
  const { catalog } = useRemote();
  const { status, providers, providerOrder, ownerGeneration, reload } = catalog;
  return useMemo(
    () => remoteProviderRows({ status, providers, providerOrder, ownerGeneration, reload }),
    [status, providers, providerOrder, ownerGeneration, reload],
  );
}

/** Requests to join the instance's shares: this computer hears them for the devices it manages. */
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

/** A sign-in on the instance's setup ticket asks here for what it needs (device code, link, code). */
function useRemoteLoginPrompt(providerId: string | undefined): ReactNode {
  const { auth, loginFor, online } = useRemote();
  if (!providerId || loginFor !== providerId) return null;
  if (auth.operationItem !== CLOUD_PROVIDER_SETUP_ITEM || !(auth.prompt || auth.settling))
    return null;
  return <CloudLoginPrompt auth={auth} disabled={!online} />;
}

/** A provider sign-in owned by this page; the instance's ticket carries it, not this computer. */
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

/**
 * The page's subscriptions on the instance. Parts that are this computer's alone answer as empty:
 * the page hides them through the source's capabilities.
 */
const remoteHooks: ProvidersPageHooks = {
  useProviders: useRemoteProviderRows,
  useCodexAuth: useRemoteCodexAuth,
  useApiKey: useRemoteApiKey,
  useModelAccessStatus: () => useRemote().xdStatus,
  useModelGroups: () => NO_MODEL_GROUPS,
  useProviderBorrow: useNoBorrow,
  useLocalProviderGroupsState: () => NO_GROUPS,
  usePluginEngines: () => NO_ENGINES,
  usePluginEnginesSettled: () => true,
  // Tasks run on the instance; this computer does not see which use a provider.
  useProviderTasksInUse: () => NO_TASKS,
  // The instance always accepts its owner's remote control.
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

/** Waits until the instance runs no ticket operation: it refuses an overlapping one. */
async function whenIdle(data: { current: RemoteProvidersData }): Promise<void> {
  for (const until = Date.now() + 60_000; Date.now() < until; ) {
    const { auth } = data.current;
    if (!auth.requesting && !auth.busy) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('SETUP_BUSY');
}

/** One sign-in at a time, shown on the provider it is for. */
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

/**
 * Disconnects a provider on the instance through its management ticket, as the previous page
 * did. The page asked already, so the ticket runs confirmed; the instance's list must show it
 * disconnected afterwards (a change that waits for its running tasks leaves it connected).
 */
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
  // The page's own copy updates on its next render; the reread list is checked right away.
  const list = await latest.current.catalog.load();
  if (phase !== 'succeeded') throw new Error(`DISCONNECT_${phase.toUpperCase()}`);
  const after = (list?.providers as ProviderView[] | undefined)?.find((provider) => provider.id === providerId);
  if (after?.connected) throw new Error('[PRECONDITION_FAILED] the instance kept the connection');
}

/** The page's calls against the instance: the provider settings channel and setup tickets. */
/**
 * The instance's BYOK status at the previous remote page's pace (engineering-conventions §8).
 * The page asks every 5 s, the pace of this computer's own IPC. The instance is asked only while
 * the page is online, its section is shown and its window is in front of the user, and then at
 * most every 5 s while a connection is pending and every 15 s once none is; one read at a time.
 * Any other call answers with the last status read (or fails before the first one), so a page
 * coming back to the front reads again on its next ask once the interval has passed.
 */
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
  /** One write: refused once the instance's settings owner changed; a refused one rereads. */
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
  /** A removal that waits for the instance's running Codex tasks cannot interrupt them from here. */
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
  /**
   * A secret-free save of the stored connection. Keys go through the setup source's ticket, and
   * the instance takes only the restart choice: other save options stay on this computer.
   */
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
        // The instance's owner is not this computer's; writes are checked by generation.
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
      // The instance renames, removes and restores; an icon or its own name back are not offered.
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
      // Hiding from the picker is a preference of the computer showing the picker.
      if (input.kind === 'provider-hidden') return unsupported();
      return void (await send({ op: 'model-disable', ...input }));
    },
    refreshBuiltinProviderModels: async (providerId: string) =>
      void (await send({ op: 'refresh', providerId })),
    rediscoverModels: async (providerId: string) =>
      (await send({ op: 'rediscover', providerId })) as Awaited<ReturnType<Maker['rediscoverModels']>>,
    // The instance refreshes its catalogs on its own schedule.
    requestProviderModelsAutoRefresh: async () => undefined,
    scanLocalCli: () => read({ op: 'cli-scan' }),
    // Sign-ins and keys: the instance's setup tickets.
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
    modelGroups: refusing(),
    subscriptionAccounts: refusing(),
    providerGroup: refusing(),
    // The key travels in the setup ticket and is stored on the instance.
    builtinApiKeyStore: async (providerId: string, apiKey: string) => {
      await setupOf(latest.current).builtinApiKeyStore(providerId, apiKey);
      void latest.current.catalog.load();
      return { success: true };
    },
    builtinApiKeyRemove: async (providerId: string) => {
      // Removing OpenAI also revokes its image key on the instance (its presentation write).
      if (providerId === 'openai-images') return { success: true };
      await disconnect(providerId);
      return { success: true };
    },
    // Links open on the computer showing the page.
    openExternal: (url: string) => localProvidersPageApi.openExternal(url),
    openPath: unsupported,
    openChatGPTApp: unsupported,
    customProviders: {
      update: updateCustom,
      delete: async (providerId: string, scope?: { ownerGeneration?: number | null }) =>
        deleteCustom(providerId, scope),
      // Keys never cross to this computer.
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

/** The instance's received shares: their trust and leaving run there when it lists them. */
function remoteShareSource(
  latest: { current: RemoteProvidersData },
  received: ReceivedSnapshot,
  shareActions: readonly CloudProviderShareAction[],
): ProviderShareSource {
  return {
    received,
    // The note on a share is this computer's; the instance's guest changes follow `allows`.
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

/** The instance's received shares, read once its list is ready and again after leaving one. */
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

/** Cindy AI's credential state on the instance, read again whenever its list changes. */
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

/** The instance's model settings, with the model panel only when the instance runs its calls. */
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

/** Cindy AI's quota on the instance, as the previous page showed it. */
function RemoteDeviceCredit() {
  const { deviceId, online } = useRemote();
  return <CloudXdQuota deviceId={deviceId} online={online} />;
}

/**
 * Another device's providers through this computer's page. The page is keyed by its device, so
 * the source and its hooks stay the same for the page's lifetime; calls read the latest state.
 */
export function useRemoteProvidersPageSource({
  deviceId,
  deviceName,
  online,
  active,
  catalog,
  auth,
  setup,
}: {
  deviceId: string;
  deviceName: string;
  online: boolean;
  active: boolean;
  catalog: Catalog;
  auth: Auth;
  setup: Setup;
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
    }),
    [deviceId, online, active, catalog, shares, reloadShares, auth, setup, xdStatus, setXdStatus, loginFor],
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
      ),
      DeviceCredit: RemoteDeviceCredit,
    }),
    [deviceId, deviceName, supportedKey, shareKey],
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
