import { useContext, useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/AppText';
import { GeometryContext } from '@/platform/geometryContext';
import { windowDivision } from '@/platform/windowGeometry';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

const TASK_ARCHIVE_UNDO_MS = 8000;

interface Notice { id: number; title: string; undo: () => void }

let current: Notice | null = null;
let nextId = 0;
const composerSlots = new Set<symbol>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function showTaskArchiveUndo(title: string, undo: () => void): void {
  current = { id: ++nextId, title, undo };
  emit();
}

function dismiss(id: number): void {
  if (current?.id !== id) return;
  current = null;
  emit();
}

export function TaskArchiveUndoHost() {
  const notice = useSyncExternalStore(subscribe, () => current);
  const hasComposer = useSyncExternalStore(subscribe, () => composerSlots.size > 0);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => dismiss(notice.id), TASK_ARCHIVE_UNDO_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  if (!notice || hasComposer) return null;
  return <FloatingArchiveUndo notice={notice} />;
}

function FloatingArchiveUndo({ notice }: { notice: Notice }) {
  const insets = useSafeAreaInsets();
  const styles = useThemedStyles(makeStyles);
  const geometry = useContext(GeometryContext);
  const split = geometry && Platform.OS === 'android' ? windowDivision(geometry) : null;
  const pane = split?.axis === 'vertical'
    ? (split.first.width > split.second.width ? split.first : split.second)
    : null;
  const bounds = geometry && pane ? { left: pane.x, right: geometry.width - pane.x - pane.width } : null;
  return (
    <View pointerEvents="box-none" style={[styles.host, bounds, { bottom: insets.bottom + spacing.lg }]}>
      <ArchiveUndoPill notice={notice} />
    </View>
  );
}

export function TaskArchiveUndoSlot({ active }: { active: boolean }) {
  const notice = useSyncExternalStore(subscribe, () => current);
  const styles = useThemedStyles(makeStyles);
  useLayoutEffect(() => {
    if (!active) return;
    const slot = Symbol();
    composerSlots.add(slot);
    emit();
    return () => { composerSlots.delete(slot); emit(); };
  }, [active]);
  if (!active || !notice) return null;
  return (
    <View pointerEvents="box-none" style={styles.slot}>
      <ArchiveUndoPill notice={notice} />
    </View>
  );
}

function ArchiveUndoPill({ notice }: { notice: Notice }) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <View style={styles.pill} accessibilityLiveRegion="polite" testID="taskArchiveUndo">
      <Text style={styles.text} numberOfLines={1} ellipsizeMode="tail">{t('plugins.taskArchive.archived', { title: notice.title })}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={t('plugins.taskArchive.undo')}
        hitSlop={spacing.sm}
        style={({ pressed }) => [styles.undo, pressed && styles.pressed]}
        onPress={() => { dismiss(notice.id); notice.undo(); }}>
        <Text style={styles.undoLabel}>{t('plugins.taskArchive.undo')}</Text>
      </Pressable>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  slot: {
    alignItems: 'center',
    paddingHorizontal: spacing.lg,
    marginBottom: spacing.md,
  },
  host: {
    alignItems: 'center',
    left: 0,
    paddingHorizontal: spacing.lg,
    position: 'absolute',
    right: 0,
  },
  pill: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.md,
    maxWidth: 480,
    width: '100%',
    paddingLeft: spacing.lg,
    paddingRight: spacing.sm,
    paddingVertical: spacing.xs,
  },
  text: {
    color: colors.textPrimary,
    flexShrink: 1,
    flexGrow: 1,
    minWidth: 0,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  undo: {
    flexShrink: 0,
    borderRadius: radius.pill,
    justifyContent: 'center',
    minHeight: 36,
    paddingHorizontal: spacing.md,
  },
  undoLabel: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  pressed: { opacity: 0.72 },
});
