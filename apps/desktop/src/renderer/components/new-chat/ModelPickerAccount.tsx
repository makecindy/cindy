import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isMovedCodexSubscriptionAccount, sessionAccountDisplay, useSessionSubscriptionAccount } from './SessionSubscriptionAccount';
import {
  useOptionalAuthDeviceId,
  useOptionalAuthUser,
  useOptionalDataOwnerGeneration,
} from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  isPluginEngineProviderIdShape,
  type SubscriptionAccountUsage,
  type SubscriptionAccountView,
  type SubscriptionProvider,
  type SubscriptionPoolView,
} from '../../../shared/subscriptionAccounts';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import {
  selectableSubscriptionAccount,
  subscriptionQuotaAccounts,
} from '@cindy/maker-shared/subscription-selection';

export interface ModelPickerAccountInfo {
  identity?: string;
  accountKey?: string;
  plan?: string | null;
  planTier?: string;
  planDisplayName?: string;
  planType?: string;
  usage: SubscriptionAccountUsage | null;
  capacity?: SubscriptionAccountView['capacity'];
}
interface ModelPickerAccount extends ModelPickerAccountInfo {
  kind?: SubscriptionProvider;
  members?: ModelPickerAccountInfo[];
}

const UNASSIGNED: ModelPickerAccount = { usage: null };

function pickerAccountInfo(account: SubscriptionAccountView): ModelPickerAccountInfo {
  return {
    identity: account.identity?.trim() || undefined,
    accountKey: account.accountKey,
    plan: account.plan,
    planTier: account.planTier,
    planDisplayName: account.planDisplayName,
    planType: account.planType,
    usage: account.usage ?? null,
    ...(account.capacity?.length ? { capacity: account.capacity } : {}),
  };
}

type Accounts = Partial<Record<string, ModelPickerAccount | null>>;
const accountCache = createOwnerScopedLruCache<string, ModelPickerAccount | null>(256);
const pickerTaskId = (deviceId: string | null, providerId: string, taskId?: string) =>
  deviceId === null && providerId === 'openai' ? undefined : taskId;
const accountCacheKey = (deviceId: string | null, providerId: string, taskId?: string): string =>
  JSON.stringify([deviceId, providerId, pickerTaskId(deviceId, providerId, taskId) ?? null]);

function cachedAccountsFor(
  owner: DataOwnerGeneration,
  deviceId: string | null,
  providerIds: readonly string[],
  taskId: string | undefined,
): Accounts | null {
  if (!isDataOwnerGenerationCurrent(owner)) return null;
  let found = false;
  const accounts: Accounts = {};
  for (const providerId of providerIds) {
    const entry = accountCache.getEntry(accountCacheKey(deviceId, providerId, taskId), owner);
    if (entry !== undefined) {
      accounts[providerId] = entry.value;
      found = true;
    } else {
      accounts[providerId] = UNASSIGNED;
    }
  }
  return found ? accounts : null;
}

const accountFlights = new Map<
  string,
  Promise<readonly [string, ModelPickerAccount | null]>
>();
const Context = createContext<{ deviceId: string | null; accounts: Accounts; enabled: boolean }>({
  deviceId: null,
  accounts: {},
  enabled: false,
});

export function ModelPickerAccountProvider({
  enabled,
  deviceId,
  children,
  providerIds,
  taskId,
}: {
  enabled: boolean;
  deviceId: string | null;
  providerIds: string[];
  taskId?: string;
  children: ReactNode;
}) {
  return enabled && providerIds.length > 0 ? (
    <ScopedModelPickerAccount providerIds={providerIds} deviceId={deviceId} taskId={taskId}>
      {children}
    </ScopedModelPickerAccount>
  ) : (
    <Context.Provider value={{ deviceId, accounts: {}, enabled }}>{children}</Context.Provider>
  );
}

