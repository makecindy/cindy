/**
 * Get-started guide (docs/product-rules/first-run-guide.md): one window that leads a person
 * through only the steps that apply to them — earlier-version data that was brought over,
 * what Cindy is, migrating from another computer, connecting a model, and bringing in what
 * other AI tools on this computer already hold.
 *
 * Every step reuses an existing capability (Migration Assistant, the provider connect flow and
 * its detection, task import, teammate import). Steps that are finished on another page park the guide and
 * leave a small bar to come back; nothing here installs, writes settings or stores secrets.
 */
import { Children, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Archive,
  ArrowRight,
  Check,
  ChevronRight,
  Compass,
  Download,
  KeyRound,
  Laptop,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react';

import { presetDisplayName, type ProviderView } from '@cindy/model-providers';
import { IMPORT_SOURCE_NAMES } from '@cindy/maker-shared/import-source-marks';
import type { CompanionImportSource } from '@cindy/maker-shared/companion-import';

import { ThemeBrandLockup } from '@/components/branding/ThemeBrandLockup';
import { at, GuideCover } from '@/components/feature-intro/GuideCover';
import { ImportSourceMark } from '@/components/icons/ImportSourceMark';
import { CustomProviderIcon } from '@/components/icons/CustomProviderIcon';
import { hasProviderLogo, ProviderLogoMark, type ProviderLogoRouting } from '@/components/icons/ProviderLogoMark';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { canAccessBillingSettings } from '@/components/settings/billingVisibility';
import { estimateMinutes, useFormatSize } from '@/components/settings/SessionImportSection';
import { useProviderSubscriptionCard } from '@/components/settings/useProviderSubscriptionCard';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { useAuth } from '@/contexts/AuthContext';
import { billingApi } from '@/features/billing/api';
import { BILLING_CURRENCY, formatBillingAmount } from '@/features/billing/money';
import {
  getSetupMigrationWalkthrough,
  openSetupMigration,
  subscribeSetupMigrationStateChanged,
  useSetupMigrationDialog,
  type SetupMigrationOpenOptions,
} from '@/features/setup-migration/setupMigrationStore';
import { checklistRoute } from '@/features/setup-migration/checklistRoute';
import { startChecklistWalkthrough } from '@/features/setup-migration/SetupMigrationChecklist';
import { useProviderOnboarding, type ProviderOnboardingRow } from '@/hooks/useProviderOnboarding';
import { useProviders } from '@/hooks/useProviders';
import { useSignInToCindy } from '@/hooks/useSignInToCindy';
import { providerMonogram } from '@/lib/providerModels';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { cn } from '@/lib/utils';
import { themeService } from '@/themes/theme-service';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { localCliDisplayName } from '../../../shared/localCliDetect';
import {
  IMPORT_CONFIRM_BYTES,
  IMPORT_CONFIRM_COUNT,
  type ImportCandidate,
  type ImportJobView,
  type ImportScanResult,
  type ImportSourceId,
} from '../../../shared/sessionImport';
import type { ModelAccessBalance } from '../../../shared/modelAccess';
import type {
  SetupMigrationPreviewSummary,
  SetupMigrationSource,
  SetupMigrationState,
} from '../../../shared/setupMigration';
import {
  closeFirstRunGuide,
  firstRunGuideSteps,
  parkFirstRunGuide,
  parkFirstRunGuideForConnection,
  updateFirstRunGuideConnections,
  resumeFirstRunGuide,
  useFirstRunGuide,
  type FirstRunGuideContext,
  type FirstRunGuideStepId,
} from './firstRunGuideStore';

/** Named provider rows on the model step, so the two cards stay on one screen. */
const MODEL_ROWS = 3;
/** Local detection that has not answered by now is treated as "nothing found". */
const DETECTION_TIMEOUT_MS = 10000;
/** Show up to 50 recent active tasks in the scrollable picker inside the fixed guide modal. */
const RECENT_TASKS_LIMIT = 50;
/** Direct-open task shortcuts shown on the Finish step once imported tasks are ready. */
const FINISH_READY_LIMIT = 3;
const COMPANION_SOURCE_NAMES: Record<CompanionImportSource['kind'], string> = {
  openclaw: 'OpenClaw',
  hermes: 'Hermes',
  'grok-bot': 'Grok Bot',
};

interface SourceTasks {
  source: ImportSourceId;
  keys: string[];
  bytes: number;
}

/** Tasks the guide can import in one go: listed, readable, and with their folder still there. */
function tasksBySource(scan: ImportScanResult | null): SourceTasks[] {
  const groups = new Map<ImportSourceId, SourceTasks>();
  for (const candidate of scan?.candidates ?? []) {
    if (candidate.hidden || candidate.unsupportedVersion || candidate.missingDir) continue;
    const group = groups.get(candidate.source) ?? { source: candidate.source, keys: [], bytes: 0 };
    group.keys.push(candidate.key);
    group.bytes += candidate.sizeBytes;
    groups.set(candidate.source, group);
  }
  return [...groups.values()].sort((a, b) => b.keys.length - a.keys.length);
}

/** Most recently updated importable tasks across all detected tools (default unchecked). */
function recentTasksOf(scan: ImportScanResult | null): ImportCandidate[] {
  return (scan?.candidates ?? [])
    .filter((candidate) => !candidate.hidden && !candidate.unsupportedVersion && !candidate.missingDir)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, RECENT_TASKS_LIMIT);
}

function isoOf(ms: number): string | undefined {
  return ms > 0 ? new Date(ms).toISOString() : undefined;
}

function withTimeout<T>(work: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(fallback), DETECTION_TIMEOUT_MS);
    work
      .then(resolve, () => resolve(fallback))
      .finally(() => window.clearTimeout(timer));
  });
}

export function FirstRunGuide() {
  const guide = useFirstRunGuide();
  if (!guide.open || isSecondaryWindow() || isSidebarWindow()) return null;
  return (
    <FirstRunGuideBody
      key={guide.session}
      context={guide}
      parked={guide.parked}
      importedCompanions={guide.importedCompanions}
    />
  );
}

