import {
  Button,
  HStack,
  Host,
  Image,
  LabeledContent,
  List,
  ProgressView,
  RNHostView,
  Section,
  Spacer,
  Text,
  VStack,
} from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  buttonBorderShape,
  buttonStyle,
  contentShape,
  controlSize,
  disabled,
  fixedSize,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  listRowBackground,
  listRowInsets,
  listSectionSpacing,
  listStyle,
  monospacedDigit,
  refreshable,
  scrollContentBackground,
  shapes,
  textSelection,
  tint,
  truncationMode,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { ComposerNativeRow } from '@/session/ComposerNativeRow';
import { useTheme } from '@/theme';
import { iconSize, spacing } from '@/theme/tokens';
import type { DeviceInformationNativeListProps } from './DeviceInformationNativeList.types';
import type { PeerUpdateEntry } from './peerAppUpdateStore';

/**
 * 设备详情(iOS):系统 insetGrouped 分组列表,与设备管理列表、设置页同一套原生观感。
 * 原生负责分组、行、按钮、下拉刷新与读屏;设备图标与 CPU / 内存 / 磁盘的仪表卡片是业务图形,
 * 继续由 React Native 绘制并通过 RNHostView 嵌入(没有对应的原生控件)。
 */
export function DeviceInformationNativeList({
  glyph,
  title,
  subtitle,
  statusText,
  power,
  actions,
  onOpenProviderShares,
  update,
  liveStatus,
  appVersion,
  fields,
  busy,
  onRename,
  onDelete,
  onRefresh,
}: DeviceInformationNativeListProps) {
  const { t } = useTranslation();
  const { mode, colors } = useTheme();
  const secondary = foregroundStyle({ type: 'hierarchical', style: 'secondary' });
  const tertiary = foregroundStyle({ type: 'hierarchical', style: 'tertiary' });
  const clearRow = [
    listRowBackground('transparent'),
    listRowInsets({ top: 0, bottom: 0, leading: 0, trailing: 0 }),
  ];
  const prominentButton = [
    buttonStyle('borderedProminent'),
    buttonBorderShape('capsule'),
    controlSize('large'),
    tint(colors.cta),
    foregroundStyle(colors.ctaText),
  ];
  const updateEntry: PeerUpdateEntry | undefined = update?.submitting && update.entry?.kind === 'available'
    ? {
        kind: 'updating',
        phase: 'downloading',
        currentVersion: update.entry.currentVersion,
        targetVersion: update.entry.targetVersion,
      }
    : update?.entry;
  const versionEntry: PeerUpdateEntry | undefined = update?.submitting ? updateEntry : appVersion.entry;

  const updateFootnotes = update
    ? [
        updateEntry?.kind === 'updating' ? t('devices.management.peerUpdate.updatingFooter') : null,
        updateEntry?.kind === 'available' && updateEntry.busy
          ? t('devices.management.peerUpdate.confirm.busyWarning')
          : null,
        update.feedback,
      ].filter((line): line is string => Boolean(line))
    : [];

  return (
    <Host style={{ flex: 1, backgroundColor: colors.surface }} colorScheme={mode}>
      <List
        modifiers={[
          listStyle('insetGrouped'),
          scrollContentBackground('hidden'),
          listSectionSpacing('compact'),
          refreshable(onRefresh),
        ]}
        testID="deviceInformation.list"
      >
        {/* 1. 设备身份 + 主操作:无底色,直接放在页面背景上。 */}
        <Section>
          <VStack
            alignment="leading"
            spacing={spacing.lg}
            modifiers={[...clearRow, frame({ maxWidth: Infinity, alignment: 'leading' })]}
            testID="deviceInformation.hero"
          >
            <HStack spacing={spacing.lg} alignment="center">
              <RNHostView matchContents>{glyph}</RNHostView>
              <VStack alignment="leading" spacing={spacing.xs}>
                <Text modifiers={[font({ textStyle: 'title2', weight: 'semibold' }), lineLimit(2)]}>
                  {title}
                </Text>
                <Text modifiers={[font({ textStyle: 'subheadline' }), secondary, lineLimit(1)]}>
                  {subtitle}
                </Text>
                <HStack spacing={spacing.sm} alignment="center">
                  <Text modifiers={[font({ textStyle: 'footnote' }), tertiary, lineLimit(1)]}>
                    {statusText}
                  </Text>
                  {power ? (
                    <HStack spacing={spacing.xs} alignment="center">
                      <Image
                        systemName={power.onBattery ? 'battery.50percent' : 'powerplug'}
                        size={iconSize.xs}
                        color={colors.textTertiary}
                      />
                      <Text modifiers={[font({ textStyle: 'footnote' }), tertiary, lineLimit(1)]}>
                        {power.label}
                      </Text>
                    </HStack>
                  ) : null}
                </HStack>
              </VStack>
              <Spacer />
            </HStack>
            {actions ? (
              <HStack spacing={spacing.md}>
                <Button
                  onPress={actions.onOpenTasks}
                  modifiers={[...prominentButton, frame({ maxWidth: Infinity })]}
                  testID="deviceInformation.tasks"
                >
                  <Text
                    modifiers={[
                      font({ textStyle: 'subheadline', weight: 'semibold' }),
                      foregroundStyle(colors.ctaText),
                      frame({ maxWidth: Infinity }),
                      lineLimit(1),
                    ]}
                  >
                    {t('devices.list.menu.showDeviceTasks')}
                  </Text>
                </Button>
                <Button
                  onPress={actions.onOpenRemoteDesktop}
                  modifiers={[
                    buttonStyle('bordered'),
                    buttonBorderShape('capsule'),
                    controlSize('large'),
                    tint(colors.textPrimary),
                    frame({ maxWidth: Infinity }),
                  ]}
                  testID="deviceInformation.remoteDesktopRow"
                >
                  <Text
                    modifiers={[
                      font({ textStyle: 'subheadline', weight: 'semibold' }),
                      frame({ maxWidth: Infinity }),
                      lineLimit(1),
                    ]}
                  >
                    {t('remoteDesktop.title')}
                  </Text>
                </Button>
              </HStack>
            ) : null}
          </VStack>
        </Section>

        {/* 2. 远程更新:只在可更新 / 更新中时出现;单独的反馈也放在这一组。 */}
        {update && (updateEntry?.kind === 'available' || updateEntry?.kind === 'updating' || update.feedback) ? (
          <Section
            title={t('devices.management.peerUpdate.sectionTitle')}
            footer={updateFootnotes.length > 0 ? (
              <Text testID="deviceInformation.peerUpdate.feedback">{updateFootnotes.join('\n')}</Text>
            ) : undefined}
          >
            {updateEntry?.kind === 'available' ? (
              <HStack spacing={spacing.md} alignment="center" testID="deviceInformation.peerUpdate.available">
                <Image systemName="arrow.up.circle.fill" size={iconSize.xxl} color={colors.statusReady} />
                <VStack alignment="leading" spacing={2}>
                  <Text modifiers={[font({ textStyle: 'body', weight: 'medium' }), lineLimit(1)]}>
                    {t('devices.management.peerUpdate.availableTitle', { version: updateEntry.targetVersion })}
                  </Text>
                  <Text modifiers={[font({ textStyle: 'footnote' }), secondary, monospacedDigit(), lineLimit(1)]}>
                    {`${updateEntry.currentVersion} → ${updateEntry.targetVersion}`}
                  </Text>
                </VStack>
                <Spacer />
                <Button
                  label={t('devices.management.peerUpdate.action')}
                  onPress={update.onRequestUpdate}
                  modifiers={[
                    buttonStyle('borderedProminent'),
                    buttonBorderShape('capsule'),
                    controlSize('small'),
                    tint(colors.cta),
                    foregroundStyle(colors.ctaText),
                    font({ textStyle: 'subheadline', weight: 'semibold' }),
                    fixedSize(),
                    frame({ minHeight: 44 }),
                    accessibilityLabel(t('devices.management.peerUpdate.actionA11y', {
                      version: updateEntry.targetVersion,
                    })),
                  ]}
                  testID="deviceInformation.peerUpdate.action"
                />
              </HStack>
            ) : updateEntry?.kind === 'updating' ? (
              <HStack spacing={spacing.md} alignment="center" testID="deviceInformation.peerUpdate.updating">
                <ProgressView modifiers={[frame({ width: 28, height: 28 })]} />
                <VStack alignment="leading" spacing={2}>
                  <Text modifiers={[font({ textStyle: 'body', weight: 'medium' }), lineLimit(1)]}>
                    {t(
                      updateEntry.phase === 'relaunching'
                        ? 'devices.management.peerUpdate.relaunching'
                        : 'devices.management.peerUpdate.downloading',
                      { version: updateEntry.targetVersion },
                    )}
                  </Text>
                  <Text modifiers={[font({ textStyle: 'footnote' }), secondary, monospacedDigit(), lineLimit(1)]}>
                    {`${updateEntry.currentVersion} → ${updateEntry.targetVersion}`}
                  </Text>
                </VStack>
                <Spacer />
              </HStack>
            ) : null}
          </Section>
        ) : null}

        {/* 3. 实时负载仪表:原生分组标题 + 刷新按钮;仪表卡片是自绘业务图形,整行透明。 */}
        {liveStatus ? (
          <Section
            header={(
              <HStack alignment="center">
                <Text>{t('devices.management.liveStatus.sectionTitle')}</Text>
                <Spacer />
                {liveStatus.canRefresh ? (
                  liveStatus.refreshing ? (
                    <ProgressView modifiers={[controlSize('small'), frame({ width: 44, height: 28 })]} />
                  ) : (
                    <Button
                      label={t('devices.management.liveStatus.refreshShort')}
                      systemImage="arrow.clockwise"
                      onPress={liveStatus.onRefresh}
                      modifiers={[
                        buttonStyle('borderless'),
                        controlSize('small'),
                        tint(colors.textSecondary),
                        font({ textStyle: 'footnote', weight: 'medium' }),
                        frame({ minHeight: 28 }),
                        accessibilityLabel(t('devices.management.liveStatus.refreshA11y')),
                      ]}
                      testID="deviceInformation.liveStatus.refresh"
                    />
                  )
                ) : null}
              </HStack>
            )}
          >
            <VStack modifiers={clearRow}>
              <RNHostView matchContents={{ vertical: true }}>{liveStatus.content}</RNHostView>
            </VStack>
          </Section>
        ) : null}

        {/* 供应商分享:这台电脑分享出去的供应商,与设置里的「我分享的供应商」同一页,只看这一台。 */}
        {onOpenProviderShares ? (
          <Section title={t('providerShare.link.title')}>
            <ComposerNativeRow
              title={t('providerShare.manage.list.title')}
              accessory={<Image systemName="chevron.right" size={iconSize.xs} color={colors.textTertiary} />}
              onPress={onOpenProviderShares}
              testID="deviceInformation.providerShares"
            />
          </Section>
        ) : null}

        {/* 4. 系统与版本 */}
        <Section title={t('devices.management.systemSection')}>
          <AppVersionRow {...appVersion} entry={versionEntry} />
          {fields.map(({ key, label, value }) => (
            <LabeledContent key={key} label={label} testID={`deviceInformation.field.${key}`}>
              <Text
                modifiers={key === 'deviceId'
                  ? [secondary, lineLimit(1), truncationMode('middle'), textSelection(true), font({ textStyle: 'footnote' }), monospacedDigit()]
                  : [secondary, lineLimit(2)]}
              >
                {value}
              </Text>
            </LabeledContent>
          ))}
        </Section>

        {/* 5. 管理操作:重命名为普通行,删除为系统 destructive 行。 */}
        <Section title={t('devices.management.manageSection')}>
          <Button
            label={t('devices.list.menu.renameDevice')}
            onPress={onRename}
            modifiers={[disabled(busy), tint(colors.textPrimary)]}
            testID="deviceInformation.rename"
          />
          <Button
            label={t('devices.management.deleteDevice')}
            role="destructive"
            onPress={onDelete}
            modifiers={[disabled(busy)]}
            testID="deviceInformation.delete"
          />
        </Section>
      </List>
    </Host>
  );
}

