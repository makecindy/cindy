import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ProviderView } from '@cindy/model-providers';
import type { MobileCodexRateLimitsResult } from '@cindy/maker-shared/device-link-contract';

import type { ModelSettingsSource } from '@/components/settings/modelSettingsSource';
import { localProvidersPageApi, type ProvidersPageApi } from '@/components/settings/providersPageApi';
import type {
  ProvidersPageFeature,
  ProvidersPageHooks,
  ProvidersPageSource,
  ProvidersPageSourceApi,
} from '@/components/settings/providersPageSource';
import { useDeviceProviderSubscriptionCard } from '@/components/settings/useProviderSubscriptionCard';
import type { ProviderShareSource } from '@/features/provider-share/providerShareSource';
import type { ReceivedSnapshot } from '@/features/provider-share/providerShareStore';
import type { ByokStatus, ModelAccessStatus } from '../../../shared/modelAccess';
import { MODEL_GROUPS_DEFAULTS } from '../../../shared/modelGroups';
import type {
  CloudProviderSettingsOp,
  CloudProviderSettingsRequest,
} from '../../../shared/cloudProviderSettings';
import type { useCloudProviderCatalog } from './cloudProviderCatalog';
import { isForeground } from './foreground';

type Catalog = ReturnType<typeof useCloudProviderCatalog>;
type ShareCommand = Extract<CloudProviderSettingsRequest, { op: 'share' }>['command'];
type AccountUsageReader = NonNullable<ProvidersPageSourceApi['accountUsage']>;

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

/** The parts this read-only page shows, each only when the instance answers its read. */
const READ_FEATURES: Partial<Record<ProvidersPageFeature, CloudProviderSettingsOp>> = {
  byok: 'byok',
  codexLimits: 'codex-limits',
  accountUsage: 'account-usage',
  shareReceived: 'share',
};

/** Everything else is either this computer's alone or a change, which this page does not make yet. */
export function remoteProvidersPageCan(supportedOps: readonly string[]) {
  const supported = new Set(supportedOps);
  return (feature: ProvidersPageFeature): boolean => {
    const op = READ_FEATURES[feature];
    return op !== undefined && supported.has(op);
  };
}

/** The instance's list in the shape of this computer's provider snapshot. */
export function remoteProviderRows(catalog: Pick<Catalog, 'status' | 'providers' | 'providerOrder' | 'load'>) {
  return {
    providers: catalog.providers,
    providerOrder: catalog.providerOrder,
    disabledProviders: undefined,
    hiddenProviders: undefined,
    // Only the page's writes use it, and this page makes none.
    ownerGeneration: null,
    loading: catalog.status === 'loading',
    error: null,
    loadFailed: catalog.status === 'unavailable',
    refetch: async () => {
      await catalog.load();
      return true;
    },
  };
}

const unsupported = () => Promise.reject(new Error('[UNSUPPORTED] read-only providers page of another device'));
const noop = () => undefined;

/**
 * Calls the page makes that this read-only source does not answer: every write rejects and
 * every subscription is a no-op, so nothing reaches this computer or changes the instance.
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

interface RemoteProvidersData {
  deviceId: string;
  catalog: Catalog;
  shares: ReceivedSnapshot;
}

const RemoteProvidersContext = createContext<RemoteProvidersData | null>(null);

function useRemote(): RemoteProvidersData {
  const data = useContext(RemoteProvidersContext);
  if (!data) throw new Error('remote providers page rendered without its data');
  return data;
}

const IDLE_ACCESS: ModelAccessStatus = { state: 'idle', source: null, endpoint: null, accountTier: null };
const NOTHING: never[] = [];
const NO_BORROW = { candidates: [], location: null, borrowed: null, borrowedCatalog: null };
const NO_GROUPS = { groups: {}, ready: true, failed: false, loading: false };
const NO_TASKS = {
  rows: [],
  summary: { counts: { running: 0, awaiting: 0, error: 0, idle: 0 }, total: 0, truncated: false, status: 'idle', count: 0 },
};
const NO_ACCOUNT_GROUP = { accounts: undefined, allocation: undefined, targets: undefined, readFailed: false, loading: false, refresh: noop };
const NO_DISABLE = { available: false, isDisabled: () => false, isHidden: () => false, setDisabled: unsupported, setHidden: unsupported };
const NO_DEVICE_CODE = { deviceCode: null, browserUrl: null, clearDeviceCode: noop, beginOwnedLogin: unsupported, cancelOwnedLogin: unsupported };
const NO_OWN_REMOTE = {
  entries: [],
  catalogs: new Map(),
  groups: { hidden: new Set(), groups: new Map(), memberOf: new Map() },
  ownedShares: new Map(),
  hiddenShareIds: new Set(),
  devices: [],
};
const NO_CREDIT = { usage: null, loading: false, refresh: noop };
const NO_QUOTA = { usage: null, unlimited: false, loading: false, refresh: noop };
const NO_KEY = { key: '', hasSavedKey: false, canReadKey: false, isReconciling: false, clearKey: async () => false };
const NO_RESET = { busy: false, canReset: false, canRetry: false, reset: unsupported };
const NO_MODEL_GROUPS = { config: MODEL_GROUPS_DEFAULTS, loaded: true, loadFailed: false };

/** The instance's Codex sign-in, as far as its list tells: connected or not. */
function useRemoteCodexAuth() {
  const { catalog } = useRemote();
  const connected = catalog.providers.some((provider) => provider.id === 'openai' && provider.connected);
  return useMemo(
    () => ({
      state: connected ? { kind: 'authenticated' as const } : { kind: 'unauthenticated' as const },
      reconnectCredentialScope: undefined,
      recoveryCheck: 'idle' as const,
      refresh: async () => undefined,
      triggerLogin: async () => 'blocked' as const,
      cancelLogin: async () => undefined,
      logout: unsupported,
    }),
    [connected],
  );
}

