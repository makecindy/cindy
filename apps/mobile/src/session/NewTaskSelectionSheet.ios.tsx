import { View } from 'react-native';
import { ProjectPickerIcon } from './ProjectPickerIcon';
import { deviceDisplayName } from '@/device-link/deviceName';
import { NativeErrorNotice } from '@/components/NativeErrorNotice.ios';
import { Button, Image, Picker, ProgressView, RNHostView, Text, Toggle } from '@expo/ui/swift-ui';
import { disabled, font, foregroundStyle, frame, onLongPressGesture, pickerStyle, tag, tint } from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import { workspacePathsEqual } from './workspaceSelection';
import { iconSize, useTheme } from '@/theme';
import { ComposerSheet } from './ComposerSheet';
import { ComposerNativeRow } from './ComposerNativeRow';
import { ComposerNativeSection as Section } from './ComposerNativeSection';
import { newSessionText } from './newSessionMessages';
import { useNativeGlassButtonStyle } from "@/platform/chrome/nativeGlassButtonStyle.ios";
import type { NewTaskSelectionSheetProps } from './NewTaskSelectionSheet';

/** One full-width native presentation, including navigation into remote folders. */
export function NewTaskSelectionSheet(p: NewTaskSelectionSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const glassStyle = useNativeGlassButtonStyle({ prominent: true });
  const browsing = p.page === 'directory';
  const unavailable = p.busy || p.loading;
  const workspaceUnavailable = p.busy || !!p.workspaceLoading;
  const displayError = p.error || p.actionError;
  const icon = (name: 'laptopcomputer' | 'folder' | 'bubble.left' | 'folder.badge.plus' | 'chevron.right' | 'arrow.up') =>
    <Image systemName={name} size={iconSize.lg} />;
  return (
    <ComposerSheet
      visible={p.page !== null}
      onClose={p.onClose}
      onClosed={p.onClosed}
      onBack={browsing ? p.onBack : undefined}
      backLabel={t('shared.back')}
      title={p.page === 'workspace' && p.workspaceTitle ? p.workspaceTitle : t(p.page === 'device' ? 'session.new.selectControlledDevice' : browsing ? 'session.new.chooseOtherFolder' : 'session.new.selectWorkspace')}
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
      {p.page === 'device' ? <Section>
        {p.devices.map(device => <ComposerNativeRow key={device.deviceId}
          title={deviceDisplayName(device.deviceId, device.name, p.devices)} leading={icon('laptopcomputer')}
          selected={device.deviceId === p.selectedDeviceId} disabled={p.busy}
          onPress={() => p.onDevice(device.deviceId)} testID="newSession.deviceOption" />)}
      </Section> : p.page === 'workspace' ? <>
        {p.workspaceLoading ? <Section><ProgressView /></Section> : null}
        {displayError ? <Section><NativeErrorNotice message={displayError} /></Section> : null}
        <Section>
          <ComposerNativeRow title={t('session.new.workspaceDialogue')} leading={icon('bubble.left')}
            selected={p.workspaceKind === 'dialogue'} disabled={workspaceUnavailable}
            onPress={p.onDialogue} testID="newSession.workspaceDialogueOption" />
        </Section>
        {p.workspaces.length ? <Section>
          {p.workspaces.map(workspace => {
            const canRemove = Boolean(workspace.removable && p.onRemoveWorkspace);
            const missingDir = workspace.exists === false;
            return (
              <ComposerNativeRow key={workspace.workingDir}
                title={workspace.title}
                subtitle={missingDir ? `${t('session.new.recentDirMissing')} · ${workspace.workingDir}` : workspace.workingDir}
                leading={<RNHostView matchContents>
                  <View style={{ width: 24, height: 24 }}>
                    <ProjectPickerIcon deviceId={p.selectedDeviceId} workingDir={workspace.workingDir} title={workspace.title} />
                  </View>
                </RNHostView>}
                accessory={canRemove && missingDir ? (
                  <Button
                    onPress={() => p.onRemoveWorkspace?.(workspace.workingDir)}
                    modifiers={[disabled(workspaceUnavailable)]}
                    testID="newSession.workspaceProjectRemove"
                  >
                    <Image systemName="xmark.circle" size={iconSize.sm} />
                  </Button>
                ) : undefined}
                modifiers={canRemove && !missingDir ? [
                  onLongPressGesture(() => {
                    if (!workspaceUnavailable) p.onRemoveWorkspace?.(workspace.workingDir);
                  }),
                ] : undefined}
                selected={p.workspaceKind === 'project' && workspacePathsEqual(p.workingDir, workspace.workingDir)}
                disabled={workspaceUnavailable || workspace.disabled} onPress={() => p.onProject(workspace.workingDir)} testID="newSession.workspaceProjectOption" />
            );
          })}
        </Section> : null}
        <Section>
          <ComposerNativeRow title={p.browseLabel ?? t('session.new.chooseOtherFolder')} leading={icon('folder.badge.plus')}
            accessory={icon('chevron.right')} disabled={workspaceUnavailable} onPress={p.onBrowse} testID="newSession.workspaceBrowseOption" />
        </Section>
      </> : browsing ? <>
        {p.directoryInput ? <Section><RNHostView matchContents>{p.directoryInput}</RNHostView></Section> : null}
        <Section>
          <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}
            testID="newSession.remoteBrowseCurrentPath">{p.path || t('session.new.readingRemoteDir')}</Text>
          <ComposerNativeRow title={t('session.new.parentDir')} leading={icon('arrow.up')}
            disabled={!p.parent || unavailable} onPress={() => { if (p.parent) p.onEnter(p.parent); }}
            testID="newSession.remoteBrowseParentButton" />
          {p.drives.length ? <Picker label={t('session.new.drive')}
            selection={p.drives.find(drive => drive.current)?.path ?? ''}
            onSelectionChange={(next: string) => { if (next && !unavailable) p.onEnter(next); }}
            modifiers={[pickerStyle('menu'), disabled(unavailable)]} testID="newSession.remoteBrowseDrivePicker">
            {p.drives.map(drive => <Text key={drive.path} modifiers={[tag(drive.path)]}>{drive.name}</Text>)}
          </Picker> : null}
          <Toggle label={newSessionText('showHiddenDirectories')} isOn={p.showHidden}
            onIsOnChange={p.onShowHidden} modifiers={[disabled(p.busy), tint(colors.inputCaret)]} testID="newSession.remoteBrowseShowHidden" />
        </Section>
        {p.loading ? <Section><ProgressView /></Section> : null}
        {displayError ? <Section><NativeErrorNotice message={displayError} /></Section> : null}
        <Section>
          {!p.loading && !displayError && p.entries.length === 0 ? <Text>{newSessionText('emptyDirectory')}</Text> : null}
          {p.entries.map(entry => <ComposerNativeRow key={entry.path} title={entry.name}
            leading={icon('folder')} accessory={icon('chevron.right')} disabled={unavailable}
            onPress={() => p.onEnter(entry.path)} testID="newSession.remoteBrowseEnterEntry" />)}
        </Section>
      </> : null}
    </ComposerSheet>
  );
}