function ScopedModelPickerAccount({
  children,
  providerIds,
  taskId,
  deviceId,
}: {
  children: ReactNode;
  providerIds: string[];
  taskId?: string;
  deviceId: string | null;
}) {
  const providersKey = JSON.stringify([deviceId, providerIds, taskId]);
  const user = useOptionalAuthUser();
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const currentOwner = getDataOwnerGeneration();
  const [result, setResult] = useState<{
    owner: DataOwnerGeneration;
    key: string;
    preview: Accounts;
  } | null>(() => {
    const cached = !isSharedTaskPeer(deviceId)
      ? cachedAccountsFor(currentOwner, deviceId, providerIds, taskId)
      : null;
    return cached ? { owner: currentOwner, key: providersKey, preview: cached } : null;
  });
  useEffect(() => {
    const mountOwner = getDataOwnerGeneration();
    const cached = !isSharedTaskPeer(deviceId)
      ? cachedAccountsFor(mountOwner, deviceId, providerIds, taskId)
      : null;
    setResult(cached ? { owner: mountOwner, key: providersKey, preview: cached } : null);
    if (isSharedTaskPeer(deviceId)) return;
    let epoch = 0;
    let pending = false;
    let queued = false;
    let disposed = false;
    const refresh = async () => {
      const current = ++epoch;
      if (pending) {
        queued = true;
        return;
      }
      pending = true;
      const owner = getDataOwnerGeneration();
      try {
        const entries = await Promise.all(
          providerIds.map(async (providerId) => {
            const lookupTaskId = pickerTaskId(deviceId, providerId, taskId);
            const flightKey = JSON.stringify([owner, deviceId, providerId, lookupTaskId]);
            const existing = accountFlights.get(flightKey);
            if (existing) return existing;
            const flight = (async () => {
              try {
                const builtin = isBuiltinSubscription(providerId);
                const configuredOnly = deviceId === null && providerId === 'openai' && !window.electronAPI.hostClientMode;
                const needsPreview = builtin && !configuredOnly;
                const command = (action: 'preview' | 'read'): Promise<SubscriptionPoolView> =>
                  deviceId === null
                    ? window.electronAPI.subscriptionAccounts.command(action === 'preview'
                        ? { action, providerId: providerId as SubscriptionProvider }
                        : { action, providerId, ...(lookupTaskId ? { taskId: lookupTaskId } : {}),
                            ...(configuredOnly ? { configuredOnly: true } : {}) })
                    : window.electronAPI.deviceLink
                        .invoke(deviceId, 'maker:subscription-accounts', [
                          {
                            action,
                            providerId,
                            ...(action === 'read' && lookupTaskId ? { taskId: lookupTaskId } : {}),
                          },
                        ])
                        .then((value) => value as SubscriptionPoolView);
                if (needsPreview) {
                  const preview = await command('preview');
                  if (preview.providerId !== providerId) return [providerId, UNASSIGNED] as const;
                  if (!preview.configured) return [providerId, null] as const;
                }
                const pool = await command('read');
                if (pool.providerId !== providerId) return [providerId, UNASSIGNED] as const;
                if (!needsPreview && !pool.configured) return [providerId, null] as const;
                const account = selectableSubscriptionAccount(pool, !!lookupTaskId);
                const members = subscriptionQuotaAccounts(pool);
                const kind = pool.kind ?? (builtin ? providerId : undefined);
                return [
                  providerId,
                  account === undefined
                    ? null
                    : account && (pool.boundAccountId || members.length <= 1)
                      ? { kind, ...pickerAccountInfo(account) }
                      : {
                          ...UNASSIGNED,
                          kind,
                          members: members.map(pickerAccountInfo),
                        },
                ] as const;
              } catch (error) {
                if (!providerId.startsWith('acp-plugin:') && String(error).includes("channel 'maker:subscription-accounts' not allowed remotely"))
                  return [providerId, null] as const;
                return [providerId, UNASSIGNED] as const;
              }
            })();
            accountFlights.set(flightKey, flight);
            try {
              return await flight;
            } finally {
              if (accountFlights.get(flightKey) === flight) accountFlights.delete(flightKey);
            }
          }),
        );
        if (current !== epoch || !isDataOwnerGenerationCurrent(owner)) return;
        for (const [providerId, account] of entries) {
          if (account !== UNASSIGNED) {
            accountCache.set(accountCacheKey(deviceId, providerId, taskId), account, owner);
          }
        }
        setResult({ owner, key: providersKey, preview: Object.fromEntries(entries) });
      } finally {
        pending = false;
        if (queued && !disposed) {
          queued = false;
          void refresh();
        }
      }
    };
    const unsubscribe =
      deviceId === null
        ? window.electronAPI?.subscriptionAccounts?.onChanged?.((event) => {
            if (providerChangeMatches(providerIds, event.providerId)) {
              accountCache.deleteWhere((key) => {
                const parsed = JSON.parse(key) as [string | null, string, string | null];
                return parsed[0] === null && (parsed[1] === event.providerId || !isBuiltinSubscription(parsed[1]));
              });
              void refresh();
            }
          })
        : window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
            if (
              push.deviceId === deviceId &&
              isDeviceLinkRemotePushCurrent(push, stamp) &&
              push.channel === 'subscription-accounts:changed' &&
              providerChangeMatches(providerIds, (push.payload as { providerId?: unknown } | null)?.providerId)
            ) {
              accountCache.deleteWhere((key) => {
                const parsed = JSON.parse(key) as [string | null, string, string | null];
                return parsed[0] === deviceId;
              });
              void refresh();
            }
          });
    const focus = () => {
      void refresh();
    };
    window.addEventListener('focus', focus);
    void refresh();
    return () => {
      disposed = true;
      ++epoch;
      unsubscribe?.();
      window.removeEventListener('focus', focus);
    };
  }, [user?.id, ownerGeneration, providersKey]);
  const preview =
    result && result.key === providersKey && isDataOwnerGenerationCurrent(result.owner)
      ? result.preview
      : (!isSharedTaskPeer(deviceId)
          ? cachedAccountsFor(currentOwner, deviceId, providerIds, taskId)
          : null) ?? Object.fromEntries(providerIds.map((id) => [id, UNASSIGNED]));
  return (
    <Context.Provider value={{ deviceId, accounts: preview, enabled: true }}>
      {children}
    </Context.Provider>
  );
}

