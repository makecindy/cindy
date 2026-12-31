import { useRef, type ComponentRef, type ReactNode } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { Check, ChevronRight, Laptop, MessageCircle, Pin } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { projectShortlist } from '@cindy/maker-shared/project-order-sync';
import { Text } from '@/components/AppText';
import { useTheme, spacing, radius, typeScale, fontWeight, iconSize } from '@/theme';
import { useWallpaper } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { ProjectPickerIcon } from './ProjectPickerIcon';
import { workspacePathsEqual } from './workspaceSelection';
import type { NewTaskSelectionSheetProps } from './NewTaskSelectionSheet';
import { deviceDisplayName } from '@/device-link/deviceName';

type Props = Pick<NewTaskSelectionSheetProps, 'devices' | 'selectedDeviceId' | 'workspaces' | 'workingDir' |
  'workspaceKind' | 'onDevice' | 'onProject' | 'onDialogue' | 'busy' | 'onPin' | 'isPinned'> & {
  deviceDisabled: boolean;
  deviceLabel: string;
  workspaceLabel: string;
  onAll(): void;
};

function Choice({ label, selected, disabled, pinned, onPress, onLongPress, children, device, onLayout }: {
  label: string; selected: boolean; disabled?: boolean; pinned?: boolean; device?: boolean;
  onLayout?(event: LayoutChangeEvent): void;
  onPress(): void; onLongPress?: () => void; children: ReactNode;
}) {
  const { colors } = useTheme();
  const surface = useWallpaperReadingSurface(useWallpaper());
  const { t } = useTranslation();
  const accent = colors.permAutoAccent;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }}
    accessibilityLabel={pinned ? label + ', ' + t('session.row.pinnedSection') : label}
    onLayout={onLayout} onPress={onPress} onLongPress={onLongPress} disabled={disabled}
    style={({ pressed }) => [styles.choice, device && styles.device,
      { backgroundColor: colors.surfaceChip, borderColor: colors.borderTranslucent }, surface,
      selected && { borderColor: accent }, pressed && { backgroundColor: colors.border }]}>
    {selected && <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: accent, opacity: 0.1 }]} />}
    {children}
    <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.label, { color: colors.textPrimary }]}>{label}</Text>
    {pinned && <Pin size={iconSize.sm} color={selected ? accent : colors.textTertiary} />}
    {selected && <Check size={iconSize.md} color={accent} />}
  </Pressable>;
}

export function NewTaskQuickPicks(p: Props) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const selected = (item: { workingDir: string }) => p.workspaceKind === 'project' && workspacePathsEqual(item.workingDir, p.workingDir);
  const choices = p.workspaces.filter(item => item.exists !== false && !item.disabled);
  if (p.workspaceKind === 'project' && p.workingDir && !p.workspaces.some(selected)) {
    choices.push({ workingDir: p.workingDir, title: p.workspaceLabel });
  }
  const projects = projectShortlist(choices, 5, selected);
  const heading = [styles.heading, { color: colors.textSecondary }];
  const strip = useRef<ComponentRef<typeof ScrollView>>(null);
  const viewport = useRef(0);
  const offset = useRef(0);
  const activeBounds = useRef<{ x: number; width: number } | null>(null);
  function revealSelection() {
    const bounds = activeBounds.current;
    if (!bounds || !viewport.current) return;
    const right = bounds.x + bounds.width;
    const x = Math.min(bounds.x, Math.max(offset.current, right - viewport.current));
    if (x !== offset.current) strip.current?.scrollTo({ x, animated: false });
  }
  const devices = p.devices.length ? p.devices : [{ deviceId: p.selectedDeviceId, name: p.deviceLabel }];
  return <View style={styles.stack}>
    <Text style={heading}>{t('devices.list.menu.groupDevice')}</Text>
    <ScrollView horizontal ref={strip} showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
      onLayout={event => { viewport.current = event.nativeEvent.layout.width; revealSelection(); }}
      onScroll={event => { offset.current = event.nativeEvent.contentOffset.x; }}
      onContentSizeChange={revealSelection}
      contentContainerStyle={styles.devices}>
      {devices.map(device => <Choice device key={device.deviceId}
        onLayout={device.deviceId === p.selectedDeviceId ? event => {
          activeBounds.current = event.nativeEvent.layout;
          revealSelection();
        } : undefined}
        label={deviceDisplayName(device.deviceId, device.name, devices)}
        selected={device.deviceId === p.selectedDeviceId} disabled={p.deviceDisabled}
        onPress={() => { if (device.deviceId !== p.selectedDeviceId) p.onDevice(device.deviceId); }}>
        <Laptop color={device.deviceId === p.selectedDeviceId ? colors.permAutoAccent : colors.textSecondary} size={iconSize.lg} />
      </Choice>)}
    </ScrollView>
    <View style={styles.title}>
      <Text style={heading}>{t('session.new.workspaceProject')}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={t('session.new.selectWorkspace')} hitSlop={8}
        testID="newSession.workspaceSelector" style={styles.all} disabled={p.busy} onPress={p.onAll}>
        <Text style={{ color: colors.textSecondary, fontSize: typeScale.footnote }}>{t('session.questions.all')}</Text>
        <ChevronRight color={colors.textSecondary} size={iconSize.md} />
      </Pressable>
    </View>
    <View style={styles.grid}>
      {projects.map(item => {
        const pinned = p.isPinned?.(item.workingDir);
        return <View key={item.workingDir} style={styles.slot}>
          <Choice label={item.title} selected={selected(item)} disabled={p.busy} pinned={pinned}
            onPress={() => p.onProject(item.workingDir)}
            onLongPress={p.onPin ? () => Alert.alert(item.title, item.workingDir, [
              { text: t(pinned ? 'session.menu.unpin' : 'session.menu.pin'), onPress: () => p.onPin?.(item.workingDir) },
              { text: t('shared.cancel'), style: 'cancel' },
            ]) : undefined}>
            <ProjectPickerIcon deviceId={p.selectedDeviceId} workingDir={item.workingDir} title={item.title} size={20} />
          </Choice>
        </View>;
      })}
      <View style={styles.slot}>
        <Choice label={t('session.new.workspaceDialogue')} selected={p.workspaceKind === 'dialogue'}
          disabled={p.busy} onPress={p.onDialogue}>
          <MessageCircle size={iconSize.lg} color={colors.textSecondary} />
        </Choice>
      </View>
    </View>
  </View>;
}

const styles = StyleSheet.create({
  stack: { gap: spacing.sm },
  heading: { fontSize: typeScale.footnote, fontWeight: fontWeight.semibold },
  label: { fontSize: typeScale.bodySmall, flexShrink: 1 },
  devices: { gap: spacing.sm, flexGrow: 1 },
  device: { maxWidth: 220, minHeight: 42, flexGrow: 1, justifyContent: 'center' },
  title: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: spacing.sm },
  all: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, minHeight: 28 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  slot: { flexBasis: '47%', flexGrow: 1, maxWidth: '49%', minWidth: 0 },
  choice: { minHeight: 44, paddingHorizontal: spacing.sm, gap: spacing.xs, alignItems: 'center',
    flexDirection: 'row', borderWidth: 1, borderRadius: radius.control, overflow: 'hidden' },
});
