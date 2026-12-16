import { memo, useEffect, useMemo, useState } from 'react';
import { StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Circle,
  Form,
  HStack,
  Host,
  Image,
  LabeledContent,
  ProgressView,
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
  clipShape,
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
  listRowSeparator,
  listSectionSpacing,
  onAppear,
  padding,
  scrollContentBackground,
  shapes,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import {
  countUnreadRuns,
  displayRunsForMobile,
  summarizeRun,
  summarizeSchedule,
} from '@cindy/maker-shared/schedule-model';
import type { RemoteScheduleRun } from '@cindy/maker-shared/schedule-types';
import { NativeErrorNotice } from '@/components/NativeErrorNotice.ios';
import { useNativeGlassButtonStyle } from '@/platform/chrome/nativeGlassButtonStyle.ios';
import { ComposerNativeRow } from '@/session/ComposerNativeRow';
import { ComposerSheet } from '@/session/ComposerSheet';
import type { ContextSheetSnap } from '@/session/contextSheetModel';
import { iconSize, spacing, useTheme, type ThemeColors } from '@/theme';
import { automationsPresentationLocalizer } from './automationsLocalizer';
import { automationStatusTone, deriveAutomationExecutor, formatExecutorUptime } from './automationsModel';
import type { AutomationDetailProps } from './AutomationDetailSheet';

export type { AutomationDetailProps } from './AutomationDetailSheet';

export const defersFollowupModalUntilDetailClosed = true;

const PROMPT_COLLAPSED_LINES = 4;
const PROMPT_COLLAPSE_CHAR_THRESHOLD = 120;
const ROW_ICON_WIDTH = iconSize.lg;

function isPromptCollapsible(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed.length > PROMPT_COLLAPSE_CHAR_THRESHOLD) return true;
  let newlineCount = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed.charCodeAt(i) === 10) {
      newlineCount += 1;
      if (newlineCount >= PROMPT_COLLAPSED_LINES) return true;
    }
  }
  return false;
}

function scheduleDotColor(
  tone: ReturnType<typeof automationStatusTone>,
  colors: ThemeColors,
): string {
  if (tone === 'running') return colors.statusAccent;
  if (tone === 'active') return colors.statusReady;
  return colors.borderStrong;
}

function runDotColor(status: RemoteScheduleRun['status'], colors: ThemeColors): string {
  if (status === 'running') return colors.statusAccent;
  if (status === 'success') return colors.statusReady;
  if (status === 'failed') return colors.statusError;
  return colors.borderStrong;
}

interface NativeRunRowProps {
  run: RemoteScheduleRun;
  online: boolean;
  rowBackground: string;
  unreadLabel: string;
  deleteFallbackLabel: string;
  onOpenSession(sessionId: string, runId?: string): void;
  onDeleteRun(runId: string): void;
}

