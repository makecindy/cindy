import { deviceDisplayName } from './deviceName';
import { useMemo, useState } from 'react';
import { Host } from '@expo/ui';
import { Button, List, RNHostView, Section, SwipeActions } from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  buttonStyle,
  contentShape,
  shapes,
  disabled,
  labelStyle,
  listRowBackground,
  listRowInsets,
  listStyle,
  refreshable,
  scrollContentBackground,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import {
  buildDeviceManagementSections,
  DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT,
  visibleOfflineDeviceRows,
} from '@/session/deviceManagementSections';
import { useTheme } from '@/theme';
import { DeviceConnectionCard, deviceConnectionCardInfo } from './DeviceConnectionCard';
import type { DeviceManagementListProps } from './DeviceManagementList.types';

/**
 * 设备管理列表(iOS):系统分组列表(insetGrouped),与设置页同样的分组卡片观感。
 * 在线 / 可控的设备在前;离线设备单独成组,默认只露出最近在线的几台。
 * 右滑重命名、左滑删除;下拉刷新走系统 refreshable。
 */
export function DeviceManagementList({
  rows,
  connections,
  busy,
  onOpen,
  onRename,
  onDelete,
  onRefresh,
}: DeviceManagementListProps) {
  const { mode, colors } = useTheme();
  const { t } = useTranslation();
  const [offlineExpanded, setOfflineExpanded] = useState(false);
  const sections = useMemo(() => buildDeviceManagementSections(rows), [rows]);
  const devices = useMemo(() => rows.map((row) => row.device), [rows]);
  const offlineRows = visibleOfflineDeviceRows(sections.offline, offlineExpanded);
  const renderRow = (row: DeviceManagementListProps['rows'][number]) => {
    const { device } = row;
    const name = deviceDisplayName(device.deviceId, device.name, devices);
    const info = deviceConnectionCardInfo(t, row, name, connections?.get(device.deviceId));
    return (
      <SwipeActions key={device.deviceId} modifiers={[
        listRowBackground(colors.surfaceElevated),
        listRowInsets({ top: 0, leading: 0, bottom: 0, trailing: 0 }),
      ]}>
        <Button
          onPress={() => onOpen(device)}
          testID={`deviceManagement.open.${device.deviceId}`}
          modifiers={[buttonStyle('plain'), contentShape(shapes.rectangle()), accessibilityLabel(info.label)]}
        >
          <RNHostView matchContents={{ vertical: true }}>
            <DeviceConnectionCard info={info} />
          </RNHostView>
        </Button>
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
