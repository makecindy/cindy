import { useCallback, useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import * as ProjectPickerIconModule from './ProjectPickerIcon';
import { deviceDisplayName } from '@/device-link/deviceName';
import { NativeErrorNotice } from '@/components/NativeErrorNotice.ios';
import { Button, ContextMenu, HStack, Image, Picker, ProgressView, RNHostView, Spacer, SwipeActions, Text, TextField, Toggle, useNativeState, type TextFieldRef } from '@expo/ui/swift-ui';
import { accessibilityLabel, autocorrectionDisabled, background, buttonStyle, contentShape, controlSize, disabled, font, foregroundStyle, frame, onSubmit, pickerStyle, shapes, submitLabel, tag, textFieldStyle, textInputAutocapitalization, tint } from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { workspacePathsEqual } from './workspaceSelection';
import { iconSize, useTheme } from '@/theme';
import { ComposerSheet } from './ComposerSheet';
import { ComposerNativeRow } from './ComposerNativeRow';
import { ComposerNativeSection as Section } from './ComposerNativeSection';
import { newSessionText } from './newSessionMessages';
import { useNativeGlassButtonStyle } from "@/platform/chrome/nativeGlassButtonStyle.ios";
import type { NewTaskSelectionSheetProps } from './NewTaskSelectionSheet';

export function NewTaskSelectionSheet(p: NewTaskSelectionSheetProps) {
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const glassStyle = useNativeGlassButtonStyle({ prominent: true });
  const [closingPage, setClosingPage] = useState<NewTaskSelectionSheetProps['page']>(p.page);
  useEffect(() => {
    if (p.page !== null) setClosingPage(p.page);
  }, [p.page]);
  const handleClosed = useCallback(() => {
    setClosingPage(null);
    p.onClosed?.();
  }, [p.onClosed]);
  const renderedPage = p.page ?? closingPage;
  const readIconSpecs = Object.prototype.hasOwnProperty.call(ProjectPickerIconModule, 'useProjectPickerIconSpecs')
    ? ProjectPickerIconModule.useProjectPickerIconSpecs
    : null;
  const resolveLetterColors = Object.prototype.hasOwnProperty.call(ProjectPickerIconModule, 'resolveNativeProjectLetterColors')
    ? ProjectPickerIconModule.resolveNativeProjectLetterColors
    : null;
  const workspaceIconSpecs = readIconSpecs
    ? readIconSpecs(p.selectedDeviceId, p.workspaces, renderedPage === 'workspace')
    : null;
  const browsing = renderedPage === 'directory';
  const unavailable = p.busy || p.loading;
  const searchText = useNativeState(p.workspaceQuery ?? '');
  useEffect(() => {
    if (searchText.get() !== (p.workspaceQuery ?? '')) searchText.set(p.workspaceQuery ?? '');
  }, [searchText, p.workspaceQuery]);
  const nativeDirectoryText = useNativeState(p.directoryInputValue ?? '');
  const directoryInputRef = useRef<TextFieldRef>(null);
  useEffect(() => {
    const next = p.directoryInputValue ?? '';
    if (nativeDirectoryText.get() !== next) nativeDirectoryText.set(next);
  }, [nativeDirectoryText, p.directoryInputValue]);
  const [delayedLoading, setDelayedLoading] = useState(false);
  useEffect(() => {
    if (!browsing || !p.loading) {
      setDelayedLoading(false);
      return;
    }
    const timer = setTimeout(() => setDelayedLoading(true), 180);
    return () => clearTimeout(timer);
  }, [browsing, p.loading]);
  const browseVisualDisabled = p.busy || delayedLoading;
  const workspaceUnavailable = p.busy || !!p.workspaceLoading;
  const displayError = p.error || p.actionError;
  const icon = (name: 'laptopcomputer' | 'folder' | 'bubble.left' | 'folder.badge.plus' | 'chevron.right' | 'arrow.up') =>
    <Image systemName={name} size={iconSize.lg} />;
  return (
    <ComposerSheet
      visible={p.page !== null}
      onClose={p.onClose}
      onClosed={handleClosed}
      onBack={browsing ? p.onBack : undefined}
      backLabel={t('shared.back')}
      title={renderedPage === 'workspace' && p.workspaceTitle ? p.workspaceTitle : t(renderedPage === 'device' ? 'session.new.selectControlledDevice' : browsing ? 'session.new.chooseOtherFolder' : 'session.new.selectWorkspace')}
      testID="newSession.selectionSheet"
      nativeContent
      preventDismiss={p.busy}
      footer={browsing ? (
        <Button
          onPress={() => { if (p.path && !unavailable && !p.error) p.onChoose(p.path); }}
          modifiers={[...glassStyle, disabled(unavailable || !p.path || !!p.error)]}
          testID="newSession.remoteBrowseSelectCurrent"
        >
          <Text modifiers={[foregroundStyle(colors.ctaText), frame({ maxWidth: Infinity, minHeight: 44 })]}>{t('session.new.useCurrent')}</Text>
        </Button>
      ) : undefined}
    >
      {renderedPage === 'device' ? <Section>
        {p.devices.map(device => <ComposerNativeRow key={device.deviceId}
          title={deviceDisplayName(device.deviceId, device.name, p.devices)} leading={icon('laptopcomputer')}
          selected={device.deviceId === p.selectedDeviceId} disabled={p.busy}
          onPress={() => p.onDevice(device.deviceId)} testID="newSession.deviceOption" />)}
      </Section> : renderedPage === 'workspace' ? <>
        {p.onWorkspaceQuery ? <Section>
          <TextField text={searchText} onTextChange={p.onWorkspaceQuery} placeholder={t('devices.list.a11y.openSearch')}
            modifiers={[frame({ maxWidth: Infinity, minHeight: 44 }), textFieldStyle('plain'),
              textInputAutocapitalization('never'), autocorrectionDisabled(true)]} />
        </Section> : null}
        {p.workspaceLoading ? <Section><ProgressView /></Section> : null}
        {displayError ? <Section><NativeErrorNotice message={displayError} /></Section> : null}
        <Section>
          <ComposerNativeRow title={t('session.new.workspaceDialogue')} leading={icon('bubble.left')}
            selected={p.workspaceKind === 'dialogue'} disabled={workspaceUnavailable}
            onPress={p.onDialogue} testID="newSession.workspaceDialogueOption" />
        </Section>
        {p.workspaces.length ? <Section>
          {p.workspaces.map((workspace, workspaceIndex) => {
            const canRemove = Boolean(workspace.removable && p.onRemoveWorkspace);
            const missingDir = workspace.exists === false;
            const removeAction = () => {
              if (!workspaceUnavailable) p.onRemoveWorkspace?.(workspace.workingDir);
            };
            const iconSpec = workspaceIconSpecs?.[workspaceIndex];
            const leadingIcon = iconSpec?.kind === 'letters' && resolveLetterColors ? (() => {
              const badge = resolveLetterColors(colors, mode, iconSpec.color);
              return (
                <Text
                  modifiers={[
                    frame({ width: 24, height: 24 }),
                    font({ size: 11, weight: 'semibold' }),
                    foregroundStyle(badge.foreground),
                    background(badge.background, shapes.roundedRectangle({ cornerRadius: 6 })),
                  ]}
                >
                  {iconSpec.text}
                </Text>
              );
            })() : iconSpec?.kind === 'emoji' ? (
              <Text
                modifiers={[
                  frame({ width: 24, height: 24 }),
                  font({ size: 17 }),
                ]}
              >
                {iconSpec.text}
              </Text>
            ) : (
              <RNHostView matchContents>
                <View style={{ width: 24, height: 24 }}>
                  <ProjectPickerIconModule.ProjectPickerIcon deviceId={p.selectedDeviceId} workingDir={workspace.workingDir} title={workspace.title} />
                </View>
              </RNHostView>
            );
            const row = (
              <HStack key={workspace.workingDir} spacing={0}>
                <ComposerNativeRow
                  title={workspace.title}
                  subtitle={missingDir ? `${t('session.new.recentDirMissing')} · ${workspace.workingDir}` : workspace.workingDir}
                  leading={leadingIcon}
                  selected={p.workspaceKind === 'project' && workspacePathsEqual(p.workingDir, workspace.workingDir)}
                  disabled={workspaceUnavailable || workspace.disabled || missingDir}
                  onPress={() => {
                    if (!missingDir) p.onProject(workspace.workingDir);
                  }}
                  testID="newSession.workspaceProjectOption"
                />
                {canRemove && missingDir ? (
                  <Button
                    onPress={removeAction}
                    modifiers={[
                      buttonStyle('borderless'),
                      disabled(workspaceUnavailable),
                      accessibilityLabel(t('session.new.removeRecentDir', { name: workspace.title })),
                    ]}
                    testID="newSession.workspaceProjectRemove"
                  >
                    <HStack
                      modifiers={[
                        frame({ width: 44, height: 44 }),
                        contentShape(shapes.rectangle()),
                      ]}
                    >
                      <Image
                        systemName="xmark.circle"
                        size={iconSize.md}
                        modifiers={[foregroundStyle(colors.textTertiary)]}
                      />
                    </HStack>
                  </Button>
                ) : null}
              </HStack>
            );
            const pinned = p.isPinned?.(workspace.workingDir);
            if (!canRemove && (!p.onPin || missingDir)) return row;
            return (
              <SwipeActions key={workspace.workingDir}>
                <ContextMenu>
                  <ContextMenu.Trigger>{row}</ContextMenu.Trigger>
                  <ContextMenu.Items>
                    {p.onPin && !missingDir ? <Button
                      systemImage={pinned ? 'pin.slash' : 'pin'}
                      label={t(pinned ? 'session.menu.unpin' : 'session.menu.pin')}
                      onPress={() => p.onPin?.(workspace.workingDir)}
                      modifiers={[disabled(workspaceUnavailable)]}
                    /> : null}
                    {canRemove ? <Button
                      role="destructive"
                      systemImage="trash"
                      label={t('session.new.removeRecentDirAction')}
                      onPress={removeAction}
                      modifiers={[disabled(workspaceUnavailable)]}
                    /> : null}
                  </ContextMenu.Items>
                </ContextMenu>
                {canRemove ? <SwipeActions.Actions edge="trailing" allowsFullSwipe={false}>
                  <Button
                    role="destructive"
                    systemImage="trash"
                    label={t('session.new.removeRecentDirAction')}
                    onPress={removeAction}
                    modifiers={[disabled(workspaceUnavailable)]}
                  />
                </SwipeActions.Actions> : null}
              </SwipeActions>
            );
          })}
        </Section> : null}
        {p.workspaceListIncomplete && p.onRetryWorkspaceList ? <Section>
          <HStack spacing={8} testID="newSession.projectListIncomplete">
            <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
              {t('session.new.projectListIncomplete')}
            </Text>
            <Spacer />
            <Button
              label={t('session.new.projectListRetry')}
              onPress={p.onRetryWorkspaceList}
              modifiers={[
                buttonStyle('borderless'),
                disabled(!!p.workspaceListRefreshing),
                accessibilityLabel(t('session.new.projectListRetryLabel')),
              ]}
              testID="newSession.projectListRetry"
            />
          </HStack>
        </Section> : null}
        <Section>
          <ComposerNativeRow title={p.browseLabel ?? t('session.new.chooseOtherFolder')} leading={icon('folder.badge.plus')}
            accessory={icon('chevron.right')} disabled={workspaceUnavailable} onPress={p.onBrowse} testID="newSession.workspaceBrowseOption" />
        </Section>
      </> : browsing ? <>
        {p.onDirectoryInputChange ? (
          <Section>
            <HStack spacing={8}>
              <TextField
                ref={directoryInputRef}
                text={nativeDirectoryText}
                placeholder={p.directoryInputPlaceholder ?? ''}
                onTextChange={p.onDirectoryInputChange}
                testID="newSession.remoteBrowsePathInput"
                modifiers={[
                  frame({ maxWidth: Infinity, minHeight: 44 }),
                  textFieldStyle('plain'),
                  font({ textStyle: 'body' }),
                  foregroundStyle(colors.textPrimary),
                  submitLabel('go'),
                  onSubmit(() => {
                    void directoryInputRef.current?.blur();
                    p.onDirectoryInputSubmit?.();
                  }),
                  autocorrectionDisabled(true),
                  textInputAutocapitalization('never'),
                  ...(p.directoryInputPlaceholder ? [accessibilityLabel(p.directoryInputPlaceholder)] : []),
                ]}
              >
                {p.directoryInputPlaceholder ? (
                  <TextField.Placeholder>
                    <Text modifiers={[foregroundStyle(colors.textPlaceholder)]}>
                      {p.directoryInputPlaceholder}
                    </Text>
                  </TextField.Placeholder>
                ) : null}
              </TextField>
              {p.directoryInputValue ? (
                <Button
                  onPress={() => {
                    nativeDirectoryText.set('');
                    p.onDirectoryInputChange?.('');
                  }}
                  modifiers={[
                    buttonStyle('borderless'),
                    accessibilityLabel(t('shared.clear')),
                    frame({ width: 44, height: 44 }),
                    contentShape(shapes.rectangle()),
                  ]}
                >
                  <Image
                    systemName="xmark.circle.fill"
                    size={iconSize.sm}
                    modifiers={[foregroundStyle(colors.textSecondary)]}
                  />
                </Button>
              ) : null}
            </HStack>
          </Section>
        ) : p.directoryInput ? (
          <Section>
            <HStack modifiers={[frame({ maxWidth: Infinity, minHeight: 48 })]}>
              <RNHostView>{p.directoryInput}</RNHostView>
            </HStack>
          </Section>
        ) : null}
        <Section>
          <HStack spacing={8}>
            <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}
              testID="newSession.remoteBrowseCurrentPath">{p.path || t('session.new.readingRemoteDir')}</Text>
            <Spacer />
            {delayedLoading ? <ProgressView modifiers={[controlSize('mini')]} /> : null}
          </HStack>
          <ComposerNativeRow title={t('session.new.parentDir')} leading={icon('arrow.up')}
            disabled={!p.parent || browseVisualDisabled} onPress={() => { if (p.parent && !unavailable) p.onEnter(p.parent); }}
            testID="newSession.remoteBrowseParentButton" />
          {p.drives.length ? <Picker label={t('session.new.drive')}
            selection={p.drives.find(drive => drive.current)?.path ?? ''}
            onSelectionChange={(next: string) => { if (next && !unavailable) p.onEnter(next); }}
            modifiers={[pickerStyle('menu'), disabled(browseVisualDisabled)]} testID="newSession.remoteBrowseDrivePicker">
            {p.drives.map(drive => <Text key={drive.path} modifiers={[tag(drive.path)]}>{drive.name}</Text>)}
          </Picker> : null}
          <Toggle label={newSessionText('showHiddenDirectories')} isOn={p.showHidden}
            onIsOnChange={p.onShowHidden} modifiers={[disabled(p.busy), tint(colors.inputCaret)]} testID="newSession.remoteBrowseShowHidden" />
        </Section>
        {displayError ? <Section><NativeErrorNotice message={displayError} /></Section> : null}
        {p.entries.length > 0 || (!p.path && p.loading) || (!p.loading && !displayError) ? (
          <Section>
            {!p.path && p.loading && p.entries.length === 0 ? <ProgressView /> : null}
            {!p.loading && !displayError && p.entries.length === 0 ? <Text>{newSessionText('emptyDirectory')}</Text> : null}
            {p.entries.map(entry => <ComposerNativeRow key={entry.path} title={entry.name}
              leading={icon('folder')} accessory={icon('chevron.right')} disabled={browseVisualDisabled}
              onPress={() => { if (!unavailable) p.onEnter(entry.path); }} testID="newSession.remoteBrowseEnterEntry" />)}
          </Section>
        ) : null}
      </> : null}
    </ComposerSheet>
  );
}
