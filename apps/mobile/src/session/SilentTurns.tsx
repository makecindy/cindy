import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useWindowDimensions, View, type StyleProp, type ViewInstance, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSyncLayout } from '@legendapp/list/react-native';
import type { SilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { spacing } from '@/theme/tokens';
import { TaskAttentionDot, useStartedTasksAttention } from './CompanionTaskLinks';
import { silentTurnBlockId, silentTurnTasks } from './companionSilentTurns';
import { isFoldableBlockExpanded, setFoldableBlocksExpanded, subscribeFoldableBlocks } from './expandedBlockMemory';
import type { MobileMessageRenderItem, MobileSilentTurnsItem } from './messageRenderModel';
import { ProcessDisclosureBody, ProcessSummaryRow } from './TeammateProcess';
import { ProcessDisclosureViewport } from './useProcessDisclosureViewport';

const MESSAGE_STACK = { gap: spacing.lg } as const;
const SPACED_MESSAGE_STACK = { gap: spacing.lg, paddingTop: spacing.lg } as const;

interface TurnSegment {
  key: string;
  arriving: boolean;
  items: MobileMessageRenderItem[];
}

function SilentTurnSegment({ open, arriving, replacesRows, animates, instant, onResize, onVisibleHeight, onClosed, children }: {
  open: boolean;
  arriving: boolean;
  replacesRows: boolean;
  animates: boolean;
  instant: boolean;
  onResize(): void;
  onVisibleHeight(height: number): void;
  onClosed(): void;
  children(): ReactNode;
}) {
  const [landed, setLanded] = useState(!arriving);
  const { height: screenHeight } = useWindowDimensions();
  return (
    <ProcessDisclosureBody open={open || !landed} instant={instant} onVisibleHeight={onVisibleHeight}
      travel={arriving ? undefined : screenHeight} onResize={open && animates ? undefined : onResize}
      onMeasured={() => setLanded(true)} onClosed={onClosed}>
      <View style={replacesRows ? MESSAGE_STACK : SPACED_MESSAGE_STACK}>{children()}</View>
    </ProcessDisclosureBody>
  );
}

export function SilentTurns({ item, gate, revealKey, hostDeviceId, headerStyle, followOpening, renderItem }: {
  item: MobileSilentTurnsItem;
  gate: Pick<SilentTurnGate, 'isEntering' | 'settle'>;
  revealKey: string | null;
  hostDeviceId?: string;
  headerStyle?: StyleProp<ViewStyle>;
  followOpening?(header: ViewInstance | null): (shownHeight: number) => void;
  renderItem(item: MobileMessageRenderItem): ReactNode;
}) {
  const { t } = useTranslation();
  const animates = useReduceMotionEnabled() === false;
  const inspectViewport = useContext(ProcessDisclosureViewport);
  const syncLayout = useSyncLayout();
  const blockIds = useMemo(() => item.turns.map(turn => silentTurnBlockId(turn.turnId)), [item.turns]);
  const readExpanded = useCallback(() => blockIds.some(isFoldableBlockExpanded), [blockIds]);
  const expanded = useSyncExternalStore(subscribeFoldableBlocks, readExpanded, readExpanded);
  const [revealed, setRevealed] = useState<string | null>(null);
  const revealing = revealKey !== null && revealed !== revealKey;
  const open = expanded || revealing;
  useLayoutEffect(() => {
    if (!revealing) return;
    setFoldableBlocksExpanded(blockIds, true);
    setRevealed(revealKey);
  }, [revealing, revealKey, blockIds]);

  const [arrivals] = useState(() => new Set<string>());
  const [, setMerged] = useState(0);
  if (animates) for (const { turnId } of item.turns) if (gate.isEntering(turnId)) arrivals.add(turnId);
  const [replacesRows] = useState(() => item.turns.every(turn => arrivals.has(turn.turnId)));
  const [headerShown, setHeaderShown] = useState(!replacesRows);
  useEffect(() => {
    setHeaderShown(true);
  }, []);
  useEffect(() => {
    for (const { turnId } of item.turns) gate.settle(turnId);
  }, [gate, item.turns]);

  const segments: TurnSegment[] = [];
  for (const { turnId, items } of item.turns) {
    const last = segments.at(-1);
    if (arrivals.has(turnId)) segments.push({ key: turnId, arriving: true, items });
    else if (last && !last.arriving) {
      for (const child of items) last.items.push(child);
    } else segments.push({ key: `settled-${segments.length}`, arriving: false, items: [...items] });
  }
  const segmentHeights = useRef(new Map<string, number>()).current;
  const headerRef = useRef<ViewInstance | null>(null);
  const followRef = useRef<((shownHeight: number) => void) | null>(null);
  const shownHeight = () => segments.reduce((total, { key }) => total + (segmentHeights.get(key) ?? 0), 0);
  const toggle = () => {
    const opened = readExpanded() || revealing;
    inspectViewport?.(opened ? shownHeight() : 0);
    followRef.current = opened ? null : followOpening?.(headerRef.current) ?? null;
    setFoldableBlocksExpanded(blockIds, !opened);
  };

  const tasks = useMemo(() => silentTurnTasks(item), [item]);
  const attention = useStartedTasksAttention(tasks, hostDeviceId);
  const title = t('chat.silentTurns.title', { count: item.turns.length });
  return (
    <>
      <ProcessDisclosureBody open={headerShown} shownWhole onResize={syncLayout}>
        <View ref={headerRef} collapsable={false} style={headerStyle}>
          <ProcessSummaryRow title={title} detail={item.preview} expanded={open} onPress={toggle}
            accessibilityLabel={[title, item.preview, attention?.label].filter(Boolean).join(' · ')}
            status={attention ? <TaskAttentionDot status={attention.status} /> : null} />
        </View>
      </ProcessDisclosureBody>
      {segments.map((segment, index) => (
        <SilentTurnSegment key={segment.key} open={open} arriving={segment.arriving} animates={animates} instant={revealing} onResize={syncLayout}
          replacesRows={segment.arriving && replacesRows && index === 0}
          onClosed={() => {
            segmentHeights.delete(segment.key);
            if (arrivals.delete(segment.key)) setMerged(count => count + 1);
          }}
          onVisibleHeight={height => {
            segmentHeights.set(segment.key, height);
            followRef.current?.(shownHeight());
          }}>
          {() => segment.items.map(renderItem)}
        </SilentTurnSegment>
      ))}
    </>
  );
}
