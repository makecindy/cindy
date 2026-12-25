import { deviceDisplayName } from './deviceName';
import { useMemo, useState } from 'react';
import { Host } from '@expo/ui';
import {
  Button,
  Circle,
  HStack,
  Image,
  List,
  ProgressView,
  RNHostView,
  Section,
  Spacer,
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
import { deviceConnectionCardInfo, deviceConnectionGlyphColor } from './DeviceConnectionCard';
import { MobileDeviceIcon } from './MobileDeviceIcon';

function DeviceCompactRowLabel({ info, showChevron }: {
  info: ReturnType<typeof deviceConnectionCardInfo>;
  showChevron: boolean;
}) {
  const { colors, colorBlindFriendly } = useTheme();
  const glyphColor = deviceConnectionGlyphColor(info, colors, colorBlindFriendly);
  const secondaryText = foregroundStyle(colors.textSecondary);

  return (
    <HStack spacing={spacing.md} alignment="center" modifiers={[
      frame({ maxWidth: Infinity, minHeight: 44, alignment: 'leading' }),
      contentShape(shapes.rectangle()),
    ]}>
      <ZStack alignment="bottomTrailing">
        <ZStack modifiers={[
          frame({ width: 36, height: 36 }),
          background(colors.surfaceChip, shapes.roundedRectangle({ cornerRadius: radius.control })),
        ]}>
          <RNHostView matchContents>
            <MobileDeviceIcon
              deviceId={info.id}
              platform={info.devicePlatformRaw}
              modelLabel={info.modelLabel}
              osVersion={info.osVersion}
              name={info.name}
              app={info.app}
              size={iconSize.xl}
              color={glyphColor}
            />
          </RNHostView>
        </ZStack>
        {info.online ? (
          <Circle modifiers={[
            foregroundStyle(colors[info.dotToken]), frame({ width: 6, height: 6 }), padding({ all: 2 }),
            background(colors.surfaceElevated, shapes.circle()), offset({ x: 2, y: 2 }),
          ]} />
        ) : null}
      </ZStack>
      <VStack alignment="leading" spacing={2} modifiers={[frame({ maxWidth: Infinity, alignment: 'leading' })]}>
        <Text modifiers={[font({ textStyle: 'body', weight: 'medium' }), foregroundStyle(colors.textPrimary), lineLimit(1)]}>
          {info.name}
        </Text>
        <Text modifiers={[font({ textStyle: 'footnote' }), secondaryText, lineLimit(1)]}>
          {info.compactSummary}
        </Text>
      </VStack>
      <Spacer />
      {showChevron ? (
        <Image systemName="chevron.right" size={iconSize.xs} color={colors.textTertiary} />
      ) : null}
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
            <Image systemName="arrow.up.circle.fill" size={iconSize.xs} color={colors.textPrimary} />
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
              <Image systemName="power" size={iconSize.xs} color={colors.textPrimary} />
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
    ) : null;

    return (
      <SwipeActions key={device.deviceId} modifiers={[
        listRowBackground(colors.surfaceElevated),
        listRowInsets({ top: 0, leading: 0, bottom: 0, trailing: 0 }),
      ]}>
        <VStack alignment="leading" spacing={0}>
          <HStack
            alignment="center"
            spacing={spacing.sm}
            modifiers={[
              frame({ maxWidth: Infinity, minHeight: 56 }),
              padding({ horizontal: spacing.lg, vertical: spacing.sm }),
            ]}
          >
            <Button
              onPress={() => onOpen(device)}
              testID={`deviceManagement.open.${device.deviceId}`}
              modifiers={[
                buttonStyle('plain'),
                frame({ maxWidth: Infinity, alignment: 'leading' }),
                accessibilityLabel(info.label),
              ]}
            >
              <DeviceCompactRowLabel info={info} showChevron={!trailing} />
            </Button>
            {trailing}
          </HStack>
          {showWolUpgradeHint ? (
            <Text
              modifiers={[
                font({ textStyle: 'caption' }),
                secondaryText,
                padding({ horizontal: spacing.lg, bottom: spacing.sm }),
              ]}
              testID={`deviceManagement.wolUpgradeHint.${device.deviceId}`}
            >
              {t('devices.management.wol.feedback.proxyUpdateRequired')}
            </Text>
          ) : null}
        </VStack>
        <SwipeActions.Actions edge="leading" allowsFullSwipe={!busy}>
          <Button
            label={t('devices.list.menu.renameDevice')}
            systemImage="pencil"
            onPress={() => onRename(device)}
            modifiers={[disabled(busy), labelStyle('iconOnly')]}
            testID={`deviceManagement.rename.${device.deviceId}`}
          />
        </SwipeActions.Actions>
        <SwipeActions.Actions edge="trailing" allowsFullSwipe={!busy}>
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