export function useAccountPoolPreview(providerId: string, deviceId?: string | null): ModelPickerAccount | null {
  const preview = useContext(Context);
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = deviceId === selfDeviceId ? null : deviceId;
  return providerId in preview.accounts && (target === undefined || target === preview.deviceId)
    ? (preview.accounts[providerId] ?? null)
    : null;
}

export function useModelPickerAccount(providerId: string, deviceId?: string | null): ModelPickerAccount | null {
  const preview = useContext(Context);
  const selfDeviceId = useOptionalAuthDeviceId();
  const { t } = useTranslation();
  const target = deviceId === selfDeviceId ? null : deviceId;
  const accountDeviceId = target === undefined ? preview.deviceId : target;
  const session = useSessionSubscriptionAccount(providerId, accountDeviceId);
  const movedCodexAccount = accountDeviceId === null && isMovedCodexSubscriptionAccount(providerId, session);
  const display =
    preview.enabled && !movedCodexAccount && session?.state !== 'unassigned' ? sessionAccountDisplay(session, t) : null;
  if (display) {
    return {
      kind: session?.providerId ?? preview.accounts[providerId]?.kind,
      ...(display.identity ? { identity: display.identity } : {}),
      plan: display.plan,
      planTier: display.planTier,
      planDisplayName: display.planDisplayName,
      planType: display.planType,
      usage: session?.state === 'bound' ? session.account.usage ?? null : display.usage,
      ...(preview.accounts[providerId]?.capacity?.length
        ? { capacity: preview.accounts[providerId]?.capacity }
        : {}),
    };
  }
  return providerId in preview.accounts &&
    (target === undefined || target === preview.deviceId)
    ? (preview.accounts[providerId] ?? null)
    : null;
}

