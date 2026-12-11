import { prNumberLabel } from '@cindy/maker-shared';

import { useEffect, useSyncExternalStore } from 'react';
import { Folders, GitPullRequest } from 'lucide-react';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';
import { useTranslation } from 'react-i18next';

import { useIsDarkMode } from '@/components/markdown/useIsDarkMode';
import { Tip } from '@/components/ui/tooltip';
import { usePrActions, usePrStatus } from '@/contexts/PrRefsContext';
import { useMinuteClock } from '@/hooks/useMinuteClock';
import { cn } from '@/lib/utils';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionPrRef } from '@/lib/gitContext.types';
import { createLogger } from '@/lib/logger';
import { formatMoney, formatUsd } from '@/lib/usageFormat';
import { normalizeWorkingDirForStorage } from '@/../shared/workingDir';
import { prStatusKey } from '@/lib/prStatus';
import {
  PR_STATUS_ICON,
  hslTripletLightness,
  prIconSurface,
  prStatusIconColor,
  shouldShowPrAttentionDot,
} from '../gitContextPrVisuals';
import { formatSidebarTime, formatSidebarTimeAbsolute } from '../lib/formatSidebarTime';
import type { TaskInfoField } from '../hooks/useTaskInfoFields';
import type { SessionWorktreeInfo } from './sessionWorktreeInfo';

const log = createLogger('SessionInfoMeta');

type TFunc = (key: string, options?: Record<string, unknown>) => string;

export interface SessionInfoPiece {
  key: TaskInfoField;
  text: string;
  title?: string;
  dateTime?: string;
}

export function buildSessionInfoPieces(
  session: Session,
  fields: readonly TaskInfoField[],
  activityIso: string | undefined,
  t: TFunc,
  hasPrRef = false,
  hasWorktree = false,
): SessionInfoPiece[] {
  const pieces: SessionInfoPiece[] = [];
  for (const field of fields) {
    if (field === 'workingDir') {
      const path = normalizeWorkingDirForStorage(session.workingDir);
      if (path && session.workingDir) {
        const parts = path.split('/').filter(Boolean);
        pieces.push({
          key: 'workingDir',
          text: parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path,
          title: session.workingDir,
        });
      }
      continue;
    }
    if (field === 'tokens') {
      if (session.totalTokenUsage > 0) {
        pieces.push({
          key: 'tokens',
          text: formatCompactTokens(session.totalTokenUsage),
          title: t('ccAgent.sidebar.taskInfoTip.tokens'),
        });
      }
      continue;
    }
    if (field === 'cost') {
      const money = session.totalMoney;
      if (money && money.amount > 0) {
        pieces.push({
          key: 'cost',
          text: formatMoney(money),
          title: t('ccAgent.sidebar.taskInfoTip.cost'),
        });
      } else if (session.totalCostUsd > 0) {
        pieces.push({
          key: 'cost',
          text: formatUsd(session.totalCostUsd),
          title: t('ccAgent.sidebar.taskInfoTip.cost'),
        });
      }
      continue;
    }
    if (field === 'time' && activityIso) {
      pieces.push({
        key: 'time',
        text: formatSidebarTime(activityIso, t),
        title: formatSidebarTimeAbsolute(activityIso),
        dateTime: activityIso,
      });
      continue;
    }
    if (field === 'pr' && hasPrRef) {
      pieces.push({ key: 'pr', text: '' });
      continue;
    }
    if (field === 'worktree' && hasWorktree) {
      pieces.push({ key: 'worktree', text: '' });
    }
  }
  return pieces;
}

interface SidebarSurfaceLightnessSnapshot {
  inactive: number | null;
  active: number | null;
}

const EMPTY_SURFACE_LIGHTNESS: SidebarSurfaceLightnessSnapshot = { inactive: null, active: null };
let cachedSurfaceLightness: SidebarSurfaceLightnessSnapshot = EMPTY_SURFACE_LIGHTNESS;
let hasCachedSurfaceLightness = false;
const surfaceLightnessListeners = new Set<() => void>();
let surfaceLightnessObserver: MutationObserver | null = null;

