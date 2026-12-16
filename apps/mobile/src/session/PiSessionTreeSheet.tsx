import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { Check, GitBranch, MessageSquare } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { Text } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import {
  parseMobilePiSessionTree,
  type MobilePiSessionTreeNode,
  type MobilePiSessionTreeSnapshot,
} from '@/session/piSessionTreeModel';

export { parseMobilePiSessionTree } from '@/session/piSessionTreeModel';

const MAX_PI_TREE_CACHE = 32;
const piSessionTreeCache = new Map<string, MobilePiSessionTreeSnapshot>();

interface PiTreeCacheScope {
  owner: MobileAuthOwnerGeneration;
  relayKey: string;
  relayGeneration: number;
}

export function clearPiSessionTreeCache(): void {
  piSessionTreeCache.clear();
}

function capturePiTreeScope(): PiTreeCacheScope | null {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey.trim()) return null;
  return {
    owner,
    relayKey: coldStartRelayKey(getActiveSelfHostedRelay()),
    relayGeneration: getSelfHostedRelayRouteGeneration(),
  };
}

function isPiTreeScopeCurrent(scope: PiTreeCacheScope | null): scope is PiTreeCacheScope {
  if (!scope) return false;
  return (
    isMobileAuthOwnerCurrent(scope.owner)
    && coldStartRelayKey(getActiveSelfHostedRelay()) === scope.relayKey
    && getSelfHostedRelayRouteGeneration() === scope.relayGeneration
  );
}

function isPiTreeCaptureStillValid(scope: PiTreeCacheScope | null): boolean {
  return scope === null ? capturePiTreeScope() === null : isPiTreeScopeCurrent(scope);
}

function piTreeCacheKey(scope: PiTreeCacheScope, deviceId: string | undefined, sessionId: string): string {
  return JSON.stringify([
    scope.owner.accountKey,
    scope.owner.generation,
    scope.relayKey,
    scope.relayGeneration,
    deviceId ?? '',
    sessionId,
  ]);
}

function getCachedPiSessionTree(deviceId: string | undefined, sessionId: string): MobilePiSessionTreeSnapshot | null {
  const scope = capturePiTreeScope();
  if (!scope || !sessionId) return null;
  const key = piTreeCacheKey(scope, deviceId, sessionId);
  const entry = piSessionTreeCache.get(key);
  if (!entry) return null;
  piSessionTreeCache.delete(key);
  piSessionTreeCache.set(key, entry);
  return entry;
}

function putCachedPiSessionTree(
  scope: PiTreeCacheScope | null,
  deviceId: string | undefined,
  sessionId: string,
  tree: MobilePiSessionTreeSnapshot,
): void {
  if (!isPiTreeScopeCurrent(scope) || !sessionId) return;
  const key = piTreeCacheKey(scope, deviceId, sessionId);
  piSessionTreeCache.delete(key);
  piSessionTreeCache.set(key, tree);
  while (piSessionTreeCache.size > MAX_PI_TREE_CACHE) {
    const oldest = piSessionTreeCache.keys().next().value;
    if (oldest === undefined) return;
    piSessionTreeCache.delete(oldest);
  }
}

subscribeMobileAuthOwner(() => {
  clearPiSessionTreeCache();
});

subscribeSelfHostedRelayRoute(() => {
  clearPiSessionTreeCache();
});

