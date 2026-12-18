import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  GOOGLE_GEMINI_PROVIDER_NAME,
  isAntigravityPluginId,
  isAntigravityPluginName,
} from '@cindy/maker-shared/branding';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DownloadMeter } from '@/components/ui/download-meter';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { installReviewedMarketRelease } from '@/features/plugin/lib/installReviewedMarketRelease';
import {
  beginPluginInstallProgress,
  endPluginInstallProgress,
  failPluginInstallProgress,
  succeedPluginInstallProgress,
  usePluginInstallProgress,
} from '@/features/plugin/lib/pluginInstallProgress';
import { pluginMarketErrorKey } from '@/features/plugin/lib/pluginMarketErrorKey';
import { requestPluginEnginesRefresh, usePluginEngines } from '@/hooks/usePluginEngines';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { GEMINI_API_PRESET_ID } from '../../../shared/geminiApiConnection';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostStoragePart, sameDeliveryNamespaceState } from '../../../shared/pluginIdentity';
import type { OfficialModelPlugin, PluginMarketDetail } from '../../../shared/pluginMarket';
import {
  isUnusedDefaultAccount,
  type SubscriptionAccountView,
  type SubscriptionPoolView,
} from '../../../shared/subscriptionAccounts';
import { GoogleAiMonthlyCreditsPanel } from './GoogleAiPlanBanner';
import { cardIcon } from './ProviderRow';
import { confirmRemoteExposureAdd, isRemoteExposureRequiredError, type PlacementTarget } from './SubscriptionPlacement';
import { SignInPlacementChoice } from './SubscriptionSignInChoices';
import { subscriptionAccountErrorKey } from './subscriptionAccountErrors';

const GhostSettingsWebview = lazy(async () => ({
  default: (await import('@/cindy-brain/GhostSettingsWebview')).GhostSettingsWebview,
}));

export const GOOGLE_GEMINI_SUBSCRIPTION_NAME = GOOGLE_GEMINI_PROVIDER_NAME;
export const OFFICIAL_ANTIGRAVITY_GHOST_ID = 'cindy-antigravity-acp';

export type GoogleSubscriptionPathMode = 'antigravity' | 'api-credits';

type SetupState =
  | { phase: 'idle' }
  | { phase: 'resolving' }
  | { phase: 'enabling' }
  | { phase: 'installing'; pluginId: string; intent: 'install' | 'update' }
  | { phase: 'cancelled' }
  | { phase: 'needs-plugin-page'; messageKey: string; ghostInstanceId?: string }
  | { phase: 'error'; messageKey: string };

interface MarketCandidate {
  pluginId: string;
  ghostId: string;
  namespace?: string | null;
}

const ANTIGRAVITY_SETUP_STEPS = ['plugin', 'cli', 'signIn'] as const;

function isAcpPlugin(ghost: InstalledGhost): boolean {
  return ghost.manifest.harnesses?.some((engine) => engine.protocol === 'acp') === true;
}

function isApprovedActive(ghost: InstalledGhost): boolean {
  return ghost.approval.state === 'approved' && !ghost.retirement;
}

function pickInstalledAntigravityGhost(ghosts: readonly InstalledGhost[]): InstalledGhost | undefined {
  const matches = ghosts.filter((ghost) => isAntigravityPluginId(ghost.manifest.id));
  if (matches.length === 0) return undefined;
  const rank = (ghost: InstalledGhost): number => {
    const approved = isApprovedActive(ghost) ? 8 : 0;
    const acp = isAcpPlugin(ghost) ? 4 : 0;
    const enabled = ghost.enabled ? 2 : 0;
    const root = ghost.namespace == null ? 1 : 0;
    return approved + acp + enabled + root;
  };
  return [...matches].sort((a, b) => rank(b) - rank(a))[0];
}

function isTrustedOfficialAntigravityDetail(
  detail: PluginMarketDetail,
  candidate: MarketCandidate,
): boolean {
  return (
    detail.pluginId === candidate.pluginId &&
    detail.ghostId === candidate.ghostId &&
    sameDeliveryNamespaceState(candidate, detail) &&
    detail.scope === 'public' &&
    detail.sourceType === 'server' &&
    detail.publisherKind === 'official' &&
    detail.manifest.harnesses?.some((engine) => engine.protocol === 'acp') === true
  );
}

function pickMarketCandidate(
  knownPlugin: OfficialModelPlugin | undefined,
  lookupItems: readonly {
    pluginId: string;
    ghostId: string;
    namespace?: string | null;
    name: string;
    scope: string;
    sourceType: string;
    publisherKind?: 'official' | 'personal' | null;
  }[],
): MarketCandidate | undefined {
  if (knownPlugin && (isAntigravityPluginId(knownPlugin.ghostId) || isAntigravityPluginName(knownPlugin.name))) {
    return knownPlugin;
  }
  const officialMatches = lookupItems.filter(
    (item) =>
      item.sourceType === 'server' &&
      item.scope === 'public' &&
      item.publisherKind === 'official' &&
      isAntigravityPluginId(item.ghostId) &&
      item.namespace == null,
  );
  if (officialMatches.length === 1) return officialMatches[0];
  return officialMatches.find((item) => item.ghostId === OFFICIAL_ANTIGRAVITY_GHOST_ID);
}