/** Cindy AI's credential state on the instance, read again whenever its list changes. */
function useRemoteModelAccessStatus(): ModelAccessStatus {
  const { catalog, deviceId } = useRemote();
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
  return status;
}

/** The instance's Codex limits, read like the local panel's (no push updates). */
function useRemoteCodexRateLimits(enabled: boolean, providerId = 'openai') {
  const { catalog } = useRemote();
  const readable = enabled && catalog.supportedOps.includes('codex-limits');
  const [snapshot, setSnapshot] = useState<MobileCodexRateLimitsResult | null>(null);
  const sequence = useRef(0);
  const send = useRef(catalog.send);
  send.current = catalog.send;
  const refresh = useCallback(() => {
    if (!readable) return;
    const id = ++sequence.current;
    void send
      .current({ op: 'codex-limits', ...(providerId !== 'openai' ? { providerId } : {}) })
      .then((receipt) => {
        const next = receipt.value as MobileCodexRateLimitsResult | null;
        if (id !== sequence.current || !next) return;
        if (providerId !== 'openai' && next.providerId !== providerId) return;
        setSnapshot(next);
      })
      .catch(() => undefined);
  }, [readable, providerId]);
  useEffect(() => {
    setSnapshot(null);
    refresh();
  }, [refresh]);
  return { snapshot: readable ? snapshot : null, refresh };
}

function useRemoteSubscriptionCard(provider: ProviderView | undefined) {
  const { deviceId } = useRemote();
  return useDeviceProviderSubscriptionCard(provider, deviceId);
}

function useRemoteProviderRows() {
  const { catalog } = useRemote();
  const { status, providers, providerOrder, load } = catalog;
  return useMemo(
    () => remoteProviderRows({ status, providers, providerOrder, load }),
    [status, providers, providerOrder, load],
  );
}

/**
 * The page's subscriptions on the instance. Parts that are this computer's alone, or changes,
 * answer as empty: the page hides them through the source's capabilities.
 */
const remoteHooks = {
  useProviders: useRemoteProviderRows,
  useCodexAuth: useRemoteCodexAuth,
  useApiKey: () => NO_KEY,
  useModelAccessStatus: useRemoteModelAccessStatus,
  useModelGroups: () => NO_MODEL_GROUPS,
  useProviderBorrow: () => NO_BORROW,
  useLocalProviderGroupsState: () => NO_GROUPS,
  usePluginEngines: () => NOTHING,
  usePluginEnginesSettled: () => true,
  useProviderTasksInUse: () => NO_TASKS,
  useRemoteControlEnabled: () => false,
  useCodexRateLimits: useRemoteCodexRateLimits,
  // Resetting is a change; the limits stay visible.
  useCodexRateLimitReset: () => NO_RESET,
  useProviderSubscriptionCard: useRemoteSubscriptionCard,
  useOpenAiAccountGroup: () => NO_ACCOUNT_GROUP,
  // Requests to join the account's own shares are answered where those shares are managed.
  useProviderSharePendingRequests: () => NOTHING,
  useProviderSharePendingReshares: () => NOTHING,
  useProviderShareReceived: () => useRemote().shares,
  useRemoteProviderDisable: () => NO_DISABLE,
  useProviderOAuthDeviceCode: () => NO_DEVICE_CODE,
  useOwnRemoteProviderList: () => NO_OWN_REMOTE,
  useOwnRemotePluginEngines: () => NOTHING,
  useModelAccessCreditUsageResult: () => NO_CREDIT,
  useClaudeAccountUsageResult: () => NO_QUOTA,
  useXdAssetPrimaryAction: () => null,
} as unknown as ProvidersPageHooks;

/** Whether the page is on screen: its instance online and its section the one shown. */
export interface RemotePageShown {
  online: boolean;
  active: boolean;
}

/**
 * The instance's BYOK status at the previous remote page's pace (engineering-conventions §8).
 * The page asks every 5 s, the pace of this computer's own IPC. The instance is asked only while
 * the page is online, its section is shown and its window is in front of the user, and then at
 * most every 5 s while a connection is pending and every 15 s once none is; one read at a time.
 * Any other call answers with the last status read (or fails before the first one), so a page
 * coming back to the front reads again on its next ask once the interval has passed.
 */
