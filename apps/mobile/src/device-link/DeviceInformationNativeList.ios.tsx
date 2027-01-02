import { useRef, useState, type ComponentProps } from 'react';
import { DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS } from '@cindy/device-link';
import {
  Button,
  HStack,
  Host,
  Image,
  LabeledContent,
  List,
  Picker,
  ProgressView,
  RNHostView,
  Section,
  Spacer,
  Text,
  Toggle,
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
  listSectionMargins,
  listSectionSpacing,
  listStyle,
  monospacedDigit,
  padding,
  pickerStyle,
  refreshable,
  scrollContentBackground,
  shapes,
  tag,
  textSelection,
  tint,
  truncationMode,
} from '@expo/ui/swift-ui/modifiers';
import { Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useTheme } from '@/theme';
import { iconSize, spacing } from '@/theme/tokens';
import type { DeviceInformationNativeListProps } from './DeviceInformationNativeList.types';
import type { MobilePeerUpdatePolicyPatch, PeerUpdateEntry } from './peerAppUpdateStore';

const sectionMargins = [listSectionMargins({ edges: 'horizontal', length: spacing.lg })];
const cardInset = Number.parseInt(String(Platform.Version), 10) >= 26 ? spacing.md : 0;
const cardSectionMargins = [listSectionMargins({ edges: 'horizontal', length: spacing.lg - cardInset })];
const cardRow = [
  listRowBackground('transparent'),
  listRowInsets({ top: spacing.xs, bottom: spacing.xs, leading: cardInset, trailing: cardInset }),
];

