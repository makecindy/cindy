import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppShellCover } from '@/contexts/AppShellCoverContext';
import { useAuth } from '@/contexts/AuthContext';
import { useEnvCheck } from '@/contexts/EnvCheckContext';
import { useUpdateStatus } from '@/hooks/useUpdateStatus';

const websiteUrl = () => window.electronAPI.clientEndpoints.websiteUrl;

export type SplashPhase =
  | 'init'
  | 'splash_checking_update'
  | 'splash_updating'
  | 'splash_update_done'
  | 'splash_manifest_failed'
  | 'splash_download_failed'
  | 'splash_spawn_failed'
  | 'splash_checking'
  | 'splash_downloading'
  | 'splash_passed'
  | 'splash_failed'
  | 'fading_out'
  | 'splash_done'
  | 'splash_skipped';

interface TipsInfo {
  tipsText: string | null;
  tipsClickable: boolean;
  tipsDestructive: boolean;
}

export const SPLASH_PHASE_FIXTURE_VALUES = Object.freeze([
  'checking_update',
  'updating',
  'update_done',
  'checking',
  'downloading',
  'failed',
  'manifest_failed',
  'download_failed',
  'spawn_failed',
] as const);
export type SplashPhaseFixtureValue = (typeof SPLASH_PHASE_FIXTURE_VALUES)[number];

export function splashPhaseForFixture(value: SplashPhaseFixtureValue): SplashPhase {
  return value === 'failed' ? 'splash_failed' : (`splash_${value}` as SplashPhase);
}

export function readSplashPhaseFixture(
  env: { DEV?: boolean; VITE_SPLASH_PHASE_FIXTURE?: unknown } | undefined = import.meta.env,
): SplashPhaseFixtureValue | null {
  if (!env?.DEV) return null;
  const raw =
    typeof env.VITE_SPLASH_PHASE_FIXTURE === 'string' ? env.VITE_SPLASH_PHASE_FIXTURE.trim() : '';
  if (!raw) return null;
  return (SPLASH_PHASE_FIXTURE_VALUES as readonly string[]).includes(raw)
    ? (raw as SplashPhaseFixtureValue)
    : null;
}

const FIRST_LAUNCH_MIN_DISPLAY_MS = 3000;
const RETURNING_SESSION_MIN_DISPLAY_MS = 2000;
const FADE_FALLBACK_MS = 500;
const RETURNING_SESSION_FADE_FALLBACK_MS = 350;
const AUTO_RELAUNCH_DELAY_MS = 1_500;

function resolveReturningSession(): boolean {
  try {
    return window.electronAPI?.authHasPersistedSessionHintSync?.() === true;
  } catch {
    return false;
  }
}

