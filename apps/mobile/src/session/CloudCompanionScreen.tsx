import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useFocusedCompanionWallpaper } from '@/theme/useFocusedCompanionWallpaper';
import { companionWallpaperKey, isWallpaperActive, useClearCompanionWallpaper, useWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';
import type { ScrollViewInstance } from 'react-native';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Alert, BackHandler, Platform, ScrollView, StyleSheet, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { Stack, useFocusEffect, useIsFocused, useNavigation } from 'expo-router';
import { useHeaderHeight } from 'expo-router/react-navigation';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { NativeSwitch } from '@/platform/chrome';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { chatHttpsUrl } from '@/chat/chatServerClient';
import {
  CLOUD_SWITCH_POLL_MS, cloudCompanionMessages, cloudSwitchArrival, cloudSwitchAfterSetHome, cloudSwitchCandidates, cloudSwitchTick,
  type CloudSwitchCandidate, type CloudSwitchState,
} from '@/chat/cloudCompanion';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { useCloudCompanionRoom } from '@/chat/useCloudCompanionRoom';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { knownMobileDeviceName } from '@/device-link/deviceName';
import { toDeviceListItems } from '@/device-link/devices';
import { cachedBotItem } from '@/device-link/remoteResourceCache';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { useRemoteDeviceDirectory, useRemoteDeviceIdentity } from './remoteSessionStore';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { useUserBubbleAppearance } from '@/theme/userBubblePreference';
import { useTaskListBack, useTaskListNativeBackMatchesHome } from '@/utils/useTaskListBack';
import { BOT_GROUP_MESSAGE_AVATAR_SIZE } from './BotGroupAvatars';
import { BotGroupMessageAttachments } from './BotGroupMessageAttachments';
import { ChatMediaTintColor } from './ChatMediaTint';
import { BotGroupMarkdownText, BotGroupUserText } from './BotGroupMessageText';
import { hasRichAnswer } from '@cindy/maker-shared/rich-answer';
import { MarkdownBody } from './MessageRenderer';
import { InlinePreviewCovered } from './messageHistoryActivity';
import { ImageLightbox } from './ImageLightbox';
import { lightboxImagesForPayload } from './messageGallery';
import type { MessagePayload } from './messagePayload';
import { isDirectPreviewableMediaUrl } from './remoteMedia';
import { buildMessageContentLayout } from './messageContentLayout';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { CHAT_HEADER_MARK_SIZE, ChatIdentityHeader, ChatIdentitySubtitle } from './ChatIdentityHeader';
import { CompanionCardActions, CompanionCardButton } from './CompanionCardButton';
import { CompanionSettingsRow } from './CompanionSettingsRow';
import { CompanionSheet } from './CompanionSheet';
import { staleCompanionChatCount } from './teammateNavigation';
import { useTeammateNavigation } from './useTeammateNavigation';
import { TEAMMATE_COLLECTION_ID, useTeammateRoster } from './useTeammateRoster';
import { reuseJsonSnapshot } from '@/utils/reuseJsonSnapshot';
import { usePartnerConversationVisit } from './partnerConversationVisits';

const PRESENCE_DOT = 6;
const REPLY_AVATAR_GAP = 10;
const LOAD_OLDER_THRESHOLD_PX = 120;
const STICK_TO_BOTTOM_PX = 48;
const PICKER_DIRECTORY_RETRY_MS = 2_000;
const PICKER_DIRECTORY_REFRESH_MS = 10_000;
const NO_MENTIONS: readonly string[] = [];
const noRemoteMedia = async (): Promise<never> => { throw new Error('REMOTE_MEDIA_UNAVAILABLE'); };

type PickerStatus = 'loading' | 'ready' | 'noTargets' | 'devicesFailed';

function subscribeAppForegroundChanges(listener: () => void): () => void {
  const subscription = subscribeAppForegroundState(listener);
  return () => subscription.remove();
}

export function CloudCompanionScreen({ actorId, botId, deviceId, deviceName, title, explicitSwitch = false }: {
  actorId: string; botId: string; deviceId: string; deviceName: string; title: string; explicitSwitch?: boolean;
}) {
  useFocusedCompanionWallpaper(companionWallpaperKey(botId, deviceId, true));
  const { t } = useTranslation();
  const { colors, mode } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const { width, barEdge } = useAdaptiveWindow();
  const nativeHeader = Platform.OS === 'ios' && barEdge === 'none';
  const nativeHeaderHeight = useHeaderHeight();
  const answerLayout = useMemo(() => buildMessageContentLayout({ screenWidth: width }), [width]);
  const styles = useThemedStyles(makeStyles);
  const focused = useIsFocused();
  const backToTaskList = useTaskListBack();
  const nativeBackMatchesHome = useTaskListNativeBackMatchesHome();
  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler?.addEventListener?.('hardwareBackPress', () => { backToTaskList(); return true; });
    return () => sub?.remove?.();
  }, [backToTaskList]));
  const { user, accountGeneration } = useAuth();
  const [openMedia, setOpenMedia] = useState<Extract<MessagePayload, { kind: 'media' }> | null>(null);
  const openPayload = useCallback((payload: MessagePayload) => {
    if (payload.kind === 'media' && (payload.media.kind === 'image' || payload.media.kind === 'video')
      && isDirectPreviewableMediaUrl(payload.media.url)) setOpenMedia(payload);
  }, []);
  useEffect(() => { setOpenMedia(null); }, [actorId, accountGeneration]);
  const gallery = useMemo(() => openMedia ? lightboxImagesForPayload([], openMedia) : [], [openMedia]);
  const { readDeviceList, rosterVersion = 0, availabilityVersion, presenceVersion, connectionEpoch } = useDeviceLink();
  const eligibilityVersion = availabilityVersion ?? presenceVersion;
  const revoked = useRevokedDevices();
  const navigation = useTeammateNavigation();
  const home = useCloudCompanionHome(true);
  const actor = home.actors.find(candidate => candidate.id === actorId) ?? null;
  const name = actor?.name || title;
  const currentHome = actor?.homeDeviceId ?? deviceId;
  const room = useCloudCompanionRoom(actorId, name, true);
  const { colors: userBubbleColors } = useUserBubbleAppearance();
  const cached = cachedBotItem(user?.id ?? '', TEAMMATE_COLLECTION_ID, deviceId, botId);
  const imageUrl = useMemo(() => {
    try { return actor?.avatar ? chatHttpsUrl(actor.avatar) : null; } catch { return null; }
  }, [actor?.avatar]);

  const directorySnapshot = useRemoteDeviceDirectory();
  const identityDevices = useRemoteDeviceIdentity();
  const [pickerDeviceNames, setPickerDeviceNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const deviceLabel = (id: string | null) => {
    if (!id) return t('devices.cloudCompanion.unknownDevice');
    const resolved = knownMobileDeviceName(id, undefined, directorySnapshot?.devices)
      ?? knownMobileDeviceName(id, pickerDeviceNames.get(id))
      ?? knownMobileDeviceName(id, undefined, identityDevices)
      ?? (id === deviceId ? knownMobileDeviceName(deviceId, deviceName) : undefined)
      ?? knownMobileDeviceName(id, home.deviceNames?.get(id));
    return resolved || t('devices.cloudCompanion.unknownDevice');
  };
  const homeName = deviceLabel(currentHome);
  const homeOffline = t('devices.cloudCompanion.homeOffline', { device: homeName });

  const [candidates, setCandidates] = useState<CloudSwitchCandidate[]>([]);
  const [pickerRosterVersion, setPickerRosterVersion] = useState<number | null>(null);
  const picker = pickerRosterVersion === rosterVersion;
  const [pickerStatus, setPickerStatus] = useState<PickerStatus>('loading');
  const pendingChoice = useRef<CloudSwitchCandidate | null>(null);
  const [switching, setSwitching] = useState<CloudSwitchState>({ phase: 'idle' });
  const switchingRef = useRef(switching); switchingRef.current = switching;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [keepLocalProject, setKeepLocalProject] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  const [attachmentOpenRequest, setAttachmentOpenRequest] = useState<{ messageId: string; id: string; nonce: number } | null>(null);
  const deleteInFlight = useRef(false);
  const deletedPendingNotice = useRef<string | null>(null);
  const clearCompanionWallpaper = useClearCompanionWallpaper();
  const mounted = useRef(true);
  const rosterVersionRef = useRef(rosterVersion);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (rosterVersionRef.current === rosterVersion) return;
    rosterVersionRef.current = rosterVersion;
    pendingChoice.current = null;
    setCandidates([]);
    setPickerRosterVersion(null);
    setPickerDeviceNames(new Map());
  }, [rosterVersion]);

  const openPicker = () => {
    if (picker) return;
    setCandidates([]);
    setPickerStatus('loading');
    setPickerRosterVersion(rosterVersion);
  };

  const openDeleteSheet = () => {
    if (deleteInFlight.current) return;
    setKeepLocalProject(false);
    setDeleteError(false);
    setDeleteOpen(true);
  };

  const confirmDelete = async () => {
    if (deleteInFlight.current) return;
    deleteInFlight.current = true;
    setDeleting(true);
    setDeleteError(false);
    const wallpaperKey = companionWallpaperKey(botId, deviceId, true);
    try {
      await home.deleteCompanion(actorId, { keepLocalProject });
      if (!mounted.current) return;
      void clearCompanionWallpaper(wallpaperKey).catch(() => undefined);
      deletedPendingNotice.current = t('devices.companionProfile.deleteSucceeded');
      setDeleteOpen(false);
    } catch {
      if (mounted.current) setDeleteError(true);
    } finally {
      deleteInFlight.current = false;
      if (mounted.current) setDeleting(false);
    }
  };

  useEffect(() => {
    if (!picker || !focused) return;
    let request = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (fresh: boolean) => {
      const run = ++request;
      let empty = true;
      try {
        const response = await readDeviceList({ fresh });
        if (run !== request) return;
        const rows = toDeviceListItems(response.devices, Date.now(), revoked);
        const nextNames = new Map<string, string>();
        for (const row of rows) {
          const known = knownMobileDeviceName(row.device.deviceId, row.device.name);
          if (known) nextNames.set(row.device.deviceId, known);
        }
        setPickerDeviceNames(previous => previous.size === nextNames.size && [...nextNames].every(([id, value]) => previous.get(id) === value) ? previous : nextNames);
        const next = cloudSwitchCandidates(rows, currentHome);
        setCandidates(previous => reuseJsonSnapshot(previous, next));
        setPickerStatus(next.length ? 'ready' : 'noTargets');
        empty = next.length === 0;
      } catch {
        if (run !== request) return;
        setPickerStatus('devicesFailed');
      }
      timer = setTimeout(() => { void refresh(false); }, fresh && empty ? PICKER_DIRECTORY_RETRY_MS : PICKER_DIRECTORY_REFRESH_MS);
    };
    const subscription = subscribeAppForegroundState(state => {
      request++;
      clearTimeout(timer);
      if (state === 'active') void refresh(true);
    });
    const initialState = getEffectiveAppState();
    if (initialState !== 'background' && initialState !== 'inactive') void refresh(true);
    return () => { request++; clearTimeout(timer); subscription.remove(); };
  }, [connectionEpoch, currentHome, eligibilityVersion, focused, picker, readDeviceList, revoked, rosterVersion]);

  const moveTo = async (target: CloudSwitchCandidate) => {
    setSwitching({ phase: 'requesting', target });
    try {
      const result = await home.setHome(actorId, target.deviceId, currentHome);
      if (!mounted.current) return;
      const next = cloudSwitchAfterSetHome(target, result, Date.now());
      setSwitching(next);
      if (next.phase === 'conflict') void home.refresh();
    } catch {
      if (mounted.current) setSwitching({ phase: 'failed', target });
    }
  };

  const waiting = switching.phase === 'waiting';
  const roster = useTeammateRoster(true);
  const rosterRef = useRef(roster); rosterRef.current = roster;
  const openTeammate = useRef(navigation.openTeammate); openTeammate.current = navigation.openTeammate;
  const tick = useCallback(() => {
    const { state, arrived } = cloudSwitchTick(switchingRef.current, rosterRef.current.items, botId, Date.now(),
      row => rosterRef.current.isOnline(row.host));
    if (arrived) {
      switchingRef.current = { phase: 'idle' };
      setSwitching(switchingRef.current);
      void openTeammate.current(arrived, { replace: true, leaving: { botId, deviceId } });
    } else if (state !== switchingRef.current) setSwitching(state);
  }, [botId, deviceId]);
  useEffect(() => { if (waiting) tick(); });
  const stackNavigation = useNavigation();
  const enteredFromCompanionChat = useRef<boolean | null>(null);
  if (enteredFromCompanionChat.current === null) {
    const state = stackNavigation.getState();
    enteredFromCompanionChat.current = explicitSwitch
      || (state ? staleCompanionChatCount(state.routes.slice(0, state.index + 1), botId, deviceId) > 0 : false);
  }
  const currentHomeHost = useMemo(
    () => currentHome ? { deviceId: currentHome, deviceName: homeName } : null,
    [currentHome, homeName],
  );
  const arrivalRow = !enteredFromCompanionChat.current && switching.phase === 'idle' && currentHome
    ? cloudSwitchArrival(roster.items, currentHome, botId, row => roster.isOnline(row.host))
    : null;
  const arrivalRowKey = arrivalRow
    ? JSON.stringify([arrivalRow.key, arrivalRow.host.deviceId])
    : null;
  const [handback, setHandback] = useState<
    | { status: 'idle' }
    | { status: 'pending' | 'done' | 'failed'; rowKey: string }
  >({ status: 'idle' });
  const handbackRowKey = handback.status === 'idle' ? null : handback.rowKey;
  const handbackAttempt = useRef<object | null>(null);
  useEffect(() => {
    if (enteredFromCompanionChat.current || switching.phase !== 'idle') return;
    if (!arrivalRow || arrivalRowKey === null) {
      if (handback.status === 'done' || handback.status === 'failed') {
        setHandback({ status: 'idle' });
      }
      return;
    }
    if (handback.status !== 'idle' && handbackRowKey === arrivalRowKey) return;
    if (handback.status === 'pending' || handbackAttempt.current !== null) return;
    const attempt = {};
    handbackAttempt.current = attempt;
    setHandback({ status: 'pending', rowKey: arrivalRowKey });
    let request: unknown;
    try {
      request = openTeammate.current(arrivalRow, { replace: true });
    } catch {
      if (mounted.current && handbackAttempt.current === attempt) {
        handbackAttempt.current = null;
        setHandback({ status: 'failed', rowKey: arrivalRowKey });
      }
      return;
    }
    void Promise.resolve(request).then(
      () => {
        if (mounted.current && handbackAttempt.current === attempt) {
          handbackAttempt.current = null;
          setHandback({ status: 'done', rowKey: arrivalRowKey });
        }
      },
      () => {
        if (mounted.current && handbackAttempt.current === attempt) {
          handbackAttempt.current = null;
          setHandback({ status: 'failed', rowKey: arrivalRowKey });
        }
      },
    );
  }, [arrivalRow, arrivalRowKey, handback.status, handbackRowKey, switching.phase]);
  const handbackFailed = handback.status === 'failed' && handbackRowKey === arrivalRowKey;
  const hostPending = Boolean(
    !enteredFromCompanionChat.current
    && switching.phase === 'idle'
    && !picker
    && !deleteOpen
    && (
      handback.status === 'pending'
      || (arrivalRow !== null && !handbackFailed)
      || (currentHomeHost && roster.isHostPending?.(currentHomeHost) === true)
    ),
  );
  const connectingLabel = t('deviceLink.avatarConnection.connecting');
  const headerSubtitleLabel = hostPending ? connectingLabel : homeOffline;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { void rosterRef.current.refresh(); tick(); }, CLOUD_SWITCH_POLL_MS);
    return () => clearInterval(timer);
  }, [tick, waiting]);

  const messages = useMemo(() => cloudCompanionMessages(room.messages, actorId), [actorId, room.messages]);
  const appActive = useSyncExternalStore(subscribeAppForegroundChanges, getEffectiveAppState, getEffectiveAppState) === 'active';
  usePartnerConversationVisit({
    enabled: focused && appActive && room.status === 'ready' && messages.length > 0,
    userId: user?.id ?? '', deviceId: currentHome, botId,
  });
  const scrollRef = useRef<ScrollViewInstance>(null);
  const stickToBottom = useRef(true);
  const userScrolling = useRef(false);
  const previousScroll = useRef<{ offsetY: number; contentHeight: number; viewportHeight: number } | null>(null);
  const updateScrollPosition = (event: NativeSyntheticEvent<NativeScrollEvent>, duringGesture: boolean) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const metrics = {
      offsetY: contentOffset.y,
      contentHeight: contentSize.height,
      viewportHeight: layoutMeasurement.height,
    };
    const previous = previousScroll.current;
    previousScroll.current = metrics;
    const movedUp = previous !== null && previous.contentHeight === metrics.contentHeight
      && previous.viewportHeight === metrics.viewportHeight && metrics.offsetY < previous.offsetY;
    const userMoved = duringGesture || movedUp;
    const atBottom = metrics.contentHeight - metrics.offsetY - metrics.viewportHeight < STICK_TO_BOTTOM_PX;
    if (atBottom || userMoved) stickToBottom.current = atBottom;
    if (userMoved && metrics.offsetY < LOAD_OLDER_THRESHOLD_PX && room.before && !room.loadingOlder
      && metrics.contentHeight > metrics.viewportHeight) {
      stickToBottom.current = false;
      void room.loadOlder();
    }
  };
  const finishScrollGesture = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    updateScrollPosition(event, true);
    userScrolling.current = false;
  };

  const avatar = (size: number) => <RemoteCompanionAvatar avatar={cached?.display.avatar} imageUrl={imageUrl} deviceId={deviceId} name={name}
    online={false} size={size} framed />;

  const status = (() => {
    switch (switching.phase) {
      case 'waiting':
        return <View accessibilityLiveRegion="polite" style={styles.statusBlock} testID="cloudCompanion.waiting">
          <View style={styles.statusRow}>
            <ActivityIndicator color={colors.textSecondary} />
            <Text style={styles.statusStrong}>{t('devices.cloudCompanion.preparing', { device: switching.target.name })}</Text>
          </View>
          <Text style={styles.bannerCopy}>{t('devices.cloudCompanion.preparingHint')}</Text>
        </View>;
      case 'timeout':
        return <Text accessibilityRole="alert" style={styles.bannerCopy} testID="cloudCompanion.timeout">
          {t('devices.cloudCompanion.timeout', { device: switching.target.name })}</Text>;
      case 'conflict':
        return <Text accessibilityRole="alert" style={styles.bannerCopy} testID="cloudCompanion.conflict">
          {t('devices.cloudCompanion.conflict', { name, device: deviceLabel(switching.homeDeviceId) })}</Text>;
      case 'failed':
        return <Text accessibilityRole="alert" style={styles.bannerCopy} testID="cloudCompanion.failed">{t('devices.cloudCompanion.switchFailed')}</Text>;
      default:
        return null;
    }
  })();

  let timeline;
  if (hostPending && (room.status !== 'ready' || messages.length === 0)) {
    timeline = <View style={styles.center} testID="cloudCompanion.connecting">
      <ActivityIndicator color={colors.textSecondary} />
      <Text style={styles.centerText}>{connectingLabel}</Text>
    </View>;
  } else if (room.status === 'loading') {
    timeline = <View style={styles.center}><ActivityIndicator color={colors.textSecondary} /></View>;
  } else if (room.status === 'error') {
    timeline = <View style={styles.center} testID="cloudCompanion.loadFailed">
      <Text style={styles.centerText}>{t('devices.cloudCompanion.loadFailed')}</Text>
      <CompanionCardActions>
        <CompanionCardButton label={t('devices.resources.retry')} onPress={() => { void room.reload(); }} testID="cloudCompanion.reload" />
      </CompanionCardActions>
    </View>;
  } else {
    timeline = <ScrollView ref={scrollRef} style={styles.flex} contentContainerStyle={styles.timeline}
      maintainVisibleContentPosition={{ minIndexForVisible: 1 }}
      onScroll={event => updateScrollPosition(event, userScrolling.current)} scrollEventThrottle={64}
      onScrollBeginDrag={() => { userScrolling.current = true; }}
      onScrollEndDrag={finishScrollGesture}
      onMomentumScrollBegin={() => { userScrolling.current = true; }}
      onMomentumScrollEnd={finishScrollGesture}
      onContentSizeChange={() => { if (stickToBottom.current && !userScrolling.current) scrollRef.current?.scrollToEnd({ animated: false }); }}
      testID="cloudCompanion.timeline">
      <View style={styles.olderSlot}>
        {room.loadingOlder ? <ActivityIndicator color={colors.textTertiary} testID="cloudCompanion.loadingOlder" />
          : room.before ? <CompanionCardActions>
            <CompanionCardButton label={t('devices.cloudCompanion.loadOlder')} onPress={() => { stickToBottom.current = false; void room.loadOlder(); }}
              testID="cloudCompanion.loadOlder" />
          </CompanionCardActions> : null}
      </View>
      {messages.length === 0 ? <Text style={styles.centerText} testID="cloudCompanion.empty">{t('devices.cloudCompanion.empty')}</Text> : null}
      {messages.map((message, index) => {
        const inlineAttachmentIds = message.attachments.length ? new Set(message.attachments.map(item => item.id)) : undefined;
        const openInlineAttachment = inlineAttachmentIds
          ? (attachmentId: string) => setAttachmentOpenRequest(prev => ({ messageId: message.id, id: attachmentId, nonce: (prev?.nonce ?? 0) + 1 }))
          : undefined;
        const attachments = message.attachments.length
          ? <BotGroupMessageAttachments messageId={message.id} attachments={message.attachments} align={message.fromCompanion ? 'left' : 'right'}
            onResolveRemoteMedia={noRemoteMedia} resolveServerMedia={room.media} previewServerImages={false}
            openRequest={attachmentOpenRequest?.messageId === message.id ? attachmentOpenRequest : null} /> : null;
        if (!message.fromCompanion) return <View key={message.id} style={styles.userRow} testID="cloudCompanion.message.user">
          <View style={styles.userColumn}>
            {message.text ? <View style={[
              styles.userBubble,
              isWallpaperActive(wallpaper, paperAppearance) && { backgroundColor: wallpaperRaisedFill(colors.surfaceElevated, mode, paperAppearance) },
              userBubbleColors && { backgroundColor: userBubbleColors.background, borderColor: userBubbleColors.border },
            ]}>
              <BotGroupUserText content={message.text} mentionLabels={NO_MENTIONS} />
            </View> : null}
            {attachments}
          </View>
        </View>;
        const continued = index > 0 && messages[index - 1]!.fromCompanion;
        return <View key={message.id} style={[styles.replyRow, continued && styles.replyRowContinued]} testID="cloudCompanion.message.companion">
          {continued ? <View style={styles.avatarSpacer} /> : <View style={styles.avatarSlot}>{avatar(BOT_GROUP_MESSAGE_AVATAR_SIZE)}</View>}
          <View style={styles.replyColumn}>
            {!message.text ? null : hasRichAnswer(message.text)
              ? <InlinePreviewCovered.Provider value={!!openMedia}><MarkdownBody renderRichAnswers publicMediaOnly
                  groupExternalLinks="interactive" inlineAttachmentIds={inlineAttachmentIds} onOpenInlineAttachment={openInlineAttachment}
                  markdownImageCacheKey={`cloud:${actorId}:${message.id}`} layout={answerLayout} text={message.text} selectable onOpenPayload={openPayload} /></InlinePreviewCovered.Provider>
              : <BotGroupMarkdownText content={message.text} richContent inlineAttachmentIds={inlineAttachmentIds} onOpenInlineAttachment={openInlineAttachment} />}
            {attachments}
          </View>
        </View>;
      })}
    </ScrollView>;
  }

  const visibleCandidates = candidates.filter(candidate => candidate.deviceId !== currentHome && !revoked.has(candidate.deviceId));
  return <SafeAreaView style={[styles.screen, nativeHeader && { paddingTop: nativeHeaderHeight }]}
    edges={nativeHeader ? ['left', 'right', 'bottom'] : ['top', 'left', 'right', 'bottom']} testID="cloudCompanion.screen">
      <WallpaperBackdrop />
    <Stack.Screen options={nativeHeader ? { gestureEnabled: nativeBackMatchesHome } : { headerShown: false, gestureEnabled: nativeBackMatchesHome }} />
    <ChatIdentityHeader testIDPrefix="cloudCompanion" nativeHeader={nativeHeader}
      mark={avatar(CHAT_HEADER_MARK_SIZE)}
      title={name}
      subtitle={hostPending ? <View style={styles.subtitleRow} testID="cloudCompanion.header.connecting">
        <ChatIdentitySubtitle>{connectingLabel}</ChatIdentitySubtitle>
      </View> : <View style={styles.subtitleRow}>
        <View style={styles.presenceOff} testID="cloudCompanion.header.presence" />
        <ChatIdentitySubtitle>{homeOffline}</ChatIdentitySubtitle>
      </View>}
      identityLabel={[name, headerSubtitleLabel].join(', ')}
      onBack={backToTaskList} />
    {hostPending ? null : <View style={styles.banner} testID="cloudCompanion.banner">
      <Text style={styles.bannerTitle}>{homeOffline}</Text>
      {status ?? <Text style={styles.bannerCopy}>{t('devices.cloudCompanion.readOnlyNote')}</Text>}
      {waiting ? null : <CompanionCardActions>
        {switching.phase === 'timeout' ? <CompanionCardButton label={t('devices.resources.retry')} testID="cloudCompanion.retryWait"
          onPress={() => setSwitching({ phase: 'waiting', target: switching.target, since: Date.now() })} /> : null}
        <CompanionCardButton destructive disabled={switching.phase === 'requesting' || deleting} label={t('devices.cloudCompanion.deleteAction')} testID="cloudCompanion.delete"
          onPress={openDeleteSheet} />
        <CompanionCardButton primary busy={switching.phase === 'requesting'} disabled={deleting} label={t('devices.cloudCompanion.switchAction')} testID="cloudCompanion.switch"
          onPress={openPicker} />
      </CompanionCardActions>}
    </View>}
    <ChatMediaTintColor.Provider value={colors.textPrimary}>{timeline}</ChatMediaTintColor.Provider>
    {openMedia ? <ImageLightbox images={gallery} initialUrl={openMedia.media.url}
      onClose={() => setOpenMedia(null)} onResolveRemoteMedia={noRemoteMedia} /> : null}
    {hostPending ? null : <View style={styles.footer} testID="cloudCompanion.composerHint">
      <Text style={styles.footerText}>{t('devices.cloudCompanion.composerHint')}</Text>
    </View>}
    <CompanionSheet visible={picker} title={t('devices.cloudCompanion.switchAction')} testID="cloudCompanion.picker"
      onClose={() => { pendingChoice.current = null; setPickerRosterVersion(null); }}
      onClosed={() => { const choice = pendingChoice.current; pendingChoice.current = null;
        if (choice && rosterVersionRef.current === rosterVersion && choice.deviceId !== currentHome && !revoked.has(choice.deviceId)) void moveTo(choice); }}>
      {pickerStatus === 'loading' ? <ActivityIndicator color={colors.textSecondary} style={styles.pickerStatus} /> : null}
      {pickerStatus === 'devicesFailed' || (pickerStatus === 'noTargets' && !visibleCandidates.length)
        ? <Text accessibilityLiveRegion="polite" style={[styles.bannerCopy, styles.pickerStatus]} testID={`cloudCompanion.${pickerStatus}`}>
          {t(`devices.cloudCompanion.${pickerStatus}`)}</Text> : null}
      {visibleCandidates.map(candidate => <CompanionSettingsRow key={candidate.deviceId} icon={null} label={candidate.name}
        testID={`cloudCompanion.picker.${candidate.deviceId}`}
        onPress={() => { pendingChoice.current = candidate; setPickerRosterVersion(null); }} />)}
    </CompanionSheet>
    <CompanionSheet visible={deleteOpen} title={t('devices.cloudCompanion.deleteTitle', { name })} testID="cloudCompanion.deleteSheet"
      preventDismiss={deleting}
      onClose={() => { if (!deleting) setDeleteOpen(false); }}
      onClosed={() => {
        const notice = deletedPendingNotice.current;
        deletedPendingNotice.current = null;
        if (notice) {
          backToTaskList();
          Alert.alert(notice);
        }
      }}>
      <View style={styles.deleteContent}>
        <Text style={styles.deleteBody}>
          {t(
            keepLocalProject
              ? 'devices.cloudCompanion.deleteDescriptionKeepProject'
              : 'devices.cloudCompanion.deleteDescriptionPurge',
            { name },
          )}
        </Text>
        <View style={styles.deleteOptionRow}>
          <Text style={styles.deleteOptionLabel}>{t('devices.companionProfile.keepLocalProject')}</Text>
          <NativeSwitch
            accessibilityLabel={t('devices.companionProfile.keepLocalProject')}
            value={keepLocalProject}
            disabled={deleting}
            onValueChange={setKeepLocalProject}
            seedColor={colors.inputCaret}
          />
        </View>
        {deleteError ? (
          <Text accessibilityRole="alert" style={styles.deleteError} testID="cloudCompanion.deleteError">
            {t('devices.companionProfile.deleteFailed')}
          </Text>
        ) : null}
        <MainWindowActionButton action={{
          label: t('devices.cloudCompanion.deleteConfirm'),
          busy: deleting,
          disabled: deleting,
          tone: 'danger',
          onPress: () => void confirmDelete(),
        }} />
        <MainWindowActionButton action={{
          label: t('devices.common.cancel'),
          disabled: deleting,
          onPress: () => setDeleteOpen(false),
        }} />
      </View>
    </CompanionSheet>
  </SafeAreaView>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.surface },
  flex: { flex: 1 },
  subtitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  presenceOff: { width: PRESENCE_DOT, height: PRESENCE_DOT, borderRadius: radius.pill, backgroundColor: colors.borderStrong },
  banner: { marginHorizontal: spacing.lg, marginBottom: spacing.sm, padding: spacing.lg, gap: spacing.xs, backgroundColor: colors.surfaceElevated,
    borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.container },
  bannerTitle: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  bannerCopy: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  pickerStatus: { marginVertical: spacing.sm },
  statusBlock: { gap: spacing.xs },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  statusStrong: { flexShrink: 1, color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.sm },
  centerText: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center' },
  timeline: { flexGrow: 1, justifyContent: 'flex-end', gap: spacing.lg, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  olderSlot: { alignItems: 'center' },
  userRow: { flexDirection: 'row', justifyContent: 'flex-end' },
  userColumn: { flex: 1, minWidth: 0, alignItems: 'flex-end', gap: spacing.xs },
  userBubble: { maxWidth: '86%', backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container, padding: spacing.md },
  replyRow: { flexDirection: 'row', alignItems: 'flex-start', gap: REPLY_AVATAR_GAP },
  replyRowContinued: { marginTop: -spacing.sm },
  avatarSlot: { marginTop: 2 },
  avatarSpacer: { width: BOT_GROUP_MESSAGE_AVATAR_SIZE },
  replyColumn: { flex: 1, minWidth: 0, gap: spacing.xs },
  footer: { marginHorizontal: spacing.lg, marginTop: spacing.xs, marginBottom: spacing.sm, minHeight: 44, justifyContent: 'center',
    paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderRadius: radius.pill, backgroundColor: colors.surfaceChip },
  footerText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center' },
  deleteContent: { gap: spacing.md, paddingBottom: spacing.sm },
  deleteBody: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  deleteOptionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.md,
    paddingHorizontal: spacing.md, paddingVertical: spacing.sm, minHeight: 48, borderRadius: radius.container,
    backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
  deleteOptionLabel: { flex: 1, color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  deleteError: { color: colors.errorText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
