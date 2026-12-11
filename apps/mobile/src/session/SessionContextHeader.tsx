import { StyleSheet, View } from 'react-native';
import { CornerDownRight, MessageSquare, Timer, User } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import { Text } from '@/components/AppText';
import { LinkedMobileDeviceIcon } from '@/device-link/MobileDeviceIcon';
import { deviceDisplayName, mergeDeviceNameSources } from '@/device-link/deviceName';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, radius, spacing, textStyles } from '@/theme/tokens';
import { ProjectPickerIcon } from './ProjectPickerIcon';
import { isPluginEngineSessionKind, usePluginEngineFor } from './pluginEngines';
import { useRemoteProjectAliases } from './remoteProjectAliases';
import { useRemoteDeviceDirectory, useRemoteDeviceIdentity, useRemoteSessions } from './remoteSessionStore';
import { TaskTagLabels } from './TaskTags';
import { buildSessionContextHeaderModel } from './SessionContextHeaderModel';
import type { RemoteSession } from './types';

export function SessionContextHeader({
  session,
  compact = false,
}: {
  session: RemoteSession;
  compact?: boolean;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const sessions = useRemoteSessions();
  const directorySnapshot = useRemoteDeviceDirectory();
  const identityDevices = useRemoteDeviceIdentity();
  const current =
    sessions.find(
      (item) =>
        item.id === session.id
        && (item.canonicalDeviceId ?? item.deviceLinkDeviceId)
          === (session.canonicalDeviceId ?? session.deviceLinkDeviceId),
    ) ?? session;
  const deviceId = current.canonicalDeviceId ?? current.deviceLinkDeviceId ?? null;
  const knownDevices = mergeDeviceNameSources(
    directorySnapshot?.devices,
    identityDevices,
    deviceId && current.deviceLinkDeviceName ? [{ deviceId, name: current.deviceLinkDeviceName }] : null,
  );
  const aliasesByDevice = useRemoteProjectAliases();

  const pluginEngineTask = isPluginEngineSessionKind(current.agentKind);
  const pluginEngine = usePluginEngineFor(
    pluginEngineTask ? current.deviceLinkDeviceId : null,
    pluginEngineTask ? current.providerId : null,
    pluginEngineTask ? current.agentDeviceId : null,
  );

  const model = buildSessionContextHeaderModel({
    session: current,
    unnamedTitle: t('session.menu.unnamedTitle'),
    deviceName: deviceId ? deviceDisplayName(deviceId, undefined, knownDevices) : null,
    projectAliases: aliasesByDevice,
    harnessLabels: {
      cc: t('devices.list.menu.filterVendor.cc'),
      codex: t('devices.list.menu.filterVendor.codex'),
      pi: t('devices.list.menu.filterVendor.pi'),
      acp: t('devices.list.menu.filterVendor.acp'),
    },
    pluginEngineName: pluginEngine ? pluginEngineHarnessName(pluginEngine) : null,
  });

  const sourceLine = [model.projectName, model.harnessLabel]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
  const usageText = [model.tokensText, model.costText]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
  const hasFacts = Boolean(
    (model.deviceId && model.deviceName)
    || usageText
    || model.isAutomation
    || model.teammateName
    || model.createdByTitle,
  );
  const factIcon = {
    size: iconSize.xs,
    strokeWidth: iconStroke.regular,
    color: colors.textTertiary,
  } as const;

  return (
    <View
      style={[styles.container, compact && styles.containerCompact]}
      testID="home.sessionActions.contextHeader"
    >
      {model.projectDir && model.deviceId ? (
        <ProjectPickerIcon
          deviceId={model.deviceId}
          workingDir={model.projectDir}
          title={model.projectName ?? undefined}
          remoteHostId={current.remoteHostId}
          size={CONTEXT_TILE_SIZE}
        />
      ) : model.isDialogue ? (
        <View style={styles.glyphTile}>
          <MessageSquare
            size={iconSize.xl}
            strokeWidth={iconStroke.thin}
            color={colors.textSecondary}
          />
        </View>
      ) : null}

      <View style={styles.body}>
        <View style={styles.heading}>
          <Text
            accessibilityRole="header"
            numberOfLines={2}
            style={styles.title}
          >
            {model.title}
          </Text>
          {sourceLine ? (
            <Text numberOfLines={1} style={styles.source}>
              {sourceLine}
            </Text>
          ) : null}
        </View>

        {hasFacts ? (
          <View style={styles.facts}>
            {model.deviceId && model.deviceName ? (
              <View style={styles.fact}>
                <LinkedMobileDeviceIcon
                  deviceId={model.deviceId}
                  name={model.deviceName}
                  size={iconSize.xs}
                  color={colors.textTertiary}
                />
                <Text numberOfLines={1} style={styles.factText}>
                  {model.deviceName}
                </Text>
              </View>
            ) : null}
            {usageText ? (
              <View style={styles.fact}>
                <Text numberOfLines={1} style={[styles.factText, styles.factNumeric]}>
                  {usageText}
                </Text>
              </View>
            ) : null}
            {model.isAutomation ? (
              <View style={styles.fact}>
                <Timer {...factIcon} />
                <Text numberOfLines={1} style={styles.factText}>
                  {t('devices.list.menu.automationFolder')}
                </Text>
              </View>
            ) : null}
            {model.teammateName ? (
              <View style={styles.fact}>
                <User {...factIcon} />
                <Text numberOfLines={1} style={styles.factText}>
                  {model.teammateName}
                </Text>
              </View>
            ) : null}
            {model.createdByTitle ? (
              <View style={styles.fact}>
                <CornerDownRight {...factIcon} />
                <Text numberOfLines={1} style={styles.factText}>
                  {model.createdByTitle}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {!!current.tags?.length && (
          <View style={styles.tagsRow}>
            <TaskTagLabels tags={current.tags} />
          </View>
        )}
      </View>
    </View>
  );
}

const CONTEXT_TILE_SIZE = iconSize.hero;

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      alignItems: 'flex-start',
      flexDirection: 'row',
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.lg,
      paddingBottom: spacing.md,
    },
    containerCompact: {
      paddingHorizontal: 0,
      paddingTop: spacing.sm,
      paddingBottom: spacing.xs,
    },
    glyphTile: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.container,
      height: CONTEXT_TILE_SIZE,
      justifyContent: 'center',
      width: CONTEXT_TILE_SIZE,
    },
    body: {
      flex: 1,
      gap: spacing.sm,
      minWidth: 0,
    },
    heading: {
      gap: 2,
      justifyContent: 'center',
      minHeight: CONTEXT_TILE_SIZE,
    },
    title: {
      ...textStyles.body,
      color: colors.textPrimary,
      fontWeight: fontWeight.semibold,
    },
    source: {
      ...textStyles.footnote,
      color: colors.textSecondary,
      fontWeight: fontWeight.regular,
    },
    facts: {
      alignItems: 'center',
      columnGap: spacing.md,
      flexDirection: 'row',
      flexWrap: 'wrap',
      rowGap: spacing.xs,
    },
    fact: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
      maxWidth: '100%',
    },
    factText: {
      ...textStyles.caption,
      color: colors.textTertiary,
      flexShrink: 1,
      fontWeight: fontWeight.regular,
    },
    factNumeric: {
      fontVariant: ['tabular-nums'],
    },
    tagsRow: {
      alignItems: 'center',
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
  });
