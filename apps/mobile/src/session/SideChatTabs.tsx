import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, CircleAlert, Minimize2, Pin, Plus } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { useStableCallback } from '@/hooks/useStableCallback';
import { showActionMenu } from '@/platform/chrome';
import { fontWeight, iconSize, spacing, typeScale, useTheme } from '@/theme';
import { remoteSessionStore } from './remoteSessionStore';
import { isSideChatsCacheScopeCurrent } from './sideChatsCache';
import { sideChatTabState, sideChatTurnRunning, type SideChatTab } from './sideChatSplit';
import { RenameSessionModal } from './RenameSessionModal';
import type { SideChatPanel } from './useSideChatPanel';
import type { RemoteSession } from './types';

type Select = (row: RemoteSession | null, expand?: boolean) => void;

function TabButton({ label, active, selected, pinned, deviceId, row, sessionId, onSelect, onManage, onPosition }: {
  label: string;
  active: boolean;
  selected: boolean;
  pinned?: boolean;
  deviceId: string;
  row: RemoteSession | null;
  sessionId: string;
  onSelect: Select;
  onManage?: () => void;
  onPosition?: (x: number, width: number) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const target = row;
  const state = useSyncExternalStore(remoteSessionStore.subscribe, () => {
    const activity = remoteSessionStore.getSessionLiveActivity(sessionId, deviceId);
    const waiting = remoteSessionStore.getPendingInteractions(sessionId, deviceId).length > 0;
    const running = sideChatTurnRunning(row, activity?.phase, remoteSessionStore.isSessionRunning(sessionId, deviceId));
    return sideChatTabState(waiting ? 'needs-interaction' : activity?.phase, running, !!activity?.attention, active);
  });
  const status = state === 'idle' ? '' : state === 'unread' ? t('devices.companions.unread')
    : state === 'waiting' ? t('devices.companions.status.waiting') : t('devices.companions.status.running');
  return <Pressable accessibilityRole="tab" accessibilityState={{ selected: active }}
    accessibilityLabel={[label, status].filter(Boolean).join(', ')}
    testID={target ? `session.split.tab.${sessionId}` : 'session.split.main'}
    onLayout={event => onPosition?.(event.nativeEvent.layout.x, event.nativeEvent.layout.width)}
    onLongPress={onManage}
    onPress={() => onSelect(target)}
    style={[styles.tab, !target && styles.fill, {
      borderBottomColor: selected ? colors.textPrimary : 'transparent',
      backgroundColor: active ? colors.surfaceChip : 'transparent',
    }]}>
    {pinned ? <Pin size={iconSize.xs} color={colors.textSecondary} /> : null}
    <Text numberOfLines={1} style={[styles.label, { color: selected ? colors.textPrimary : colors.textSecondary,
      fontWeight: selected ? fontWeight.semibold : fontWeight.regular }]}>{label}</Text>
    {state === 'running' ? <ActivityIndicator color={colors.textSecondary} size="small" />
      : state === 'waiting' ? <CircleAlert color={colors.statusAwaiting} size={iconSize.sm} />
        : state === 'unread' ? <View style={[styles.dot, { backgroundColor: colors.statusAccent }]} /> : null}
  </Pressable>;
}

export function SideChatTabs({ panel, session, deviceId, onSelect, onCreate, onClose, canCreate, online }: {
  panel: SideChatPanel;
  session: RemoteSession;
  deviceId: string;
  onSelect: Select;
  onCreate(): void;
  onClose(row: RemoteSession): void;
  canCreate: boolean;
  online: boolean;
}) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const [rename, setRename] = useState<SideChatTab | null>(null);
  const [draft, setDraft] = useState('');
  const scroll = useRef<ScrollViewInstance>(null);
  const positions = useRef(new Map<string, { x: number; width: number }>());
  const viewport = useRef(0);
  const { mainActive, prefs, selected, split, expanded, tabs } = panel;
  const pending = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const cancelTap = useStableCallback(() => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  });
  useEffect(() => {
    const ref = pending;
    return () => {
      if (ref.current) clearTimeout(ref.current.timer);
      ref.current = null;
    };
  }, [session.id, expanded]);
  const tap = useStableCallback((row: RemoteSession | null) => {
    const id = row?.id ?? split.parentId;
    const doubleTap = pending.current?.id === id;
    cancelTap();
    if (doubleTap) {
      onSelect(row, true);
      return;
    }
    pending.current = { id, timer: setTimeout(() => {
      pending.current = null;
      if (id !== session.id) onSelect(row, false);
    }, 260) };
  });
  const scrollToSelected = useStableCallback(() => {
    const pos = positions.current.get(selected.row.id);
    if (pos && viewport.current) scroll.current?.scrollTo({ x: Math.max(0, pos.x + (pos.width - viewport.current) / 2), animated: false });
  });
  useEffect(scrollToSelected, [selected.row.id, split.chatWidth, expanded, scrollToSelected]);
  const manage = async (tab: SideChatTab) => {
    cancelTap();
    const result = await showActionMenu({
      title: tab.label, cancelLabel: t('session.common.cancel'), userInterfaceStyle: mode,
      items: [
        { key: 'rename', label: t('session.menu.renameSubmit') },
        { key: 'pin', label: t(tab.pinned ? 'session.menu.unpin' : 'session.menu.pin') },
        { key: 'close', label: t('session.sideChat.closeShort'), destructive: true, disabled: !online && !tab.row.pendingLocalCreation },
      ],
    });
    if (result.kind !== 'action' || !isSideChatsCacheScopeCurrent(panel.scope)) return;
    if (result.key === 'close') onClose(tab.row);
    else if (result.key === 'rename') { setDraft(tab.label); setRename(tab); }
    else {
      const pinned = new Set(prefs.pinned);
      if (tab.pinned) pinned.delete(tab.row.id);
      else pinned.add(tab.row.id);
      panel.update({ pinned });
    }
  };
  return <View style={[styles.strip, { backgroundColor: colors.surface, borderBottomColor: colors.border }]}>
    {!expanded || mainActive ? <View style={{ width: expanded ? '100%' : split.mainWidth, flexShrink: 1 }}>
      <TabButton label={t('session.sideChat.mainTask')} active={mainActive} selected={mainActive} sessionId={split.parentId} row={null}
        deviceId={deviceId} onSelect={tap} />
    </View> : null}
    {!expanded || !mainActive ? <>
      <ScrollView horizontal ref={scroll} keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false}
        style={[styles.scroller, { borderLeftColor: colors.border }]}
        onLayout={e => { viewport.current = e.nativeEvent.layout.width; scrollToSelected(); }}>
        {tabs.map(tab => <TabButton key={tab.row.id} label={tab.label} sessionId={tab.row.id} row={tab.row} deviceId={deviceId}
          pinned={tab.pinned} selected={tab.row.id === selected.row.id} active={tab.row.id === session.id}
          onSelect={tap} onManage={() => { void manage(tab); }}
          onPosition={(x, width) => {
            positions.current.set(tab.row.id, { x, width });
            if (tab.row.id === selected.row.id) scrollToSelected();
          }} />)}
      </ScrollView>
      <Pressable accessibilityRole="button" testID="session.split.create" accessibilityLabel={t('session.sideChat.create')}
        style={styles.icon} onPress={() => { cancelTap(); onCreate(); }} disabled={!canCreate}>
        <Plus size={iconSize.md} color={canCreate ? colors.textPrimary : colors.textTertiary} />
      </Pressable>
    </> : null}
    {expanded ? <Pressable accessibilityRole="button" testID="session.split.restore"
      accessibilityLabel={t('session.sideChat.restoreSplit')} style={styles.icon} onPress={() => { cancelTap(); panel.update({ expanded: false }); }}>
      <Minimize2 size={iconSize.md} color={colors.textPrimary} />
    </Pressable> : null}
    <RenameSessionModal visible={!!rename} draft={draft} saving={false} onCancel={() => setRename(null)}
      onChangeDraft={setDraft} onConfirm={value => {
        const label = (value ?? draft).trim();
        if (!rename || !label || !isSideChatsCacheScopeCurrent(panel.scope)) return;
        if (label === t('session.sideChat.mainTask') || tabs.some(tab => tab.row.id !== rename.row.id && tab.label === label)) {
          setRename(null);
          Alert.alert(t('session.sideChat.duplicateName'));
          return;
        }
        panel.update({ labels: new Map(prefs.labels).set(rename.row.id, label) });
        setRename(null);
      }} />
  </View>;
}

