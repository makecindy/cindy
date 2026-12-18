import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { sideChatsCache } from './sideChatsCache';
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
  const swrCache = typeof sideChatsCache !== 'undefined' ? sideChatsCache : null;
  const initialCached = parentId ? swrCache?.get(cacheDeviceId, parentId) ?? null : null;
  const [rows, setRows] = useState<RemoteSession[]>(() => initialCached?.rows ?? []);
  const [loadedParent, setParent] = useState<RemoteSession | null>(() => initialCached?.parent ?? null);
  const parent = session.id === parentId ? (session.status === 'active' ? session : null) : loadedParent;
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const acceptingSelection = useRef(visible);
  const selected = useRef<RemoteSession | null>(null);
  const pendingCloseCommit = useRef<(() => void) | null>(null);
  const creatingRef = useRef(false);
  const closingRef = useRef(false);
  const generation = useRef(0);
  const closedRowIdsRef = useRef(new Set<string>());
  const warmParentIdRef = useRef<string | null>(initialCached ? parentId ?? null : null);
  const rowsRef = useRef<RemoteSession[]>(rows);
  rowsRef.current = rows;
  const loadedParentRef = useRef<RemoteSession | null>(loadedParent);
  loadedParentRef.current = loadedParent;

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
  useEffect(() => {
    const epoch = ++generation.current;
    if (!visible || !parentId) return;
    selected.current = null;
    closedRowIdsRef.current.clear();
    creatingRef.current = false;
    closingRef.current = false;
    setCreating(false);
    setClosingId(null);
    setError(null);
    setSnap('half');
    const cacheApi = typeof sideChatsCache !== 'undefined' ? sideChatsCache : null;
    const cacheScope = cacheApi?.captureScope() ?? null;
    const cached = cacheApi?.get(cacheDeviceId, parentId) ?? null;
    const warmLocal = warmParentIdRef.current === parentId
      && (rowsRef.current.length > 0 || loadedParentRef.current !== null);
    const warmRows = cached ? cached.rows : (warmLocal ? rowsRef.current : []);
    if (cached) {
      warmParentIdRef.current = parentId;
      setRows(cached.rows);
      setParent(cached.parent);
      setLoading(false);
    } else if (warmLocal) {
      setLoading(false);
    } else {
      warmParentIdRef.current = null;
      setRows([]);
      setParent(null);
      setLoading(true);
    }
    if (!remoteAvailable) setError(t('session.sideChat.loadFailed'));
    const fallbackParent = localParentRef.current ?? cached?.parent ?? (warmLocal ? loadedParentRef.current : null);
    let listFailed = !remoteAvailable;
    const readParent = session.id === parentId || !remoteAvailable ? Promise.resolve(fallbackParent)
      : maker.getSession(parentId).catch(() => {
        if (generation.current === epoch) setError(t('session.sideChat.loadFailed'));
        return fallbackParent;
      });
    const isScopeInvalidated = () => Boolean(cacheScope && cacheApi?.isScopeCurrent && !cacheApi.isScopeCurrent(cacheScope));
    void Promise.all([
      readParent.then(main => {
        const resolvedParent = main?.status === 'active' ? main : null;
        if (generation.current === epoch && !isScopeInvalidated()) setParent(resolvedParent);
        return main;
      }),
      !remoteAvailable ? Promise.resolve([]) : maker.listSideChats(parentId).then(ids => Promise.all(ids.map(({ id }) => maker.getSession(id)))).catch(() => {
        listFailed = true;
        if (generation.current === epoch && !isScopeInvalidated()) setError(t('session.sideChat.loadFailed'));
        return [];
      }),
    ]).then(async ([main, children]) => {
      if (generation.current !== epoch || isScopeInvalidated()) return;
      const resolvedParent = main?.status === 'active' ? main : null;
      const canReadPending = Boolean(main && readPending);
      const pending = main && readPending ? await readPending(main, new Set(children.map(row => row?.id))) : [];
      if (generation.current !== epoch || isScopeInvalidated()) return;
      const closedIds = closedRowIdsRef.current;
      const canReadLiveCache = Boolean(cacheScope && (!cacheApi?.isScopeCurrent || cacheApi.isScopeCurrent(cacheScope)));
      const latestCached = canReadLiveCache ? cacheApi?.get(cacheDeviceId, parentId) ?? null : null;
      const latestRowsById = new Map((latestCached?.rows ?? []).map(row => [row.id, row]));
      const confirmedIds = new Set(
        (latestCached?.confirmedHostIds ?? cached?.confirmedHostIds ?? []).filter(id => !closedIds.has(id)),
      );
      const reconciledWarmRows = listFailed
        ? [
            ...warmRows
              .filter(row => !closedIds.has(row.id))
              .map(row => latestRowsById.get(row.id) ?? row),
            ...(latestCached?.rows ?? []).filter(
              row => !row.pendingLocalCreation
                && !closedIds.has(row.id)
                && !warmRows.some(existing => existing.id === row.id),
            ),
          ]
        : warmRows;
      const baseRows = listFailed
        ? (canReadPending
          ? reconciledWarmRows
              .filter(row => !row.pendingLocalCreation || confirmedIds.has(row.id))
              .map(row => (row.pendingLocalCreation && confirmedIds.has(row.id)
                ? { ...row, pendingLocalCreation: undefined }
                : row))
          : reconciledWarmRows)
        : children.filter(row => !row?.id || !closedIds.has(row.id));
      const baseIds = new Set(baseRows.map(row => row?.id).filter((id): id is string => Boolean(id)));
      const nextRows = [...baseRows, ...pending.filter(row => !baseIds.has(row?.id))].filter(
        row => !closedIds.has(row?.id)
          && (row?.status === 'active' || row?.status === 'archived')
          && row.source === 'side-chat' && row.parentSessionId === parentId,
      );
      if (!listFailed || nextRows.length > 0) {
        warmParentIdRef.current = parentId;
      }
      setRows(nextRows);
      if (!listFailed && remoteAvailable) {
        cacheApi?.put(cacheScope, cacheDeviceId, parentId, {
          rows: nextRows,
          parent: resolvedParent,
          count: nextRows.length,
        });
      }
    }).catch(() => {
      if (generation.current === epoch) setError(t('session.sideChat.loadFailed'));
    }).finally(() => { if (generation.current === epoch) setLoading(false); });
    return () => { ++generation.current; };
  }, [visible, parentId, cacheDeviceId, session.id, maker, remoteAvailable, offlineParent, attempt, readPending, t]);

  useEffect(() => { acceptingSelection.current = visible; }, [visible]);
  const dismiss = useCallback(() => {
    acceptingSelection.current = false;
    onClose();
  }, [onClose]);
  const choose = useCallback((row: RemoteSession) => {
    if (!acceptingSelection.current || selected.current || creatingRef.current || closingRef.current) return;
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
    if (row) onSelect(row);
  };
  const create = async () => {
    if (creatingRef.current || closingRef.current || selected.current || !parent) return;
    creatingRef.current = true;
    const epoch = generation.current;
    const cacheScope = typeof sideChatsCache !== 'undefined' ? sideChatsCache.captureScope() : null;
    setCreating(true);
    const row = await onCreate(parent).catch(() => null);
    if (generation.current !== epoch) return;
    creatingRef.current = false;
    setCreating(false);
    if (row) {
      if (parentId) {
        setRows(prev => (prev.some(item => item.id === row.id) ? prev : [...prev, row]));
        if (typeof sideChatsCache !== 'undefined') sideChatsCache.upsertRow(cacheDeviceId, parentId, row, cacheScope);
      }
      choose(row);
    }
    else setError(t('session.sideChat.createFailed'));
  };
  const closeRow = async (row: RemoteSession) => {
    if (!onCloseSideChat || creatingRef.current || closingRef.current || selected.current) return;
    closingRef.current = true;
    const epoch = generation.current;
    const cacheScope = typeof sideChatsCache !== 'undefined' ? sideChatsCache.captureScope() : null;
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
        closedRowIdsRef.current.add(row.id);
        setRows(prev => prev.filter(item => item.id !== row.id));
        if (parentId && typeof sideChatsCache !== 'undefined') {
          sideChatsCache.removeRow(cacheDeviceId, parentId, row.id, cacheScope);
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
  const busy = creating || closingId !== null;
  const actions: SessionDetailsAction[] = [
    ...(session.source === 'side-chat' && parent ? [{
      label: t('session.sideChat.returnMain'), testID: 'session.sideChat.parent',
      disabled: busy, onPress: () => choose(parent),
    }] : []),
    { label: t('session.sideChat.create'), testID: 'session.sideChat.create',
      disabled: busy || !parent, onPress: () => void create() },
    ...rows.map((row, index) => {
      const itemTitle = t('session.sideChat.item', { index: index + 1 });
      const canCloseRow = !!onCloseSideChat && (row.pendingLocalCreation || remoteAvailable);
      return {
        label: `${itemTitle}${row.status === 'archived' ? ` · ${t('session.menu.chipArchived')}` : ''}${row.id === session.id ? ` · ${t('session.sideChat.current')}` : ''}`,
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
        onClose={dismiss} onClosed={closed}>{content}</SessionDetailsNative>
    : <SheetModal nativePresentation visible={visible} onBackdropPress={dismiss} onRequestClose={dismiss} onClosed={closed}>
        <SheetSurface title={t('session.sideChat.title')} onClose={dismiss} heights={heights} snap={snap}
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
