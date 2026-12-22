import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, Image, StyleSheet, View } from 'react-native';
import { Archive, MessageSquare, UsersRound, RadioTower, Pencil, Puzzle } from 'lucide-react-native';
import { MobileVendorIcon } from '@/components/MobileVendorIcon';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { getCachedReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useTheme, type ThemeColors } from '@/theme';
import { useReadingThemedStyles, type ReadingLayout } from '@/theme/useReadingStyles';
import { spacing, radius, typeScale, lineHeight, fontWeight, iconSize, iconStroke, motionDuration, motionEasing } from '@/theme/tokens';
import { sessionAgentRunsOnOtherComputer } from './sessionAgentSwitch';
import { useTranslation } from 'react-i18next';
import { isPluginEngineSessionKind, usePluginEngineFor } from './pluginEngines';
import type { RemoteSessionListItem } from './sessionList';
import { PLUGIN_COLLECTION, resolveRemoteText } from '@cindy/device-link';
import {
  pluginEngineHarnessIconDataUrl,
  pluginEngineHarnessName,
} from '@cindy/maker-shared/branding';
import type { PluginSessionSource } from '@cindy/maker-shared/mcp-apps';
import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { useRemoteResourceList } from './useRemoteResourceList';
import { homeSessionRowMetrics, type HomeSessionRowMetrics } from './homeSessionRowMetrics';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';

type PluginRoster = ReadonlyMap<string, { name: string; icon?: string }>;
const EMPTY_ROSTER: PluginRoster = new Map();
const PluginSessionRoster = createContext(EMPTY_ROSTER);

function MobilePluginSessionCatalogReader({ targets, generation, publish }: {
  targets: readonly RemoteResourceHostTarget[];
  generation: number;
  publish(value: { generation: number; roster: PluginRoster }): void;
}) {
  const { i18n } = useTranslation();
  const { items } = useRemoteResourceList(PLUGIN_COLLECTION, targets);
  useEffect(() => {
    const roster = new Map(items.map(({ host, item }) => [
      JSON.stringify([host.deviceId, item.ref.id]),
      { name: resolveRemoteText(item.display.title, i18n.language), icon: item.display.avatar?.kind === 'asset' ? item.display.avatar.value : undefined },
    ]));
    publish({ generation, roster });
  }, [generation, i18n.language, items, publish]);
  return null;
}

export function MobilePluginSessionCatalog({ targets, children }: { targets: readonly RemoteResourceHostTarget[]; children: ReactNode }) {
  const generation = getMobileAuthOwner().generation;
  const [snapshot, setSnapshot] = useState<{ generation: number; roster: PluginRoster }>();
  const roster = targets.length && snapshot?.generation === generation ? snapshot.roster : EMPTY_ROSTER;
  return <PluginSessionRoster.Provider value={roster}>
    {children}
    {targets.length > 0 && <MobilePluginSessionCatalogReader key={generation}
      targets={targets} generation={generation} publish={setSnapshot} />}
  </PluginSessionRoster.Provider>;
}

export function useMobilePluginSessionIdentity(source?: PluginSessionSource, deviceId?: string | null) {
  const roster = useContext(PluginSessionRoster);
  return source && deviceId ? roster.get(JSON.stringify([deviceId, source.instanceId])) : undefined;
}

