import { lazy, Suspense, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Laptop, ListChecks, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import { getFirstRunGuideState, openFirstRunGuide, useFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';
import { createLogger } from '@/lib/logger';
import type { SetupMigrationReloadResume } from '../../../shared/setupMigration';
import { openChecklistRoute } from './checklistTargets';
import { readPortableRendererPrefs } from './rendererPrefs';
import { startChecklistWalkthrough } from './SetupMigrationChecklist';
const SetupMigrationDialog = lazy(() =>
  import('./SetupMigrationDialog').then((module) => ({ default: module.SetupMigrationDialog })),
);
const SetupMigrationWalkthroughBar = lazy(() =>
  import('./SetupMigrationWalkthroughBar').then((module) => ({
    default: module.SetupMigrationWalkthroughBar,
  })),
);
import {
  clearSetupMigrationOfferBanner,
  getSetupMigrationState,
  showSetupMigrationOfferBanner,
  startSetupMigrationWalkthrough,
  useSetupMigrationDialog,
  useSetupMigrationOfferBanner,
  useSetupMigrationWalkthrough,
} from './setupMigrationStore';

const log = createLogger('setup-migration');
const SIGN_IN_SETTLE_MS = 2000;

const LEGACY_POLL_MS = 1000;

async function legacyMigrationSettled(stillWanted: () => boolean): Promise<void> {
  const api = window.electronAPI?.legacyMigration;
  if (!api) return;
  while (stillWanted()) {
    const phase = (await api.getState().catch(() => null))?.phase ?? null;
    if (phase !== 'confirm' && phase !== 'running' && phase !== 'failed') return;
    await new Promise((resolve) => window.setTimeout(resolve, LEGACY_POLL_MS));
  }
}

function isUserBusyInWindow(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('[role="dialog"]')) return true;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    if (active.value.trim().length > 0) return true;
  } else if (active instanceof HTMLElement && active.isContentEditable) {
    if ((active.textContent ?? '').trim().length > 0) return true;
  }
  const path = `${window.location?.pathname || ''}${window.location?.hash || ''}`;
  if (path.includes('/settings')) return true;
  return false;
}

