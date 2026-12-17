import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Laptop,
  Link,
  MessageSquare,
  Pin,
  Plus,
  X,
} from 'lucide-react-native';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { useIsFocused, useNavigation, useRouter } from 'expo-router';
import { usePreventRemove } from 'expo-router/react-navigation';
import { goBackGuarded } from '@/utils/backGuard';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { Text } from '@/components/AppText';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { toDeviceListItems } from '@/device-link/devices';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useAuth } from '@/auth/AuthContext';
import {
  discardIncomingShareBatch,
  incomingShareDestination,
  incomingShareGroupDestination,
  incomingShareText,
  leaveIncomingShareChooser,
  removeIncomingSharePayload,
  selectIncomingShareDestination,
  useIncomingShareBatchById,
  useUnassignedIncomingShareBatches,
} from '@/session/incomingShare';
import { useHomeRosterReader } from '@/session/HomeRosterContext';
import { useTeammateRoster } from '@/session/useTeammateRoster';
import { useBotGroupRoster } from '@/session/useBotGroupRoster';
import { BotGroupDuoAvatar, useBotGroupIdentities } from '@/session/BotGroupAvatars';
import { botGroupPictureFromAvatar } from '@cindy/maker-shared/botGroupChat';
import { OFFLINE_AVATAR_OPACITY } from '@/session/BotGroupList';
import { botGroupMemberLinks, orderedBotGroups } from '@/session/botGroupRemote';
import { botGroupRoute } from '@/session/botGroupNavigation';
import { orderedTeammates, teammateResourceRoute } from '@/session/teammateNavigation';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { readNewSessionPreferences } from '@/session/newSessionPreferenceStore';
import { serializeNewSessionDeviceOptions, type NewSessionDeviceOption } from '@/session/newSession';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

type TaskStatus = 'awaiting' | 'running' | 'idle';

type Task = {
  deviceId: string;
  deviceName: string;
  session: RemoteSession;
};

type PeopleEntry =
  | { kind: 'bot'; row: HostedRemoteCollectionItem }
  | { kind: 'group'; row: HostedRemoteCollectionItem };

type Row = { key: string } & (
  | { kind: 'new' }
  | { kind: 'heading'; label: string }
  | { kind: 'status'; label?: string; loading?: boolean; retry?: 'roster' | 'tasks' }
  | { kind: 'people'; items: PeopleEntry[] }
  | { kind: 'task'; item: Task; status: TaskStatus }
);

const REMOVE_BADGE_HIT_SLOP = { top: 11, right: 11, bottom: 11, left: 11 } as const;
const DEVICE_CHIP_HIT_SLOP = { top: 8, right: 8, bottom: 8, left: 8 } as const;

function resolveTaskStatus(sessionId: string, deviceId: string): TaskStatus {
  const phase = remoteSessionStore.getSessionLiveActivity?.(sessionId, deviceId)?.phase;
  if (phase === 'needs-interaction') return 'awaiting';
  if (phase === 'running' || remoteSessionStore.isSessionRunning?.(sessionId, deviceId)) return 'running';
  return 'idle';
}

function taskStatusRank(status: TaskStatus): number {
  return status === 'awaiting' ? 2 : status === 'running' ? 1 : 0;
}

function isUrlText(text: string): boolean {
  return text.split('\n').some((line) => /^https?:\/\/\S+$/i.test(line.trim()));
}

