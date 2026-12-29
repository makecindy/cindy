import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { CONTENT_HEADER_HEIGHT_PX } from '@/components/layout/ContentHeader';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { remoteProjectsStore, useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';
import { CompanionDecisionCard, FailedDot } from './CompanionDecisionCard';
import { openDecisionTopic } from './companionDecisionActions';
import {
  decisionCardsShifted,
  decisionPanelPlacement,
  type DecisionCardPositions,
  type DecisionPanelPlacement,
} from './companionDecisionLayout';
import {
  claimDecisionSubmissions,
  getCompanionDecisionRevision,
  getDecisionSubmission,
  releaseDecisionSubmissions,
  subscribeCompanionDecisionStore,
} from './companionDecisionStore';
import { reconcileDecisionPanel, type CompanionDecision, type CompanionProblem, type DecisionPanelItem } from './companionDecisions';
import { useRemoteBots } from './useRemoteBots';
import { useSlideFollowingRows } from './useSlideFollowingRows';

const PANEL_EXIT_MS = 200;
const PANEL_SETTLED_MS = 750;
const PANEL_OPEN_GUARD_MS = 250;
const PANEL_SHIFT_GUARD_MS = 400;

function isDeviceConnected(deviceId: string): boolean {
  return remoteProjectsStore.getDeviceList().find((device) => device.deviceId === deviceId)?.connected !== false;
}

function measureCards(list: HTMLElement, growth: DecisionPanelPlacement['growth']): DecisionCardPositions {
  const height = list.offsetHeight;
  return new Map([...list.querySelectorAll<HTMLElement>('[data-decision-card]')].map((card) => [
    card.dataset.decisionCard ?? '',
    growth === 'end' ? card.offsetTop : height - card.offsetTop,
  ]));
}

function entryLabel(t: ReturnType<typeof useTranslation>['t'], waiting: number, failed: number): string {
  return [
    waiting > 0 ? t('bots.decisions.waiting', { count: waiting }) : null,
    failed > 0 ? t('bots.decisions.failed', { count: failed }) : null,
  ].filter(Boolean).join(' · ') || t('bots.decisions.allDone');
}

function DecisionPanelBody({ name, decisions, placement, onOpenOwn, onClose }: {
  name: string;
  decisions: readonly CompanionDecision[];
  onOpenOwn?: (problem: CompanionProblem) => void;
  placement: DecisionPanelPlacement;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const remoteBots = useRemoteBots();
  useRemoteDevices();
  const revision = useSyncExternalStore(subscribeCompanionDecisionStore, getCompanionDecisionRevision, getCompanionDecisionRevision);
  const [items, setItems] = useState<readonly DecisionPanelItem[]>([]);
  const [initialIds] = useState(() => new Set(decisions.map((decision) => decision.key)));
  const [overflowed, setOverflowed] = useState(false);
  const growth = overflowed ? 'end' : placement.growth;
  const nextItems = reconcileDecisionPanel(items, decisions, getDecisionSubmission, growth, isDeviceConnected);
  if (nextItems !== items) setItems(nextItems);

  const scroller = useRef<HTMLDivElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const positions = useRef<DecisionCardPositions>(new Map());
  const listHeight = useRef(0);
  const guardedUntil = useRef(performance.now() + PANEL_OPEN_GUARD_MS);
  const allowClick = useCallback(() => performance.now() >= guardedUntil.current, []);
  const focusPanel = useCallback(() => {
    scroller.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const listNode = list.current;
    const scrollNode = scroller.current;
    if (!listNode || !scrollNode) return;
    const height = listNode.offsetHeight;
    if (growth === 'start' && listHeight.current > 0 && height !== listHeight.current) {
      scrollNode.scrollTop += height - listHeight.current;
    }
    listHeight.current = height;
    if (growth === 'start' && scrollNode.scrollHeight > scrollNode.clientHeight) {
      positions.current = new Map();
      guardedUntil.current = Math.max(guardedUntil.current, performance.now() + PANEL_SHIFT_GUARD_MS);
      setOverflowed(true);
      return;
    }
    const next = measureCards(listNode, growth);
    if (decisionCardsShifted(positions.current, next)) {
      guardedUntil.current = performance.now() + PANEL_SHIFT_GUARD_MS;
    }
    positions.current = next;
  }, [nextItems, revision, growth, placement.width, t]);

  const pending = nextItems.filter((item) =>
    item.state === 'waiting' && getDecisionSubmission(item.decision.key)?.status !== 'accepted');
  const failed = pending.filter((item) => item.decision.kind === 'problem').length;
  const finished = nextItems.length > 0 && pending.length === 0 && nextItems.every((item) => item.state !== 'offline');
  useEffect(() => {
    if (!finished) return undefined;
    const timer = setTimeout(onClose, PANEL_SETTLED_MS);
    return () => clearTimeout(timer);
  }, [finished, onClose]);

  const [claim] = useState(() => Symbol('decision-panel'));
  useEffect(() => {
    claimDecisionSubmissions(claim, nextItems.map((item) => item.decision.key));
  }, [claim, nextItems]);
  useEffect(() => () => releaseDecisionSubmissions(claim), [claim]);

  const openTopic = useCallback((decision: CompanionDecision) => {
    onClose();
    if (decision.kind === 'problem' && decision.own && onOpenOwn) onOpenOwn(decision);
    else void openDecisionTopic(decision, remoteBots, navigate);
  }, [navigate, onClose, onOpenOwn, remoteBots]);

  return (
    <>
      <div className="flex shrink-0 items-baseline gap-2 border-b border-[var(--border-default)] px-4 py-2.5">
        <h2 className="min-w-0 truncate text-14 font-medium text-[var(--text-primary)]">{name}</h2>
        <span aria-live="polite" className="shrink-0 text-12 tabular-nums text-[var(--text-secondary)]">
          {entryLabel(t, pending.length - failed, failed)}
        </span>
      </div>
      <div
        ref={scroller}
        tabIndex={-1}
        data-decision-scroller
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none [overflow-anchor:none]"
      >
        <div ref={list} className="relative flex flex-col divide-y divide-[var(--border-default)]">
          {nextItems.map((item) => (
            <CompanionDecisionCard
              key={item.id}
              item={item}
              submission={getDecisionSubmission(item.decision.key)}
              entering={!initialIds.has(item.id)}
              allowClick={allowClick}
              onAnswered={focusPanel}
              onOpenTopic={openTopic}
            />
          ))}
        </div>
      </div>
    </>
  );
}

function usePanelPresence(open: boolean, reducedMotion: boolean): { mounted: boolean; shown: boolean } {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (open) {
      setMounted(true);
      if (reducedMotion) {
        setShown(true);
        return undefined;
      }
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setShown(true));
      });
      return () => cancelAnimationFrame(frame);
    }
    setShown(false);
    if (reducedMotion) {
      setMounted(false);
      return undefined;
    }
    const timer = setTimeout(() => setMounted(false), PANEL_EXIT_MS);
    return () => clearTimeout(timer);
  }, [open, reducedMotion]);
  return { mounted: open || mounted, shown: open && shown };
}

