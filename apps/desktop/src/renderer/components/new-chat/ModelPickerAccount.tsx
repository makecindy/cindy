import { createContext, useContext, useEffect, useState, type ContextType, type ReactNode } from 'react';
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
import type {
  SubscriptionAccountUsage,
  SubscriptionProvider,
  SubscriptionPoolView,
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
            // Change events name the account pool kind, shared by created providers of that kind.
            if (providerIds.includes(event.providerId) || providerIds.some((id) => !isBuiltinSubscription(id)))
              void refresh();
          })
        : window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
            if (
              push.deviceId === deviceId &&
              isDeviceLinkRemotePushCurrent(push, stamp) &&
              push.channel === 'subscription-accounts:changed'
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

/** One preview per engine and computer for the entire open picker. */
export function PluginAccountPreviewProvider({ targets, children }: { targets: PluginAccountPreviewTarget[]; children: ReactNode }) {
  const parent = useContext(Context);
  return <PluginAccountPreviewLayer targets={targets} index={0} values={{}} parent={parent}>{children}</PluginAccountPreviewLayer>;
}

function PluginAccountPreviewLayer({ targets, index, values, parent, children }: {
  targets: PluginAccountPreviewTarget[];
  index: number;
  values: Record<string, ModelPickerAccount | null>;
  parent: ContextType<typeof Context>;
  children: ReactNode;
}) {
  const target = targets[index];
  if (!target) return <Context.Provider value={parent}><PluginPreviewContext.Provider value={values}>{children}</PluginPreviewContext.Provider></Context.Provider>;
  return <ModelPickerAccountProvider enabled providerIds={[target.providerId]} deviceId={target.deviceId}>
    <PluginAccountPreviewEntry targets={targets} index={index} values={values} parent={parent}>{children}</PluginAccountPreviewEntry>
  </ModelPickerAccountProvider>;
}

function PluginAccountPreviewEntry({ targets, index, values, parent, children }: {
  targets: PluginAccountPreviewTarget[];
  index: number;
  values: Record<string, ModelPickerAccount | null>;
  parent: ContextType<typeof Context>;
  children: ReactNode;
}) {
  const target = targets[index]!;
  const account = useAccountPoolPreview(target.providerId, target.deviceId);
  return <PluginAccountPreviewLayer targets={targets} index={index + 1} parent={parent}
    values={{ ...values, [pluginPreviewKey(target.providerId, target.deviceId)]: account }}>{children}</PluginAccountPreviewLayer>;
}

export function usePluginAccountPreview(providerId: string, deviceId: string | null) {
  const previews = useContext(PluginPreviewContext);
  const key = pluginPreviewKey(providerId, deviceId);
  return previews && key in previews ? previews[key] : undefined;
}

function isBuiltinSubscription(providerId: string): providerId is SubscriptionProvider {
  return providerId === 'anthropic' || providerId === 'openai';
}
