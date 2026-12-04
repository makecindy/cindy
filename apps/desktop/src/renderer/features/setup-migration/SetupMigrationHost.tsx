/**
 * Main-window host for the Migration Assistant and the get-started guide:
 * - answers another computer's read of this window's interface preferences (whitelist only);
 * - after a sign-in or local-mode entry made in this run, asks Main once whether to show the
 *   get-started guide and which path it takes (docs/product-rules/first-run-guide.md). A
 *   session restored at startup is not a sign-in and never opens the full guide (only checks a
 *   deferred returning-user offer when `pendingMigrationOffer` is set);
 * - degrades to a non-intrusive offer banner when the user has already started working;
 * - restores guide / checklist walkthrough continuity after a preference-apply page reload;
 * - renders the setup dialog, offer banner and walkthrough bar wherever opened from.
 */
import { useEffect, useRef } from 'react';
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
import { SetupMigrationDialog } from './SetupMigrationDialog';
import { SetupMigrationWalkthroughBar } from './SetupMigrationWalkthroughBar';
import {
  clearSetupMigrationOfferBanner,
  getSetupMigrationState,
  openSetupMigration,
  showSetupMigrationOfferBanner,
  startSetupMigrationWalkthrough,
  useSetupMigrationDialog,
  useSetupMigrationOfferBanner,
  useSetupMigrationWalkthrough,
} from './setupMigrationStore';

const log = createLogger('setup-migration');
/** Leave the first seconds after sign-in to the login hand-off and localDb ready gate. */
const SIGN_IN_SETTLE_MS = 2000;

const LEGACY_POLL_MS = 1000;

/**
 * Resolves once the earlier-version data screen is no longer up (confirming, copying, or
 * showing that it failed). Main clears the failed screen without a push, so this polls.
 */
async function legacyMigrationSettled(stillWanted: () => boolean): Promise<void> {
  const api = window.electronAPI?.legacyMigration;
  if (!api) return;
  while (stillWanted()) {
    const phase = (await api.getState().catch(() => null))?.phase ?? null;
    if (phase !== 'confirm' && phase !== 'running' && phase !== 'failed') return;
    await new Promise((resolve) => window.setTimeout(resolve, LEGACY_POLL_MS));
  }
}