function visiblePoolAccounts(view: SubscriptionPoolView | null): SubscriptionAccountView[] {
  if (!view) return [];
  if (view.accounts.length === 1 && isUnusedDefaultAccount(view.accounts[0])) return [];
  return view.accounts;
}

function isConnectedAccount(account: SubscriptionAccountView): boolean {
  return account.status === 'ready' || account.status === 'limited';
}

export interface GoogleGeminiSubscriptionStepProps {
  owner: DataOwnerGeneration;
  knownPlugin?: OfficialModelPlugin;
  initialMode?: GoogleSubscriptionPathMode;
  onUseApiKey?: () => void;
  onOpenPluginPage?: (ghostInstanceId?: string) => void;
  onDone: (providerId?: string) => void;
}

export function GoogleGeminiSubscriptionStep({
  owner,
  knownPlugin,
  initialMode = 'antigravity',
  onUseApiKey,
  onOpenPluginPage,
  onDone,
}: GoogleGeminiSubscriptionStepProps) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [pathMode, setPathMode] = useState<GoogleSubscriptionPathMode>(
    onUseApiKey ? initialMode : 'antigravity',
  );
  const antigravityRadioRef = useRef<HTMLButtonElement>(null);
  const apiCreditsRadioRef = useRef<HTMLButtonElement>(null);

  const ghosts = useInstalledGhosts();
  const installedFromStore = useMemo(() => pickInstalledAntigravityGhost(ghosts), [ghosts]);
  const [settledGhost, setSettledGhost] = useState<InstalledGhost | undefined>();
  const activeGhost = useMemo(() => {
    if (!settledGhost) return installedFromStore;
    if (!installedFromStore) return settledGhost;
    if (
      installedGhostStoragePart(installedFromStore) === installedGhostStoragePart(settledGhost) &&
      !installedFromStore.enabled &&
      settledGhost.enabled
    ) {
      return settledGhost;
    }
    return installedFromStore;
  }, [installedFromStore, settledGhost]);
  const readyGhost =
    activeGhost && isApprovedActive(activeGhost) && isAcpPlugin(activeGhost) && activeGhost.enabled
      ? activeGhost
      : undefined;
  const disabledApprovedGhost =
    activeGhost && isApprovedActive(activeGhost) && isAcpPlugin(activeGhost) && !activeGhost.enabled
      ? activeGhost
      : undefined;
  const readyInstance = readyGhost ? installedGhostStoragePart(readyGhost) : undefined;

  const [setupState, setSetupState] = useState<SetupState>({ phase: 'idle' });
  const setupInFlightRef = useRef(false);
  const mountedRef = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;

  const installProgress = usePluginInstallProgress(
    setupState.phase === 'installing' ? setupState.pluginId : null,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrent = useCallback(
    () => mountedRef.current && isDataOwnerGenerationCurrent(owner),
    [owner],
  );

  const runSetup = useCallback(async () => {
    if (setupInFlightRef.current || !isCurrent()) return;
    if (readyGhost) {
      setSetupState({ phase: 'idle' });
      return;
    }

    setupInFlightRef.current = true;
    let trackingPluginId: string | null = null;
    try {
      if (disabledApprovedGhost) {
        setSetupState({ phase: 'enabling' });
        const instanceId = installedGhostStoragePart(disabledApprovedGhost);
        await window.electronAPI.ghosts.setEnabled(
          instanceId,
          true,
          ghostInstallApprovalToken(disabledApprovedGhost.approval),
        );
        if (!isCurrent()) return;
        setSettledGhost({ ...disabledApprovedGhost, enabled: true });
        setSetupState({ phase: 'idle' });
        requestPluginEnginesRefresh(instanceId);
        return;
      }

      if (activeGhost && !isApprovedActive(activeGhost)) {
        setSetupState({
          phase: 'needs-plugin-page',
          messageKey: 'settings.ghosts.market.errors.stateChanged',
          ghostInstanceId: installedGhostStoragePart(activeGhost),
        });
        return;
      }

      setSetupState({ phase: 'resolving' });
      const market = window.electronAPI?.pluginMarket;
      if (typeof market?.detail !== 'function' || typeof market?.install !== 'function') {
        setSetupState({ phase: 'error', messageKey: 'settings.ghosts.market.unavailable' });
        return;
      }

      let candidate: MarketCandidate | undefined = pickMarketCandidate(knownPlugin, []);
      if (!candidate && typeof market.lookup === 'function') {
        const snapshot = await market.lookup([OFFICIAL_ANTIGRAVITY_GHOST_ID]);
        if (!isCurrent()) return;
        candidate = pickMarketCandidate(undefined, snapshot.items);
        if (!candidate && snapshot.unavailableReason) {
          setSetupState({ phase: 'error', messageKey: 'settings.ghosts.market.unavailable' });
          return;
        }
      }
      if (!candidate) {
        setSetupState({ phase: 'error', messageKey: 'settings.ghosts.market.unavailable' });
        return;
      }

      const detail = await market.detail(candidate.pluginId);
      if (!isCurrent()) return;
      if (!isTrustedOfficialAntigravityDetail(detail, candidate)) {
        setSetupState({ phase: 'error', messageKey: 'settings.ghosts.market.errors.stateChanged' });
        return;
      }

      if (detail.installState === 'conflict') {
        setSetupState({
          phase: 'needs-plugin-page',
          messageKey: 'settings.ghosts.market.errors.conflict',
        });
        return;
      }

      const needsUpdate =
        detail.installState === 'update-available' &&
        activeGhost !== undefined &&
        isApprovedActive(activeGhost) &&
        !isAcpPlugin(activeGhost);
      const canInstall = detail.installState === 'not-installed';

      if (!canInstall && !needsUpdate) {
        setSetupState({
          phase: 'needs-plugin-page',
          messageKey: 'settings.ghosts.market.errors.stateChanged',
          ghostInstanceId: activeGhost ? installedGhostStoragePart(activeGhost) : undefined,
        });
        return;
      }

      const intent = canInstall ? 'install' : 'update';
      setSetupState({ phase: 'installing', pluginId: detail.pluginId, intent });
      if (typeof market.onInstallProgress === 'function') {
        trackingPluginId = detail.pluginId;
        beginPluginInstallProgress(detail.pluginId, intent);
      }

      const approval =
        needsUpdate && activeGhost ? ghostInstallApprovalToken(activeGhost.approval) : undefined;
      const result = await installReviewedMarketRelease(detail, 'gemini_subscription_setup', approval);
      if (trackingPluginId) succeedPluginInstallProgress(trackingPluginId);
      if (!isCurrent()) return;

      const installedInstance = installedGhostStoragePart(result.ghost);
      setSettledGhost(result.ghost);
      setSetupState({ phase: 'idle' });
      requestPluginEnginesRefresh(installedInstance);
    } catch (error) {
      const code = extractIpcError(error)?.code;
      if (code === 'MUTATION_CANCELLED') {
        if (trackingPluginId) endPluginInstallProgress(trackingPluginId);
        if (isCurrent()) setSetupState({ phase: disabledApprovedGhost ? 'idle' : 'cancelled' });
        return;
      }
      const messageKey = pluginMarketErrorKey(error);
      if (trackingPluginId) failPluginInstallProgress(trackingPluginId, tRef.current(messageKey));
      if (isCurrent()) setSetupState({ phase: 'error', messageKey });
    } finally {
      setupInFlightRef.current = false;
    }
  }, [activeGhost, disabledApprovedGhost, isCurrent, knownPlugin, readyGhost]);

  useEffect(() => {
    if (readyGhost) {
      setSetupState((prev) => (prev.phase === 'idle' ? prev : { phase: 'idle' }));
    }
  }, [readyGhost]);

  const refreshedInstanceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!readyInstance || refreshedInstanceRef.current === readyInstance) return;
    refreshedInstanceRef.current = readyInstance;
    requestPluginEnginesRefresh(readyInstance);
  }, [readyInstance]);

  const allEngines = usePluginEngines(Boolean(readyInstance));
  const engine = useMemo(
    () =>
      readyInstance
        ? allEngines.find((item) => item.ghostId === readyInstance && !item.accountProviderOf)
        : undefined,
    [allEngines, readyInstance],
  );
  const separateEngines = useMemo(
    () => (engine ? allEngines.filter((item) => item.accountProviderOf === engine.key) : []),
    [allEngines, engine],
  );
  const engineProviderId = engine?.providerId;
  const browserMethod = useMemo(
    () =>
      engine?.accounts?.methods.find((method) => method.kind === 'browser') ??
      engine?.accounts?.methods[0],
    [engine],
  );
  const supportsNativeSignIn = Boolean(
    engine && engine.availability.state === 'available' && browserMethod,
  );

  const [pools, setPools] = useState<ReadonlyMap<string, SubscriptionPoolView | null>>(() => new Map());
  const poolProviderIds = JSON.stringify(
    engineProviderId
      ? [engineProviderId, ...separateEngines.map((item) => item.providerId).sort()]
      : [],
  );
  const [accountReadAttempt, setAccountReadAttempt] = useState(0);
  const [signingIn, setSigningIn] = useState(false);
  const [choosingPlacement, setChoosingPlacement] = useState(false);
  const activeLoginRef = useRef<{ providerId: string; loginKey: string } | null>(null);

  useEffect(() => {
    if (!supportsNativeSignIn) {
      setPools(new Map());
      return;
    }
    const providerIds = new Set<string>(JSON.parse(poolProviderIds));
    const api = window.electronAPI?.subscriptionAccounts;
    const latestRead = new Map<string, symbol>();
    let active = true;
    const read = async (providerId: string) => {
      const token = Symbol();
      latestRead.set(providerId, token);
      let view: SubscriptionPoolView | null = null;
      try {
        view = (await api?.command?.({ action: 'read', providerId })) ?? null;
      } catch {
        view = null;
      }
      if (active && isCurrent() && latestRead.get(providerId) === token) {
        setPools((previous) => new Map(previous).set(providerId, view));
      }
    };
    setPools(
      (previous) =>
        new Map(
          [...previous].filter(([providerId, view]) => view !== null && providerIds.has(providerId)),
        ),
    );
    const off = api?.onChanged?.((event) => {
      if (providerIds.has(event.providerId) && isCurrent()) void read(event.providerId);
    });
    for (const providerId of providerIds) void read(providerId);
    return () => {
      active = false;
      off?.();
    };
  }, [supportsNativeSignIn, poolProviderIds, accountReadAttempt, isCurrent]);

  const cancelGoogleSignIn = useCallback(() => {
    const active = activeLoginRef.current;
    activeLoginRef.current = null;
    setSigningIn(false);
    if (active) {
      void window.electronAPI?.subscriptionAccounts
        ?.command({ action: 'cancel', providerId: active.providerId, loginKey: active.loginKey })
        .catch(() => undefined);
    }
  }, []);

  useEffect(() => () => cancelGoogleSignIn(), [cancelGoogleSignIn]);

  const startGoogleSignIn = useCallback(
    async function runGoogleSignIn(placement: { mode: 'add'; providerId: string; allowRemoteExposure?: boolean } | { mode: 'create' }) {
      if (!engine || !browserMethod || activeLoginRef.current) return;
      const api = window.electronAPI?.subscriptionAccounts;
      if (!api?.command) return;

      const commandProviderId = placement.mode === 'add' ? placement.providerId : engine.providerId;
      const targetEngine = placement.mode === 'add'
        ? (placement.providerId === engine.providerId
            ? engine
            : separateEngines.find((item) => item.providerId === placement.providerId))
        : undefined;
      const alreadyConfirmed = placement.mode === 'add' && placement.allowRemoteExposure === true;
      const warnRemote = placement.mode === 'add' && !alreadyConfirmed && targetEngine?.remoteUse?.enabled === true;
      const allowRemoteExposure = alreadyConfirmed || warnRemote;
      if (warnRemote) {
        const confirmed = await confirmRemoteExposureAdd(confirm, t, {
          name: targetEngine.name,
          shareSupported: targetEngine.remoteUse?.shareSupported === true,
        });
        if (!confirmed || !isCurrent() || activeLoginRef.current) return;
      }
      const loginKey = crypto.randomUUID();
      const login = { providerId: commandProviderId, loginKey };
      activeLoginRef.current = login;
      setSigningIn(true);
      try {
        const result = await api.command({
          action: placement.mode,
          providerId: commandProviderId,
          loginKey,
          methodId: browserMethod.id,
          ...(placement.mode === 'add' && allowRemoteExposure ? { allowRemoteExposure: true } : {}),
        });
        if (activeLoginRef.current !== login || !isCurrent()) return;
        activeLoginRef.current = null;
        setSigningIn(false);
        toast.success(
          t('settings.providers.wizard.authorizedToast', { name: GOOGLE_GEMINI_SUBSCRIPTION_NAME }),
        );
        requestPluginEnginesRefresh(engine.ghostId);
        onDone(result?.providerId || commandProviderId);
      } catch (error) {
        if (activeLoginRef.current !== login || !isCurrent()) return;
        activeLoginRef.current = null;
        setSigningIn(false);
        if (placement.mode === 'add' && !allowRemoteExposure && isRemoteExposureRequiredError(error)) {
          const confirmed = await confirmRemoteExposureAdd(confirm, t, {
            name: targetEngine?.name ?? GOOGLE_GEMINI_SUBSCRIPTION_NAME,
            shareSupported: targetEngine?.remoteUse?.shareSupported ?? engine.remoteUse?.shareSupported === true,
          });
          if (!confirmed || !isCurrent() || activeLoginRef.current) return;
          await runGoogleSignIn({ ...placement, allowRemoteExposure: true });
          return;
        }
        const key = subscriptionAccountErrorKey(error);
        if (key) {
          toast.error(t(key));
        } else if (extractIpcError(error)?.code !== 'MUTATION_CANCELLED') {
          toast.error(
            t('settings.providers.wizard.authorizeFailed', { name: GOOGLE_GEMINI_SUBSCRIPTION_NAME }),
          );
        }
        setAccountReadAttempt((value) => value + 1);
      }
    },
    [browserMethod, confirm, engine, isCurrent, onDone, separateEngines, t],
  );

  const basePool = engineProviderId ? pools.get(engineProviderId) : undefined;
  const accounts = useMemo(() => visiblePoolAccounts(basePool ?? null), [basePool]);
  const readyAccounts = useMemo(() => accounts.filter(isConnectedAccount), [accounts]);
  const connectedSeparateEngines = separateEngines.filter(
    (item) =>
      item.availability.state === 'available' &&
      pools.get(item.providerId)?.accounts.some(isConnectedAccount),
  );
  const placementTargets = useMemo<PlacementTarget[]>(() => {
    if (!engine) return [];
    const list: PlacementTarget[] = [];
    if (accounts.length > 0) {
      list.push({ id: engine.providerId, name: engine.name });
    }
    for (const item of separateEngines) {
      list.push({ id: item.providerId, name: item.name });
    }
    return list;
  }, [accounts.length, engine, separateEngines]);
  const connectedProviderId =
    readyAccounts.length > 0 ? engineProviderId : connectedSeparateEngines[0]?.providerId;
  const hasConnectedProviders = Boolean(connectedProviderId);
  const canFinishLegacySetup = engine?.availability.state === 'available' && !supportsNativeSignIn;
  const finishProviderId = canFinishLegacySetup ? engineProviderId : connectedProviderId;

  const finish = useCallback(() => {
    if (!finishProviderId) return;
    if (readyInstance) requestPluginEnginesRefresh(readyInstance);
    onDone(finishProviderId);
  }, [finishProviderId, onDone, readyInstance]);

  const handleSignIn = useCallback(() => {
    if (!engine) return;
    if (placementTargets.length > 0) {
      setChoosingPlacement(true);
      return;
    }
    if (basePool) void startGoogleSignIn({ mode: 'add', providerId: engine.providerId });
  }, [basePool, engine, placementTargets.length, startGoogleSignIn]);

  const selectPath = useCallback(
    (next: GoogleSubscriptionPathMode) => {
      if (next === pathMode) return;
      if (next === 'api-credits' && signingIn) {
        cancelGoogleSignIn();
      }
      setChoosingPlacement(false);
      setPathMode(next);
    },
    [cancelGoogleSignIn, pathMode, signingIn],
  );

  const handleRadioKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, current: GoogleSubscriptionPathMode) => {
      if (
        event.key !== 'ArrowRight' &&
        event.key !== 'ArrowLeft' &&
        event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp'
      ) {
        return;
      }
      event.preventDefault();
      const next: GoogleSubscriptionPathMode = current === 'antigravity' ? 'api-credits' : 'antigravity';
      selectPath(next);
      (next === 'antigravity' ? antigravityRadioRef : apiCreditsRadioRef).current?.focus();
    },
    [selectPath],
  );

  const checkingAccounts =
    supportsNativeSignIn &&
    (basePool === undefined || separateEngines.some((item) => !pools.has(item.providerId)));
  const accountsReadFailed =
    supportsNativeSignIn &&
    (basePool === null || separateEngines.some((item) => pools.get(item.providerId) === null));
  const showPathChooser = Boolean(onUseApiKey);

  return (
    <div className="flex flex-col gap-3.5" data-testid="google-gemini-subscription-step">
      <div className="flex items-center gap-3">
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
          style={{
            backgroundColor: 'var(--settings-integration-avatar-bg)',
            border: '1px solid var(--settings-integration-avatar-border)',
            color: 'var(--settings-integration-avatar-icon)',
          }}
        >
          {cardIcon({ providerId: GEMINI_API_PRESET_ID, name: GOOGLE_GEMINI_SUBSCRIPTION_NAME })}
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span
            className="text-14 font-medium"
            style={{ color: 'var(--settings-section-title)' }}
          >
            {GOOGLE_GEMINI_SUBSCRIPTION_NAME}
          </span>
          <span className="text-12" style={{ color: 'var(--text-tertiary)' }}>
            {t(
              showPathChooser
                ? 'settings.providers.wizard.googleGeminiSubscription.planSubtitle'
                : 'settings.providers.wizard.googleGeminiSubscription.subtitle',
            )}
          </span>
        </div>
      </div>

      {showPathChooser && (
        <div
          role="radiogroup"
          aria-label={t('settings.providers.wizard.googleGeminiSubscription.pathGroupLabel')}
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
          data-testid="google-gemini-path-chooser"
        >
          <button
            ref={antigravityRadioRef}
            data-settings-search-action="Select Antigravity plugin path for Google AI subscription"
            data-testid="google-gemini-path-antigravity"
            type="button"
            role="radio"
            aria-checked={pathMode === 'antigravity'}
            tabIndex={pathMode === 'antigravity' ? 0 : -1}
            onClick={() => selectPath('antigravity')}
            onKeyDown={(event) => handleRadioKeyDown(event, 'antigravity')}
            className={cn(
              'flex flex-col gap-2 rounded-xl border p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              pathMode === 'antigravity'
                ? 'border-[var(--settings-menu-border-selected)] bg-[var(--settings-menu-bg-selected)]'
                : 'border-[var(--border-default)] bg-[var(--surface-elevated)] hover:bg-[var(--settings-menu-bg-hover)]',
            )}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span
                  className="text-13 font-medium"
                  style={{ color: 'var(--settings-section-title)' }}
                >
                  {t('settings.providers.wizard.googleGeminiSubscription.pathAntigravity.title')}
                </span>
                {hasConnectedProviders ? (
                  <Badge tone="outline" size="xs">
                    <span
                      aria-hidden="true"
                      className="mr-0.5 h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: 'var(--remote-status-ready)' }}
                    />
                    {t('settings.providers.pill.connected')}
                  </Badge>
                ) : (
                  <Badge tone="neutral" size="xs">
                    {t('settings.providers.wizard.googleGeminiSubscription.recommendedBadge')}
                  </Badge>
                )}
              </div>
              <Check
                size={15}
                aria-hidden="true"
                className={cn(
                  'mt-0.5 shrink-0 text-[var(--settings-menu-text-selected)]',
                  pathMode !== 'antigravity' && 'invisible',
                )}
              />
            </div>
            <p className="text-12 leading-snug" style={{ color: 'var(--text-secondary)' }}>
              {t('settings.providers.wizard.googleGeminiSubscription.pathAntigravity.desc')}
            </p>
            <ul className="mt-auto flex flex-col gap-1 pt-0.5 text-11" style={{ color: 'var(--text-tertiary)' }}>
              <li className="flex items-center gap-1.5">
                <Check size={11} aria-hidden="true" className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
                <span>{t('settings.providers.wizard.googleGeminiSubscription.pathAntigravity.point1')}</span>
              </li>
              <li className="flex items-center gap-1.5">
                <Check size={11} aria-hidden="true" className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
                <span>{t('settings.providers.wizard.googleGeminiSubscription.pathAntigravity.point2')}</span>
              </li>
            </ul>
          </button>

          <button
            ref={apiCreditsRadioRef}
            data-settings-search-action="Select monthly API credits path for Google AI Pro and Ultra"
            data-testid="google-gemini-path-api-credits"
            type="button"
            role="radio"
            aria-checked={pathMode === 'api-credits'}
            tabIndex={pathMode === 'api-credits' ? 0 : -1}
            onClick={() => selectPath('api-credits')}
            onKeyDown={(event) => handleRadioKeyDown(event, 'api-credits')}
            className={cn(
              'flex flex-col gap-2 rounded-xl border p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              pathMode === 'api-credits'
                ? 'border-[var(--settings-menu-border-selected)] bg-[var(--settings-menu-bg-selected)]'
                : 'border-[var(--border-default)] bg-[var(--surface-elevated)] hover:bg-[var(--settings-menu-bg-hover)]',
            )}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span
                  className="text-13 font-medium"
                  style={{ color: 'var(--settings-section-title)' }}
                >
                  {t('settings.providers.wizard.googleGeminiSubscription.pathApiCredits.title')}
                </span>
              </div>
              <Check
                size={15}
                aria-hidden="true"
                className={cn(
                  'mt-0.5 shrink-0 text-[var(--settings-menu-text-selected)]',
                  pathMode !== 'api-credits' && 'invisible',
                )}
              />
            </div>
            <p className="text-12 leading-snug" style={{ color: 'var(--text-secondary)' }}>
              {t('settings.providers.wizard.googleGeminiSubscription.pathApiCredits.desc')}
            </p>
            <ul className="mt-auto flex flex-col gap-1 pt-0.5 text-11" style={{ color: 'var(--text-tertiary)' }}>
              <li className="flex items-center gap-1.5">
                <Check size={11} aria-hidden="true" className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
                <span className="tabular-nums">
                  {t('settings.providers.wizard.googleGeminiSubscription.pathApiCredits.point1')}
                </span>
              </li>
              <li className="flex items-center gap-1.5">
                <Check size={11} aria-hidden="true" className="shrink-0" style={{ color: 'var(--text-secondary)' }} />
                <span>{t('settings.providers.wizard.googleGeminiSubscription.pathApiCredits.point2')}</span>
              </li>
            </ul>
          </button>
        </div>
      )}

      {pathMode === 'api-credits' && onUseApiKey ? (
        <GoogleAiMonthlyCreditsPanel onContinueApiKey={onUseApiKey} />
      ) : (
        <div
          data-testid="google-gemini-antigravity-panel"
          className="flex flex-col gap-3 rounded-xl border p-3.5"
          style={{
            borderColor: 'var(--border-default)',
            backgroundColor: 'var(--surface-elevated)',
          }}
        >
          {!readyGhost && (
            <>
              {setupState.phase === 'idle' && !disabledApprovedGhost && (
                <>
                  <div className="flex flex-wrap items-center gap-1.5 text-12">
                    {ANTIGRAVITY_SETUP_STEPS.map((stepKey, index) => (
                      <span key={stepKey} className="inline-flex items-center gap-1.5">
                        {index > 0 && (
                          <ChevronRight
                            size={12}
                            aria-hidden="true"
                            style={{ color: 'var(--text-tertiary)' }}
                          />
                        )}
                        <span
                          aria-hidden="true"
                          className="flex h-[18px] w-[18px] items-center justify-center rounded-full text-10 font-medium tabular-nums"
                          style={{
                            backgroundColor: 'var(--surface-chip)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {index + 1}
                        </span>
                        <span style={{ color: 'var(--text-secondary)' }}>
                          {t(`settings.providers.wizard.googleGeminiSubscription.setupSteps.${stepKey}`)}
                        </span>
                      </span>
                    ))}
                  </div>
                  <p className="text-12 leading-relaxed" style={{ color: 'var(--text-tertiary)' }}>
                    {t('settings.providers.wizard.googleGeminiSubscription.subtitle')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <Button
                      data-settings-search-action="Install the Antigravity plugin for Google Gemini subscription"
                      variant="cta"
                      size="lg"
                      type="button"
                      onClick={() => void runSetup()}
                    >
                      {t('settings.providers.wizard.googleGeminiSubscription.installAction')}
                    </Button>
                  </div>
                </>
              )}

              {setupState.phase === 'idle' && disabledApprovedGhost && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    data-settings-search-action="Enable the installed Antigravity plugin for Google Gemini subscription"
                    variant="cta"
                    size="lg"
                    type="button"
                    onClick={() => void runSetup()}
                  >
                    {t('settings.ghosts.detail.enable')}
                  </Button>
                </div>
              )}

              {(setupState.phase === 'resolving' || setupState.phase === 'enabling') && (
                <div
                  role="status"
                  className="flex items-center gap-2 text-13"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <Spinner size={14} />
                  <span>
                    {t(
                      setupState.phase === 'enabling'
                        ? 'settings.providers.wizard.googleGeminiSubscription.enabling'
                        : 'settings.providers.wizard.googleGeminiSubscription.preparing',
                    )}
                  </span>
                </div>
              )}

              {setupState.phase === 'installing' &&
                (installProgress?.awaitingConsent ? (
                  <div
                    role="status"
                    className="flex items-center gap-2 text-13"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <Spinner size={14} />
                    <span>{t('settings.providers.wizard.googleGeminiSubscription.awaitingConsent')}</span>
                  </div>
                ) : installProgress ? (
                  <DownloadMeter
                    label="Antigravity"
                    progress={installProgress.download}
                    error={installProgress.failure}
                  />
                ) : (
                  <div
                    role="status"
                    className="flex items-center gap-2 text-13"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    <Spinner size={14} />
                    <span>{t('settings.providers.wizard.googleGeminiSubscription.installing')}</span>
                  </div>
                ))}

              {setupState.phase === 'cancelled' && (
                <>
                  <p className="text-13" style={{ color: 'var(--text-secondary)' }}>
                    {t('settings.providers.wizard.googleGeminiSubscription.cancelledNote')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      data-settings-search-action="Install the Antigravity plugin for Google Gemini subscription"
                      variant="cta"
                      size="lg"
                      type="button"
                      onClick={() => void runSetup()}
                    >
                      {t('settings.providers.wizard.googleGeminiSubscription.installAction')}
                    </Button>
                  </div>
                </>
              )}

              {setupState.phase === 'needs-plugin-page' && (
                <>
                  <ErrorNotice message={t(setupState.messageKey)} />
                  <div className="flex flex-wrap items-center gap-2">
                    {onOpenPluginPage && (
                      <Button
                        data-settings-search-action="Open the Antigravity plugin settings page"
                        variant="secondary"
                        size="lg"
                        type="button"
                        onClick={() => onOpenPluginPage(setupState.ghostInstanceId)}
                      >
                        {t('settings.providers.plugin.openPlugin')}
                      </Button>
                    )}
                  </div>
                </>
              )}

              {setupState.phase === 'error' && (
                <>
                  <ErrorNotice message={t(setupState.messageKey)} />
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      data-settings-search-action="Retry installing the Antigravity plugin"
                      variant="cta"
                      size="lg"
                      type="button"
                      onClick={() => void runSetup()}
                    >
                      {t('settings.providers.wizard.retryPlugin')}
                    </Button>
                  </div>
                </>
              )}
            </>
          )}

          {readyGhost && (!engine || engine.availability.state === 'unknown') && (
            <div
              role="status"
              className="flex items-center gap-2 text-13"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Spinner size={14} />
              <span>{t('settings.providers.wizard.googleGeminiSubscription.detecting')}</span>
            </div>
          )}

          {readyGhost && supportsNativeSignIn && (
            <>
              {checkingAccounts ? (
                <div
                  role="status"
                  className="flex items-center gap-2 text-12"
                  style={{ color: 'var(--text-tertiary)' }}
                >
                  <Spinner size={13} />
                  <span>{t('subscriptionAccounts.signIn.checking')}</span>
                </div>
              ) : choosingPlacement && !signingIn && placementTargets.length > 0 ? (
                <SignInPlacementChoice
                  targets={placementTargets}
                  onBack={() => setChoosingPlacement(false)}
                  onContinue={(into) => {
                    setChoosingPlacement(false);
                    void startGoogleSignIn(
                      into === null ? { mode: 'create' } : { mode: 'add', providerId: into },
                    );
                  }}
                />
              ) : (
                <>
                  {accountsReadFailed && (
                    <div
                      role="alert"
                      className="flex flex-wrap items-center gap-2 text-12"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <span>{t('subscriptionAccounts.signIn.checkFailed')}</span>
                      <Button
                        data-settings-search-action="Retry checking Google Gemini subscription accounts"
                        size="sm"
                        variant="secondary"
                        type="button"
                        disabled={signingIn}
                        onClick={() => setAccountReadAttempt((value) => value + 1)}
                      >
                        {t('subscriptionAccounts.signIn.retry')}
                      </Button>
                    </div>
                  )}

                  {hasConnectedProviders && (
                    <div
                      data-testid="google-gemini-connected-accounts"
                      className="flex flex-col gap-2 rounded-lg border p-3"
                      style={{
                        borderColor: 'var(--border-default)',
                        backgroundColor: 'var(--surface)',
                      }}
                    >
                      <span className="text-12 font-medium" style={{ color: 'var(--text-secondary)' }}>
                        {t('settings.providers.wizard.googleGeminiSubscription.connectedHeading')}
                      </span>
                      {readyAccounts.map((account, index) => (
                        <div key={account.id} className="flex items-center gap-2 text-13">
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: 'var(--remote-status-ready)' }}
                          />
                          <span
                            className="min-w-0 flex-1 truncate"
                            style={{ color: 'var(--settings-section-title)' }}
                          >
                            {account.label?.trim() ||
                              account.identity?.trim() ||
                              t('providerGroup.member.accountFallback', { index: index + 1 })}
                          </span>
                          {(account.planDisplayName || account.plan) && (
                            <Badge tone="outline" size="xs">
                              {account.planDisplayName || account.plan}
                            </Badge>
                          )}
                        </div>
                      ))}
                      {connectedSeparateEngines.map((item) => (
                        <div key={item.providerId} className="flex items-center gap-2 text-13">
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: 'var(--remote-status-ready)' }}
                          />
                          <span
                            className="min-w-0 flex-1 truncate"
                            style={{ color: 'var(--settings-section-title)' }}
                          >
                            {item.name}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    {hasConnectedProviders ? (
                      <>
                        <Button
                          data-settings-search-action="Finish adding Google Gemini subscription"
                          variant="cta"
                          size="lg"
                          type="button"
                          disabled={signingIn}
                          onClick={finish}
                        >
                          {t('settings.providers.wizard.finish')}
                        </Button>
                        {signingIn ? (
                          <Button
                            data-settings-search-action="Cancel pending Google account sign-in"
                            variant="secondary"
                            size="lg"
                            type="button"
                            onClick={cancelGoogleSignIn}
                          >
                            <Spinner size={13} />
                            {t('settings.providers.button.cancel')}
                          </Button>
                        ) : (
                          <Button
                            data-settings-search-action="Sign in to another Google account"
                            variant="secondary"
                            size="lg"
                            type="button"
                            onClick={handleSignIn}
                          >
                            {t('settings.providers.wizard.googleGeminiSubscription.addAnotherAccount')}
                          </Button>
                        )}
                      </>
                    ) : signingIn ? (
                      <Button
                        data-settings-search-action="Cancel pending Google account sign-in"
                        variant="secondary"
                        size="lg"
                        type="button"
                        onClick={cancelGoogleSignIn}
                      >
                        <Spinner size={13} />
                        {t('settings.providers.button.cancel')}
                      </Button>
                    ) : (
                      <Button
                        data-settings-search-action="Sign in with a Google account for Google Gemini subscription"
                        variant="cta"
                        size="lg"
                        type="button"
                        disabled={!basePool && placementTargets.length === 0}
                        onClick={handleSignIn}
                      >
                        {t('settings.providers.wizard.googleGeminiSubscription.signInWithGoogle')}
                      </Button>
                    )}
                  </div>

                  {signingIn && (
                    <p className="text-12" style={{ color: 'var(--text-tertiary)' }}>
                      {t('settings.providers.wizard.googleGeminiSubscription.signingInHint')}
                    </p>
                  )}
                </>
              )}
            </>
          )}

          {readyGhost &&
            engine &&
            (engine.availability.state === 'unavailable' || canFinishLegacySetup) && (
              <>
                {engine.availability.state === 'unavailable' && (
                  <p className="text-13" style={{ color: 'var(--text-secondary)' }}>
                    {t('settings.providers.wizard.googleGeminiSubscription.cliSetupHint')}
                  </p>
                )}
                {readyGhost.manifest.settingsHtml && (
                  <div
                    className="overflow-hidden rounded-lg border"
                    style={{ borderColor: 'var(--border-default)' }}
                  >
                    <Suspense
                      fallback={
                        <div
                          role="status"
                          className="flex items-center gap-2 p-4 text-13"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          <Spinner size={14} />
                          <span>{t('settings.providers.wizard.pluginLoading')}</span>
                        </div>
                      }
                    >
                      <GhostSettingsWebview
                        key={readyInstance}
                        ghost={readyGhost}
                        title={t('settings.ghosts.detail.settingsTitle', {
                          name: readyGhost.manifest.name,
                        })}
                        appearance="plugin"
                      />
                    </Suspense>
                  </div>
                )}
                {canFinishLegacySetup && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      data-settings-search-action="Finish adding Google Gemini subscription"
                      variant="cta"
                      size="lg"
                      type="button"
                      onClick={finish}
                    >
                      {t('settings.providers.wizard.finish')}
                    </Button>
                  </div>
                )}
              </>
            )}
        </div>
      )}
    </div>
  );
}
