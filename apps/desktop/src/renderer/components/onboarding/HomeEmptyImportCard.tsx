/**
 * 0-task empty state fallback card for the local new-task home.
 *
 * Shown only when the user has zero local tasks, a usable model is already connected,
 * the get-started guide is closed, the card has not been dismissed for this owner,
 * and a read-only local scan finds recent external tasks to continue.
 * Disappears permanently once dismissed or once any task exists.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Download, X } from 'lucide-react';

import { IMPORT_SOURCE_NAMES, ImportSourceMark } from '@/components/icons/ImportSourceMark';
import { Button } from '@/components/ui/button';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { useFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';
import { list as listLocalSessions } from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { ImportCandidate } from '../../../shared/sessionImport';

const PREVIEW_LIMIT = 3;
const DISMISS_KEY_PREFIX = 'cindy.homeEmptyImport.dismissed.';

function dismissStorageKey(ownerId: string | null): string {
  return `${DISMISS_KEY_PREFIX}${ownerId || 'local'}`;
}

function readDismissed(ownerId: string | null): boolean {
  try {
    return window.localStorage.getItem(dismissStorageKey(ownerId)) === '1';
  } catch {
    return false;
  }
}

export function dismissHomeEmptyImport(ownerId: string | null): void {
  try {
    if (!readDismissed(ownerId)) window.localStorage.setItem(dismissStorageKey(ownerId), '1');
  } catch {
    // Ignore storage restrictions; dismissal still holds in memory for this session.
  }
}

function isoOf(ms: number): string | undefined {
  return ms > 0 ? new Date(ms).toISOString() : undefined;
}

export function HomeEmptyImportCard({
  ownerId,
  narrow,
  enabled,
  hasLocalTasks,
}: {
  ownerId: string | null;
  narrow: boolean;
  enabled: boolean;
  hasLocalTasks?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const firstRunGuideOpen = useFirstRunGuide().open;

  const [dismissed, setDismissed] = useState(() => readDismissed(ownerId));
  const [recent, setRecent] = useState<ImportCandidate[] | null>(null);
  const [starting, setStarting] = useState(false);
  const scannedOwnerRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    setDismissed(readDismissed(ownerId));
    setRecent(null);
    scannedOwnerRef.current = undefined;
  }, [ownerId]);

  const active = enabled && !hasLocalTasks && !firstRunGuideOpen && !dismissed;

  useEffect(() => {
    if (!hasLocalTasks) return;
    dismissHomeEmptyImport(ownerId);
    setDismissed(true);
  }, [hasLocalTasks, ownerId]);

  useEffect(() => {
    if (!active) return;
    if (scannedOwnerRef.current === ownerId) return;
    const api = window.electronAPI?.localDb?.sessionImport;
    if (!api?.scan) return;
    let cancelled = false;
    void listLocalSessions(1, 'archived', { includePinned: false })
      .then((archived) => {
        if (cancelled) return null;
        if (archived.length > 0) {
          dismissHomeEmptyImport(ownerId);
          setDismissed(true);
          return null;
        }
        return api.scan({ force: false });
      })
      .then((result) => {
        if (cancelled || !result) return;
        scannedOwnerRef.current = ownerId;
        const items = result.candidates
          .filter((c) => !c.hidden && !c.missingDir && !c.unsupportedVersion)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, PREVIEW_LIMIT);
        setRecent(items);
      })
      .catch(() => {
        if (!cancelled) setRecent([]);
      });
    return () => {
      cancelled = true;
    };
  }, [active, ownerId]);

  const dismiss = useCallback(() => {
    dismissHomeEmptyImport(ownerId);
    setDismissed(true);
  }, [ownerId]);

  const startImport = useCallback(async () => {
    if (!recent || recent.length === 0 || starting) return;
    const api = window.electronAPI?.localDb?.sessionImport;
    if (!api?.start) return;
    setStarting(true);
    try {
      await api.start(recent.map((item) => item.key));
      dismissHomeEmptyImport(ownerId);
      setDismissed(true);
      toast.success(t('onboarding.homeEmptyImport.started', { count: recent.length }));
    } catch {
      toast.error(t('onboarding.homeEmptyImport.startFailed'));
    } finally {
      setStarting(false);
    }
  }, [ownerId, recent, starting, t]);

  if (!active || !recent || recent.length === 0) return null;

  return (
    <section
      data-testid="home-empty-import-card"
      aria-label={t('onboarding.homeEmptyImport.title')}
      className="mt-4 w-full rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3.5"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-primary)]"
        >
          <Download size={16} strokeWidth={1.8} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="text-14 font-medium leading-snug text-[var(--text-primary)]">
            {t('onboarding.homeEmptyImport.title')}
          </p>
          <p className="text-12 leading-relaxed text-[var(--text-secondary)]">
            {t('onboarding.homeEmptyImport.desc')}
          </p>
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label={t('onboarding.homeEmptyImport.dismiss')}
          title={t('onboarding.homeEmptyImport.dismiss')}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <ul className="mt-2.5 flex flex-col divide-y divide-[var(--border-default)] border-y border-[var(--border-default)]">
        {recent.map((item) => {
          const sourceName = IMPORT_SOURCE_NAMES[item.source] ?? item.source;
          const place = item.dialogue ? t('settings.sessionImport.dialogue') : item.groupName;
          const timeIso = isoOf(item.updatedAt);
          return (
            <li key={item.key} className="flex min-h-9 items-center gap-2.5 py-1.5">
              <ImportSourceMark source={item.source} size={15} className="shrink-0 text-[var(--text-secondary)]" />
              <span className="min-w-0 flex-1 truncate text-13 leading-snug text-[var(--text-primary)]">
                {item.title || t('settings.sessionImport.untitled')}
              </span>
              <span className="hidden shrink-0 truncate text-12 text-[var(--text-tertiary)] sm:inline">
                {place ? `${sourceName} · ${place}` : sourceName}
              </span>
              {timeIso ? (
                <time
                  dateTime={timeIso}
                  className="shrink-0 whitespace-nowrap tabular-nums text-12 text-[var(--text-tertiary)]"
                >
                  {formatSidebarTime(timeIso, t)}
                </time>
              ) : null}
            </li>
          );
        })}
      </ul>

      <div className={cn('mt-3 flex items-center justify-end gap-2', narrow && 'flex-wrap')}>
        <Button
          variant="secondary"
          size="sm"
          tone="quiet"
          compact
          type="button"
          onClick={() => navigate('/settings?tab=import')}
        >
          {t('onboarding.homeEmptyImport.pick')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          type="button"
          loading={starting}
          onClick={() => void startImport()}
        >
          {t('onboarding.homeEmptyImport.importRecent', { count: recent.length })}
        </Button>
      </div>
    </section>
  );
}
