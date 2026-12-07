import { serializeModelRoutes } from '@cindy/maker-shared/model-route';
import { CompanionImportSheet } from './CompanionImportSheet';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useIsFocused, useRouter } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import { ActivityIndicator, Alert, Image, Platform, Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { AudioLines, Brain, Camera, FileText, Hand, History, Info, Link2, MessageCircle, Monitor, Settings2, Sparkles } from 'lucide-react-native';
import { isInFlightDeviceLinkError, isRemoteSessionDeletionUnknown, resolveRemoteText, type RemoteResource, type RemoteResourceRef, type RemoteText } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { NativeSwitch } from '@/platform/chrome';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { invokeRemoteResourceAction } from '@/device-link/remoteResources';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { readRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { CompanionSettingsRow as ContextSheetRow } from './CompanionSettingsRow';
import { CompanionChoice } from './CompanionChoice';
import { CompanionSheet } from './CompanionSheet';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import {
  companionWallpaperKey,
  supportsCompanionWallpaper,
  useClearCompanionWallpaper,
  useCompanionWallpaperSummary,
} from '@/theme/wallpaper';
import { CompanionModelChain, CompanionModelPicker, readCompanionModelChain } from './CompanionModelChain';
import { MountOnFirstOpen } from './MountOnFirstOpen';
import { CompanionCreateNativeView } from './CompanionCreateNativeView';
import { CompanionPortraitPicker, randomCompanionPortrait } from './CompanionPortraitPicker';
import { CompanionProfileNativeView } from './CompanionProfileNativeView';
import { CompanionChannelTasks } from './CompanionChannelTasks';
import { CompanionProfileArtifacts } from './CompanionProfileArtifacts';
import { companionEditorSections, loadCompanionProfile, profileFormDirty, type CompanionProfileData, type ProfilePanel, type ProfileValues } from './companionProfileData';
import { CompanionMemoryPage } from './CompanionMemoryPage';
import { useCompanionMemory } from './useCompanionMemory';
import { useCompanionAutomations } from './useCompanionAutomations';
import { saveCompanionReplyTargetPreference, useCompanionReplyTargetPreference } from './companionReplyTargetPreference';
import { MobileVoiceSettingsSheet } from '@/voice-call/MobileVoiceSettingsSheet';

// Same identity block as iOS: a 48pt avatar and the name, not a navigation target.
const AVATAR_SIZE = 48;
/** Same limits as iOS and the host editor (`botRemoteEditors.ts` rejects a longer skill body). */
const fieldMaxLength = (id: string) => id === 'name' || id === 'confirmName' ? 200 : id === 'body' ? 55000 : 12000;
/** Same identity rule as the host and Desktop `normalizeBotName`. */
const normalizeTeammateName = (name: string) => name.normalize('NFKC').trim().toLowerCase();

export interface CompanionProfileSheetProps {
  initialPage?: 'home' | 'memory' | 'capabilities';
  visible: boolean;
  onClose: () => void;
  onClosed?: () => void;
  resource: RemoteResource | null;
  collectionId: string;
  deviceId: string;
  deviceName: string;
  online: boolean;
  /** Cloud companions keep a device-independent buddy wallpaper key. */
  isCloudCompanion?: boolean;
  onDeleted?: () => void;
  beginDeletion?: () => () => void;
  onOpenSearch?: () => void;
  /** Change the computer this companion runs on (cloud companions). */
  onOpenHome?: () => void;
}
/** Identity-keyed content prevents previous-account drafts and reads from surviving a switch. */
export function CompanionProfileSheet(props: CompanionProfileSheetProps) {
  const { accountGeneration } = useAuth();
  const key = JSON.stringify([accountGeneration, props.deviceId, props.collectionId, props.resource?.ref.kind, props.resource?.ref.id]);
  return <CompanionProfileSheetContent key={key} {...props} />;
}

/** One navigation host, with real host reads, draft guards and in-surface confirmations. */
function CompanionProfileSheetContent(props: CompanionProfileSheetProps) {
  const { visible, resource, collectionId, deviceId, deviceName, online, onClose, onOpenSearch, onOpenHome } = props;
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const screenFocused = useIsFocused();
  const pendingTask = useRef<string | null>(null);
  const pendingDeleted = useRef<string | null>(null);
  const pendingWallpaper = useRef<{ key: string; name: string } | null>(null);
  const pendingGlobalVoice = useRef<string | null>(null);
  const wallpaperKey =
    resource?.ref.kind === 'bot'
      ? companionWallpaperKey(resource.ref.id, deviceId, props.isCloudCompanion)
      : null;
  const wallpaperSummary = useCompanionWallpaperSummary(wallpaperKey);
  const clearCompanionWallpaper = useClearCompanionWallpaper();
  const { invoke, openLink } = useDeviceLink();
  const { accountGeneration } = useAuth();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const showReplyTargets = useCompanionReplyTargetPreference();
  const [data, setData] = useState<CompanionProfileData | null>(null);
  const [page, setPage] = useState('home');
  const [modelStage, setModelStage] = useState<'profile' | 'closing-profile' | 'picker' | 'closing-picker' | 'closing-profile-voice' | 'voice' | 'closing-voice'>('profile');
  const [modelIndex, setModelIndex] = useState(0);
  const [editor, setEditor] = useState<CompanionProfileData | null>(null);
  const [editorPanel, setEditorPanel] = useState<string | null>(null);
  const [editorResourceId, setEditorResourceId] = useState('');
  const [editorLoading, setEditorLoading] = useState(false);
  const [values, setValues] = useState<ProfileValues>({});
  const [editing, setEditing] = useState(false);
  const [modelSelection, setModelSelection] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [conflict, setConflict] = useState<{ page: string; next: CompanionProfileData } | null>(null);
  // A rename rejected because another teammate on this computer has the name (host NFKC check).
  const [nameTakenOnSave, setNameTakenOnSave] = useState(false);
  const [receipt, setReceipt] = useState<RemoteText | null>(null);
  const [confirmation, setConfirmation] = useState<ProfilePanel | null>(null);
  const [deleted, setDeleted] = useState(false);
  const draftBase = useRef<ProfileValues>({});
  const inFlight = useRef(false);
  const generation = useRef(0);
  const current = useRef('');
  const binding = `${accountGeneration}:${deviceId}:${collectionId}:${resource?.ref.kind}:${resource?.ref.id}:${visible}`;
  current.current = binding;
  useEffect(() => () => { current.current = ''; }, []);
  const panel = page === 'editor' ? editor?.panels.find(item => item.id === editorPanel) : data?.panels.find(item => item.id === page);
  // The host computer's model groups, from its models form (model-groups.md §6.2).
  const hostModelGroups = data?.panels.find(item => item.id === 'models')?.modelGroups;
  const dirty = editing && (modelSelection || profileFormDirty(panel ? { ...panel, values: draftBase.current } : undefined, values));
  // Legacy hosts can save a changed route but cannot acknowledge same-value fallback recovery.
  // Task-only edits do not turn an unchanged primary selection into a supported request.
  const unsupportedModelSelection = page === 'models' && modelSelection && panel?.acceptsModelSelection !== true
    && (values.followsDefault === true) === (draftBase.current.followsDefault === true)
    && (values.followsDefault === true || serializeModelRoutes(readCompanionModelChain(values.modelChain))
      === serializeModelRoutes(readCompanionModelChain(draftBase.current.modelChain)));
  const draftScope = useRef({ dirty, page, base: page === 'editor' ? editor : data });
  draftScope.current = { dirty, page, base: page === 'editor' ? editor : data };
  const label = (value: RemoteText) => resolveRemoteText(value, i18n.language);
  const name = label(data?.resource.display.title ?? resource?.display.title ?? '');
  // Saved memories are a host page of their own; hosts without it keep the upgrade note.
  const memoryList = data?.panels.find(item => item.id === 'memories')?.entries?.[0]?.resourceId;
  const memory = useCompanionMemory({ invoke, openLink, deviceId, deviceName, collectionId, resourceKind: resource?.ref.kind ?? 'bot',
    listResourceId: memoryList, online, active: page === 'memoryEntries', binding });
  // The teammate project's automations page: each with its timing and a switch that applies at once.
  const automations = useCompanionAutomations({ invoke, openLink, deviceId, deviceName, botRef: resource ? { ...resource.ref, collectionId } : null,
    resourceId: page === 'editor' && /\/automations$/.test(editorResourceId) ? editorResourceId : undefined, online, visible, binding, locale: i18n.language });
  const read = useCallback(async () => {
    if (!online || !resource) return null;
    await openLink(deviceId);
    return loadCompanionProfile(invoke, deviceId, { ...resource.ref, collectionId }, i18n.language);
  }, [online, resource?.ref.id, resource?.ref.kind, collectionId, deviceId, invoke, openLink, i18n.language]);
  const refresh = useCallback(async () => {
    const started = binding;
    const sequence = ++generation.current;
    setError(false);
    setNameTakenOnSave(false);
    try {
      const next = await read();
      if (current.current === started && generation.current === sequence) {
        const draft = draftScope.current;
        if (next && draft.dirty && draft.page !== 'editor' && next.resource.revision !== draft.base?.resource.revision) {
          setConflict({ page: draft.page, next });
        } else setData(next);
      }
    } catch {
      if (current.current === started && generation.current === sequence) setError(true);
    }
  }, [binding, read]);
  useEffect(() => {
    setModelSelection(false);
    setModelStage('profile'); setConflict(null); setEditor(null); setEditorPanel(null); setEditorLoading(false); setData(null); setPage(props.initialPage === 'memory' ? 'memoryEntries' : props.initialPage === 'capabilities' ? 'skills' : 'home'); setValues({}); setReceipt(null); setConfirmation(null); setDeleted(false); setError(false); setNameTakenOnSave(false); setEditing(false); setBusy(false);
    return () => { generation.current++; };
  }, [binding]);
  useEffect(() => { if (visible && online) void refresh(); }, [visible, online, refresh]);

  const openEditor = async (resourceId: string) => {
    if (inFlight.current || !online || !resource) return;
    const started = binding; const sequence = ++generation.current;
    setConflict(null); setEditorResourceId(resourceId); setPage('editor'); setEditor(null); setEditorPanel(null); setEditorLoading(true); setEditing(false); setError(false); setNameTakenOnSave(false);
    try {
      await openLink(deviceId);
      const next = await loadCompanionProfile(invoke, deviceId, { ...resource.ref, collectionId, id: resourceId }, i18n.language);
      if (current.current !== started || sequence !== generation.current) return;
      setEditor(next);
      if ((next.panels.length === 1 || next.panels.length === 2 && next.panels[1]?.id === 'remove') && next.panels[0]?.action) {
        setEditorPanel(next.panels[0].id); setValues(next.panels[0].values);
      }
    } catch { if (current.current === started) setError(true); }
    finally { if (current.current === started && sequence === generation.current) setEditorLoading(false); }
  };
  const open = (next: string) => {
    if (inFlight.current) return;
    setModelSelection(false);
    if (next === 'memoryEntries') {
      void settleDraft(() => {
        setReceipt(null); setError(false); setNameTakenOnSave(false); setConfirmation(null); setEditing(false); setPage(next);
      }); return;
    }
    if (next === 'avatar' || next === 'connections' || next === 'personalSkills') {
      void settleDraft(() => openEditor(`settings:${resource?.ref.id}/${next === 'personalSkills' ? 'skills' : next}`));
      return;
    }
    setConflict(null); setEditor(null); setEditorPanel(null); setPage(next); setReceipt(null); setError(false); setNameTakenOnSave(false); setConfirmation(null); setEditing(false);
    setValues(data?.panels.find(item => item.id === next)?.values ?? {});
  };
  const submit = async (target: ProfilePanel, confirmed = false): Promise<boolean> => {
    if (target.id === 'models' && unsupportedModelSelection) return false;
    if (!target.action || target.action.disabled || inFlight.current || !online || !resource || conflict?.page === page) return false;
    if (target.action.confirmation && !confirmed) { setConfirmation(target); return false; }
    inFlight.current = true; generation.current++; setBusy(true); setError(false); setNameTakenOnSave(false); setReceipt(null);
    const started = binding;
    // A version conflict re-reads only after the submit lock is released; the readers refuse to run under it.
    let rereadAfterConflict = false;
    let deletionAccepted = false;
    const releaseDeletion = target.id === 'delete' ? props.beginDeletion?.() : undefined;
    try {
      const response = await invokeRemoteResourceAction(invoke, { deviceId, deviceName }, {
        collectionId, resourceRef: page === 'editor' ? editor!.resource.ref : resource.ref, actionId: target.action.id,
        input: Object.fromEntries((target.action.fields ?? [])
          .filter(field => target.id === 'delete' ||
            (target.id === 'models' && modelSelection && ['modelChain', 'followsDefault'].includes(field.id)) ||
            (values[field.id] ?? '') !== (draftBase.current[field.id] ?? ''))
          .map(field => [field.id, (editing ? values[field.id] : target.values[field.id]) ?? ''])),
      }, i18n.language);
      if (current.current !== started) return false;
      const toast = response.effects.find(effect => effect.kind === 'toast');
      if (toast?.kind === 'toast') setReceipt(toast.message);
      setConfirmation(null); setEditing(false); setModelSelection(false);
      if (target.id === 'delete') {
        deletionAccepted = true;
        if (wallpaperKey) void clearCompanionWallpaper(wallpaperKey).catch(() => undefined);
        pendingDeleted.current = toast?.kind === 'toast' ? label(toast.message) : t('devices.companionProfile.deleteSucceeded');
        setDeleted(true);
        onClose();
        return true;
      }
      if (page === 'editor' && editor) {
        let ref = editor.resource.ref;
        if (target.id === 'remove' || ref.id.endsWith('/skills/new')) ref = { ...ref, id: ref.id.slice(0, ref.id.lastIndexOf('/')) };
        try {
          await openLink(deviceId);
          const next = await loadCompanionProfile(invoke, deviceId, ref, i18n.language);
          if (current.current !== started) return false;
          setEditorResourceId(ref.id); setEditor(next); const nextPanel = next.panels.find(item => item.id === target.id && item.action);
          setEditorPanel(nextPanel?.id ?? null); setValues(nextPanel?.values ?? {});
          const root = await read(); if (current.current === started) setData(root);
        } catch { if (current.current === started) setError(true); }
        return true;
      }
      // A returned receipt is authoritative; a subsequent read failure is not a failed mutation.
      try {
        const next = await read();
        if (current.current !== started) return false;
        setData(next); setValues(next?.panels.find(item => item.id === target.id)?.values ?? {});
      } catch { setError(true); }
      return true;
    } catch (cause) {
      if (current.current === started) {
        const message = cause instanceof Error ? cause.message : String(cause);
        setConfirmation(null);
        if (target.id === 'delete') {
          const receiptMissing = isInFlightDeviceLinkError(cause) || isRemoteSessionDeletionUnknown(cause);
          const title = t(receiptMissing ? 'devices.companionProfile.deleteUnconfirmed' : 'devices.companionProfile.deleteFailed');
          const reason = receiptMissing ? t('devices.companionProfile.deleteReceiptMissing') : humanizeRemoteError(cause, deviceName);
          Alert.alert(title, `${reason}\n\n${t('devices.companionProfile.deleteCheckList')}`);
        } else if (message.includes('ALREADY_EXISTS')) { setNameTakenOnSave(true); setError(true); }
        else if (message.includes('PRECONDITION_FAILED')) {
          // The teammate changed meanwhile. Keep the draft; the re-read offers the latest version.
          rereadAfterConflict = true;
        } else { setError(true); }
      }
      return false;
    } finally {
      inFlight.current = false;
      if (!deletionAccepted) releaseDeletion?.();
      if (current.current === started) {
        setBusy(false);
        if (rereadAfterConflict) void (page === 'editor' ? retryEditor() : refresh());
      }
    }
  };
  const leave = async (close: boolean) => {
    if (inFlight.current) return;
    if (confirmation) { setConfirmation(null); return; }
    if (page === 'memoryEntries') {
      if (close) { if (await memory.flush()) onClose(); }
      else if (!(await memory.back())) open('memory');
      return;
    }
    await settleDraft(() => leavePage(close));
  };
  const leavePage = async (close: boolean) => {
    if (close) { onClose(); return; }
    if (page === 'editor' && editor) {
      if (editorPanel && editor.panels.filter(item => item.action && item.id !== 'remove').length > 1) { setEditorPanel(null); setEditing(false); return; }
      const parts = editor.resource.ref.id.split('/');
      if (parts.length > 2) { await openEditor(parts.slice(0, -1).join('/')); return; }
      open(parts[1] === 'skills' || parts[1] === 'connections' ? 'skills' : parts[1] === 'models' ? 'settings' : 'home');
    } else open('home');
  };
  const dismiss = () => { void leave(true); };
  const retryEditor = async () => {
    if (!resource || inFlight.current) return;
    if (!editor) { await openEditor(editorResourceId); return; }
    const started = binding;
    const sequence = ++generation.current;
    try {
      await openLink(deviceId);
      const next = await loadCompanionProfile(invoke, deviceId, editor.resource.ref, i18n.language);
      if (current.current !== started || generation.current !== sequence) return;
      if (dirty && next.resource.revision !== editor.resource.revision) {
        setConflict({ page: 'editor', next }); setError(false);
      } else { setEditor(next); setError(false); }
    } catch { if (current.current === started && generation.current === sequence) setError(true); }
  };
  // Leaving a page saves its dirty draft first. When the draft cannot be saved right now
  // (offline, a host-disabled action or an unresolved version conflict), ask whether to
  // discard it instead of silently keeping the user on a page they cannot leave.
  const settleDraft = async (proceed: () => void | Promise<void>) => {
    if (!dirty || !panel) { await proceed(); return; }
    if (online && resource && panel.action && !panel.action.disabled && !unsupportedModelSelection && conflict?.page !== page) {
      if (await submit(panel)) await proceed();
      return;
    }
    const started = binding;
    Alert.alert(t('devices.companions.automation.unsavedTitle'), t('devices.companions.automation.unsavedBody'), [
      { text: t('devices.common.cancel'), style: 'cancel' },
      { text: t('devices.companions.automation.discard'), style: 'destructive', onPress: () => {
        if (current.current !== started || inFlight.current) return;
        // Discarding a conflicted draft adopts the newer copy already read, as 「放弃编辑并重新加载」 does.
        if (conflict?.page === page) {
          if (page === 'editor') setEditor(conflict.next); else setData(conflict.next);
        }
        setEditing(false); setConflict(null); void proceed();
      } },
    ]);
  };
  const discardDraft = (reload: boolean) => {
    Alert.alert(t('devices.companions.automation.unsavedTitle'), t('devices.companions.automation.unsavedBody'), [
      { text: t('devices.common.cancel'), style: 'cancel' },
      { text: t('devices.companions.automation.discard'), style: 'destructive', onPress: () => {
        if (current.current !== binding || inFlight.current) return;
        if (reload && conflict?.page === page) {
          const nextPanel = conflict.next.panels.find(item => item.id === (page === 'editor' ? editorPanel : page));
          if (page === 'editor') setEditor(conflict.next); else setData(conflict.next);
          setValues(nextPanel?.values ?? {}); draftBase.current = nextPanel?.values ?? {};
          setEditing(false); setModelSelection(false); setConflict(null); setError(false);
        } else { setEditing(false); onClose(); }
      } },
    ]);
  };
  const conversation = data?.resource.links.find(link => link.rel === 'conversation' && link.target.kind === 'session');
  const sessionId = conversation?.target.kind === 'session' ? conversation.target.sessionId : '';
  const actionPanel = (id: string) => data?.panels.find(item => item.id === id);
  const editorTitles: Record<string, string> = { avatar: 'avatar', models: 'models', skills: 'personalSkills', connections: 'connections' };
  const titleKey = page === 'home' ? 'settingsTitle' : page === 'editor' ? editorTitles[editorResourceId.split('/')[1]] ?? 'title' : page;
  const noteText = (text: string) => <Text selectable style={styles.note}>{text}</Text>;
  const note = (key: string) => noteText(t(`devices.companionProfile.${key}`, { deviceName }));
  const spinner = <ActivityIndicator accessibilityLabel={t('devices.resources.loading')} color={colors.textSecondary} style={styles.spinner} />;
  // Same entries, symbols and test IDs as the iOS rows; lucide glyphs follow Desktop for the same meaning.
  const row = (id: string, Icon: typeof Brain, onPress = () => open(id)) => <ContextSheetRow key={id} trailing="chevron" label={t(`devices.companionProfile.${id}`)}
    icon={<Icon size={iconSize.lg} color={colors.textSecondary} />} onPress={onPress} testID={`companionProfile.${id}`} />;

  const memoryPage = <CompanionMemoryPage memory={memory} online={online} botName={name} memoryEnabled={actionPanel('memory')?.values.memory !== false} />;
  const modelValues = editing ? values : panel?.values ?? {};
  const changeValues = (next: ProfileValues) => { if (!editing) draftBase.current = panel?.values ?? {}; setValues(next); setEditing(true); };
  const pickModel = (index: number) => {
    setModelIndex(index); setModelStage('closing-profile');
  };
  const models = <View style={{ gap: spacing.lg }}>
    {unsupportedModelSelection ? note('hostUpgrade') : null}
    <CompanionModelChain deviceId={deviceId} values={modelValues} disabled={busy || !online || !panel?.action} onChange={next => { setModelSelection(true); changeValues(next); }}
      onPick={pickModel} modelGroups={hostModelGroups} pushRefreshActive={visible && screenFocused} />
    {/* An older host still lists the retired task model fields; they are not shown and go back unchanged. */}
  </View>;
  const afterClosed = () => {
    if (modelStage === 'closing-profile') { setModelStage('picker'); return; }
    if (modelStage === 'closing-profile-voice') { setModelStage('voice'); return; }
    const taskId = pendingTask.current; pendingTask.current = null;
    const wallpaperTarget = pendingWallpaper.current; pendingWallpaper.current = null;
    const deletionNotice = pendingDeleted.current;
    pendingDeleted.current = null;
    if (deletionNotice) {
      props.onDeleted?.();
      Alert.alert(deletionNotice);
      return;
    }
    props.onClosed?.();
    if (wallpaperTarget) {
      router.push({
        pathname: '/settings/wallpaper',
        params: { companionKey: wallpaperTarget.key, companionName: wallpaperTarget.name },
      });
      return;
    }
    if (taskId) router.push({ pathname: '/sessions/[sessionId]', params: { sessionId: taskId, deviceId } });
  };
  const wallpaperValue = wallpaperSummary.customized && wallpaperSummary.selected
    ? t(`settings.appearance.wallpaper.options.${wallpaperSummary.selected}`)
    : t('settings.appearance.wallpaper.followApp');
  const openWallpaper = supportsCompanionWallpaper(Platform.OS) && wallpaperKey
    ? () => {
        pendingWallpaper.current = { key: wallpaperKey, name };
        onClose();
      }
    : undefined;
  const openVoiceSettings = resource?.ref.kind === 'bot' ? () => setModelStage('closing-profile-voice') : undefined;
  const voiceSettingsSheet = resource?.ref.kind === 'bot' ? (
    <MobileVoiceSettingsSheet
      visible={visible && modelStage === 'voice'}
      deviceId={deviceId}
      deviceName={deviceName}
      botId={resource.ref.id}
      botName={name}
      online={online}
      onClose={() => setModelStage('closing-voice')}
      onOpenGlobalVoiceSettings={() => {
        pendingGlobalVoice.current = deviceId;
        setModelStage('closing-voice');
      }}
      onClosed={() => {
        const targetDeviceId = pendingGlobalVoice.current;
        pendingGlobalVoice.current = null;
        if (targetDeviceId) {
          onClose();
          props.onClosed?.();
          router.push({ pathname: '/settings/voice', params: { deviceId: targetDeviceId } });
          return;
        }
        setModelStage('profile');
      }}
    />
  ) : null;
  const openArtifactTask = (taskId: string) => { pendingTask.current = taskId; onClose(); };
  // Home management confirmations (restart / resume / delete) start from empty fields so a
  // leftover form value with the same id is never submitted with them.
  const confirm = (target: ProfilePanel | null) => { setConfirmation(target); if (target && (target.id === 'delete' || page === 'home')) { setValues({}); setEditing(false); } };
  const selectEditorPanel = (item: ProfilePanel) => { setEditorPanel(item.id); setValues(item.values); setEditing(false); };
  const retry = () => { if (page === 'editor') void retryEditor(); else void refresh(); };
  const modelPicker = (
    <MountOnFirstOpen open={visible && (modelStage === 'closing-profile' || modelStage === 'picker')}>
      {() => (
        <CompanionModelPicker visible={visible && modelStage === 'picker'} deviceId={deviceId} deviceName={deviceName} route={readCompanionModelChain(modelValues.modelChain)[modelIndex]}
          followsDefault={modelValues.followsDefault === true}
          onFollowDefault={() => { setModelSelection(true); changeValues({ ...modelValues, followsDefault: true }); return true; }}
          modelGroups={hostModelGroups}
          pushRefreshActive={visible && screenFocused}
          onClose={() => setModelStage('closing-picker')} onClosed={() => setModelStage('profile')}
          onSelect={route => {
            const chain = readCompanionModelChain(modelValues.modelChain);
            if (chain.some((item, index) => index !== modelIndex && item.harness === route.harness && item.model === route.model && item.providerId === route.providerId && (item.agentDeviceId ?? null) === (route.agentDeviceId ?? null)
              && (item.modelGroup ?? null) === (route.modelGroup ?? null))) return false;
            chain[modelIndex] = route; setModelSelection(true); changeValues({ ...modelValues, modelChain: serializeModelRoutes(chain), followsDefault: false }); return true; }} />
      )}
    </MountOnFirstOpen>
  );

  if (Platform.OS === 'ios') return <>{modelPicker}{voiceSettingsSheet}<CompanionProfileNativeView models={models}
    visible={visible && modelStage === 'profile'} title={confirmation?.action?.confirmation ? label(confirmation.action.confirmation.title) : page === 'editor' && editor ? label(editor.resource.display.title) : t(`devices.companionProfile.${titleKey}`)}
    name={name} page={page} deviceId={deviceId} deviceName={deviceName} resource={resource} data={data} editor={editor} panel={panel}
    values={editing ? values : panel?.values ?? values} busy={busy || memory.busy} online={online} dirty={dirty || memory.dirty} loading={editorLoading}
    error={error} errorLabel={nameTakenOnSave ? t('devices.companionProfile.nameTaken') : undefined} conflict={conflict?.page === page} receipt={receipt && !confirmation ? label(receipt) : null} confirmation={confirmation} deleted={deleted}
    channels={resource ? <CompanionChannelTasks deviceId={deviceId} botId={resource.ref.id} online={online} onOpenTask={openArtifactTask} /> : null}
    artifacts={sessionId && resource ? <CompanionProfileArtifacts deviceId={deviceId} botId={resource.ref.id} sessionId={sessionId} online={online} onOpenTask={openArtifactTask} /> : note('artifactsRecovery')}
    memoryPage={memoryPage} hasMemoryEntries={!!memoryList} automations={automations}
    onClose={dismiss} onClosed={afterClosed} onBack={page !== 'home' || confirmation ? () => void leave(false) : undefined}
    onOpen={open}
    onOpenVoice={openVoiceSettings}
    onOpenWallpaper={openWallpaper}
    wallpaperValue={openWallpaper ? wallpaperValue : undefined}
    onChange={changeValues}
    onSubmit={(target, confirmed) => { void submit(target, confirmed); }}
    onConfirm={confirm}
    onRetry={retry} onDiscard={discardDraft}
    onEditor={id => void openEditor(id)} onEditorPanel={selectEditorPanel}
    onSearch={onOpenSearch} {...(onOpenHome ? { onHome: onOpenHome } : {})} /></>;

  // Android mirrors the iOS page map, entry order and save rules; only the surface is platform-drawn.
  const isModelPage = page === 'models';
  const headerSavePanel = (isModelPage || page === 'profile' || page === 'memory' || page === 'permissions'
    || (page === 'editor' && panel?.id === 'avatar')) && panel?.action && !editorLoading && !deleted && !confirmation
    ? panel : undefined;
  const save = (target: ProfilePanel, blocked: boolean) => <MainWindowActionButton action={{ label: t('devices.companionProfile.save'), busy,
    disabled: blocked || !online || !dirty || conflict?.page === page, onPress: () => void submit(target) }} />;
  const formPanel = (target: ProfilePanel | undefined) => target?.action ? <>
    {['capability', 'follow-up', 'project', 'automation'].includes(target.id) && target.text ? noteText(target.text) : null}
    <CompanionProfileForm panel={target} values={editing ? values : target.values} onChange={changeValues} disabled={busy || !online || !!target.action.disabled} />
    {headerSavePanel !== target ? save(target, !!target.action.disabled) : null}
  </> : target?.text ? <Text selectable style={styles.body}>{target.text}</Text> : !data && online ? spinner : note('hostUpgrade');
  const actionRow = (item: ProfilePanel, onPress: () => void, destructive = false) => <ContextSheetRow key={item.id} icon={null} disabled={busy || !online}
    destructive={destructive} label={label(item.action!.label)} onPress={onPress} testID={`companionProfile.action.${item.id}`} />;
  const skills = actionPanel('skills'); const connections = actionPanel('connections');
  const management = data?.panels.filter(item => ['restart', 'resume', 'delete'].includes(item.id) && item.action) ?? [];
  const home = <>
    <View style={styles.identity} testID="companionProfile.identity">
      <RemoteCompanionAvatar avatar={data?.resource.display.avatar ?? resource?.display.avatar} deviceId={deviceId} name={name} online={online} size={AVATAR_SIZE} />
      <Text accessibilityRole="header" numberOfLines={2} style={styles.name}>{name}</Text>
    </View>
    <View style={styles.group}>{row('profile', Info)}{row('memory', Brain)}{row('models', Sparkles)}{openVoiceSettings ? row('voice', AudioLines, openVoiceSettings) : null}{row('skills', Settings2)}</View>
    {/* Device preference for every teammate's chat, not part of this teammate's host profile. */}
    <View style={styles.field}>
      <Text accessibilityRole="header" style={styles.groupLabel}>{t('devices.companionProfile.chat')}</Text>
      <View style={styles.group}><View style={styles.inline}>
        <Text style={styles.switchLabel}>{t('devices.companionProfile.showReplyTarget')}</Text>
        <NativeSwitch accessibilityLabel={t('devices.companionProfile.showReplyTarget')} value={showReplyTargets}
          onValueChange={value => void saveCompanionReplyTargetPreference(value)} seedColor={colors.inputCaret} />
      </View></View>
      {note('showReplyTargetHint')}
    </View>
    {data?.panels.filter(item => ['projects', 'automations', 'followUp'].includes(item.id)).flatMap(item => item.entries ?? [])?.map(entry => <View style={styles.group} key={entry.id}><ContextSheetRow icon={null} trailing="chevron" label={label(entry.title)} onPress={() => void openEditor(entry.resourceId)} disabled={!online} /></View>)}
    <View style={styles.group}>{row('channels', MessageCircle)}{row('artifacts', FileText)}{onOpenSearch ? row('search', History, onOpenSearch) : null}{row('permissions', Hand)}</View>
    {onOpenHome ? <View style={styles.group}>{row('home', Monitor, onOpenHome)}</View> : null}
    {/* Host order, like iOS: restart / resume / delete are whatever the computer offers now. */}
    {management.length ? <View style={styles.group}>{management.map(item => actionRow(item, () => confirm(item), item.id === 'delete'))}</View> : null}
    {online && data && !actionPanel('profile') ? note('hostUpgrade') : null}
  </>;
  const automationsView = automations.rows?.length ? <View style={styles.field} testID="companionProfile.automations">
      {panel?.text ? noteText(panel.text) : null}
      <View style={styles.group}>{automations.rows.map((row, index) => <View key={row.id} style={[styles.inline, styles.automationRow, index > 0 && styles.rowDivider]}>
        <View style={styles.automationText}>
          <Text style={styles.switchLabel} numberOfLines={2}>{label(row.title)}</Text>
          {row.subtitle ? <Text style={styles.note} numberOfLines={2}>{label(row.subtitle)}</Text> : null}
        </View>
        <NativeSwitch accessibilityLabel={label(row.title)} value={row.on} disabled={!online || !!automations.pending}
          onValueChange={on => automations.toggle(row.id, on)} seedColor={colors.inputCaret} />
      </View>)}</View>
    </View> : null;
  // The switches come from their own read; until it lands, a spinner rather than a Save form.
  const editorView = panel?.id === 'automations' && page === 'editor' ? automationsView ?? spinner : panel ? <>
    {formPanel(panel)}
    {editor?.panels.filter(item => item.id === 'remove' && item.action).map(item => <View key={item.id} style={styles.group}>{actionRow(item, () => confirm(item), true)}</View>)}
  </> : editor ? <>{companionEditorSections(editor.panels).map(section => {
    // Same sections as iOS: a host block title heads its own group, subtitles sit under the row title.
    const group = <View key={section.key} style={styles.group}>{section.panels.flatMap(item => item.entries?.length
      ? item.entries.map(entry => <ContextSheetRow key={`${item.id}:${entry.resourceId}`} icon={null} trailing="chevron" label={label(entry.title)}
        detail={entry.subtitle ? label(entry.subtitle) : undefined} detailLines={2} onPress={() => void openEditor(entry.resourceId)} />)
      : [item.action ? <ContextSheetRow key={item.id} icon={null} trailing="chevron" label={label(item.title ?? item.action.label)} onPress={() => selectEditorPanel(item)} />
        : <Text key={item.id} style={[styles.body, styles.groupText]}>{item.text || t('devices.companionProfile.emptyEditor')}</Text>])}</View>;
    return section.title ? <View key={section.key} style={styles.field}>
      <Text accessibilityRole="header" style={styles.groupLabel}>{label(section.title)}</Text>{group}
    </View> : group;
  })}</> : null;

  return <>{modelPicker}{voiceSettingsSheet}<CompanionSheet visible={visible && modelStage === 'profile'} onClosed={afterClosed} onClose={dismiss}
      preventDismiss={dirty || busy || !!confirmation || memory.dirty || memory.busy}
      balanceTitleForTrailingAction={!!headerSavePanel && !isModelPage}
      trailingAction={headerSavePanel ? {
        label: t('devices.common.save'), busy, testID: `companionProfile.${headerSavePanel.id}.save`,
        disabled: !online || !dirty || conflict?.page === page || (!isModelPage && !!headerSavePanel.action?.disabled),
        onPress: () => void submit(headerSavePanel),
      } : undefined}
      onBack={page !== 'home' || confirmation ? () => void leave(false) : undefined}
      title={confirmation?.action?.confirmation ? label(confirmation.action.confirmation.title) : page === 'editor' && editor ? label(editor.resource.display.title) : t(`devices.companionProfile.${titleKey}`)} testID="companionProfile">
    <View style={styles.content}>
      {!online ? note('offline') : null}
      {error ? <View accessibilityRole="alert">{note(nameTakenOnSave ? 'nameTaken' : 'readFailed')}<MainWindowActionButton action={{ label: t('devices.resources.retry'), disabled: busy || !online, onPress: retry }} />
        {dirty ? <MainWindowActionButton action={{ label: t('devices.companions.automation.discard'), tone: 'danger', disabled: busy, onPress: () => discardDraft(false) }} /> : null}
      </View> : null}
      {conflict?.page === page ? <View accessibilityRole="alert">{note('changed')}<MainWindowActionButton action={{ label: t('devices.companionProfile.discardAndReload'), tone: 'danger', disabled: busy, onPress: () => discardDraft(true) }} /></View> : null}
      {receipt && !confirmation ? <Text accessibilityLiveRegion="polite" style={styles.note}>{label(receipt)}</Text> : null}
      {deleted ? <MainWindowActionButton action={{ label: t('shared.closePanel'), onPress: onClose }} /> : confirmation?.action?.confirmation ? <>
        <Text selectable style={styles.body}>{label(confirmation.action.confirmation.body ?? confirmation.action.label)}</Text>
        {/* Any confirmed action may ask for input (delete's typed name is one case), as on iOS. */}
        {confirmation.action.fields?.length ? <CompanionProfileForm panel={confirmation} values={values} onChange={changeValues} disabled={busy || !online} /> : null}
        <MainWindowActionButton action={{ label: label(confirmation.action.confirmation.confirmLabel ?? confirmation.action.label), busy, disabled: !online || confirmation.id === 'delete' && values.confirmName !== name, tone: confirmation.action.tone === 'destructive' ? 'danger' : 'primary', onPress: () => void submit(confirmation, true) }} />
        <MainWindowActionButton action={{ label: t('devices.common.cancel'), disabled: busy, onPress: () => confirm(null) }} />
      </> : page === 'home' ? home : editorLoading ? spinner : page === 'editor' ? editorView
        : page === 'models' ? panel?.action ? models : noteText(panel?.text || t('devices.companionProfile.hostUpgrade', { deviceName }))
        : page === 'settings' ? <View style={styles.group}>{row('permissions', Hand)}</View>
        : page === 'skills' ? <>
          {skills?.entries?.length ? <View style={styles.group}>{row('personalSkills', Settings2)}</View> : noteText(skills?.text || t('devices.companionProfile.skillsEmpty'))}
          {/* A V2 teammate has no capability selection; its host sends no connections block. */}
          {!connections ? null : connections.entries?.length ? <View style={styles.group}>{row('connections', Link2)}</View> : noteText(connections.text || t('devices.companionProfile.emptyEditor'))}
        </>
        : page === 'channels' ? resource ? <CompanionChannelTasks deviceId={deviceId} botId={resource.ref.id} online={online} onOpenTask={openArtifactTask} /> : null
        : page === 'artifacts' ? sessionId && resource ? <CompanionProfileArtifacts deviceId={deviceId} botId={resource.ref.id} sessionId={sessionId} online={online} onOpenTask={openArtifactTask} /> : note('artifactsRecovery')
        : page === 'memoryEntries' ? memoryPage : <>
          {page === 'profile' && actionPanel('avatar')?.entries?.length ? <View style={styles.group}>{row('avatar', Camera)}</View> : null}
          {formPanel(panel)}
          {(page === 'profile' || page === 'memory') && panel && !panel.action ? note('largeProfileRecovery') : null}
          {page === 'memory' && data ? memoryList ? <View style={styles.group}>{row('memoryEntries', Brain)}</View> : panel?.action ? note('hostUpgrade') : null : null}
        </>}
    </View>
  </CompanionSheet></>;
}

/** Collection-level creation entry. Parent navigation consumes the confirmed resource ref. */
export function CompanionCreateSheet(props: { visible: boolean; onClose: () => void; onClosed?: () => void; deviceId: string; deviceName: string; collectionId: string; online: boolean; onCreated: (ref: RemoteResourceRef) => void }) {
  const { accountGeneration } = useAuth();
  return <CompanionCreateSheetContent key={`${accountGeneration}:${props.deviceId}:${props.collectionId}`} {...props} />;
}
function CompanionCreateSheetContent({ visible, onClose, onClosed, deviceId, deviceName, collectionId, online, onCreated }: Parameters<typeof CompanionCreateSheet>[0]) {
  const { invoke, openLink } = useDeviceLink();
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const screenFocused = useIsFocused();
  const [modelStage, setModelStage] = useState<'form' | 'closing-form' | 'picker' | 'closing-picker'>('form');
  const [modelValues, setModelValues] = useState<ProfileValues>({ followsDefault: true, modelChain: '[]' });
  const [importing, setImporting] = useState(false);
  const [openingImport, setOpeningImport] = useState(false);
  const openImport = () => setOpeningImport(true);
  const creationClosed = () => { if (modelStage === 'closing-form') { setModelStage('picker'); return; } if (openingImport) { setOpeningImport(false); setImporting(true); } else onClosed?.(); };
  const [data, setData] = useState<CompanionProfileData | null>(null);
  const [values, setValues] = useState<ProfileValues>({ name: '', avatarImageBase64: '' });
  const [loading, setLoading] = useState(false);
  const [portraitChanged, setPortraitChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [nameTaken, setNameTaken] = useState(false);
  // The host may already hold the sent teammate under this request; a retry must resend exactly it.
  const [unconfirmed, setUnconfirmed] = useState(false);
  const inFlight = useRef(false);
  const current = useRef(0);
  // Intent identity survives an ambiguous ACK, capability reload and reconnect.
  // The account-keyed component and an explicit new opening are reset boundaries.
  const requestId = useRef<string | null>(null);
  const ref = { collectionId, kind: 'bot', id: 'create' };
  // Desktop BotRosterView: names must be distinguishable before submitting (NFKC, trimmed, case-insensitive).
  // The host still rejects collisions with teammates this list does not show.
  const { user, accountGeneration } = useAuth();
  const takenNames = useMemo(() => new Set(readRemoteCollectionCache(`${user?.id ?? ''}:${accountGeneration}`, collectionId)
    .filter(row => row.host.deviceId === deviceId && row.item.ref.kind === 'bot')
    .map(row => normalizeTeammateName(resolveRemoteText(row.item.display.title, i18n.language)))),
  // Re-read whenever the sheet opens; the roster cache is not reactive.
  [accountGeneration, collectionId, deviceId, i18n.language, user?.id, visible]);
  const typedName = typeof values.name === 'string' ? values.name : '';
  const duplicate = !!typedName.trim() && takenNames.has(normalizeTeammateName(typedName));
  // A one-use create action is consumed by a failed attempt; re-read it without clearing the form or the notice.
  const reload = async (keepError = false) => {
    const sequence = ++current.current; if (!keepError) setError(false); setLoading(true);
    try {
      await openLink(deviceId);
      const next = await loadCompanionProfile(invoke, deviceId, ref, i18n.language);
      if (current.current === sequence) {
        setData(next);
        setModelValues(previous => previous.followsDefault === true && !unconfirmed
          ? { ...previous, modelChain: next.panels[0]?.creationModelChain ?? '[]' } : previous);
      }
    } catch { if (current.current === sequence) setError(true); }
    finally { if (current.current === sequence) setLoading(false); }
  };
  useEffect(() => {
    if (visible) { setModelStage('form'); setModelValues({ followsDefault: true, modelChain: '[]' }); setImporting(false); setOpeningImport(false); requestId.current = null; setPortraitChanged(false); setNameTaken(false); setUnconfirmed(false); setValues({ name: '', avatarImageBase64: randomCompanionPortrait() }); }
  }, [visible]);
  useEffect(() => {
    setData(null); setError(false);
    if (visible && online) void reload();
    return () => { current.current++; };
  }, [visible, online, deviceId, collectionId]);
  const supportsModel = typeof data?.panels[0]?.creationModelChain === 'string';
  const modelChain = readCompanionModelChain(modelValues.modelChain);
  const modelMissing = supportsModel && !modelChain.length;
  const dirty = !!String(values.name ?? '').trim() || portraitChanged || modelValues.followsDefault !== true;
  const change = (next: ProfileValues) => { if (unconfirmed) return; if (next.avatarImageBase64 !== values.avatarImageBase64) setPortraitChanged(true); setValues(next); };
  const close = () => {
    if (inFlight.current) return;
    if (!dirty) { onClose(); return; }
    Alert.alert(t('devices.companions.automation.unsavedTitle'), t('devices.companions.automation.unsavedBody'), [
      { text: t('devices.common.cancel'), style: 'cancel' },
      { text: t('devices.companions.automation.discard'), style: 'destructive', onPress: () => { if (!inFlight.current) onClose(); } },
    ]);
  };
  const submit = async () => {
    const panel = data?.panels[0];
    if (!panel?.action || panel.action.disabled || inFlight.current || !online || duplicate || modelMissing) return;
    inFlight.current = true; setBusy(true); setError(false); setNameTaken(false);
    const sequence = current.current;
    try {
      requestId.current ??= randomUUID();
      const response = await invokeRemoteResourceAction(invoke, { deviceId, deviceName }, { collectionId, resourceRef: ref, actionId: panel.action.id, input: { ...values, ...(supportsModel && modelValues.followsDefault !== true ? { modelChain: modelValues.modelChain } : {}), requestId: requestId.current } }, i18n.language);
      if (current.current !== sequence) return;
      const navigation = response.effects.find(effect => effect.kind === 'navigate' && effect.target.kind === 'resource');
      if (navigation?.kind !== 'navigate' || navigation.target.kind !== 'resource') throw new Error('Creation receipt missing');
      onCreated(navigation.target.ref); onClose();
    } catch (cause) {
      if (current.current === sequence) {
        const message = cause instanceof Error ? cause.message : String(cause);
        const collision = message.includes('ALREADY_EXISTS');
        // Only a host rejection proves nothing was created; then edits get a fresh request.
        const rejected = collision || message.includes('INVALID_PARAMS');
        setNameTaken(collision); setError(true); setUnconfirmed(!rejected);
        if (rejected) requestId.current = null;
        void reload(true);
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const models = supportsModel ? <CompanionModelChain deviceId={deviceId} values={modelValues}
    disabled={busy || !online || unconfirmed} onChange={next => { if (!unconfirmed) setModelValues(next); }}
    onPick={() => setModelStage('closing-form')} modelGroups={data?.panels[0]?.modelGroups}
    pushRefreshActive={visible && screenFocused} /> : null;
  const modelPicker = (
    <MountOnFirstOpen open={visible && (modelStage === 'closing-form' || modelStage === 'picker')}>
      {() => (
        <CompanionModelPicker visible={visible && modelStage === 'picker'} deviceId={deviceId} deviceName={deviceName} route={modelChain[0]}
          followsDefault={modelValues.followsDefault === true}
          onFollowDefault={() => { setModelValues({ ...modelValues, followsDefault: true }); return true; }}
          modelGroups={data?.panels[0]?.modelGroups}
          pushRefreshActive={visible && screenFocused}
          onClose={() => setModelStage('closing-picker')} onClosed={() => setModelStage('form')}
          onSelect={route => { setModelValues({ followsDefault: false, modelChain: serializeModelRoutes([route]) }); return true; }} />
      )}
    </MountOnFirstOpen>
  );
  if (importing) return <CompanionImportSheet visible={visible} onClose={onClose} onClosed={onClosed} deviceId={deviceId} deviceName={deviceName} online={online} onCreated={onCreated} />;
  const panel = data?.panels[0];
  const notice = !online ? t('devices.companionProfile.offline', { deviceName }) : error || duplicate ? t(duplicate || nameTaken ? 'devices.companionProfile.nameTaken' : 'devices.companionProfile.createFailed') : null;
  // A grey confirm button with no reason reads as a broken feature: name the two reasons the form
  // itself cannot show (a host that cannot create a buddy, and an empty name or portrait). Offline,
  // a duplicate name and an unconfirmed create already have their own notice; a missing model chain
  // is explained by the model section above, and nothing is claimed before the host has answered.
  const createHint = notice || modelMissing || loading || !data ? null
    : !panel?.action || panel.action.disabled ? t('devices.companionProfile.createHostUnsupported')
    : typeof values.name !== 'string' || !values.name.trim() || !values.avatarImageBase64 ? t('devices.companionProfile.createNeedsDetails')
    : null;
  if (Platform.OS === 'ios') return <>{modelPicker}<CompanionCreateNativeView models={models} modelMissing={modelMissing} hint={createHint ?? undefined} onImport={data?.resource.actions?.some(action => action.id === 'open-agent-import') ? openImport : undefined} deviceName={deviceName} nameTaken={nameTaken} duplicate={duplicate} locked={unconfirmed} visible={visible && !openingImport && modelStage === 'form'} onClose={close} onClosed={creationClosed} panel={panel} values={values} onChange={change} onSubmit={() => void submit()} onRetry={() => void reload()} online={online} busy={busy} loading={loading} error={error} dirty={dirty} /></>;
  // Same gate as iOS: a live, enabled host action, a name and a portrait.
  const blocked = busy || !online || !panel?.action || !!panel.action.disabled || typeof values.name !== 'string' || !values.name.trim() || !values.avatarImageBase64 || duplicate || modelMissing;
  return <>{modelPicker}<CompanionSheet visible={visible && !openingImport && modelStage === 'form'} onClose={close} onClosed={creationClosed} preventDismiss={dirty || busy} title={t('devices.companionProfile.create')}>
    <View style={styles.content}>
      {notice ? <Text accessibilityRole={online ? 'alert' : undefined} style={styles.note}>{notice}</Text> : null}
      {createHint ? <Text style={styles.note} testID="companionCreate.hint">{createHint}</Text> : null}
      {loading ? <ActivityIndicator accessibilityLabel={t('devices.resources.loading')} color={colors.textSecondary} style={styles.spinner} /> : null}
      {panel ? <CompanionProfileForm panel={panel} values={values} onChange={change} disabled={busy || !online || unconfirmed} /> : null}
      {models}
      {!panel && online && !loading ? <MainWindowActionButton action={{ label: t('devices.resources.retry'), disabled: busy, onPress: () => void reload() }} /> : null}
      {data?.resource.actions?.some(action => action.id === 'open-agent-import') ? <MainWindowActionButton action={{ label: t('devices.companionImport.entry'), disabled: busy || !online || unconfirmed, onPress: openImport }} /> : null}
      <MainWindowActionButton action={{ label: t('devices.companionProfile.create'), busy, disabled: blocked, onPress: () => void submit() }} />
      {/* The explicit exit while a draft blocks dismissal; `close` still asks before discarding. */}
      <MainWindowActionButton action={{ label: t('devices.common.cancel'), disabled: busy, onPress: close }} />
    </View>
  </CompanionSheet></>;
}

/**
 * Host-described fields, laid out like the iOS form: a select or toggle is one inline row
 * (label · value), text and pictures take a heading. Selects open the system menu.
 */
function CompanionProfileForm({ panel, values, onChange, disabled }: { panel: ProfilePanel; values: ProfileValues; onChange: (values: ProfileValues) => void; disabled: boolean }) {
  const { i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return <>{panel.action?.fields?.map(field => {
    const label = resolveRemoteText(field.label, i18n.language);
    const tuningSlot = panel.id === 'models' ? /^(?:effort|fast)([0-4])$/.exec(field.id)?.[1] : undefined;
    const fieldDisabled = disabled || (panel.id === 'models' && field.id !== 'followsDefault' && values.followsDefault === true)
      || (tuningSlot !== undefined && !values[`route${tuningSlot}`]);
    const options = field.options ?? [];
    const optionDisabled = (option: { value: string }) => fieldDisabled
      || (panel.id === 'models' && field.id.startsWith('route') && !!option.value && Object.entries(values).some(([key, value]) => key.startsWith('route') && key !== field.id && value === option.value));
    const change = (value: string | boolean) => {
      if (fieldDisabled) return;
      const next = { ...values, [field.id]: value };
      const routeSlot = panel.id === 'models' ? /^route([0-4])$/.exec(field.id)?.[1] : undefined;
      if (routeSlot !== undefined) {
        const slot = Number(routeSlot);
        if (!value) {
          for (let i = slot; i < 5; i++) {
            next[`route${i}`] = values[`route${i + 1}`] ?? '';
            next[`effort${i}`] = values[`effort${i + 1}`] ?? '';
            next[`fast${i}`] = values[`fast${i + 1}`] ?? false;
          }
        } else { next[`effort${slot}`] = ''; next[`fast${slot}`] = false; }
      }
      onChange(next);
    };
    if (field.kind === 'toggle') return <View key={field.id} style={styles.inline}>
      <Text style={[styles.heading, styles.flex]}>{label}</Text>
      <NativeSwitch accessibilityLabel={label} value={values[field.id] === true} onValueChange={change} disabled={fieldDisabled} seedColor={colors.inputCaret} />
    </View>;
    if (field.kind === 'select') return <CompanionChoice key={field.id} label={label} value={typeof values[field.id] === 'string' ? values[field.id] as string : ''} disabled={fieldDisabled}
      options={options.map(option => ({ value: option.value, label: resolveRemoteText(option.label, i18n.language), disabled: optionDisabled(option) }))} onChange={change} />;
    return <View key={field.id} style={styles.field}>
      <Text style={styles.heading}>{label}</Text>
      {field.id === 'avatarImageBase64' ? <CompanionPortraitPicker value={String(values[field.id] ?? '')} onChange={change} disabled={disabled} /> : field.id === 'portrait' && panel.portraits ? <View style={styles.choices}>{panel.portraits.map(portrait => <Pressable key={portrait.value} accessibilityRole="button" accessibilityLabel={`${label} ${Number(portrait.value) + 1}`} accessibilityState={{ selected: values[field.id] === portrait.value, disabled }} disabled={disabled} onPress={() => change(portrait.value)} style={[styles.portrait, values[field.id] === portrait.value && { borderColor: colors.textPrimary }]}><Image source={{ uri: portrait.uri }} style={styles.portraitImage} /></Pressable>)}</View>
        : <TextInput accessibilityLabel={label} editable={!disabled} multiline={field.kind === 'multiline'} maxLength={fieldMaxLength(field.id)} onChangeText={change} value={typeof values[field.id] === 'string' ? values[field.id] as string : ''} placeholderTextColor={colors.textPlaceholder} style={[styles.input, field.kind === 'multiline' && styles.multiline]} />}
    </View>;
  })}</>;
}
const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { gap: spacing.lg, paddingTop: spacing.md, paddingBottom: spacing.xl },
  identity: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 64 },
  name: { flex: 1, fontSize: typeScale.subtitle, lineHeight: lineHeight.subtitle, color: colors.textPrimary, fontWeight: fontWeight.medium },
  note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.textSecondary },
  body: { fontSize: typeScale.body, lineHeight: lineHeight.body, color: colors.textPrimary },
  heading: { fontSize: typeScale.body, lineHeight: lineHeight.body, color: colors.textPrimary, fontWeight: fontWeight.medium },
  // Mobile design guide 「分组小标签」, aligned with the group's inner padding (iOS Section title).
  groupLabel: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold, color: colors.textTertiary, paddingHorizontal: spacing.lg },
  switchLabel: { flex: 1, fontSize: typeScale.body, lineHeight: lineHeight.body, color: colors.textPrimary },
  group: { backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.container, overflow: 'hidden', paddingHorizontal: spacing.lg },
  groupText: { paddingVertical: spacing.md },
  spinner: { paddingVertical: spacing.md },
  field: { gap: spacing.sm },
  inline: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 44 },
  automationRow: { paddingVertical: spacing.sm },
  automationText: { flex: 1, gap: 2 },
  rowDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
  flex: { flex: 1 },
  input: { minHeight: 44, borderRadius: radius.pill, borderColor: colors.border, borderWidth: 1, padding: spacing.md, color: colors.textPrimary, backgroundColor: colors.surfaceElevated, fontSize: typeScale.body },
  multiline: { minHeight: 120, borderRadius: radius.control, textAlignVertical: 'top' },
  portrait: { padding: spacing.xs, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border },
  portraitImage: { width: 56, height: 56, borderRadius: radius.pill },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});
