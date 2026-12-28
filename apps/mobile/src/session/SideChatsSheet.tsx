import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { SessionDetailsNative, SessionDetailsNativeActions, type SessionDetailsAction } from './SessionDetailsNative';
import { SheetModal } from './SheetModal';
import { SheetSurface } from './SheetSurface';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from './contextSheetModel';
import { useRunningSideChatIds } from './remoteSessionStore';
import { sideChatsCache, type SideChatsCacheScope } from './sideChatsCache';
import type { SideChatCloseOutcome } from './sideChatClose';
import type { RemoteSession } from './types';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export function SideChatsSheet({ visible, session, cachedParent, maker, remoteAvailable = true, onClose, onCreate, onSelect, onCloseSideChat, readPending }: {
  visible: boolean;
  session: RemoteSession;
  cachedParent?: RemoteSession | null;
  maker: Pick<MobileMakerTransport, 'listSideChats' | 'getSession'>;
  remoteAvailable?: boolean;
  onClose(): void;
  onCreate(parent: RemoteSession): Promise<RemoteSession | null>;
  readPending?(parent: RemoteSession, hostIds: ReadonlySet<string>): Promise<RemoteSession[]>;
  onSelect(session: RemoteSession): void;
  onCloseSideChat?(row: RemoteSession, options?: { deferCommit?: (commit: () => void) => void }): Promise<SideChatCloseOutcome>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [snap, setSnap] = useState<ContextSheetSnap>('half');
  const heights = useMemo(() => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: height }), [height, insets.top]);
  const parentId = session.source === 'side-chat' ? session.parentSessionId : session.id;
  const cacheDeviceId = session.canonicalDeviceId || session.deviceLinkDeviceId || '';
  const [rows, setRows] = useState<RemoteSession[]>([]);
  const [scope, setScope] = useState<SideChatsCacheScope | null>(null);
  const [loadedParent, setParent] = useState<RemoteSession | null>(null);
  const parent = scope && (session.id === parentId ? (session.status === 'active' ? session : null) : loadedParent);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const selected = useRef<RemoteSession | null>(null);
  const pendingCloseCommit = useRef<(() => void) | null>(null);
  const creatingRef = useRef(false);
  const closingRef = useRef(false);
  const generation = useRef(0);
  const closedDuringRefresh = useRef(new Set<string>());

  const matchingParent = cachedParent && cachedParent.id === parentId ? cachedParent : null;
  const offlineParent = remoteAvailable ? null : matchingParent;
  const localParent = session.id === parentId ? session : matchingParent;
  const localParentRef = useRef(localParent);
  localParentRef.current = localParent;
  useEffect(() => () => {
    const commit = pendingCloseCommit.current;
    pendingCloseCommit.current = null;
    commit?.();
  }, []);
  useLayoutEffect(() => {
    const epoch = ++generation.current;
    if (!visible) return;
    selected.current = null;
    closedDuringRefresh.current.clear();
    creatingRef.current = false;
    closingRef.current = false;
    setCreating(false);
    setClosingId(null);
    setError(null);
    setSnap('half');
    const cacheScope = sideChatsCache.captureScope(cacheDeviceId, parentId);
    const invalidate = () => {
      ++generation.current;
      selected.current = null;
      setScope(null);
      setRows([]);
      setParent(null);
      setLoading(false);
      setError(t('session.sideChat.loadFailed'));
    };
    if (!parentId || !cacheScope) {
      invalidate();
      return;
    }
    setScope(cacheScope);
    const unsubscribe = sideChatsCache.subscribeInvalidation(cacheScope, invalidate);
    const cached = sideChatsCache.get(cacheDeviceId, parentId);
    const fallbackParent = localParentRef.current ?? cached?.parent ?? null;
    const mergeRows = (known: RemoteSession[], pending: RemoteSession[]) => {
      const byId = new Map<string, RemoteSession>();
      for (const row of [...known, ...pending]) {
        if ((row?.status === 'active' || row?.status === 'archived')
          && row.source === 'side-chat' && row.parentSessionId === parentId
          && !closedDuringRefresh.current.has(row.id) && !byId.has(row.id)) byId.set(row.id, row);
      }
      return [...byId.values()];
    };
    const fallbackRows = () => (sideChatsCache.get(cacheDeviceId, parentId)?.rows ?? cached?.rows ?? [])
      .filter(row => !row.pendingLocalCreation || !readPending);
    const knownRows = fallbackRows();
    setRows(mergeRows(knownRows, []));
    setParent(cached?.parent ?? null);
    setLoading(!cached);
    if (!remoteAvailable) setError(t('session.sideChat.loadFailed'));
    const localDrafts = cached && fallbackParent && readPending
      ? readPending(fallbackParent, new Set()).then(pending => {
        if (generation.current === epoch) setRows(mergeRows(fallbackRows(), pending));
        return pending;
      }) : null;
    const readParent = session.id === parentId || !remoteAvailable ? Promise.resolve(fallbackParent)
      : maker.getSession(parentId).catch(() => {
        if (generation.current === epoch) setError(t('session.sideChat.loadFailed'));
        return fallbackParent;
      });
    void Promise.all([
      readParent.then(main => {
        const resolvedParent = main?.status === 'active' ? main : null;
        if (generation.current === epoch) setParent(resolvedParent);
        return main;
      }),
      !remoteAvailable ? null : maker.listSideChats(parentId).then(ids => Promise.all(ids.map(({ id }) => maker.getSession(id)))).catch(() => {
        if (generation.current === epoch) setError(t('session.sideChat.loadFailed'));
        return null;
      }),
      localDrafts,
    ]).then(async ([main, children, drafts]) => {
      if (generation.current !== epoch) return;
      const resolvedParent = main?.status === 'active' ? main : null;
      const confirmed = children && mergeRows(children, []);
      const hostIds = new Set(confirmed?.map(row => row.id));
      const pending = main && readPending && (!drafts || hostIds.size > 0)
        ? await readPending(main, hostIds) : drafts ?? [];
      if (generation.current !== epoch) return;
      const nextRows = mergeRows(confirmed ?? fallbackRows(), pending);
      setRows(nextRows);
      if (confirmed) {
        sideChatsCache.put(cacheScope, cacheDeviceId, parentId, {
          rows: nextRows,
          confirmedHostIds: [...hostIds],
          parent: resolvedParent,
          count: nextRows.length,
        });
      }
    }).catch(() => {
      if (generation.current === epoch) setError(t('session.sideChat.loadFailed'));
    }).finally(() => { if (generation.current === epoch) setLoading(false); });
    return () => { ++generation.current; unsubscribe(); };
  }, [visible, parentId, cacheDeviceId, session.id, maker, remoteAvailable, offlineParent, attempt, readPending, t]);

  const choose = useCallback((row: RemoteSession) => {
    selected.current = row;
    onClose();
  }, [onClose]);
  const closed = () => {
    const commit = pendingCloseCommit.current;
    pendingCloseCommit.current = null;
    if (commit) {
      selected.current = null;
      commit();
      return;
    }
    const row = selected.current;
    selected.current = null;
    if (row && sideChatsCache.isCurrent(scope)) onSelect(row);
  };
  const create = async () => {
    if (creatingRef.current || closingRef.current || selected.current || !parent || !sideChatsCache.isCurrent(scope)) return;
    creatingRef.current = true;
    const epoch = generation.current;
    setCreating(true);
    const row = await onCreate(parent).catch(() => null);
    if (generation.current !== epoch) return;
    creatingRef.current = false;
    setCreating(false);
    if (row) {
      if (parentId) {
        setRows(prev => (prev.some(item => item.id === row.id) ? prev : [...prev, row]));
        sideChatsCache.upsertRow(cacheDeviceId, parentId, row, scope);
      }
      choose(row);
    }
    else setError(t('session.sideChat.createFailed'));
  };
  const closeRow = async (row: RemoteSession) => {
    if (!onCloseSideChat || creatingRef.current || closingRef.current || selected.current || !sideChatsCache.isCurrent(scope)) return;
    closingRef.current = true;
    const epoch = generation.current;
    setClosingId(row.id);
    setError(null);
    const deferred: { commit: (() => void) | null } = { commit: null };
    try {
      const outcome = await onCloseSideChat(
        row,
        row.id === session.id
          ? { deferCommit: (commit) => { deferred.commit = commit; } }
          : undefined,
      );
      if (generation.current !== epoch) {
        deferred.commit?.();
        return;
      }
      if (outcome === 'closed') {
        closedDuringRefresh.current.add(row.id);
        setRows(prev => prev.filter(item => item.id !== row.id));
        if (parentId) {
          sideChatsCache.removeRow(cacheDeviceId, parentId, row.id, scope);
        }
        if (row.id === session.id) {
          pendingCloseCommit.current = deferred.commit;
          onClose();
        }
      }
    } catch {
      if (generation.current === epoch) setError(t('session.sideChat.closeFailed'));
    } finally {
      if (generation.current === epoch) {
        closingRef.current = false;
        setClosingId(null);
      }
    }
  };
  const activeIds = useMemo(() => new Set(rows.filter(row => row.status === 'active'
    && !row.pendingLocalCreation && !row.sideChatPromoted).map(row => row.id)), [rows]);
  const runningIds = useRunningSideChatIds(cacheDeviceId, visible && remoteAvailable ? parentId ?? '' : '', activeIds);
  const busy = creating || closingId !== null;
  const actions: SessionDetailsAction[] = [
    ...(session.source === 'side-chat' ? [] : [{
      label: t('session.sideChat.create'), testID: 'session.sideChat.create',
      disabled: busy || !parent, onPress: () => void create(),
    }]),
    ...rows.map((row, index) => {
      const itemTitle = t('session.sideChat.item', { index: index + 1 });
      const runningLabel = runningIds.includes(row.id) ? ` · ${t('devices.list.a11y.running')}` : '';
      const canCloseRow = !!onCloseSideChat && (row.pendingLocalCreation || remoteAvailable);
      return {
        label: `${itemTitle}${runningLabel}${row.status === 'archived' ? ` · ${t('session.menu.chipArchived')}` : ''}${row.id === session.id ? ` · ${t('session.sideChat.current')}` : ''}`,
        testID: `session.sideChat.open.${row.id}`,
        disabled: row.id === session.id || busy,
        onPress: () => choose(row),
        ...(canCloseRow ? {
          trailingAction: {
            label: t('session.sideChat.closeItem', { item: itemTitle }),
            testID: `session.sideChat.close.${row.id}`,
            systemImage: 'xmark' as const,
            disabled: busy,
            onPress: () => void closeRow(row),
          },
        } : {}),
      };
    }),
  ];
  const content = <View style={styles.content}>
    <Text style={styles.notice}>{t('session.sideChat.description')}</Text>
    {error ? <ErrorNotice message={error} actions={<MainWindowActionButton action={{ label: t('session.screen.retry'), onPress: () => setAttempt(value => value + 1) }} />} /> : null}
    {loading || busy ? <ActivityIndicator color={colors.textSecondary} /> : null}
    {Platform.OS === 'ios' ? <SessionDetailsNativeActions actions={actions} />
      : <View style={styles.content}>{actions.map(action => (
          action.trailingAction ? (
            <View key={action.testID} style={styles.actionRow}>
              <View style={styles.actionPrimary}>
                <MainWindowActionButton action={action} numberOfLines={0} />
              </View>
              <Pressable
                accessibilityLabel={action.trailingAction.label}
                accessibilityRole="button"
                accessibilityState={{ disabled: !!action.trailingAction.disabled }}
                disabled={action.trailingAction.disabled}
                onPress={action.trailingAction.onPress}
                style={({ pressed }) => [
                  styles.closeRowButton,
                  pressed && styles.pressed,
                  action.trailingAction?.disabled && styles.disabled,
                ]}
                testID={action.trailingAction.testID}
              >
                <X color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
              </Pressable>
            </View>
          ) : (
            <MainWindowActionButton key={action.testID} action={action} numberOfLines={0} />
          )
        ))}</View>}
    {!loading && !error && rows.length === 0 ? <Text style={styles.notice}>{t('session.sideChat.empty')}</Text> : null}
  </View>;
  return Platform.OS === 'ios'
    ? <SessionDetailsNative visible={visible} title={t('session.sideChat.title')} backLabel={t('shared.back')}
        onClose={onClose} onClosed={closed}>{content}</SessionDetailsNative>
    : <SheetModal nativePresentation visible={visible} onBackdropPress={onClose} onRequestClose={onClose} onClosed={closed}>
        <SheetSurface title={t('session.sideChat.title')} onClose={onClose} heights={heights} snap={snap}
          onSnapChange={setSnap} bottomInset={insets.bottom} testID="session.sideChat.sheet">{content}</SheetSurface>
      </SheetModal>;
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    actionPrimary: { flex: 1, minWidth: 0 },
    actionRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
    closeRowButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      height: 44,
      justifyContent: 'center',
      width: 44,
    },
    content: { gap: spacing.md, paddingHorizontal: spacing.md },
    disabled: { opacity: 0.4 },
    notice: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.regular },
    pressed: { opacity: 0.7 },
  });
}