function FirstRunGuideBody({
  context,
  parked,
  importedCompanions,
}: {
  context: FirstRunGuideContext;
  parked: boolean;
  importedCompanions: readonly string[];
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { mode, user } = useAuth();
  const signInToCindy = useSignInToCindy();
  const onboarding = useProviderOnboarding({ loadPresets: true, dismissible: false, always: true });
  // The cover's brand block follows the active theme, like the new-task page.
  const [theme, setTheme] = useState(() => themeService.getCurrentTheme());
  useEffect(() => themeService.onDidChangeTheme(setTheme), []);
  const { confirm } = useConfirmDialog();
  const formatSize = useFormatSize();
  const { providers, loading: providersLoading } = useProviders();
  const migrationDialogOpen = useSetupMigrationDialog().open;

  const hasModel = providers.some((provider) => provider.connected);
  const [scan, setScan] = useState<ImportScanResult | null | undefined>(undefined);
  const [companions, setCompanions] = useState<CompanionImportSource[] | undefined>(undefined);
  const [migrationState, setMigrationState] = useState<SetupMigrationState | null>(null);
  const [detectedSource, setDetectedSource] = useState<SetupMigrationPreviewSummary | null>(
    () => context.recommendedSource ?? null,
  );
  const [otherDesktops, setOtherDesktops] = useState<SetupMigrationSource[]>(
    () => context.otherDesktops ?? [],
  );
  const [rechecking, setRechecking] = useState(false);
  const [steps, setSteps] = useState<FirstRunGuideStepId[] | null>(null);
  const [index, setIndex] = useState(0);
  const [importTab, setImportTab] = useState<'recent' | 'source'>('recent');
  /** Both recent-active and by-tool selections start unchecked by default. */
  const [selectedRecentKeys, setSelectedRecentKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [checkedSources, setCheckedSources] = useState<ReadonlySet<ImportSourceId>>(() => new Set());
  const [importState, setImportState] = useState<'idle' | 'starting' | 'started' | 'failed'>('idle');
  const [activeJob, setActiveJob] = useState<ImportJobView | null>(null);
  const openedAtRef = useRef(Date.now());
  const startedJobIdRef = useRef<string | null>(null);
  const wasParkedRef = useRef(parked);
  /** undefined = not read yet; null = this account has no readable balance (shown without it). */
  const [balance, setBalance] = useState<ModelAccessBalance | null | undefined>(undefined);
  const parkedLocationRef = useRef<string | null>(null);

  const sourceTasks = useMemo(() => tasksBySource(scan ?? null), [scan]);
  const recentTasks = useMemo(() => recentTasksOf(scan ?? null), [scan]);
  const totalTaskCount = useMemo(
    () => sourceTasks.reduce((total, group) => total + group.keys.length, 0),
    [sourceTasks],
  );
  const step = steps?.[index] ?? null;
  const stepRef = useRef(step);
  useEffect(() => {
    stepRef.current = step;
  }, [step]);

  // Keep live progress synchronized for imports launched inside the guide or after returning from Settings.
  useEffect(() => {
    const off = window.electronAPI?.localDb?.sessionImport?.onProgress?.((view) => {
      if (startedJobIdRef.current && view.requestId !== startedJobIdRef.current) return;
      if (!startedJobIdRef.current && view.startedAt < openedAtRef.current) return;
      startedJobIdRef.current = view.requestId;
      setActiveJob(view);
      setImportState('started');
    });
    return () => { off?.(); };
  }, []);

  // When resuming from Settings → Session Import, sync active job state and refresh available candidates.
  useEffect(() => {
    const resumed = wasParkedRef.current && !parked;
    wasParkedRef.current = parked;
    if (!resumed || stepRef.current !== 'import') return;
    let cancelled = false;
    const sessionImportApi = window.electronAPI?.localDb?.sessionImport;
    void sessionImportApi?.status?.().then((view) => {
      if (cancelled || !view) return;
      if (startedJobIdRef.current === view.requestId || view.startedAt >= openedAtRef.current) {
        startedJobIdRef.current = view.requestId;
        setActiveJob(view);
        setImportState('started');
      }
    }).catch(() => undefined);
    void sessionImportApi?.scan?.({ force: true }).then((result) => {
      if (cancelled || !result) return;
      setScan(result);
      const validKeys = new Set(recentTasksOf(result).map((item) => item.key));
      setSelectedRecentKeys((current) => new Set([...current].filter((key) => validKeys.has(key))));
      const validSources = new Set(tasksBySource(result).map((group) => group.source));
      setCheckedSources((current) => new Set([...current].filter((source) => validSources.has(source))));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [parked]);

  // Read-only detection on this computer; each read is independent and may be absent.
  useEffect(() => {
    let cancelled = false;
    const api = window.electronAPI;
    void withTimeout<ImportScanResult | null>(
      Promise.resolve().then(() => api.localDb.sessionImport.scan()),
      null,
    ).then((result) => { if (!cancelled) setScan(result); });
    void withTimeout<CompanionImportSource[]>(
      Promise.resolve().then(() => api.companionImport.sources()),
      [],
    ).then((result) => { if (!cancelled) setCompanions(result); });
    return () => { cancelled = true; };
  }, []);

  const refreshMigration = useCallback(() => {
    window.electronAPI?.setupMigration?.state().then(setMigrationState).catch(() => {});
  }, []);
  useEffect(() => {
    refreshMigration();
    return subscribeSetupMigrationStateChanged(refreshMigration);
  }, [refreshMigration]);

  // Decide the steps once, when detection has answered; they do not shift under the person.
  useEffect(() => {
    if (steps || providersLoading || scan === undefined || companions === undefined) return;
    const nextSteps = firstRunGuideSteps(context, {
      cloud: mode === 'cloud',
      hadModel: hasModel,
      hasLocalContent: tasksBySource(scan).length > 0 || companions.length > 0,
    });
    setSteps(nextSteps);
    if (context.initialStep) {
      const targetIndex = nextSteps.indexOf(context.initialStep);
      if (targetIndex >= 0) setIndex(targetIndex);
    }
  }, [companions, context, hasModel, mode, providersLoading, scan, steps]);

  // A step action that leads to another page (connect a model, pick tasks, import a
  // teammate) parks the guide instead of covering the page it just opened.
  const lastLocationKey = useRef(location.key);
  useEffect(() => {
    if (location.key === lastLocationKey.current) return;
    lastLocationKey.current = location.key;
    if (stepRef.current === 'models' || stepRef.current === 'import') parkFirstRunGuide();
  }, [location.key]);

  // The handoff coordinator owns completion. Credential pushes cannot finish a dialog.
  useEffect(() => {
    if (!parked) return;
    if (step === 'models') updateFirstRunGuideConnections(
      providers.filter(provider => provider.connected).map(provider => provider.id),
    );
    if (step === 'migration' && !migrationDialogOpen) {
      refreshMigration();
      const currentLocation = `${location.pathname}${location.search}`;
      const navigatedAway = parkedLocationRef.current !== null && currentLocation !== parkedLocationRef.current;
      // Do not pop the guide back over Settings when the user just jumped into a checklist item
      // or started the checklist walkthrough from Migration Assistant.
      if (getSetupMigrationWalkthrough() === null && !navigatedAway) {
        resumeFirstRunGuide();
      }
    }
  }, [providers, location.pathname, location.search, migrationDialogOpen, parked, refreshMigration, step]);

  const canOpenBilling = canAccessBillingSettings({ mode, membershipKind: user?.membershipKind ?? null });
  // The official service's balance, read once when the model step is first shown. Only personal
  // accounts have one; a failed read simply leaves the card without the number.
  const balanceRequested = useRef(false);
  useEffect(() => {
    if (step !== 'models' || !canOpenBilling || balanceRequested.current) return;
    balanceRequested.current = true;
    billingApi
      .getBalance()
      .then(setBalance)
      .catch(() => setBalance(null));
    // This read belongs to the guide instance, not the currently visible step.
    // Account changes close the instance; React discards its late state updates.
  }, [canOpenBilling, step]);

  const goNext = () => setIndex((current) => Math.min(current + 1, (steps?.length ?? 1) - 1));
  const goBack = () => setIndex((current) => Math.max(current - 1, 0));

  const openMigration = (options?: SetupMigrationOpenOptions) => {
    parkedLocationRef.current = `${location.pathname}${location.search}`;
    parkFirstRunGuide();
    openSetupMigration(options);
  };

  const recheckSources = async () => {
    if (rechecking) return;
    setRechecking(true);
    try {
      const result = await window.electronAPI?.setupMigration?.firstRunGuide?.({ recheck: true });
      if (result?.show) {
        setDetectedSource(result.recommendedSource ?? null);
        setOtherDesktops(result.otherDesktops ?? []);
      }
    } catch {
      // Keep the current view when a transient re-probe fails.
    } finally {
      setRechecking(false);
    }
  };

  const selectedRecentTasks = useMemo(
    () => recentTasks.filter((candidate) => selectedRecentKeys.has(candidate.key)),
    [recentTasks, selectedRecentKeys],
  );
  const selectedSourceGroups = useMemo(
    () => sourceTasks.filter((group) => checkedSources.has(group.source)),
    [sourceTasks, checkedSources],
  );
  const selectedKeys = importTab === 'recent'
    ? selectedRecentTasks.map((candidate) => candidate.key)
    : selectedSourceGroups.flatMap((group) => group.keys);
  const selectedBytes = importTab === 'recent'
    ? selectedRecentTasks.reduce((total, candidate) => total + candidate.sizeBytes, 0)
    : selectedSourceGroups.reduce((total, group) => total + group.bytes, 0);

  const startImport = async () => {
    if (selectedKeys.length === 0 || importState === 'starting') return;
    if (selectedKeys.length > IMPORT_CONFIRM_COUNT || selectedBytes > IMPORT_CONFIRM_BYTES) {
      const accepted = await confirm({
        title: t('settings.sessionImport.confirm.title', { count: selectedKeys.length }),
        description: t('settings.sessionImport.confirm.body', {
          minutes: estimateMinutes(selectedKeys.length, selectedBytes),
          size: formatSize(selectedBytes),
        }),
        confirmText: t('settings.sessionImport.importCount', { count: selectedKeys.length }),
        cancelText: t('settings.sessionImport.confirm.cancel'),
      });
      if (!accepted) return;
    }
    setImportState('starting');
    try {
      const view = await window.electronAPI.localDb.sessionImport.start(selectedKeys);
      if (view?.requestId) {
        startedJobIdRef.current = view.requestId;
        setActiveJob(view);
      }
      setImportState('started');
    } catch {
      setImportState('failed');
    }
  };

  const finish = () => {
    closeFirstRunGuide();
    navigate('/cc-agent/new');
  };

  const openImportedSession = (sessionId: string) => {
    closeFirstRunGuide();
    navigate(`/cc-agent/${sessionId}`);
  };

  const returning = context.migration || context.legacyMigrated || Boolean(context.hasOtherDesktops);
  const title = t(returning ? 'firstRunGuide.title.returning' : 'firstRunGuide.title.new');
  const migrationDone = migrationState?.lastRun ?? null;
  const pendingChecklist = migrationDone?.checklist.filter((item) => !item.done).length ?? 0;
  const nativeToolsFound = sourceTasks.some((group) => group.source === 'claude' || group.source === 'codex' || group.source === 'pi')
    || (scan?.sources ?? []).some((source) => source.id === 'claude' || source.id === 'codex' || source.id === 'pi');
  const readyImportedItems = useMemo(
    () => (activeJob?.items ?? []).filter((item) => item.status === 'ready' && Boolean(item.sessionId)),
    [activeJob],
  );
  const activeJobTotal = activeJob?.items.length ?? 0;
  const activeJobDone = useMemo(
    () => (activeJob?.items ?? []).filter((item) => item.status !== 'queued' && item.status !== 'running').length,
    [activeJob],
  );
  const jobRunning = activeJob?.status === 'running';

  const startPendingChecklist = () => {
    if (!migrationDone) return;
    closeFirstRunGuide();
    startChecklistWalkthrough(migrationDone.checklist, (item) => navigate(checklistRoute(item)));
  };

  if (parked) {
    // The Migration Assistant is a modal of its own; the bar would only sit behind it.
    if (migrationDialogOpen || !step) return null;
    return (
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-float-top flex justify-center px-4">
        <div
          role="status"
          className="pointer-events-auto flex w-full max-w-[520px] items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2.5 text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)]"
        >
          <Compass size={16} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-[var(--text-secondary)]" />
          <span className="min-w-0 flex-1 truncate text-13">
            {t('firstRunGuide.resume.label', { step: t(`firstRunGuide.steps.${step}`) })}
          </span>
          <Button variant="secondary" size="sm" compact onClick={resumeFirstRunGuide}>
            {t('firstRunGuide.resume.back')}
          </Button>
          <button
            type="button"
            onClick={closeFirstRunGuide}
            aria-label={t('firstRunGuide.close')}
            title={t('firstRunGuide.close')}
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  const billingLocale = i18n.resolvedLanguage ?? i18n.language;
  const money = (amount: string) => formatBillingAmount(amount, BILLING_CURRENCY, billingLocale);
  const paidBalance = balance ? Number(balance.planCredits) > 0 || Number(balance.purchasedCredits) > 0 : false;
  const giftedBalance = balance ? Number(balance.promotionalCredits) > 0 : false;

  const goConnect = (id: string | null) => {
    parkFirstRunGuideForConnection(providers.filter(provider => provider.connected).map(provider => provider.id));
    navigate(id ? `/settings?tab=providers&connect=${encodeURIComponent(id)}` : '/settings?tab=providers&wizard=1');
  };
  const connectedRows = providers.filter((provider) => provider.connected && provider.id !== 'xd').slice(0, MODEL_ROWS);

  const providerRow = (row: ProviderOnboardingRow) => {
    const id = row.kind === 'builtin' ? row.provider.id : row.preset.id;
    const name = row.kind === 'builtin' ? row.provider.name : presetDisplayName(row.preset, i18n.language);
    return (
      <OptionRow
        key={id}
        icon={providerIcon(id, name, row.kind === 'builtin' ? row.provider.routing : undefined)}
        label={name}
        sub={t(row.kind === 'builtin' ? 'onboarding.connectProvider.oauthSub' : 'onboarding.connectProvider.presetSub')}
        onClick={() => goConnect(id)}
      />
    );
  };

  let body: ReactNode;
  /** The step has nothing left to do, so the footer offers "Next" rather than "Skip". */
  let settled = true;
  if (!step) {
    body = (
      <div className="flex h-full items-center justify-center gap-2 text-13 text-[var(--confirm-desc)]">
        <Spinner size={14} />
        {t('firstRunGuide.preparing')}
      </div>
    );
  } else if (step === 'legacy') {
    body = (
      <Centered>
        <StepHero icon={Archive} title={t('firstRunGuide.legacy.title')} body={t('firstRunGuide.legacy.body')} centered />
        <p className="max-w-[420px] text-center text-12 leading-relaxed text-[var(--confirm-desc)]">{t('firstRunGuide.legacy.note')}</p>
        <Button
          variant="secondary"
          size="md"
          type="button"
          onClick={() => {
            parkFirstRunGuide();
            navigate('/settings?tab=providers');
          }}
        >
          {t('firstRunGuide.legacy.openSettings')}
        </Button>
      </Centered>
    );
  } else if (step === 'intro') {
    body = null;
  } else if (step === 'migration') {
    settled = migrationDone !== null;
    const summaryChips = detectedSource
      ? (
          [
            ['plugins', detectedSource.plugins],
            ['skills', detectedSource.skills],
            ['providers', detectedSource.providers],
            ['mcpServers', detectedSource.mcpServers],
            ['sshHosts', detectedSource.sshHosts],
            ['settings', detectedSource.settings],
          ] as const
        )
          .filter(([, count]) => count > 0)
          .map(([kind, count]) => ({
            kind,
            label: t(`firstRunGuide.migration.summary.${kind}`, { count }),
          }))
      : [];
    const hasUnavailableDesktops = !detectedSource && (Boolean(context.hasOtherDesktops) || otherDesktops.length > 0);
    body = (
      <Centered>
        <div className="flex items-center gap-4" aria-hidden="true">
          <ComputerMark
            label={detectedSource?.name ?? t('firstRunGuide.migration.from')}
            muted={!detectedSource}
          />
          <ArrowRight size={18} strokeWidth={1.6} className="text-[var(--text-tertiary)]" />
          <ComputerMark label={t('firstRunGuide.migration.to')} />
        </div>
        <div className="flex max-w-[440px] flex-col items-center gap-1.5 text-center">
          <p className="text-20 font-medium leading-snug text-[var(--confirm-title)]">{t('firstRunGuide.migration.title')}</p>
          <p className="text-14 leading-relaxed text-[var(--confirm-desc)]">
            {detectedSource
              ? t('firstRunGuide.migration.readyBody', { name: detectedSource.name })
              : hasUnavailableDesktops
                ? t('firstRunGuide.migration.unavailableBody')
                : t(context.migration ? 'firstRunGuide.migration.body' : 'firstRunGuide.migration.manualBody')}
          </p>
        </div>
        {!migrationDone && summaryChips.length > 0 ? (
          <div className="flex max-w-[440px] flex-wrap justify-center gap-1.5">
            {summaryChips.map((chip) => (
              <Badge key={chip.kind} tone="outline">
                {chip.label}
              </Badge>
            ))}
          </div>
        ) : null}
        {!migrationDone && hasUnavailableDesktops && otherDesktops.length > 0 ? (
          <ul className="flex w-full max-w-[440px] flex-col rounded-xl border border-[var(--border-default)] px-3.5 py-1 text-left">
            {otherDesktops.slice(0, 3).map((desktop) => (
              <li
                key={desktop.deviceId}
                className="flex flex-col gap-0.5 border-b border-[var(--border-default)] py-2 text-12 last:border-b-0"
              >
                <span className="truncate font-medium text-[var(--confirm-title)]">{desktop.name}</span>
                <span className="leading-relaxed text-[var(--confirm-desc)]">
                  {desktop.unavailable
                    ? t(`setupMigration.source.unavailable.${desktop.unavailable}`)
                    : t('setupMigration.source.ready')}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {migrationDone ? (
          <DoneLine>
            {t('firstRunGuide.migration.done', { name: migrationDone.sourceName })}
            {pendingChecklist > 0 ? ` · ${t('setupMigration.settings.pending', { count: pendingChecklist })}` : ''}
          </DoneLine>
        ) : null}
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {migrationDone ? (
            <>
              {pendingChecklist > 0 ? (
                <Button variant="cta" size="lg" type="button" onClick={startPendingChecklist}>
                  {t('firstRunGuide.migration.finishChecklist', { count: pendingChecklist })}
                </Button>
              ) : null}
              <Button variant="secondary" size="lg" type="button" onClick={() => openMigration()}>
                {t('setupMigration.settings.start')}
              </Button>
            </>
          ) : detectedSource ? (
            <>
              <Button
                variant="cta"
                size="lg"
                type="button"
                onClick={() => openMigration({
                  initialDeviceId: detectedSource.deviceId,
                  initialSourceName: detectedSource.name,
                  autoPreview: true,
                })}
              >
                {t('firstRunGuide.migration.startFrom', { name: detectedSource.name })}
              </Button>
              {otherDesktops.length > 1 ? (
                <Button variant="secondary" size="lg" tone="quiet" type="button" onClick={() => openMigration()}>
                  {t('firstRunGuide.migration.chooseOther')}
                </Button>
              ) : null}
            </>
          ) : hasUnavailableDesktops ? (
            <>
              <Button variant="cta" size="lg" type="button" loading={rechecking} onClick={() => void recheckSources()}>
                {t('firstRunGuide.migration.recheck')}
              </Button>
              <Button variant="secondary" size="lg" type="button" onClick={() => openMigration()}>
                {t('setupMigration.settings.start')}
              </Button>
            </>
          ) : (
            <Button variant="cta" size="lg" type="button" onClick={() => openMigration()}>
              {t('setupMigration.settings.start')}
            </Button>
          )}
        </div>
      </Centered>
    );
  } else if (step === 'models') {
    settled = hasModel;
    body = (
      <Stagger className="flex flex-col gap-3">
        <StepHero icon={Sparkles} title={t('firstRunGuide.models.title')} body={t('firstRunGuide.models.body')} />
        {/* Cindy AI comes with the account: there is nothing to turn on. Without an account the
            card offers sign-in; an account with no official service (organization-managed) omits it. */}
        {mode !== 'cloud' || onboarding.xdProvider ? (
          <OptionCard
            icon={providerIcon('xd', 'Cindy AI')}
            title={onboarding.xdProvider?.name ?? t('onboarding.connectProvider.cindy.title')}
            badge={t('firstRunGuide.models.cindy.badge')}
            body={t('firstRunGuide.models.cindy.body')}
          >
            {mode === 'cloud' ? (
              <div className="flex flex-wrap items-end justify-between gap-2">
                {balance ? (
                  // What is in the account now. A balance made only of gifted credit is named as
                  // free and for trying; once the person has paid, it is their available balance.
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-20 font-medium leading-[1.4] tabular-nums text-[var(--confirm-title)]">
                      {money(balance.available)}
                    </span>
                    <span className="text-12 leading-relaxed text-[var(--confirm-desc)]">
                      {!paidBalance && giftedBalance
                        ? t('firstRunGuide.models.cindy.freeBalance')
                        : giftedBalance
                          ? `${t('billing.balance.title')} · ${t('billing.balance.promotional')} ${money(balance.promotionalCredits)}`
                          : t('billing.balance.title')}
                    </span>
                  </div>
                ) : canOpenBilling && balance === undefined ? (
                  <Spinner size={14} className="text-[var(--confirm-desc)]" />
                ) : (
                  <DoneLine>{t('firstRunGuide.models.cindy.active')}</DoneLine>
                )}
                {canOpenBilling ? (
                  <Button variant="secondary" size="sm" tone="quiet" compact type="button" onClick={() => navigate('/settings?tab=billing')}>
                    {t('billing.sidebar')}
                  </Button>
                ) : null}
              </div>
            ) : (
              <div>
                <Button variant="secondary" size="md" type="button" onClick={() => void signInToCindy()}>
                  {t('onboarding.connectProvider.cindy.loginTitle')}
                </Button>
              </div>
            )}
          </OptionCard>
        ) : null}
        <OptionCard
          icon={<KeyRound size={16} strokeWidth={1.8} aria-hidden="true" />}
          title={t('firstRunGuide.models.own.title')}
          badge={t('firstRunGuide.models.own.badge')}
          body={t('firstRunGuide.models.own.body')}
          action={(
            <Button
              variant="secondary"
              size="sm"
              tone="quiet"
              compact
              type="button"
              onClick={() => goConnect(null)}
            >
              <KeyRound size={13} aria-hidden="true" />
              {t('firstRunGuide.models.own.more')}
            </Button>
          )}
        >
          <div className="flex flex-col">
            {/* What is already connected leads, in the same row form as what can be added. */}
            {connectedRows.map((provider) => (
              <ConnectedProviderRow key={`connected-${provider.id}`} provider={provider} onClick={() => goConnect(provider.id)} />
            ))}
            {onboarding.detectedRows.slice(0, Math.max(0, MODEL_ROWS - connectedRows.length)).map(({ provider, detection }) => (
              <OptionRow
                key={`detected-${provider.id}`}
                icon={providerIcon(provider.id, provider.name, provider.routing)}
                label={provider.name}
                badge={t('onboarding.connectProvider.detectedLabel')}
                sub={t('settings.providers.detect.hintLoggedIn', { cli: localCliDisplayName(detection.cli) })}
                onClick={() => goConnect(provider.id)}
              />
            ))}
            {onboarding.primaryRows
              .filter((row) => row.kind !== 'builtin' || !row.provider.connected)
              // A few named rows at most; everything else is one step away in the last row.
              .slice(0, Math.max(0, MODEL_ROWS - connectedRows.length - onboarding.detectedRows.length))
              .map(providerRow)}
          </div>
        </OptionCard>
      </Stagger>
    );
  } else if (step === 'import') {
    const hasTaskImport = sourceTasks.length > 0 || importState === 'started';
    const nothing = !hasTaskImport && (companions?.length ?? 0) === 0;
    settled = nothing || importState === 'started' || importedCompanions.length > 0;
    const controlsLocked = importState === 'starting' || importState === 'started';
    body = (
      <Stagger className="flex flex-col gap-3">
        <StepHero
          icon={Download}
          title={t('firstRunGuide.import.title')}
          body={t(nothing ? 'firstRunGuide.import.empty' : 'firstRunGuide.import.body')}
        />
        {hasTaskImport ? (
          <section className="rounded-xl border border-[var(--border-default)] px-4 py-3" aria-label={t('firstRunGuide.import.tasksHeading')}>
            {/* Actions sit beside the heading so the scrollable task picker and the buddies card stay on one screen. */}
            <SectionHeading
              title={t('firstRunGuide.import.tasksHeading')}
              hint={t('firstRunGuide.import.tasksHint')}
              action={importState === 'started' ? null : (
                <>
                  <Button variant="secondary" size="sm" tone="quiet" compact type="button" onClick={() => navigate('/settings?tab=import')}>
                    {t('firstRunGuide.import.pick')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    disabled={selectedKeys.length === 0}
                    loading={importState === 'starting'}
                    onClick={() => void startImport()}
                  >
                    {selectedKeys.length > 0
                      ? t('settings.sessionImport.importCount', { count: selectedKeys.length })
                      : t('settings.sessionImport.import')}
                  </Button>
                </>
              )}
            />
            {sourceTasks.length > 0 && <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <SegmentedControl
                role="tablist"
                aria-label={t('firstRunGuide.import.viewModeAria')}
                density="sm"
                disabled={controlsLocked}
                value={importTab}
                onValueChange={setImportTab}
                options={[
                  { value: 'recent', label: t('firstRunGuide.import.recentTab', { count: recentTasks.length }) },
                  { value: 'source', label: t('firstRunGuide.import.byToolTab', { count: totalTaskCount }) },
                ]}
              />
              {selectedKeys.length > 0 && !controlsLocked ? (
                <button
                  type="button"
                  onClick={() => {
                    if (importTab === 'recent') setSelectedRecentKeys(new Set());
                    else setCheckedSources(new Set());
                  }}
                  className="text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {t('firstRunGuide.import.clearSelection')}
                </button>
              ) : null}
            </div>}

            {sourceTasks.length === 0 ? null : importTab === 'recent' ? (
              <ul className="mt-2 flex max-h-[228px] flex-col overflow-y-auto [scrollbar-gutter:stable]">
                {recentTasks.map((candidate) => {
                  const id = `first-run-recent-${candidate.key}`;
                  const titleText = candidate.title || t('settings.sessionImport.untitled');
                  const sourceName = IMPORT_SOURCE_NAMES[candidate.source] ?? candidate.source;
                  const projectLabel = candidate.dialogue
                    ? t('settings.sessionImport.dialogue')
                    : candidate.groupName;
                  const timeIso = isoOf(candidate.updatedAt);
                  return (
                    <li
                      key={candidate.key}
                      className="flex min-h-10 items-center gap-2.5 border-b border-[var(--border-default)] py-1.5 text-13 text-[var(--confirm-title)] last:border-b-0"
                    >
                      <Checkbox
                        id={id}
                        checked={selectedRecentKeys.has(candidate.key)}
                        disabled={controlsLocked}
                        onChange={(event) => {
                          const next = event.target.checked;
                          setSelectedRecentKeys((current) => {
                            const updated = new Set(current);
                            if (next) updated.add(candidate.key);
                            else updated.delete(candidate.key);
                            return updated;
                          });
                        }}
                      />
                      <label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                        <ImportSourceMark source={candidate.source} size={15} className="shrink-0 text-[var(--text-secondary)]" />
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-13 leading-snug text-[var(--confirm-title)]">{titleText}</span>
                          <span className="truncate text-12 leading-snug text-[var(--confirm-desc)]">
                            {projectLabel ? `${sourceName} · ${projectLabel}` : sourceName}
                          </span>
                        </span>
                      </label>
                      {timeIso ? (
                        <time
                          dateTime={timeIso}
                          className="shrink-0 whitespace-nowrap tabular-nums text-12 text-[var(--confirm-desc)]"
                        >
                          {formatSidebarTime(timeIso, t)}
                        </time>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ul className="mt-2 flex max-h-[228px] flex-col overflow-y-auto [scrollbar-gutter:stable]">
                {sourceTasks.map((group) => {
                  const id = `first-run-import-${group.source}`;
                  return (
                    <li key={group.source} className="flex min-h-9 items-center gap-2.5 border-b border-[var(--border-default)] text-14 text-[var(--confirm-title)] last:border-b-0">
                      <Checkbox
                        id={id}
                        checked={checkedSources.has(group.source)}
                        disabled={controlsLocked}
                        onChange={(event) => {
                          const next = event.target.checked;
                          setCheckedSources((current) => {
                            const updated = new Set(current);
                            if (next) updated.add(group.source);
                            else updated.delete(group.source);
                            return updated;
                          });
                        }}
                      />
                      <label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                        <ImportSourceMark source={group.source} size={16} className="shrink-0 text-[var(--text-secondary)]" />
                        <span className="truncate">{IMPORT_SOURCE_NAMES[group.source] ?? group.source}</span>
                      </label>
                      <span className="shrink-0 tabular-nums text-12 text-[var(--confirm-desc)]">
                        {group.keys.length} · {formatSize(group.bytes)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}

            {importState === 'started' ? (
              <div className="mt-2.5 flex flex-col gap-1.5">
                {jobRunning && activeJobTotal > 0 ? (
                  <>
                    <div className="flex items-center justify-between gap-2 text-12 text-[var(--confirm-desc)]">
                      <span className="inline-flex items-center gap-1.5">
                        <Spinner size={12} />
                        {t('firstRunGuide.import.runningProgress', { done: activeJobDone, total: activeJobTotal })}
                      </span>
                      <span className="tabular-nums">{activeJobDone} / {activeJobTotal}</span>
                    </div>
                    <div
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={activeJobTotal}
                      aria-valuenow={activeJobDone}
                      className="h-1 overflow-hidden rounded-full bg-[var(--surface-chip)]"
                    >
                      <i
                        className="block h-full origin-left rounded-full bg-[var(--text-secondary)] transition-transform duration-[var(--motion-enter)]"
                        style={{ transform: `scaleX(${activeJobTotal ? activeJobDone / activeJobTotal : 0})` }}
                      />
                    </div>
                  </>
                ) : !jobRunning && readyImportedItems.length > 0 ? (
                  <DoneLine>{t('firstRunGuide.import.readySummary', { count: readyImportedItems.length })}</DoneLine>
                ) : (
                  <DoneLine>{t('firstRunGuide.import.started')}</DoneLine>
                )}
              </div>
            ) : null}
            {importState === 'failed' ? (
              <p role="alert" className="mt-2 text-12 text-[var(--text-danger)]">{t('firstRunGuide.import.startFailed')}</p>
            ) : null}
          </section>
        ) : null}
        {companions && companions.length > 0 ? (
          <section className="rounded-xl border border-[var(--border-default)] px-4 py-3" aria-label={t('firstRunGuide.import.teammatesHeading')}>
            <SectionHeading
              title={t('firstRunGuide.import.teammatesHeading')}
              hint={t('firstRunGuide.import.teammatesHint')}
              action={(
                <Button variant="secondary" size="sm" type="button" onClick={() => navigate('/bots/roster?import=1')}>
                  {t('firstRunGuide.import.importTeammate')}
                </Button>
              )}
            />
            <ul className="mt-2 flex flex-col">
              {companions.map((source) => (
                <li key={source.id} className="border-b border-[var(--border-default)] last:border-b-0">
                  <button
                    type="button"
                    onClick={() => navigate(`/bots/roster?import=1&source=${encodeURIComponent(source.id)}`)}
                    className="group flex min-h-9 w-full items-center gap-2.5 rounded-lg px-1 text-left text-14 text-[var(--confirm-title)] transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <span className="min-w-0 flex-1 truncate">{source.name}</span>
                    <span className="shrink-0 text-12 text-[var(--confirm-desc)]">{COMPANION_SOURCE_NAMES[source.kind]}</span>
                    <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)] transition-transform group-hover:translate-x-0.5" />
                  </button>
                </li>
              ))}
            </ul>
            {importedCompanions.length > 0 ? (
              <div className="mt-2">
                <DoneLine>{t('firstRunGuide.import.buddyImported', { count: importedCompanions.length })}</DoneLine>
              </div>
            ) : null}
          </section>
        ) : null}
      </Stagger>
    );
  } else {
    body = (
      <Centered>
        <StepHero icon={Check} title={t('firstRunGuide.finish.title')} centered />
        <ul className="flex max-w-[460px] flex-col gap-2.5">
          {context.legacyMigrated ? <DoneLine as="li">{t('firstRunGuide.finish.legacy')}</DoneLine> : null}
          {migrationDone ? (
            <DoneLine as="li">
              {t('firstRunGuide.migration.done', { name: migrationDone.sourceName })}
              {pendingChecklist > 0 ? ` · ${t('setupMigration.settings.pending', { count: pendingChecklist })}` : ''}
            </DoneLine>
          ) : null}
          {hasModel ? (
            <DoneLine as="li">{t('firstRunGuide.finish.modelReady')}</DoneLine>
          ) : (
            <li className="text-14 leading-relaxed text-[var(--confirm-desc)]">{t('firstRunGuide.finish.modelMissing')}</li>
          )}
          {readyImportedItems.length > 0 ? (
            <DoneLine as="li">{t('firstRunGuide.finish.importReady', { count: readyImportedItems.length })}</DoneLine>
          ) : jobRunning && activeJobTotal > 0 ? (
            <DoneLine as="li">{t('firstRunGuide.finish.importRunning', { done: activeJobDone, total: activeJobTotal })}</DoneLine>
          ) : importState === 'started' ? (
            <DoneLine as="li">{t('firstRunGuide.finish.importStarted')}</DoneLine>
          ) : null}
          {importedCompanions.length > 0 ? (
            <DoneLine as="li">{t('firstRunGuide.finish.buddyImported', { count: importedCompanions.length })}</DoneLine>
          ) : null}
          {nativeToolsFound ? <DoneLine as="li">{t('firstRunGuide.finish.native')}</DoneLine> : null}
        </ul>
        {migrationDone && pendingChecklist > 0 ? (
          <Button variant="secondary" size="md" type="button" onClick={startPendingChecklist}>
            {t('firstRunGuide.migration.finishChecklist', { count: pendingChecklist })}
          </Button>
        ) : null}
        {readyImportedItems.length > 0 ? (
          <div className="w-full max-w-[460px] overflow-hidden rounded-xl border border-[var(--border-default)]">
            {readyImportedItems.slice(0, FINISH_READY_LIMIT).map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => openImportedSession(item.sessionId!)}
                className="group flex min-h-10 w-full items-center gap-2.5 border-b border-[var(--border-default)] px-3.5 py-2 text-left transition-colors last:border-b-0 hover:bg-[var(--surface-hover)]"
              >
                <ImportSourceMark source={item.source} size={15} className="shrink-0 text-[var(--text-secondary)]" />
                <span className="min-w-0 flex-1 truncate text-13 text-[var(--confirm-title)]">
                  {item.title || t('settings.sessionImport.untitled')}
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 text-12 text-[var(--text-secondary)]">
                  {t('settings.sessionImport.result.open')}
                  <ArrowRight size={13} aria-hidden="true" className="transition-transform group-hover:translate-x-0.5" />
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </Centered>
    );
  }

  const last = steps !== null && index === steps.length - 1;
  /** What the cover leads to, so the person knows the guide is short. */
  const upcoming = (steps ?? []).filter((id) => id !== 'intro' && id !== 'finish');
  const closeButton = (
    <Dialog.Close asChild>
      <button
        type="button"
        aria-label={t('firstRunGuide.close')}
        title={t('firstRunGuide.close')}
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
      >
        <X size={14} aria-hidden="true" />
      </button>
    </Dialog.Close>
  );

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) closeFirstRunGuide(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE} />
        <Dialog.Content
          aria-describedby={undefined}
          onPointerDownOutside={(event) => event.preventDefault()}
          style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed inset-0 z-modal m-auto flex h-[min(640px,88vh)] w-[min(640px,calc(100vw-32px))] flex-col overflow-hidden outline-none"
        >
          {step === 'intro' ? (
            // Cover: the one page that carries the brand block and no step chrome.
            <GuideCover
              mark={<ThemeBrandLockup theme={theme} />}
              title={t('firstRunGuide.title.new')}
              lead={t('firstRunGuide.intro.lead')}
              cards={([
                ['work', (start: number) => <WorkVignette start={start} />],
                ['connect', (start: number) => <ModelsVignette start={start} />],
                ['continue', (start: number) => <DevicesVignette start={start} />],
              ] as const).map(([point, scene]) => ({
                id: point,
                title: t(`firstRunGuide.intro.${point}.title`),
                body: t(`firstRunGuide.intro.${point}.body`),
                scene,
              }))}
              action={(
                <Button variant="cta" size="lg" type="button" className="min-w-[168px]" onClick={goNext}>
                  {t('firstRunGuide.intro.start')}
                </Button>
              )}
              note={upcoming.length > 0
                ? [t('firstRunGuide.intro.next'), ...upcoming.map((id) => t(`firstRunGuide.steps.${id}`))].join(' · ')
                : undefined}
              close={closeButton}
            />
          ) : (
            <>
              <div className="flex items-center justify-between gap-3 px-5 pb-3 pt-4">
                <div className="flex min-w-0 items-center gap-4">
                  <Dialog.Title asChild>
                    <h2 className="shrink-0 text-14 font-medium text-[var(--confirm-title)]">{title}</h2>
                  </Dialog.Title>
                  {steps && steps.length > 1 ? (
                    <ol className="flex flex-wrap items-center gap-x-3 gap-y-1.5" aria-label={t('firstRunGuide.stepsLabel')}>
                      {steps.map((id, position) => {
                        const current = position === index;
                        const done = position < index;
                        return (
                          <li
                            key={id}
                            aria-current={current ? 'step' : undefined}
                            className={cn(
                              'flex items-center gap-1.5 text-12',
                              current ? 'text-[var(--confirm-title)]' : 'text-[var(--confirm-desc)]',
                            )}
                          >
                            <span
                              className={cn(
                                'flex h-[18px] w-[18px] items-center justify-center rounded-full border text-10 font-medium',
                                current
                                  ? 'border-[var(--accent-cta-bg)] bg-[var(--accent-cta-bg)] text-[var(--surface-on-card)]'
                                  : done
                                    ? 'border-[var(--surface-chip)] bg-[var(--surface-chip)] text-[var(--text-secondary)]'
                                    : 'border-[var(--border-default)]',
                              )}
                            >
                              {done ? <Check size={10} aria-hidden="true" /> : position + 1}
                            </span>
                            {current ? <span className="font-medium">{t(`firstRunGuide.steps.${id}`)}</span> : null}
                          </li>
                        );
                      })}
                    </ol>
                  ) : null}
                </div>
                {closeButton}
              </div>

              <div key={step ?? 'preparing'} className="min-h-0 flex-1 overflow-y-auto border-y border-[var(--border-default)] px-5 py-4">{body}</div>

              <div className="flex items-center justify-between px-5 pb-4 pt-3">
                {index > 0 ? (
                  <button type="button" onClick={goBack} className="text-13 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                    {t('setupMigration.back')}
                  </button>
                ) : <span />}
                {last ? (
                  readyImportedItems.length > 0 ? (
                    <div className="flex items-center gap-2">
                      <Button variant="secondary" size="lg" type="button" onClick={finish}>
                        {t('firstRunGuide.finish.newBlank')}
                      </Button>
                      <Button
                        variant="cta"
                        size="lg"
                        type="button"
                        onClick={() => openImportedSession(readyImportedItems[0]!.sessionId!)}
                      >
                        {t('firstRunGuide.finish.openImported')}
                      </Button>
                    </div>
                  ) : (
                    <Button variant="cta" size="lg" type="button" onClick={finish}>{t('firstRunGuide.finish.start')}</Button>
                  )
                ) : (
                  <Button variant={settled ? 'cta' : 'secondary'} size="lg" type="button" disabled={!steps} onClick={goNext}>
                    {t(settled ? 'firstRunGuide.next' : 'firstRunGuide.skip')}
                  </Button>
                )}
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function providerIcon(id: string, name: string, routing?: ProviderLogoRouting): ReactNode {
  if (hasProviderLogo(id, routing)) return <ProviderLogoMark providerId={id} routing={routing} size={16} />;
  return <span className="text-13 font-semibold leading-none">{providerMonogram(name)}</span>;
}

/** Neutral icon tile: the only "illustration" the guide uses besides the cover's brand block. */
function IconChip({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-primary)]" aria-hidden="true">
      <Icon size={18} strokeWidth={1.7} />
    </span>
  );
}

/** Cover scene: three tasks are written down and ticked off one after another. */
function WorkVignette({ start }: { start: number }) {
  const widths = ['w-[72%]', 'w-[52%]', 'w-[62%]'];
  return (
    <div className="flex w-[70%] flex-col gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--confirm-bg)] px-2.5 py-2.5">
      {widths.map((width, row) => {
        const written = start + row * 180;
        const last = row === widths.length - 1;
        // The last task is seen running for a moment before it is done as well.
        const done = written + (last ? 380 : 120);
        return (
          <span key={row} className="flex items-center gap-2">
            <span className="relative flex size-[11px] shrink-0 items-center justify-center">
              {last ? (
                <span className="first-run-pop absolute inset-0 flex" style={at(written)}>
                  <span
                    className="first-run-leave size-full rounded-full border-[1.5px] border-[var(--text-tertiary)]"
                    style={at(done)}
                  />
                </span>
              ) : null}
              {/* The wrapper carries the motion: nothing animates on SVG. */}
              <span className="first-run-pop flex" style={at(done)}>
                <Check size={11} strokeWidth={2.2} className="text-[var(--status-success)]" />
              </span>
            </span>
            <span className={cn('first-run-draw h-1.5 rounded-full bg-[var(--border-default)]', width)} style={at(written)} />
          </span>
        );
      })}
    </div>
  );
}

/**
 * Cover scene: three widely known model makers arrive one by one, then a key for everything
 * else. The set is fixed and the same in every edition (owner decision, 2026-11-11); it
 * illustrates "the models you already have" and is not the list of providers offered below.
 */
const COVER_MODEL_MARKS = ['anthropic', 'openai', 'deepseek'] as const;

function ModelsVignette({ start }: { start: number }) {
  const tile = 'first-run-pop flex size-8 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--confirm-bg)] text-[var(--text-primary)]';
  return (
    <div className="flex items-center gap-1.5">
      {COVER_MODEL_MARKS.map((kind, position) => (
        <span key={kind} className={tile} style={at(start + position * 100)}>
          <ProviderLogoMark providerId={kind} logoKind={kind} size={15} />
        </span>
      ))}
      <span className={tile} style={at(start + COVER_MODEL_MARKS.length * 100)}>
        <KeyRound size={14} strokeWidth={1.8} />
      </span>
    </div>
  );
}

/** Cover scene: a task on the computer travels to the phone and continues there. */
function DevicesVignette({ start }: { start: number }) {
  // 迷你屏幕：插画内部的形状，不是控件框（DESIGN.md §5 插画登记）
  const screen = 'flex flex-col justify-center gap-1 rounded border border-[var(--text-tertiary)] bg-[var(--confirm-bg)]';
  // The first line is the same task on both screens; the rest is whatever else is there.
  const lines = (widths: string[], from: number) => widths.map((width, position) => (
    <span
      key={position}
      className={cn('first-run-draw h-1 rounded-full', width, position === 0 ? 'bg-[var(--text-tertiary)]' : 'bg-[var(--border-default)]')}
      style={at(from + position * 60)}
    />
  ));
  const travel = start + 300;
  const phone = travel + 3 * 70;
  return (
    <div className="flex items-end gap-2">
      <span className="first-run-pop flex flex-col items-center gap-0.5" style={at(start)}>
        <span className={cn(screen, 'h-10 w-[62px] px-2')}>{lines(['w-[78%]', 'w-[52%]', 'w-[66%]'], start + 100)}</span>
        <span className="h-[3px] w-[74px] rounded-full bg-[var(--text-tertiary)]" />
      </span>
      <span className="mb-5 flex items-center gap-1">
        {[0, 1, 2].map((dot) => (
          <span key={dot} className="first-run-pop size-1 rounded-full bg-[var(--text-tertiary)]" style={at(travel + dot * 70)} />
        ))}
      </span>
      <span className={cn(screen, 'first-run-pop h-[46px] w-[26px] px-1.5')} style={at(phone)}>
        {lines(['w-full', 'w-[58%]', 'w-[80%]'], phone + 120)}
      </span>
    </div>
  );
}

/** Position in the step's entrance: blocks arrive in reading order, at most six apart. */
function rise(index: number): CSSProperties {
  return { '--rise-index': Math.min(index, 5) } as CSSProperties;
}

/** Lays out a step's blocks and lets each arrive after the one before it (DESIGN.md §14.4). */
function Stagger({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={className}>
      {Children.toArray(children).map((child, position) => (
        <div key={position} className="first-run-rise" style={rise(position)}>{child}</div>
      ))}
    </div>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return <Stagger className="flex min-h-full flex-col items-center justify-center gap-5 py-2">{children}</Stagger>;
}

function StepHero({ icon, title, body, centered = false }: { icon: LucideIcon; title: string; body?: string; centered?: boolean }) {
  return (
    <div className={cn('flex gap-3', centered ? 'max-w-[440px] flex-col items-center text-center' : 'items-start')}>
      <IconChip icon={icon} />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-20 font-medium leading-snug text-[var(--confirm-title)]">{title}</p>
        {body ? <p className="text-14 leading-relaxed text-[var(--confirm-desc)]">{body}</p> : null}
      </div>
    </div>
  );
}

function ComputerMark({ label, muted = false }: { label: string; muted?: boolean }) {
  return (
    <span className="flex w-[124px] flex-col items-center gap-2">
      <span
        className={cn(
          'flex size-14 items-center justify-center rounded-xl border border-[var(--border-default)]',
          muted ? 'text-[var(--text-tertiary)]' : 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
        )}
      >
        <Laptop size={24} strokeWidth={1.5} />
      </span>
      <span className="max-w-full truncate text-center text-12 text-[var(--confirm-desc)]">{label}</span>
    </span>
  );
}

function OptionCard({ icon, title, badge, body, action, children }: {
  icon: ReactNode;
  title: string;
  badge: string;
  body: string;
  /** Sits at the end of the title line, so the card needs no extra row for it. */
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5 rounded-xl border border-[var(--border-default)] px-4 py-3">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-primary)]" aria-hidden="true">
          {icon}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-15 font-medium text-[var(--confirm-title)]">{title}</span>
            <Badge tone="outline">
              {badge}
            </Badge>
            {action ? <span className="ml-auto shrink-0">{action}</span> : null}
          </div>
          <p className="text-13 leading-relaxed text-[var(--confirm-desc)]">{body}</p>
        </div>
      </div>
      {children}
    </section>
  );
}

/**
 * A provider that is already connected: same row as the ones that can be added, with the
 * account and plan the provider settings show for it.
 */
function ConnectedProviderRow({ provider, onClick }: { provider: ProviderView; onClick: () => void }) {
  const { t } = useTranslation();
  const account = useProviderSubscriptionCard(provider);
  const detail = [account?.identity, account?.planLabel].filter(Boolean).join(' · ');
  return (
    <OptionRow
      icon={(
        <CustomProviderIcon svg={provider.customIcon} size={16}>
          {providerIcon(provider.id, provider.name, provider.routing)}
        </CustomProviderIcon>
      )}
      label={provider.name}
      badge={t('firstRunGuide.models.own.connected')}
      sub={detail || undefined}
      onClick={onClick}
    />
  );
}

function OptionRow({ icon, label, sub, badge, onClick }: {
  icon: ReactNode;
  label: string;
  sub?: string;
  badge?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex w-full items-center gap-3 border-t border-[var(--border-default)] px-1 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
    >
      <span className="grid size-7 shrink-0 place-items-center text-[var(--text-secondary)]">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <span className="truncate text-14 font-medium text-[var(--text-primary)]">{label}</span>
          {badge ? (
            <Badge size="xs" tone="outline">
              {badge}
            </Badge>
          ) : null}
        </span>
        {sub ? <span className="truncate text-12 text-[var(--text-tertiary)]">{sub}</span> : null}
      </span>
      <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)] transition-transform group-hover:translate-x-0.5" />
    </button>
  );
}

function SectionHeading({ title, hint, action }: { title: string; hint: string; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-1 basis-[220px] flex-col gap-0.5">
        <span className="text-14 font-medium text-[var(--confirm-title)]">{title}</span>
        <span className="text-12 leading-relaxed text-[var(--confirm-desc)]">{hint}</span>
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

function DoneLine({ children, as: Tag = 'p' }: { children: ReactNode; as?: 'p' | 'li' }) {
  return (
    <Tag className="flex items-start gap-2 text-13 leading-relaxed text-[var(--confirm-title)]">
      <Check size={14} aria-hidden="true" className="mt-[3px] shrink-0 text-[var(--status-success)]" />
      <span className="min-w-0">{children}</span>
    </Tag>
  );
}