export function SideChatComposerRow({ panel, children, onSelect }: {
  panel: SideChatPanel | null;
  children: ReactNode;
  onSelect: Select;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  if (Platform.OS !== 'ios' || Platform.isPad) return <>{children}</>;
  const mainLabel = t('session.sideChat.mainTask');
  return <View collapsable={false} style={panel ? styles.composer : undefined}>
    {panel ? <Text testID="session.split.target" numberOfLines={1}
      style={[styles.badge, { color: colors.textPrimary, backgroundColor: colors.surfaceChip }]}>
      {panel.mainActive ? mainLabel : panel.selected.label}
    </Text> : null}
    <View collapsable={false} style={panel ? styles.fill : undefined}>{children}</View>
    {panel ? <Pressable accessibilityRole="button" style={styles.icon} testID="session.split.switch"
      accessibilityLabel={t('session.sideChat.switchTarget', { target: panel.mainActive ? panel.selected.label : mainLabel })}
      onPress={() => onSelect(panel.mainActive ? panel.selected.row : null)}>
      <ArrowLeftRight size={iconSize.lg} color={colors.textPrimary} />
    </Pressable> : null}
  </View>;
}

const styles = StyleSheet.create({
  strip: { flexDirection: 'row', height: 40, borderBottomWidth: StyleSheet.hairlineWidth },
  tab: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs, paddingHorizontal: spacing.md, borderBottomWidth: 2 },
  fill: { flex: 1, minWidth: 0 },
  scroller: { flex: 1, borderLeftWidth: StyleSheet.hairlineWidth },
  label: { maxWidth: 132, fontSize: typeScale.footnote, fontVariant: ['tabular-nums'] },
  dot: { width: 7, height: 7, borderRadius: 4 },
  badge: { marginLeft: spacing.sm, paddingVertical: spacing.xs, paddingHorizontal: spacing.sm, borderRadius: 14,
    maxWidth: '18%', fontWeight: fontWeight.semibold, fontSize: typeScale.footnote },
  composer: { flexDirection: 'row', alignItems: 'center' },
  icon: { width: 44, flexShrink: 0, alignItems: 'center', justifyContent: 'center', minHeight: 40 },
});
