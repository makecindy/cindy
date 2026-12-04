import { deviceDisplayName } from './deviceName';
import { useMemo, useState } from 'react';
import { Host } from '@expo/ui';
import {
  Button,
  Capsule,
  Circle,
  HStack,
  Image,
  List,
  ProgressView,
  RNHostView,
  Section,
  SwipeActions,
  Text,
  VStack,
  ZStack,
} from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  background,
  buttonStyle,
  contentShape,
  controlSize,
  disabled,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  labelStyle,
  lineLimit,
  listRowBackground,
  listRowInsets,
  listStyle,
  monospacedDigit,
  padding,
  offset,
  refreshable,
  scrollContentBackground,
  shapes,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import {
  buildDeviceManagementSections,
  DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT,
  visibleOfflineDeviceRows,
} from '@/session/deviceManagementSections';
import { useTheme } from '@/theme';
import { iconSize, radius, spacing } from '@/theme/tokens';
import type { DeviceManagementListProps } from './DeviceManagementList.types';
import { deviceConnectionCardInfo, deviceConnectionGlyphColor, deviceSignalBarHeights } from './DeviceConnectionCard';
import { DevicePlatformGlyph } from './DevicePlatformGlyph';

const routeSymbols = {
  direct: 'arrow.up.right',
  relay: 'point.3.connected.trianglepath.dotted',
  deviceLink: 'link',
  offline: 'bolt.slash',
  pending: 'circle.dashed',
} as const;

function DeviceConnectionLabel({ info, batteryLabel }: {
  info: ReturnType<typeof deviceConnectionCardInfo>;
  batteryLabel: string;
}) {
  const { colors, colorBlindFriendly } = useTheme();
  const glyphColor = deviceConnectionGlyphColor(info, colors, colorBlindFriendly);
  const meterColor = info.bars >= 3 ? colors.statusReady : colors.warningFg;
  const platformSymbol = info.platform === 'macos' ? 'apple.logo'
    : info.platform === 'cloud' ? 'cloud'
    : info.platform === 'unknown' ? 'desktopcomputer' : null;
  const secondaryText = foregroundStyle(colors.textSecondary);

  return (
    <HStack spacing={spacing.md} modifiers={[
      frame({ maxWidth: Infinity, minHeight: 44, alignment: 'leading' }),
      padding({ horizontal: spacing.lg, vertical: spacing.md }),
      contentShape(shapes.rectangle()),
    ]}>
      <ZStack alignment="bottomTrailing">
        <ZStack modifiers={[
          frame({ width: 36, height: 36 }),
          background(colors.surfaceChip, shapes.roundedRectangle({ cornerRadius: radius.control })),
        ]}>
          {platformSymbol ? <Image systemName={platformSymbol} size={iconSize.xl} color={glyphColor} /> : (
            // SF Symbols has no Linux or Windows logo. Keep their existing brand vectors in the native tile.
            <RNHostView matchContents>
              <DevicePlatformGlyph platform={info.platform} color={glyphColor} />
            </RNHostView>
          )}
        </ZStack>
        {info.online ? (
          <Circle modifiers={[
            foregroundStyle(colors[info.dotToken]), frame({ width: 6, height: 6 }), padding({ all: 2 }),
            background(colors.surfaceElevated, shapes.circle()), offset({ x: 2, y: 2 }),
          ]} />
        ) : null}
      </ZStack>
      <VStack alignment="leading" spacing={spacing.xs} modifiers={[frame({ maxWidth: Infinity, alignment: 'leading' })]}>
        <Text modifiers={[font({ textStyle: 'callout', weight: 'medium' }), foregroundStyle(colors.textPrimary), lineLimit(2)]}>
          {info.name}
        </Text>
        <Text modifiers={[font({ textStyle: 'caption' }), secondaryText]}>{info.platformLabel} · {info.status}</Text>
        {info.onBattery || info.alert ? (
          <HStack spacing={spacing.sm}>
            {info.onBattery ? (
              <HStack spacing={spacing.xs}>
                <Image systemName="battery.50percent" size={iconSize.xs} color={colors.textTertiary} />
                <Text modifiers={[font({ textStyle: 'caption' }), secondaryText]}>{batteryLabel}</Text>
              </HStack>
            ) : null}
            {info.alert ? (
              <Text modifiers={[font({ textStyle: 'caption', weight: 'medium' }), foregroundStyle(colors.statusAccent)]}
                testID={`deviceManagement.alert.${info.id}`}>
                {info.alert}
              </Text>
            ) : null}
          </HStack>
        ) : null}
        <HStack spacing={spacing.sm}>
          <HStack spacing={spacing.xs} modifiers={[
            padding({ horizontal: spacing.sm, vertical: 2 }), background(colors.surfaceChip, shapes.capsule()),
          ]}>
            <Image systemName={routeSymbols[info.path]} size={iconSize.xs}
              color={info.path === 'direct' ? colors.statusReady : colors.textSecondary} />
            <Text modifiers={[font({ textStyle: 'caption2', weight: 'medium' }), foregroundStyle(colors.textPrimary)]}>
              {info.pathLabel}
            </Text>
          </HStack>
          {info.transport ? <Text modifiers={[font({ textStyle: 'caption2' }), secondaryText]}>{info.transport}</Text> : null}
        </HStack>
      </VStack>
      <VStack alignment="trailing" spacing={spacing.xs}>
        <HStack alignment="bottom" spacing={2}>
          {deviceSignalBarHeights.map((height, index) => (
            <Capsule key={height} modifiers={[
              foregroundStyle(index < info.bars ? meterColor : colors.border), frame({ width: 4, height }),
            ]} />
          ))}
        </HStack>
        <Text modifiers={[font({ textStyle: 'footnote', weight: 'medium' }), foregroundStyle(colors.textPrimary), monospacedDigit()]}>
          {info.latency}
        </Text>
        {info.bars > 0 ? <Text modifiers={[font({ textStyle: 'caption2' }), secondaryText]}>{info.quality}</Text> : null}
      </VStack>
    </HStack>
  );
}

