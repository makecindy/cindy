import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, Image, StyleSheet, View } from 'react-native';
import { Archive, UsersRound, RadioTower, Pencil, Puzzle } from 'lucide-react-native';
import { MobileVendorIcon } from '@/components/MobileVendorIcon';
import { useLoopingAnimation } from '@/hooks/useLoopingAnimation';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { spacing, typeScale, lineHeight, fontWeight, iconSize, iconStroke } from '@/theme/tokens';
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
const HOME_SESSION_ROW_HEIGHT = 78;
const HOME_SESSION_SINGLE_LINE_ROW_HEIGHT = 60;
/**
 * 任务行长按唤起选项的时长(ms)。首页、设备页任务列表都经 HomeSessionRow 消费,
 * 新增任务行长按入口一律引用这里,不要回落到 RN Pressable 默认 500ms。
 */
export const SESSION_ROW_LONG_PRESS_MS = 400;
/** Shared by the full home list and its persistent, narrow task pane. */
export function SessionStatusMark({
  identityIcon,
  hideIdentity = false,
  singleLine = false,
  item,
  running,
  showDraftIndicator,
}: {
  identityIcon?: ReactNode;
  hideIdentity?: boolean;
  singleLine?: boolean;
  item: RemoteSessionListItem;
  running: boolean;
  showDraftIndicator: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const archived = item.session.status === 'archived';
  const orcaLead = item.session.orcaRole === 'lead';
  const attached = readBooleanField(item.session, 'attached') || readBooleanField(item.session, 'deviceLinkAttached');
  // 用户拍板 2026-07-20(对齐桌面):running 一律 Thinking Orange(statusAccent)。
  const glyphColor = running ? colors.statusAccent : colors.textTertiary;
  // 插件引擎任务：用引擎插件的图标(读到过那台电脑的引擎列表时)，否则通用引擎标识。
  const { t } = useTranslation();
  const pluginEngineTask = isPluginEngineSessionKind(item.session.agentKind);
  const pluginEngine = usePluginEngineFor(
    pluginEngineTask ? item.session.deviceLinkDeviceId : null,
    // 列表行的共享类型只声明展示字段；任务行实际是完整的 RemoteSession。
    pluginEngineTask ? (item.session as { providerId?: string | null }).providerId : null,
    pluginEngineTask ? item.session.agentDeviceId : null,
  );
  const page = item.session.source === 'plugin-page';
  if (!page && hideIdentity && !identityIcon && !archived && !orcaLead && !attached && !showDraftIndicator) return null;
  return (
    <View style={[styles.sessionIconCell, singleLine && styles.sessionIconCellSingleLine]}>
      <View style={styles.sessionStatusMark}>
        {page ? <PluginSessionMark item={item} color={glyphColor} /> : identityIcon ?? (archived ? (
          <Archive color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
        ) : orcaLead ? (
          // 与桌面 SessionStatusIcon /「+」菜单协同项同款 UsersRound，不再用旧 Puzzle。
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
            // Claude 星标 logo 视觉重量偏小,+1px 光学补偿对齐 Codex 标(刻意非阶梯值)。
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
            // Agent 在被控电脑之外的另一台电脑运行(远程供应商):与桌面侧栏同一个波纹标识。
            remote={sessionAgentRunsOnOtherComputer(item.session)}
          />
        ))}
        {!archived && showDraftIndicator ? (
          <View style={styles.sessionDraftIndicator}>
            {/* 9px:Pencil 微徽标,徽标容器几何依赖(designTokenDiscipline ALLOWLIST 登记豁免)。 */}
            <Pencil color={colors.textSecondary} size={9} strokeWidth={iconStroke.medium} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

/**
 * 运行中呼吸:常驻循环的状态信号,不是交互过渡,不套 motionDuration 交互档位。
 * 与 MobileVendorIcon 的 RUNNING_BREATH_* 同值,两处行内标志呼吸节奏保持一致;
 * 减弱动态效果(含首帧未知)下静止在全不透明。
 */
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

export const homeListStyles = (colors: ThemeColors, listSurface: string = colors.surface) => StyleSheet.create({
  sessionListRow: {
    alignItems: 'stretch',
    backgroundColor: listSurface,
    flexDirection: 'row',
    gap: spacing.md,
    height: HOME_SESSION_ROW_HEIGHT,
    paddingLeft: spacing.md,
  },
  sessionListRowSingleLine: {
    height: HOME_SESSION_SINGLE_LINE_ROW_HEIGHT,
  },
  sessionIconCell: {
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: 22,
    width: 24,
  },
  sessionIconCellSingleLine: {
    justifyContent: 'center',
    paddingTop: 0,
  },
  sessionListContent: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flex: 1,
    justifyContent: 'center',
    minWidth: 0,
    paddingBottom: spacing.sm,
    paddingRight: spacing.lg,
    paddingTop: spacing.sm,
  },
  sessionListContentNoDivider: {
    // 紧邻块(项目组 / 自动化组)边界的行不画自己的缩进线:块的全宽 border 已经是这根线,
    // 两根 hairline 相邻会叠成一根明显更粗的线(即「项目组上边线偏粗」的根因)。
    borderBottomWidth: 0,
  },
  sessionTitleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    height: 30,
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
  // 标题与标签色球一组占满行内剩余宽度:标题只取自身文字宽度、过长截断,
  // 色球紧跟标题(与桌面侧栏一致),来源与时间仍靠右。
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
  sessionPreviewRow: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.sm,
    height: lineHeight.subtitle,
  },
  sessionPreview: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.subtitle,
    minWidth: 0,
  },
  sessionTrailingIcons: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'flex-end',
    minHeight: lineHeight.subtitle,
    paddingTop: 3,
  },
  /** 文字形态(单行)下并到标题行尾的定时 / 置顶标记。 */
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
    gap: 6, // Desktop ProjectNode name / remote icon / machine label gap-1.5.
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
