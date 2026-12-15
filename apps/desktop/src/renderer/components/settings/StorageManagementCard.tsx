import { storageManagementCardSettings } from './StorageManagementCard.settings-search';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Folder, RefreshCw } from 'lucide-react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { Select } from '@/components/ui/select';
import { Tip } from '@/components/ui/tooltip';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { getAllDraftAttachmentUrls } from '@/lib/composerDraftStore';
import { acquireAppInteractionLock } from '@/lib/appInteractionLock';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Spinner } from '@/components/ui/spinner';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { SettingsBlock, SettingsCard, SettingsField, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { SettingsTextInput } from './SettingsTextInput';
import { DialogueDirectorySection } from './DialogueDirectorySection';
import { BuddyWorkspaceDirectorySection } from './BuddyWorkspaceDirectorySection';
import { ProjectsRootSection } from './ProjectsRootSection';
import { TaskExportDirectorySection } from './TaskExportDirectorySection';
import { TaskManagementSection } from './TaskManagementSection';
import {
  DB_SLIMMING_ARCHIVE_AGE_OPTIONS,
  DB_SLIMMING_DEFAULT_ARCHIVE_AGE,
  DB_SLIMMING_DEFAULT_SCOPE,
  DB_SLIMMING_SCOPES,
  isShortDbSlimmingArchiveAge,
  type DbSlimmingArchiveAge,
  type DbSlimmingBackupDirectorySelection,
  type DbSlimmingProjectSummary,
  type DbSlimmingResult,
  type DbSlimmingScanResult,
  type DbSlimmingScope,
} from '../../../shared/localDbMaintenance';
import { extractDisplayName } from '../../../shared/projectDisplayName';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

type StatsResult = Awaited<ReturnType<typeof window.electronAPI.cindyMediaStorage.stats>>;
type ScanResult = Awaited<ReturnType<typeof window.electronAPI.cindyMediaStorage.scan>>;
type CleanupResult = Awaited<ReturnType<typeof window.electronAPI.cindyMediaStorage.cleanup>>;
type ReconcileResult = Awaited<ReturnType<typeof window.electronAPI.cindyMediaStorage.reconcile>>;

const GIB_BYTES = 1024 ** 3;

type FixedCacheDirKey = 'legacyImages' | 'chatAttachments';

const FIXED_CACHE_DIRS: readonly {
  key: FixedCacheDirKey;
  labelKey: string;
  descriptionKey: string;
  openButtonKey: string;
  clearButtonKey: string;
  missingKey: string;
  openFailedKey: string;
  clearedKey: string;
  clearFailedKey: string;
  openMethod: 'openLegacyImagesDir' | 'openChatAttachmentsDir';
  clearMethod: 'clearLegacyImagesDir' | 'clearChatAttachmentsDir';
}[] = [
  {
    key: 'legacyImages',
    labelKey: 'settings.about.storage.legacyImagesLabel',
    descriptionKey: 'settings.about.storage.legacyImagesDescription',
    openButtonKey: 'settings.about.storage.legacyImagesOpenButton',
    clearButtonKey: 'settings.about.storage.legacyImagesClearButton',
    missingKey: 'settings.about.storage.legacyImagesDirectoryMissing',
    openFailedKey: 'settings.about.storage.legacyImagesOpenFailed',
    clearedKey: 'settings.about.storage.legacyImagesCleared',
    clearFailedKey: 'settings.about.storage.legacyImagesClearFailed',
    openMethod: 'openLegacyImagesDir',
    clearMethod: 'clearLegacyImagesDir',
  },
  {
    key: 'chatAttachments',
    labelKey: 'settings.about.storage.chatAttachmentsLabel',
    descriptionKey: 'settings.about.storage.chatAttachmentsDescription',
    openButtonKey: 'settings.about.storage.chatAttachmentsOpenButton',
    clearButtonKey: 'settings.about.storage.chatAttachmentsClearButton',
    missingKey: 'settings.about.storage.chatAttachmentsDirectoryMissing',
    openFailedKey: 'settings.about.storage.chatAttachmentsOpenFailed',
    clearedKey: 'settings.about.storage.chatAttachmentsCleared',
    clearFailedKey: 'settings.about.storage.chatAttachmentsClearFailed',
    openMethod: 'openChatAttachmentsDir',
    clearMethod: 'clearChatAttachmentsDir',
  },
];

type CleanPhase =
  | { kind: 'idle' }
  | { kind: 'scanned'; scan: ScanResult }
  | { kind: 'done'; result: CleanupResult };

export function StorageOverviewView({
  databaseBytes,
  mediaBytes,
  legacyImagesBytes,
  chatAttachmentsBytes,
  warningThresholdGiB,
  statsFailed,
  refreshing,
  onRefresh,
  title,
  description,
  children,
  usagePercent,
  usageLabel,
}: {
  databaseBytes: number | null;
  mediaBytes: number | null;
  legacyImagesBytes: number | null;
  chatAttachmentsBytes: number | null;
  warningThresholdGiB: number;
  statsFailed: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  title?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  usagePercent?: number | null;
  usageLabel?: string;
}) {
  const { t } = useTranslation();
  const [hoveredCategory, setHoveredCategory] = useState<
    'database' | 'media' | 'images' | 'attachments' | null
  >(null);
  const fixedCacheBytes = legacyImagesBytes !== null && chatAttachmentsBytes !== null
    ? legacyImagesBytes + chatAttachmentsBytes
    : null;
  const totalBytes = databaseBytes !== null && mediaBytes !== null && fixedCacheBytes !== null
    ? databaseBytes + mediaBytes + fixedCacheBytes
    : null;
  const rawThresholdPercent =
    databaseBytes === null || warningThresholdGiB <= 0
      ? null
      : (databaseBytes / (warningThresholdGiB * GIB_BYTES)) * 100;
  const thresholdDisplayPercent =
    usagePercent !== undefined ? usagePercent : rawThresholdPercent;
  const overviewPercent =
    usagePercent !== undefined
      ? usagePercent
      : rawThresholdPercent === null
        ? null
        : Math.min(100, rawThresholdPercent);

  const segments = [
    {
      key: 'database' as const,
      label: t(storageManagementCardSettings.aboutStorageDatabaseSectionTitle.titleKey),
      bytes: databaseBytes,
      color: 'var(--usage-model-4)',
    },
    {
      key: 'media' as const,
      label: t(storageManagementCardSettings.aboutStorageMediaSectionTitle.titleKey),
      bytes: mediaBytes,
      color: 'var(--usage-model-3)',
    },
    {
      key: 'images' as const,
      label: t('settings.about.storage.legacyImagesLabel'),
      bytes: legacyImagesBytes,
      color: 'var(--usage-model-5)',
    },
    {
      key: 'attachments' as const,
      label: t('settings.about.storage.chatAttachmentsLabel'),
      bytes: chatAttachmentsBytes,
      color: 'var(--usage-model-1)',
    },
  ];
  const activeSegments = segments.filter(
    (segment): segment is (typeof segments)[number] & { bytes: number } =>
      segment.bytes !== null && segment.bytes > 0,
  );
  const showCompositionBar = usagePercent === undefined && totalBytes !== null && totalBytes > 0;
  const compositionValueText = showCompositionBar
    ? `${formatBytes(totalBytes)} (${activeSegments
        .map((segment) => {
          const pct = Math.round((segment.bytes / totalBytes) * 100);
          return `${segment.label} ${formatBytes(segment.bytes)} (${pct}%)`;
        })
        .join(', ')})`
    : undefined;

  return (
    <div
      className={cn(
        'flex flex-col gap-4 rounded-xl px-5 py-5',
        'bg-[var(--settings-theme-card-bg)]',
        'border border-[var(--settings-theme-card-border)]',
      )}
    >
      <div className="flex items-end justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-13 font-medium text-[var(--settings-section-title)]">
            {title ?? t('settings.about.storage.overviewTitle')}
          </h3>
          {description !== undefined ? (
            <p className="mt-1 text-12 leading-[1.5] text-[var(--settings-section-sublabel)]">
              {description}
            </p>
          ) : (
            thresholdDisplayPercent !== null &&
            warningThresholdGiB > 0 && (
              <p className="mt-1 flex items-center gap-1.5 text-12 leading-[1.5] tabular-nums text-[var(--settings-section-sublabel)]">
                <span
                  className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--usage-model-4)]"
                  aria-hidden
                />
                <span>
                  {t('settings.about.storage.databaseThresholdStatus', {
                    percent: Math.round(thresholdDisplayPercent),
                    threshold: warningThresholdGiB,
                  })}
                </span>
              </p>
            )
          )}
          {children}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <strong className="text-24 font-medium leading-none tracking-[-0.03em] tabular-nums text-[var(--settings-section-title)]">
            {totalBytes === null ? t('settings.about.storage.unknown') : formatBytes(totalBytes)}
          </strong>
          <Tip text={t('settings.about.storage.refreshStatsButton')}>
            <Button
              data-setting-id={storageManagementCardSettings.aboutStorageMediaSectionTitle.id}
              variant="secondary"
              tone="quiet"
              size="sm"
              compact
              className="w-7 px-0"
              onClick={onRefresh}
              disabled={refreshing}
              loading={refreshing}
              aria-label={t('settings.about.storage.refreshStatsButton')}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </Tip>
        </div>
      </div>

      <div
        id={storageManagementCardSettings.aboutStorageDatabaseSectionTitle.targetId}
        role="progressbar"
        aria-label={
          usageLabel ??
          (showCompositionBar
            ? typeof title === 'string'
              ? title
              : t('settings.about.storage.overviewTitle')
            : t(storageManagementCardSettings.aboutStorageDatabaseSectionTitle.titleKey))
        }
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={overviewPercent ?? undefined}
        aria-valuetext={compositionValueText}
        className="flex h-2.5 items-stretch gap-0.5 overflow-hidden rounded-full bg-[var(--settings-theme-card-border)] p-px"
      >
        {showCompositionBar ? (
          activeSegments.map((segment, index) => {
            const pct = totalBytes > 0 ? Math.round((segment.bytes / totalBytes) * 100) : 0;
            const dimmed = hoveredCategory !== null && hoveredCategory !== segment.key;
            return (
              <span
                key={segment.key}
                onMouseEnter={() => setHoveredCategory(segment.key)}
                onMouseLeave={() => setHoveredCategory(null)}
                title={`${segment.label} · ${formatBytes(segment.bytes)} (${pct}%)`}
                className={cn(
                  'block h-full min-w-[6px] transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                  index === 0 && 'rounded-l-full',
                  index === activeSegments.length - 1 && 'rounded-r-full',
                  dimmed ? 'opacity-30' : 'opacity-100',
                )}
                style={{
                  flexGrow: segment.bytes,
                  flexBasis: 0,
                  backgroundColor: segment.color,
                }}
              />
            );
          })
        ) : (
          overviewPercent !== null && (
            <span
              className="block h-full rounded-full bg-[var(--usage-model-4)] transition-[width]"
              style={{ width: `${overviewPercent}%` }}
            />
          )
        )}
      </div>

      <div
        id={storageManagementCardSettings.aboutStorageMediaSectionTitle.targetId}
        className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4"
      >
        {segments.map((segment) => {
          const dimmed = hoveredCategory !== null && hoveredCategory !== segment.key;
          return (
            <div
              key={segment.key}
              onMouseEnter={() => setHoveredCategory(segment.key)}
              onMouseLeave={() => setHoveredCategory(null)}
              className={cn(
                '-mx-1.5 -my-1 flex min-w-0 items-center gap-2 rounded-lg px-1.5 py-1 transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                dimmed ? 'opacity-45' : 'opacity-100',
              )}
            >
              <span
                className="h-2 w-2 shrink-0 rounded-sm"
                style={{ backgroundColor: segment.color }}
                aria-hidden
              />
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-11 leading-[1.3] text-[var(--settings-section-sublabel)]">
                  {segment.label}
                </span>
                <span className="text-12 font-medium leading-[1.35] tabular-nums text-[var(--settings-section-title)]">
                  {segment.bytes === null ? '—' : formatBytes(segment.bytes)}
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {statsFailed && (
        <p className="text-11 text-[var(--warning-fg)]">
          {t('settings.about.storage.statsFailed')}
        </p>
      )}
    </div>
  );
}

export function StorageManagementCard() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [stats, setStats] = useState<StatsResult | null>(null);
  const [databaseBytes, setDatabaseBytes] = useState<number | null>(null);
  const [warningThresholdGiB, setWarningThresholdGiB] = useState(10);
  const [phase, setPhase] = useState<CleanPhase>({ kind: 'idle' });
  const [reconcile, setReconcile] = useState<ReconcileResult | null>(null);
  const cleanupBusyRef = useRef(false);
  const reconcileBusyRef = useRef(false);
  const directoryCleanupBusyRef = useRef(false);
  const statsBusyRef = useRef(false);
  const statsRefreshQueuedRef = useRef(false);
  const [statsRefreshing, setStatsRefreshing] = useState(false);
  const [statsFailed, setStatsFailed] = useState(false);

  const refreshStats = async () => {
    if (statsBusyRef.current) {
      statsRefreshQueuedRef.current = true;
      return;
    }
    statsBusyRef.current = true;
    setStatsRefreshing(true);
    try {
      const databaseApi = window.electronAPI.localDb?.databaseSizeWarning;
      const [mediaResult, databaseResult] = await Promise.allSettled([
        window.electronAPI.cindyMediaStorage.stats(),
        databaseApi?.measure?.() ?? databaseApi?.getStatus?.() ?? Promise.resolve({ databaseBytes: null }),
      ]);
      const mediaSucceeded = mediaResult.status === 'fulfilled' && mediaResult.value.success;
      const databaseSucceeded =
        databaseResult.status === 'fulfilled' && databaseResult.value.databaseBytes !== null;
      setStats(mediaSucceeded ? mediaResult.value : null);
      setDatabaseBytes(databaseSucceeded ? databaseResult.value.databaseBytes : null);
      setStatsFailed(!mediaSucceeded || !databaseSucceeded);
    } finally {
      statsBusyRef.current = false;
      setStatsRefreshing(false);
      if (statsRefreshQueuedRef.current) {
        statsRefreshQueuedRef.current = false;
        void refreshStats();
      }
    }
  };

  useEffect(() => {
    void refreshStats();
  }, []);

  const openFixedCacheDir = async (dir: (typeof FIXED_CACHE_DIRS)[number]) => {
    try {
      const result = await window.electronAPI.cindyMediaStorage[dir.openMethod]();
      if (!result.opened) toast.info(t(dir.missingKey));
    } catch {
      toast.error(t(dir.openFailedKey));
    }
  };

  const clearFixedCacheDir = async (dir: (typeof FIXED_CACHE_DIRS)[number]) => {
    if (directoryCleanupBusyRef.current) return;
    directoryCleanupBusyRef.current = true;
    try {
      const result = await window.electronAPI.cindyMediaStorage[dir.clearMethod]();
      if (!result.cleared) return;
      toast.success(t(dir.clearedKey));
      void refreshStats();
    } catch {
      toast.error(t(dir.clearFailedKey));
    } finally {
      directoryCleanupBusyRef.current = false;
    }
  };

  const handleClearRemoteMedia = async () => {
    if (cleanupBusyRef.current) return;
    cleanupBusyRef.current = true;
    try {
      const api = window.electronAPI.cindyMediaStorage;
      const scan = await api.scan({ draftUrls: getAllDraftAttachmentUrls(), scope: 'remote-media' });
      if (!scan.success) throw new Error('scan failed');
      const bytes = scan.cache.evictable.reduce((sum, entry) => sum + entry.bytes, 0);
      if (!await confirm({
        title: t('settings.about.storage.remoteMediaClearTitle'),
        description: t('settings.about.storage.remoteMediaClearDescription', { size: formatBytes(bytes) }),
        confirmText: t('settings.about.storage.remoteMediaClearButton'),
        cancelText: t('settings.about.storage.cancelButton'),
      })) return;
      const result = await api.cleanup({
        scope: 'remote-media', draftUrls: getAllDraftAttachmentUrls(),
        evictCacheHashes: scan.cache.evictable.map((entry) => entry.hash),
        zeroRefHashes: [], deadDirNames: [], cleanTmpFiles: false,
      });
      toast.success(t('settings.about.storage.cleanupDoneToast', { size: formatBytes(result.freedBytes) }));
      void refreshStats();
    } catch {
      toast.error(t('settings.about.storage.cleanupFailed'));
    } finally {
      cleanupBusyRef.current = false;
    }
  };

  const handleScan = async () => {
    if (cleanupBusyRef.current) return;
    cleanupBusyRef.current = true;
    try {
      const scan = await window.electronAPI.cindyMediaStorage.scan({
        draftUrls: getAllDraftAttachmentUrls(),
      });
      if (!scan.success) {
        toast.error(scan.error || t('settings.about.storage.scanFailed'));
        return;
      }
      setPhase({ kind: 'scanned', scan });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.about.storage.scanFailed'));
    } finally {
      cleanupBusyRef.current = false;
    }
  };

  const handleCleanup = async (scan: ScanResult) => {
    if (cleanupBusyRef.current) return;
    cleanupBusyRef.current = true;
    try {
      const result = await window.electronAPI.cindyMediaStorage.cleanup({
        draftUrls: getAllDraftAttachmentUrls(),
        zeroRefHashes: scan.zeroRef.hashes,
        evictCacheHashes: scan.cache.evictable.map((e) => e.hash),
        deadDirNames: scan.deadDirs.filter((d) => d.eligible).map((d) => d.name),
        cleanTmpFiles: scan.tmpFileCount > 0,
      });
      setPhase({ kind: 'done', result });
      toast.success(
        t('settings.about.storage.cleanupDoneToast', { size: formatBytes(result.freedBytes) }),
      );
      void refreshStats();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.about.storage.cleanupFailed'));
    } finally {
      cleanupBusyRef.current = false;
    }
  };

  const handleReconcile = async () => {
    if (reconcileBusyRef.current) return;
    reconcileBusyRef.current = true;
    try {
      const res = await window.electronAPI.cindyMediaStorage.reconcile();
      if (!res.success) {
        toast.error(res.error || t('settings.about.storage.reconcileFailed'));
        return;
      }
      setReconcile(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.about.storage.reconcileFailed'));
    } finally {
      reconcileBusyRef.current = false;
    }
  };

  const cleanableBytes = (scan: ScanResult): number =>
    scan.zeroRef.bytes +
    scan.cache.evictable.reduce((sum, e) => sum + e.bytes, 0) +
    scan.deadDirs.filter((d) => d.eligible).reduce((sum, d) => sum + d.bytes, 0);

  const hasCleanable = (scan: ScanResult): boolean =>
    scan.zeroRef.count > 0 ||
    scan.cache.evictable.length > 0 ||
    scan.deadDirs.some((d) => d.eligible) ||
    scan.tmpFileCount > 0;

  const mediaBytes = stats?.success ? stats.blobs.totalBytes : null;
  const fixedCaches = stats?.success ? stats.fixedCaches : null;

  return (
    <StorageSectionFrame>
      <SettingsSection>
        <StorageOverviewView
          databaseBytes={databaseBytes}
          mediaBytes={mediaBytes}
          legacyImagesBytes={fixedCaches?.legacyImages.bytes ?? null}
          chatAttachmentsBytes={fixedCaches?.chatAttachments.bytes ?? null}
          warningThresholdGiB={warningThresholdGiB}
          statsFailed={statsFailed}
          refreshing={statsRefreshing}
          onRefresh={() => void refreshStats()}
        />
      </SettingsSection>

      <SettingsSection
        title={t(storageManagementCardSettings.aboutStorageMediaSectionTitle.titleKey)}
        action={
          <span className="text-11 text-[var(--settings-section-sublabel)]">
            {t(storageManagementCardSettings.aboutStorageMediaSectionTitle.descriptionKey)}
          </span>
        }
      >
        <SettingsCard>
          {FIXED_CACHE_DIRS.map((dir) => (
            <SettingsRow
              key={dir.key}
              title={t(dir.labelKey)}
              hint={t(dir.descriptionKey)}
              trailing={
                <div className="flex shrink-0 items-center gap-1.5">
                  {fixedCaches && (
                    <span className="mr-1 text-12 font-medium tabular-nums text-[var(--text-secondary)]">
                      {formatBytes(fixedCaches[dir.key].bytes)}
                    </span>
                  )}
                  <Tip text={t(dir.openButtonKey)}>
                    <Button
                      data-settings-search-action="Open this local media cache directory in the file manager"
                      variant="secondary"
                      tone="quiet"
                      size="sm"
                      compact
                      className="w-7 px-0"
                      onClick={() => void openFixedCacheDir(dir)}
                      aria-label={t(dir.openButtonKey)}
                    >
                      <Folder className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </Tip>
                  <Button
                    data-settings-search-action="Clear this local media cache directory"
                    variant="secondary"
                    tone="danger"
                    size="sm"
                    compact
                    onClick={() => void clearFixedCacheDir(dir)}
                  >
                    {t(dir.clearButtonKey)}
                  </Button>
                </div>
              }
            />
          ))}
          <SettingsRow
            title={
              <span id={storageManagementCardSettings.aboutStorageRemoteMediaLabel.targetId}>
                {t(storageManagementCardSettings.aboutStorageRemoteMediaLabel.titleKey)}
              </span>
            }
            hint={t(storageManagementCardSettings.aboutStorageRemoteMediaLabel.descriptionKey)}
            trailing={
              <div className="flex shrink-0 items-center gap-1.5">
                {stats?.remoteMedia && (
                  <span className="mr-1 text-12 font-medium tabular-nums text-[var(--text-secondary)]">
                    {formatBytes(stats.remoteMedia.bytes)}
                  </span>
                )}
                <Button
                  data-settings-search-action="Clear remote IM media cache files"
                  variant="secondary"
                  tone="danger"
                  size="sm"
                  compact
                  onClick={handleClearRemoteMedia}
                >
                  {t('settings.about.storage.remoteMediaClearButton')}
                </Button>
              </div>
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t(storageManagementCardSettings.aboutStorageLocationsSectionTitle.titleKey)}
        titleId={storageManagementCardSettings.aboutStorageLocationsSectionTitle.targetId}
        action={
          <span className="text-11 text-[var(--settings-section-sublabel)]">
            {t(storageManagementCardSettings.aboutStorageLocationsSectionTitle.descriptionKey)}
          </span>
        }
      >
        <SettingsCard>
          <DialogueDirectorySection />
          <BuddyWorkspaceDirectorySection />
          <ProjectsRootSection />
          <TaskExportDirectorySection />
        </SettingsCard>
      </SettingsSection>

      <TaskManagementSection />

      <SettingsSection
        title={t(storageManagementCardSettings.aboutStorageDatabaseSectionTitle.titleKey)}
        action={
          <span className="text-11 tabular-nums text-[var(--settings-section-sublabel)]">
            {databaseBytes === null
              ? t('settings.about.storage.unknown')
              : t('settings.about.storage.databaseUsage', { size: formatBytes(databaseBytes) })}
          </span>
        }
      >
        <SettingsCard>
          <DatabaseSlimmingSection
            warningThresholdGiB={warningThresholdGiB}
            onWarningThresholdChange={setWarningThresholdGiB}
          />

          <SettingsField
            title={<span id={storageManagementCardSettings.aboutStorageCleanupLabel.targetId}>{t(storageManagementCardSettings.aboutStorageCleanupLabel.titleKey)}</span>}
            hint={t(storageManagementCardSettings.aboutStorageCleanupLabel.descriptionKey)}
            action={(
              <Button
                data-settings-search-action="Scan reclaimable local storage artifacts"
                variant="secondary"
                size="sm"
                compact
                onClick={handleScan}
              >
                {t('settings.about.storage.scanButton')}
              </Button>
            )}
          >
            {phase.kind === 'scanned' && (
              <div className="flex flex-col gap-1.5 rounded-lg bg-[var(--surface-chip-alt)] px-3 py-2.5">
                {hasCleanable(phase.scan) ? (
                  <>
                    <ReportLine
                      visible={phase.scan.zeroRef.count > 0}
                      text={t('settings.about.storage.reportZeroRef', {
                        count: phase.scan.zeroRef.count,
                        size: formatBytes(phase.scan.zeroRef.bytes),
                      })}
                    />
                    <ReportLine
                      visible={phase.scan.zeroRef.protectedCount > 0}
                      text={t('settings.about.storage.reportProtected', {
                        count: phase.scan.zeroRef.protectedCount,
                      })}
                    />
                    <ReportLine
                      visible={phase.scan.cache.evictable.length > 0}
                      text={t('settings.about.storage.reportCache', {
                        size: formatBytes(
                          phase.scan.cache.evictable.reduce((sum, e) => sum + e.bytes, 0),
                        ),
                        total: formatBytes(phase.scan.cache.totalBytes),
                        limit: formatBytes(phase.scan.cache.limitBytes),
                      })}
                    />
                    <ReportLine
                      visible={phase.scan.deadDirs.some((d) => d.eligible)}
                      text={t('settings.about.storage.reportDeadDirs', {
                        size: formatBytes(
                          phase.scan.deadDirs
                            .filter((d) => d.eligible)
                            .reduce((sum, d) => sum + d.bytes, 0),
                        ),
                      })}
                    />
                    <ReportLine
                      visible={phase.scan.tmpFileCount > 0}
                      text={t('settings.about.storage.reportTmpFiles', {
                        count: phase.scan.tmpFileCount,
                      })}
                    />
                    <div className="mt-1 flex items-center justify-end gap-2">
                      <Button
                        data-settings-search-action="Cancel pending storage cleanup scan"
                        variant="secondary"
                        size="sm"
                        compact
                        onClick={() => setPhase({ kind: 'idle' })}
                      >
                        {t('settings.about.storage.cancelButton')}
                      </Button>
                      <Button
                        data-settings-search-action="Confirm and delete scanned reclaimable storage artifacts"
                        variant="cta"
                        size="sm"
                        compact
                        onClick={() => handleCleanup(phase.scan)}
                      >
                        {cleanableBytes(phase.scan) > 0
                          ? t('settings.about.storage.confirmCleanup', {
                              size: formatBytes(cleanableBytes(phase.scan)),
                            })
                          : t('settings.about.storage.confirmCleanupNoSize')}
                      </Button>
                    </div>
                  </>
                ) : (
                  <p className="text-12 text-[var(--settings-section-sublabel)]">
                    {t('settings.about.storage.nothingToClean')}
                  </p>
                )}
              </div>
            )}

            {phase.kind === 'done' && (
              <p className="text-12 leading-[1.4] text-[var(--settings-section-sublabel)]">
                {t('settings.about.storage.cleanupResult', {
                  size: formatBytes(phase.result.freedBytes),
                  skipped:
                    phase.result.zeroRef.skipped +
                    phase.result.cacheEvicted.skipped +
                    phase.result.deadDirs.skipped.length,
                })}
              </p>
            )}
          </SettingsField>

          <SettingsField
            title={<span id={storageManagementCardSettings.aboutStorageReconcileLabel.targetId}>{t(storageManagementCardSettings.aboutStorageReconcileLabel.titleKey)}</span>}
            hint={t(storageManagementCardSettings.aboutStorageReconcileLabel.descriptionKey)}
            action={(
              <Button
                data-settings-search-action="Run read-only storage integrity reconciliation"
                variant="secondary"
                size="sm"
                compact
                onClick={handleReconcile}
              >
                {t('settings.about.storage.reconcileButton')}
              </Button>
            )}
          >
            {reconcile && (
              <p className="text-12 leading-[1.4] text-[var(--settings-section-sublabel)]">
                {!reconcile.orphanScanIncomplete && reconcile.orphanCount === 0 && reconcile.missingCount === 0 && reconcile.strayCount === 0
                  ? t('settings.about.storage.reconcileHealthy')
                  : t('settings.about.storage.reconcileIssues', {
                      orphans: reconcile.orphanScanIncomplete ? t('settings.about.storage.unknown') : reconcile.orphanCount,
                      orphanSize: reconcile.orphanScanIncomplete ? t('settings.about.storage.unknown') : formatBytes(reconcile.orphanBytes),
                      missing: reconcile.missingCount,
                      stray: reconcile.strayCount,
                    })}
              </p>
            )}
          </SettingsField>
        </SettingsCard>

        <div className="flex items-start gap-2 rounded-xl bg-[var(--warning-bg-soft)] px-3.5 py-2.5 text-12 text-[var(--warning-fg)]">
          <span className="text-14 font-semibold leading-none" aria-hidden>
            !
          </span>
          <span>{t('settings.about.storage.databaseWarningNote')}</span>
        </div>
      </SettingsSection>
    </StorageSectionFrame>
  );
}

type DbSlimmingPhase =
  | { kind: 'idle' }
  | { kind: 'scanned'; scan: DbSlimmingScanResult }
  | { kind: 'done'; result: DbSlimmingResult };


export function StorageSectionFrame({
  children,
  description,
}: {
  children: ReactNode;
  description?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection
      variant="page"
      id="settings-storage-section"
      title={t(storageManagementCardSettings.storage.sectionKey)}
      description={description ?? t('settings.about.storage.overviewDescription')}
    >
      {children}
    </SettingsSection>
  );
}

export const STORAGE_DATABASE_BODY_CLASS = 'flex flex-col gap-3 px-4 py-4';

export function StorageDatabaseSection({
  usage,
  children,
  headingStatus,
}: {
  usage?: string;
  children: ReactNode;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection
      title={t(storageManagementCardSettings.aboutStorageDatabaseSectionTitle.titleKey)}
      action={
        headingStatus ??
        (usage !== undefined ? (
          <span className="text-11 text-[var(--settings-section-sublabel)]">{usage}</span>
        ) : undefined)
      }
    >
      <SettingsCard>{children}</SettingsCard>
    </SettingsSection>
  );
}

const DB_SLIMMING_ARCHIVE_AGE_LABEL_KEYS: Record<DbSlimmingArchiveAge, string> = {
  '1-day': 'settings.about.storage.dbSlimmingArchiveAgeOption1Day',
  '3-days': 'settings.about.storage.dbSlimmingArchiveAgeOption3Days',
  '7-days': 'settings.about.storage.dbSlimmingArchiveAgeOption7Days',
  1: 'settings.about.storage.dbSlimmingArchiveAgeOption1',
  3: 'settings.about.storage.dbSlimmingArchiveAgeOption3',
  6: 'settings.about.storage.dbSlimmingArchiveAgeOption6',
};

const DB_SLIMMING_SCOPE_LABEL_KEYS: Record<DbSlimmingScope, string> = {
  all: 'settings.about.storage.dbSlimmingScopeOptionAll',
  automation: 'settings.about.storage.dbSlimmingScopeOptionAutomation',
};

const DB_SLIMMING_ALL_PROJECTS_VALUE = 'all-projects';
const DB_SLIMMING_PROJECT_VALUE_PREFIX = 'project:';

function dbSlimmingProjectNames(workingDirs: readonly string[]): Map<string, string> {
  const normalized = workingDirs.map((workingDir) => workingDir.replace(/\\/g, '/'));
  return new Map(
    workingDirs.map((workingDir, index) => [
      workingDir,
      extractDisplayName(normalized[index], normalized).name || workingDir,
    ]),
  );
}

function dbSlimmingProjectChoices(
  projects: readonly DbSlimmingProjectSummary[],
  selectedWorkingDir: string | null,
): DbSlimmingProjectSummary[] {
  if (selectedWorkingDir === null || projects.some(({ workingDir }) => workingDir === selectedWorkingDir)) {
    return [...projects];
  }
  return [...projects, { workingDir: selectedWorkingDir, taskCount: 0, messageCount: 0 }];
}

function DatabaseSlimmingSection({
  warningThresholdGiB,
  onWarningThresholdChange,
}: {
  warningThresholdGiB: number;
  onWarningThresholdChange: (value: number) => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [warningDisabled, setWarningDisabled] = useState(false);
  const [warningCustomized, setWarningCustomized] = useState(false);
  const [warningSaving, setWarningSaving] = useState(false);
  const warningSettingsQueueRef = useRef(Promise.resolve());
  const warningThresholdPersistedRef = useRef(warningThresholdGiB);
  const [warningThresholdDraft, setWarningThresholdDraft] = useState(String(warningThresholdGiB));
  const [warningThresholdInvalid, setWarningThresholdInvalid] = useState(false);
  const warningThresholdDirtyRef = useRef(false);
  const warningThresholdEditVersionRef = useRef(0);
  const [archiveAge, setArchiveAge] = useState<DbSlimmingArchiveAge>(
    DB_SLIMMING_DEFAULT_ARCHIVE_AGE,
  );
  const [includeActiveTasks, setIncludeActiveTasks] = useState(false);
  const [scope, setScope] = useState<DbSlimmingScope>(DB_SLIMMING_DEFAULT_SCOPE);
  const [includeCompanionTasks, setIncludeCompanionTasks] = useState(false);
  const [selectedWorkingDir, setSelectedWorkingDir] = useState<string | null>(null);
  const [scannedProjects, setScannedProjects] = useState<DbSlimmingProjectSummary[]>([]);
  const [backupEnabled, setBackupEnabled] = useState(true);
  const [backupDirectory, setBackupDirectory] =
    useState<DbSlimmingBackupDirectorySelection>({ selected: false });
  const [phase, setPhase] = useState<DbSlimmingPhase>({ kind: 'idle' });
  const [scanErrorKey, setScanErrorKey] = useState<string | null>(null);
  const [scanLoading, setScanLoading] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [executionLocked, setExecutionLocked] = useState(false);
  const busyRef = useRef(false);
  const confirmationPendingRef = useRef(false);
  const interactionLockReleaseRef = useRef<(() => void) | null>(null);

  const applyWarningSettings = (
    settings: Awaited<ReturnType<typeof window.electronAPI.localDb.databaseSizeWarning.getSettings>>,
    savedDraftVersion?: number,
  ) => {
    warningThresholdPersistedRef.current = settings.thresholdGiB;
    onWarningThresholdChange(settings.thresholdGiB);
    setWarningDisabled(settings.disabled);
    setWarningCustomized(settings.isCustomized === true);
    if (!warningThresholdDirtyRef.current || savedDraftVersion === warningThresholdEditVersionRef.current) {
      warningThresholdDirtyRef.current = false;
      setWarningThresholdDraft(String(settings.thresholdGiB));
      setWarningThresholdInvalid(false);
    }
  };

  useEffect(() => {
    const api = window.electronAPI?.localDb?.databaseSizeWarning;
    if (!api) return undefined;
    let cancelled = false;
    const refreshSettings = () => {
      warningSettingsQueueRef.current = warningSettingsQueueRef.current.then(async () => {
        if (cancelled) return;
        try {
          const settings = await api.getSettings();
          if (!cancelled) applyWarningSettings(settings);
        } catch {
        }
      });
    };
    const unsubscribe = api.onChanged(refreshSettings);
    refreshSettings();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const persistWarningSettings = (
    patch?: { thresholdGiB?: number; disabled?: boolean },
    blockControls = true,
  ) => {
    const savedDraftVersion = !patch || patch.thresholdGiB !== undefined
      ? warningThresholdEditVersionRef.current
      : undefined;
    const pending = warningSettingsQueueRef.current.then(async () => {
      if (patch && patch.thresholdGiB === warningThresholdPersistedRef.current && patch.disabled === undefined) {
        if (savedDraftVersion === warningThresholdEditVersionRef.current) {
          warningThresholdDirtyRef.current = false;
          setWarningThresholdInvalid(false);
        }
        return;
      }
      if (blockControls) setWarningSaving(true);
      try {
        const api = window.electronAPI.localDb.databaseSizeWarning;
        const saved = patch ? await api.setSettings(patch) : await api.resetSettings();
        applyWarningSettings(saved, savedDraftVersion);
      } catch (err) {
        if (savedDraftVersion === warningThresholdEditVersionRef.current) {
          warningThresholdDirtyRef.current = false;
          setWarningThresholdDraft(String(warningThresholdPersistedRef.current));
        }
        toast.error(t(mapIpcErrorToI18nKey(err)));
      } finally {
        if (blockControls) setWarningSaving(false);
      }
    });
    warningSettingsQueueRef.current = pending;
    return pending;
  };

  const saveWarningThreshold = () => {
    const value = Number(warningThresholdDraft);
    if (!warningThresholdDraft.trim() || !Number.isFinite(value) || value < 1 || value > 1024) {
      setWarningThresholdInvalid(true);
      return;
    }
    if (warningThresholdDirtyRef.current) {
      return persistWarningSettings({ thresholdGiB: value }, false);
    }
    setWarningThresholdInvalid(false);
  };

  const acquireInteractionLock = () => {
    if (!interactionLockReleaseRef.current) {
      interactionLockReleaseRef.current = acquireAppInteractionLock();
    }
  };

  const releaseInteractionLock = () => {
    interactionLockReleaseRef.current?.();
    interactionLockReleaseRef.current = null;
  };

  useEffect(() => {
    return () => {
      interactionLockReleaseRef.current?.();
      interactionLockReleaseRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.localDb.maintenance.getLastResult().then(
      (result) => {
        if (!cancelled && result) setPhase({ kind: 'done', result });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, []);

  const invalidateScan = () => {
    setScanErrorKey(null);
    setReportOpen(false);
    releaseInteractionLock();
    setPhase((current) => (current.kind === 'scanned' ? { kind: 'idle' } : current));
  };

  const handleArchiveAgeChange = async (raw: string) => {
    const nextAge = DB_SLIMMING_ARCHIVE_AGE_OPTIONS.find((age) => String(age) === raw);
    if (nextAge === undefined || nextAge === archiveAge) return;
    if (isShortDbSlimmingArchiveAge(nextAge)) {
      if (busyRef.current || scanLoading || confirmationPendingRef.current) return;
      confirmationPendingRef.current = true;
      let accepted = false;
      try {
        accepted = await confirm({
          title: t('settings.about.storage.dbSlimmingShortRetentionConfirmTitle'),
          description: t('settings.about.storage.dbSlimmingShortRetentionConfirmDescription'),
          confirmText: t('settings.about.storage.dbSlimmingShortRetentionConfirmButton'),
          cancelText: t('settings.about.storage.dbSlimmingShortRetentionCancelButton'),
          autoFocusConfirm: true,
        });
      } finally {
        confirmationPendingRef.current = false;
      }
      if (!accepted) return;
    }
    setArchiveAge(nextAge);
    invalidateScan();
  };

  const handleScopeChange = (raw: string) => {
    const nextScope = DB_SLIMMING_SCOPES.find((value) => value === raw);
    if (nextScope === undefined || nextScope === scope) return;
    setScope(nextScope);
    invalidateScan();
  };

  const handleIncludeCompanionTasksChange = (checked: boolean) => {
    setIncludeCompanionTasks(checked);
    invalidateScan();
  };

  const handleProjectChange = (raw: string) => {
    const nextWorkingDir = raw === DB_SLIMMING_ALL_PROJECTS_VALUE
      ? null
      : raw.startsWith(DB_SLIMMING_PROJECT_VALUE_PREFIX)
        ? raw.slice(DB_SLIMMING_PROJECT_VALUE_PREFIX.length)
        : undefined;
    if (nextWorkingDir === undefined || nextWorkingDir === selectedWorkingDir) return;
    setSelectedWorkingDir(nextWorkingDir);
    invalidateScan();
  };

  const handleIncludeActiveTasksChange = async (checked: boolean) => {
    if (!checked) {
      setIncludeActiveTasks(false);
      invalidateScan();
      return;
    }
    if (busyRef.current || scanLoading || confirmationPendingRef.current) return;
    confirmationPendingRef.current = true;
    let accepted = false;
    try {
      accepted = await confirm({
        title: t('settings.about.storage.dbSlimmingIncludeActiveConfirmTitle'),
        description: t('settings.about.storage.dbSlimmingIncludeActiveConfirmDescription'),
        confirmText: t('settings.about.storage.dbSlimmingIncludeActiveConfirmButton'),
        cancelText: t('settings.about.storage.dbSlimmingIncludeActiveCancelButton'),
        autoFocusConfirm: true,
      });
    } finally {
      confirmationPendingRef.current = false;
    }
    if (!accepted) return;
    setIncludeActiveTasks(true);
    invalidateScan();
  };

  const handleChooseBackupDirectory = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const selection = await window.electronAPI.localDb.maintenance.chooseBackupDirectory();
      if (selection.selected) setBackupDirectory(selection);
    } catch {
      toast.error(t('settings.about.storage.dbSlimmingBackupDirectoryFailed'));
    } finally {
      busyRef.current = false;
    }
  };

  const handleScan = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    acquireInteractionLock();
    setReportOpen(false);
    setScanErrorKey(null);
    setScanLoading(true);
    let completed = false;
    try {
      const scan = await window.electronAPI.localDb.maintenance.scan({
        archiveAgeMonths: archiveAge,
        includeActiveTasks,
        scope,
        includeCompanionTasks,
        workingDirs: selectedWorkingDir === null ? [] : [selectedWorkingDir],
      });
      setScannedProjects(scan.projects);
      setPhase({ kind: 'scanned', scan });
      setReportOpen(true);
      completed = true;
    } catch (error) {
      const fallback = 'settings.about.storage.dbSlimmingScanFailed';
      const key = mapIpcErrorToI18nKey(error, { fallback });
      const errorKey = key === 'ipcError.INTERNAL' ? fallback : key;
      setScanErrorKey(errorKey);
      toast.error(t(errorKey));
    } finally {
      busyRef.current = false;
      if (!completed) releaseInteractionLock();
      setScanLoading(false);
    }
  };

  const handleSchedule = async () => {
    if (phase.kind !== 'scanned' || busyRef.current || executionLocked) return;
    busyRef.current = true;
    acquireInteractionLock();
    setReportOpen(false);
    setExecutionLocked(true);
    try {
      const result = await window.electronAPI.localDb.maintenance.schedule({
        scanId: phase.scan.scanId,
        backupEnabled,
        ...(backupEnabled && backupDirectory.grantId
          ? { backupDirectoryGrantId: backupDirectory.grantId }
          : {}),
      });
      if (!result.scheduled) {
        busyRef.current = false;
        setExecutionLocked(false);
        setReportOpen(true);
      }
    } catch (error) {
      busyRef.current = false;
      setExecutionLocked(false);
      setReportOpen(true);
      toast.error(
        t(
          mapIpcErrorToI18nKey(error, {
            fallback: 'settings.about.storage.dbSlimmingScheduleFailed',
          }),
        ),
      );
    }
  };

  const handleReportOpenChange = (open: boolean) => {
    setReportOpen(open);
    if (!open) releaseInteractionLock();
  };

  const handleOpenBackup = async () => {
    try {
      const result = await window.electronAPI.localDb.maintenance.openLastBackupDirectory();
      if (!result.opened) toast.info(t('settings.about.storage.dbSlimmingBackupMissing'));
    } catch {
      toast.error(t('settings.about.storage.dbSlimmingBackupOpenFailed'));
    }
  };

  const scanned = phase.kind === 'scanned' ? phase.scan : null;
  const insufficientSpace = Boolean(
    scanned &&
      scanned.databaseVolumeFreeBytes !== null &&
      scanned.databaseVolumeFreeBytes < scanned.temporaryBytesRequired,
  );
  const projectChoices = dbSlimmingProjectChoices(scannedProjects, selectedWorkingDir);
  const projectNames = dbSlimmingProjectNames(projectChoices.map(({ workingDir }) => workingDir));

  return (
    <>
      <SettingsBlock>
        <DatabaseWarningSettingsView
          warningThresholdDraft={warningThresholdDraft}
          warningThresholdInvalid={warningThresholdInvalid}
          warningSaving={warningSaving}
          warningDisabled={warningDisabled}
          warningCustomized={warningCustomized}
          saveWarningThreshold={saveWarningThreshold}
          persistWarningSettings={persistWarningSettings}
          onThresholdChange={(value) => {
            warningThresholdDirtyRef.current = true;
            warningThresholdEditVersionRef.current += 1;
            setWarningThresholdDraft(value);
            setWarningThresholdInvalid(false);
          }}
        />
      </SettingsBlock>

      <SettingsField
        aria-busy={scanLoading}
        title={<span id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.targetId}>{t(storageManagementCardSettings.aboutStorageDbSlimmingLabel.titleKey)}</span>}
        hint={t(storageManagementCardSettings.aboutStorageDbSlimmingLabel.descriptionKey)}
        action={(
          <Button data-setting-id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.id}
            variant="cta"
            size="md"
            className="gap-1.5"
            onClick={handleScan}
            loading={scanLoading}
          >
            {t('settings.about.storage.dbSlimmingScanButton')}
          </Button>
        )}
      >
        {scanErrorKey && (
          <p role="alert" className="text-12 text-[var(--text-danger)]">{t(scanErrorKey)}</p>
        )}
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5 pt-1">
          <label
            htmlFor="db-slimming-archive-age"
            className="text-12 text-[var(--settings-section-sublabel)]"
          >
            {t('settings.about.storage.dbSlimmingArchiveAgeLabel')}
          </label>
          <div className="flex items-center justify-self-end">
            <Select data-setting-id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.id}
              id="db-slimming-archive-age"
              size="compact"
              width="sm"
              value={String(archiveAge)}
              onValueChange={(value) => void handleArchiveAgeChange(value)}
              disabled={scanLoading}
              label={t('settings.about.storage.dbSlimmingArchiveAgeLabel')}
              options={DB_SLIMMING_ARCHIVE_AGE_OPTIONS.map((age) => ({
                value: String(age),
                label: t(DB_SLIMMING_ARCHIVE_AGE_LABEL_KEYS[age]),
              }))}
            />
          </div>

          <label
            htmlFor="db-slimming-scope"
            className="text-12 text-[var(--settings-section-sublabel)]"
          >
            {t('settings.about.storage.dbSlimmingScopeLabel')}
          </label>
          <div className="flex items-center justify-self-end">
            <Select data-setting-id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.id}
              id="db-slimming-scope"
              size="compact"
              width="sm"
              value={scope}
              onValueChange={handleScopeChange}
              disabled={scanLoading}
              label={t('settings.about.storage.dbSlimmingScopeLabel')}
              options={DB_SLIMMING_SCOPES.map((value) => ({
                value,
                label: t(DB_SLIMMING_SCOPE_LABEL_KEYS[value]),
              }))}
            />
          </div>

          {projectChoices.length > 0 && (
            <>
              <label
                htmlFor="db-slimming-project"
                className="text-12 text-[var(--settings-section-sublabel)]"
              >
                {t('settings.about.storage.dbSlimmingProjectLabel')}
              </label>
              <div className="flex min-w-0 items-center justify-self-end">
                <Select data-setting-id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.id}
                  id="db-slimming-project"
                  size="compact"
                  width="sm"
                  truncateOptions
                  value={
                    selectedWorkingDir === null
                      ? DB_SLIMMING_ALL_PROJECTS_VALUE
                      : `${DB_SLIMMING_PROJECT_VALUE_PREFIX}${selectedWorkingDir}`
                  }
                  onValueChange={handleProjectChange}
                  disabled={scanLoading}
                  label={t('settings.about.storage.dbSlimmingProjectLabel')}
                  options={[
                    {
                      value: DB_SLIMMING_ALL_PROJECTS_VALUE,
                      label: t('settings.about.storage.dbSlimmingProjectOptionAll'),
                    },
                    ...projectChoices.map((project) => ({
                      value: `${DB_SLIMMING_PROJECT_VALUE_PREFIX}${project.workingDir}`,
                      label: projectNames.get(project.workingDir) ?? project.workingDir,
                      title: project.workingDir,
                      description: t('settings.about.storage.dbSlimmingProjectOptionDescription', {
                        tasks: project.taskCount,
                        messages: project.messageCount,
                      }),
                    })),
                  ]}
                />
              </div>
            </>
          )}

          <label
            htmlFor="db-slimming-include-active"
            className="flex min-w-0 cursor-pointer flex-col gap-0.5"
          >
            <span className="text-12 text-[var(--settings-section-sublabel)]">
              {t('settings.about.storage.dbSlimmingIncludeActiveLabel')}
            </span>
            <span className="text-11 leading-[1.4] text-[var(--text-secondary)]">
              {t('settings.about.storage.dbSlimmingIncludeActiveDescription')}
            </span>
          </label>
          <Switch data-setting-id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.id}
            id="db-slimming-include-active"
            className="justify-self-end"
            checked={includeActiveTasks}
            disabled={scanLoading}
            onCheckedChange={(checked) => void handleIncludeActiveTasksChange(checked)}
            aria-label={t('settings.about.storage.dbSlimmingIncludeActiveLabel')}
          />

          <label
            htmlFor="db-slimming-include-companions"
            className="flex min-w-0 cursor-pointer flex-col gap-0.5"
          >
            <span className="text-12 text-[var(--settings-section-sublabel)]">
              {t('settings.about.storage.dbSlimmingIncludeCompanionsLabel')}
            </span>
            <span className="text-11 leading-[1.4] text-[var(--text-secondary)]">
              {t('settings.about.storage.dbSlimmingIncludeCompanionsDescription')}
            </span>
          </label>
          <Switch data-setting-id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.id}
            id="db-slimming-include-companions"
            className="justify-self-end"
            checked={includeCompanionTasks}
            disabled={scanLoading}
            onCheckedChange={handleIncludeCompanionTasksChange}
            aria-label={t('settings.about.storage.dbSlimmingIncludeCompanionsLabel')}
          />

          <label
            htmlFor="db-slimming-backup-enabled"
            className="flex min-w-0 cursor-pointer flex-col gap-0.5"
          >
            <span className="text-12 text-[var(--settings-section-sublabel)]">
              {t('settings.about.storage.dbSlimmingBackupLabel')}
            </span>
            <span className="truncate text-11 text-[var(--text-secondary)]">
              {backupDirectory.selected && backupDirectory.displayPath
                ? backupDirectory.displayPath
                : t('settings.about.storage.dbSlimmingBackupDefaultLocation')}
            </span>
          </label>
          <Checkbox data-setting-id={storageManagementCardSettings.aboutStorageDbSlimmingLabel.id}
            id="db-slimming-backup-enabled"
            className="justify-self-end"
            checked={backupEnabled}
            onChange={(event) => setBackupEnabled(event.currentTarget.checked)}
            aria-label={t('settings.about.storage.dbSlimmingBackupLabel')}
          />

          {backupEnabled && (
            <div className="col-span-2 flex justify-end gap-2">
              {backupDirectory.selected && (
                <Button
                  data-settings-search-action="Reset database slimming backup directory to default"
                  variant="secondary"
                  size="sm"
                  compact
                  onClick={() => setBackupDirectory({ selected: false })}
                >
                  {t('settings.about.storage.dbSlimmingUseDefaultDirectoryButton')}
                </Button>
              )}
              <Button
                data-settings-search-action="Choose a custom backup directory for database slimming"
                variant="secondary"
                size="sm"
                compact
                onClick={handleChooseBackupDirectory}
              >
                {t('settings.about.storage.dbSlimmingChooseDirectoryButton')}
              </Button>
            </div>
          )}
        </div>

        {phase.kind === 'done' && (
          <div className="flex flex-col gap-1.5 text-12 leading-[1.5] text-[var(--settings-section-sublabel)]">
            {phase.result.status === 'completed' ? (
              <>
                <p>
                  {t('settings.about.storage.dbSlimmingResultCompleted', {
                    size: formatBytes(phase.result.reclaimedBytes),
                    messages: phase.result.messageCount,
                    tasks:
                      (phase.result.activeTaskCount ?? 0) +
                      phase.result.deletedTaskCount +
                      phase.result.archivedTaskCount,
                  })}
                </p>
                {phase.result.backupCreated && (
                  <div>
                    <Button
                      data-settings-search-action="Open the database slimming backup file location"
                      variant="secondary"
                      size="sm"
                      compact
                      onClick={handleOpenBackup}
                    >
                      {t('settings.about.storage.dbSlimmingOpenBackupButton')}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <p>
                {t(`settings.about.storage.dbSlimmingFailure.${phase.result.reason}`, {
                  defaultValue: t('settings.about.storage.dbSlimmingFailure.unknown'),
                })}
              </p>
            )}
          </div>
        )}

        <DatabaseCleanupDialog
          scanLoading={scanLoading}
          reportOpen={reportOpen}
          executionLocked={executionLocked}
          scanned={scanned}
          insufficientSpace={insufficientSpace}
          backupEnabled={backupEnabled}
          projectNames={projectNames}
          onReportOpenChange={handleReportOpenChange}
          onConfirm={handleSchedule}
        />
      </SettingsField>
    </>
  );
}

interface DatabaseCleanupDialogProps {
  scanLoading: boolean;
  reportOpen: boolean;
  executionLocked: boolean;
  scanned: DbSlimmingScanResult | null;
  insufficientSpace: boolean;
  backupEnabled: boolean;
  projectNames: ReadonlyMap<string, string>;
  onReportOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

function DatabaseCleanupDialog({
  scanLoading,
  reportOpen,
  executionLocked,
  scanned,
  insufficientSpace,
  backupEnabled,
  projectNames,
  onReportOpenChange,
  onConfirm,
}: DatabaseCleanupDialogProps) {
  const { t } = useTranslation();
  const bodyId = useId();
  const confirmButtonRef = useRef<HTMLButtonElement>(null);
  const reportVisible = reportOpen && scanned !== null;
  const mode = scanLoading
    ? 'scanning'
    : executionLocked
      ? 'executing'
      : reportVisible
        ? 'report'
        : 'closed';
  const open = mode !== 'closed';
  const busy = mode === 'scanning' || mode === 'executing';

  useEffect(() => {
    if (mode !== 'report') return;
    const frame = requestAnimationFrame(() => confirmButtonRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [mode]);

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && mode === 'report') onReportOpenChange(false);
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay
          className="modal-scrim fixed inset-0 z-modal-nested"
          style={{ ...WINDOW_DRAG_STYLE, zIndex: Z_INDEX_LAYERS['modal-nested'] }}
        >
          <AlertDialog.Content
            className={cn(
              'modal-panel fixed inset-0 z-modal-nested m-auto flex h-fit min-h-[180px] w-full max-w-[640px] flex-col',
              'p-4',
              mode === 'report' ? 'select-text' : 'select-none',
            )}
            style={{ ...WINDOW_NO_DRAG_STYLE, zIndex: Z_INDEX_LAYERS['modal-nested'] }}
            aria-describedby={mode === 'report' ? bodyId : undefined}
            aria-busy={busy || undefined}
            onEscapeKeyDown={(event) => {
              if (busy) event.preventDefault();
            }}
          >
            {busy ? (
              <AlertDialog.Title className="flex flex-1 items-center justify-center gap-3 text-14 font-medium text-[var(--confirm-title)]">
                <Spinner size={18} />
                <span role="status" aria-live="assertive">
                  {mode === 'scanning'
                    ? t('settings.about.storage.dbSlimmingScanLoading')
                    : t('settings.about.storage.dbSlimmingExecutionLoading')}
                </span>
              </AlertDialog.Title>
            ) : (
              scanned && (
                <>
                  <AlertDialog.Title className="shrink-0 text-lg font-medium text-[var(--confirm-title)]">
                    {t('settings.about.storage.dbSlimmingScanResultTitle')}
                  </AlertDialog.Title>
                  <div
                    id={bodyId}
                    className="mt-3 flex min-h-0 flex-1 select-text flex-col gap-1.5 overflow-y-auto overscroll-contain"
                  >
                    <ReportLine
                      visible
                      text={t(
                        scanned.includeActiveTasks
                          ? 'settings.about.storage.dbSlimmingReportTasksWithActive'
                          : 'settings.about.storage.dbSlimmingReportTasks',
                        {
                          active: scanned.activeTaskCount,
                          deleted: scanned.deletedTaskCount,
                          archived: scanned.archivedTaskCount,
                        },
                      )}
                    />
                    <ReportLine
                      visible={scanned.scope === 'all' && scanned.automationTaskCount > 0}
                      text={t('settings.about.storage.dbSlimmingReportAutomation', {
                        count: scanned.automationTaskCount,
                      })}
                    />
                    <ReportLine
                      visible={!scanned.includeCompanionTasks && scanned.protectedCompanionTaskCount > 0}
                      text={t('settings.about.storage.dbSlimmingReportSkippedCompanions', {
                        count: scanned.protectedCompanionTaskCount,
                      })}
                    />
                    <ReportLine
                      visible={scanned.workingDirs.length > 0}
                      text={t('settings.about.storage.dbSlimmingReportProjects', {
                        projects: scanned.workingDirs
                          .map((workingDir) => projectNames.get(workingDir) ?? workingDir)
                          .join(', '),
                      })}
                    />
                    <ReportLine
                      visible={isShortDbSlimmingArchiveAge(scanned.archiveAgeMonths)}
                      text={t('settings.about.storage.dbSlimmingReportShortRetention', {
                        age: t(DB_SLIMMING_ARCHIVE_AGE_LABEL_KEYS[scanned.archiveAgeMonths]),
                      })}
                    />
                    <ReportLine
                      visible
                      text={t('settings.about.storage.dbSlimmingReportMessages', {
                        count: scanned.messageCount,
                        size: formatBytes(scanned.estimatedMessageBytes),
                      })}
                    />
                    <ReportLine
                      visible
                      text={t('settings.about.storage.dbSlimmingReportSpace', {
                        database: formatBytes(scanned.databaseBytes),
                        temporary: formatBytes(scanned.temporaryBytesRequired),
                        free:
                          scanned.databaseVolumeFreeBytes === null
                            ? t('settings.about.storage.dbSlimmingSpaceUnknown')
                            : formatBytes(scanned.databaseVolumeFreeBytes),
                      })}
                    />
                    {insufficientSpace && (
                      <p className="text-12 leading-[1.5] text-[hsl(var(--destructive))]">
                        {t('settings.about.storage.dbSlimmingInsufficientSpace')}
                      </p>
                    )}
                    <p className="mt-2 text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {backupEnabled
                        ? t('settings.about.storage.dbSlimmingConfirmDescriptionWithBackup')
                        : t('settings.about.storage.dbSlimmingConfirmDescriptionWithoutBackup')}
                    </p>
                  </div>
                  <div className="mt-6 flex shrink-0 justify-end gap-2.5">
                    <AlertDialog.Cancel asChild>
                      <Button data-settings-search-action="Cancel database cleanup" variant="secondary" size="lg" type="button" className="min-w-[96px]">
                        {t('settings.about.storage.cancelButton')}
                      </Button>
                    </AlertDialog.Cancel>
                    <Button data-settings-search-action="Confirm the selected database cleanup"
                      variant="primary"
                      size="lg"
                      tone="danger-solid"
                      ref={confirmButtonRef}
                      type="button"
                      disabled={insufficientSpace || scanned.messageCount === 0}
                      onClick={onConfirm}
                      className="min-w-[96px]"
                    >
                      {t('settings.about.storage.dbSlimmingConfirmButton')}
                    </Button>
                  </div>
                </>
              )
            )}
          </AlertDialog.Content>
        </AlertDialog.Overlay>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

function ReportLine({ visible, text }: { visible: boolean; text: string }) {
  if (!visible) return null;
  return <p className="text-12 leading-[1.5] text-[var(--settings-section-sublabel)]">{text}</p>;
}

export function DatabaseWarningSettingsView({
  warningThresholdDraft,
  warningThresholdInvalid,
  warningSaving,
  warningDisabled,
  warningCustomized,
  saveWarningThreshold,
  persistWarningSettings,
  onThresholdChange,
}: {
  warningThresholdDraft: string;
  warningThresholdInvalid: boolean;
  warningSaving: boolean;
  warningDisabled: boolean;
  warningCustomized: boolean;
  saveWarningThreshold: () => Promise<void> | undefined;
  persistWarningSettings: (patch?: { disabled?: boolean; thresholdGiB?: number }) => Promise<void>;
  onThresholdChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      id={storageManagementCardSettings.aboutStorageDbSizeWarningThresholdLabel.targetId}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-3"
    >
      <FormField
        id="db-size-warning-threshold"
        label={t(storageManagementCardSettings.aboutStorageDbSizeWarningThresholdLabel.titleKey)}
        hint={t(storageManagementCardSettings.aboutStorageDbSizeWarningThresholdLabel.descriptionKey)}
        error={
          warningThresholdInvalid
            ? t('settings.about.storage.dbSizeWarningThresholdInvalid')
            : undefined
        }
        reserveFeedback
        className="col-span-2 grid grid-cols-[minmax(0,1fr)_auto] items-center [&>div:last-child]:col-span-2"
      >
        {({ error, ...control }) => (
          <div className="flex items-center gap-1.5">
            <DefaultOverrideControls
              isCustomized={warningCustomized}
              disabled={warningSaving}
              onReset={() => void persistWarningSettings()}
            />
            <SettingsTextInput data-setting-id={storageManagementCardSettings.aboutStorageDbSizeWarningThresholdLabel.id}
              {...control}
              type="number"
              size="sm"
              surface="ivory"
              min={1}
              max={1024}
              step={1}
              value={warningThresholdDraft}
              disabled={warningSaving}
              error={error}
              onChange={(next) => {
                onThresholdChange(next);
              }}
              onBlur={() => void saveWarningThreshold()}
              className="w-16"
              inputClassName="text-center"
            />
            <span className="text-12 text-[var(--settings-section-sublabel)]">G</span>
          </div>
        )}
      </FormField>

      <label
        htmlFor="db-size-warning-disabled"
        className="flex min-w-0 cursor-pointer flex-col gap-0.5"
      >
        <span
          id={storageManagementCardSettings.aboutStorageDbSizeWarningDisableLabel.targetId}
          className="text-12 text-[var(--settings-section-sublabel)]"
        >
          {t(storageManagementCardSettings.aboutStorageDbSizeWarningDisableLabel.titleKey)}
        </span>
        <span className="text-11 leading-[1.4] text-[var(--text-secondary)]">
          {t(storageManagementCardSettings.aboutStorageDbSizeWarningDisableLabel.descriptionKey)}
        </span>
      </label>
      <Switch data-setting-id={storageManagementCardSettings.aboutStorageDbSizeWarningDisableLabel.id}
        id="db-size-warning-disabled"
        checked={warningDisabled}
        disabled={warningSaving}
        onCheckedChange={(checked) => void persistWarningSettings({ disabled: checked })}
        aria-label={t(storageManagementCardSettings.aboutStorageDbSizeWarningDisableLabel.titleKey)}
      />
    </div>
  );
}
