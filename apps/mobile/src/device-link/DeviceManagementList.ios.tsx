import { deviceDisplayName } from './deviceName';
import { useMemo, useState } from 'react';
import { Host, ListItem } from '@expo/ui';
import { Button, Circle, HStack, List, Section, SwipeActions, Text } from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  disabled,
  font,
  foregroundStyle,
  frame,
  labelStyle,
  listRowBackground,
  listStyle,
  refreshable,
  scrollContentBackground,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { ArrowUpCircle, Cloud, Laptop, Monitor, Server } from 'lucide-react-native';
import {
  buildDeviceManagementSections,
  DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT,
  deviceManagementStatusText,
  visibleOfflineDeviceRows,
} from '@/session/deviceManagementSections';
import { useTheme } from '@/theme';
import { iconSize, iconStroke, spacing } from '@/theme/tokens';
import type { DeviceManagementListProps } from './DeviceManagementList.types';
import {
  formatDeviceListHighLoadAlert,
  formatDeviceListLiveHeadline,
} from './machineStatusPresentation';

function DeviceGlyph({
  deviceId,
  name,
  platform,
  modelLabel,
  color,
}: {
  deviceId: string;
  name: string;
  platform?: string | null;
  modelLabel?: string | null;
  color: string;
}) {
  if (deviceId.startsWith('cloud-device-')) {
    return <Cloud size={iconSize.md} strokeWidth={iconStroke.regular} color={color} />;
  }
  const p = platform?.toLowerCase() ?? '';
  const hint = `${modelLabel ?? ''} ${name}`.toLowerCase();
  if (p === 'linux') {
    return <Server size={iconSize.md} strokeWidth={iconStroke.regular} color={color} />;
  }
  if (
    p === 'darwin'
    && (hint.includes('macbook') || hint.includes('air') || hint.includes('book'))
    && !hint.includes('studio')
    && !hint.includes('mini')
    && !hint.includes('imac')
  ) {
    return <Laptop size={iconSize.md} strokeWidth={iconStroke.regular} color={color} />;
  }
  return <Monitor size={iconSize.md} strokeWidth={iconStroke.regular} color={color} />;
}

/**
 * 设备管理列表(iOS):系统分组列表(insetGrouped),与设置页同样的分组卡片观感。
 * 在线 / 可控的设备在前,默认仅显示闲忙/任务状态与更新标记,高负载(CPU/内存 ≥ 85% 或磁盘 ≥ 90%)时
 * 浮出异常提示;离线设备单独成组,默认只露出最近在线的几台。
 * 右滑重命名、左滑删除;下拉刷新走系统 refreshable。
 */
export function DeviceManagementList({
  rows,
  busy,
  onOpen,
  onRename,
  onDelete,
  onRefresh,
  liveStatuses,
  peerUpdates,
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
    const statusEntry = liveStatuses?.get(device.deviceId);
    const liveStatus = statusEntry?.kind === 'ready' ? statusEntry.status : null;
    const liveHeadline = liveStatus ? formatDeviceListLiveHeadline(liveStatus, t) : null;
    const highLoadAlert = liveStatus ? formatDeviceListHighLoadAlert(liveStatus, t) : null;
    const isLiveBusy = liveStatus ? (liveStatus.runningTasks ?? 0) > 0 : row.state === 'busy';
    const dotColor = !row.canOpen
      ? colors.borderStrong
      : isLiveBusy
        ? colors.statusAccent
        : colors.statusReady;
    const statusLine = liveHeadline ?? deviceManagementStatusText(row);
    const updateEntry = peerUpdates?.get(device.deviceId);

    const trailing = updateEntry?.kind === 'available' ? (
      <HStack spacing={spacing.xs} alignment="center">
        <ArrowUpCircle
          size={iconSize.xs}
          strokeWidth={iconStroke.regular}
          color={colors.statusReady}
        />
        <Text
          modifiers={[
            font({ textStyle: 'caption', weight: 'medium' }),
            foregroundStyle({ type: 'hierarchical', style: 'secondary' }),
          ]}
        >
          {updateEntry.targetVersion}
        </Text>
      </HStack>
    ) : updateEntry?.kind === 'updating' ? (
      <Text
        modifiers={[
          font({ textStyle: 'caption', weight: 'medium' }),
          foregroundStyle({ type: 'hierarchical', style: 'secondary' }),
        ]}
      >
        {t('devices.management.peerUpdate.updatingShort')}
      </Text>
    ) : undefined;

    return (
      <SwipeActions key={device.deviceId} modifiers={[listRowBackground(colors.surfaceElevated)]}>
        <ListItem
          modifiers={[accessibilityLabel([
            t('devices.management.openDevice', { name }),
            statusLine,
            highLoadAlert || undefined,
          ].filter(Boolean).join(', '))]}
          onPress={() => onOpen(device)}
          leading={
            <DeviceGlyph
              deviceId={device.deviceId}
              modelLabel={device.deviceInfo?.modelLabel}
              name={name}
              platform={device.platform}
              color={row.canOpen ? colors.textPrimary : colors.textSecondary}
            />
          }
          trailing={trailing}
          supportingText={
            <HStack spacing={spacing.xs} alignment="center">
              {/* 状态点:运行中用橙、可控就绪用品牌 teal,其余(离线 / 未开远控 / 已撤销)用 borderStrong。 */}
              <Circle
                modifiers={[
                  frame({ width: 6, height: 6 }),
                  foregroundStyle(dotColor),
                ]}
              />
              <Text
                modifiers={[
                  font({ textStyle: 'caption' }),
                  foregroundStyle({
                    type: 'hierarchical',
                    style: 'secondary',
                  }),
                ]}
              >
                {statusLine}
              </Text>
              {highLoadAlert ? (
                <Text
                  modifiers={[
                    font({ textStyle: 'caption', weight: 'medium' }),
                    foregroundStyle(colors.statusAccent),
                  ]}
                >
                  {`· ${highLoadAlert}`}
                </Text>
              ) : null}
            </HStack>
          }
          testID={`deviceManagement.open.${device.deviceId}`}
        >
          <Text
            modifiers={[
              font({ textStyle: 'body', weight: 'medium' }),
              foregroundStyle({ type: 'hierarchical', style: 'primary' }),
            ]}
          >
            {name}
          </Text>
        </ListItem>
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
