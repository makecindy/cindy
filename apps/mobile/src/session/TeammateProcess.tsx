import { useTranslation } from 'react-i18next';
import { formatLocalizedDuration } from './sessionDurationFormat';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Animated, Pressable, StyleSheet, View } from 'react-native';
import { ChevronRight, Layers, Sparkles, Terminal } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { spacing, typeScale, lineHeight, listDisclosureMotion, iconSize } from '@/theme/tokens';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useFoldableExpandedState } from './expandedBlockMemory';
import { ProcessDisclosureViewport } from './useProcessDisclosureViewport';

const InspectProcess = createContext<(() => void) | null>(null);
const ProcessRailEnd = createContext<((inset: number) => void) | null>(null);

function useProcessFooterInset(active: boolean, enabled = true) {
  const setInset = useContext(ProcessRailEnd);
  const [rowHeight, setRowHeight] = useState(44);
  const [textHeight, setTextHeight] = useState<number>(lineHeight.caption);
  useLayoutEffect(() => {
    if (!enabled) return;
    setInset?.(active ? Math.max(0, (rowHeight - textHeight) / 2) : 0);
    return () => setInset?.(0);
  }, [setInset, active, enabled, rowHeight, textHeight]);
  return { setRowHeight, setTextHeight };
}

export function TeammateProcessLink({ title, onPress }: { title: string; onPress(): void }) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const footer = useProcessFooterInset(true);
  return <Pressable accessibilityRole="button" accessibilityLabel={title} onPress={onPress} style={styles.header}
    onLayout={event => footer.setRowHeight(event.nativeEvent.layout.height)}>
    <Text style={[styles.title, styles.secondary]} onLayout={event => footer.setTextHeight(event.nativeEvent.layout.height)}>{title}</Text>
    <ChevronRight size={iconSize.sm} color={colors.textTertiary} />
  </Pressable>;
}

