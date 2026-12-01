import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { sessionAccountDisplay, useSessionSubscriptionAccount } from './SessionSubscriptionAccount';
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
  type SubscriptionProvider,
  type SubscriptionPoolView,
} from '../../../shared/subscriptionAccounts';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import {
  selectableSubscriptionAccount,
  subscriptionQuotaAccounts,
} from '@cindy/maker-shared/subscription-selection';

export interface ModelPickerAccountInfo {
  identity?: string;
  plan?: string | null;
  planTier?: string;
  planDisplayName?: string;
  planType?: string;
  usage: SubscriptionAccountUsage | null;
}
interface ModelPickerAccount extends ModelPickerAccountInfo {
  /** Account pool kind (OpenAI or Anthropic), also for providers Cindy created for accounts. */
  kind?: SubscriptionProvider;
  /** Available quota snapshots, without claiming any account was allocated. */
  members?: ModelPickerAccountInfo[];
}

// Unknown/ambiguous selection must not fall back to the CLI default account.
const UNASSIGNED: ModelPickerAccount = { usage: null };
// Keyed by provider id: built-in subscriptions and, since 2026-11-13, providers Cindy created for
// subscription accounts (each shows its own accounts).
type Accounts = Partial<Record<string, ModelPickerAccount | null>>;
// A remote favorite and its rail can mount together. Share only the in-flight
// read, scoped by owner/device/task; completed reads are never cached here.
const accountFlights = new Map<
  string,
  Promise<readonly [string, ModelPickerAccount | null]>
>();
const Context = createContext<{ deviceId: string | null; accounts: Accounts; enabled: boolean }>({
  deviceId: null,
  accounts: {},
  enabled: false,
});

/** Shared account presentation for every picker entry; never changes execution bindings. */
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
  const [result, setResult] = useState<{
    owner: DataOwnerGeneration;
    key: string;
    preview: Accounts;
  } | null>(null);
  useEffect(() => {
    // Clear only when the owner/directory/task scope changes. Background refreshes
    // keep the last complete view until the next snapshot is ready; the render
    // guard below prevents a previous scope from being displayed in the meantime.
    setResult(null);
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
            const flightKey = JSON.stringify([owner, deviceId, providerId, taskId]);
            const existing = accountFlights.get(flightKey);
            if (existing) return existing;
            const flight = (async () => {
              try {
                const builtin = isBuiltinSubscription(providerId);
                const command = (action: 'preview' | 'read'): Promise<SubscriptionPoolView> =>
                  deviceId === null
                    ? window.electronAPI.subscriptionAccounts.command(action === 'preview'
                        ? { action, providerId: providerId as SubscriptionProvider }
                        : { action, providerId, ...(taskId ? { taskId } : {}) })
                    : window.electronAPI.deviceLink
                        .invoke(deviceId, 'maker:subscription-accounts', [
                          {
                            action,
                            providerId,
                            ...(action === 'read' && taskId ? { taskId } : {}),
                          },
                        ])
                        .then((value) => value as SubscriptionPoolView);
                // A created provider has no CLI default login to preview: read its own accounts.
                if (builtin) {
                  const preview = await command('preview');
                  if (preview.providerId !== providerId) return [providerId, UNASSIGNED] as const;
                  if (!preview.configured) return [providerId, null] as const;
                }
                const pool = await command('read');
                if (pool.providerId !== providerId) return [providerId, UNASSIGNED] as const;
                if (!builtin && !pool.configured) return [providerId, null] as const;
                const account = selectableSubscriptionAccount(pool, !!taskId);
                const members = subscriptionQuotaAccounts(pool);
                const kind = pool.kind ?? (builtin ? providerId : undefined);
                return [
                  providerId,
                  account === undefined
                    ? null
                    : account && (pool.boundAccountId || members.length <= 1)
                      ? {
                          kind,
                          identity: account.identity?.trim() || undefined,
                          plan: account.plan,
                          planTier: account.planTier,
                          planDisplayName: account.planDisplayName,
                          planType: account.planType,
                          usage: account.usage ?? null,
                        }
                      : {
                          ...UNASSIGNED,
                          kind,
                          members: members.map((member) => ({
                            identity: member.identity?.trim() || undefined,
                            plan: member.plan,
                            planTier: member.planTier,
                            planDisplayName: member.planDisplayName,
                            planType: member.planType,
                            usage: member.usage ?? null,
                          })),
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
            if (providerChangeMatches(providerIds, event.providerId)) void refresh();
          })
        : window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
            if (
              push.deviceId === deviceId &&
              isDeviceLinkRemotePushCurrent(push, stamp) &&
              push.channel === 'subscription-accounts:changed' &&
              providerChangeMatches(providerIds, (push.payload as { providerId?: unknown } | null)?.providerId)
            )
              void refresh();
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
      : Object.fromEntries(providerIds.map((id) => [id, UNASSIGNED]));
  return (
    <Context.Provider value={{ deviceId, accounts: preview, enabled: true }}>
      {children}
    </Context.Provider>
  );
}

/** The unbound pool preview, without the task-specific account override. */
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
  // The task's executing computer knows its native-session binding. Its answer
  // takes precedence over picker previews, including a group's next pool pick.
  const session = useSessionSubscriptionAccount(
    providerId,
    target === undefined ? preview.deviceId : target,
  );
  // A task that has not run yet gets its account when the next message is sent, not here:
  // show the same pool preview as a new task instead of an "unassigned" status.
  const display =
    preview.enabled && session?.state !== 'unassigned' ? sessionAccountDisplay(session, t) : null;
  if (display) {
    return {
      kind: session?.providerId ?? preview.accounts[providerId]?.kind,
      ...(display.identity ? { identity: display.identity } : {}),
      plan: display.plan,
      planTier: display.planTier,
      planDisplayName: display.planDisplayName,
      planType: display.planType,
      usage: session?.state === 'bound' ? session.account.usage ?? null : display.usage,
    };
  }
  return providerId in preview.accounts &&
    (target === undefined || target === preview.deviceId)
    ? (preview.accounts[providerId] ?? null)
    : null;
}

/** A rail can show several computers while the main list shows only one directory. */
export function ModelPickerAccountBoundary({
  providerId,
  subscriptionPool = false,
  deviceId,
  children,
}: {
  providerId: string;
  /** A provider Cindy created for subscription accounts (2026-11-13). */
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

/**
 * One preview per engine and computer for the entire open picker.
 *
 * The previews are read beside the panel, never around it: one provider per target would change
 * the tree depth whenever a remote engine arrives, and that remounts the whole panel — the scroll
 * position, the keyboard focus and the open menus are lost with it. Each target keeps its own
 * reader here, and the panel reads the published previews.
 */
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
      // A target that has not answered yet reads as unassigned, like the provider itself does.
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

/**
 * Whether a change event belongs to one of the read providers.
 *
 * A change event names the pool it belongs to: a plugin engine names its own provider, while a
 * built-in subscription names the kind its providers share. Only a provider Cindy created for
 * such a kind needs the broad rule, because the event cannot name it; another pool's change is
 * not this plugin's change, and re-reading the pool for it only adds requests.
 */
function providerChangeMatches(providerIds: string[], changedProviderId: unknown): boolean {
  // An event without a provider cannot be narrowed down; keep the previous behaviour.
  if (typeof changedProviderId !== 'string') return true;
  if (providerIds.includes(changedProviderId)) return true;
  return providerIds.some((id) => !isBuiltinSubscription(id) && !isPluginEngineProviderIdShape(id));
}
