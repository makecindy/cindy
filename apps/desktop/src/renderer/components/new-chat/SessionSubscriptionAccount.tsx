import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { actualSourceIdForModel, isCodexGatewayWireModel, type ProviderView } from '@cindy/model-providers';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useDocumentVisible } from '@/hooks/useWindowVisible';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { localDeviceControl } from '@/features/device-link/localDeviceControl';
import { useDeviceLinkReconnectEpoch } from '@/features/device-link/useDeviceLinkReconnectEpoch';
import type { RateLimitSnapshot } from '@/hooks/useAccountUsage';
import type { RemoteCodexAccountUsagePayload } from '@/hooks/useRemoteDeviceUsage';

import {
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  isSubscriptionProvider,
  parseSubscriptionSessionAccountView,
  type SubscriptionAccountUsage,
  type SubscriptionProvider,
  type SubscriptionSessionAccountQuery,
  type SubscriptionSessionAccountView,
} from '../../../shared/subscriptionAccounts';

const REFRESH_MS = 60_000;

type TaskUsageOnly = {
  providerId: SubscriptionProvider;
  state: 'usage-only';
  usage: SubscriptionAccountUsage | null;
};
export type SessionSubscriptionAccountState =
  | SubscriptionSessionAccountView
  | TaskUsageOnly
  | { providerId: SubscriptionProvider; state: 'loading' };
type ReadResult = SessionSubscriptionAccountState;

async function readOlderHostTaskUsage(
  deviceId: string,
  providerId: SubscriptionProvider,
  nativeSessionId: string,
): Promise<TaskUsageOnly | null> {
  const scope = { subscriptionSessionId: nativeSessionId };
  const raw =
    providerId === 'anthropic'
      ? await window.electronAPI.deviceLink.invoke(deviceId, 'maker:usage:claude-subscription', [
          providerId,
          false,
          scope,
        ])
      : await window.electronAPI.deviceLink.invoke(deviceId, 'maker:usage:account', [
          'codex',
          providerId,
          scope,
        ]);
  if (raw === null) return { providerId, state: 'usage-only', usage: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.providerId !== undefined && value.providerId !== providerId) return null;
  if (providerId === 'anthropic')
    return {
      providerId,
      state: 'usage-only',
      usage: { claude: value as NonNullable<SubscriptionAccountUsage['claude']> },
    };
  const table =
    value.appServerBuckets && typeof value.appServerBuckets === 'object'
      ? (value.appServerBuckets as Record<string, unknown>)
      : value.primary || value.secondary
        ? { codex: value }
        : {};
  const credits = value.credits as NonNullable<SubscriptionAccountUsage['codex']>['credits'];
  return {
    providerId,
    state: 'usage-only',
    usage: {
      codex: {
        ...(typeof value.planType === 'string' ? { planType: value.planType } : {}),
        buckets: table as NonNullable<SubscriptionAccountUsage['codex']>['buckets'],
        credits: credits && typeof credits === 'object' ? credits : null,
      },
    },
  };
}

interface ContextValue {
  providerId: string | null;
  deviceId: string | null;
  account: SessionSubscriptionAccountState;
  quotaAccount: SessionSubscriptionAccountState | null;
}

const Context = createContext<ContextValue | null>(null);

export function sessionSubscriptionPoolProvider(
  agent: 'cc' | 'codex' | 'pi',
  providerId: string | null | undefined,
  remoteHostId?: string | null,
  provider?: ProviderView,
  probeImplicitCodex = false,
  implicitRoute?: { modelId?: string | null; providers: ProviderView[]; catalogReady: boolean; probeLocalClaude?: boolean },
): SubscriptionProvider | null {
  if (remoteHostId) return null;
  if (agent === 'cc' && providerId == null && implicitRoute?.probeLocalClaude) return 'anthropic';
  if (probeImplicitCodex && agent === 'codex' && providerId == null) {
    if (!implicitRoute?.catalogReady) return null;
    const model = implicitRoute.modelId?.trim() ?? '';
    if (isCodexGatewayWireModel(model) || model.startsWith('xai/') || model.startsWith('chatgpt/'))
      return null;
    const source = model
      ? actualSourceIdForModel(implicitRoute.providers, null, model.replace(/\[1m\]$/, ''), 'codex')
      : null;
    return source && source !== 'openai' ? null : 'openai';
  }
  const kind = provider && provider.id === providerId
    ? provider.subscriptionAccountPool ?? provider.subscriptionPool ?? providerId : providerId;
  if (kind === 'anthropic') return agent === 'cc' ? kind : null;
  return kind === 'openai' ? kind : null;
}