export function TeammateProcess({ id, title, titleContent, titleAccessory, running = false, children, secondary = false, compact = false, statusIcon, railFooter = false, autoExpand = true, expandable = true, pinned = false }: {
  id: string;
  title: string;
  titleContent?: ReactNode;
  titleAccessory?: ReactNode;
  running?: boolean;
  secondary?: boolean;
  compact?: boolean;
  statusIcon?: ReactNode;
  railFooter?: boolean;
  autoExpand?: boolean;
  expandable?: boolean;
  pinned?: boolean;
  children: ReactNode | ((expanded: boolean) => ReactNode);
}) {
  const { colors } = useTheme();
  const inspectParent = useContext(InspectProcess);
  const inspectViewport = useContext(ProcessDisclosureViewport);
  const visibleHeight = useRef(0);
  const reduceMotion = useReduceMotionEnabled();
  const styles = useThemedStyles(makeStyles);
  const [stored, toggleStored] = useFoldableExpandedState(id, false);
  const [manual, toggleManual] = useFoldableExpandedState(`${id}:manual`, false);
  const opensItself = running && !secondary && autoExpand;
  const [automatic, setAutomatic] = useState(opensItself);
  useEffect(() => {
    if (!manual) setAutomatic(opensItself);
  }, [opensItself, manual]);
  const expanded = expandable && (manual ? stored : automatic);
  const open = expanded || pinned;
  const footer = useProcessFooterInset(secondary && !expanded, secondary && railFooter);
  const [railEndInset, setRailEndInset] = useState(0);
  const rotation = useRef(new Animated.Value(expanded ? 1 : 0)).current;
  useEffect(() => {
    const animation = Animated.timing(rotation, { toValue: expanded ? 1 : 0,
      duration: reduceMotion === false ? listDisclosureMotion.duration : 0, useNativeDriver: true });
    animation.start();
    return () => animation.stop();
  }, [expanded, rotation, reduceMotion]);
  const inspect = () => {
    if (!manual) { if (!stored) toggleStored(); toggleManual(); }
    inspectParent?.();
  };
  const toggle = () => {
    inspectViewport?.(expanded ? visibleHeight.current : 0);
    inspectParent?.();
    if (stored !== !expanded) toggleStored();
    if (!manual) toggleManual();
  };
  const [mounted, setMounted] = useState(open);
  const [contentHeight, setContentHeight] = useState(0);
  const height = useRef(new Animated.Value(0)).current;
  const [disclosure, setDisclosure] = useState({ expanded, open, moving: false });
  if (disclosure.expanded !== expanded || disclosure.open !== open) setDisclosure({ expanded, open, moving: true });
  useLayoutEffect(() => {
    if (open) setMounted(true);
    if (!disclosure.moving) {
      height.setValue(open ? contentHeight : 0);
      return;
    }
    const animation = Animated.timing(height, { toValue: open ? contentHeight : 0,
      duration: reduceMotion === false ? listDisclosureMotion.duration : 0, useNativeDriver: false });
    animation.start(({ finished }) => {
      if (!finished) return;
      if (!open) setMounted(false);
      setDisclosure(current => current.expanded === expanded && current.open === open ? { expanded, open, moving: false } : current);
    });
    return () => animation.stop();
  }, [expanded, open, contentHeight, height, reduceMotion, disclosure.moving]);
  return <View style={styles.container}>
      <Pressable accessibilityRole={expandable ? 'button' : 'text'} accessibilityState={expandable ? { expanded } : undefined} accessibilityLabel={title}
        hitSlop={compact ? { top: 10, bottom: 10, left: 4, right: 8 } : undefined}
        disabled={!expandable} onPress={toggle} testID={secondary ? 'message.processRecords' : 'message.teammateProcess'}
        style={[styles.header, compact && styles.headerCompact, titleAccessory != null && styles.headerWithAccessory]} onLayout={event => footer.setRowHeight(event.nativeEvent.layout.height)}>
        {(statusIcon || !secondary) && <View style={styles.statusIcon}>{statusIcon ?? <>{running ? <ActivityIndicator color={colors.textSecondary} size="small" style={styles.spinner} />
          : <Layers size={iconSize.sm} color={colors.textSecondary} />}</>}</View>}
        {titleAccessory != null ? (
          <View style={styles.titleWithAccessory} onLayout={event => footer.setTextHeight(event.nativeEvent.layout.height)}>
            <Text style={[styles.title, secondary && styles.secondary, styles.accessoryTitle]} numberOfLines={1} ellipsizeMode="tail">
              {titleContent ?? title}
            </Text>
            <View style={styles.accessory}>{titleAccessory}</View>
          </View>
        ) : (
          <Text style={[styles.title, secondary && styles.secondary]} ellipsizeMode="tail"
            onLayout={event => footer.setTextHeight(event.nativeEvent.layout.height)}>{titleContent ?? title}</Text>
        )}
        {expandable ? <Animated.View style={{ transform: [{ rotate: rotation.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '90deg'] }) }] }}>
          <ChevronRight size={iconSize.sm} color={colors.textTertiary} />
        </Animated.View> : null}
      </Pressable>
      {(open || mounted) && <Animated.View style={{ height: disclosure.moving ? height : undefined, overflow: 'hidden' }}
        onLayout={event => { visibleHeight.current = event.nativeEvent.layout.height; }}
        accessibilityElementsHidden={!open} importantForAccessibility={open ? 'auto' : 'no-hide-descendants'}>
        <View style={disclosure.moving ? styles.measuredBody : undefined} onLayout={event => setContentHeight(event.nativeEvent.layout.height)}>
          <View style={secondary ? styles.records : styles.guide}>
            {!secondary && <View pointerEvents="none" testID="message.processGuide" style={[styles.rail, { bottom: spacing.xs + railEndInset }]} />}
            <ProcessRailEnd.Provider value={secondary ? null : setRailEndInset}>
              <InspectProcess.Provider value={inspect}>{typeof children === 'function' ? children(expanded) : children}</InspectProcess.Provider>
            </ProcessRailEnd.Provider>
          </View>
        </View>
      </Animated.View>}
  </View>;
}
const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { minWidth: 0 },
  measuredBody: { position: 'absolute', left: 0, right: 0, top: 0 },
  header: { alignSelf: 'flex-start', maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 44 },
  headerCompact: { minHeight: 24 },
  headerWithAccessory: { alignSelf: 'stretch' },
  titleWithAccessory: { flex: 1, minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: spacing.sm, rowGap: spacing.xs },
  accessoryTitle: { minWidth: 0, maxWidth: '100%' },
  accessory: { flexShrink: 0, maxWidth: '100%' },
  statusIcon: { width: 14, height: 20, alignItems: 'center', justifyContent: 'center' },
  spinner: { transform: [{ scale: 0.9 }] },
  title: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  secondary: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  guide: { marginLeft: 7, paddingLeft: 7 + spacing.sm, gap: spacing.md, paddingBottom: spacing.xs },
  rail: { position: 'absolute', left: -0.5, top: 0, width: 1, backgroundColor: colors.border },
  records: { gap: spacing.xs, paddingLeft: 22 },
  segmentStatus: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 28 },
});

export function TeammateWorkSegment({ id, title, running, hasTools, children, last = false }: {
  id: string; title: string; running: boolean; hasTools: boolean; children?: ReactNode; last?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  if (!hasTools) return <View style={styles.segmentStatus}>
    <View style={styles.statusIcon}>{running ? <ActivityIndicator color={colors.textSecondary} size="small" style={styles.spinner} /> : <Sparkles size={iconSize.sm} color={colors.textSecondary} />}</View>
    <Text style={styles.title}>{title}</Text>
  </View>;
  return <TeammateProcess id={id} secondary railFooter={last} running={running} title={title}
    statusIcon={running ? <ActivityIndicator color={colors.textSecondary} size="small" style={styles.spinner} /> : <Terminal size={iconSize.sm} color={colors.textSecondary} />}>
    {children}
  </TeammateProcess>;
}

export function useTeammateElapsedTitle(running: boolean, startedAtMs?: number, durationMs?: number): string {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running || startedAtMs === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, startedAtMs]);
  const elapsed = running && startedAtMs !== undefined ? Math.max(0, now - startedAtMs) : durationMs;
  return elapsed !== undefined && Number.isFinite(elapsed)
    ? t(running ? 'chat.teammateProcess.elapsed' : 'chat.teammateProcess.took', { duration: formatLocalizedDuration(elapsed) })
    : t(running ? 'chat.teammateProcess.processing' : 'chat.teammateProcess.worked');
}