export function DeviceInformationNativeList({
  glyph,
  title,
  subtitle,
  statusText,
  power,
  remoteControl,
  remoteControlFooter,
  powerActions,
  powerActionsTitle,
  powerActionsFooter,
  powerActionsPlacement = 'bottom',
  onOpenRemoteTerminal,
  onImportSessions,
  onOpenProviderShares,
  onOpenMcpServers,
  update,
  agentNetUpgrade,
  liveStatus,
  appVersion,
  fields,
  busy,
  onEditIcon,
  onRename,
  onDelete,
  onRefresh,
}: DeviceInformationNativeListProps) {
  const { t, i18n } = useTranslation();
  const { mode, colors } = useTheme();
  const secondary = foregroundStyle({ type: 'hierarchical', style: 'secondary' });
  const tertiary = foregroundStyle({ type: 'hierarchical', style: 'tertiary' });
  const clearRow = [
    listRowBackground('transparent'),
    listRowInsets({ top: 0, bottom: 0, leading: 0, trailing: 0 }),
  ];
  const [policySaving, setPolicySaving] = useState(false);
  const [policyFailed, setPolicyFailed] = useState(false);
  const policySavingRef = useRef(false);
  const saveUpdatePolicy = update?.onSavePolicy;

  async function onChangePolicy(patch: MobilePeerUpdatePolicyPatch) {
    if (!saveUpdatePolicy || policySavingRef.current) return;
    policySavingRef.current = true;
    setPolicySaving(true);
    setPolicyFailed(false);
    try {
      setPolicyFailed(!await saveUpdatePolicy(patch));
    } finally {
      policySavingRef.current = false;
      setPolicySaving(false);
    }
  }

  const updateEntry: PeerUpdateEntry | undefined = update?.submitting && update.entry?.kind === 'available'
    ? {
        kind: 'updating',
        phase: 'downloading',
        currentVersion: update.entry.currentVersion,
        targetVersion: update.entry.targetVersion,
      }
    : update?.entry;
  const versionEntry: PeerUpdateEntry | undefined = update?.submitting ? updateEntry : appVersion.entry;

  const verifiedAt = updateEntry?.kind === 'available' || updateEntry?.kind === 'up-to-date'
    ? updateEntry.verifiedAt : undefined;
  const verifiedTime = verifiedAt === undefined ? null : new Date(verifiedAt).toLocaleString(i18n.language, {
    dateStyle: 'short',
    timeStyle: 'medium',
  });
  const updateIssue = update?.blocked ?? (
    updateEntry?.kind === 'unsupported'
      ? t('devices.management.peerUpdate.unsupported')
      : updateEntry?.kind === 'unavailable'
        ? t(updateProblemKey(updateEntry.reason))
        : null
  );
  const showingChecking = !updateIssue
    && updateEntry?.kind !== 'available'
    && updateEntry?.kind !== 'updating'
    && !(updateEntry?.kind === 'up-to-date' && verifiedTime !== null);
  const runningVersion = updateEntry && 'currentVersion' in updateEntry ? updateEntry.currentVersion : null;
  const updateMetaLine = update
    ? [
        runningVersion && updateEntry?.kind !== 'updating' && updateEntry?.kind !== 'available'
          ? t('devices.management.peerUpdate.currentVersion', { version: runningVersion }) : null,
        verifiedTime ? t('devices.management.peerUpdate.verifiedAt', { time: verifiedTime }) : null,
        update.policy?.autoRelaunchOnIdle && update.policy.timeZone
          ? t('devices.management.peerUpdate.desktopTimeZone', { zone: update.policy.timeZone }) : null,
      ].filter((part): part is string => Boolean(part)).join(' · ') || null
    : null;
  const updateFootnotes = update
    ? [
        updateEntry?.kind === 'updating' ? t('devices.management.peerUpdate.updatingFooter') : null,
        updateEntry?.kind === 'available' && updateEntry.busy
          ? t('devices.management.peerUpdate.confirm.busyWarning')
          : null,
        updateEntry?.kind === 'available' && updateEntry.legacyChannel
          ? t('devices.management.peerUpdate.legacyChannel') : null,
        updateMetaLine,
        update.feedback,
      ].filter((line): line is string => Boolean(line))
    : [];
  const policyFeedbackText = policySaving
    ? t('devices.management.peerUpdate.savingPolicy')
    : policyFailed
      ? t('devices.management.peerUpdate.policyUnverified')
      : null;
  const updateFooter = updateFootnotes.length > 0 && policyFeedbackText ? (
    <VStack alignment="leading" spacing={spacing.xs}>
      <Text testID="deviceInformation.peerUpdate.feedback">{updateFootnotes.join('\n')}</Text>
      <Text
        modifiers={[policyFailed ? foregroundStyle(colors.destructive) : secondary]}
        testID="deviceInformation.peerUpdate.policyFeedback"
      >
        {policyFeedbackText}
      </Text>
    </VStack>
  ) : policyFeedbackText ? (
    <Text
      modifiers={[policyFailed ? foregroundStyle(colors.destructive) : secondary]}
      testID="deviceInformation.peerUpdate.policyFeedback"
    >
      {policyFeedbackText}
    </Text>
  ) : updateFootnotes.length > 0 ? (
    <Text testID="deviceInformation.peerUpdate.feedback">{updateFootnotes.join('\n')}</Text>
  ) : undefined;
  const powerActionsSection = powerActions || powerActionsFooter ? (
    <Section
      modifiers={sectionMargins}
      footer={powerActionsFooter ? (
        <Text testID="deviceInformation.power.feedback">{powerActionsFooter}</Text>
      ) : undefined}
      title={powerActionsTitle ?? t('devices.management.wol.powerSectionTitle')}
    >
      {powerActions ? (
        <VStack modifiers={clearRow}>
          <RNHostView matchContents={{ vertical: true }}>{powerActions}</RNHostView>
        </VStack>
      ) : null}
    </Section>
  ) : null;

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
        <Section modifiers={cardSectionMargins}>
          <HStack
            spacing={spacing.lg}
            alignment="center"
            modifiers={[...cardRow, frame({ maxWidth: Infinity, alignment: 'leading' })]}
            testID="deviceInformation.hero"
          >
            <RNHostView matchContents>{glyph}</RNHostView>
            <VStack alignment="leading" spacing={spacing.xs}>
              <Text modifiers={[font({ textStyle: 'title2', weight: 'semibold' }), lineLimit(2)]}>
                {title}
              </Text>
              <Text modifiers={[font({ textStyle: 'subheadline' }), secondary, lineLimit(1)]}>
                {subtitle}
              </Text>
              <HStack spacing={spacing.sm} alignment="center">
                <Text modifiers={[font({ textStyle: 'footnote' }), tertiary, lineLimit(2)]}>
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
        </Section>

        {update ? (
          <Section
            modifiers={sectionMargins}
            header={(
              <HStack alignment="center">
                <Text>{t('devices.management.peerUpdate.sectionTitle')}</Text>
                <Spacer />
                {updateEntry?.kind !== 'updating' && !update.submitting ? (
                  showingChecking ? (
                    <ProgressView modifiers={[controlSize('small'), frame({ width: 44, height: 28 })]} />
                  ) : update.onCheckAgain ? (
                    <Button
                      label={updateIssue ? t('devices.management.retry') : t('devices.management.liveStatus.refreshShort')}
                      systemImage="arrow.clockwise"
                      onPress={() => {
                        setPolicyFailed(false);
                        update.onCheckAgain?.();
                      }}
                      modifiers={[
                        buttonStyle('borderless'),
                        controlSize('small'),
                        tint(colors.textSecondary),
                        font({ textStyle: 'footnote', weight: 'medium' }),
                        frame({ minHeight: 28 }),
                        accessibilityLabel(t('devices.management.peerUpdate.recheckA11y')),
                      ]}
                      testID="deviceInformation.peerUpdate.checkAgain"
                    />
                  ) : null
                ) : null}
              </HStack>
            )}
            footer={updateFooter}
          >
            {updateEntry?.kind === 'available' ? (
              <HStack spacing={spacing.md} alignment="center" testID="deviceInformation.peerUpdate.available">
                <Image systemName="arrow.up.circle.fill" size={iconSize.xl} color={colors.textPrimary} />
                <VStack alignment="leading" spacing={2}>
                  <Text modifiers={[font({ textStyle: 'body', weight: 'medium' }), lineLimit(1)]}>
                    {t(updateEntry.legacyChannel && updateEntry.ready
                      ? 'devices.management.peerUpdate.downloadedTitle'
                      : 'devices.management.peerUpdate.availableTitle', { version: updateEntry.targetVersion })}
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
            ) : (
              <Text
                modifiers={showingChecking ? [secondary] : undefined}
                testID="deviceInformation.peerUpdate.result"
              >
                {updateIssue ?? (showingChecking
                  ? t('devices.management.peerUpdate.checking')
                  : t('devices.management.peerUpdate.noAvailableNow'))}
              </Text>
            )}
            <IdleUpdatePolicyRows
              policy={update.policy}
              saving={policySaving}
              onChange={onChangePolicy}
            />
          </Section>
        ) : null}

        {agentNetUpgrade ? (
          <Section modifiers={cardSectionMargins}>
            <VStack modifiers={cardRow}>
              <RNHostView matchContents={{ vertical: true }}>{agentNetUpgrade}</RNHostView>
            </VStack>
          </Section>
        ) : null}

        {remoteControl ? (
          <Section
            modifiers={sectionMargins}
            footer={remoteControlFooter ? (
              <Text testID="deviceInformation.control.feedback">{remoteControlFooter}</Text>
            ) : undefined}
          >
            <VStack modifiers={clearRow}>
              <RNHostView matchContents={{ vertical: true }}>{remoteControl}</RNHostView>
            </VStack>
          </Section>
        ) : null}

        {powerActionsPlacement === 'top' ? powerActionsSection : null}

        {liveStatus ? (
          <Section
            modifiers={cardSectionMargins}
            header={<Text modifiers={[padding({ leading: cardInset })]}>{t('devices.management.liveStatus.sectionTitle')}</Text>}
          >
            <VStack modifiers={cardRow}>
              <RNHostView matchContents={{ vertical: true }}>{liveStatus}</RNHostView>
            </VStack>
          </Section>
        ) : null}

        <Section modifiers={sectionMargins} title={t('devices.management.systemSection')}>
          <AppVersionRow {...appVersion} entry={versionEntry} />
          {fields.map(({ key, label, value }) => (
            <LabeledContent key={key} label={label} testID={`deviceInformation.field.${key}`}>
              <Text
                modifiers={key === 'deviceId'
                  ? [secondary, lineLimit(1), truncationMode('middle'), textSelection(true), font({ textStyle: 'footnote' }), monospacedDigit()]
                  : key === 'connection'
                    ? [secondary, lineLimit(2), monospacedDigit()]
                    : [secondary, lineLimit(2)]}
              >
                {value}
              </Text>
            </LabeledContent>
          ))}
        </Section>

        {(onOpenRemoteTerminal || onImportSessions || onOpenProviderShares || onOpenMcpServers) ? (
          <Section modifiers={sectionMargins} title={t('devices.management.manageSection')}>
            {onOpenRemoteTerminal ? (
              <ManageRow
                colors={colors}
                disabled={busy}
                label={t('remoteTerminal.title')}
                onPress={onOpenRemoteTerminal}
                systemImage="terminal"
                testID="deviceInformation.remoteTerminal"
              />
            ) : null}
            {onImportSessions ? (
              <ManageRow
                colors={colors}
                disabled={busy}
                label={t('devices.sessionImport.entry')}
                onPress={onImportSessions}
                systemImage="square.and.arrow.down"
                testID="deviceInformation.sessionImport"
              />
            ) : null}
            {onOpenProviderShares ? (
              <ManageRow
                colors={colors}
                disabled={busy}
                label={t('providerShare.manage.list.title')}
                onPress={onOpenProviderShares}
                systemImage="person.2"
                testID="deviceInformation.providerShares"
              />
            ) : null}
            {onOpenMcpServers ? (
              <ManageRow
                colors={colors}
                disabled={busy}
                label={t('settings.mcp.title')}
                onPress={onOpenMcpServers}
                systemImage="puzzlepiece.extension"
                testID="deviceInformation.mcpServers"
              />
            ) : null}
          </Section>
        ) : null}

        {powerActionsPlacement !== 'top' ? powerActionsSection : null}

        <Section modifiers={sectionMargins}>
          {onEditIcon ? (
            <ManageRow
              colors={colors}
              disabled={busy}
              label={t('devices.management.iconEditor.edit')}
              onPress={onEditIcon}
              systemImage="paintbrush"
              testID="deviceInformation.editIcon"
            />
          ) : null}
          <ManageRow
            colors={colors}
            disabled={busy}
            label={t('devices.list.menu.renameDevice')}
            onPress={onRename}
            systemImage="pencil"
            testID="deviceInformation.rename"
          />
        </Section>

        <Section modifiers={sectionMargins}>
          <ManageRow
            chevron={false}
            colors={colors}
            destructive
            disabled={busy}
            label={t('devices.management.deleteDevice')}
            onPress={onDelete}
            systemImage="trash"
            testID="deviceInformation.delete"
          />
        </Section>
      </List>
    </Host>
  );
}