const NativeRunRow = memo(function NativeRunRow({
  run,
  online,
  rowBackground,
  unreadLabel,
  deleteFallbackLabel,
  onOpenSession,
  onDeleteRun,
}: NativeRunRowProps) {
  const { colors } = useTheme();
  const runSummary = useMemo(
    () => summarizeRun(run, Date.now(), automationsPresentationLocalizer),
    [run],
  );
  const canOpen = Boolean(run.sessionId);
  const canDelete = runSummary.canDelete && online;

  const content = (
    <VStack
      alignment="leading"
      spacing={spacing.xs}
      modifiers={[
        frame({ maxWidth: Infinity, minHeight: 44, alignment: 'leading' }),
        contentShape(shapes.rectangle()),
      ]}
    >
      <HStack spacing={spacing.sm} alignment="center">
        <Circle
          modifiers={[
            frame({ width: 7, height: 7 }),
            foregroundStyle(runDotColor(run.status, colors)),
          ]}
        />
        <Text
          modifiers={[
            font({ textStyle: 'subheadline', weight: 'medium' }),
            foregroundStyle(colors.textPrimary),
            lineLimit(1),
          ]}
        >
          {runSummary.title}
        </Text>
        {runSummary.unread ? (
          <Text
            modifiers={[
              font({ textStyle: 'caption2', weight: 'medium' }),
              foregroundStyle(colors.textSecondary),
              padding({ horizontal: spacing.sm, vertical: 2 }),
              background(colors.surfaceChip),
              clipShape('capsule'),
            ]}
          >
            {unreadLabel}
          </Text>
        ) : null}
        <Spacer />
        {canOpen ? (
          <Image
            systemName="chevron.right"
            size={iconSize.xs}
            modifiers={[foregroundStyle(colors.textTertiary)]}
          />
        ) : null}
      </HStack>
      <Text
        modifiers={[
          font({ textStyle: 'caption' }),
          foregroundStyle(colors.textTertiary),
          lineLimit(1),
        ]}
      >
        {runSummary.meta}
      </Text>
      {runSummary.detail ? (
        <Text
          modifiers={[
            font({ textStyle: 'footnote' }),
            foregroundStyle(colors.textSecondary),
            lineLimit(2),
          ]}
        >
          {runSummary.detail}
        </Text>
      ) : null}
    </VStack>
  );

  const rowBody = canOpen ? (
    <Button
      onPress={() => onOpenSession(run.sessionId!, runSummary.canMarkRead ? run.id : undefined)}
      testID={`automations.run.${run.id}`}
      modifiers={[
        buttonStyle('plain'),
        frame({ maxWidth: Infinity, alignment: 'leading' }),
        accessibilityLabel([runSummary.title, runSummary.meta].filter(Boolean).join(', ')),
      ]}
    >
      {content}
    </Button>
  ) : (
    <VStack testID={`automations.run.${run.id}`} modifiers={[frame({ maxWidth: Infinity, alignment: 'leading' })]}>
      {content}
    </VStack>
  );

  if (!canDelete) {
    return (
      <VStack modifiers={[listRowBackground(rowBackground)]}>
        {rowBody}
      </VStack>
    );
  }

  return (
    <SwipeActions modifiers={[listRowBackground(rowBackground)]}>
      {rowBody}
      <SwipeActions.Actions edge="trailing" allowsFullSwipe={false}>
        <Button
          label={runSummary.deleteLabel ?? deleteFallbackLabel}
          systemImage="trash"
          onPress={() => onDeleteRun(run.id)}
          modifiers={[tint(colors.destructive), labelStyle('iconOnly')]}
          testID={`automations.run.delete.${run.id}`}
        />
      </SwipeActions.Actions>
    </SwipeActions>
  );
});