export function ModelPickerAccountBoundary({
  providerId,
  subscriptionPool = false,
  deviceId,
  children,
}: {
  providerId: string;
  subscriptionPool?: boolean;
  deviceId: string | null;
  children: ReactNode;
}) {
  const parent = useContext(Context);
  const selfDeviceId = useOptionalAuthDeviceId();
  const target = deviceId === selfDeviceId ? null : deviceId;
  if (
    !parent.enabled ||
    (!subscriptionPool && !isBuiltinSubscription(providerId)) ||
    (parent.deviceId === target && providerId in parent.accounts)
  )
    return children;
  return (
    <ModelPickerAccountProvider enabled deviceId={target} providerIds={[providerId]}>
      {children}
    </ModelPickerAccountProvider>
  );
}

export interface PluginAccountPreviewTarget {
  providerId: string;
  deviceId: string | null;
}

const PluginPreviewContext = createContext<Record<string, ModelPickerAccount | null> | null>(null);
const pluginPreviewKey = (providerId: string, deviceId: string | null) => JSON.stringify([deviceId, providerId]);

export function PluginAccountPreviewProvider({ targets, children }: { targets: PluginAccountPreviewTarget[]; children: ReactNode }) {
  const parent = useContext(Context);
  const [published, setPublished] = useState<Record<string, ModelPickerAccount | null | undefined>>({});
  const publish = useCallback((key: string, account: ModelPickerAccount | null) => {
    setPublished((previous) => (previous[key] === account ? previous : { ...previous, [key]: account }));
  }, []);
  const previews = useMemo(() => {
    const next: Record<string, ModelPickerAccount | null> = {};
    for (const target of targets) {
      const key = pluginPreviewKey(target.providerId, target.deviceId);
      const publishedAccount = published[key];
      next[key] = publishedAccount === undefined ? UNASSIGNED : publishedAccount;
    }
    return next;
  }, [published, targets]);
  return (
    <Context.Provider value={parent}>
      <PluginPreviewContext.Provider value={previews}>
        {children}
        {targets.map((target) => (
          <ModelPickerAccountProvider
            key={pluginPreviewKey(target.providerId, target.deviceId)}
            enabled
            providerIds={[target.providerId]}
            deviceId={target.deviceId}
          >
            <PluginAccountPreviewReader
              providerId={target.providerId}
              deviceId={target.deviceId}
              onValue={publish}
            />
          </ModelPickerAccountProvider>
        ))}
      </PluginPreviewContext.Provider>
    </Context.Provider>
  );
}

function PluginAccountPreviewReader({ providerId, deviceId, onValue }: {
  providerId: string;
  deviceId: string | null;
  onValue: (key: string, account: ModelPickerAccount | null) => void;
}) {
  const key = pluginPreviewKey(providerId, deviceId);
  const account = useAccountPoolPreview(providerId, deviceId);
  useEffect(() => { onValue(key, account); }, [account, key, onValue]);
  return null;
}

export function usePluginAccountPreview(providerId: string, deviceId: string | null) {
  const previews = useContext(PluginPreviewContext);
  const key = pluginPreviewKey(providerId, deviceId);
  return previews && key in previews ? previews[key] : undefined;
}

function isBuiltinSubscription(providerId: string): providerId is SubscriptionProvider {
  return providerId === 'anthropic' || providerId === 'openai';
}

function providerChangeMatches(providerIds: string[], changedProviderId: unknown): boolean {
  if (typeof changedProviderId !== 'string') return true;
  if (providerIds.includes(changedProviderId)) return true;
  return providerIds.some((id) => !isBuiltinSubscription(id) && !isPluginEngineProviderIdShape(id));
}