export function useSplash() {
  const { t } = useTranslation();
  const hostManagedEngines = window.electronAPI?.hostClientMode === true;
  const {
    status: envStatus,
    downloadProgress,
    downloadInfo,
    updateVersion,
    step,
    totalSteps,
    resetSignal,
    checkEnvironment,
  } = useEnvCheck();
  const { startupTarget } = useAppShellCover();
  const { mode } = useAuth();
  const localAppReady = mode === 'local' && startupTarget === 'app';
  const { errorCode: updateErrorCode } = useUpdateStatus();

  const [phase, setPhase] = useState<SplashPhase>('init');
  const [minTimeElapsed, setMinTimeElapsed] = useState(false);
  const [isReturningSession] = useState(resolveReturningSession);
  const minDisplayMs = isReturningSession
    ? RETURNING_SESSION_MIN_DISPLAY_MS
    : FIRST_LAUNCH_MIN_DISPLAY_MS;

  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const minTimeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    minTimeTimerRef.current = setTimeout(() => setMinTimeElapsed(true), minDisplayMs);
    return () => {
      if (minTimeTimerRef.current !== null) {
        clearTimeout(minTimeTimerRef.current);
        minTimeTimerRef.current = null;
      }
    };
  }, [minDisplayMs]);

  useEffect(() => {
    switch (envStatus) {
      case 'checking_update':
        setPhase('splash_checking_update');
        break;
      case 'updating':
        setPhase('splash_updating');
        break;
      case 'update_done':
        setPhase('splash_update_done');
        break;
      case 'manifest_failed':
        setPhase('splash_manifest_failed');
        break;
      case 'download_failed':
        setPhase('splash_download_failed');
        break;
      case 'checking':
        setPhase('splash_checking');
        break;
      case 'downloading':
        setPhase('splash_downloading');
        break;
      case 'passed':
        setPhase('splash_passed');
        break;
      case 'failed':
        setPhase('splash_failed');
        break;
    }
  }, [envStatus]);

  useEffect(() => {
    if (updateErrorCode === 'updater_spawn_failed' && phase === 'splash_update_done') {
      setPhase('splash_spawn_failed');
    }
  }, [updateErrorCode, phase]);

  useEffect(() => {
    if (envStatus !== 'passed') return;
    if (phase === 'fading_out' && startupTarget === 'splash') {
      setPhase('splash_passed');
    } else if (phase === 'splash_passed' && startupTarget !== 'splash' && (localAppReady || minTimeElapsed)) {
      setPhase('fading_out');
    }
  }, [envStatus, phase, minTimeElapsed, startupTarget, localAppReady]);

  useEffect(() => {
    if (phase !== 'fading_out') return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const delay = reducedMotion
      ? 10
      : isReturningSession
        ? RETURNING_SESSION_FADE_FALLBACK_MS
        : FADE_FALLBACK_MS;

    fallbackTimerRef.current = setTimeout(() => {
      setPhase((current) => current === 'fading_out' ? 'splash_done' : current);
    }, delay);

    return () => {
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };
  }, [phase, isReturningSession]);

  const tips: TipsInfo = useMemo<TipsInfo>(() => {
    switch (phase) {
      case 'splash_checking_update':
        return {
          tipsText: t('splash.tips.checkingUpdate'),
          tipsClickable: false,
          tipsDestructive: false,
        };
      case 'splash_updating':
        return {
          tipsText: t('splash.tips.updating'),
          tipsClickable: false,
          tipsDestructive: false,
        };
      case 'splash_update_done':
        return {
          tipsText: t('splash.tips.updateDone'),
          tipsClickable: false,
          tipsDestructive: false,
        };
      case 'splash_manifest_failed':
        return { tipsText: null, tipsClickable: false, tipsDestructive: false };
      case 'splash_download_failed':
        return { tipsText: null, tipsClickable: false, tipsDestructive: false };
      case 'splash_spawn_failed':
        return { tipsText: null, tipsClickable: false, tipsDestructive: false };
      case 'splash_checking':
        return {
          tipsText: t(hostManagedEngines ? 'splash.tips.hostManagedEngines' : 'splash.tips.checkingEnv'),
          tipsClickable: false,
          tipsDestructive: false,
        };
      case 'splash_downloading': {
        const suffix = step && totalSteps ? `(${step}/${totalSteps})` : '';
        return {
          tipsText: `${t('splash.tips.waking')}${suffix}`,
          tipsClickable: false,
          tipsDestructive: false,
        };
      }
      case 'splash_passed':
      case 'fading_out':
        return { tipsText: t(hostManagedEngines ? 'splash.tips.hostManagedEngines' : 'splash.tips.waking'), tipsClickable: false, tipsDestructive: false };
      case 'splash_failed':
        return { tipsText: t('splash.tips.envFailed'), tipsClickable: true, tipsDestructive: true };
      default:
        return { tipsText: null, tipsClickable: false, tipsDestructive: false };
    }
  }, [phase, step, totalSteps, hostManagedEngines, t]);

  const showManifestFailedDialog = phase === 'splash_manifest_failed';
  const showDownloadFailedDialog = phase === 'splash_download_failed';
  const showSpawnFailedDialog = phase === 'splash_spawn_failed';

  const onRetryManifest = useCallback(() => {
    checkEnvironment();
  }, [checkEnvironment]);

  const onRetryDownload = useCallback(() => {
    checkEnvironment();
  }, [checkEnvironment]);

  const mountedAtRef = useRef(Date.now());
  const autoRelaunchFiredRef = useRef(false);
  useEffect(() => {
    if (phase !== 'splash_update_done') {
      autoRelaunchFiredRef.current = false;
      return;
    }
    if (autoRelaunchFiredRef.current) return;

    const minDisplayRemaining = Math.max(
      0,
      FIRST_LAUNCH_MIN_DISPLAY_MS - (Date.now() - mountedAtRef.current),
    );
    const relaunchDelay = Math.max(AUTO_RELAUNCH_DELAY_MS, minDisplayRemaining);
    const timer = setTimeout(() => {
      autoRelaunchFiredRef.current = true;
      const theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
      void window.electronAPI
        .autoRelaunchToUpdate(theme)
        .then((result) => {
          if (!result.accepted) void checkEnvironment();
        })
        .catch(() => {
          void checkEnvironment();
        });
    }, relaunchDelay);

    return () => clearTimeout(timer);
  }, [phase, checkEnvironment]);

  const onSpawnFailedDownload = useCallback(() => {
    window.open(websiteUrl(), '_blank');
  }, []);

  const isDownloading = phase === 'splash_downloading' || phase === 'splash_updating';

  const onTipsClick = useCallback(() => {
    if (phase === 'splash_failed') {
      checkEnvironment();
    }
  }, [phase, checkEnvironment]);

  const onTransitionEnd = useCallback(
    (e: React.TransitionEvent) => {
      if (e.propertyName === 'opacity' && phase === 'fading_out') {
        setPhase((current) => current === 'fading_out' ? 'splash_done' : current);
      }
    },
    [phase],
  );

  const skipSplash = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (minTimeTimerRef.current !== null) {
      clearTimeout(minTimeTimerRef.current);
      minTimeTimerRef.current = null;
    }
    setPhase('splash_skipped');
  }, []);

  return {
    phase,
    isReturningSession,
    isDownloading,
    downloadProgress,
    downloadInfo,
    resetSignal,
    tipsText: tips.tipsText,
    tipsClickable: tips.tipsClickable,
    tipsDestructive: tips.tipsDestructive,
    showManifestFailedDialog,
    showDownloadFailedDialog,
    showSpawnFailedDialog,
    updateVersion,
    onRetryManifest,
    onRetryDownload,
    onSpawnFailedDownload,
    onTipsClick,
    onTransitionEnd,
    skipSplash,
  };
}
