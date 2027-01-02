import { prChecksInFlight, prNumberLabel } from '@cindy/maker-shared';

import {
  GitBranch,
  GitPullRequest,
  MessageSquare,
  Check,
  CircleX,
  Clock,
  CircleHelp,
  CircleMinus,
} from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { sessionPrUrl } from '@cindy/maker-shared';
import { isSharedTaskPeer } from '@cindy/device-link';
import { SessionPrManager } from './SessionPrManager';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import type { Session } from '@/lib/ccAgent.types';
import type { PrStatusKind, PrStatusResult, SessionPrRef } from '@/lib/gitContext.types';
import { useSessionGitContext } from '@/hooks/useSessionGitContext';
import { prStatusKey, MAX_STATUS_QUERIES } from '@/lib/prStatus';
import {
  prStatusColor,
  PR_STATUS_ICON,
  pickBranchLabel,
  prGuidanceFor,
  type PrGuidanceAction,
} from './gitContextPrVisuals';

import { useSessionPrCard } from '@/cindy-brain/useSessionPrCard';
import {
  PR_SUMMARY_CLOSE_DELAY_MS,
  PR_SUMMARY_OPEN_DELAY_MS,
  PR_SUMMARY_POPOVER_CLASS,
  PrSummaryDialogs,
  PrSummaryPopoverContent,
} from './PrSummaryPopoverContent';

const PR_CHIP_ROUNDING_TOLERANCE_PX = 0.01;

type PrSummary = string | null;

export function GitContextBadge({ session }: { session: Session }) {
  return <GitContextBadgeContent key={session.id} session={session} />;
}