function byokStatusReader(
  send: () => Promise<unknown>,
  shown: { current: RemotePageShown },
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
    reading = send()
      .then((value) => {
        const status = value as ByokStatus;
        last = { at: Date.now(), status };
        return status;
      })
      .finally(() => {
        reading = null;
      });
    return reading;
  };
}

/** The page's calls against the instance: its reads over the provider settings channel, no writes. */
function remoteApi(catalog: { current: Catalog }, shown: { current: RemotePageShown }): ProvidersPageSourceApi {
  const send = (request: Parameters<Catalog['send']>[0]) =>
    catalog.current.send(request).then((receipt) => receipt.value);
  const accountUsage: AccountUsageReader = async ({ providerId, forceRefresh }) =>
    (await send({ op: 'account-usage', providerId, forceRefresh })) as Awaited<ReturnType<AccountUsageReader>>;
  return refusing<ProvidersPageSourceApi>({
    maker: refusing<ProvidersPageApi['maker']>({
      auth: refusing(),
      listProviderPresets: () => send({ op: 'presets' }),
    }),
    modelAccess: refusing<ProvidersPageApi['modelAccess']>({
      getByokStatus: byokStatusReader(() => send({ op: 'byok', action: 'status' }), shown),
    }),
    modelGroups: refusing(),
    subscriptionAccounts: refusing(),
    providerGroup: refusing(),
    builtinApiKeyStore: unsupported,
    builtinApiKeyRemove: unsupported,
    // Links open on the computer showing the page.
    openExternal: (url: string) => localProvidersPageApi.openExternal(url),
    openPath: unsupported,
    openChatGPTApp: unsupported,
    customProviders: {
      update: unsupported,
      delete: unsupported,
      // Keys never cross to this computer.
      readKey: () => {
        throw new Error('[UNSUPPORTED] keys stay on the instance');
      },
      fetchModelsForRefresh: unsupported,
    },
    resetModelVisibilities: unsupported,
    accountUsage,
  });
}

/** The instance's model settings for display: what is offered and its values, without changing them. */
export function readOnlyModelSettings(source: ModelSettingsSource | null): ModelSettingsSource | null {
  if (!source) return null;
  return {
    ...source,
    setModelVisibilities: async () => false,
    resetModelVisibilities: async () => false,
    setModelDisable: unsupported,
    setEffort: noop,
    editModel: async () => false,
    maker: {
      ...source.maker,
      setModelContextLimit: unsupported,
      resetModelContextLimit: unsupported,
      setModelCompaction: unsupported,
      setModelPriceOverride: unsupported,
      resetModelPriceOverride: unsupported,
      ...(source.maker.setModelImageInputOverride ? { setModelImageInputOverride: unsupported } : {}),
    },
  } as ModelSettingsSource;
}

/** The instance's received shares for display: reading their trust and usage only. */
function readOnlyShareSource(catalog: { current: Catalog }, received: ReceivedSnapshot): ProviderShareSource {
  return {
    received,
    readOnly: true,
    command: (async (command: ShareCommand) => {
      if (command.action !== 'get-credential-consent' && command.action !== 'insights')
        throw new Error('[UNSUPPORTED] read-only providers page of another device');
      return (await catalog.current.send({ op: 'share', command })).value;
    }) as ProviderShareSource['command'],
  };
}

/** The instance's received shares, read once its list is ready. */
function useRemoteShares(catalog: Catalog, deviceId: string): ReceivedSnapshot {
  const [shares, setShares] = useState<ReceivedSnapshot>({ received: [], loaded: false });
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
  }, [readable, deviceId]);
  return shares;
}

/**
 * Another device's providers through this computer's page, read only. The page is keyed by its
 * device, so the source and its hooks stay the same for the page's lifetime.
 */
export function useRemoteProvidersPageSource(deviceId: string, catalog: Catalog, shown: RemotePageShown) {
  const latest = useRef(catalog);
  latest.current = catalog;
  const shownNow = useRef(shown);
  shownNow.current = shown;
  const shares = useRemoteShares(catalog, deviceId);
  const supportedKey = catalog.supportedOps.join(',');
  const source = useMemo<ProvidersPageSource>(
    () => ({
      target: { kind: 'remote', deviceId },
      api: remoteApi(latest, shownNow),
      hooks: remoteHooks,
      can: remoteProvidersPageCan(supportedKey ? supportedKey.split(',') : []),
    }),
    [deviceId, supportedKey],
  );
  const data = useMemo<RemoteProvidersData>(() => ({ deviceId, catalog, shares }), [deviceId, catalog, shares]);
  const modelSettings = useMemo(() => readOnlyModelSettings(catalog.source), [catalog.source]);
  const shareSource = useMemo(
    () => (supportedKey.split(',').includes('share') ? readOnlyShareSource(latest, shares) : null),
    [supportedKey, shares],
  );
  return { source, data, modelSettings, shareSource };
}

export function RemoteProvidersDataProvider({ data, children }: { data: RemoteProvidersData; children: ReactNode }) {
  return <RemoteProvidersContext.Provider value={data}>{children}</RemoteProvidersContext.Provider>;
}
