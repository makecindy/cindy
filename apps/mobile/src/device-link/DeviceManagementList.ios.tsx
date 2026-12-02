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
  listStyle,
  monospacedDigit,
  padding,
  refreshable,
  scrollContentBackground,
  shapes,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { Cloud, Laptop, Monitor, Server } from 'lucide-react-native';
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
  resolveLiveDeviceBusy,
} from './machineStatusPresentation';
import { canProbeMobilePeerUpdate } from './peerAppUpdateStore';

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
 * 行主体与「更新」胶囊是同一行里的两个独立原生 Button(都非默认样式),
 * 点胶囊只发起更新确认,不会同时打开详情。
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
  onRequestPeerUpdate,
  peerUpdateSubmittingDeviceId,
}: DeviceManagementListProps) {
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
    // 缓存只对当前在线且可控的行生效:离线、远控关闭或访问已撤销时保留原状态文案,也不给更新入口。
    const liveEligible = device.online && row.canOpen;
    const statusEntry = liveEligible ? liveStatuses?.get(device.deviceId) : undefined;
    const liveStatus = statusEntry?.kind === 'ready' ? statusEntry.status : null;
    const liveHeadline = liveStatus ? formatDeviceListLiveHeadline(liveStatus, t) : null;
    const highLoadAlert = liveStatus ? formatDeviceListHighLoadAlert(liveStatus, t) : null;
    const isLiveBusy = resolveLiveDeviceBusy(liveStatus, row.state === 'busy');
    const dotColor = !row.canOpen
      ? colors.borderStrong
      : isLiveBusy
        ? colors.statusAccent
        : colors.statusReady;
    const statusLine = liveHeadline ?? deviceManagementStatusText(row);
    const onBattery = liveStatus?.onBattery === true;
    // 更新入口与探测用同一资格判断:远控关闭、开发版等不可更新的设备不显示缓存的版本胶囊。
    const updateEntry = canProbeMobilePeerUpdate(device, row.canOpen) ? peerUpdates?.get(device.deviceId) : undefined;
    const updating = updateEntry?.kind === 'updating' || peerUpdateSubmittingDeviceId === device.deviceId;

    const trailing = updating ? (
      <HStack
        spacing={spacing.xs}
        alignment="center"
        modifiers={[fixedSize()]}
        testID={`deviceManagement.updatingBadge.${device.deviceId}`}
      >
        <ProgressView modifiers={[controlSize('small')]} />
        <Text modifiers={[font({ textStyle: 'caption' }), secondaryText]}>
          {t('devices.management.peerUpdate.updatingShort')}
        </Text>
      </HStack>
    ) : updateEntry?.kind === 'available' ? (
      // 可更新标记本身就是入口:外观是与 Android 同色的小胶囊,热区保持 44pt;点按直接弹出更新确认。
      // 不用系统 bordered 样式:它在列表行里会退化成只有图标,并把胶囊底色撑满整个热区。
      <Button
        onPress={() => {
          if (onRequestPeerUpdate) {
            onRequestPeerUpdate({
              deviceId: device.deviceId,
              deviceName: name,
              currentVersion: updateEntry.currentVersion,
              targetVersion: updateEntry.targetVersion,
              busy: updateEntry.busy || isLiveBusy,
              platform: updateEntry.platform ?? device.platform ?? undefined,
            });
          } else {
            onOpen(device);
          }
        }}
        modifiers={[
          buttonStyle('plain'),
          disabled(busy),
          accessibilityLabel(t('devices.management.peerUpdate.listBadgeA11y', {
            name,
            version: updateEntry.targetVersion,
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
              {updateEntry.targetVersion}
            </Text>
          </HStack>
        </HStack>
      </Button>
    ) : null;

    return (
      <SwipeActions key={device.deviceId} modifiers={[listRowBackground(colors.surfaceElevated)]}>
        <HStack spacing={spacing.md} alignment="center">
          <Button
            onPress={() => onOpen(device)}
            modifiers={[
              buttonStyle('plain'),
              accessibilityLabel([
                t('devices.management.openDevice', { name }),
                statusLine,
                onBattery ? t('devices.management.liveStatus.onBattery') : undefined,
                highLoadAlert || undefined,
              ].filter(Boolean).join(', ')),
            ]}
            testID={`deviceManagement.open.${device.deviceId}`}
          >
            <HStack
              spacing={spacing.md}
              alignment="center"
              modifiers={[
                frame({ maxWidth: Infinity, minHeight: 44, alignment: 'leading' }),
                contentShape(shapes.rectangle()),
              ]}
            >
              <RNHostView matchContents>
                <DeviceGlyph
                  deviceId={device.deviceId}
                  modelLabel={device.deviceInfo?.modelLabel}
                  name={name}
                  platform={device.platform}
                  color={row.canOpen ? colors.textPrimary : colors.textSecondary}
                />
              </RNHostView>
              <VStack alignment="leading" spacing={2}>
                <Text
                  modifiers={[
                    font({ textStyle: 'body', weight: 'medium' }),
                    foregroundStyle({ type: 'hierarchical', style: 'primary' }),
                    lineLimit(1),
                  ]}
                >
                  {name}
                </Text>
                <HStack spacing={spacing.xs} alignment="center">
                  {/* 状态点:运行中用橙、可控就绪用品牌 teal,其余(离线 / 未开远控 / 已撤销)用 borderStrong。 */}
                  <Circle
                    modifiers={[
                      frame({ width: 6, height: 6 }),
                      foregroundStyle(dotColor),
                    ]}
                  />
                  <Text modifiers={[font({ textStyle: 'caption' }), secondaryText, lineLimit(1)]}>
                    {statusLine}
                  </Text>
                  {onBattery ? (
                    <Image
                      systemName="battery.50percent"
                      size={iconSize.xs}
                      color={colors.textTertiary}
                    />
                  ) : null}
                  {highLoadAlert ? (
                    <Text
                      modifiers={[
                        font({ textStyle: 'caption', weight: 'medium' }),
                        foregroundStyle(colors.statusAccent),
                        lineLimit(1),
                      ]}
                      testID={`deviceManagement.alert.${device.deviceId}`}
                    >
                      {`· ${highLoadAlert}`}
                    </Text>
                  ) : null}
                </HStack>
              </VStack>
              <Spacer />
            </HStack>
          </Button>
          {trailing}
        </HStack>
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