function ManageRow({
  label,
  systemImage,
  chevron = true,
  destructive = false,
  disabled: isDisabled,
  onPress,
  testID,
  colors,
}: {
  label: string;
  systemImage: NonNullable<ComponentProps<typeof Image>['systemName']>;
  chevron?: boolean;
  destructive?: boolean;
  disabled: boolean;
  onPress(): void;
  testID: string;
  colors: {
    textPrimary: string;
    textSecondary: string;
    textTertiary: string;
    destructive: string;
  };
}) {
  return (
    <Button
      onPress={onPress}
      role={destructive ? 'destructive' : undefined}
      modifiers={[disabled(isDisabled), accessibilityLabel(label)]}
      testID={testID}
    >
      <HStack
        alignment="center"
        spacing={spacing.md}
        modifiers={[frame({ maxWidth: Infinity, alignment: 'leading' }), contentShape(shapes.rectangle())]}
      >
        <Image
          systemName={systemImage}
          size={iconSize.md}
          color={destructive ? colors.destructive : colors.textSecondary}
          modifiers={[frame({ width: 22 })]}
        />
        <Text
          modifiers={[
            font({ textStyle: 'body' }),
            foregroundStyle(destructive ? colors.destructive : colors.textPrimary),
            lineLimit(1),
          ]}
        >
          {label}
        </Text>
        <Spacer />
        {chevron ? (
          <Image
            systemName="chevron.right"
            size={iconSize.xs}
            color={colors.textTertiary}
          />
        ) : null}
      </HStack>
    </Button>
  );
}