function readSidebarSurfaceLightnessSnapshot(): SidebarSurfaceLightnessSnapshot {
  if (typeof document === 'undefined') return EMPTY_SURFACE_LIGHTNESS;
  const style = getComputedStyle(document.documentElement);
  const inactive = hslTripletLightness(style.getPropertyValue('--sidebar'));
  const active = hslTripletLightness(style.getPropertyValue('--sidebar-item-active'));
  if (
    hasCachedSurfaceLightness &&
    cachedSurfaceLightness.inactive === inactive &&
    cachedSurfaceLightness.active === active
  ) {
    return cachedSurfaceLightness;
  }
  cachedSurfaceLightness = { inactive, active };
  hasCachedSurfaceLightness = true;
  return cachedSurfaceLightness;
}

function getSidebarSurfaceLightnessSnapshot(): SidebarSurfaceLightnessSnapshot {
  if (typeof document === 'undefined') return EMPTY_SURFACE_LIGHTNESS;
  if (surfaceLightnessListeners.size === 0 || !hasCachedSurfaceLightness) {
    return readSidebarSurfaceLightnessSnapshot();
  }
  return cachedSurfaceLightness;
}

function subscribeSidebarSurfaceLightness(listener: () => void): () => void {
  surfaceLightnessListeners.add(listener);
  if (!surfaceLightnessObserver && typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    readSidebarSurfaceLightnessSnapshot();
    surfaceLightnessObserver = new MutationObserver(() => {
      const prev = cachedSurfaceLightness;
      const next = readSidebarSurfaceLightnessSnapshot();
      if (next === prev) {
        return;
      }
      surfaceLightnessListeners.forEach((cb) => cb());
    });
    surfaceLightnessObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });
  }
  return () => {
    surfaceLightnessListeners.delete(listener);
    if (surfaceLightnessListeners.size === 0 && surfaceLightnessObserver) {
      surfaceLightnessObserver.disconnect();
      surfaceLightnessObserver = null;
    }
  };
}

function PrNumberPiece({ prRef, isActive }: { prRef: SessionPrRef; isActive?: boolean }) {
  const { t } = useTranslation();
  const themeIsDark = useIsDarkMode();
  const surfaceLightness = useSyncExternalStore(
    subscribeSidebarSurfaceLightness,
    getSidebarSurfaceLightnessSnapshot,
    () => EMPTY_SURFACE_LIGHTNESS,
  );
  const backgroundLightness = isActive ? surfaceLightness.active : surfaceLightness.inactive;
  const { fetchStatusesForSession } = usePrActions();
  useEffect(() => {
    fetchStatusesForSession(prRef.sessionId);
  }, [fetchStatusesForSession, prRef.sessionId]);
  const status = usePrStatus(prRef.sessionId, prStatusKey(prRef));
  const kind = status?.ok ? status.status : null;
  const unresolvedCount = status?.ok ? status.unresolvedCount : null;
  const failedChecksCount = status?.ok ? (status.checks?.failed ?? null) : null;
  const showDot = shouldShowPrAttentionDot(kind, unresolvedCount, failedChecksCount);
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  const color = prStatusIconColor(
    kind,
    prIconSurface({
      themeIsDark,
      isActive: Boolean(isActive),
      backgroundLightness,
    }),
    status?.ok ? status.conflicts : null,
  );
  const titleParts = [
    kind
      ? `${prRef.owner}/${prRef.repo}${prNumberLabel(prRef)} · ${t(`ccAgent.gitContext.pr.status.${kind}`)}`
      : `${prRef.owner}/${prRef.repo}${prNumberLabel(prRef)}`,
  ];
  if (showDot && unresolvedCount && unresolvedCount > 0) {
    titleParts.push(t('ccAgent.gitContext.pr.unresolved', { count: unresolvedCount }));
  }
  if (showDot && failedChecksCount && failedChecksCount > 0) {
    titleParts.push(t('ccAgent.gitContext.pr.checksFailed', { count: failedChecksCount }));
  }
  const title = titleParts.join(' · ');
  return (
    <span className="flex shrink-0 items-center gap-0.5 font-mono" title={title}>
      <span className="relative shrink-0">
        <Icon size={11} strokeWidth={1.75} className="block" style={{ color }} />
        {showDot ? (
          <span
            aria-hidden
            className={cn(
              'absolute rounded-full bg-[var(--status-bar-accent)]',
              isActive
                ? 'shadow-[0_0_0_1.25px_hsl(var(--sidebar-item-active))]'
                : [
                    'shadow-[0_0_0_1.25px_hsl(var(--sidebar))]',
                    'group-hover:shadow-[0_0_0_1.25px_hsl(var(--sidebar-item-hover))]',
                    'group-hover/card:shadow-[0_0_0_1.25px_hsl(var(--sidebar-item-hover))]',
                  ],
            )}
            style={{ width: 5, height: 5, top: -1.5, right: -1.5 }}
          />
        ) : null}
      </span>
      {prNumberLabel(prRef)}
    </span>
  );
}

