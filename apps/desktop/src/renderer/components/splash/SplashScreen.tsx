import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type {
  DbSlimmingStartupPhase,
  DbSlimmingStartupProgress,
} from '../../../shared/localDbMaintenance';
import {
  DB_MIGRATION_IMMEDIATE_REVEAL_BYTES,
  DB_MIGRATION_SMALL_DB_REVEAL_DELAY_MS,
  type DbMigrationStartupPhase,
  type DbMigrationStartupProgress,
} from '../../../shared/localDbMigration';
import type {
  WorkspaceMigrationStartupPhase,
  WorkspaceMigrationStartupProgress,
} from '../../../shared/workspaceMigration';
import { formatBytes } from '@/components/chat/formatBytes';

import { cn } from '@/lib/utils';
import { readInitialDesktopOrgSplash } from '@/lib/orgSplash';
import {
  readSplashPhaseFixture,
  splashPhaseForFixture,
  useSplash,
  type SplashPhase,
} from '@/hooks/useSplash';
import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useEnvCheck } from '@/contexts/EnvCheckContext';
import { useLoginHandoff } from '@/contexts/LoginHandoffContext';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { desktopScale } from '@/components/login/loginScale';
import { useViewportSize } from '@/components/login/LoginStage';
import {
  LoginPanel,
  LoginPrimaryButton,
  LoginTextLink,
  LoginTitleBlock,
} from '@/components/login/LoginControls';
import {
  LOGIN_COLORS,
  LOGIN_GROUP,
  SPLASH_PANEL,
  STAGE,
} from '@/components/login/loginDesignTokens';
import { formatDownloadEta } from '@/components/ui/download-meter';
import type { DownloadProgress } from '../../../shared/downloadProgress';
import { modernLocaleOf, type SupportedLocale } from '../../../shared/locale';

function splashTitleFor(
  phase: SplashPhase,
  t: (key: string) => string,
  step?: 1 | 2 | 3,
  totalSteps?: 2 | 3,
): string | null {
  switch (phase) {
    case 'splash_checking_update':
      return t('splash.tips.checkingUpdate');
    case 'splash_updating':
      return t('splash.tips.updating');
    case 'splash_update_done':
      return t('splash.tips.updateDone');
    case 'splash_checking':
      return t('splash.tips.checkingEnv');
    case 'splash_downloading': {
      const suffix = step && totalSteps ? `(${step}/${totalSteps})` : '';
      return `${t('splash.tips.waking')}${suffix}`;
    }
    case 'splash_passed':
    case 'fading_out':
      return t('splash.tips.waking');
    case 'splash_failed':
      return t('splash.envFailed.title');
    case 'splash_manifest_failed':
      return t('splash.manifestFailed.title');
    case 'splash_download_failed':
      return t('splash.downloadFailed.title');
    case 'splash_spawn_failed':
      return t('splash.spawnFailed.title');
    default:
      return null;
  }
}

function dbCleanupPhaseTranslationKey(phase: DbSlimmingStartupPhase): string {
  switch (phase) {
    case 'preparing':
      return 'splash.databaseCleanup.phase.preparing';
    case 'backing-up':
      return 'splash.databaseCleanup.phase.backingUp';
    case 'copying':
      return 'splash.databaseCleanup.phase.copying';
    case 'cleaning':
      return 'splash.databaseCleanup.phase.cleaning';
    case 'compacting':
      return 'splash.databaseCleanup.phase.compacting';
    case 'verifying':
      return 'splash.databaseCleanup.phase.verifying';
    case 'finalizing':
      return 'splash.databaseCleanup.phase.finalizing';
    case 'cancelling':
      return 'splash.databaseCleanup.phase.cancelling';
  }
}

function workspaceMigrationPhaseTranslationKey(phase: WorkspaceMigrationStartupPhase): string {
  switch (phase) {
    case 'preparing':
      return 'splash.workspaceMigration.phase.preparing';
    case 'copying':
      return 'splash.workspaceMigration.phase.copying';
    case 'verifying':
      return 'splash.workspaceMigration.phase.verifying';
    case 'switching':
      return 'splash.workspaceMigration.phase.switching';
    case 'cleaning':
      return 'splash.workspaceMigration.phase.cleaning';
  }
}

function dbMigrationPhaseTranslationKey(phase: DbMigrationStartupPhase): string {
  switch (phase) {
    case 'backing-up':
      return 'splash.databaseMigration.phase.backingUp';
    case 'migrating':
      return 'splash.databaseMigration.phase.migrating';
    case 'finalizing':
      return 'splash.databaseMigration.phase.finalizing';
  }
}

