import type { TextInputInstance } from 'react-native';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, View } from 'react-native';
import { Check } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { isCloudDeviceId, resolveRemoteText } from '@cindy/device-link';
import {
  BOT_GROUP_MAX_MEMBERS,
  BOT_GROUP_NAME_MAX_CHARS,
  BOT_GROUP_REMOTE_COLLECTION_ID,
} from '@cindy/maker-shared/botGroupChat';
import { useAuth } from '@/auth/AuthContext';
import { Text, TextInput } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { invokeRemoteResourceAction, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { BOT_GROUP_ROW_AVATAR_SIZE, BotGroupAvatar } from './BotGroupAvatars';
import { botGroupActionErrorText } from './botGroupCopy';
import { createdBotGroupId } from './botGroupRemote';
import { FormSheet } from './FormSheet';
import { orderedTeammates } from './teammateNavigation';
import { useHostTeammates } from './useHostTeammates';
import { useCloudGroupCandidates } from './useBotGroupSettingsManagement';
import { chatMemberAvatar } from '@/chat/chatServerClient';
import { botGroupMemberAvatar } from './botGroupRemote';
import { CompanionChoice } from './CompanionChoice';

export function BotGroupCreateSheet(props: {
  visible: boolean;
  host: RemoteResourceHostTarget | null;
  deviceOptions?: readonly RemoteResourceHostTarget[];
  onDeviceChange?(deviceId: string): void;
  online: boolean;
  onClose(): void;
  onClosed?(): void;
  onCreated(groupId: string): void;
}) {
  const { accountGeneration } = useAuth();
  return <CreateSheetContent key={String(accountGeneration)} {...props} />;
}

function useGroupDraftField<T extends string | string[]>(initial: T) {
  const [value, setValue] = useState(initial);
  const latest = useRef(value);
  const update = useCallback((next: T | ((current: T) => T)) => {
    latest.current = typeof next === 'function' ? next(latest.current) : next;
    setValue(latest.current);
  }, []);
  return [value, update, latest] as const;
}

function CreateSheetContent({ visible, host, deviceOptions = [], onDeviceChange, online, onClose, onClosed, onCreated }: Parameters<typeof BotGroupCreateSheet>[0]) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { invoke, openLink } = useDeviceLinkActions();
  const teammates = useHostTeammates(host, visible);
  const cloud = useCloudGroupCandidates(visible);
  const [name, setName, latestName] = useGroupDraftField<string>('');
  const [selected, setSelected, latestSelected] = useGroupDraftField<string[]>([]);
  const [nameError, setNameError] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const nameInput = useRef<TextInputInstance>(null);
  const mounted = useRef(true);
  const submitDevice = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    submitDevice.current = visible && online ? host?.deviceId : undefined;
    return () => { submitDevice.current = undefined; };
  }, [visible, online, host?.deviceId]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!visible) return;
    setName(''); setSelected([]); setNameError(false); setSubmitError(null);
  }, [visible, setName, setSelected]);

  const local = orderedTeammates(teammates.rows, '', i18n.language).map(row => ({
    id: row.item.ref.id, name: resolveRemoteText(row.item.display.title, i18n.language),
    avatar: row.item.display.avatar, avatarUrl: undefined as string | undefined, deviceId: row.host.deviceId,
  }));
  const localIds = new Set(local.map(row => row.id));
  const candidates = [...local, ...cloud.rows.filter(row => row.externalId && row.homeDeviceId && row.homeDeviceId !== host?.deviceId && !localIds.has(row.externalId)).map(row => {
    const avatar = chatMemberAvatar(row.avatar);
    return { id: row.externalId, name: row.name, avatar: botGroupMemberAvatar({ ...avatar, name: row.name, avatarColor: '' }),
      avatarUrl: avatar.avatarUrl, deviceId: row.homeDeviceId! };
  })];
  const orderedMembers = (ids: readonly string[]) => candidates.map(row => row.id).filter(botId => ids.includes(botId));
  const ordered = orderedMembers(selected);
  const atLimit = ordered.length >= BOT_GROUP_MAX_MEMBERS;
  const cloudHomeIds = new Set(cloud.rows.filter(row => isCloudDeviceId(row.homeDeviceId)).map(row => row.externalId));
  const selectedCloudBuddy = candidates.some(row => selected.includes(row.id) && (cloudHomeIds.has(row.id) || isCloudDeviceId(row.deviceId)));
  const dirty = !!name.trim() || selected.length > 0;

  const changeDevice = (nextDeviceId: string) => {
    if (busyRef.current || !host || nextDeviceId === host.deviceId || !onDeviceChange) return;
    const apply = () => {
      if (busyRef.current) return;
      setName(''); setSelected([]); setNameError(false); setSubmitError(null); onDeviceChange(nextDeviceId);
    };
    if (!dirty) { apply(); return; }
    Alert.alert(t('devices.companions.automation.unsavedTitle'), t('devices.companions.automation.unsavedBody'), [
      { text: t('devices.common.cancel'), style: 'cancel' },
      { text: t('devices.companions.automation.discard'), style: 'destructive', onPress: apply },
    ]);
  };

  const toggle = (botId: string) => {
    setSubmitError(null);
    setSelected((current) => current.includes(botId)
      ? current.filter((id) => id !== botId)
      : current.length >= BOT_GROUP_MAX_MEMBERS ? current : [...current, botId]);
  };

  const close = () => {
    if (busyRef.current) return;
    if (!dirty) { onClose(); return; }
    Alert.alert(t('devices.companions.automation.unsavedTitle'), t('devices.companions.automation.unsavedBody'), [
      { text: t('devices.common.cancel'), style: 'cancel' },
      { text: t('devices.companions.automation.discard'), style: 'destructive', onPress: () => { if (!busyRef.current) onClose(); } },
    ]);
  };

  const submit = async () => {
    if (busyRef.current || !host || submitDevice.current !== host.deviceId) return;
    const trimmed = latestName.current.trim();
    const botIds = orderedMembers(latestSelected.current);
    const nameInvalid = trimmed.length === 0;
    setNameError(nameInvalid);
    if (nameInvalid || botIds.length > BOT_GROUP_MAX_MEMBERS) return;
    busyRef.current = true;
    setBusy(true);
    setSubmitError(null);
    try {
      await openLink(host.deviceId);
      const response = await invokeRemoteResourceAction(invoke, host, {
        collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        actionId: 'create',
        input: { name: trimmed, botIds },
      }, i18n.language);
      if (!mounted.current) return;
      const groupId = createdBotGroupId(response.effects);
      if (!groupId) throw new Error('Creation receipt missing');
      onCreated(groupId);
      onClose();
    } catch (error) {
      if (mounted.current) setSubmitError(botGroupActionErrorText(t, error, 'groupChat.create.failed'));
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  return <FormSheet visible={visible} title={t('groupChat.create.title')} onClose={close} onClosed={onClosed}
    onShow={() => nameInput.current?.focus()}
    leadingAction={{ label: t('groupChat.create.close'), disabled: busy, onPress: close, testID: 'botGroup.create.cancel' }}
    trailingAction={{ label: t('groupChat.create.submitShort'), accessibilityLabel: t('groupChat.create.submit'), busy, disabled: !online || !host,
      onPress: () => void submit(), testID: 'botGroup.create.submit' }}
    preventDismiss={dirty || busy} testID="botGroup.create">
    <View style={styles.content}>
      {deviceOptions.length > 1 ? <CompanionChoice label={t('session.new.selectDevice')} value={host?.deviceId ?? ''}
        options={deviceOptions.map(option => ({ value: option.deviceId, label: option.deviceName }))}
        onChange={changeDevice} disabled={busy || !host} testID="botGroup.create.device" /> : null}
      {!online ? <Text accessibilityRole="alert" style={styles.note}>{t('devices.resources.hostOffline')}</Text> : null}
      <View style={styles.field}>
        <Text style={styles.label}>{t('groupChat.create.nameLabel')}</Text>
        <TextInput ref={nameInput} accessibilityLabel={t('groupChat.create.nameLabel')} value={name} maxLength={BOT_GROUP_NAME_MAX_CHARS}
          editable={!busy} placeholder={t('groupChat.create.namePlaceholder')} placeholderTextColor={colors.textPlaceholder}
          onChangeText={(value) => { setName(value); if (value.trim()) setNameError(false); setSubmitError(null); }}
          style={styles.input} testID="botGroup.create.name" />
        {nameError ? <Text accessibilityRole="alert" style={styles.nameError}>{t('groupChat.create.nameRequired')}</Text> : null}
      </View>
      <View style={styles.field}>
        <View style={styles.labelRow}>
          <Text style={[styles.label, styles.flex]}>{t('groupChat.create.membersLabel')}</Text>
          <Text style={styles.count}>{t('groupChat.create.selectedCount', { count: ordered.length, max: BOT_GROUP_MAX_MEMBERS })}</Text>
        </View>
        {candidates.length > 0 ? <View style={styles.group}>
          {candidates.map((row, index) => {
            const title = row.name;
            const checked = selected.includes(row.id);
            const disabled = busy || (!checked && atLimit);
            return <Pressable key={row.id} accessibilityRole="checkbox" accessibilityLabel={title}
              accessibilityState={{ checked, disabled }} disabled={disabled} onPress={() => toggle(row.id)}
              style={({ pressed }) => [styles.row, index === candidates.length - 1 && styles.lastRow, pressed && mobileInteractionStyles.pressed, disabled && !checked && styles.inactive]}
              testID={`botGroup.create.member.${row.id}`}>
              <BotGroupAvatar deviceId={row.deviceId} identity={{ botId: row.id, name: title, avatar: row.avatar, avatarUrl: row.avatarUrl }}
                size={BOT_GROUP_ROW_AVATAR_SIZE} online={online} />
              <Text numberOfLines={1} style={[styles.rowTitle, styles.flex]}>{title}</Text>
              <View style={[styles.check, checked && styles.checked]}>
                {checked ? <Check size={iconSize.xs} color={colors.ctaText} strokeWidth={iconStroke.bold} /> : null}
              </View>
            </Pressable>;
          })}
        </View> : null}
        {selectedCloudBuddy ? <Text style={styles.note}>{t('groupChat.create.cloudBuddyReplyLimit')}</Text> : null}
        {(teammates.loading || cloud.loading) && candidates.length === 0 ? <ActivityIndicator color={colors.textSecondary} style={styles.spinner} /> : null}
        {teammates.failed || cloud.failed ? <Text style={styles.note}>{t('devices.resources.loadFailed')}</Text> : null}
      </View>
      {submitError ? <Text accessibilityRole="alert" style={styles.error} testID="botGroup.create.error">{submitError}</Text> : null}
    </View>
  </FormSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { gap: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.xl },
  nameError: { color: colors.statusError, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  note: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  error: { color: colors.errorText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  field: { gap: spacing.sm },
  labelRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  label: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  count: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontVariant: ['tabular-nums'] },
  flex: { flex: 1 },
  input: { minHeight: 44, borderRadius: radius.pill, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.lg, color: colors.textPrimary, backgroundColor: colors.surfaceElevated, fontSize: typeScale.body },
  group: { backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, minHeight: 52, paddingHorizontal: spacing.md,
    borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
  lastRow: { borderBottomWidth: 0 },
  rowTitle: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  inactive: { opacity: 0.6 },
  check: { width: iconSize.action, height: iconSize.action, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.borderStrong,
    alignItems: 'center', justifyContent: 'center' },
  checked: { backgroundColor: colors.cta, borderColor: colors.cta },
  spinner: { paddingVertical: spacing.md },
});