function CompanionDecisionPanel({ open, onOpenChange, anchor, prefer, name, decisions, onOpenOwn }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchor: RefObject<HTMLButtonElement | null>;
  prefer: 'beside' | 'above';
  name: string;
  decisions: readonly CompanionDecision[];
  onOpenOwn?: (problem: CompanionProblem) => void;
}) {
  const reducedMotion = useReducedMotion();
  const { mounted, shown } = usePanelPresence(open, reducedMotion);
  const [placement, setPlacement] = useState<DecisionPanelPlacement | null>(null);
  const place = useCallback(() => {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    const viewport = { width: window.innerWidth, height: window.innerHeight, top: CONTENT_HEADER_HEIGHT_PX + 8 };
    setPlacement(decisionPanelPlacement(rect, viewport, prefer));
  }, [anchor, prefer]);
  useLayoutEffect(() => {
    if (!mounted) {
      setPlacement(null);
      return undefined;
    }
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [mounted, place]);
  const virtualAnchor = useMemo(() => ({
    current: { getBoundingClientRect: () => new DOMRect(placement?.x ?? 0, placement?.y ?? 0, 0, 0) },
  }), [placement]);
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  if (!mounted || !placement) return null;
  return (
    <Popover open onOpenChange={(next) => { if (!next) close(); }}>
      <PopoverAnchor virtualRef={virtualAnchor} />
      <PopoverContent
        side={placement.growth === 'end' ? 'bottom' : 'top'}
        align="start"
        sideOffset={0}
        avoidCollisions={false}
        aria-label={name}
        data-decision-panel
        data-state-shown={shown}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>('[data-decision-scroller]')
            ?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (anchor.current?.contains(event.target as Node)) event.preventDefault();
        }}
        style={{ width: placement.width, maxHeight: placement.maxHeight }}
        className={cn(
          'flex flex-col overflow-hidden border-[var(--border-default)] bg-[var(--surface-elevated)] p-0 data-[state=closed]:animate-none data-[state=open]:animate-none',
          !reducedMotion && 'transition-[opacity,transform] ease-[var(--motion-ease-out)]',
          shown ? 'scale-100 opacity-100 duration-[var(--motion-enter)]'
            : 'pointer-events-none scale-[0.97] opacity-0 duration-[var(--motion-exit)]',
        )}
      >
        <DecisionPanelBody name={name} decisions={decisions} placement={placement} onOpenOwn={onOpenOwn} onClose={close} />
      </PopoverContent>
    </Popover>
  );
}

