import { memo, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Circle,
  ContentUnavailableView,
  HStack,
  Host,
  Image,
  List,
  Menu,
  Picker,
  ProgressView,
  Section,
  Spacer,
  SwipeActions,
  Text,
  Toggle,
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
  labelsHidden,
  lineLimit,
  listRowBackground,
  listRowInsets,
  listRowSeparator,
  listRowSeparatorTint,
  listSectionSpacing,
  listStyle,
  monospacedDigit,
  onAppear,
  padding,
  pickerStyle,
  refreshable,
  scrollContentBackground,
  scrollDismissesKeyboard,
  shapes,
  tag,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import { summarizeSchedule } from '@cindy/maker-shared/schedule-model';
import { NativeErrorNotice } from '@/components/NativeErrorNotice.ios';
import { useNativeGlassButtonStyle } from '@/platform/chrome/nativeGlassButtonStyle.ios';
import { iconSize, spacing, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { automationsPresentationLocalizer } from './automationsLocalizer';
import {
  automationStatusTone,
  type AutomationsStatusFilter,
  type HostedAutomationItem,
} from './automationsModel';
import type { AutomationsDirectoryViewProps } from './AutomationsDirectoryView';

export type { AutomationsDirectoryViewProps } from './AutomationsDirectoryView';

const STATUS_FILTERS: readonly AutomationsStatusFilter[] = ['all', 'active', 'paused'];

function statusDotColor(
  tone: ReturnType<typeof automationStatusTone>,
  colors: ThemeColors,
): string {
  if (tone === 'running') return colors.statusAccent;
  if (tone === 'active') return colors.statusReady;
  return colors.borderStrong;
}

interface NativeAutomationRowProps {
  item: HostedAutomationItem;
  isBusy: boolean;
  isRunning: boolean;
  selected: boolean;
  showDeviceBadge: boolean;
  nowMs: number;
  offlineLabel: string;
  toggleA11yLabel: string;
  runNowLabel: string;
  deleteLabel: string;
  onOpen(item: HostedAutomationItem): void;
  onToggle(item: HostedAutomationItem, nextActive: boolean): void;
  onRunNow(item: HostedAutomationItem): void;
  onDelete(item: HostedAutomationItem): void;
}

const NativeAutomationRow = memo(function NativeAutomationRow({
  item,
  isBusy,
  isRunning,
  selected,
  showDeviceBadge,
  nowMs,
  offlineLabel,
  toggleA11yLabel,
  runNowLabel,
  deleteLabel,
  onOpen,
  onToggle,
  onRunNow,
  onDelete,
}: NativeAutomationRowProps) {
  const { colors } = useTheme();
  const { schedule, deviceName, online } = item;
  const summary = useMemo(
    () => summarizeSchedule(schedule, [], nowMs, automationsPresentationLocalizer),
    [schedule, nowMs],
  );
  const tone = automationStatusTone(schedule.status, isRunning);
  const isPaused = schedule.status === 'paused';
  const subtitleLine = [
    summary.subtitle,
    !online ? offlineLabel : '',
    showDeviceBadge ? deviceName : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <SwipeActions
      modifiers={[listRowBackground(selected ? colors.surfaceChip : colors.surfaceElevated)]}
    >
      <HStack
        spacing={spacing.md}
        alignment="center"
        modifiers={[
          listRowInsets({
            top: spacing.sm + 2,
            bottom: spacing.sm + 2,
            leading: spacing.lg,
            trailing: spacing.lg,
          }),
        ]}
      >
        <Button
          onPress={() => onOpen(item)}
          testID={`automations.row.${schedule.id}`}
          modifiers={[
            buttonStyle('plain'),
            frame({ maxWidth: Infinity, alignment: 'leading' }),
            accessibilityLabel(`${summary.title}, ${summary.statusLabel}`),
          ]}
        >
          <HStack
            spacing={spacing.sm + 2}
            alignment="center"
            modifiers={[
              frame({ maxWidth: Infinity, minHeight: 44, alignment: 'leading' }),
              contentShape(shapes.rectangle()),
            ]}
          >
            <Circle
              modifiers={[
                frame({ width: 8, height: 8 }),
                foregroundStyle(statusDotColor(tone, colors)),
              ]}
            />
            <VStack alignment="leading" spacing={3} modifiers={[frame({ maxWidth: Infinity, alignment: 'leading' })]}>
              <Text
                modifiers={[
                  font({ textStyle: 'body', weight: isPaused ? 'regular' : 'medium' }),
                  foregroundStyle(isPaused ? colors.textSecondary : colors.textPrimary),
                  lineLimit(1),
                ]}
              >
                {summary.title}
              </Text>
              <Text
                modifiers={[
                  font({ textStyle: 'footnote' }),
                  foregroundStyle(colors.textTertiary),
                  lineLimit(1),
                ]}
              >
                {subtitleLine}
              </Text>
            </VStack>
            <Spacer />
          </HStack>
        </Button>

        {schedule.status !== 'expired' ? (
          isBusy ? (
            <ProgressView modifiers={[frame({ width: 51, height: 31 })]} />
          ) : (
            <Toggle
              label={toggleA11yLabel}
              isOn={schedule.status === 'active'}
              onIsOnChange={(next) => onToggle(item, next)}
              modifiers={[
                labelsHidden(),
                accessibilityLabel(toggleA11yLabel),
                disabled(!online || isBusy),
                tint(colors.inputCaret),
              ]}
              testID={`automations.switch.${schedule.id}`}
            />
          )
        ) : null}
      </HStack>

      <SwipeActions.Actions edge="leading" allowsFullSwipe={false}>
        <Button
          label={runNowLabel}
          systemImage="play.fill"
          onPress={() => onRunNow(item)}
          modifiers={[disabled(!online || isBusy), tint(colors.statusReady), labelStyle('iconOnly')]}
          testID={`automations.swipeRun.${schedule.id}`}
        />
      </SwipeActions.Actions>
      <SwipeActions.Actions edge="trailing" allowsFullSwipe={false}>
        <Button
          label={deleteLabel}
          systemImage="trash"
          onPress={() => onDelete(item)}
          modifiers={[disabled(!online || isBusy), tint(colors.destructive), labelStyle('iconOnly')]}
          testID={`automations.swipeDelete.${schedule.id}`}
        />
      </SwipeActions.Actions>
    </SwipeActions>
  );
});

/**
 * iOS-native automations directory: system `insetGrouped` List, native segmented status
 * Picker, native pull-down computer Menu, native row Toggle switches, leading/trailing
 * SwipeActions (Run Now / Delete), system pull-to-refresh, and ContentUnavailableView.
 */
export function AutomationsDirectoryView({
  wide,
  targets,
  onlineTargetsCount,
  byDevice,
  deviceFilter,
  activeDeviceName,
  statusFilter,
  counts,
  pagedItems,
  totalFilteredCount,
  hasMoreListItems,
  scopedTotalItems,
  scopeInitialLoading,
  devicesError,
  scopedLoadingDevices,
  scopedDeviceErrors,
  busyKeys,
  runningKeys,
  selectedKey,
  showDeviceBadge,
  canCreate,
  nowMs,
  onStatusFilterChange,
  onDeviceFilterChange,
  onRefresh,
  onRetryFailedDevices,
  onLoadMoreItems,
  onOpenItem,
  onToggleItem,
  onRunNowItem,
  onDeleteItem,
  onConnectComputer,
  onCreate,
  onClearFilters,
}: AutomationsDirectoryViewProps) {
  const { t } = useTranslation();
  const { mode, colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const primaryGlassButton = useNativeGlassButtonStyle({ prominent: true });
  const secondaryGlassButton = useNativeGlassButtonStyle();
  const offlineLabel = t('automations.offline');
  const runNowLabel = t('automations.actions.runNow');
  const deleteLabel = t('automations.actions.delete');
  const showSyncing = !scopeInitialLoading && scopedLoadingDevices.length > 0;
  const hasNotices = Boolean(devicesError || showSyncing || scopedDeviceErrors.length > 0);
  const showEmpty = !scopeInitialLoading && pagedItems.length === 0;

  const formatFilterLabel = (filter: AutomationsStatusFilter) => {
    const label = t(`automations.filters.${filter}`);
    const count = counts[filter];
    return count > 0 ? `${label} ${count}` : label;
  };

  const formatTargetOption = (target: (typeof targets)[number]) => {
    const deviceState = byDevice[target.deviceId];
    const statusText = !target.online
      ? t('automations.offline')
      : deviceState?.loading
        ? t('automations.computerStatus.syncing')
        : deviceState?.error
          ? t('automations.computerStatus.failed')
          : deviceState?.loadedOnce
            ? t('automations.computerStatus.count', { count: deviceState.schedules.length })
            : '';
    return statusText ? `${target.deviceName} · ${statusText}` : target.deviceName;
  };

  const listSectionHeader = targets.length > 1 ? (
    <HStack
      modifiers={[
        frame({ maxWidth: Infinity }),
      ]}
    >
      <Text
        modifiers={[
          font({ textStyle: 'footnote', weight: 'semibold' }),
          foregroundStyle(colors.textTertiary),
        ]}
      >
        {t('automations.computerStatus.count', { count: totalFilteredCount })}
      </Text>
      <Spacer />
      <Menu
        testID="automations.computerMenu"
        label={
          <HStack
            spacing={spacing.xs}
            modifiers={[
              frame({ minHeight: 32 }),
              contentShape(shapes.rectangle()),
            ]}
          >
            <Image
              systemName="desktopcomputer"
              size={iconSize.xs}
              modifiers={[foregroundStyle(deviceFilter ? colors.textPrimary : colors.textSecondary)]}
            />
            <Text
              modifiers={[
                font({ textStyle: 'footnote', weight: deviceFilter ? 'medium' : 'regular' }),
                foregroundStyle(deviceFilter ? colors.textPrimary : colors.textSecondary),
                lineLimit(1),
              ]}
            >
              {activeDeviceName}
            </Text>
            <Image
              systemName="chevron.up.chevron.down"
              size={iconSize.xs}
              modifiers={[foregroundStyle(colors.textTertiary)]}
            />
          </HStack>
        }
        modifiers={[accessibilityLabel(t('automations.a11y.chooseComputer'))]}
      >
        <Picker
          label={t('automations.computer')}
          selection={deviceFilter}
          onSelectionChange={(next: string) => onDeviceFilterChange(next)}
          modifiers={[pickerStyle('inline')]}
          testID="automations.computerPicker"
        >
          <Text modifiers={[tag('')]}>{t('automations.allComputers')}</Text>
          {targets.map((target) => (
            <Text key={target.deviceId} modifiers={[tag(target.deviceId)]}>
              {formatTargetOption(target)}
            </Text>
          ))}
        </Picker>
      </Menu>
    </HStack>
  ) : undefined;

  const emptyState = (() => {
    if (targets.length === 0) {
      return (
        <ContentUnavailableView
          title={t('automations.empty.noComputerTitle')}
          systemImage="desktopcomputer"
          description={t('automations.empty.noComputerCopy')}
          actions={
            <Button
              onPress={onConnectComputer}
              testID="automations.empty.connectComputer"
              modifiers={primaryGlassButton}
            >
              <Text modifiers={[foregroundStyle(colors.ctaText), padding({ horizontal: spacing.md })]}>
                {t('automations.empty.connectComputer')}
              </Text>
            </Button>
          }
          testID="automations.empty.noComputer"
        />
      );
    }
    if (onlineTargetsCount === 0 && scopedTotalItems === 0) {
      return (
        <ContentUnavailableView
          title={t('automations.empty.offlineTitle')}
          systemImage="wifi.slash"
          description={t('automations.empty.offlineCopy')}
          testID="automations.empty.offline"
        />
      );
    }
    if (scopedTotalItems === 0) {
      return (
        <ContentUnavailableView
          title={t('automations.empty.noneTitle')}
          systemImage="clock"
          description={t('automations.empty.noneCopy')}
          actions={
            canCreate ? (
              <Button
                onPress={onCreate}
                testID="automations.empty.create"
                modifiers={primaryGlassButton}
              >
                <Text modifiers={[foregroundStyle(colors.ctaText), padding({ horizontal: spacing.md })]}>
                  {t('automations.create')}
                </Text>
              </Button>
            ) : undefined
          }
          testID="automations.empty.none"
        />
      );
    }
    return (
      <ContentUnavailableView
        title={t('automations.empty.filteredTitle')}
        systemImage="magnifyingglass"
        description={t('automations.empty.filteredCopy')}
        actions={
          <Button
            onPress={onClearFilters}
            testID="automations.empty.clearFilters"
            modifiers={secondaryGlassButton}
          >
            <Text modifiers={[foregroundStyle(colors.textPrimary), padding({ horizontal: spacing.md })]}>
              {t('automations.empty.clearFilters')}
            </Text>
          </Button>
        }
        testID="automations.empty.filtered"
      />
    );
  })();

  return (
    <View style={[styles.directory, wide && styles.sidebar]}>
      <Host
        colorScheme={mode}
        seedColor={colors.textPrimary}
        style={styles.host}
        ignoreSafeArea="container"
      >
        <VStack
          spacing={0}
          modifiers={[
            frame({ maxWidth: Infinity, maxHeight: Infinity }),
            background(colors.surface),
          ]}
        >
          <VStack
            modifiers={[
              padding({
                horizontal: spacing.lg,
                top: spacing.xs,
                bottom: spacing.sm,
              }),
              background(colors.surface),
            ]}
          >
            <Picker<AutomationsStatusFilter>
              label={t('automations.filters.all')}
              selection={statusFilter}
              onSelectionChange={(next) => onStatusFilterChange(next)}
              modifiers={[pickerStyle('segmented'), labelsHidden(), monospacedDigit()]}
              testID="automations.statusFilter"
            >
              {STATUS_FILTERS.map((filter) => (
                <Text key={filter} modifiers={[tag(filter)]}>
                  {formatFilterLabel(filter)}
                </Text>
              ))}
            </Picker>
          </VStack>

          <List
            modifiers={[
              listStyle('insetGrouped'),
              listSectionSpacing('compact'),
              scrollContentBackground('hidden'),
              background(colors.surface),
              listRowSeparatorTint(colors.border),
              scrollDismissesKeyboard('interactively'),
              refreshable(onRefresh),
            ]}
            testID="automations.list"
          >
            {hasNotices ? (
            <Section>
              {devicesError ? (
                <VStack modifiers={[listRowBackground(colors.surfaceElevated)]}>
                  <NativeErrorNotice message={devicesError} testID="automations.devicesError" />
                </VStack>
              ) : null}
              {showSyncing ? (
                <HStack
                  spacing={spacing.sm}
                  alignment="center"
                  modifiers={[listRowBackground(colors.surfaceElevated)]}
                  testID="automations.syncingDevices"
                >
                  <ProgressView />
                  <Text
                    modifiers={[
                      font({ textStyle: 'footnote' }),
                      foregroundStyle(colors.textSecondary),
                      lineLimit(1),
                    ]}
                  >
                    {t('automations.syncingDevices', {
                      devices: scopedLoadingDevices.map((entry) => entry.deviceName).join(', '),
                    })}
                  </Text>
                </HStack>
              ) : null}
              {scopedDeviceErrors.length > 0 ? (
                <HStack
                  spacing={spacing.sm}
                  alignment="center"
                  modifiers={[listRowBackground(colors.surfaceElevated)]}
                  testID="automations.partialLoadError"
                >
                  <Image
                    systemName="exclamationmark.circle"
                    size={iconSize.sm}
                    modifiers={[foregroundStyle(colors.statusError)]}
                  />
                  <Text
                    modifiers={[
                      font({ textStyle: 'footnote' }),
                      foregroundStyle(colors.textSecondary),
                      fixedSize({ horizontal: false, vertical: true }),
                      frame({ maxWidth: Infinity, alignment: 'leading' }),
                    ]}
                  >
                    {t('automations.partialLoadError', {
                      devices: scopedDeviceErrors.map((entry) => entry.deviceName).join(', '),
                    })}
                  </Text>
                  <Button
                    label={t('automations.actions.retry')}
                    onPress={onRetryFailedDevices}
                    testID="automations.retryFailedDevices"
                    modifiers={[
                      buttonStyle('bordered'),
                      controlSize('small'),
                      fixedSize({ horizontal: true, vertical: false }),
                    ]}
                  />
                </HStack>
              ) : null}
            </Section>
          ) : null}

          {scopeInitialLoading ? (
            <Section header={listSectionHeader}>
              <HStack
                modifiers={[
                  frame({ maxWidth: Infinity, minHeight: 88, alignment: 'center' }),
                  listRowBackground('clear'),
                  listRowSeparator('hidden'),
                ]}
              >
                <Spacer />
                <ProgressView />
                <Spacer />
              </HStack>
            </Section>
          ) : showEmpty ? (
            <Section header={listSectionHeader}>
              <VStack
                modifiers={[
                  frame({ maxWidth: Infinity, minHeight: 240 }),
                  listRowBackground('clear'),
                  listRowSeparator('hidden'),
                ]}
              >
                {emptyState}
              </VStack>
            </Section>
          ) : (
            <Section header={listSectionHeader}>
              {pagedItems.map((item) => (
                <NativeAutomationRow
                  key={item.key}
                  item={item}
                  isBusy={busyKeys.has(item.key)}
                  isRunning={runningKeys.has(item.key)}
                  selected={wide && selectedKey === item.key}
                  showDeviceBadge={showDeviceBadge}
                  nowMs={nowMs}
                  offlineLabel={offlineLabel}
                  toggleA11yLabel={t('automations.a11y.toggleSchedule', {
                    name: item.schedule.name || item.schedule.id,
                  })}
                  runNowLabel={runNowLabel}
                  deleteLabel={deleteLabel}
                  onOpen={onOpenItem}
                  onToggle={onToggleItem}
                  onRunNow={onRunNowItem}
                  onDelete={onDeleteItem}
                />
              ))}
              {hasMoreListItems ? (
                <Button
                  onPress={onLoadMoreItems}
                  testID="automations.list.loadMore"
                  modifiers={[
                    buttonStyle('plain'),
                    listRowBackground(colors.surfaceElevated),
                    onAppear(onLoadMoreItems),
                  ]}
                >
                  <HStack
                    modifiers={[
                      frame({ maxWidth: Infinity, minHeight: 44, alignment: 'center' }),
                      contentShape(shapes.rectangle()),
                    ]}
                  >
                    <Spacer />
                    <Text
                      modifiers={[
                        font({ textStyle: 'footnote', weight: 'medium' }),
                        foregroundStyle(colors.textSecondary),
                      ]}
                    >
                      {t('automations.loadMoreItems', {
                        shown: pagedItems.length,
                        total: totalFilteredCount,
                      })}
                    </Text>
                    <Spacer />
                  </HStack>
                </Button>
              ) : null}
            </Section>
          )}
          </List>
        </VStack>
      </Host>
    </View>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    directory: {
      flex: 1,
    },
    sidebar: {
      borderRightColor: c.border,
      borderRightWidth: StyleSheet.hairlineWidth,
      flex: 0,
      width: 340,
    },
    host: {
      flex: 1,
    },
  });