function IncomingShareGroupTile({
  row,
  online,
  handoffPending,
  subtitle,
  onPress,
}: {
  row: HostedRemoteCollectionItem;
  online: boolean;
  handoffPending: boolean;
  subtitle: string;
  onPress(): void;
}) {
  const { t, i18n } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const identityFor = useBotGroupIdentities(row.host.deviceId);
  const name = resolveRemoteText(row.item.display.title, i18n.language);
  const members = botGroupMemberLinks(row.item, i18n.language).map((member) =>
    identityFor(member.botId, member.label, row.groupMembers?.find((identity) => identity.botId === member.botId)),
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${name}, ${subtitle}`}
      accessibilityHint={online ? undefined : t('composer.incomingShare.unavailable')}
      disabled={!online || handoffPending}
      accessibilityState={{ disabled: !online || handoffPending }}
      testID={`incomingShare.group.${row.host.deviceId}.${row.item.ref.id}`}
      style={({ pressed }) => [
        styles.companion,
        (!online || handoffPending) && styles.disabledTile,
        pressed && mobileInteractionStyles.pressed,
      ]}
      onPress={onPress}
    >
      <BotGroupDuoAvatar deviceId={row.host.deviceId} members={members} online={online} variant="row" picture={{ name, url: botGroupPictureFromAvatar(row.item.display.avatar) }} />
      <Text numberOfLines={1} style={styles.companionName}>{name}</Text>
      <Text numberOfLines={1} style={styles.metadata}>{subtitle}</Text>
    </Pressable>
  );
}

export default function IncomingShareScreen() {
  const unassignedBatches = useUnassignedIncomingShareBatches();
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [handoffBatchId, setHandoffBatchId] = useState<string | null>(null);
  const handoffBatchIdRef = useRef<string | null>(null);
  const pinnedBatch = useIncomingShareBatchById(handoffBatchId);
  const selectedBatch = selectedBatchId
    ? unassignedBatches.find((item) => item.id === selectedBatchId) ?? null
    : null;
  const activeBatch = pinnedBatch ?? selectedBatch ?? unassignedBatches[0];
  const activeBatchToken = activeBatch?.stageToken ?? activeBatch;
  const activeBatchTokenRef = useRef(activeBatchToken);
  activeBatchTokenRef.current = activeBatchToken;
  const removalsRef = useRef<ReadonlyMap<object, number>>(new Map());
  const [removals, setRemovals] = useState(removalsRef.current);
  const [removeErrorToken, setRemoveErrorToken] = useState<object | null>(null);
  const removingIndex = activeBatchToken === undefined ? undefined : removals.get(activeBatchToken);
  const handoffPending = removingIndex !== undefined;
  const setRemoval = (token: object, index?: number) => {
    const next = new Map(removalsRef.current);
    if (index === undefined) next.delete(token);
    else next.set(token, index);
    removalsRef.current = next;
    setRemovals(next);
  };
  const hasActiveBatch = !!activeBatch;
  const activeQueueIndex = activeBatch
    ? Math.max(0, unassignedBatches.findIndex((item) => item.id === activeBatch.id))
    : 0;
  const focused = useIsFocused();
  const router = useRouter();
  const navigation = useNavigation();
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { accountGeneration } = useAuth();
  const { readDeviceList, openLink, invoke, status, presenceVersion } = useDeviceLink();
  const revoked = useRevokedDevices();
  const sharedHomeRoster = useHomeRosterReader(focused && !!activeBatch);
  const useFallbackRoster = !sharedHomeRoster;
  const fallbackRoster = useTeammateRoster(useFallbackRoster && focused && !!activeBatch);
  const fallbackGroups = useBotGroupRoster(
    fallbackRoster.groupTargets ?? [],
    useFallbackRoster && focused && !!activeBatch,
  );
  const roster = sharedHomeRoster?.roster ?? fallbackRoster;
  const groups = sharedHomeRoster?.groups ?? fallbackGroups;
  const [directory, setDirectory] = useState<{ owner: number; devices: NewSessionDeviceOption[]; tasks: Task[] } | null>(null);
  const tasks = directory?.owner === accountGeneration ? directory.tasks.filter((item) => !revoked.has(item.deviceId)) : [];
  const devices = directory?.owner === accountGeneration ? directory.devices.filter((item) => !revoked.has(item.deviceId)) : [];
  const [preferredDeviceId, setPreferredDeviceId] = useState<string | null>(null);
  const [pickedDeviceId, setPickedDeviceId] = useState<string | null>(null);
  const [textExpanded, setTextExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loadedDirectoryRef = useRef<{ owner: number; attempt: number } | null>(null);

  useEffect(() => {
    setTextExpanded(false);
  }, [activeBatch?.id]);

  useEffect(() => {
    if (!focused || !hasActiveBatch) return;
    const owner = getMobileAuthOwner();
    let disposed = false;
    void readNewSessionPreferences()
      .then((prefs) => {
        if (!disposed && isMobileAuthOwnerCurrent(owner)) {
          setPreferredDeviceId(prefs.device?.deviceId ?? null);
        }
      })
      .catch(() => undefined);
    return () => { disposed = true; };
  }, [focused, hasActiveBatch, accountGeneration]);

  useEffect(() => {
    if (!focused || !hasActiveBatch) return;
    const owner = getMobileAuthOwner();
    let disposed = false;
    const current = () => !disposed && isMobileAuthOwnerCurrent(owner);
    const shouldShowLoading = loadedDirectoryRef.current?.owner !== accountGeneration
      || loadedDirectoryRef.current.attempt !== attempt;
    if (shouldShowLoading) setLoading(true);
    setError(false);
    void readDeviceList().then(async (response) => {
      const listed = toDeviceListItems(response.devices, Date.now(), revoked);
      const options = listed.filter((item) => item.canOpen).map(({ device }) => ({ deviceId: device.deviceId, name: device.name }));
      const taskGroups: Task[][] = listed.map(({ device, canOpen }) => (canOpen
        ? remoteSessionStore.getSessions()
          .filter((session) =>
            (session.deviceLinkDeviceId === device.deviceId || (session.source !== 'plugin-page' && session.canonicalDeviceId === device.deviceId))
            && session.status === 'active'
            && session.source !== 'bot' && session.orcaRole !== 'worker')
          .map((session) => ({ deviceId: device.deviceId, deviceName: device.name, session }))
        : []));
      const publishDirectory = () => {
        if (current()) setDirectory({ owner: accountGeneration, devices: options, tasks: taskGroups.flat() });
      };
      publishDirectory();
      let failed = false;
      await Promise.all(listed.map(async ({ device, canOpen }, index) => {
        const publish = (sessions: RemoteSession[]) => {
          taskGroups[index] = sessions.filter((session) => session.status === 'active' && session.source !== 'bot'
            && session.orcaRole !== 'worker').map((session) => ({ deviceId: device.deviceId, deviceName: device.name, session }));
          publishDirectory();
        };
        if (!current()) return;
        if (!canOpen) return;
        try {
          await openLink(device.deviceId);
          const sessions = await invoke<RemoteSession[]>(device.deviceId, 'local-db:sessions:list',
            [500, 'active', { includePinned: true, fresh: true }], { preSend: () => {
              if (!current()) throw new Error('INCOMING_SHARE_PICKER_CLOSED');
            } });
          if (current()) publish(Array.isArray(sessions) ? sessions : []);
        } catch { failed = true; }
      }));
      if (current()) {
        loadedDirectoryRef.current = { owner: accountGeneration, attempt };
        setError(failed);
      }
    }).catch(() => { if (current()) setError(true); })
      .finally(() => { if (current()) setLoading(false); });
    return () => { disposed = true; };
  }, [focused, hasActiveBatch, accountGeneration, readDeviceList, openLink, invoke, status, presenceVersion, attempt, revoked]);

  const selectedDevice = useMemo(() => (
    devices.find((item) => item.deviceId === pickedDeviceId)
    ?? devices.find((item) => item.deviceId === preferredDeviceId)
    ?? devices[0]
    ?? null
  ), [devices, pickedDeviceId, preferredDeviceId]);

  const rows = useMemo<Row[]>(() => {
    const bots = orderedTeammates(roster.items, '', i18n.language)
      .map((row): PeopleEntry => ({ kind: 'bot', row }));
    const groupItems = orderedBotGroups(groups.items, '', i18n.language)
      .map((row): PeopleEntry => ({ kind: 'group', row }));
    const people = [...bots, ...groupItems].sort((a, b) =>
      (b.row.item.display.timestamp ?? 0) - (a.row.item.display.timestamp ?? 0)
      || a.row.key.localeCompare(b.row.key),
    );
    const rankedTasks = tasks
      .map((item) => ({ item, status: resolveTaskStatus(item.session.id, item.deviceId) }))
      .sort((a, b) => {
        const pinnedDiff = Number(Boolean(b.item.session.pinnedAt)) - Number(Boolean(a.item.session.pinnedAt));
        if (pinnedDiff !== 0) return pinnedDiff;
        if (a.item.session.pinnedAt && b.item.session.pinnedAt) {
          const pinTimeDiff = (Date.parse(b.item.session.pinnedAt) || 0) - (Date.parse(a.item.session.pinnedAt) || 0);
          if (pinTimeDiff !== 0) return pinTimeDiff;
        }
        const statusDiff = taskStatusRank(b.status) - taskStatusRank(a.status);
        if (statusDiff !== 0) return statusDiff;
        return (Date.parse(getSessionListActivityAt(b.item.session)) || 0)
          - (Date.parse(getSessionListActivityAt(a.item.session)) || 0);
      });

    const peopleHeading = groupItems.length
      ? `${t('composer.incomingShare.companions')} · ${t('groupChat.title')}`
      : t('composer.incomingShare.companions');
    const peopleLoading = (roster.loading || groups.loading) && people.length === 0;
    const peopleError = Boolean(roster.error || groups.error);

    const result: Row[] = [{ key: 'new', kind: 'new' }];
    result.push({ key: 'companions', kind: 'heading', label: peopleHeading });
    if (people.length) result.push({ key: 'companion-strip', kind: 'people', items: people });
    if (peopleLoading) result.push({ key: 'companions-loading', kind: 'status', loading: true });
    else if (!people.length) result.push({ key: 'companions-empty', kind: 'status', label: t('composer.incomingShare.noCompanions') });
    if (peopleError) result.push({ key: 'companions-retry', kind: 'status', retry: 'roster', label: t('composer.incomingShare.retry') });

    result.push({ key: 'tasks', kind: 'heading', label: t('composer.incomingShare.tasks') });
    for (const entry of rankedTasks) {
      result.push({
        key: `task:${incomingShareDestination(entry.item.deviceId, entry.item.session.id)}`,
        kind: 'task',
        item: entry.item,
        status: entry.status,
      });
    }
    if (loading && rankedTasks.length === 0) result.push({ key: 'tasks-loading', kind: 'status', loading: true });
    else if (!rankedTasks.length) result.push({ key: 'tasks-empty', kind: 'status', label: t('composer.incomingShare.noTasks') });
    if (error) result.push({ key: 'tasks-retry', kind: 'status', retry: 'tasks', label: t('composer.incomingShare.retry') });
    return result;
  }, [i18n.language, t, roster.items, roster.loading, roster.error, groups.items, groups.loading, groups.error, tasks, loading, error]);

  const text = activeBatch ? incomingShareText(activeBatch.payloads) : '';
  const hasUrlPayload = Boolean(
    activeBatch?.payloads.some((item) => item.shareType === 'url')
    || (text && isUrlText(text)),
  );
  const fileEntries = useMemo(() => (
    activeBatch
      ? activeBatch.payloads
        .map((payload, payloadIndex) => ({ payload, payloadIndex }))
        .filter(({ payload }) => payload.shareType !== 'text' && payload.shareType !== 'url')
      : []
  ), [activeBatch]);
  const textExpandable = text.length > 90 || text.includes('\n');

  const [leaving, setLeaving] = useState(false);
  const [releaseError, setReleaseError] = useState(false);
  const cancelReleasedRef = useRef(false);
  const chooserLeavingRef = useRef(false);
  useEffect(() => {
    if (focused) {
      handoffBatchIdRef.current = null;
      setHandoffBatchId(null);
      cancelReleasedRef.current = false;
      chooserLeavingRef.current = false;
      setLeaving(false);
      setReleaseError(false);
      setRemoveErrorToken(null);
      setPickedDeviceId(null);
    }
  }, [focused]);

  const isChooserClosing = () => handoffBatchIdRef.current !== null || cancelReleasedRef.current;

  const choose = (destination: string, action: () => void, newSessionDevice?: NewSessionDeviceOption) => {
    if (!activeBatch || !activeBatchToken || !navigation.isFocused()
      || isChooserClosing() || removalsRef.current.has(activeBatchToken)) return;
    handoffBatchIdRef.current = activeBatch.id;
    setHandoffBatchId(activeBatch.id);
    if (selectIncomingShareDestination(activeBatch.id, destination, newSessionDevice)) action();
    else {
      handoffBatchIdRef.current = null;
      setHandoffBatchId(null);
    }
  };

  usePreventRemove(!!activeBatch && !leaving, ({ repeat }) => {
    chooserLeavingRef.current = true;
    setLeaving(true);
    leaveIncomingShareChooser(
      isChooserClosing() ? null : (activeBatch?.id ?? null),
      repeat,
    );
  });

  const back = () => goBackGuarded(router);

  const cancel = () => {
    if (isChooserClosing()) return;
    if (!activeBatch) { back(); return; }
    const hasAnotherQueued = unassignedBatches.length > 1;
    try {
      if (!discardIncomingShareBatch(activeBatch.id)) {
        setReleaseError(true);
        return;
      }
    } catch {
      setReleaseError(true);
      return;
    }
    setReleaseError(false);
    setSelectedBatchId(null);
    if (!hasAnotherQueued) {
      cancelReleasedRef.current = true;
      back();
    }
  };

  const removeItem = (payloadIndex: number) => {
    if (!activeBatch || !activeBatchToken || isChooserClosing() || removalsRef.current.has(activeBatchToken)) return;
    const { id } = activeBatch;
    const isLastPayload = activeBatch.payloads.length <= 1;
    const hasAnotherQueued = unassignedBatches.length > 1;
    const finish = (removed: boolean) => {
      setReleaseError(!removed);
      if (removed && isLastPayload && !hasAnotherQueued) {
        cancelReleasedRef.current = true;
        back();
      }
    };
    setRemoveErrorToken(null);
    try {
      const result = removeIncomingSharePayload(id, payloadIndex);
      if (typeof result === 'boolean') {
        finish(result);
        return;
      }
      setRemoval(activeBatchToken, payloadIndex);
      setReleaseError(false);
      const complete = (removed: boolean) => {
        setRemoval(activeBatchToken);
        if (!removed && !chooserLeavingRef.current && navigation.isFocused()
          && activeBatchTokenRef.current === activeBatchToken && !isChooserClosing()) {
          setRemoveErrorToken(activeBatchToken);
        }
      };
      void result.then(complete, () => complete(false));
    } catch {
      finish(false);
    }
  };

  const cycleQueuedBatch = () => {
    if (unassignedBatches.length <= 1) return;
    const next = unassignedBatches[(activeQueueIndex + 1) % unassignedBatches.length];
    if (next) setSelectedBatchId(next.id);
  };

  const cycleNewTaskDevice = () => {
    if (devices.length <= 1 || !selectedDevice) return;
    const index = devices.findIndex((item) => item.deviceId === selectedDevice.deviceId);
    const next = devices[(index + 1) % devices.length];
    if (next) setPickedDeviceId(next.deviceId);
  };

  const safeEdges = Platform.OS === 'ios'
    ? (['bottom', 'left', 'right'] as const)
    : (['top', 'bottom', 'left', 'right'] as const);

  return (
    <SafeAreaView edges={safeEdges} style={styles.root}>
      {Platform.OS === 'ios' && (
        <View style={styles.grabberWrap} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <View style={styles.grabber} />
        </View>
      )}
      <View style={styles.header}>
        <View style={styles.headerSide}>
          <Pressable
            accessibilityRole="button"
            testID="incomingShare.cancel"
            style={({ pressed }) => [styles.headerAction, pressed && mobileInteractionStyles.pressed]}
            onPress={cancel}
          >
            <Text style={styles.headerActionLabel}>{t('session.common.cancel')}</Text>
          </Pressable>
        </View>
        <Text numberOfLines={1} accessibilityRole="header" style={styles.headerTitle}>
          {t('composer.incomingShare.title')}
        </Text>
        <View style={[styles.headerSide, styles.headerSideRight]}>
          {unassignedBatches.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${t('composer.incomingShare.title')} ${activeQueueIndex + 1} / ${unassignedBatches.length}`}
              testID="incomingShare.queueSwitch"
              hitSlop={DEVICE_CHIP_HIT_SLOP}
              style={({ pressed }) => [styles.queuePill, pressed && mobileInteractionStyles.pressed]}
              onPress={cycleQueuedBatch}
            >
              <Text style={styles.queuePillLabel}>
                {activeQueueIndex + 1} / {unassignedBatches.length}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {!activeBatch ? (
        <Text style={styles.emptyState}>{t('composer.incomingShare.empty')}</Text>
      ) : (
        <View style={styles.content}>
          {(releaseError || (removeErrorToken !== null && removeErrorToken === activeBatchToken)) && (
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.releaseError} testID="incomingShare.releaseError">
              {t('composer.attachments.tryAgain')}
            </Text>
          )}

          <FlatList<Row>
            data={rows}
            keyExtractor={(row) => row.key}
            style={styles.content}
            contentContainerStyle={styles.list}
            initialNumToRender={12}
            maxToRenderPerBatch={12}
            windowSize={7}
            ListHeaderComponent={(
              <View style={styles.previewCard} testID="incomingShare.preview">
                {fileEntries.length > 0 && (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.thumbStrip}
                  >
                    {fileEntries.map(({ payload, payloadIndex }) => {
                      const fileName = payload.originalName || t('composer.incomingShare.file');
                      return (
                        <View key={`${activeBatch.id}:${payloadIndex}:${payload.value}`} style={styles.thumbWrap}>
                          {payload.shareType === 'image' ? (
                            <Image
                              source={{ uri: payload.contentUri ?? payload.value }}
                              style={styles.thumbImage}
                              accessibilityLabel={fileName}
                            />
                          ) : (
                            <View style={styles.thumbFileTile}>
                              <FileTypeIcon name={fileName} size={iconSize.action} />
                              <Text numberOfLines={1} style={styles.thumbFileName}>{fileName}</Text>
                            </View>
                          )}
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('composer.attachments.removeAttachment', { name: fileName })}
                            testID={`incomingShare.removeItem.${payloadIndex}`}
                            disabled={removingIndex !== undefined}
                            accessibilityState={{ disabled: removingIndex !== undefined, busy: removingIndex === payloadIndex }}
                            hitSlop={REMOVE_BADGE_HIT_SLOP}
                            style={({ pressed }) => [styles.removeBadge, pressed && mobileInteractionStyles.pressed]}
                            onPress={() => removeItem(payloadIndex)}
                          >
                            {removingIndex === payloadIndex
                              ? <ActivityIndicator color={colors.ctaText} size="small" />
                              : <X color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.bold} />}
                          </Pressable>
                        </View>
                      );
                    })}
                  </ScrollView>
                )}

                {!!text && (
                  <Pressable
                    disabled={!textExpandable}
                    accessibilityRole={textExpandable ? 'button' : undefined}
                    testID="incomingShare.previewText"
                    style={({ pressed }) => [styles.previewTextRow, pressed && textExpandable && mobileInteractionStyles.pressed]}
                    onPress={() => { if (textExpandable) setTextExpanded((value) => !value); }}
                  >
                    {fileEntries.length === 0 && (
                      <View style={styles.previewIcon} testID={hasUrlPayload ? 'incomingShare.icon.url' : 'incomingShare.icon.text'}>
                        {hasUrlPayload ? (
                          <Link color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
                        ) : (
                          <FileText color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
                        )}
                      </View>
                    )}
                    <View style={styles.rowContent}>
                      <Text
                        numberOfLines={textExpanded ? undefined : 3}
                        style={styles.body}
                      >
                        {textExpanded ? text : text.replace(/\n{2,}/g, '\n')}
                      </Text>
                    </View>
                  </Pressable>
                )}

                <View style={styles.previewFooter}>
                  {fileEntries.length > 0 && (
                    <Text numberOfLines={1} style={styles.previewMeta}>
                      {fileEntries.length > 1
                        ? t('composer.incomingShare.fileCount', { count: fileEntries.length })
                        : (fileEntries[0]!.payload.originalName || t('composer.incomingShare.file'))}
                    </Text>
                  )}
                  <Text style={styles.note}>{t('composer.incomingShare.hint')}</Text>
                </View>
              </View>
            )}
            renderItem={({ item: row }) => {
              if (row.kind === 'heading') {
                return <Text style={styles.sectionLabel}>{row.label}</Text>;
              }
              if (row.kind === 'status') {
                if (row.loading) {
                  return (
                    <View style={styles.status}>
                      <ActivityIndicator color={colors.textSecondary} />
                    </View>
                  );
                }
                if (row.retry) {
                  return (
                    <Pressable
                      style={({ pressed }) => [styles.retryRow, pressed && styles.pressed]}
                      accessibilityRole="button"
                      onPress={() => {
                        if (row.retry === 'roster') {
                          void roster.refresh();
                          void groups.refresh();
                        } else {
                          setAttempt((value) => value + 1);
                        }
                      }}
                    >
                      <Text style={styles.note}>{row.label}</Text>
                    </Pressable>
                  );
                }
                return <Text style={styles.status}>{row.label}</Text>;
              }
              if (row.kind === 'new') {
                const openNewTask = () => {
                  if (!selectedDevice) return;
                  const explicitDevice = pickedDeviceId === selectedDevice.deviceId ? selectedDevice : undefined;
                  const state = navigation.getState?.();
                  let existingNewRoute;
                  if (state) {
                    for (let index = state.index; index >= 0; index -= 1) {
                      const route = state.routes[index];
                      if (route?.name !== 'sessions/new') continue;
                      existingNewRoute = route;
                      break;
                    }
                  }
                  const existingParams = existingNewRoute?.params as Record<string, string | undefined> | undefined;
                  const nextRoute = existingNewRoute && !explicitDevice
                    ? existingParams && Object.keys(existingParams).length > 0
                      ? { pathname: '/sessions/new' as const, params: existingParams }
                      : '/sessions/new' as const
                    : {
                      pathname: '/sessions/new' as const,
                      params: {
                        deviceId: selectedDevice.deviceId,
                        deviceName: selectedDevice.name,
                        deviceOptions: serializeNewSessionDeviceOptions(devices),
                        ...(explicitDevice ? { deviceExplicit: '1' } : {}),
                      },
                    };
                  choose('new', () => router.dismissTo(nextRoute), explicitDevice);
                };
                return (
                  <View style={styles.newTaskRowWrap}>
                    <View style={[styles.newTaskRow, !selectedDevice && styles.disabledTile]}>
                      <Pressable
                        accessibilityRole="button"
                        testID="incomingShare.newTask"
                        disabled={!selectedDevice || handoffPending}
                        accessibilityState={{ disabled: !selectedDevice || handoffPending }}
                        style={({ pressed }) => [styles.newTaskMain, handoffPending && styles.disabledTile, pressed && styles.pressed]}
                        onPress={openNewTask}
                      >
                        <View style={styles.newTaskIcon}>
                          <Plus color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
                        </View>
                        <View style={styles.rowContent}>
                          <Text style={styles.title}>{t('composer.incomingShare.newTask')}</Text>
                          {!selectedDevice && (
                            <Text style={styles.note}>
                              {t(loading ? 'composer.incomingShare.loadingDevices' : 'devices.list.error.noDevice')}
                            </Text>
                          )}
                        </View>
                      </Pressable>
                      {selectedDevice && (
                        devices.length > 1 ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={selectedDevice.name}
                            testID="incomingShare.newTaskDevice"
                            hitSlop={DEVICE_CHIP_HIT_SLOP}
                            style={({ pressed }) => [styles.deviceChip, pressed && mobileInteractionStyles.pressed]}
                            onPress={cycleNewTaskDevice}
                          >
                            <Laptop color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                            <Text numberOfLines={1} style={styles.deviceChipLabel}>{selectedDevice.name}</Text>
                            <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                          </Pressable>
                        ) : (
                          <View testID="incomingShare.newTaskDevice" style={styles.deviceChip}>
                            <Laptop color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                            <Text numberOfLines={1} style={styles.deviceChipLabel}>{selectedDevice.name}</Text>
                          </View>
                        )
                      )}
                      <Pressable
                        accessibilityElementsHidden
                        importantForAccessibility="no-hide-descendants"
                        disabled={!selectedDevice || handoffPending}
                        style={[styles.newTaskChevron, handoffPending && styles.disabledTile]}
                        onPress={openNewTask}
                      >
                        <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                      </Pressable>
                    </View>
                  </View>
                );
              }
              if (row.kind === 'people') {
                return (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.companions}
                  >
                    {row.items.map((entry) => {
                      if (entry.kind === 'group') {
                        const groupRow = entry.row;
                        const groupOnline = !groupRow.host.deviceId
                          ? groups.isOnline(groupRow.host)
                          : devices.some((device) => device.deviceId === groupRow.host.deviceId) && groups.isOnline(groupRow.host);
                        const subtitle = !groupOnline
                          ? t('composer.incomingShare.unavailable')
                          : (groupRow.host.deviceName || t('groupChat.title'));
                        return (
                          <IncomingShareGroupTile
                            key={`group:${groupRow.key}`}
                            row={groupRow}
                            online={groupOnline}
                            handoffPending={handoffPending}
                            subtitle={subtitle}
                            onPress={() => {
                              if (!groupOnline) return;
                              choose(
                                incomingShareGroupDestination(groupRow.host.deviceId, groupRow.item.ref.id),
                                () => router.dismissTo(botGroupRoute(groupRow.host, groupRow.item.ref.id)),
                              );
                            }}
                          />
                        );
                      }
                      const item = entry.row;
                      const name = resolveRemoteText(item.item.display.title, i18n.language);
                      const conversation = item.item.links.find((link) => link.rel === 'conversation')?.target;
                      const hostOnline = devices.some((device) => device.deviceId === item.host.deviceId);
                      const available = conversation?.kind === 'session' && hostOnline;
                      return (
                        <Pressable
                          key={`bot:${item.key}`}
                          accessibilityRole="button"
                          accessibilityLabel={`${name}, ${item.host.deviceName}`}
                          accessibilityHint={available ? undefined : t('composer.incomingShare.unavailable')}
                          disabled={!available || handoffPending}
                          accessibilityState={{ disabled: !available || handoffPending }}
                          style={({ pressed }) => [
                            styles.companion,
                            (!available || handoffPending) && styles.disabledTile,
                            pressed && mobileInteractionStyles.pressed,
                          ]}
                          onPress={() => {
                            if (available && conversation?.kind === 'session') {
                              choose(
                                incomingShareDestination(item.host.deviceId, conversation.sessionId, item.item.ref),
                                () => router.dismissTo(teammateResourceRoute(item, i18n.language)),
                              );
                            }
                          }}
                        >
                          <RemoteCompanionAvatar
                            avatar={item.item.display.avatar}
                            deviceId={item.host.deviceId}
                            name={name}
                            online={hostOnline}
                            size={iconSize.hero}
                            framed
                          />
                          <Text numberOfLines={1} style={styles.companionName}>{name}</Text>
                          <Text numberOfLines={1} style={styles.metadata}>
                            {available ? item.host.deviceName : t('composer.incomingShare.unavailable')}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                );
              }
              const item = row.item;
              const isPinned = Boolean(item.session.pinnedAt);
              const metaParts = [
                item.deviceName,
                isPinned ? t('devices.presentation.sessionList.section.pinned') : '',
                row.status === 'awaiting'
                  ? t('devices.presentation.sessionList.preview.attention')
                  : row.status === 'running'
                    ? t('devices.presentation.sessionList.preview.running')
                    : '',
              ].filter(Boolean);
              return (
                <Pressable
                  accessibilityRole="button"
                  disabled={handoffPending}
                  accessibilityState={{ disabled: handoffPending }}
                  style={({ pressed }) => [styles.row, handoffPending && styles.disabledTile, pressed && styles.pressed]}
                  onPress={() => choose(incomingShareDestination(item.deviceId, item.session.id), () => router.dismissTo({
                    pathname: '/sessions/[sessionId]',
                    params: { deviceId: item.deviceId, deviceName: item.deviceName, sessionId: item.session.id },
                  }))}
                >
                  <View style={styles.rowIcon}>
                    <MessageSquare color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                    {row.status !== 'idle' && (
                      <View
                        style={[
                          styles.statusDot,
                          row.status === 'awaiting' ? styles.statusDotAwaiting : styles.statusDotRunning,
                        ]}
                      />
                    )}
                  </View>
                  <View style={styles.rowContent}>
                    <View style={styles.taskTitleRow}>
                      {isPinned && (
                        <Pin color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                      )}
                      <Text numberOfLines={1} style={[styles.title, styles.taskTitleText]}>{item.session.title}</Text>
                    </View>
                    <Text numberOfLines={1} style={styles.metadata}>{metaParts.join(' · ')}</Text>
                  </View>
                  <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>
              );
            }}
          />
        </View>
      )}
    </SafeAreaView>
  );
}

