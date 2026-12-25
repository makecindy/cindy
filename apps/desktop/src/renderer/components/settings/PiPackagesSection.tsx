import { Button } from '@/components/ui/button';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Puzzle, RefreshCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type {
  PiPackageMutationAction,
  PiPackageMutationResult,
  PiPackageResourceKind,
  PiPackageResourceView,
  PiPackageRuntimeRequirement,
  PiPackageView,
} from '@/../shared/piPackages';
import { isRelativeLocalPiPackageSource } from '@/../shared/piPackages';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import { SettingsBlock, SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { SettingsTextInput } from './SettingsTextInput';

const CARD_CLASS = cn(
  'flex flex-col overflow-hidden rounded-xl',
  'bg-[var(--settings-theme-card-bg)]',
  'border border-[var(--settings-theme-card-border)]',
);

const ICON_ACTION_CLASS = cn(
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg',
  'text-[var(--settings-section-desc)] transition-colors hover:bg-sidebar-item-hover',
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
  'disabled:cursor-not-allowed disabled:opacity-50',
);

const PACKAGE_RECOVERY_KEYS = {
  'check-credentials': 'settings.piPackages.recovery.check-credentials',
  'check-permissions': 'settings.piPackages.recovery.check-permissions',
  'check-network': 'settings.piPackages.recovery.check-network',
  'check-source': 'settings.piPackages.recovery.check-source',
  'check-version': 'settings.piPackages.recovery.check-version',
  'check-runtime': 'settings.piPackages.recovery.check-runtime',
  'free-disk-space': 'settings.piPackages.recovery.free-disk-space',
  'check-build-dependencies': 'settings.piPackages.recovery.check-build-dependencies',
  'refresh-package-state': 'settings.piPackages.recovery.refresh-package-state',
  'inspect-state-before-retry': 'settings.piPackages.recovery.inspect-state-before-retry',
} as const satisfies Record<NonNullable<PiPackageMutationResult['diagnostics']>[number]['recovery'], string>;

function packageRecoveryKey(recovery: unknown) {
  return typeof recovery === 'string' && Object.prototype.hasOwnProperty.call(PACKAGE_RECOVERY_KEYS, recovery)
    ? PACKAGE_RECOVERY_KEYS[recovery as keyof typeof PACKAGE_RECOVERY_KEYS]
    : PACKAGE_RECOVERY_KEYS['inspect-state-before-retry'];
}

function packageFailureMessage(message: string, t: ReturnType<typeof useTranslation>['t']): string {
  const offset = message.lastIndexOf(' {');
  if (offset < 0) return message;
  try {
    const diagnostic = JSON.parse(message.slice(offset + 1));
    if (!diagnostic || !['prepare', 'native-command'].includes(diagnostic.phase)
      || !['failed', 'timed-out', 'unknown'].includes(diagnostic.outcome)) {
      return t('settings.piPackages.operationFailed');
    }
    const statusKey = diagnostic.outcome === 'timed-out'
      ? 'settings.piPackages.failure.commandTimedOut'
      : diagnostic.outcome === 'unknown'
        ? 'settings.piPackages.failure.commandUnknown'
        : diagnostic.phase === 'prepare'
          ? 'settings.piPackages.failure.commandNotStarted'
          : 'settings.piPackages.failure.commandFailed';
    return `${t(statusKey)} ${t(packageRecoveryKey(diagnostic.recovery))}`;
  } catch {
    return t('settings.piPackages.operationFailed');
  }
}

type PiPackagesLoadState = 'loading' | 'ready' | 'error';

interface PiPackageBusyOperation {
  action: PiPackageMutationAction;
  packageId: string;
}

function packageRowId(pkg: PiPackageView): string {
  return pkg.mutationTarget ?? pkg.source;
}

function resourceLabel(
  kind: PiPackageResourceKind,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  return t(`settings.piPackages.resources.${kind}`);
}

function resourceStatusKey(resource: PiPackageResourceView): string {
  if (resource.kind === 'extension' && resource.compatibility === 'supported')
    return 'extensionSupported';
  return resource.compatibility;
}

function ResourceCompatibilityDetails({ resource }: { resource: PiPackageResourceView }) {
  const { t } = useTranslation();
  return (
    <div className="rounded-lg border border-[var(--settings-theme-card-border)] px-3 py-2.5">
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-12 font-medium text-[var(--settings-section-sublabel)]">
            {resourceLabel(resource.kind, t)} · <span className="font-mono">{resource.name}</span>
          </p>
        </div>
        <span className="shrink-0 text-11 text-[var(--settings-section-desc)]">
          {t(`settings.piPackages.status.${resourceStatusKey(resource)}`)}
        </span>
      </div>
      {resource.compatibilityIssues && resource.compatibilityIssues.length > 0 && (
        <div className="mt-2 flex flex-col gap-1 text-11 leading-[1.45] text-[var(--settings-section-desc)]">
          {resource.compatibilityIssues.map((issue) => (
            <p key={issue}>{t(`settings.piPackages.issues.${issue}`)}</p>
          ))}
          {resource.detectedApis && resource.detectedApis.length > 0 && (
            <p className="break-all font-mono">
              {t('settings.piPackages.detectedApis', { apis: resource.detectedApis.join(', ') })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function RuntimeRequirementDetails({ requirement }: { requirement: PiPackageRuntimeRequirement }) {
  const { t } = useTranslation();
  if (requirement.compatible === true) return null;
  return (
    <div className="rounded-lg border border-[var(--settings-theme-card-border)] px-3 py-2.5">
      <p className="text-12 font-medium text-[var(--settings-section-sublabel)]">
        {t('settings.piPackages.runtimeRequirementTitle')}
      </p>
      <p className="mt-1 text-11 leading-[1.45] text-[var(--settings-section-desc)]">
        {requirement.reason === 'legacy-runtime-package'
          ? t('settings.piPackages.runtimeLegacyPackage', {
              packageName: requirement.packageName,
            })
          : requirement.compatible === false
            ? t('settings.piPackages.runtimeMismatch', {
                packageName: requirement.packageName,
                range: requirement.range,
                currentVersion: requirement.currentVersion,
              })
            : t('settings.piPackages.runtimeUnknown', {
                packageName: requirement.packageName,
                range: requirement.range,
              })}
      </p>
    </div>
  );
}

function packageCompatibilityNoticeCount(pkg: PiPackageView): number {
  const resourceNotices = pkg.resources.filter(
    (resource) =>
      resource.compatibility !== 'supported' || Boolean(resource.compatibilityIssues?.length),
  ).length;
  const runtimeNotices =
    pkg.runtimeRequirements?.filter((requirement) => requirement.compatible !== true).length ?? 0;
  return resourceNotices + runtimeNotices + (pkg.warning ? 1 : 0);
}

const piPackagesCache = createOwnerScopedLruCache<string, { available: boolean; packages: PiPackageView[] }>(4);
const PI_PACKAGES_CACHE_KEY = 'local';

export function PiPackagesSection() {
  const { t } = useTranslation();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const cachedPiPackages = piPackagesCache.get(PI_PACKAGES_CACHE_KEY, owner);
  const [source, setSource] = useState('');
  const [packages, setPackages] = useState<PiPackageView[]>(() => cachedPiPackages?.packages ?? []);
  const [available, setAvailable] = useState(() => cachedPiPackages?.available ?? true);
  const [loadState, setLoadState] = useState<PiPackagesLoadState>(() => (cachedPiPackages ? 'ready' : 'loading'));
  const [busy, setBusy] = useState<PiPackageBusyOperation | null>(null);
  const [expandedSources, setExpandedSources] = useState<Set<string>>(() => new Set());
  const mountedRef = useRef(false);
  const hasLoadedRef = useRef(Boolean(cachedPiPackages));
  const loadGenerationRef = useRef(0);
  const mutationInFlightRef = useRef(false);
  const tRef = useRef(t);
  tRef.current = t;

  const load = useCallback(async () => {
    const generation = ++loadGenerationRef.current;
    const owner = getDataOwnerGeneration();
    if (!hasLoadedRef.current) setLoadState('loading');
    try {
      const result = await window.electronAPI.maker.listPiPackages();
      if (!mountedRef.current || generation !== loadGenerationRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      hasLoadedRef.current = true;
      piPackagesCache.set(PI_PACKAGES_CACHE_KEY, { available: result.available, packages: result.packages }, owner);
      setAvailable(result.available);
      setPackages(result.packages);
      setLoadState('ready');
    } catch {
      if (!mountedRef.current || generation !== loadGenerationRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      setLoadState('error');
      toast.error(tRef.current('settings.piPackages.operationFailed'));
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    const unsubscribe = window.electronAPI.maker.onPiPackagesChanged(() => {
      void load();
    });
    return () => {
      mountedRef.current = false;
      loadGenerationRef.current += 1;
      unsubscribe();
    };
  }, [load]);

  const loadedOwnerRef = useRef(owner);
  useEffect(() => {
    if (loadedOwnerRef.current === owner) return;
    loadedOwnerRef.current = owner;
    const cached = piPackagesCache.get(PI_PACKAGES_CACHE_KEY, owner);
    hasLoadedRef.current = Boolean(cached);
    setPackages(cached?.packages ?? []);
    setAvailable(cached?.available ?? true);
    setLoadState(cached ? 'ready' : 'loading');
    setExpandedSources(new Set());
    void load();
  }, [owner, load]);

  const runMutation = async (
    action: PiPackageMutationAction,
    packageSource: string,
    options?: { enabled?: boolean; mutationTarget?: string },
  ): Promise<boolean> => {
    if (mutationInFlightRef.current) return false;
    mutationInFlightRef.current = true;
    setBusy({ action, packageId: options?.mutationTarget ?? packageSource });
    try {
      const result = await window.electronAPI.maker.mutatePiPackage({
        action,
        source: packageSource,
        ...options,
      });
      if (mountedRef.current) {
        loadGenerationRef.current += 1;
        hasLoadedRef.current = true;
        setLoadState(result.projectionUnavailable ? 'error' : 'ready');
        if (!result.projectionUnavailable) {
          setAvailable(result.available);
          setPackages(result.packages);
        }
        if (action === 'install' && result.affectedPackage?.enabled) setSource('');
      }
      if (action === 'install' && result.nativeCommandSucceeded !== true
        && result.affectedPackage?.enabled !== true) {
        toast.error(t('settings.piPackages.operationFailed'));
        return false;
      }
      const successKey =
        action === 'install' && result.affectedPackage?.enabled
          ? 'settings.piPackages.success.installEnabled'
          : action === 'remove'
            ? 'settings.piPackages.success.settingsRemove'
            : action === 'set-enabled' && options?.enabled === false
              ? 'settings.piPackages.success.settingsDisable'
              : `settings.piPackages.success.${action}`;
      if (result.runtimeConvergence === 'partial') {
        toast.error(t('settings.piPackages.failure.runtimeConvergencePartial'));
      } else {
        toast.success(t(successKey));
      }
      if (result.projectionUnavailable) {
        toast.error(t('settings.piPackages.failure.stateUnavailable'));
      }
      const diagnostic = result.diagnostics?.find((entry) => entry.phase === 'cindy-analysis');
      if (diagnostic) {
        const recoveryKey = packageRecoveryKey(diagnostic.recovery);
        toast.error(`${t('settings.piPackages.warning.analysisIncomplete')} ${t(recoveryKey)}`);
      }
      return true;
    } catch (error) {
      const ipcError = extractIpcError(error);
      if (ipcError?.code === 'MUTATION_CANCELLED') return false;
      toast.error(
        ipcError?.code === 'PI_PACKAGE_MUTATION_FAILED'
          ? packageFailureMessage(ipcError.message, t)
          : t('settings.piPackages.operationFailed'),
      );
      return false;
    } finally {
      mutationInFlightRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  };

  const installSource = source.trim();
  const empty = useMemo(
    () => loadState === 'ready' && available && packages.length === 0,
    [available, loadState, packages],
  );
  const toggleDetails = (packageSource: string) => {
    setExpandedSources((current) => {
      const next = new Set(current);
      if (next.has(packageSource)) next.delete(packageSource);
      else next.add(packageSource);
      return next;
    });
  };
  return (
    <SettingsSection
      variant="page"
      title={t('settings.piPackages.title')}
      description={t('settings.piPackages.description')}
    >

      <SettingsSection
        aria-labelledby="pi-extension-install-title"
        titleId="pi-extension-install-title"
        title={t('settings.piPackages.installSectionTitle')}
        description={t('settings.piPackages.installSectionDescription')}
      >
        <SettingsCard>
          <SettingsBlock className="flex items-center gap-2">
            <SettingsTextInput
              value={source}
              onChange={setSource}
              placeholder={t('settings.piPackages.sourcePlaceholder')}
              size="md"
              mono
              className="min-w-0 flex-1"
            />
            <Button
              variant="secondary"
              size="md"
              compact
              loading={busy?.action === 'install'}
              type="button"
              disabled={loadState === 'loading' || !available || !installSource || Boolean(busy)}
              onClick={() => {
                if (isRelativeLocalPiPackageSource(installSource)) {
                  toast.error(t('settings.piPackages.relativePathUnsupported'));
                  return;
                }
                void runMutation('install', installSource);
              }}
              aria-busy={busy?.action === 'install'}
            >
              {busy?.action === 'install' ? <Spinner size={14} /> : <Puzzle size={14} />}
              {t('settings.piPackages.install')}
            </Button>
          </SettingsBlock>
          <SettingsBlock>
            <p className="text-12 leading-[1.45] text-[var(--settings-section-desc)]">
              {t('settings.piPackages.inspectionHint')}
            </p>
          </SettingsBlock>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        aria-labelledby="pi-extension-installed-title"
        titleId="pi-extension-installed-title"
        title={t('settings.piPackages.installedSectionTitle')}
      >

        {loadState === 'loading' && (
          <div
            role="status"
            className="flex items-center justify-center gap-2 rounded-xl border border-[var(--settings-theme-card-border)] px-5 py-8 text-12 text-[var(--settings-section-desc)]"
          >
            <Spinner size={15} />
            {t('settings.piPackages.loading')}
          </div>
        )}

        {loadState === 'error' && (
          <div
            role="alert"
            className="flex flex-col items-center gap-3 rounded-xl border border-[var(--settings-theme-card-border)] px-5 py-8 text-center"
          >
            <p className="text-12 leading-[1.45] text-[var(--settings-section-desc)]">
              {t('settings.piPackages.loadFailed')}
            </p>
            <Button variant="secondary" size="md" compact type="button" onClick={() => void load()}>
              <RefreshCw size={14} />
              {t('settings.piPackages.retry')}
            </Button>
          </div>
        )}

        {loadState === 'ready' && !available && (
          <p className="text-12 text-[var(--settings-section-desc)]">
            {t('settings.piPackages.piUnavailable')}
          </p>
        )}

        {empty && (
          <div className="rounded-xl border border-dashed border-[var(--settings-theme-card-border)] px-5 py-8 text-center">
            <p className="text-12 text-[var(--settings-section-desc)]">
              {t('settings.piPackages.empty')}
            </p>
          </div>
        )}

        <div className={packages.length > 0 ? CARD_CLASS : undefined}>
          {packages.map((pkg) => {
            const mutationTargetOption = pkg.mutationTarget
              ? { mutationTarget: pkg.mutationTarget }
              : {};
            const rowId = packageRowId(pkg);
            const packageBusy = busy?.packageId === rowId;
            const packageManageable = pkg.manageable !== false;
            const packageCanToggle = packageManageable && pkg.canToggle !== false;
            const expanded = expandedSources.has(rowId);
            const noticeCount = packageCompatibilityNoticeCount(pkg);
            return (
              <div
                key={rowId}
                className="border-b border-[var(--settings-theme-card-border)] last:border-b-0"
              >
                <div className="flex min-h-11 items-center gap-1.5 px-3 py-1">
                  <button
                    type="button"
                    onClick={() => toggleDetails(rowId)}
                    aria-expanded={expanded}
                    className="flex min-w-0 flex-1 items-baseline gap-2 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                  >
                    <span className="truncate text-13 font-medium text-[var(--settings-section-sublabel)]">
                      {pkg.name}
                    </span>
                    {pkg.version && (
                      <span className="shrink-0 text-11 text-[var(--settings-section-desc)]">
                        v{pkg.version}
                      </span>
                    )}
                  </button>
                  <span
                    aria-hidden="true"
                    className="hidden shrink-0 text-11 text-[var(--settings-section-desc)] xl:block"
                  >
                    {!packageManageable
                      ? t('settings.piPackages.rowStatus.unmanageable')
                      : noticeCount > 0
                        ? t('settings.piPackages.rowStatus.noticeCount', { count: noticeCount })
                        : t('settings.piPackages.rowStatus.compatible')}
                  </span>
                  {packageManageable && noticeCount > 0 && (
                    <>
                      <span
                        className="flex shrink-0 items-center text-[var(--warning-fg)] xl:hidden"
                        title={t('settings.piPackages.rowStatus.noticeCount', {
                          count: noticeCount,
                        })}
                        aria-hidden="true"
                      >
                        <AlertTriangle size={14} />
                      </span>
                      <span className="sr-only">
                        {t('settings.piPackages.rowStatus.noticeCount', { count: noticeCount })}
                      </span>
                    </>
                  )}
                  {packageBusy && (
                    <span
                      role="status"
                      aria-label={t('settings.piPackages.operationInProgress', { name: pkg.name })}
                      className="flex shrink-0 text-[var(--settings-section-desc)]"
                    >
                      <Spinner size={14} />
                    </span>
                  )}
                  <Switch
                    checked={pkg.enabled}
                    disabled={Boolean(busy) || !packageCanToggle}
                    onCheckedChange={(enabled) => {
                      void runMutation('set-enabled', pkg.source, {
                        ...mutationTargetOption,
                        enabled,
                      });
                    }}
                    aria-label={t('settings.piPackages.toggleAria', { name: pkg.name })}
                  />
                  <button
                    type="button"
                    disabled={Boolean(busy) || !packageManageable}
                    onClick={() => void runMutation('update', pkg.source, mutationTargetOption)}
                    aria-label={t('settings.piPackages.updateAria', { name: pkg.name })}
                    aria-busy={packageBusy && busy?.action === 'update'}
                    className={ICON_ACTION_CLASS}
                  >
                    <RefreshCw size={14} />
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(busy) || !packageManageable}
                    onClick={() => void runMutation('remove', pkg.source, mutationTargetOption)}
                    aria-label={t('settings.piPackages.removeAria', { name: pkg.name })}
                    aria-busy={packageBusy && busy?.action === 'remove'}
                    className={ICON_ACTION_CLASS}
                  >
                    <Trash2 size={14} />
                  </button>
                  <button
                    type="button"
                    onClick={() => toggleDetails(rowId)}
                    aria-expanded={expanded}
                    aria-label={
                      expanded
                        ? t('settings.piPackages.collapseDetails', { name: pkg.name })
                        : t('settings.piPackages.showDetails', { name: pkg.name })
                    }
                    className={ICON_ACTION_CLASS}
                  >
                    {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                  </button>
                </div>

                {expanded && (
                  <div className="flex flex-col gap-2 border-t border-[var(--settings-theme-card-border)] bg-[var(--surface-elevated-soft)] px-4 py-3">
                    <p className="break-all font-mono text-11 text-[var(--settings-section-desc)]">
                      {pkg.source}
                    </p>
                    {pkg.resources.map((resource, index) => (
                      <ResourceCompatibilityDetails
                        key={`${resource.kind}:${resource.name}:${index}`}
                        resource={resource}
                      />
                    ))}
                    {pkg.runtimeRequirements?.map((requirement) => (
                      <RuntimeRequirementDetails
                        key={`${requirement.packageName}:${requirement.range}`}
                        requirement={requirement}
                      />
                    ))}
                    {pkg.warning && (
                      <span className="text-12 text-[var(--settings-section-desc)]">
                        {t(`settings.piPackages.warning.${pkg.warning}`)}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </SettingsSection>
    </SettingsSection>
  );
}