function AutomationDetailNativeSections({
  item,
  detailLoading = false,
  detailError = null,
  runs,
  runsLoading,
  runsLoadingMore = false,
  hasMoreRuns = false,
  runsError,
  runNotice,
  busy,
  hideHeaderTitle,
  rowBackground,
  onRunNow,
  onToggleStatus,
  onEdit,
  onDelete,
  onOpenSession,
  onMarkAllRead,
  onDeleteRun,
  onRetryDetail,
  onRetryRuns,
  onLoadMoreRuns,
}: AutomationDetailProps & { rowBackground: string }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const primaryGlass = useNativeGlassButtonStyle({ prominent: true });
  const [promptExpanded, setPromptExpanded] = useState(false);

  const { schedule, deviceName, online } = item;

  useEffect(() => {
    setPromptExpanded(false);
  }, [item.key]);

  const visibleRuns = useMemo(() => displayRunsForMobile(runs), [runs]);
  const unreadCount = useMemo(() => countUnreadRuns(runs), [runs]);
  const isRunning = runs.some((run) => run.status === 'running');
  const summary = useMemo(
    () => summarizeSchedule(schedule, runs, Date.now(), automationsPresentationLocalizer),
    [schedule, runs],
  );
  const tone = automationStatusTone(schedule.status, isRunning);
  const executor = useMemo(
    () => deriveAutomationExecutor(schedule),
    [schedule.lifecycle, schedule.residentExecutor],
  );
  const executorUptime = executor?.supported
    ? formatExecutorUptime(executor.startedAt, Date.now(), t)
    : null;
  const isProjectManaged = schedule.source === 'project';
  const canToggle = schedule.status !== 'expired';
  const promptCollapsible = Boolean(schedule.prompt && isPromptCollapsible(schedule.prompt));
  const unreadLabel = t('automations.detail.unread');
  const deleteFallbackLabel = t('automations.actions.delete');
  const sectionBg = listRowBackground(rowBackground);

  const actionRow = ({
    label,
    symbol,
    onPress,
    disabled: isDisabled,
    destructive = false,
    testID,
  }: {
    label: string;
    symbol: 'pause.circle' | 'play.circle' | 'pencil' | 'trash';
    onPress(): void;
    disabled?: boolean;
    destructive?: boolean;
    testID: string;
  }) => (
    <Button
      onPress={onPress}
      testID={testID}
      modifiers={[
        buttonStyle('plain'),
        disabled(Boolean(isDisabled)),
        listRowInsets({ top: 4, bottom: 4, leading: spacing.lg, trailing: spacing.lg }),
        accessibilityLabel(label),
      ]}
    >
      <HStack
        spacing={spacing.md}
        alignment="center"
        modifiers={[
          frame({ maxWidth: Infinity, minHeight: 44, alignment: 'leading' }),
          contentShape(shapes.rectangle()),
        ]}
      >
        <Image
          systemName={symbol}
          size={iconSize.md}
          modifiers={[
            foregroundStyle(destructive ? colors.destructive : colors.textSecondary),
            frame({ width: ROW_ICON_WIDTH }),
          ]}
        />
        <Text
          modifiers={[
            font({ textStyle: 'body' }),
            foregroundStyle(destructive ? colors.destructive : colors.textPrimary),
          ]}
        >
          {label}
        </Text>
        <Spacer />
      </HStack>
    </Button>
  );

  return (
    <>
      <Section
        footer={
          isProjectManaged ? (
            <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
              {t('automations.projectManagedHint')}
            </Text>
          ) : undefined
        }
        modifiers={[sectionBg]}
      >
        <VStack alignment="leading" spacing={spacing.xs} testID="automations.detail">
          {!hideHeaderTitle ? (
            <HStack spacing={spacing.sm} alignment="center">
              <Circle
                modifiers={[
                  frame({ width: 8, height: 8 }),
                  foregroundStyle(scheduleDotColor(tone, colors)),
                ]}
              />
              <Text
                modifiers={[
                  font({ textStyle: 'title3', weight: 'semibold' }),
                  foregroundStyle(colors.textPrimary),
                  lineLimit(2),
                ]}
              >
                {summary.title}
              </Text>
            </HStack>
          ) : null}
          <HStack spacing={spacing.xs} alignment="center">
            {hideHeaderTitle ? (
              <Circle
                modifiers={[
                  frame({ width: 7, height: 7 }),
                  foregroundStyle(scheduleDotColor(tone, colors)),
                ]}
              />
            ) : null}
            <Image
              systemName="desktopcomputer"
              size={iconSize.xs}
              modifiers={[foregroundStyle(colors.textTertiary)]}
            />
            <Text
              modifiers={[
                font({ textStyle: 'footnote' }),
                foregroundStyle(colors.textSecondary),
                lineLimit(1),
              ]}
            >
              {[deviceName, !online ? t('automations.offline') : '', summary.statusLabel]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </HStack>
          <Text
            modifiers={[
              font({ textStyle: 'subheadline' }),
              foregroundStyle(colors.textPrimary),
            ]}
          >
            {summary.subtitle}
          </Text>
          {runNotice ? (
            <Text modifiers={[font({ textStyle: 'subheadline' }), foregroundStyle(colors.textPrimary)]}>
              {runNotice}
            </Text>
          ) : null}
          {summary.detail ? (
            <Text
              modifiers={[
                font({ textStyle: 'footnote' }),
                foregroundStyle(colors.textSecondary),
              ]}
            >
              {summary.detail}
            </Text>
          ) : null}
        </VStack>
      </Section>

      <Section
        modifiers={[
          listRowBackground('clear'),
          listRowSeparator('hidden'),
          listRowInsets({ top: 0, bottom: 0, leading: 0, trailing: 0 }),
        ]}
      >
        <Button
          onPress={onRunNow}
          testID="automations.detail.runNow"
          modifiers={[
            ...primaryGlass,
            disabled(!online || busy),
            accessibilityLabel(t('automations.actions.runNow')),
          ]}
        >
          <HStack
            spacing={spacing.sm}
            alignment="center"
            modifiers={[frame({ maxWidth: Infinity, minHeight: 44 }), contentShape(shapes.rectangle())]}
          >
            <Spacer />
            {busy ? (
              <ProgressView modifiers={[tint(colors.ctaText)]} />
            ) : (
              <>
                <Image
                  systemName="play.fill"
                  size={iconSize.sm}
                  modifiers={[foregroundStyle(colors.ctaText)]}
                />
                <Text
                  modifiers={[
                    font({ textStyle: 'body', weight: 'semibold' }),
                    foregroundStyle(colors.ctaText),
                  ]}
                >
                  {t('automations.actions.runNow')}
                </Text>
              </>
            )}
            <Spacer />
          </HStack>
        </Button>
      </Section>

      <Section modifiers={[sectionBg]}>
        {canToggle
          ? actionRow({
              label: t(schedule.status === 'paused' ? 'automations.actions.resume' : 'automations.actions.pause'),
              symbol: schedule.status === 'paused' ? 'play.circle' : 'pause.circle',
              disabled: !online || busy,
              onPress: () => onToggleStatus(schedule.status === 'paused'),
              testID: 'automations.detail.toggleStatus',
            })
          : null}
        {!isProjectManaged
          ? actionRow({
              label: t('automations.actions.edit'),
              symbol: 'pencil',
              disabled: !online || busy || (Boolean(schedule.summaryOnly) && detailLoading),
              onPress: onEdit,
              testID: 'automations.detail.edit',
            })
          : null}
        {actionRow({
          label: t('automations.actions.delete'),
          symbol: 'trash',
          disabled: !online || busy,
          destructive: true,
          onPress: onDelete,
          testID: 'automations.detail.delete',
        })}
      </Section>

      {schedule.targetSessionId ? (
        <Section title={t('automations.detail.linkedTask')} modifiers={[sectionBg]}>
          <ComposerNativeRow
            title={summary.runSessionDetail ?? summary.runSessionLabel}
            leading={
              <Image
                systemName="bubble.left.and.bubble.right"
                size={iconSize.md}
                modifiers={[foregroundStyle(colors.textSecondary), frame({ width: ROW_ICON_WIDTH })]}
              />
            }
            accessory={
              <Image
                systemName="chevron.right"
                size={iconSize.xs}
                modifiers={[foregroundStyle(colors.textTertiary)]}
              />
            }
            onPress={() => onOpenSession(schedule.targetSessionId!)}
            testID="automations.detail.openBoundSession"
          />
        </Section>
      ) : null}

      <Section title={t('automations.detail.configuration')} modifiers={[sectionBg]}>
        {schedule.summaryOnly && detailLoading ? (
          <HStack spacing={spacing.sm} alignment="center" testID="automations.detail.configLoading">
            <Text modifiers={[font({ textStyle: 'subheadline' }), foregroundStyle(colors.textSecondary)]}>
              {t('automations.form.prompt')}
            </Text>
            <Spacer />
            <ProgressView />
          </HStack>
        ) : schedule.summaryOnly && detailError ? (
          <VStack alignment="leading" spacing={spacing.sm} testID="automations.detail.configError">
            <NativeErrorNotice message={detailError} />
            {onRetryDetail ? (
              <Button
                label={t('automations.actions.retry')}
                onPress={onRetryDetail}
                testID="automations.detail.retryConfig"
                modifiers={[buttonStyle('bordered'), controlSize('small')]}
              />
            ) : null}
          </VStack>
        ) : schedule.prompt ? (
          <VStack alignment="leading" spacing={spacing.xs}>
            <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(colors.textTertiary)]}>
              {t('automations.form.prompt')}
            </Text>
            <Text
              testID="automations.detail.prompt"
              modifiers={[
                font({ textStyle: 'subheadline' }),
                foregroundStyle(colors.textPrimary),
                fixedSize({ horizontal: false, vertical: true }),
                ...(promptCollapsible && !promptExpanded ? [lineLimit(PROMPT_COLLAPSED_LINES)] : []),
              ]}
            >
              {schedule.prompt}
            </Text>
            {promptCollapsible ? (
              <Button
                onPress={() => setPromptExpanded((prev) => !prev)}
                testID="automations.detail.togglePrompt"
                modifiers={[buttonStyle('borderless')]}
              >
                <HStack spacing={spacing.xs} alignment="center" modifiers={[frame({ minHeight: 32 })]}>
                  <Text
                    modifiers={[
                      font({ textStyle: 'footnote', weight: 'medium' }),
                      foregroundStyle(colors.textSecondary),
                    ]}
                  >
                    {t(promptExpanded ? 'automations.detail.collapsePrompt' : 'automations.detail.expandPrompt')}
                  </Text>
                  <Image
                    systemName={promptExpanded ? 'chevron.up' : 'chevron.down'}
                    size={iconSize.xs}
                    modifiers={[foregroundStyle(colors.textSecondary)]}
                  />
                </HStack>
              </Button>
            ) : null}
          </VStack>
        ) : null}

        {schedule.workingDir ? (
          <HStack spacing={spacing.sm} alignment="center">
            <Image
              systemName="folder"
              size={iconSize.sm}
              modifiers={[foregroundStyle(colors.textTertiary), frame({ width: ROW_ICON_WIDTH })]}
            />
            <Text
              modifiers={[
                font({ textStyle: 'footnote', design: 'monospaced' }),
                foregroundStyle(colors.textSecondary),
                lineLimit(2),
              ]}
            >
              {schedule.workingDir}
            </Text>
          </HStack>
        ) : null}

        {executor ? (
          <LabeledContent label={t('automations.presentation.executor.title')}>
            <Text
              modifiers={[
                font({ textStyle: 'subheadline' }),
                foregroundStyle(colors.textSecondary),
                lineLimit(2),
              ]}
            >
              {executor.supported ? t(`automations.presentation.executor.states.${executor.state}`) : t('automations.presentation.executor.unsupported')}
              {executorUptime ? ` · ${executorUptime}` : ''}
              {executor.supported && executor.restartCount > 0
                ? ` · ${t('automations.presentation.executor.restarts', { count: executor.restartCount })}`
                : ''}
            </Text>
          </LabeledContent>
        ) : null}

        {schedule.timezone ? (
          <LabeledContent label={t('automations.form.timezone')}>
            <Text
              modifiers={[
                font({ textStyle: 'subheadline' }),
                foregroundStyle(colors.textSecondary),
                lineLimit(1),
              ]}
            >
              {schedule.timezone}
            </Text>
          </LabeledContent>
        ) : null}

        {schedule.groupDelivery ? (
          <LabeledContent label={t('automations.detail.groupDelivery')}>
            <Text
              modifiers={[
                font({ textStyle: 'subheadline' }),
                foregroundStyle(colors.textSecondary),
                lineLimit(1),
              ]}
            >
              {`${schedule.groupDelivery.groupName || schedule.groupDelivery.groupId.slice(0, 8)} · ${t(
                schedule.groupDelivery.sender === 'assistant'
                  ? 'automations.detail.groupSenderAssistant'
                  : 'automations.detail.groupSenderBot',
              )}`}
            </Text>
          </LabeledContent>
        ) : null}
      </Section>

      <Section
        header={
          <HStack modifiers={[frame({ maxWidth: Infinity })]}>
            <Text
              modifiers={[
                font({ textStyle: 'footnote', weight: 'semibold' }),
                foregroundStyle(colors.textTertiary),
              ]}
            >
              {t('automations.detail.runs')}
            </Text>
            <Spacer />
            {unreadCount > 0 && online ? (
              <Button
                onPress={onMarkAllRead}
                testID="automations.detail.markAllRead"
                modifiers={[buttonStyle('borderless')]}
              >
                <Text
                  modifiers={[
                    font({ textStyle: 'footnote', weight: 'medium' }),
                    foregroundStyle(colors.textSecondary),
                  ]}
                >
                  {t('automations.actions.markAllRead')}
                </Text>
              </Button>
            ) : null}
          </HStack>
        }
        modifiers={[sectionBg]}
      >
        {runsError ? (
          <VStack alignment="leading" spacing={spacing.sm}>
            <NativeErrorNotice message={runsError} />
            <Button
              label={t('automations.actions.retry')}
              onPress={onRetryRuns}
              testID="automations.detail.retryRuns"
              modifiers={[buttonStyle('bordered'), controlSize('small')]}
            />
          </VStack>
        ) : null}

        {runsLoading && visibleRuns.length === 0 ? (
          <HStack modifiers={[frame({ maxWidth: Infinity, minHeight: 44, alignment: 'center' })]}>
            <Spacer />
            <ProgressView />
            <Spacer />
          </HStack>
        ) : visibleRuns.length === 0 ? (
          <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
            {t('automations.detail.noRuns')}
          </Text>
        ) : (
          visibleRuns.map((run) => (
            <NativeRunRow
              key={run.id}
              run={run}
              online={online}
              rowBackground={rowBackground}
              unreadLabel={unreadLabel}
              deleteFallbackLabel={deleteFallbackLabel}
              onOpenSession={onOpenSession}
              onDeleteRun={onDeleteRun}
            />
          ))
        )}

        {visibleRuns.length > 0 && hasMoreRuns && online && onLoadMoreRuns ? (
          <Button
            onPress={() => {
              if (!runsLoadingMore) onLoadMoreRuns();
            }}
            testID="automations.detail.loadMoreRuns"
            modifiers={[
              buttonStyle('plain'),
              disabled(runsLoadingMore),
              onAppear(() => {
                if (!runsLoadingMore) onLoadMoreRuns();
              }),
            ]}
          >
            <HStack
              modifiers={[
                frame({ maxWidth: Infinity, minHeight: 44, alignment: 'center' }),
                contentShape(shapes.rectangle()),
              ]}
            >
              <Spacer />
              {runsLoadingMore ? (
                <ProgressView />
              ) : (
                <Text
                  modifiers={[
                    font({ textStyle: 'footnote', weight: 'medium' }),
                    foregroundStyle(colors.textSecondary),
                  ]}
                >
                  {t('automations.detail.loadMoreRuns')}
                </Text>
              )}
              <Spacer />
            </HStack>
          </Button>
        ) : null}
      </Section>
    </>
  );
}