function GitContextBadgeContent({ session }: { session: Session }) {
  const [summary, setSummary] = useState<PrSummary>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const badgeRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation();
  const { head, branchSource, prRefs, prStatuses } = useSessionGitContext(session);
  const platform = window.electronAPI?.platform;
  const fitToHeader = (platform === 'win32' || platform === 'linux') && prRefs.length > 0;
  const [visibleCount, setVisibleCount] = useState<number>(MAX_STATUS_QUERIES);
  const limit = fitToHeader ? visibleCount : MAX_STATUS_QUERIES;
  useEffect(() => {
    setSummary((current) =>
      current && !prRefs.slice(0, limit).some((ref) => ref.id === current)
        ? null
        : current,
    );
  }, [limit, prRefs]);

  const localBranch =
    head?.kind === 'branch'
      ? head.branch
      : head?.kind === 'detached'
        ? `${t('ccAgent.gitContext.detached')} ${head.shortSha}`
        : null;
  const mostRecentPr = prRefs[0];
  const mostRecentPrStatus = mostRecentPr ? prStatuses.get(prStatusKey(mostRecentPr)) : undefined;
  const prBranch = mostRecentPrStatus?.ok ? mostRecentPrStatus.branch : null;
  const branchLabel = pickBranchLabel({
    localBranch,
    prBranch,
    branchSource,
    hasPrRefs: prRefs.length > 0,
  });

  useLayoutEffect(() => {
    const badge = badgeRef.current;
    if (!fitToHeader || !badge || typeof ResizeObserver === 'undefined') return;
    const chips = Array.from(badge.querySelectorAll<HTMLElement>('[data-pr-chip]'));
    const measure = () => {
      const end = badge.getBoundingClientRect().right;
      const overflow = chips.findIndex((chip) => {
        const rect = chip.getBoundingClientRect();
        return !rect.width || rect.right - end > PR_CHIP_ROUNDING_TOLERANCE_PX;
      });
      setVisibleCount(overflow < 0 ? chips.length : overflow);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(badge);
    chips.forEach((chip) => observer.observe(chip));
    return () => observer.disconnect();
  }, [fitToHeader, prRefs, branchLabel]);

  return (
    <div
      ref={badgeRef}
      data-titlebar-prs={fitToHeader || undefined}
      className={cn(
        'ml-1.5 flex min-w-0 shrink items-center gap-1',
        fitToHeader && 'min-w-[min(20%,5.5rem)] gap-0 overflow-clip max-[520px]:min-w-0 [&>div+div]:ml-1',
      )}
      style={fitToHeader ? undefined : WINDOW_NO_DRAG_STYLE}
    >
      {managerOpen && (
        <SessionPrManager
          session={session}
          anchorRef={badgeRef}
          returnFocus={() =>
            badgeRef.current?.querySelector<HTMLElement>('[data-pr-chip]')?.focus()
          }
          onClose={() => setManagerOpen(false)}
        />
      )}
      {branchLabel && (
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <span
              className={cn(
                'max-[1100px]:hidden inline-flex min-w-0 max-w-44 items-center gap-1 rounded-full px-1.5 py-0.5',
                fitToHeader && 'overflow-clip px-0',
                'text-xs text-[var(--cmd-palette-item-meta)]',
              )}
              style={WINDOW_NO_DRAG_STYLE}
              aria-label={t('ccAgent.gitContext.branchAria', { branch: branchLabel })}
            >
              <GitBranch
                size={12}
                strokeWidth={1.5}
                className={cn('shrink-0', fitToHeader && 'ml-1.5')}
              />
              <span className={cn('truncate', fitToHeader && 'mr-2.5')}>{branchLabel}</span>
            </span>
          </Tooltip.Trigger>
          <Tooltip.Content side="bottom" variant="mono">
            {t('ccAgent.gitContext.branchTooltip', { branch: branchLabel })}
          </Tooltip.Content>
        </Tooltip.Root>
      )}

      {prRefs.slice(0, MAX_STATUS_QUERIES).map((ref, index) => (
        <PrChip
          key={ref.id}
          allowCompact={fitToHeader && index === 0}
          concealed={index >= limit}
          className={
            index === 0
              ? 'max-[520px]:hidden'
              : index === 1
                ? 'max-[700px]:hidden'
                : 'max-[1000px]:hidden'
          }
          session={session}
          prRef={ref}
          managerOpen={managerOpen}
          onManage={() => setManagerOpen(true)}
          status={prStatuses.get(prStatusKey(ref))}
          summary={summary}
          setSummary={setSummary}
        />
      ))}
    </div>
  );
}

function PrChip({
  className,
  allowCompact,
  concealed,
  session,
  prRef,
  managerOpen,
  onManage,
  status,
  summary,
  setSummary,
}: {
  className?: string;
  allowCompact: boolean;
  concealed: boolean;
  session: Session;
  prRef: SessionPrRef;
  managerOpen: boolean;
  onManage: () => void;
  status: PrStatusResult | undefined;
  summary: PrSummary;
  setSummary: Dispatch<SetStateAction<PrSummary>>;
}) {
  const { t } = useTranslation();
  const [setupAction, setSetupAction] = useState<PrGuidanceAction | null>(null);
  const { remoteHostId, deviceLinkDeviceId } = session;
  const readOnly = session.source === 'review';
  const canManage = !isSharedTaskPeer(deviceLinkDeviceId ?? '');
  const summaryOpen = !concealed && summary === prRef.id;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const prCard = useSessionPrCard(session.id, prStatusKey(prRef),
    (summaryOpen || settingsOpen) && canManage && !readOnly);
  useEffect(() => {
    if (!prCard || (status?.ok && (status.status === 'merged' || status.status === 'closed'))) setSettingsOpen(false);
  }, [prCard, status]);
  const cardHold = useRef({ pointer: false, focus: false, menu: false });
  const panelHovered = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressHover = useRef(false);
  const triggerHovered = useRef(false);
  const pointerFocus = useRef(false);
  const keyboardPreview = useRef(false);
  const clickedOpen = useRef(false);

  const cancelOpen = () => {
    if (openTimer.current !== null) clearTimeout(openTimer.current);
    openTimer.current = null;
  };
  const cancelClose = () => {
    if (closeTimer.current !== null) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  useEffect(
    () => () => {
      cancelOpen();
      cancelClose();
    },
    [],
  );
  useEffect(() => {
    if (concealed) {
      cancelOpen();
      triggerHovered.current = false;
      keyboardPreview.current = false;
    }
    if (!summaryOpen) {
      clickedOpen.current = false;
      cancelClose();
      cardHold.current = { pointer: false, focus: false, menu: false };
      panelHovered.current = false;
    }
  }, [concealed, summaryOpen]);

  const closeSummary = () => {
    clickedOpen.current = false;
    cancelOpen();
    cancelClose();
    suppressHover.current = triggerHovered.current;
    setSummary((current) => (current === prRef.id ? null : current));
  };
  const scheduleClose = () => {
    cancelOpen();
    cancelClose();
    const hold = cardHold.current;
    if (clickedOpen.current || keyboardPreview.current || hold.pointer || hold.focus || hold.menu) return;
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setSummary((current) => (current === prRef.id ? null : current));
    }, PR_SUMMARY_CLOSE_DELAY_MS);
  };

  const kind: PrStatusKind | null = status?.ok ? status.status : null;
  const conflicts =
    status?.ok && status.conflicts === true && (kind === 'open' || kind === 'draft');
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  const color = prStatusColor(kind, status?.ok ? status.conflicts : null);
  const guidance = prGuidanceFor(status, { remoteHostId, deviceLinkDeviceId, readOnly });

  const ariaLabel = t(
    prRef.provider === 'gitlab'
      ? 'ccAgent.gitContext.pr.gitlab.summaryAria'
      : 'ccAgent.gitContext.pr.summaryAria',
    { number: prRef.prNumber },
  );

  const handleClick = () => {
    if (summaryOpen && clickedOpen.current) {
      closeSummary();
      void window.electronAPI.openExternal(sessionPrUrl(prRef));
      return;
    }
    if (managerOpen) return;
    cancelOpen();
    cancelClose();
    clickedOpen.current = true;
    setSummary(prRef.id);
  };

  const unresolved = status?.ok ? status.unresolvedCount : null;
  const checks = status?.ok ? (status.checks ?? null) : null;
  const CheckIcon = !checks
    ? CircleHelp
    : checks.failed > 0
      ? CircleX
      : checks.pending > 0
        ? Clock
        : checks.total > 0 && checks.passed + checks.skipped === checks.total
          ? Check
          : CircleMinus;
  const checkCount = checks ? checks.failed || checks.pending : 0;

  const handleCardHoldChange = (holdKind: 'pointer' | 'focus' | 'menu', active: boolean) => {
    cardHold.current[holdKind] = active;
    if (active) cancelClose();
    else if (holdKind !== 'pointer' && !panelHovered.current && !triggerHovered.current) {
      scheduleClose();
    }
  };
  const returnFocusToTrigger = () => {
    pointerFocus.current = true;
    triggerRef.current?.focus();
  };

  return (
    <div
      aria-hidden={concealed || undefined}
      inert={concealed}
      className={cn(
        'inline-flex shrink-0 items-center',
        className,
        concealed && 'invisible',
        allowCompact && 'max-w-full',
      )}
    >
      <PrSummaryDialogs
        prRef={prRef}
        sessionId={session.id}
        setupAction={setupAction}
        onCloseSetup={() => setSetupAction(null)}
        settingsOpen={settingsOpen}
        onSettingsOpenChange={setSettingsOpen}
        prCard={prCard}
        onReturnFocus={returnFocusToTrigger}
      />
      <Popover
        open={summaryOpen}
        onOpenChange={(open) => {
          if (!open) closeSummary();
        }}
      >
        <PopoverTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            aria-label={
              conflicts ? `${ariaLabel} · ${t('ccAgent.gitContext.pr.conflicts')}` : ariaLabel
            }
            data-pr-guidance={guidance ?? undefined}
            data-pr-chip=""
            style={WINDOW_NO_DRAG_STYLE}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'mouse') return;
              triggerHovered.current = true;
              cancelClose();
              cancelOpen();
              if (suppressHover.current || managerOpen) return;
              if (summary !== null) {
                setSummary(prRef.id);
              } else {
                openTimer.current = setTimeout(() => {
                  openTimer.current = null;
                  setSummary(prRef.id);
                }, PR_SUMMARY_OPEN_DELAY_MS);
              }
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== 'mouse') return;
              triggerHovered.current = false;
              suppressHover.current = false;
              scheduleClose();
            }}
            onPointerDown={() => {
              pointerFocus.current = true;
              keyboardPreview.current = false;
            }}
            onFocus={(event) => {
              if (!pointerFocus.current && event.currentTarget.matches(':focus-visible')) {
                keyboardPreview.current = true;
                cancelOpen();
                cancelClose();
                setSummary(prRef.id);
              }
            }}
            onBlur={(event) => {
              pointerFocus.current = false;
              if (panelRef.current?.contains(event.relatedTarget as Node | null)) return;
              if (keyboardPreview.current) {
                keyboardPreview.current = false;
                closeSummary();
              }
            }}
            onKeyDown={(event) => {
              pointerFocus.current = false;
              if (event.key === 'Escape') {
                event.stopPropagation();
                closeSummary();
              }
              if (event.key === 'Tab' && !event.shiftKey && summaryOpen) {
                const link = panelRef.current?.querySelector<HTMLAnchorElement>('a');
                if (link) {
                  event.preventDefault();
                  link.focus();
                }
              }
            }}
            onClick={(event) => {
              event.preventDefault();
              handleClick();
            }}
            className={cn(
              'group/pr-action inline-flex h-7 min-w-6 items-center justify-center text-xs text-[var(--cmd-palette-item-meta)] hover:text-foreground focus-visible:outline-none',
              allowCompact && 'max-w-full',
            )}
          >
            <span
              className={cn(
                'inline-flex min-h-5 items-center justify-center gap-1 rounded-full px-1.5 py-0.5 transition-colors group-hover/pr-action:bg-titlebar-button-hover group-focus-visible/pr-action:ring-2 group-focus-visible/pr-action:ring-[var(--focus-ring)]',
                allowCompact && 'max-h-7 max-w-full flex-wrap gap-y-3 overflow-clip',
                summaryOpen && 'bg-titlebar-button-hover',
              )}
            >
              <span className="relative inline-flex shrink-0" style={{ color }}>
                {prChecksInFlight(status) && <span aria-hidden="true" className="pr-glyph-breath" />}
                <Icon size={12} strokeWidth={1.5} style={{ color }} />
              </span>
              <span>{prNumberLabel(prRef)}</span>
              {unresolved !== null && unresolved > 0 && (
                <span
                  className="inline-flex items-center gap-0.5 text-10 font-medium leading-none text-[var(--status-bar-accent)]"
                  aria-label={t('ccAgent.gitContext.pr.unresolved', { count: unresolved })}
                >
                  <MessageSquare size={9} strokeWidth={2} className="shrink-0" aria-hidden="true" />
                  {unresolved > 99 ? '99+' : unresolved}
                </span>
              )}
              {kind !== 'merged' && (
                <span
                  className={cn(
                    'inline-flex items-center gap-0.5 text-10 font-medium leading-none',
                    checks && checks.failed > 0 && 'text-[var(--error-fg)]',
                  )}
                >
                  <CheckIcon
                    size={9}
                    strokeWidth={2}
                    aria-hidden="true"
                    className={cn(
                      'shrink-0',
                      CheckIcon === Check && 'text-[var(--status-success)]',
                    )}
                  />
                  {checkCount > 0 && checkCount}
                </span>
              )}
            </span>
          </button>
        </PopoverTrigger>
        {summaryOpen && (
          <PopoverContent
            ref={panelRef}
            onBlur={(event) => {
              const next = event.relatedTarget as Node | null;
              if (next && (panelRef.current?.contains(next) || triggerRef.current?.contains(next)))
                return;
              if (keyboardPreview.current && !prCard) {
                keyboardPreview.current = false;
                closeSummary();
              }
            }}
            onPointerEnter={(event) => {
              if (event.pointerType !== 'mouse') return;
              panelHovered.current = true;
              cancelClose();
            }}
            onPointerLeave={(event) => {
              if (event.pointerType !== 'mouse') return;
              panelHovered.current = false;
              scheduleClose();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                closeSummary();
                pointerFocus.current = true;
                triggerRef.current?.focus();
              } else if (event.key === 'Tab' && event.shiftKey && event.target === panelRef.current?.querySelector('a')) {
                event.preventDefault();
                triggerRef.current?.focus();
              }
            }}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onInteractOutside={(event) => {
              if (event.target instanceof Node && triggerRef.current?.contains(event.target)) {
                event.preventDefault();
              }
            }}
            side="bottom"
            align="start"
            collisionPadding={8}
            className={cn(PR_SUMMARY_POPOVER_CLASS, className)}
            aria-label={t(
              prRef.provider === 'gitlab'
                ? 'ccAgent.gitContext.pr.gitlab.summaryAria'
                : 'ccAgent.gitContext.pr.summaryAria',
              { number: prRef.prNumber },
            )}
          >
            <PrSummaryPopoverContent
              prRef={prRef}
              status={status}
              sessionId={session.id}
              remoteHostId={remoteHostId}
              deviceLinkDeviceId={deviceLinkDeviceId}
              readOnly={readOnly}
              canManage={canManage}
              prCard={prCard}
              onManage={onManage}
              onClose={closeSummary}
              onReturnFocus={returnFocusToTrigger}
              onOpenSetup={setSetupAction}
              onOpenSettings={() => setSettingsOpen(true)}
              onCardHoldChange={handleCardHoldChange}
            />
          </PopoverContent>
        )}
      </Popover>
    </div>
  );
}