export function SplashScreen() {
  const { t, i18n } = useTranslation();
  const splash = useSplash();
  const { step, totalSteps } = useEnvCheck();
  const { coverHeld, localDbGateStatus } = useAppShellCover();
  const reducedMotion = useReducedMotion();
  const handoff = useLoginHandoff();
  const [shellCoverFading, setShellCoverFading] = useState(false);
  const [dbCleanupProgress, setDbCleanupProgress] = useState<DbSlimmingStartupProgress | null>(
    null,
  );
  const [dbMigrationProgress, setDbMigrationProgress] =
    useState<DbMigrationStartupProgress | null>(null);
  const [hostOpening, setHostOpening] = useState(() => !!window.electronAPI?.localDb?.migration?.observeHost);
  const [dbMigrationRevealedFor, setDbMigrationRevealedFor] = useState<number | null>(null);
  const [workspaceMigrationProgress, setWorkspaceMigrationProgress] =
    useState<WorkspaceMigrationStartupProgress | null>(null);
  const [dbCleanupNow, setDbCleanupNow] = useState(() => Date.now());
  const [dbCleanupCancelPending, setDbCleanupCancelPending] = useState(false);
  const prevCoverHeldRef = useRef(coverHeld);
  const { width, height } = useViewportSize();
  const { scale } = desktopScale(width, height);

  useEffect(() => {
    const maintenance = window.electronAPI?.localDb?.maintenance;
    if (!maintenance?.onStartupProgress || !maintenance.getStartupProgress) return;
    let disposed = false;
    const applyProgress = (progress: DbSlimmingStartupProgress | null) => {
      if (disposed) return;
      setDbCleanupProgress(progress);
      setDbCleanupNow(Date.now());
      if (!progress || progress.phase !== 'cancelling') setDbCleanupCancelPending(false);
    };
    const unsubscribe = maintenance.onStartupProgress(applyProgress);
    void maintenance.getStartupProgress().then(applyProgress, () => {
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const migration = window.electronAPI?.localDb?.bots?.workspaceMigration;
    if (!migration?.onStartupProgress || !migration.getStartupProgress) return;
    let disposed = false;
    const applyProgress = (progress: WorkspaceMigrationStartupProgress | null) => {
      if (disposed) return;
      setWorkspaceMigrationProgress(progress);
    };
    const unsubscribe = migration.onStartupProgress(applyProgress);
    void migration.getStartupProgress().then(applyProgress, () => {
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const dbMigration = window.electronAPI?.localDb?.migration;
    if (dbMigration?.observeHost) {
      let off: (() => void) | undefined;
      let generation = 0;
      const bind = () => {
        const subscription = ++generation;
        off?.();
        const owner = getDataOwnerGeneration();
        let seq = -1;
        let done = false;
        setDbMigrationProgress(null);
        setHostOpening(true);
        off = dbMigration.observeHost!(frame => {
          if (subscription !== generation || owner !== getDataOwnerGeneration() || done || frame.seq <= seq) return;
          seq = frame.seq;
          done = frame.done || !!frame.unavailable;
          setHostOpening(!done && !frame.waiting);
          setDbMigrationProgress(done ? null : frame.progress);
        });
      };
      bind();
      const unlisten = subscribeDataOwnerGeneration(bind);
      return () => { generation++; unlisten(); off?.(); };
    }
    if (!dbMigration?.onStartupProgress || !dbMigration.getStartupProgress) return;
    let disposed = false;
    let receivedPush = false;
    const unsubscribe = dbMigration.onStartupProgress((progress) => {
      if (disposed) return;
      receivedPush = true;
      setDbMigrationProgress(progress);
    });
    void dbMigration.getStartupProgress().then(
      (progress) => {
        if (disposed || receivedPush) return;
        setDbMigrationProgress(progress);
      },
      () => {
      },
    );
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const dbMigrationStartedAt = dbMigrationProgress?.startedAt ?? null;
  const dbMigrationTotalBytes = dbMigrationProgress?.totalBytes ?? 0;

  useEffect(() => {
    if (dbMigrationStartedAt === null) {
      setDbMigrationRevealedFor(null);
      return;
    }
    if (dbMigrationTotalBytes >= DB_MIGRATION_IMMEDIATE_REVEAL_BYTES) {
      return;
    }
    const elapsedMs = Math.max(0, Date.now() - dbMigrationStartedAt);
    const remainingDelayMs = Math.max(0, DB_MIGRATION_SMALL_DB_REVEAL_DELAY_MS - elapsedMs);
    if (remainingDelayMs === 0) {
      setDbMigrationRevealedFor(dbMigrationStartedAt);
      return;
    }
    const timer = window.setTimeout(() => {
      setDbMigrationRevealedFor(dbMigrationStartedAt);
    }, remainingDelayMs);
    return () => window.clearTimeout(timer);
  }, [dbMigrationStartedAt, dbMigrationTotalBytes]);

  useEffect(() => {
    if (!dbCleanupProgress) return;
    setDbCleanupNow(Date.now());
    const timer = window.setInterval(() => setDbCleanupNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [dbCleanupProgress?.requestId]);

  const fixture = readSplashPhaseFixture();
  const realPhase = splash.phase;
  const holdAfterDone =
    coverHeld && (realPhase === 'splash_done' || realPhase === 'splash_skipped');
  const displayPhase: SplashPhase = fixture
    ? splashPhaseForFixture(fixture)
    : holdAfterDone || shellCoverFading
      ? 'splash_passed'
      : realPhase;

  const {
    isReturningSession,
    isDownloading: realIsDownloading,
    downloadProgress,
    downloadInfo,
    resetSignal,
    showManifestFailedDialog,
    showDownloadFailedDialog,
    showSpawnFailedDialog,
    onRetryManifest,
    onRetryDownload,
    onSpawnFailedDownload,
    onTipsClick,
    onTransitionEnd,
  } = splash;

  const prevResetRef = useRef(resetSignal);
  const skipTransition = resetSignal !== prevResetRef.current;
  useEffect(() => {
    prevResetRef.current = resetSignal;
  });

  const splashLifecycleActive =
    realPhase !== 'fading_out' && realPhase !== 'splash_done' && realPhase !== 'splash_skipped';

  useEffect(() => {
    const splashFinished = realPhase === 'splash_done' || realPhase === 'splash_skipped';
    if (reducedMotion && !coverHeld && splashFinished) {
      setShellCoverFading(false);
      prevCoverHeldRef.current = coverHeld;
      return;
    }
    if (prevCoverHeldRef.current && !coverHeld && splashFinished) {
      setShellCoverFading(true);
      const timer = window.setTimeout(() => setShellCoverFading(false), 500);
      prevCoverHeldRef.current = coverHeld;
      return () => window.clearTimeout(timer);
    }
    if (holdAfterDone) setShellCoverFading(false);
    prevCoverHeldRef.current = coverHeld;
  }, [coverHeld, holdAfterDone, realPhase, reducedMotion]);

  const shellCoverVisible = holdAfterDone || shellCoverFading;
  const shellCoverFadePending =
    !reducedMotion &&
    prevCoverHeldRef.current &&
    !coverHeld &&
    (realPhase === 'splash_done' || realPhase === 'splash_skipped');
  const dbMigrationVisible =
    dbMigrationProgress !== null &&
    (dbMigrationProgress.totalBytes >= DB_MIGRATION_IMMEDIATE_REVEAL_BYTES ||
      dbMigrationRevealedFor === dbMigrationProgress.startedAt);
  const activeDbMigrationProgress =
    !dbMigrationVisible || (!hostOpening && localDbGateStatus === 'ready') || localDbGateStatus === 'fatal'
      ? null
      : dbMigrationProgress;
  const holdForHost = hostOpening && localDbGateStatus !== 'fatal';
  const startupMaintenanceActive = Boolean(
    workspaceMigrationProgress || dbCleanupProgress || activeDbMigrationProgress,
  );
  const splashCanUnmount =
    !fixture &&
    (realPhase === 'splash_done' || realPhase === 'splash_skipped') &&
    !holdForHost &&
    !shellCoverVisible &&
    !shellCoverFadePending &&
    !startupMaintenanceActive;

  useEffect(() => {
    const root = document.documentElement;
    if (splashLifecycleActive || shellCoverVisible || startupMaintenanceActive || holdForHost) {
      root.setAttribute('data-splash-active', '1');
    } else {
      root.removeAttribute('data-splash-active');
    }
    return () => {
      root.removeAttribute('data-splash-active');
    };
  }, [shellCoverVisible, splashLifecycleActive, startupMaintenanceActive, holdForHost]);

  const splashExitReportedRef = useRef(false);
  useEffect(() => {
    if (splashExitReportedRef.current || holdForHost) return;
    if (
      realPhase === 'fading_out' ||
      realPhase === 'splash_done' ||
      realPhase === 'splash_skipped'
    ) {
      splashExitReportedRef.current = true;
      handoff.reportSplashExited();
    }
  }, [realPhase, handoff, holdForHost]);

  const splashExitCompletedRef = useRef(false);
  useEffect(() => {
    if (splashExitCompletedRef.current) return;
    if (splashCanUnmount) {
      splashExitCompletedRef.current = true;
      handoff.reportSplashExitCompleted();
    }
  }, [handoff, splashCanUnmount]);

  if (splashCanUnmount) {
    return null;
  }

  const isMac = window.electronAPI?.platform === 'darwin';

  const title = workspaceMigrationProgress
    ? workspaceMigrationProgress.totalCount > 1
      ? `${t('splash.workspaceMigration.title')} (${workspaceMigrationProgress.currentIndex}/${workspaceMigrationProgress.totalCount})`
      : t('splash.workspaceMigration.title')
    : dbCleanupProgress
      ? t('splash.databaseCleanup.title')
      : activeDbMigrationProgress
        ? t('splash.databaseMigration.title')
        : splashTitleFor(displayPhase, t, step, totalSteps);
  const isDownloading =
    !startupMaintenanceActive &&
    (fixture
      ? displayPhase === 'splash_updating' || displayPhase === 'splash_downloading'
      : realIsDownloading);
  const statsProgress = fixture && !realIsDownloading ? 31 : downloadProgress;
  const statsPercent = Number.isFinite(statsProgress)
    ? Math.min(statsProgress >= 100 ? 100 : 99, Math.max(0, Math.round(statsProgress)))
    : 0;
  const statsInfo =
    fixture && !realIsDownloading
      ? { speed: '11.5 MB/s', downloaded: '29.7 MB', total: '97.1 MB' }
      : downloadInfo;
  const statsDownload: DownloadProgress | undefined =
    fixture && !realIsDownloading ? undefined : downloadInfo.download;
  const statsStatus = splashDownloadStatus(statsDownload, t);
  const statsEta =
    !statsStatus && statsDownload?.etaSeconds != null && statsDownload.speedBps > 0
      ? t('downloadProgress.eta', {
          time: formatDownloadEta(
            statsDownload.etaSeconds,
            modernLocaleOf((i18n?.language ?? 'en') as SupportedLocale),
          ),
        })
      : null;
  const dialogKind = fixture
    ? displayPhase === 'splash_manifest_failed'
      ? 'manifest'
      : displayPhase === 'splash_download_failed'
        ? 'download'
        : displayPhase === 'splash_spawn_failed'
          ? 'spawn'
          : null
    : showManifestFailedDialog
      ? 'manifest'
      : showDownloadFailedDialog
        ? 'download'
        : showSpawnFailedDialog
          ? 'spawn'
          : null;
  const isEnvFailed = displayPhase === 'splash_failed';
  const showSpinner = !startupMaintenanceActive && dialogKind === null && !isEnvFailed;
  const orgSplash = handoff.startSignals?.splashExitCompleted ? null : readInitialDesktopOrgSplash();
  const useCompactOrgSplashPill = Boolean(
    orgSplash
      && !startupMaintenanceActive
      && !isDownloading
      && dialogKind === null
      && !isEnvFailed
      && handoff.brandLayout === 'splash',
  );
  const workspaceMigrationPercent = workspaceMigrationProgress
    ? Math.round(Math.min(100, Math.max(0, workspaceMigrationProgress.progress)))
    : 0;
  const dbMigrationPercent = activeDbMigrationProgress
    ? Math.round(Math.min(100, Math.max(0, activeDbMigrationProgress.progress)))
    : 0;
  const dbCleanupPercent = dbCleanupProgress
    ? Math.round(Math.min(100, Math.max(0, dbCleanupProgress.progress)))
    : 0;
  const dbCleanupElapsedMs = dbCleanupProgress
    ? Math.max(0, dbCleanupNow - dbCleanupProgress.startedAt)
    : 0;
  const dbCleanupRemainingMs = dbCleanupProgress
    ? Math.max(0, dbCleanupProgress.estimatedTotalMs - dbCleanupElapsedMs)
    : 0;
  const formatDbCleanupDuration = (milliseconds: number): string => {
    const seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
    if (seconds < 60) return t('splash.databaseCleanup.duration.seconds', { count: seconds });
    return t('splash.databaseCleanup.duration.minutes', { count: Math.ceil(seconds / 60) });
  };
  const requestDbCleanupCancel = (): void => {
    const maintenance = window.electronAPI?.localDb?.maintenance;
    if (!maintenance?.cancelStartup || !dbCleanupProgress?.cancellable) return;
    setDbCleanupCancelPending(true);
    void maintenance.cancelStartup().then(
      (result) => {
        if (!result.cancelled) setDbCleanupCancelPending(false);
      },
      () => setDbCleanupCancelPending(false),
    );
  };

  return (
    <div
      className={cn(
        'fixed inset-0 z-fullscreen overflow-hidden',
        (realPhase === 'fading_out' || shellCoverFading) && !fixture && !startupMaintenanceActive && !holdForHost
          ? 'pointer-events-none opacity-0'
          : 'opacity-100',
      )}
      style={
        {
          transition: `opacity ${
            isReturningSession ? 'var(--motion-enter)' : 'var(--splash-fade-duration)'
          } var(--splash-fade-easing)`,
          WebkitAppRegion: 'drag',
        } as React.CSSProperties
      }
      onTransitionEnd={onTransitionEnd}
      data-testid="splash-root"
    >
      <div className="relative z-raised flex h-[46px] shrink-0 items-center justify-end px-2">
        {!isMac && !startupMaintenanceActive && (
          <div style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
            <WindowControls />
          </div>
        )}
      </div>

      {useCompactOrgSplashPill ? (
        <div
          data-testid="org-splash-status-pill"
          className="pointer-events-none absolute inset-x-0 bottom-8 flex justify-center px-6"
        >
          <div
            role="status"
            aria-label={title ?? t('splash.tips.waking')}
            className="inline-flex items-center gap-2.5 rounded-full border border-[var(--login-panel-border)] bg-[var(--login-panel-bg)]/90 px-4 py-2 backdrop-blur-md"
          >
            <span
              data-testid="splash-loading-ring"
              className="inline-flex h-4 w-4 animate-spin rounded-full motion-reduce:animate-none"
              style={{
                border: '2px solid var(--login-loading-ring-track)',
                borderTopColor: LOGIN_COLORS.secondaryText,
              }}
            />
            {title !== null && (
              <span className="text-13 leading-snug text-[var(--login-secondary-text)]">
                {title}
              </span>
            )}
          </div>
        </div>
      ) : (
      <div
        data-testid="splash-stage"
        className="absolute left-1/2 top-1/2"
        style={{
          width: STAGE.width,
          height: STAGE.height,
          transform: `translate(-50%, -50%) scale(${scale})`,
          transformOrigin: '50% 50%',
        }}
      >
        <div
          className="absolute"
          style={
            {
              left: LOGIN_GROUP.x,
              top: LOGIN_GROUP.yDefault,
              width: LOGIN_GROUP.width,
              height: SPLASH_PANEL.height,
              WebkitAppRegion: 'no-drag',
            } as React.CSSProperties
          }
        >
          <LoginPanel testId="splash-panel" height={SPLASH_PANEL.height}>
            {title !== null && (
              <LoginTitleBlock
                title={title}
                subtitleMaxLines={3}
                subtitle={
                  workspaceMigrationProgress
                    ? `${t(workspaceMigrationPhaseTranslationKey(workspaceMigrationProgress.phase))} · ${workspaceMigrationPercent}%`
                    : dbCleanupProgress
                      ? `${t(dbCleanupPhaseTranslationKey(dbCleanupProgress.phase))} · ${dbCleanupPercent}%`
                      : activeDbMigrationProgress
                        ? `${t(dbMigrationPhaseTranslationKey(activeDbMigrationProgress.phase))} · ${dbMigrationPercent}%`
                        : dialogKind === 'manifest'
                          ? t('splash.manifestFailed.description')
                          : dialogKind === 'download'
                            ? t('splash.downloadFailed.description')
                            : dialogKind === 'spawn'
                              ? t('splash.spawnFailed.description')
                              : undefined
                }
              />
            )}

            {showSpinner && (
              <span
                role="status"
                aria-label={title ?? t('splash.tips.waking')}
                data-testid="splash-loading-ring"
                className="absolute inline-flex animate-spin rounded-full motion-reduce:animate-none"
                style={{
                  left: SPLASH_PANEL.spinner.x,
                  top: SPLASH_PANEL.spinner.y,
                  width: SPLASH_PANEL.spinner.size,
                  height: SPLASH_PANEL.spinner.size,
                  border: '6px solid var(--login-loading-ring-track)',
                  borderTopColor: LOGIN_COLORS.secondaryText,
                }}
              />
            )}

            {isDownloading && (
              <>
                <div
                  data-testid="splash-progress-track"
                  className="absolute overflow-hidden"
                  style={{
                    left: SPLASH_PANEL.progress.x,
                    top: SPLASH_PANEL.progress.y,
                    width: SPLASH_PANEL.progress.width,
                    height: SPLASH_PANEL.progress.height,
                    borderRadius: SPLASH_PANEL.progress.radius,
                    background: LOGIN_COLORS.splashProgressTrack,
                  }}
                >
                  <div
                    data-testid="splash-progress-fill"
                    className={cn(
                      'h-full',
                      skipTransition ? '' : 'transition-[width] duration-300',
                    )}
                    style={{
                      width: `${statsProgress}%`,
                      borderRadius: SPLASH_PANEL.progress.radius,
                      background: LOGIN_COLORS.splashProgressFill,
                    }}
                  />
                </div>
                <div
                  data-testid="splash-progress-stats"
                  className="absolute flex items-center justify-center gap-1.5"
                  style={{
                    left: SPLASH_PANEL.stats.x,
                    top: SPLASH_PANEL.stats.y,
                    width: SPLASH_PANEL.stats.width,
                    height: SPLASH_PANEL.stats.height,
                    fontSize: SPLASH_PANEL.stats.fontSize,
                    color: LOGIN_COLORS.secondaryText,
                  }}
                >
                  <span>{statsPercent}%</span>
                  {statsStatus ? (
                    statsStatus.map((part) => (
                      <span key={part} className="contents">
                        <span>·</span>
                        <span>{part}</span>
                      </span>
                    ))
                  ) : (
                    <>
                      {statsInfo.speed && (
                        <>
                          <span>·</span>
                          <span>{statsInfo.speed}</span>
                        </>
                      )}
                      {statsInfo.downloaded && statsInfo.total && (
                        <>
                          <span>·</span>
                          <span>
                            {statsInfo.downloaded} / {statsInfo.total}
                          </span>
                        </>
                      )}
                      {statsEta && (
                        <>
                          <span>·</span>
                          <span>{statsEta}</span>
                        </>
                      )}
                    </>
                  )}
                </div>
              </>
            )}

            {workspaceMigrationProgress && (
              <>
                <div
                  role="progressbar"
                  aria-label={t('splash.workspaceMigration.progressLabel')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={workspaceMigrationPercent}
                  data-testid="workspace-migration-progress-track"
                  className="absolute overflow-hidden"
                  style={{
                    left: SPLASH_PANEL.progress.x,
                    top: SPLASH_PANEL.databaseCleanup.progressY + 14,
                    width: SPLASH_PANEL.progress.width,
                    height: SPLASH_PANEL.progress.height,
                    borderRadius: SPLASH_PANEL.progress.radius,
                    background: LOGIN_COLORS.splashProgressTrack,
                  }}
                >
                  <div
                    data-testid="workspace-migration-progress-fill"
                    className="h-full transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-out)] motion-reduce:transition-none"
                    style={{
                      width: `${workspaceMigrationPercent}%`,
                      borderRadius: SPLASH_PANEL.progress.radius,
                      background: LOGIN_COLORS.splashProgressFill,
                    }}
                  />
                </div>
                {workspaceMigrationProgress.totalBytes > 0 ? (
                  <div
                    data-testid="workspace-migration-bytes"
                    className="absolute flex items-center justify-center tabular-nums"
                    style={{
                      left: SPLASH_PANEL.stats.x,
                      top: SPLASH_PANEL.databaseCleanup.statsY + 20,
                      width: SPLASH_PANEL.stats.width,
                      height: SPLASH_PANEL.stats.height,
                      fontSize: SPLASH_PANEL.stats.fontSize,
                      color: LOGIN_COLORS.secondaryText,
                    }}
                  >
                    {formatBytes(workspaceMigrationProgress.copiedBytes)} /{' '}
                    {formatBytes(workspaceMigrationProgress.totalBytes)}
                  </div>
                ) : null}
                <div
                  data-testid="workspace-migration-safety-hint"
                  className="absolute flex items-center justify-center text-center [text-wrap:pretty]"
                  style={{
                    left: SPLASH_PANEL.databaseCleanup.hint.x,
                    top: 274,
                    width: SPLASH_PANEL.databaseCleanup.hint.width,
                    height: 104,
                    fontSize: SPLASH_PANEL.stats.fontSize,
                    lineHeight: 1.45,
                    color: LOGIN_COLORS.secondaryText,
                  }}
                >
                  {t('splash.workspaceMigration.safetyHint')}
                </div>
              </>
            )}

            {!workspaceMigrationProgress && dbCleanupProgress && (
              <>
                <div
                  role="progressbar"
                  aria-label={t('splash.databaseCleanup.progressLabel')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={dbCleanupPercent}
                  data-testid="database-cleanup-progress-track"
                  className="absolute overflow-hidden"
                  style={{
                    left: SPLASH_PANEL.progress.x,
                    top: SPLASH_PANEL.databaseCleanup.progressY,
                    width: SPLASH_PANEL.progress.width,
                    height: SPLASH_PANEL.progress.height,
                    borderRadius: SPLASH_PANEL.progress.radius,
                    background: LOGIN_COLORS.splashProgressTrack,
                  }}
                >
                  <div
                    data-testid="database-cleanup-progress-fill"
                    className="h-full transition-[width] duration-300 motion-reduce:transition-none"
                    style={{
                      width: `${dbCleanupPercent}%`,
                      borderRadius: SPLASH_PANEL.progress.radius,
                      background: LOGIN_COLORS.splashProgressFill,
                    }}
                  />
                </div>
                <div
                  data-testid="database-cleanup-time"
                  className="absolute flex items-center justify-center"
                  style={{
                    left: SPLASH_PANEL.stats.x,
                    top: SPLASH_PANEL.databaseCleanup.statsY,
                    width: SPLASH_PANEL.stats.width,
                    height: SPLASH_PANEL.stats.height,
                    fontSize: SPLASH_PANEL.stats.fontSize,
                    color: LOGIN_COLORS.secondaryText,
                  }}
                >
                  {dbCleanupProgress.phase === 'finalizing'
                    ? t('splash.databaseCleanup.elapsedFinalizing', {
                        elapsed: formatDbCleanupDuration(dbCleanupElapsedMs),
                      })
                    : t('splash.databaseCleanup.elapsedAndRemaining', {
                        elapsed: formatDbCleanupDuration(dbCleanupElapsedMs),
                        remaining: formatDbCleanupDuration(dbCleanupRemainingMs),
                      })}
                </div>
                <LoginTextLink
                  testId="database-cleanup-cancel"
                  top={SPLASH_PANEL.databaseCleanup.actionY}
                  height={SPLASH_PANEL.databaseCleanup.actionHeight}
                  disabled={!dbCleanupProgress.cancellable || dbCleanupCancelPending}
                  onClick={requestDbCleanupCancel}
                >
                  {dbCleanupProgress.phase === 'cancelling' || dbCleanupCancelPending
                    ? t('splash.databaseCleanup.cancellingAction')
                    : dbCleanupProgress.phase === 'finalizing'
                      ? t('splash.databaseCleanup.finalizingAction')
                      : t('splash.databaseCleanup.cancelAction')}
                </LoginTextLink>
                <div
                  data-testid="database-cleanup-safety-hint"
                  className="absolute flex items-center justify-center text-center"
                  style={{
                    left: SPLASH_PANEL.databaseCleanup.hint.x,
                    top: SPLASH_PANEL.databaseCleanup.hint.y,
                    width: SPLASH_PANEL.databaseCleanup.hint.width,
                    height: SPLASH_PANEL.databaseCleanup.hint.height,
                    fontSize: SPLASH_PANEL.databaseCleanup.hint.fontSize,
                    lineHeight: `${SPLASH_PANEL.databaseCleanup.hint.lineHeight}px`,
                    color: LOGIN_COLORS.secondaryText,
                  }}
                >
                  {dbCleanupProgress.phase === 'finalizing'
                    ? t('splash.databaseCleanup.finalizingHint')
                    : dbCleanupProgress.phase === 'cancelling'
                      ? t('splash.databaseCleanup.cancellingHint')
                      : dbCleanupProgress.cancellable
                        ? t('splash.databaseCleanup.cancelHint')
                        : t('splash.databaseCleanup.recoveryHint')}
                </div>
              </>
            )}

            {!workspaceMigrationProgress && !dbCleanupProgress && activeDbMigrationProgress && (
              <>
                <div
                  role="progressbar"
                  aria-label={t('splash.databaseMigration.progressLabel')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={dbMigrationPercent}
                  data-testid="database-migration-progress-track"
                  className="absolute overflow-hidden"
                  style={{
                    left: SPLASH_PANEL.progress.x,
                    top: SPLASH_PANEL.databaseCleanup.progressY + 14,
                    width: SPLASH_PANEL.progress.width,
                    height: SPLASH_PANEL.progress.height,
                    borderRadius: SPLASH_PANEL.progress.radius,
                    background: LOGIN_COLORS.splashProgressTrack,
                  }}
                >
                  <div
                    data-testid="database-migration-progress-fill"
                    className="h-full transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-out)] motion-reduce:transition-none"
                    style={{
                      width: `${dbMigrationPercent}%`,
                      borderRadius: SPLASH_PANEL.progress.radius,
                      background: LOGIN_COLORS.splashProgressFill,
                    }}
                  />
                </div>
                {activeDbMigrationProgress.phase === 'backing-up' && activeDbMigrationProgress.totalBytes > 0 ? (
                  <div
                    data-testid="database-migration-stats"
                    className="absolute flex items-center justify-center tabular-nums"
                    style={{
                      left: SPLASH_PANEL.stats.x,
                      top: SPLASH_PANEL.databaseCleanup.statsY + 20,
                      width: SPLASH_PANEL.stats.width,
                      height: SPLASH_PANEL.stats.height,
                      fontSize: SPLASH_PANEL.stats.fontSize,
                      color: LOGIN_COLORS.secondaryText,
                    }}
                  >
                    {formatBytes(activeDbMigrationProgress.copiedBytes)} /{' '}
                    {formatBytes(activeDbMigrationProgress.totalBytes)}
                  </div>
                ) : activeDbMigrationProgress.phase === 'migrating' &&
                  activeDbMigrationProgress.totalMigrations > 0 ? (
                  <div
                    data-testid="database-migration-stats"
                    className="absolute flex items-center justify-center tabular-nums"
                    style={{
                      left: SPLASH_PANEL.stats.x,
                      top: SPLASH_PANEL.databaseCleanup.statsY + 20,
                      width: SPLASH_PANEL.stats.width,
                      height: SPLASH_PANEL.stats.height,
                      fontSize: SPLASH_PANEL.stats.fontSize,
                      color: LOGIN_COLORS.secondaryText,
                    }}
                  >
                    {t('splash.databaseMigration.stepCount', {
                      current: Math.min(
                        activeDbMigrationProgress.totalMigrations,
                        activeDbMigrationProgress.completedMigrations + 1,
                      ),
                      total: activeDbMigrationProgress.totalMigrations,
                    })}
                  </div>
                ) : null}
                <div
                  data-testid="database-migration-safety-hint"
                  className="absolute flex items-center justify-center text-center [text-wrap:pretty]"
                  style={{
                    left: SPLASH_PANEL.databaseCleanup.hint.x,
                    top: 274,
                    width: SPLASH_PANEL.databaseCleanup.hint.width,
                    height: 104,
                    fontSize: SPLASH_PANEL.stats.fontSize,
                    lineHeight: 1.45,
                    color: LOGIN_COLORS.secondaryText,
                  }}
                >
                  {t('splash.databaseMigration.safetyHint')}
                </div>
              </>
            )}

            {isEnvFailed && (
              <LoginPrimaryButton testId="splash-retry-button" onClick={onTipsClick}>
                {t('splash.envFailed.retry')}
              </LoginPrimaryButton>
            )}

            {dialogKind === 'manifest' && (
              <LoginPrimaryButton testId="splash-manifest-failed-cta" onClick={onRetryManifest}>
                {t('splash.manifestFailed.confirm')}
              </LoginPrimaryButton>
            )}
            {dialogKind === 'download' && (
              <LoginPrimaryButton testId="splash-download-failed-cta" onClick={onRetryDownload}>
                {t('splash.downloadFailed.confirm')}
              </LoginPrimaryButton>
            )}
            {dialogKind === 'spawn' && (
              <LoginPrimaryButton testId="splash-spawn-failed-cta" onClick={onSpawnFailedDownload}>
                {t('splash.spawnFailed.confirm')}
              </LoginPrimaryButton>
            )}
          </LoginPanel>
        </div>
      </div>
      )}
    </div>
  );
}

function splashDownloadStatus(
  download: DownloadProgress | undefined,
  t: TFunction,
): string[] | null {
  if (!download || download.phase === 'downloading') return null;
  if (download.phase === 'retrying') {
    const parts = [t(`downloadProgress.retry.${download.retryReason ?? 'network'}`)];
    if (download.attempt) parts.push(t('downloadProgress.attempt', { attempt: download.attempt }));
    return parts;
  }
  if (download.phase === 'verifying' || download.phase === 'installing')
    return [t(`downloadProgress.phase.${download.phase}`)];
  return null;
}