export function AutomationDetailBody(props: AutomationDetailProps) {
  const { colors, mode } = useTheme();
  return (
    <Host colorScheme={mode} seedColor={colors.textPrimary} style={styles.host}>
      <Form
        modifiers={[
          listSectionSpacing('compact'),
          scrollContentBackground('hidden'),
          background(colors.surface),
        ]}
      >
        <AutomationDetailNativeSections {...props} rowBackground={colors.surfaceElevated} />
      </Form>
    </Host>
  );
}

export function AutomationDetailModal({
  visible,
  onClose,
  onClosed,
  item,
  ...detailProps
}: Omit<AutomationDetailProps, 'item'> & {
  item: AutomationDetailProps['item'] | null;
  visible: boolean;
  snap: ContextSheetSnap;
  onSnapChange(snap: ContextSheetSnap): void;
  onClose(): void;
  onClosed?(): void;
}) {
  const { colors } = useTheme();
  const title = item ? (item.schedule.name?.trim() || item.schedule.id) : '';

  return (
    <ComposerSheet
      nativeContent
      visible={visible && Boolean(item)}
      onClose={onClose}
      onClosed={onClosed}
      title={title}
      testID="automations.detailSheet"
    >
      {item ? (
        <AutomationDetailNativeSections
          {...detailProps}
          item={item}
          hideHeaderTitle
          rowBackground={colors.surfaceTranslucent}
        />
      ) : null}
    </ComposerSheet>
  );
}

export function AutomationDetailPane(props: AutomationDetailProps) {
  return <AutomationDetailBody {...props} />;
}

const styles = StyleSheet.create({
  host: {
    flex: 1,
  },
});