/**
 * Cindy 版本行:版本号与更新探测状态合在同一行。可更新时点按发起确认,已是最新 / 检查失败时
 * 点按重新检查;其余状态只读。
 */
function AppVersionRow({
  value,
  eligible,
  entry,
  onCheckAgain,
  onRequestUpdate,
}: DeviceInformationNativeListProps['appVersion']) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const secondary = foregroundStyle({ type: 'hierarchical', style: 'secondary' });
  const label = t('devices.management.fields.appVersion');
  const live = eligible && entry && entry.kind !== 'unsupported' ? entry : null;

  const trailing = !live ? (
    <Text modifiers={[secondary, monospacedDigit(), lineLimit(1)]}>{value}</Text>
  ) : live.kind === 'checking' || live.kind === 'updating' ? (
    <HStack spacing={spacing.xs} alignment="center">
      <ProgressView modifiers={[controlSize('small')]} />
      <Text modifiers={[secondary, monospacedDigit(), lineLimit(1)]}>
        {live.kind === 'updating' ? t('devices.management.peerUpdate.updatingShort') : value}
      </Text>
    </HStack>
  ) : live.kind === 'up-to-date' ? (
    <HStack spacing={spacing.xs} alignment="center" testID="deviceInformation.peerUpdate.upToDate">
      <Image systemName="checkmark.circle.fill" size={iconSize.sm} color={colors.statusReady} />
      <Text modifiers={[secondary, monospacedDigit(), lineLimit(1)]}>
        {`${live.currentVersion} · ${t('devices.management.peerUpdate.upToDate')}`}
      </Text>
    </HStack>
  ) : live.kind === 'available' ? (
    <HStack spacing={spacing.xs} alignment="center">
      <Image systemName="arrow.up.circle.fill" size={iconSize.sm} color={colors.statusReady} />
      <Text modifiers={[foregroundStyle(colors.textPrimary), monospacedDigit(), lineLimit(1)]}>
        {`${live.currentVersion} → ${live.targetVersion}`}
      </Text>
    </HStack>
  ) : (
    <HStack spacing={spacing.xs} alignment="center" testID="deviceInformation.peerUpdate.unavailable">
      <Text modifiers={[secondary, monospacedDigit(), lineLimit(1)]}>{value}</Text>
      <Image systemName="arrow.clockwise" size={iconSize.sm} color={colors.textSecondary} />
    </HStack>
  );

  const row = (
    <LabeledContent label={label}>
      {trailing}
    </LabeledContent>
  );

  const onPress = live?.kind === 'available'
    ? onRequestUpdate
    : live?.kind === 'up-to-date' || live?.kind === 'unavailable'
      ? onCheckAgain
      : null;
  if (!onPress) {
    return <VStack testID="deviceInformation.field.appVersion">{row}</VStack>;
  }
  return (
    <Button
      onPress={onPress}
      modifiers={[
        buttonStyle('plain'),
        contentShape(shapes.rectangle()),
        accessibilityLabel(
          live?.kind === 'available'
            ? t('devices.management.peerUpdate.actionA11y', { version: live.targetVersion })
            : t('devices.management.peerUpdate.recheckA11y'),
        ),
      ]}
      testID="deviceInformation.field.appVersion"
    >
      {row}
    </Button>
  );
}