const makeStyles = (c: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.surface },
  content: { flex: 1 },
  grabberWrap: { alignItems: 'center', paddingTop: spacing.sm, paddingBottom: spacing.xs },
  grabber: { width: 36, height: 4, borderRadius: radius.pill, backgroundColor: c.sheetGrabber },
  header: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: c.border,
  },
  headerSide: { minWidth: 72, alignItems: 'flex-start', justifyContent: 'center' },
  headerSideRight: { alignItems: 'flex-end' },
  headerAction: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs },
  headerActionLabel: {
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.regular,
    color: c.textSecondary,
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.semibold,
    color: c.textPrimary,
  },
  queuePill: {
    minHeight: 28,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.pill,
    backgroundColor: c.surfaceChip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  queuePillLabel: {
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: c.textSecondary,
  },
  emptyState: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.lg,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: c.textSecondary,
  },
  previewCard: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
    padding: spacing.md,
    gap: spacing.sm,
    borderRadius: radius.container,
    backgroundColor: c.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
  },
  thumbStrip: { gap: spacing.sm, paddingTop: spacing.sm, paddingRight: spacing.sm },
  thumbWrap: { position: 'relative' },
  thumbImage: {
    width: 64,
    height: 64,
    borderRadius: radius.control,
    backgroundColor: c.surfaceChip,
  },
  thumbFileTile: {
    width: 72,
    height: 64,
    paddingHorizontal: spacing.xs,
    borderRadius: radius.control,
    backgroundColor: c.surfaceChip,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  thumbFileName: {
    maxWidth: '100%',
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    fontWeight: fontWeight.regular,
    color: c.textSecondary,
  },
  removeBadge: {
    position: 'absolute',
    top: -6,
    right: -6,
    width: 22,
    height: 22,
    borderRadius: radius.pill,
    backgroundColor: c.cta,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewTextRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  previewIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.control,
    backgroundColor: c.surfaceChip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewFooter: { gap: spacing.xs },
  previewMeta: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: c.textPrimary,
  },
  list: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
  newTaskRowWrap: { marginTop: spacing.sm },
  newTaskRow: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radius.container,
    backgroundColor: c.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
  },
  newTaskMain: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  newTaskChevron: {
    minHeight: 44,
    justifyContent: 'center',
  },
  newTaskIcon: {
    width: 36,
    height: 36,
    borderRadius: radius.control,
    backgroundColor: c.surfaceChip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deviceChip: {
    maxWidth: 136,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderRadius: radius.pill,
    backgroundColor: c.surfaceChip,
  },
  deviceChipLabel: {
    flexShrink: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
    color: c.textSecondary,
  },
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm,
  },
  retryRow: {
    minHeight: 44,
    justifyContent: 'center',
    paddingVertical: spacing.xs,
  },
  rowIcon: {
    width: 36,
    height: 36,
    borderRadius: radius.control,
    backgroundColor: c.surfaceChip,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  statusDot: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 10,
    height: 10,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderColor: c.surface,
  },
  statusDotRunning: { backgroundColor: c.statusAccent },
  statusDotAwaiting: { backgroundColor: c.statusAwaiting },
  rowContent: { flex: 1, minWidth: 0, gap: spacing.xs },
  taskTitleRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  taskTitleText: { flex: 1, minWidth: 0 },
  pressed: { backgroundColor: c.surfaceChip, borderRadius: radius.container },
  companions: { gap: spacing.sm, paddingVertical: spacing.sm },
  companion: { width: 84, alignItems: 'center', gap: spacing.xs, paddingVertical: spacing.sm },
  disabledTile: { opacity: OFFLINE_AVATAR_OPACITY },
  companionName: {
    maxWidth: '100%',
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.medium,
    color: c.textPrimary,
  },
  title: {
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
    color: c.textPrimary,
  },
  body: {
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.regular,
    color: c.textPrimary,
  },
  note: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: c.textSecondary,
  },
  releaseError: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: c.textSecondary,
  },
  metadata: {
    maxWidth: '100%',
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: c.textTertiary,
  },
  status: {
    paddingVertical: spacing.md,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    color: c.textSecondary,
  },
  sectionLabel: {
    marginTop: spacing.md,
    marginBottom: spacing.xs,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.semibold,
    color: c.textTertiary,
  },
});