/**
 * True when the user has already started interacting elsewhere (typing non-empty text,
 * opened another dialog, or navigated into Settings / a task) so popping a full modal would
 * interrupt them.
 */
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
  if (!banner || migrationOpen || guideOpen || walkthroughActive) {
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

  const { guide, persistent } = banner;
  const source = guide.recommendedSource ?? null;
  const dismissOffer = () => {
    clearSetupMigrationOfferBanner();
    if (persistent) {
      void window.electronAPI?.setupMigration?.dismiss({ kind: 'pending-offer' }).catch(() => {});
    }
  };
  const startMigration = () => {
    clearSetupMigrationOfferBanner();
    if (source) {
      openSetupMigration({
        initialDeviceId: source.deviceId,
        initialSourceName: source.name,
        autoPreview: true,
      });
    } else {
      openFirstRunGuide({
        manual: false,
        migration: guide.migration,
        legacyMigrated: guide.legacyMigrated,
        hasOtherDesktops: guide.hasOtherDesktops,
        recommendedSource: guide.recommendedSource,
        otherDesktops: guide.otherDesktops,
      });
    }
  };

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-float-top flex justify-center px-4">
      <div
        role="status"
        className="pointer-events-auto flex w-full max-w-[640px] items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2.5 text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)]"
      >
        <Laptop size={16} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-[var(--text-secondary)]" />
        <span className="min-w-0 flex-1 truncate text-13">
          {source
            ? t('firstRunGuide.offerBanner.ready', { name: source.name })
            : t('firstRunGuide.offerBanner.generic')}
        </span>
        <Button variant="cta" size="sm" compact onClick={startMigration}>
          {source ? t('firstRunGuide.offerBanner.migrate') : t('firstRunGuide.offerBanner.open')}
        </Button>
        <button
          type="button"
          onClick={dismissOffer}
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

export function SetupMigrationHost() {
  const { mode, dataOwnerId, dataOwnerGeneration, isAuthenticated, isInitializing } = useAuth();
  // An account, or local mode: both are a person starting to use this computer.
  const signedInOwner =
    !isInitializing && ((mode === 'cloud' && isAuthenticated) || mode === 'local') ? dataOwnerId : null;
  const signedInOwnerRef = useRef(signedInOwner);
  useEffect(() => {
    signedInOwnerRef.current = signedInOwner;
  }, [signedInOwner]);
  /** The startup auth decision has been seen; owners that appear after it started in this run. */
  const startupSeen = useRef(false);
  const askedOwners = useRef(new Set<string>());
  const checkedPendingOwners = useRef(new Set<string>());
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

  // Restore guide / checklist walkthrough continuity after a preference-apply page reload.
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
    if (!startupSeen.current) {
      startupSeen.current = true;
      // Restored at startup: this account signed in on this computer before.
      // Never pop the full guide; only surface a gentle banner if a previous sign-in deferred
      // a returning-user migration offer while all other desktops were unreachable.
      if (signedInOwner) {
        askedOwners.current.add(signedInOwner);
        if (!checkedPendingOwners.current.has(signedInOwner)) {
          checkedPendingOwners.current.add(signedInOwner);
          const owner = signedInOwner;
          const timer = window.setTimeout(() => {
            void (async () => {
              try {
                const state = await window.electronAPI?.setupMigration?.state?.();
                if (!state?.pendingMigrationOffer || signedInOwnerRef.current !== owner) return;
                const guide = await window.electronAPI?.setupMigration?.firstRunGuide?.({ pendingOnly: true });
                if (!guide?.show || !guide.migration || signedInOwnerRef.current !== owner) return;
                if (getSetupMigrationState().open || getFirstRunGuideState().open) return;
                showSetupMigrationOfferBanner({ kind: 'returning-offer', persistent: true, guide });
              } catch {
                // Best-effort deferred reminder.
              }
            })();
          }, SIGN_IN_SETTLE_MS);
          return () => window.clearTimeout(timer);
        }
      }
      return;
    }
    if (!signedInOwner || askedOwners.current.has(signedInOwner)) return;
    // Prewarm the read-only local session scan during the settle window so the
    // get-started guide opens with warm scan results instead of waiting on slow disks.
    void window.electronAPI?.localDb?.sessionImport?.scan?.().catch(() => undefined);
    const timer = window.setTimeout(() => {
      askedOwners.current.add(signedInOwner);
      void (async () => {
        try {
          // Earlier-version data is confirmed and copied before the app opens; the guide
          // follows it instead of appearing on top of it.
          await legacyMigrationSettled(() => signedInOwnerRef.current === signedInOwner);
          // Older preloads (and partial test shells) have no such call; Settings still opens it.
          const guide = await window.electronAPI?.setupMigration?.firstRunGuide?.();
          // Main answers `show` only once, so honor it unless the account changed meanwhile.
          if (!guide?.show || signedInOwnerRef.current !== signedInOwner) return;
          // Already in the assistant or the guide by hand: do not stack a second window.
          if (getSetupMigrationState().open || getFirstRunGuideState().open) return;
          // If the person already started typing/working elsewhere, degrade to a subtle banner
          // instead of hijacking focus with a modal.
          if (isUserBusyInWindow()) {
            showSetupMigrationOfferBanner({ kind: 'returning-offer', persistent: false, guide });
            return;
          }
          openFirstRunGuide({
            manual: false,
            migration: guide.migration,
            legacyMigrated: guide.legacyMigrated,
            hasOtherDesktops: guide.hasOtherDesktops,
            recommendedSource: guide.recommendedSource,
            otherDesktops: guide.otherDesktops,
          });
        } catch (error) {
          log.warn('get-started guide check unavailable', error);
        }
      })();
    }, SIGN_IN_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [isInitializing, signedInOwner]);

  return (
    <>
      <SetupMigrationDialog />
      <SetupMigrationWalkthroughBar />
      <SetupMigrationOfferBanner />
    </>
  );
}