export function PiSessionTreeSheet({
  deviceId,
  disabledReason,
  maker,
  onClose,
  onNavigated,
  sessionId,
  visible,
}: {
  deviceId?: string;
  disabledReason?: string | null;
  maker: Pick<MobileMakerTransport, 'getSessionTree' | 'navigateSessionTree'>;
  onClose(): void;
  onNavigated(draftText?: string): void | Promise<void>;
  sessionId: string;
  visible: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [snap, setSnap] = useState<ContextSheetSnap>('half');
  const [tree, setTree] = useState<MobilePiSessionTreeSnapshot | null>(() =>
    getCachedPiSessionTree(deviceId, sessionId),
  );
  const [loading, setLoading] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const viewKeyRef = useRef('');
  const treeEpochRef = useRef(0);
  viewKeyRef.current = JSON.stringify([deviceId ?? '', sessionId]);
  const heights = useMemo(
    () => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: height }),
    [height, insets.top],
  );

  const load = useCallback(async () => {
    const cacheScope = capturePiTreeScope();
    const viewKey = viewKeyRef.current;
    const isCurrent = () => viewKeyRef.current === viewKey && isPiTreeCaptureStillValid(cacheScope);
    const epoch = treeEpochRef.current;
    const isLatest = () => isCurrent() && treeEpochRef.current === epoch;
    const cached = getCachedPiSessionTree(deviceId, sessionId);
    if (cached) {
      setTree(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const next = parseMobilePiSessionTree(await maker.getSessionTree(sessionId));
      if (!isLatest()) return;
      if (next) {
        putCachedPiSessionTree(cacheScope, deviceId, sessionId, next);
        setTree(next);
      } else {
        if (!cached) setTree(null);
        setError(t('session.menu.branchLoadFailed'));
      }
    } catch {
      if (!isLatest()) return;
      if (!cached) setTree(null);
      setError(t('session.menu.branchLoadFailed'));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [deviceId, maker, sessionId, t]);

  useEffect(() => {
    if (!visible) return;
    setSnap('half');
    setSwitchingId(null);
    void load();
  }, [load, visible]);

  const navigate = useCallback(async (node: MobilePiSessionTreeNode) => {
    if (disabledReason || switchingId || node.id === tree?.leafId) return;
    const cacheScope = capturePiTreeScope();
    const viewKey = viewKeyRef.current;
    const isCurrent = () => viewKeyRef.current === viewKey && isPiTreeCaptureStillValid(cacheScope);
    setSwitchingId(node.id);
    setError(null);
    treeEpochRef.current += 1;
    try {
      const result = await maker.navigateSessionTree(sessionId, node.id);
      if (!result || result.cancelled) return;
      const next = parseMobilePiSessionTree(result.tree);
      if (next) {
        treeEpochRef.current += 1;
        putCachedPiSessionTree(cacheScope, deviceId, sessionId, next);
        if (isCurrent()) setTree(next);
      }
      if (!isCurrent()) return;
      await onNavigated(result.draftText);
    } catch {
      if (isCurrent()) setError(t('session.menu.branchSwitchFailed'));
    } finally {
      if (isCurrent()) setSwitchingId(null);
    }
  }, [deviceId, disabledReason, maker, onNavigated, sessionId, switchingId, t, tree?.leafId]);

  const renderNode = (node: MobilePiSessionTreeNode, branchDepth: number, justBranched: boolean): ReactNode => {
    const active = tree?.activePathIds.includes(node.id) === true;
    const current = tree?.leafId === node.id;
    const busy = switchingId !== null;
    const branching = node.children.length > 1;
    const childBranchDepth = branching
      ? branchDepth + 1
      : justBranched && branchDepth > 0
        ? branchDepth + 1
        : branchDepth;
    return (
      <View key={node.id}>
        <Pressable
          accessibilityHint={disabledReason ?? undefined}
          accessibilityLabel={node.label || node.preview || t('session.menu.branchEmptyEntry')}
          accessibilityRole="button"
          disabled={!!disabledReason || busy || current}
          onPress={() => void navigate(node)}
          style={({ pressed }) => [
            styles.node,
            { paddingLeft: spacing.md + branchDepth * spacing.lg },
            active && styles.nodeActive,
            pressed && styles.nodePressed,
          ]}
          testID={`session.branch.${node.id}`}
        >
          <View style={[styles.nodeIcon, active && styles.nodeIconActive]}>
            {switchingId === node.id ? (
              <ActivityIndicator color={colors.textPrimary} size="small" />
            ) : current ? (
              <Check color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            ) : branching ? (
              <GitBranch color={active ? colors.textPrimary : colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            ) : (
              <MessageSquare color={active ? colors.textPrimary : colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
            )}
          </View>
          <View style={styles.nodeText}>
            <Text numberOfLines={1} style={styles.nodeLabel}>
              {node.label || t(`session.menu.branchRole.${node.role ?? 'system'}`)}
              {current ? ` · ${t('session.menu.branchCurrent')}` : ''}
            </Text>
            <Text numberOfLines={2} style={styles.nodePreview}>
              {node.preview || t('session.menu.branchEmptyEntry')}
            </Text>
          </View>
        </Pressable>
        {node.children.map((child) => renderNode(child, childBranchDepth, branching))}
      </View>
    );
  };

  return (
    <SheetModal nativePresentation visible={visible} onBackdropPress={onClose} onRequestClose={onClose}>
      <SheetSurface
        bottomInset={insets.bottom}
        heights={heights}
        onClose={onClose}
        onSnapChange={setSnap}
        snap={snap}
        testID="session.branchSheet"
        title={t('session.menu.branches')}
        variant="tasksheet"
      >
        {disabledReason ? <Text style={styles.notice}>{disabledReason}</Text> : null}
        {error ? (
          <ErrorNotice message={error} actions={<MainWindowActionButton action={{ label: t('session.screen.retry'), onPress: () => void load() }} />} />
        ) : null}
        {loading ? (
          <View style={styles.loading}><ActivityIndicator color={colors.textSecondary} /></View>
        ) : tree && tree.roots.length > 0 ? (
          tree.roots.map((node) => renderNode(node, tree.roots.length > 1 ? 1 : 0, tree.roots.length > 1))
        ) : !error ? (
          <Text style={styles.empty}>{t('session.menu.branchEmpty')}</Text>
        ) : null}
      </SheetSurface>
    </SheetModal>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    empty: { color: colors.textTertiary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, padding: spacing.xl, textAlign: 'center' },
    error: { color: colors.errorText, flex: 1, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
    loading: { alignItems: 'center', minHeight: 120, justifyContent: 'center' },
    node: { alignItems: 'flex-start', borderRadius: radius.container, flexDirection: 'row', gap: spacing.sm, minHeight: 54, paddingRight: spacing.md, paddingVertical: spacing.sm },
    nodeActive: { backgroundColor: colors.surfaceElevated },
    nodeIcon: { alignItems: 'center', borderColor: colors.border, borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth, height: 24, justifyContent: 'center', marginTop: 2, width: 24 },
    nodeIconActive: { borderColor: colors.borderStrong },
    nodeLabel: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
    nodePressed: { opacity: 0.7 },
    nodePreview: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
    nodeText: { flex: 1, gap: 2 },
    notice: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
    noticeButton: { alignItems: 'center', backgroundColor: colors.surfaceElevated, borderRadius: radius.container, flexDirection: 'row', gap: spacing.sm, marginBottom: spacing.sm, marginHorizontal: spacing.md, padding: spacing.md },
    retry: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  });
}