function WorktreePiece({ info }: { info: SessionWorktreeInfo }) {
  const { t } = useTranslation();
  const openLabel = t('ccAgent.sidebar.taskInfo.openWorktree');
  const detail = info.branch ? `${info.branch} · ${info.path}` : info.path;
  const icon = <Folders size={11} strokeWidth={1.75} className="block" />;
  if (!info.canReveal) {
    return (
      <Tip text={detail} mono>
        <span className="flex shrink-0 items-center">{icon}</span>
      </Tip>
    );
  }
  return (
    <Tip text={`${openLabel} · ${detail}`} mono>
      <button
        type="button"
        aria-label={openLabel}
        onClick={(event) => {
          event.stopPropagation();
          void window.electronAPI
            .worktreeReveal({ path: info.path })
            .then((result) => {
              if (result && result.ok === false) {
                log.warn('reveal rejected:', result.error?.message ?? 'unknown');
              }
            })
            .catch((err) => {
              log.warn('reveal failed:', err);
            });
        }}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        className="flex shrink-0 items-center"
      >
        {icon}
      </button>
    </Tip>
  );
}

function SidebarRelativeTime({ dateTime, fallback }: { dateTime: string; fallback: string }) {
  const { t } = useTranslation();
  useMinuteClock();
  return <time dateTime={dateTime}>{formatSidebarTime(dateTime, t) || fallback}</time>;
}

export function SessionInfoMeta({
  pieces,
  prRef,
  worktree,
  isActive,
  className,
}: {
  pieces: readonly SessionInfoPiece[];
  prRef?: SessionPrRef;
  worktree?: SessionWorktreeInfo;
  isActive?: boolean;
  className?: string;
}) {
  if (pieces.length === 0 && !prRef && !worktree) return null;
  return (
    <span
      className={cn(
        'flex min-w-0 items-center gap-1 truncate text-right text-xs font-medium tabular-nums',
        isActive ? 'text-sidebar-item-active-foreground' : 'text-sidebar-action-icon',
        className,
      )}
    >
      {prRef && !pieces.some((piece) => piece.key === 'pr') && (
        <PrNumberPiece prRef={prRef} isActive={isActive} />
      )}
      {worktree && !pieces.some((piece) => piece.key === 'worktree') && (
        <WorktreePiece info={worktree} />
      )}
      {pieces.map((piece, index) => (
        <span
          key={piece.key}
          className={cn('flex items-center gap-1', piece.key === 'workingDir' ? 'min-w-0 max-w-40' : 'shrink-0')}
          title={piece.title}
        >
          {(index > 0 ||
            (prRef && !pieces.some((p) => p.key === 'pr')) ||
            (worktree && !pieces.some((p) => p.key === 'worktree'))) && (
            <span aria-hidden className="opacity-50">
              ·
            </span>
          )}
          {piece.key === 'pr' ? (
            prRef ? (
              <PrNumberPiece prRef={prRef} isActive={isActive} />
            ) : null
          ) : piece.key === 'worktree' ? (
            worktree ? (
              <WorktreePiece info={worktree} />
            ) : null
          ) : piece.key === 'workingDir' ? (
            <span className="truncate font-mono">{piece.text}</span>
          ) : piece.dateTime ? (
            <SidebarRelativeTime dateTime={piece.dateTime} fallback={piece.text} />
          ) : (
            piece.text
          )}
        </span>
      ))}
    </span>
  );
}