function updateProblemKey(reason: string | undefined): string {
  switch (reason) {
    case 'ACCESS_REVOKED': return 'devices.presentation.deviceList.status.accessRevoked';
    case 'REMOTE_DISABLED': return 'devices.presentation.deviceList.status.remoteDisabled';
    case 'legacy_channel_unverified': return 'devices.management.peerUpdate.legacyChannel';
    case 'DEVICE_OFFLINE': return 'devices.management.peerUpdate.computerOffline';
    case 'restart_unverified':
    case 'running_previous_version': return 'devices.management.peerUpdate.restartUnverified';
    case 'manual_download':
    case 'relaunch_not_started':
    case 'relaunch_cancelled': return 'devices.management.peerUpdate.installUnverified';
    default: return 'devices.management.peerUpdate.checkFailed';
  }
}

function IdleUpdatePolicyRows({
  policy,
  saving,
  onChange,
}: {
  policy: NonNullable<DeviceInformationNativeListProps['update']>['policy'];
  saving: boolean;
  onChange: (patch: MobilePeerUpdatePolicyPatch) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const window = policy?.autoUpdateWindow;

  return (
    <>
      {policy ? (
        <Toggle
          label={t('devices.management.peerUpdate.idleInstall')}
          isOn={policy.autoRelaunchOnIdle}
          onIsOnChange={(value) => void onChange({ autoRelaunchOnIdle: value })}
          modifiers={[tint(colors.inputCaret), disabled(saving)]}
          testID="deviceInformation.peerUpdate.idleInstall"
        />
      ) : null}
      {policy?.autoRelaunchOnIdle && policy.timeZone ? (
        <>
          <Picker<string>
            label={t('devices.management.peerUpdate.windowStart')}
            selection={window ? String(window.startHour) : 'any'}
            onSelectionChange={(hour) => void onChange({
              autoUpdateWindow: hour === 'any' ? null : {
                startHour: Number(hour),
                durationHours: window?.durationHours ?? DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS,
              },
            })}
            modifiers={[pickerStyle('menu'), tint(colors.textSecondary), disabled(saving)]}
            testID="deviceInformation.peerUpdate.windowStart"
          >
            <Text modifiers={[tag('any')]}>{t('devices.management.peerUpdate.anyTime')}</Text>
            {Array.from({ length: 24 }, (_, hour) => (
              <Text key={hour} modifiers={[tag(String(hour))]}>{String(hour).padStart(2, '0') + ':00'}</Text>
            ))}
          </Picker>
          {window ? (
            <Picker<string>
              label={t('devices.management.peerUpdate.windowDuration')}
              selection={String(window.durationHours)}
              onSelectionChange={(hours) => void onChange({
                autoUpdateWindow: { startHour: window.startHour, durationHours: Number(hours) },
              })}
              modifiers={[pickerStyle('menu'), tint(colors.textSecondary), disabled(saving)]}
              testID="deviceInformation.peerUpdate.windowDuration"
            >
              {Array.from({ length: 24 }, (_, index) => index + 1).map((hours) => (
                <Text key={hours} modifiers={[tag(String(hours))]}>
                  {t('devices.management.peerUpdate.windowHours', { count: hours })}
                </Text>
              ))}
            </Picker>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function AppVersionRow({
  value,
  eligible,
  entry,
  onRequestUpdate,
}: DeviceInformationNativeListProps['appVersion']) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const secondary = foregroundStyle({ type: 'hierarchical', style: 'secondary' });
  const label = t('devices.management.fields.appVersion');
  const live = eligible && entry && entry.kind !== 'unsupported' ? entry : null;

  const trailing = !live || live.kind === 'unavailable' || live.kind === 'checking' ? (
    <Text modifiers={[secondary, monospacedDigit(), lineLimit(1)]}>{value}</Text>
  ) : live.kind === 'updating' || live.kind === 'up-to-date' ? (
    <Text modifiers={[secondary, monospacedDigit(), lineLimit(1)]}>{live.currentVersion}</Text>
  ) : (
    <HStack spacing={spacing.xs} alignment="center">
      <Image systemName="arrow.up.circle.fill" size={iconSize.sm} color={colors.textSecondary} />
      <Text modifiers={[foregroundStyle(colors.textPrimary), monospacedDigit(), lineLimit(1)]}>
        {`${live.currentVersion} → ${live.targetVersion}`}
      </Text>
    </HStack>
  );

  const row = (
    <LabeledContent label={label}>
      {trailing}
    </LabeledContent>
  );

  if (live?.kind !== 'available') {
    return <VStack testID="deviceInformation.field.appVersion">{row}</VStack>;
  }
  return (
    <Button
      onPress={onRequestUpdate}
      modifiers={[
        buttonStyle('plain'),
        contentShape(shapes.rectangle()),
        accessibilityLabel(t('devices.management.peerUpdate.actionA11y', { version: live.targetVersion })),
      ]}
      testID="deviceInformation.field.appVersion"
    >
      {row}
    </Button>
  );
}