function SetupMigrationOfferBanner() {
  const { t } = useTranslation();
  const banner = useSetupMigrationOfferBanner();
  const migrationOpen = useSetupMigrationDialog().open;
  const guideOpen = useFirstRunGuide().open;
  const walkthroughActive = useSetupMigrationWalkthrough() !== null;
  if (!banner || banner.kind === 'home-migration' || migrationOpen || guideOpen || walkthroughActive) {
    return null;
  }

  if (banner.kind === 'post-reload-checklist') {
    return (
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-float-top flex justify-center px-4">
        <div
          role="status"
          className="pointer-events-auto flex w-full max-w-[600px] items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2.5 text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)]"
        >
          <ListChecks size={16} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-[var(--text-secondary)]" />
          <span className="min-w-0 flex-1 truncate text-13">
            {t('setupMigration.settings.pending', { count: banner.pendingCount })}
          </span>
          <Button
            variant="cta"
            size="sm"
            compact
            onClick={() => {
              clearSetupMigrationOfferBanner();
              startChecklistWalkthrough(banner.checklist, openChecklistRoute);
            }}
          >
            {t('setupMigration.checklist.startAll', { count: banner.pendingCount })}
          </Button>
          <button
            type="button"
            onClick={clearSetupMigrationOfferBanner}
            aria-label={t('setupMigration.walkthrough.stop')}
            title={t('setupMigration.walkthrough.stop')}
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  const startGuide = () => {
    clearSetupMigrationOfferBanner();
    openFirstRunGuide({ manual: false, migration: false, legacyMigrated: banner.legacyMigrated });
  };

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-float-top flex justify-center px-4">
      <div
        role="status"
        className="pointer-events-auto flex w-full max-w-[640px] items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2.5 text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)]"
      >
        <Laptop size={16} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-[var(--text-secondary)]" />
        <span className="min-w-0 flex-1 truncate text-13">
          {t('firstRunGuide.offerBanner.generic')}
        </span>
        <Button variant="cta" size="sm" compact onClick={startGuide}>
          {t('firstRunGuide.offerBanner.open')}
        </Button>
        <button
          type="button"
          onClick={clearSetupMigrationOfferBanner}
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

function SetupMigrationDialogHost() {
  const { open } = useSetupMigrationDialog();
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <SetupMigrationDialog />
    </Suspense>
  );
}

function SetupMigrationWalkthroughBarHost() {
  const active = useSetupMigrationWalkthrough() !== null;
  if (!active) return null;
  return (
    <Suspense fallback={null}>
      <SetupMigrationWalkthroughBar />
    </Suspense>
  );
}

export function SetupMigrationHost() {
  const { mode, dataOwnerId, dataOwnerGeneration, isAuthenticated, isInitializing } = useAuth();
  const signedInOwner =
    !isInitializing && ((mode === 'cloud' && isAuthenticated) || mode === 'local') ? dataOwnerId : null;
  const signedInOwnerRef = useRef(signedInOwner);
  useEffect(() => {
    signedInOwnerRef.current = signedInOwner;
  }, [signedInOwner]);
  const startupOwner = useRef<string | null | undefined>(undefined);
  const askedOwners = useRef(new Set<string>());
  const resumeRead = useRef<{ generation: number; result: Promise<SetupMigrationReloadResume | null> } | null>(null);

  useEffect(() => {
    const api = window.electronAPI?.setupMigration;
    if (!api) return;
    const unsubscribe = api.host.onRequest((request) => {
      if (!isDataOwnerPushStampCurrent(request.ownerStamp) || Date.now() > request.expiresAt) {
        api.host.reply({ requestId: request.requestId, failed: true });
        return;
      }
      try {
        api.host.reply({ requestId: request.requestId, prefs: readPortableRendererPrefs() });
      } catch {
        api.host.reply({ requestId: request.requestId, failed: true });
      }
    });
    api.host.ready();
    return unsubscribe;
  }, []);

  useEffect(() => {
    const api = window.electronAPI?.setupMigration;
    if (!signedInOwner || !api?.reloadResume) return;
    if (!resumeRead.current || resumeRead.current.generation !== dataOwnerGeneration) {
      resumeRead.current = { generation: dataOwnerGeneration, result: api.reloadResume(dataOwnerGeneration) };
    }
    let cancelled = false;
    void resumeRead.current.result.then(async (resume) => {
      if (cancelled || signedInOwnerRef.current !== signedInOwner || !resume) return;
      askedOwners.current.add(signedInOwner);
      if (resume.action === 'guide') {
        openFirstRunGuide({
          manual: resume.manual,
          migration: resume.migration,
          legacyMigrated: resume.legacyMigrated,
          hasOtherDesktops: resume.hasOtherDesktops,
          initialStep: 'migration',
        });
        return;
      }
      const { lastRun } = await api.state();
      if (cancelled || signedInOwnerRef.current !== signedInOwner || !lastRun) return;
      const { checklist, sourceName } = lastRun;
      if (resume.action === 'open-item') {
        const item = checklist.find((candidate) => candidate.id === resume.itemId);
        if (item) void openChecklistRoute(item);
      } else if (resume.action === 'walkthrough') {
        const pending = checklist.filter((item) => !item.done && resume.itemIds.includes(item.id));
        if (pending.length === 0) return;
        startSetupMigrationWalkthrough(pending.map((item) => item.id));
        void openChecklistRoute(pending[0]);
      } else {
        const pendingCount = checklist.filter((item) => !item.done).length;
        if (pendingCount > 0) {
          showSetupMigrationOfferBanner({ kind: 'post-reload-checklist', sourceName, pendingCount, checklist });
        }
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [signedInOwner, dataOwnerGeneration]);

  useEffect(() => {
    if (isInitializing) return;
    if (startupOwner.current === undefined) startupOwner.current = signedInOwner;
    if (!signedInOwner || askedOwners.current.has(signedInOwner)) return;
    const pendingOnly = startupOwner.current === signedInOwner;
    if (pendingOnly && mode !== 'cloud') return;
    let cancelled = false;
    const isCurrent = () => !cancelled && signedInOwnerRef.current === signedInOwner;
    const migrationSession = getSetupMigrationState().session;
    const guideSession = getFirstRunGuideState().session;
    if (!pendingOnly) void window.electronAPI?.localDb?.sessionImport?.scan?.().catch(() => undefined);
    const timer = window.setTimeout(() => {
      if (askedOwners.current.has(signedInOwner)) return;
      askedOwners.current.add(signedInOwner);
      void (async () => {
        try {
          const api = window.electronAPI?.setupMigration;
          if (pendingOnly) {
            const state = await api?.state?.();
            if (!state?.pendingMigrationOffer || state.lastRun) return;
          } else {
            await legacyMigrationSettled(isCurrent);
          }
          if (!isCurrent()) return;
          const guide = pendingOnly ? await api?.firstRunGuide?.({ pendingOnly: true }) : await api?.firstRunGuide?.();
          if (!guide?.show || !isCurrent()) return;
          if (pendingOnly && !guide.migration) return;
          const migration = getSetupMigrationState();
          const welcome = getFirstRunGuideState();
          if (migration.open || welcome.open || migration.session !== migrationSession || welcome.session !== guideSession) return;
          if (mode === 'cloud' && (guide.migration || guide.hasOtherDesktops)) {
            showSetupMigrationOfferBanner({
              kind: 'home-migration', ownerId: signedInOwner, pending: pendingOnly || !guide.migration,
            });
            if (!guide.legacyMigrated) return;
          }
          if (isUserBusyInWindow()) {
            showSetupMigrationOfferBanner({ kind: 'guide', legacyMigrated: guide.legacyMigrated });
            return;
          }
          openFirstRunGuide({ manual: false, migration: false, legacyMigrated: guide.legacyMigrated });
        } catch (error) {
          log.warn('get-started guide check unavailable', error);
        }
      })();
    }, SIGN_IN_SETTLE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isInitializing, mode, signedInOwner]);

  return (
    <>
      <SetupMigrationDialogHost />
      <SetupMigrationWalkthroughBarHost />
      <SetupMigrationOfferBanner />
    </>
  );
}