function PluginSessionMark({ item, color }: { item: RemoteSessionListItem; color: string }) {
  const { t } = useTranslation();
  const plugin = useMobilePluginSessionIdentity(item.session.pluginSession, item.session.deviceLinkDeviceId);
  const [failed, setFailed] = useState<string>();
  const name = plugin?.name ?? item.session.pluginSession?.name ?? t('mcpApps.sessionSource_plugins');
  const icon = plugin?.icon;
  return icon && failed !== icon
    ? <Image accessibilityLabel={name} accessibilityIgnoresInvertColors onError={() => setFailed(icon)}
        resizeMode="contain" source={{ uri: icon }} style={{ width: iconSize.lg, height: iconSize.lg }} />
    : <Puzzle accessibilityLabel={name} color={color} size={iconSize.lg} strokeWidth={iconStroke.thin} />;
}
export { SESSION_ROW_LONG_PRESS_MS } from './sessionRowGestures';
export function SessionStatusMark({
  identityIcon,
  identityIconKind,
  hideIdentity = false,
  suppressArchivedIcon = false,
  singleLine = false,
  item,
  running,
  showDraftIndicator,
}: {
  identityIcon?: ReactNode;
  identityIconKind?: 'project' | 'dialogue';
  hideIdentity?: boolean;
  suppressArchivedIcon?: boolean;
  singleLine?: boolean;
  item: RemoteSessionListItem;
  running: boolean;
  showDraftIndicator: boolean;
}) {
  const styles = useReadingThemedStyles(makeStyles);
  const { colors } = useTheme();
  const archived = item.session.status === 'archived';
  const showArchivedIcon = archived && !suppressArchivedIcon;
  const orcaLead = item.session.orcaRole === 'lead';
  const showOrcaLead = orcaLead && !hideIdentity;
  const attached = readBooleanField(item.session, 'attached') || readBooleanField(item.session, 'deviceLinkAttached');
  const glyphColor = running ? colors.statusAccent : colors.textTertiary;
  const { t } = useTranslation();
  const pluginEngineTask = isPluginEngineSessionKind(item.session.agentKind);
  const pluginEngine = usePluginEngineFor(
    pluginEngineTask ? item.session.deviceLinkDeviceId : null,
    pluginEngineTask ? (item.session as { providerId?: string | null }).providerId : null,
    pluginEngineTask ? item.session.agentDeviceId : null,
  );
  const page = item.session.source === 'plugin-page';
  const showDialogueAnchor = identityIconKind === 'dialogue';
  if (!page && hideIdentity && !identityIcon && !showDialogueAnchor && !showArchivedIcon && !showOrcaLead && !attached && !showDraftIndicator) return null;
  return (
    <View style={[styles.sessionIconCell, singleLine && styles.sessionIconCellSingleLine]}>
      <View style={styles.sessionStatusMark}>
        {page ? <PluginSessionMark item={item} color={glyphColor} /> : identityIcon ? (
          <ProjectIconRunningRing running={running}>
            {identityIcon}
          </ProjectIconRunningRing>
        ) : showDialogueAnchor ? (
          <SessionStatusPulse running={running}>
            <MessageSquare color={glyphColor} size={iconSize.md} strokeWidth={iconStroke.thin} />
          </SessionStatusPulse>
        ) : showArchivedIcon ? (
          <Archive color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
        ) : showOrcaLead ? (
          <SessionStatusPulse running={running}>
            <UsersRound color={glyphColor} size={iconSize.action} strokeWidth={iconStroke.thin} />
          </SessionStatusPulse>
        ) : attached ? (
          <SessionStatusPulse running={running}>
            <RadioTower color={glyphColor} size={iconSize.lg} strokeWidth={iconStroke.thin} />
          </SessionStatusPulse>
        ) : hideIdentity ? null : (
          <MobileVendorIcon
            color={glyphColor}
            running={running}
            size={isClaudeCodeAgentKind(item.session.agentKind) ? 19 : iconSize.lg}
            vendor={item.session.agentKind}
            pluginEngine={pluginEngineTask
              ? {
                  iconDataUrl: pluginEngine ? pluginEngineHarnessIconDataUrl(pluginEngine) : undefined,
                  name: pluginEngine
                    ? pluginEngineHarnessName(pluginEngine)
                    : t('models.pluginEngines.genericName'),
                }
              : null}
            remote={sessionAgentRunsOnOtherComputer(item.session)}
          />
        )}
        {!archived && showDraftIndicator ? (
          <View style={styles.sessionDraftIndicator}>
            <Pencil color={colors.textSecondary} size={9} strokeWidth={iconStroke.medium} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const PROJECT_RING_HALF_CYCLE_MS = 900;
const PROJECT_RING_MIN_OPACITY = 0.22;
const PROJECT_RING_MAX_OPACITY = 0.85;
const PROJECT_RING_STATIC_OPACITY = 0.65;

const PROJECT_RING_ENTER_SCALE = 1.14;
const projectRingEnterEasing = Easing.bezier(...motionEasing.out);
const projectRingExitEasing = Easing.bezier(...motionEasing.in);

function ProjectIconRunningRing({ children, running }: { children: ReactNode; running: boolean }) {
  const { colors } = useTheme();
  const styles = useReadingThemedStyles(makeStyles);
  const animate = useLoopingAnimation(running);
  const opacity = useRef(
    new Animated.Value(running ? (animate ? PROJECT_RING_MIN_OPACITY : PROJECT_RING_STATIC_OPACITY) : 0),
  ).current;
  const presence = useRef(new Animated.Value(running ? 1 : 0)).current;
  const [ringMounted, setRingMounted] = useState(running);
  const firstRun = useRef(true);

  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    presence.stopAnimation();
    const motion = getCachedReduceMotionEnabled() === false;
    if (running) {
      setRingMounted(true);
      if (!motion) {
        presence.setValue(1);
        return;
      }
      Animated.timing(presence, {
        duration: motionDuration.base,
        easing: projectRingEnterEasing,
        toValue: 1,
        useNativeDriver: true,
      }).start();
      return;
    }
    if (!motion) {
      presence.setValue(0);
      setRingMounted(false);
      return;
    }
    Animated.timing(presence, {
      duration: motionDuration.exit,
      easing: projectRingExitEasing,
      toValue: 0,
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) setRingMounted(false);
    });
  }, [presence, running]);

  useEffect(() => {
    opacity.stopAnimation();
    if (!running) {
      return;
    }
    if (!animate) {
      opacity.setValue(PROJECT_RING_STATIC_OPACITY);
      return;
    }
    opacity.setValue(PROJECT_RING_MIN_OPACITY);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          duration: PROJECT_RING_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: PROJECT_RING_MAX_OPACITY,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          duration: PROJECT_RING_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: PROJECT_RING_MIN_OPACITY,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [animate, opacity, running]);

  return (
    <View style={styles.projectRingContainer}>
      {running || ringMounted ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.projectRingPresence,
            {
              opacity: presence,
              transform: [{
                scale: presence.interpolate({
                  inputRange: [0, 1],
                  outputRange: [PROJECT_RING_ENTER_SCALE, 1],
                }),
              }],
            },
          ]}
        >
          <Animated.View
            style={[
              styles.projectRingBorder,
              { borderColor: colors.statusAccent, opacity },
            ]}
          />
        </Animated.View>
      ) : null}
      {children}
    </View>
  );
}