const noControl = () => () => {};

const lastKnown = new Map<string, { owner: DataOwnerGeneration; view: ReadResult }>();

const UNSUPPORTED_QUERY_TTL_MS = 30 * 60_000;
const unsupportedSessionQuery = new Map<string, number>();
const unsupportedQueryKey = (deviceId: string, reconnectEpoch: unknown) => `${deviceId}\n${String(reconnectEpoch)}`;
function isUnsupportedSessionAccountQuery(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /\[INVALID_PARAMS\] Invalid account command|CHANNEL_NOT_ALLOWED|not allowed remotely/.test(message);
}
function sessionQueryKnownUnsupported(key: string): boolean {
  const until = unsupportedSessionQuery.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  unsupportedSessionQuery.delete(key);
  return false;
}
function rememberUnsupportedSessionQuery(key: string): void {
  if (unsupportedSessionQuery.size >= 64) unsupportedSessionQuery.clear();
  unsupportedSessionQuery.set(key, Date.now() + UNSUPPORTED_QUERY_TTL_MS);
}

export function SessionSubscriptionAccountProvider({
  providerId,
  routeProviderId,
  deviceId,
  sessionId,
  nativeSessionId,
  refreshKey,
  viewVisible = true,
  children,
}: {
  providerId: string | null | undefined;
  routeProviderId?: string | null;
  deviceId: string | null;
  sessionId: string | null | undefined;
  nativeSessionId: string | null | undefined;
  refreshKey?: unknown;
  viewVisible?: boolean;
  children: ReactNode;
}) {
  const pool =
    isSubscriptionProvider(providerId) && (sessionId || nativeSessionId) ? providerId : null;
  const remoteDeviceId = deviceId || null;
  const sharedTaskGuest = isSharedTaskPeer(remoteDeviceId);
  const bindingOnly = pool === 'anthropic' && routeProviderId === null && !remoteDeviceId;
  const implicit = routeProviderId === null && (pool === 'openai' || bindingOnly);
  const route = implicit ? null : routeProviderId || pool;
  const ownerGeneration = useOptionalDataOwnerGeneration();
  const foreground = useDocumentVisible(pool !== null);
  const [windowHidden, setWindowHidden] = useState(isWindowHidden);
  const readEnabled = !bindingOnly || (viewVisible && foreground && !windowHidden);
  useEffect(() => {
    if (!bindingOnly || !viewVisible) return;
    const unsubscribe = window.electronAPI?.onWindowHiddenChange?.(setWindowHidden);
    setWindowHidden(isWindowHidden());
    return unsubscribe;
  }, [bindingOnly, viewVisible]);
  const control = pool && remoteDeviceId && !sharedTaskGuest ? localDeviceControl() : null;
  const controlOff = useSyncExternalStore(
    control?.subscribe ?? noControl,
    () => !!remoteDeviceId && !!control?.disabled.has(remoteDeviceId),
  );
  const reconnectEpoch = useDeviceLinkReconnectEpoch(
    pool && remoteDeviceId ? remoteDeviceId : undefined,
  );
  const key = pool
    ? [remoteDeviceId ?? '', pool, implicit ? '<implicit>' : route, sessionId ?? '', nativeSessionId ?? ''].join('\n')
    : '';
  const routeKey = useMemo(() => ({ key, ownerGeneration, reconnectEpoch }), [key, ownerGeneration, reconnectEpoch]);
  const [loaded, setLoaded] = useState<{
    key: string;
    owner: DataOwnerGeneration;
    view: ReadResult;
    confirmedRoute: typeof routeKey | null;
  } | null>(null);

  useEffect(() => {
    if (!pool || controlOff || !readEnabled) return;
    let disposed = false;
    let latest = 0;
    const owner = getDataOwnerGeneration();
    const query: SubscriptionSessionAccountQuery = {
      action: 'session',
      providerId: pool,
      ...(bindingOnly ? { bindingOnly: true } : {}),
      ...(route && route !== pool ? { routeProviderId: route } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(nativeSessionId ? { nativeSessionId } : {}),
    };
    const remember = (view: ReadResult, confirmed: boolean) => {
      lastKnown.set(key, { owner, view });
      setLoaded({ key, owner, view, confirmedRoute: confirmed ? routeKey : null });
    };
    const refresh = async () => {
      if (disposed || (bindingOnly && (document.hidden || isWindowHidden()))) return;
      const request = ++latest;
      let view: ReadResult | null = null;
      let refused = false;
      const controlEpoch = remoteDeviceId && control ? control.epoch(remoteDeviceId) : null;
      const noteRefusal = (error: unknown) =>
        !disposed && !!remoteDeviceId && !!control?.denied(remoteDeviceId, controlEpoch, error);
      const unsupportedKey = remoteDeviceId ? unsupportedQueryKey(remoteDeviceId, reconnectEpoch) : '';
      if (!sharedTaskGuest && (!remoteDeviceId || !sessionQueryKnownUnsupported(unsupportedKey))) {
        try {
          const raw = remoteDeviceId
            ? await window.electronAPI.deviceLink.invoke(
                remoteDeviceId,
                SUBSCRIPTION_ACCOUNTS_CHANNEL,
                [query],
              )
            : await window.electronAPI.subscriptionAccounts?.sessionAccount?.(query);
          view = parseSubscriptionSessionAccountView(raw, pool);
          if (implicit ? view?.routeProviderId !== undefined : route !== pool && view?.routeProviderId !== route)
            view = null;
        } catch (error) {
          refused = noteRefusal(error);
          if (remoteDeviceId && isUnsupportedSessionAccountQuery(error))
            rememberUnsupportedSessionQuery(unsupportedKey);
        }
      }
      if (disposed) return;
      if (!view && !refused && !sharedTaskGuest && route === pool && remoteDeviceId && nativeSessionId
        && !control?.disabled.has(remoteDeviceId))
        view = await readOlderHostTaskUsage(remoteDeviceId, pool, nativeSessionId).catch((error) => {
          noteRefusal(error);
          return null;
        });
      const confirmed = !!view;
      if (!view) {
        const previous = lastKnown.get(key);
        view =
          previous && isDataOwnerGenerationCurrent(previous.owner)
            ? previous.view
            : { providerId: pool, state: 'loading' };
      }
      if (disposed || request !== latest || !isDataOwnerGenerationCurrent(owner)) return;
      remember(view, confirmed);
    };
    void refresh();
    if (sharedTaskGuest) {
      return () => {
        disposed = true;
      };
    }
    const timer = foreground
      ? window.setInterval(() => {
          if (lastKnown.get(key)?.view.state !== 'legacy') void refresh();
        }, REFRESH_MS)
      : undefined;
    const offChanged = remoteDeviceId
      ? undefined
      : window.electronAPI.subscriptionAccounts?.onChanged?.((event) => {
          if (event.providerId !== pool) return;
          setLoaded(previous => previous?.confirmedRoute ? { ...previous, confirmedRoute: null } : previous);
          void refresh();
        });
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearInterval(timer);
      offChanged?.();
      window.removeEventListener('focus', onFocus);
    };
  }, [pool, route, key, routeKey, remoteDeviceId, sharedTaskGuest, sessionId, nativeSessionId, foreground, refreshKey, reconnectEpoch, ownerGeneration, implicit, bindingOnly, readEnabled, control, controlOff]);

  const loading = useMemo<SessionSubscriptionAccountState | null>(
    () => (pool ? { providerId: pool, state: 'loading' } : null),
    [pool],
  );
  const cached = key ? lastKnown.get(key) : undefined;
  const account: SessionSubscriptionAccountState | null = !pool
    ? null
    : loaded?.key === key && isDataOwnerGenerationCurrent(loaded.owner)
      ? loaded.view
      : cached && isDataOwnerGenerationCurrent(cached.owner)
        ? cached.view
        : loading;
  const quotaAccount = viewVisible && !controlOff && loaded?.confirmedRoute === routeKey ? account : null;
  const value = useMemo<ContextValue | null>(
    () => ((route || implicit) && account ? { providerId: route, deviceId: remoteDeviceId, account, quotaAccount } : null),
    [route, remoteDeviceId, account, quotaAccount, implicit],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useSessionSubscriptionAccount(
  providerId: string | null | undefined,
  remoteDeviceId: string | null,
  allowImplicit = false,
): SessionSubscriptionAccountState | null {
  const value = useContext(Context);
  if (!value || (providerId == null && !allowImplicit) || value.providerId !== (providerId ?? null))
    return null;
  return (remoteDeviceId || null) === value.deviceId ? value.account : null;
}

export function useSessionQuotaAccount(providerId: string | null | undefined, deviceId: string | null) {
  const value = useContext(Context);
  return value && value.providerId === (providerId ?? null) && value.deviceId === deviceId
    ? value.quotaAccount : null;
}

export function isMovedCodexSubscriptionAccount(
  providerId: string | null | undefined,
  account: SessionSubscriptionAccountState | null,
): boolean {
  return providerId === 'openai' && account?.state === 'bound'
    && !!account.account.ownerProviderId && account.account.ownerProviderId !== providerId;
}

export interface SessionAccountDisplay {
  identity: string | null;
  plan?: string;
  planTier?: string;
  planDisplayName?: string;
  planType?: string;
  replacesUsage: boolean;
  usage: SubscriptionAccountUsage | null;
}

export function sessionAccountUsage(
  account: SessionSubscriptionAccountState | null,
): { usage: SubscriptionAccountUsage | null } | null {
  if (!account || account.state === 'legacy') return null;
  if (account.state === 'usage-only') return { usage: account.usage };
  if (account.state !== 'bound') return { usage: null };
  return { usage: account.account.usage ?? null };
}

export function sessionAccountDisplay(
  account: SessionSubscriptionAccountState | null,
  t: TFunction,
): SessionAccountDisplay | null {
  if (!account || account.state === 'legacy') return null;
  const own = sessionAccountUsage(account);
  const replaces = { replacesUsage: own !== null, usage: own?.usage ?? null };
  if (account.state === 'loading' || account.state === 'usage-only')
    return { identity: null, ...replaces };
  if (account.state === 'unassigned')
    return { identity: t('subscriptionAccounts.unassigned'), ...replaces };
  if (account.state === 'unavailable')
    return { identity: t('subscriptionAccounts.boundUnavailable'), ...replaces };
  const { identity, number, plan, planTier, planDisplayName, planType } = account.account;
  return {
    identity: identity ?? t('providerGroup.member.accountFallback', { index: number }),
    ...(plan ? { plan } : {}),
    ...(planTier ? { planTier } : {}),
    ...(planDisplayName ? { planDisplayName } : {}),
    ...(planType ? { planType } : {}),
    ...replaces,
  };
}

export function sessionAccountCodexPayload(
  usage: SubscriptionAccountUsage | null,
): RemoteCodexAccountUsagePayload | null {
  const codex = usage?.codex;
  const buckets = codex?.buckets as Record<string, RateLimitSnapshot> | undefined;
  if (!codex || !buckets || Object.keys(buckets).length === 0) return null;
  const general = buckets.codex ?? buckets.__default__ ?? null;
  const credits = codex.credits ? { credits: codex.credits } : {};
  return {
    ...general,
    ...credits,
    planType: general?.planType ?? codex.planType,
    source: 'codex-app-server',
    appServerBuckets: buckets,
    webSnapshot: null,
  };
}