const NO_DECISIONS: readonly CompanionDecision[] = [];
const NO_PROBLEMS: readonly CompanionProblem[] = [];

function useDecisionEntry(decisions: readonly CompanionDecision[] | undefined) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const current = decisions ?? NO_DECISIONS;
  const toggle = useCallback(() => setOpen((value) => !value), []);
  return { open, setOpen, toggle, button, decisions: current, visible: current.length > 0 || open };
}

function WaitingDot() {
  return <span className="size-1.5 shrink-0 rounded-full bg-[var(--card-status-awaiting)]" aria-hidden />;
}

export function CompanionDecisionStrip({ name, decisions = NO_DECISIONS, problems = NO_PROBLEMS, onOpenOwn, compact = false }: {
  name: string;
  decisions?: readonly CompanionDecision[];
  problems?: readonly CompanionProblem[];
  onOpenOwn?: (problem: CompanionProblem) => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const everything = useMemo(() => problems.length > 0 ? [...decisions, ...problems] : decisions, [decisions, problems]);
  const entry = useDecisionEntry(everything);
  const label = entryLabel(t, decisions.length, problems.length);
  const both = decisions.length > 0 && problems.length > 0;
  const slot = useRef<HTMLDivElement | null>(null);
  useSlideFollowingRows(slot, entry.visible);
  return (
    <>
      <div ref={slot} hidden={!entry.visible} data-companion-decision-strip={entry.visible || undefined}>
        {entry.visible ? <button
          ref={entry.button}
          type="button"
          aria-haspopup="dialog"
          aria-expanded={entry.open}
          aria-label={`${name} · ${label}`}
          onClick={entry.toggle}
          className={cn(
            'flex h-7 w-full min-w-0 animate-fade-in items-center gap-1.5 rounded-lg motion-reduce:animate-none pr-2.5 text-left text-12 text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
            compact ? 'pl-[54px]' : 'pl-16',
            entry.open && 'bg-sidebar-item-hover',
          )}
        >
          {decisions.length > 0 || problems.length === 0 ? <>
            <WaitingDot />
            <span className="min-w-0 truncate tabular-nums">{entryLabel(t, decisions.length, 0)}</span>
          </> : null}
          {problems.length > 0 ? <span className={cn('flex min-w-0 items-center gap-1.5', both && 'ml-1')}>
            <FailedDot />
            <span className="min-w-0 truncate tabular-nums">{entryLabel(t, 0, problems.length)}</span>
          </span> : null}
          {both ? null : <ChevronRight size={12} className="shrink-0 text-[var(--sidebar-list-muted)]" aria-hidden />}
        </button> : null}
      </div>
      <CompanionDecisionPanel
        open={entry.open}
        onOpenChange={entry.setOpen}
        anchor={entry.button}
        prefer="beside"
        name={name}
        decisions={entry.decisions}
        onOpenOwn={onOpenOwn}
      />
    </>
  );
}

export function CompanionDecisionReminder({ name, decisions, mainSessionId }: {
  name: string;
  decisions: readonly CompanionDecision[] | undefined;
  mainSessionId: string;
}) {
  const { t } = useTranslation();
  const entry = useDecisionEntry(decisions);
  const count = entry.decisions.length;
  const onlyOwnCard = entry.decisions.every((decision) =>
    decision.contentSessionId === mainSessionId && decision.requestId !== null);
  if (!entry.open && (count === 0 || onlyOwnCard)) return null;
  return (
    <>
      <button
        ref={entry.button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={entry.open}
        data-companion-decision-reminder
        onClick={entry.toggle}
        className="flex h-8 max-w-full animate-fade-in items-center gap-2 self-start rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13 text-[var(--text-primary)] transition-colors hover:bg-[var(--button-secondary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] motion-reduce:animate-none"
      >
        <WaitingDot />
        <span className="min-w-0 truncate tabular-nums">
          {count > 0 ? t('bots.decisions.waiting', { count }) : t('bots.decisions.allDone')}
        </span>
      </button>
      <CompanionDecisionPanel
        open={entry.open}
        onOpenChange={entry.setOpen}
        anchor={entry.button}
        prefer="above"
        name={name}
        decisions={entry.decisions}
      />
    </>
  );
}
