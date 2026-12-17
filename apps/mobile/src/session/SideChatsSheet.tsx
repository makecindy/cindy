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
import type { RemoteDeviceDirectorySnapshot } from './remoteSessionStore';
import { isSideChatsCacheScopeCurrent, sideChatsCache } from './sideChatsCache';
import type { SideChatCloseOutcome } from './sideChatClose';
import type { RemoteSession } from './types';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export function verifiedOfflineSideChatsDeviceId(
  rawDeviceId: string,
  sessionDeviceId: string | null | undefined,
  directory: RemoteDeviceDirectorySnapshot | null | undefined,
  revoked: boolean,
): string | undefined {
  return rawDeviceId && rawDeviceId === sessionDeviceId && !revoked
    && directory?.authoritative && directory.complete
    && directory.devices.some(device => device.deviceId === rawDeviceId)
    ? rawDeviceId : undefined;
}

function verifiedOfflineRows(entry: ReturnType<typeof sideChatsCache.getStored>): RemoteSession[] {
  if (!entry?.confirmedHostIds) return [];
  const confirmed = new Set(entry.confirmedHostIds);
  return entry.rows.filter(row => !row.pendingLocalCreation && confirmed.has(row.id));
}

export function SideChatsSheet({ visible, session, cachedParent, maker, remoteAvailable = true, offlineCacheDeviceId, onClose, onCreate, onSelect, onCloseSideChat, readPending }: {
  visible: boolean;
  session: RemoteSession;
  cachedParent?: RemoteSession | null;
  maker: Pick<MobileMakerTransport, 'listSideChats' | 'getSession'>;
  remoteAvailable?: boolean;
  offlineCacheDeviceId?: string;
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
  const cacheDeviceId = remoteAvailable ? session.canonicalDeviceId || session.deviceLinkDeviceId || '' : offlineCacheDeviceId ?? '';
  const swrCache = typeof sideChatsCache !== 'undefined' ? sideChatsCache : null;
  const initialCached = parentId && cacheDeviceId ? (remoteAvailable ? swrCache?.get(cacheDeviceId, parentId) : swrCache?.getStored(cacheDeviceId, parentId)) ?? null : null;
  const renderScope = swrCache?.captureScope() ?? null;
  const rowScopeKey = JSON.stringify([renderScope?.owner.accountKey, renderScope?.owner.generation,
    renderScope?.relayKey, renderScope?.relayGeneration, cacheDeviceId, parentId]);
  const warmScopeRef = useRef<string | null>(initialCached ? rowScopeKey : null);
  const [rows, setRows] = useState<RemoteSession[]>(() => remoteAvailable ? initialCached?.rows ?? [] : verifiedOfflineRows(initialCached));
  const [loadedParent, setParent] = useState<RemoteSession | null>(() => initialCached?.parent ?? null);
  const parent = session.id === parentId ? (session.status === 'active' ? session : null)
    : warmScopeRef.current === rowScopeKey ? loadedParent : null;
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
    creatingRef.current = false;
    closingRef.current = false;
    setCreating(false);
    setClosingId(null);
    setError(null);
    setSnap('half');
    const cacheApi = typeof sideChatsCache !== 'undefined' ? sideChatsCache : null;
    const cacheScope = cacheApi?.captureScope() ?? null;
    const cached = cacheDeviceId ? (remoteAvailable ? cacheApi?.get(cacheDeviceId, parentId) : cacheApi?.getStored(cacheDeviceId, parentId)) ?? null : null;
    const warmLocal = remoteAvailable && warmScopeRef.current === rowScopeKey
      && (rowsRef.current.length > 0 || loadedParentRef.current !== null);
    const hasWarmCache = Boolean(cached || warmLocal);
    if (cached) {
      warmScopeRef.current = rowScopeKey;
      setRows(remoteAvailable ? cached.rows : verifiedOfflineRows(cached));
      setParent(cached.parent);
      setLoading(false);
    } else if (warmLocal) {
      setLoading(false);
    } else {
      warmScopeRef.current = null;
      setRows([]);
      setParent(null);
      setLoading(true);
    }
    const isCurrent = () => generation.current === epoch
      && (!cacheScope || isSideChatsCacheScopeCurrent(cacheScope));
    if (!remoteAvailable) setError(t('session.sideChat.loadFailed'));
    const fallbackParent = localParentRef.current ?? cached?.parent ?? (warmLocal ? loadedParentRef.current : null);
    let listFailed = false;
    const readParent = session.id === parentId || !remoteAvailable ? Promise.resolve(fallbackParent)
      : maker.getSession(parentId).catch(() => {
        if (isCurrent()) setError(t('session.sideChat.loadFailed'));
        return fallbackParent;
      });
    void Promise.all([
      readParent.then(main => {
        const resolvedParent = main?.status === 'active' ? main : null;
        if (isCurrent()) setParent(resolvedParent);
        return main;
      }),
      !remoteAvailable ? Promise.resolve([]) : maker.listSideChats(parentId).then(ids => Promise.all(ids.map(({ id }) => maker.getSession(id)))).catch(() => {
        listFailed = true;
        if (isCurrent()) setError(t('session.sideChat.loadFailed'));
        return [];
      }),
    ]).then(async ([main, children]) => {
      if (!isCurrent()) return;
      const resolvedParent = main?.status === 'active' ? main : null;
      const hostIds = new Set(children.flatMap(row => row ? [row.id] : []));
      const pending = main && readPending ? await readPending(main, hostIds) : [];
      if (!isCurrent()) return;
      const cachedRows = !remoteAvailable && cacheScope && cacheDeviceId ? verifiedOfflineRows(cacheApi?.getStored(cacheDeviceId, parentId) ?? null) : [];
      const nextRows = [...children, ...cachedRows, ...pending].filter(row => (row?.status === 'active' || row?.status === 'archived')
        && row.source === 'side-chat' && row.parentSessionId === parentId);
      if (!remoteAvailable) {
        const seen = new Set<string>();
        warmScopeRef.current = rowScopeKey;
        setRows(nextRows.filter(row => !seen.has(row.id) && seen.add(row.id)));
        return;
      }
      if (listFailed && hasWarmCache && nextRows.length === 0) {
        return;
      }
      warmScopeRef.current = rowScopeKey;
      setRows(nextRows);
      if (!listFailed && remoteAvailable) {
        cacheApi?.put(cacheScope, cacheDeviceId, parentId, {
          rows: nextRows,
          confirmedHostIds: [...hostIds],
          parent: resolvedParent,
          count: nextRows.length,
        });
      }
    }).catch(() => {
      if (isCurrent()) setError(t('session.sideChat.loadFailed'));
    }).finally(() => { if (isCurrent()) setLoading(false); });
    return () => { ++generation.current; };
  }, [visible, parentId, cacheDeviceId, session.id, maker, remoteAvailable, offlineParent, attempt, readPending, rowScopeKey, t]);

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
    ...(warmScopeRef.current === rowScopeKey ? rows : []).map((row, index) => {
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