const RUNNING_BREATH_HALF_CYCLE_MS = 750;
const RUNNING_BREATH_MIN_OPACITY = 0.3;

export function SessionStatusPulse({ children, running }: { children: ReactNode; running: boolean }) {
  const animate = useLoopingAnimation(running);
  const opacity = useRef(new Animated.Value(animate ? RUNNING_BREATH_MIN_OPACITY : 1)).current;
  useEffect(() => {
    opacity.stopAnimation();
    if (!animate) {
      opacity.setValue(1);
      return;
    }
    opacity.setValue(RUNNING_BREATH_MIN_OPACITY);
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, {
          duration: RUNNING_BREATH_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: 1,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          duration: RUNNING_BREATH_HALF_CYCLE_MS,
          easing: Easing.inOut(Easing.ease),
          toValue: RUNNING_BREATH_MIN_OPACITY,
          useNativeDriver: true,
        }),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [animate, opacity]);

  return <Animated.View style={{ opacity }}>{children}</Animated.View>;
}


function readBooleanField(value: unknown, key: string): boolean {
  return !!value && typeof value === 'object' && (value as Record<string, unknown>)[key] === true;
}
function isClaudeCodeAgentKind(agentKind: string): boolean {
  return agentKind === 'cc' || agentKind === 'claude-code';
}

export const homeListStyles = (colors: ThemeColors, reading: ReadingLayout, listSurface: string = colors.surface) =>
  makeHomeListStyles(colors, reading, homeSessionRowMetrics(reading), listSurface);

const makeHomeListStyles = (
  colors: ThemeColors,
  reading: ReadingLayout,
  row: HomeSessionRowMetrics,
  listSurface: string,
) => StyleSheet.create({
  sessionListRow: {
    alignItems: 'stretch',
    backgroundColor: listSurface,
    flexDirection: 'row',
    gap: spacing.md,
    height: row.height,
    paddingLeft: spacing.md,
  },
  sessionListRowSingleLine: {
    height: row.singleLineHeight,
  },
  sessionIconCell: {
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: row.iconTop,
    width: 24,
  },
  sessionIconCellSingleLine: {
    justifyContent: 'center',
    paddingTop: 0,
  },
  projectRingContainer: {
    alignItems: 'center',
    height: 24,
    justifyContent: 'center',
    overflow: 'visible',
    position: 'relative',
    width: 24,
  },
  projectRingPresence: {
    bottom: -2,
    left: -2,
    position: 'absolute',
    right: -2,
    top: -2,
  },
  projectRingBorder: {
    borderRadius: radius.control,
    borderWidth: 1.5,
    flex: 1,
  },
  sessionListContent: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flex: 1,
    justifyContent: 'center',
    minWidth: 0,
    paddingBottom: row.verticalPadding,
    paddingRight: spacing.lg,
    paddingTop: row.verticalPadding,
  },
  sessionListContentNoDivider: {
    borderBottomWidth: 0,
  },
  sessionTitleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: reading.scale(lineHeight.listTitle),
  },
  sessionStatusMark: {
    alignItems: 'center',
    height: 24,
    justifyContent: 'center',
    overflow: 'visible',
    position: 'relative',
    width: 24,
  },
  sessionDraftIndicator: {
    alignItems: 'center',
    bottom: -3,
    height: 12,
    justifyContent: 'center',
    position: 'absolute',
    right: -3,
    width: 12,
  },
  sessionTitleCluster: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minWidth: 0,
  },
  sessionTitle: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: typeScale.subtitle,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.listTitle,
    minWidth: 0,
  },
  sessionTitleFill: {
    flex: 1,
  },
  sessionPreviewRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: reading.scale(lineHeight.bodySmall),
  },
  sessionPreview: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.bodySmall,
    minWidth: 0,
  },
  sessionTrailingIcons: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'flex-end',
    minHeight: reading.scale(lineHeight.bodySmall),
  },
  sessionInlineIcons: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
  },
  sessionTime: {
    color: colors.textTertiary,
    flexShrink: 0,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.body,
  },
  projectRow: {
    alignItems: 'center',
    backgroundColor: listSurface,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 56,
    paddingLeft: spacing.md,
    paddingRight: spacing.lg,
    paddingVertical: spacing.sm,
  },
  projectLabel: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    gap: 6,
    minWidth: 0,
  },
  projectTitle: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.listTitle,
    minWidth: 0,
  },
  projectFolderTitle: {
    flex: 0,
    flexShrink: 1,
  },
  projectCount: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.subtitle,
  },
});
const makeStyles = homeListStyles;