export function DeviceManagementList(props: DeviceManagementListProps) {
  const { rows, busy, onOpen, onRename, onDelete, onRefresh, onRequestPeerUpdate, wolTargets, onRequestWolWake } = props;
  const { mode, colors } = useTheme();
  const { t } = useTranslation();
  const [offlineExpanded, setOfflineExpanded] = useState(false);
  const sections = useMemo(() => buildDeviceManagementSections(rows), [rows]);
  const devices = useMemo(() => rows.map((row) => row.device), [rows]);
  const offlineRows = visibleOfflineDeviceRows(sections.offline, offlineExpanded);
  const secondaryText = foregroundStyle({ type: 'hierarchical', style: 'secondary' });
  const renderRow = (row: DeviceManagementListProps['rows'][number]) => {
    const { device } = row;
    const name = deviceDisplayName(device.deviceId, device.name, devices);
    const info = deviceConnectionCardInfo(t, row, name, props);
    const { updateTarget, updating } = info;
    const wolTarget = !device.online ? wolTargets?.get(device.deviceId) : undefined;
    const wolPhase = wolTarget?.phase ?? 'idle';
    const showWolAction = Boolean(wolTarget?.canWake) || wolPhase !== 'idle';
    const showWolUpgradeHint = !showWolAction && Boolean(wolTarget?.proxyUpdateRequired);
    const trailing = updating ? (
      <HStack
        spacing={spacing.xs}
        alignment="center"
        modifiers={[fixedSize(), frame({ minHeight: 44 })]}
        testID={`deviceManagement.updatingBadge.${device.deviceId}`}
      >
        <ProgressView modifiers={[controlSize('small')]} />
        <Text modifiers={[font({ textStyle: 'caption' }), secondaryText]}>
          {t('devices.management.peerUpdate.updatingShort')}
        </Text>
      </HStack>
    ) : updateTarget ? (
      // 可更新标记本身就是入口:外观是与 Android 同色的小胶囊,热区保持 44pt;点按直接弹出更新确认。
      // 不用系统 bordered 样式:它在列表行里会退化成只有图标,并把胶囊底色撑满整个热区。
      <Button
        onPress={() => onRequestPeerUpdate ? onRequestPeerUpdate(updateTarget) : onOpen(device)}
        modifiers={[
          buttonStyle('plain'),
          disabled(busy),
          accessibilityLabel(t('devices.management.peerUpdate.listBadgeA11y', {
            name,
            version: updateTarget.targetVersion,
          })),
        ]}
        testID={`deviceManagement.updateBadge.${device.deviceId}`}
      >
        <HStack
          modifiers={[
            frame({ minWidth: 44, minHeight: 44 }),
            contentShape(shapes.rectangle()),
          ]}
        >
          <HStack
            spacing={spacing.xs}
            alignment="center"
            modifiers={[
              padding({ horizontal: spacing.sm, vertical: spacing.xs }),
              background(colors.surfaceChip, shapes.capsule()),
              fixedSize(),
            ]}
          >
            <Image systemName="arrow.up.circle.fill" size={iconSize.xs} color={colors.statusReady} />
            <Text
              modifiers={[
                font({ textStyle: 'caption', weight: 'medium' }),
                foregroundStyle(colors.textPrimary),
                monospacedDigit(),
              ]}
            >
              {updateTarget.targetVersion}
            </Text>
          </HStack>
        </HStack>
      </Button>
    ) : showWolAction ? (
      wolPhase !== 'idle' ? (
        <HStack
          spacing={spacing.xs}
          alignment="center"
          modifiers={[fixedSize(), frame({ minHeight: 44 })]}
          testID={`deviceManagement.wolWake.${device.deviceId}`}
        >
          <ProgressView modifiers={[controlSize('small')]} />
          <Text modifiers={[font({ textStyle: 'caption' }), secondaryText]}>
            {wolPhase === 'waking'
              ? t('devices.management.wol.wakingShort')
              : t('devices.management.wol.waitingShort')}
          </Text>
        </HStack>
      ) : (
        <Button
          onPress={() => {
            if (wolTarget) onRequestWolWake?.(device, wolTarget.proxyDeviceIds);
          }}
          modifiers={[
            buttonStyle('plain'),
            disabled(busy),
            accessibilityLabel(t('devices.management.wol.wakeA11y', { name })),
          ]}
          testID={`deviceManagement.wolWake.${device.deviceId}`}
        >
          <HStack
            modifiers={[
              frame({ minWidth: 44, minHeight: 44 }),
              contentShape(shapes.rectangle()),
            ]}
          >
            <HStack
              spacing={spacing.xs}
              alignment="center"
              modifiers={[
                padding({ horizontal: spacing.sm, vertical: spacing.xs }),
                background(colors.surfaceChip, shapes.capsule()),
                fixedSize(),
              ]}
            >
              <Image systemName="power" size={iconSize.xs} color={colors.statusReady} />
              <Text
                modifiers={[
                  font({ textStyle: 'caption', weight: 'medium' }),
                  foregroundStyle(colors.textPrimary),
                ]}
              >
                {t('devices.management.wol.wakeButton')}
              </Text>
            </HStack>
          </HStack>
        </Button>
      )
    ) : showWolUpgradeHint ? (
      <Text
        modifiers={[
          font({ textStyle: 'caption' }),
          secondaryText,
          padding({ bottom: spacing.sm }),
        ]}
        testID={`deviceManagement.wolUpgradeHint.${device.deviceId}`}
      >
        {t('devices.management.wol.proxyUpdateRequired')}
      </Text>
    ) : null;

    return (
      <SwipeActions key={device.deviceId} modifiers={[
        listRowBackground(colors.surfaceElevated),
        listRowInsets({ top: 0, leading: 0, bottom: 0, trailing: 0 }),
      ]}>
        <VStack alignment="trailing" spacing={0}>
          <Button
            onPress={() => onOpen(device)}
            testID={`deviceManagement.open.${device.deviceId}`}
            modifiers={[
              buttonStyle('plain'), accessibilityLabel(info.label),
            ]}
          >
            <DeviceConnectionLabel info={info} batteryLabel={t('devices.management.liveStatus.onBatteryShort')} />
          </Button>
          {trailing ? <HStack modifiers={[padding({ horizontal: spacing.lg })]}>{trailing}</HStack> : null}
        </VStack>
        <SwipeActions.Actions edge="leading" allowsFullSwipe={false}>
          <Button
            label={t('devices.list.menu.renameDevice')}
            systemImage="pencil"
            onPress={() => onRename(device)}
            modifiers={[disabled(busy), labelStyle('iconOnly')]}
            testID={`deviceManagement.rename.${device.deviceId}`}
          />
        </SwipeActions.Actions>
        <SwipeActions.Actions edge="trailing" allowsFullSwipe={false}>
          <Button
            label={t('devices.common.delete')}
            systemImage="trash"
            onPress={() => onDelete(device)}
            modifiers={[
              disabled(busy),
              tint(colors.destructive),
              labelStyle('iconOnly'),
            ]}
            testID={`deviceManagement.delete.${device.deviceId}`}
          />
        </SwipeActions.Actions>
      </SwipeActions>
    );
  };
  return (
    <Host
      style={{ flex: 1, backgroundColor: colors.surface }}
      colorScheme={mode}
    >
      <List
        modifiers={[listStyle('insetGrouped'), scrollContentBackground('hidden'), refreshable(onRefresh)]}
        testID="deviceManagement.list"
      >
        {sections.online.length > 0 ? (
          <Section title={t('devices.management.availableSection')}>
            {sections.online.map(renderRow)}
          </Section>
        ) : null}
        {sections.offline.length > 0 ? (
          <Section title={t('devices.management.offlineSection')}>
            {offlineRows.map(renderRow)}
            {sections.offline.length > DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT ? (
              <Button
                label={offlineExpanded
                  ? t('devices.management.showFewerOffline')
                  : t('devices.management.showAllOffline', { count: sections.offline.length })}
                onPress={() => setOfflineExpanded((value) => !value)}
                modifiers={[tint(colors.textPrimary), listRowBackground(colors.surfaceElevated)]}
                testID="deviceManagement.toggleOffline"
              />
            ) : null}
          </Section>
        ) : null}
      </List>
    </Host>
  );
}
