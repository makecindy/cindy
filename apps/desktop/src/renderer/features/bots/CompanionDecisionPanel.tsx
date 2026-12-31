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
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { CONTENT_HEADER_HEIGHT_PX } from '@/components/layout/ContentHeader';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { useRemoteDevices } from '@/features/device-link/remoteProjectsStore';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';
import { CompanionDecisionCard, FailedDot } from './CompanionDecisionCard';
import { isDecisionSourceOffline, openDecisionTopic } from './companionDecisionActions';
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
  needsOriginalDecisionTopic,
  recheckUnconfirmedDecisions,
  releaseDecisionSubmissions,
  subscribeCompanionDecisionStore,
} from './companionDecisionStore';
import { reconcileDecisionPanel, type CompanionDecision, type CompanionProblem, type DecisionPanelItem } from './companionDecisions';
import { useRemoteBots } from './useRemoteBots';

const PANEL_EXIT_MS = 200;
const PANEL_SETTLED_MS = 750;
const PANEL_OPEN_GUARD_MS = 250;
const PANEL_SHIFT_GUARD_MS = 400;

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
  ].filter(Boolean).join(' · ');
}

function DecisionPanelBody({ name, decisions, placement, mainSessionId, onClose }: {
  name: string;
  decisions: readonly CompanionDecision[];
  mainSessionId: string;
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
  const nextItems = reconcileDecisionPanel(items, decisions, getDecisionSubmission, growth, (deviceId) => !isDecisionSourceOffline(deviceId));
  if (nextItems !== items) setItems(nextItems);

  const scroller = useRef<HTMLDivElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const positions = useRef<DecisionCardPositions>(new Map());
  const listHeight = useRef(0);
  const scrollTop = useRef(0);
  const viewHeight = useRef(0);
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
    const pulledBack = scrollNode.scrollTop < scrollTop.current - 1;
    scrollTop.current = scrollNode.scrollTop;
    const resized = placement.growth === 'start' && growth === 'end'
      && viewHeight.current > 0 && scrollNode.clientHeight !== viewHeight.current;
    viewHeight.current = scrollNode.clientHeight;
    if (pulledBack || resized || decisionCardsShifted(positions.current, next)) {
      guardedUntil.current = performance.now() + PANEL_SHIFT_GUARD_MS;
    }
    positions.current = next;
  }, [nextItems, revision, growth, placement, t]);

  const pending = nextItems.filter((item) => item.state === 'waiting' || item.state === 'pendingInTopic');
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
    void openDecisionTopic(decision, remoteBots, navigate);
  }, [navigate, onClose, remoteBots]);

  return (
    <>
      <div className="flex shrink-0 items-baseline gap-2 border-b border-[var(--border-default)] px-4 py-2.5">
        <h2 className="min-w-0 truncate text-14 font-medium text-[var(--text-primary)]">{name}</h2>
        <span aria-live="polite" className="shrink-0 text-12 tabular-nums text-[var(--text-secondary)]">
          {finished ? t('bots.decisions.allDone') : entryLabel(t, pending.length - failed, failed)}
        </span>
      </div>
      <div
        ref={scroller}
        tabIndex={-1}
        data-decision-scroller
        onScroll={(event) => { scrollTop.current = event.currentTarget.scrollTop; }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none [overflow-anchor:none]"
      >
        <div ref={list} className="relative flex flex-col divide-y divide-[var(--border-default)]">
          {nextItems.map((item) => (
            <CompanionDecisionCard
              key={item.id}
              item={item}
              submission={getDecisionSubmission(item.decision.key)}
              useOriginalTopic={needsOriginalDecisionTopic(item.decision)}
              sourceOffline={isDecisionSourceOffline(item.decision.deviceId)}
              entering={!initialIds.has(item.id)}
              inMainChat={item.decision.contentSessionId === mainSessionId}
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

function CompanionDecisionPanel({ open, onOpenChange, anchor, name, decisions, mainSessionId }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchor: RefObject<HTMLButtonElement | null>;
  name: string;
  decisions: readonly CompanionDecision[];
  mainSessionId: string;
}) {
  const reducedMotion = useReducedMotion();
  const { mounted, shown } = usePanelPresence(open, reducedMotion);
  const [placement, setPlacement] = useState<DecisionPanelPlacement | null>(null);
  const place = useCallback(() => {
    const rect = anchor.current?.getBoundingClientRect();
    if (!rect) return;
    const viewport = { width: window.innerWidth, height: window.innerHeight, top: CONTENT_HEADER_HEIGHT_PX + 8 };
    setPlacement(decisionPanelPlacement(rect, viewport));
  }, [anchor]);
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
        <DecisionPanelBody name={name} decisions={decisions} placement={placement} mainSessionId={mainSessionId} onClose={close} />
      </PopoverContent>
    </Popover>
  );
}

function WaitingDot() {
  return <span className="size-1.5 shrink-0 rounded-full bg-[var(--card-status-awaiting)]" aria-hidden />;
}

export function CompanionDecisionReminder({ name, decisions, problems, mainSessionId }: {
  name: string;
  decisions: readonly CompanionDecision[];
  problems: readonly CompanionProblem[];
  mainSessionId: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const everything = useMemo(() => problems.length > 0 ? [...decisions, ...problems] : decisions, [decisions, problems]);
  const onlyOwnCard = problems.length === 0 && decisions.every((decision) =>
    decision.contentSessionId === mainSessionId && decision.requestId !== null);
  if (!open && onlyOwnCard) return null;
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-companion-decision-reminder
        onClick={() => {
          setOpen(!open);
          if (!open) recheckUnconfirmedDecisions(decisions);
        }}
        className="flex h-8 max-w-full animate-fade-in items-center gap-2 self-start rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 text-13 text-[var(--text-primary)] transition-colors hover:bg-[var(--button-secondary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] motion-reduce:animate-none"
      >
        {decisions.length > 0 || problems.length === 0 ? <>
          <WaitingDot />
          <span className="min-w-0 truncate tabular-nums">{entryLabel(t, decisions.length, 0) || t('bots.decisions.label')}</span>
        </> : null}
        {problems.length > 0 ? <>
          <FailedDot />
          <span className="min-w-0 truncate tabular-nums">{entryLabel(t, 0, problems.length)}</span>
        </> : null}
      </button>
      <CompanionDecisionPanel
        open={open}
        onOpenChange={setOpen}
        anchor={button}
        name={name}
        decisions={everything}
        mainSessionId={mainSessionId}
      />
    </>
  );
}
