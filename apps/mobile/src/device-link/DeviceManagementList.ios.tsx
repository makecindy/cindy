import { deviceDisplayName } from './deviceName';
import { useMemo, useState } from 'react';
import { Host } from '@expo/ui';
import {
  Button,
  HStack,
  Image,
  List,
  ProgressView,
  RNHostView,
  Section,
  SwipeActions,
  Text,
  VStack,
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
  listRowBackground,
  listRowInsets,
  listStyle,
  monospacedDigit,
  padding,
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
import { iconSize, spacing } from '@/theme/tokens';
import type { DeviceManagementListProps } from './DeviceManagementList.types';
import { DeviceConnectionCard, deviceConnectionCardInfo } from './DeviceConnectionCard';

export function DeviceManagementList(props: DeviceManagementListProps) {
  const { rows, busy, onOpen, onRename, onDelete, onRefresh, onRequestPeerUpdate } = props;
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
              buttonStyle('plain'), frame({ maxWidth: Infinity, alignment: 'leading' }),
              contentShape(shapes.rectangle()), accessibilityLabel(info.label),
            ]}
          >
            <RNHostView matchContents={{ vertical: true }}>
              <DeviceConnectionCard info={info} />
            </RNHostView>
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
