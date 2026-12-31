import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Layers } from 'lucide-react';
import type { SilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import { Collapse } from '@/components/ui/collapse';
import { silentTurnTasks } from '@/features/bots/silentTurnPresentation';
import { useExpandedBlockGroup } from '@/hooks/useExpandedBlockMemory';
import { cn } from '@/lib/utils';
import { LinkedTaskAttention } from './BotStartedTasks';
import { CHAT_CHEVRON_TRANSITION_CLASS } from './chatChrome';
import type { RenderItem, SilentTurnsRenderItem } from './messageWorkGroups';

interface TurnSegment {
  key: string;
  arriving: boolean;
  items: RenderItem[];
}

const MOVES_WHILE_SCROLLING = 'moves-while-scrolling';
const FOLD_MOTION = {
  openAfterPaint: true,
  className: `${MOVES_WHILE_SCROLLING} overflow-hidden`,
  innerClassName: `${MOVES_WHILE_SCROLLING} overflow-visible`,
};

function useSettled(arriving: boolean): boolean {
  const [settled, setSettled] = useState(!arriving);
  useEffect(() => {
    if (settled) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setSettled(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [settled]);
  return settled;
}

function SilentTurnSegment({ arriving, open, items, renderItem }: {
  arriving: boolean;
  open: boolean;
  items: RenderItem[];
  renderItem: (item: RenderItem) => ReactNode;
}) {
  const settled = useSettled(arriving);
  const shown = open || !settled;
  return (
    <Collapse open={shown} {...FOLD_MOTION} innerClassName={cn(FOLD_MOTION.innerClassName, 'opacity-100')}>
      <div className="flex flex-col gap-3.5 pt-3.5">{shown ? items.map(renderItem) : null}</div>
    </Collapse>
  );
}

export function SilentTurnsBlock({ item, gate, revealKey, hostSessionId, spacer, renderItem }: {
  item: SilentTurnsRenderItem;
  gate: SilentTurnGate;
  revealKey?: string | null;
  hostSessionId?: string;
  spacer?: ReactNode;
  renderItem: (item: RenderItem) => ReactNode;
}) {
  const { t } = useTranslation();
  const { expanded, setExpanded } = useExpandedBlockGroup(item.turns.map(turn => `silent-turn:${turn.turnId}`));
  const [arrivals] = useState(() => new Set<string>());
  for (const { turnId } of item.turns) if (gate.isEntering(turnId)) arrivals.add(turnId);
  const [startsEmpty] = useState(() => item.turns.every(turn => arrivals.has(turn.turnId)));
  const headerSettled = useSettled(startsEmpty);
  const [applied, setApplied] = useState<{ revealKey: string; segmentKey: string }>();
  const reveal = Boolean(revealKey) && applied?.revealKey !== revealKey;
  const segmentKey = reveal && !expanded ? revealKey! : applied?.segmentKey ?? '';
  const open = expanded || reveal;

  useEffect(() => {
    for (const { turnId } of item.turns) gate.settle(turnId);
  }, [gate, item.turns]);
  useLayoutEffect(() => {
    if (!reveal) return;
    setExpanded(true);
    setApplied({ revealKey: revealKey!, segmentKey });
  }, [reveal, revealKey, segmentKey, setExpanded]);

  const tasks = useMemo(() => silentTurnTasks(item), [item]);
  const segments: TurnSegment[] = [];
  for (const { turnId, items } of item.turns) {
    const last = segments.at(-1);
    if (arrivals.has(turnId)) segments.push({ key: turnId, arriving: true, items });
    else if (last && !last.arriving) {
      for (const child of items) last.items.push(child);
    } else segments.push({ key: `settled-${segments.length}`, arriving: false, items: [...items] });
  }

  const header = (
    <button
      type="button"
      data-scroll-disclosure-header=""
      aria-expanded={open}
      onClick={() => setExpanded(!open)}
      className="flex min-h-7 w-fit max-w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-12 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)] focus-ring"
    >
      <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden>
        <Layers size={12} />
      </span>
      <span className="shrink-0">{t('chat.silentTurns.title', { count: item.turns.length })}</span>
      {item.preview ? (
        <span className="inline-flex min-w-0 items-center gap-2 [@container(max-width:320px)]:hidden">
          <span className="shrink-0" aria-hidden>·</span>
          <span className="min-w-0 truncate">{item.preview}</span>
        </span>
      ) : null}
      {tasks.length ? (
        <span className="inline-flex shrink-0 items-center [&:empty]:hidden [&>*~*]:hidden">
          {tasks.map(task => <LinkedTaskAttention key={task.sessionId} sessionId={task.sessionId} hostSessionId={hostSessionId} />)}
        </span>
      ) : null}
      <ChevronRight size={13} aria-hidden className={cn(CHAT_CHEVRON_TRANSITION_CLASS, MOVES_WHILE_SCROLLING, 'shrink-0', open && 'rotate-90')} />
    </button>
  );
  const row = (
    <div className="flex items-start gap-2.5">
      {spacer ? <span className="inline-flex shrink-0">{spacer}</span> : null}
      <div className="-ml-2 min-w-0 flex-1 [container-type:inline-size]">{header}</div>
    </div>
  );

  return (
    <div
      data-silent-turns=""
      className={cn(
        MOVES_WHILE_SCROLLING,
        startsEmpty && 'transition-[margin] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none',
        !headerSettled && '-mt-3.5',
      )}
    >
      {startsEmpty ? <Collapse open={headerSettled} {...FOLD_MOTION}>{row}</Collapse> : row}
      {segments.map(segment => (
        <SilentTurnSegment
          key={`${segment.key}:${segmentKey}`}
          arriving={segment.arriving && !segmentKey}
          open={open}
          items={segment.items}
          renderItem={renderItem}
        />
      ))}
    </div>
  );
}
