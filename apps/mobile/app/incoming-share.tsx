import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Image, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { ChevronRight, FileText, Link, MessageSquare, Plus, RotateCw, Search, X } from 'lucide-react-native';
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { useIsFocused, useNavigation, useRouter } from 'expo-router';
import { usePreventRemove } from 'expo-router/react-navigation';
import { goBackGuarded } from '@/utils/backGuard';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import { Text, TextInput } from '@/components/AppText';
import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { SimpleStackHeader, simpleScreenSafeAreaEdges } from '@/platform/chrome/SimpleStackHeader';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { toDeviceListItems } from '@/device-link/devices';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useAuth } from '@/auth/AuthContext';
import {
  incomingShareDestination,
  incomingShareText,
  leaveIncomingShareChooser,
  selectIncomingShareDestination,
  useIncomingShareBatch,
  useIncomingShareBatchById,
} from '@/session/incomingShare';
import { useTeammateRoster } from '@/session/useTeammateRoster';
import { orderedTeammates, teammateResourceRoute } from '@/session/teammateNavigation';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { serializeNewSessionDeviceOptions, type NewSessionDeviceOption } from '@/session/newSession';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

type Task = { deviceId: string; deviceName: string; session: RemoteSession };

type Row = { key: string } & (
  | { kind: 'new' }
  | { kind: 'heading'; label: string }
  | { kind: 'status'; label?: string; loading?: boolean; retry?: 'roster' | 'tasks' }
  | { kind: 'companions'; items: ReturnType<typeof useTeammateRoster>['items'] }
  | { kind: 'task'; item: Task }
);

function normalizeSearchText(value: string, locale: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase(locale);
}

/** A destination chooser, not a second sending pipeline. Nothing is sent by selecting a row. */
export default function IncomingShareScreen() {
  const batch = useIncomingShareBatch();
  const [handoffBatchId, setHandoffBatchId] = useState<string | null>(null);
  const handoffBatchIdRef = useRef<string | null>(null);
  const handoffResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinnedBatch = useIncomingShareBatchById(handoffBatchId);
  const activeBatch = pinnedBatch ?? batch;
  const focused = useIsFocused();
  const router = useRouter();
  const navigation = useNavigation();
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { accountGeneration } = useAuth();
  const { readDeviceList, openLink, invoke, status, presenceVersion } = useDeviceLink();
  const revoked = useRevokedDevices();
  const roster = useTeammateRoster(focused && !!activeBatch);
  const [query, setQuery] = useState('');
  const [imageFailed, setImageFailed] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [directory, setDirectory] = useState<{ owner: number; devices: NewSessionDeviceOption[]; tasks: Task[] } | null>(null);
  const directoryReady = directory?.owner === accountGeneration;
  const tasks = directoryReady ? directory.tasks.filter(item => !revoked.has(item.deviceId)) : [];
  const devices = directoryReady ? directory.devices.filter(item => !revoked.has(item.deviceId)) : [];
  const [loading, setLoading] = useState(true);
  const [deviceError, setDeviceError] = useState(false);
  const [tasksError, setTasksError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loadedDirectoryRef = useRef<{ owner: number; attempt: number; onlineKey: string } | null>(null);

  useEffect(() => {
    setImageFailed(false);
  }, [activeBatch?.id]);

  // If the share expires or is dismissed externally while this screen is visible, exit cleanly.
  useEffect(() => {
    if (focused && !activeBatch && !handoffBatchIdRef.current && !leaving) {
      goBackGuarded(router);
    }
  }, [activeBatch, focused, leaving, router]);

  useEffect(() => {
    if (!focused || !activeBatch) return;
    const owner = getMobileAuthOwner();
    let disposed = false;
    const current = () => !disposed && isMobileAuthOwnerCurrent(owner);
    const shouldShowLoading = loadedDirectoryRef.current?.owner !== accountGeneration
      || loadedDirectoryRef.current.attempt !== attempt;
    if (shouldShowLoading) setLoading(true);
    setDeviceError(false);
    setTasksError(false);
    void readDeviceList().then(async response => {
      if (!current()) return;
      const deviceItems = toDeviceListItems(response.devices, Date.now(), revoked);
      const options = deviceItems
        .filter(item => item.canOpen)
        .map(({ device }) => ({ deviceId: device.deviceId, name: device.name }));
      const onlineKey = options.map(item => item.deviceId).sort().join(',');
      // Skip redundant full RPC fan-out when presenceVersion ticks without changing online hosts.
      if (
        !shouldShowLoading
        && loadedDirectoryRef.current?.owner === accountGeneration
        && loadedDirectoryRef.current.attempt === attempt
        && loadedDirectoryRef.current.onlineKey === onlineKey
      ) {
        return;
      }
      const groups: Task[][] = deviceItems.map(({ device, canOpen }) => canOpen
        ? remoteSessionStore.getSessions()
          .filter(session => session.deviceLinkDeviceId === device.deviceId && session.status === 'active'
            && session.source !== 'bot' && session.orcaRole !== 'worker')
          .map(session => ({ deviceId: device.deviceId, deviceName: device.name, session }))
        : []);
      const publishDirectory = () => {
        if (!current()) return;
        const seen = new Set<string>();
        const deduped: Task[] = [];
        for (const task of groups.flat()) {
          const key = `${task.deviceId}:${task.session.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push(task);
        }
        setDirectory({ owner: accountGeneration, devices: options, tasks: deduped });
      };
      publishDirectory();
      let failed = false;
      await Promise.all(deviceItems.map(async ({ device, canOpen }, index) => {
        const publish = (sessions: RemoteSession[]) => {
          groups[index] = sessions
            .filter(session => session.status === 'active' && session.source !== 'bot' && session.orcaRole !== 'worker')
            .map(session => ({ deviceId: device.deviceId, deviceName: device.name, session }));
          publishDirectory();
        };
        if (!current() || !canOpen) return;
        try {
          await openLink(device.deviceId);
          const sessions = await invoke<RemoteSession[]>(device.deviceId, 'local-db:sessions:list',
            [500, 'active', { includePinned: true, fresh: true }], { preSend: () => {
              if (!current()) throw new Error('INCOMING_SHARE_PICKER_CLOSED');
            } });
          if (current()) publish(Array.isArray(sessions) ? sessions : []);
        } catch {
          failed = true;
          // Drop stale cached sessions for unreachable computers so tapping them cannot stall handoff.
          if (current()) {
            groups[index] = [];
            publishDirectory();
          }
        }
      }));
      if (current()) {
        loadedDirectoryRef.current = { owner: accountGeneration, attempt, onlineKey };
        setTasksError(failed);
      }
    }).catch(() => {
      if (current()) setDeviceError(true);
    }).finally(() => {
      if (current()) setLoading(false);
    });
    return () => { disposed = true; };
  }, [focused, activeBatch?.id, accountGeneration, readDeviceList, openLink, invoke, status, presenceVersion, attempt, revoked]);

  const isCompanionHostOnline = (host: ReturnType<typeof useTeammateRoster>['items'][number]['host']): boolean => {
    if (directoryReady) return devices.some(device => device.deviceId === host.deviceId);
    return roster.isOnline?.(host) ?? false;
  };

  const needle = normalizeSearchText(query, i18n.language);
  const rows = useMemo<Row[]>(() => {
    const matches = (value: string) => normalizeSearchText(value, i18n.language).includes(needle);
    const untitled = t('message.botStartedTasks.untitled');
    const orderedCompanions = orderedTeammates(roster.items, '', i18n.language);
    const companions = orderedCompanions
      .filter(item => !needle || matches(`${resolveRemoteText(item.item.display.title, i18n.language)} ${item.host.deviceName}`))
      .sort((a, b) => {
        const aConv = a.item.links.find(link => link.rel === 'conversation')?.target?.kind === 'session';
        const bConv = b.item.links.find(link => link.rel === 'conversation')?.target?.kind === 'session';
        const aAvail = aConv && isCompanionHostOnline(a.host) ? 1 : 0;
        const bAvail = bConv && isCompanionHostOnline(b.host) ? 1 : 0;
        return bAvail - aAvail;
      });
    const matchingTasks = tasks
      .filter(item => !needle || matches(`${(item.session.title ?? '').trim() || untitled} ${item.deviceName}`))
      .sort((a, b) => (Date.parse(getSessionListActivityAt(b.session)) || 0) - (Date.parse(getSessionListActivityAt(a.session)) || 0));

    const showNewRow = !needle
      || matches(t('composer.incomingShare.newTask'))
      || devices.some(device => matches(device.name));

    const result: Row[] = [];
    if (showNewRow) result.push({ key: 'new', kind: 'new' });

    if (companions.length || roster.loading || roster.error) {
      result.push({ key: 'companions', kind: 'heading', label: t('composer.incomingShare.companions') });
      if (companions.length) result.push({ key: 'companion-strip', kind: 'companions', items: companions });
      if (roster.loading && !companions.length) result.push({ key: 'companions-loading', kind: 'status', loading: true });
      if (roster.error) result.push({ key: 'companions-retry', kind: 'status', retry: 'roster', label: t('composer.incomingShare.retry') });
    }

    if (matchingTasks.length || !needle || loading || tasksError || deviceError) {
      if (matchingTasks.length || !needle) {
        result.push({ key: 'tasks', kind: 'heading', label: t('composer.incomingShare.tasks') });
      }
      for (const item of matchingTasks) {
        result.push({ key: `task:${incomingShareDestination(item.deviceId, item.session.id)}`, kind: 'task', item });
      }
      if (loading && !matchingTasks.length) result.push({ key: 'tasks-loading', kind: 'status', loading: true });
      else if (!matchingTasks.length && !needle && !deviceError && !tasksError) {
        result.push({ key: 'tasks-empty', kind: 'status', label: t('composer.incomingShare.noTasks') });
      }
      if (tasksError || (deviceError && devices.length > 0)) {
        result.push({ key: 'tasks-retry', kind: 'status', retry: 'tasks', label: t('composer.incomingShare.retry') });
      }
    }

    if (needle && !loading && !roster.loading && !showNewRow && !companions.length && !matchingTasks.length) {
      result.push({ key: 'no-matches', kind: 'status', label: t('composer.incomingShare.noMatches') });
    }
    return result;
  }, [needle, i18n.language, t, roster.items, roster.loading, roster.error, tasks, devices, directoryReady, loading, deviceError, tasksError]);

  const text = activeBatch ? incomingShareText(activeBatch.payloads) : '';
  const hasUrl = activeBatch?.payloads.some(item => item.shareType === 'url') ?? false;
  const files = activeBatch?.payloads.filter(item => item.shareType !== 'text' && item.shareType !== 'url') ?? [];

  const clearHandoffResetTimer = () => {
    if (handoffResetTimerRef.current) {
      clearTimeout(handoffResetTimerRef.current);
      handoffResetTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (focused) {
      clearHandoffResetTimer();
      handoffBatchIdRef.current = null;
      setHandoffBatchId(null);
      setLeaving(false);
    } else {
      clearHandoffResetTimer();
    }
    return clearHandoffResetTimer;
  }, [focused]);

  const choose = (destination: string, action: () => void) => {
    // A queued second press must not replace the destination during transition.
    if (!activeBatch || !navigation.isFocused() || handoffBatchIdRef.current === activeBatch.id) return;
    handoffBatchIdRef.current = activeBatch.id;
    setHandoffBatchId(activeBatch.id);
    if (selectIncomingShareDestination(activeBatch.id, destination)) {
      action();
      // Safety net: if navigation is somehow ignored and this screen stays mounted/focused, unlock buttons.
      clearHandoffResetTimer();
      handoffResetTimerRef.current = setTimeout(() => {
        handoffResetTimerRef.current = null;
        if (navigation.isFocused()) {
          handoffBatchIdRef.current = null;
          setHandoffBatchId(null);
        }
      }, 1500);
    } else {
      handoffBatchIdRef.current = null;
      setHandoffBatchId(null);
    }
  };

  // Removing the chooser during a handoff retains the batch for its composer.
  // Header/gesture cancellation discards the batch durably so it never replays on reopen.
  usePreventRemove(!!activeBatch && !leaving, ({ repeat }) => {
    setLeaving(true);
    leaveIncomingShareChooser(handoffBatchIdRef.current ? null : (activeBatch?.id ?? null), repeat);
  });

  const back = () => goBackGuarded(router);
  const retryDirectory = () => setAttempt(value => value + 1);

  const renderPreviewLeading = () => {
    if (files.length) {
      const firstFile = files[0]!;
      if (firstFile.shareType === 'image' && !imageFailed) {
        return (
          <Image
            source={{ uri: firstFile.contentUri ?? firstFile.value }}
            style={styles.previewImage}
            onError={() => setImageFailed(true)}
            accessibilityLabel={firstFile.originalName || t('composer.incomingShare.file')}
          />
        );
      }
      return (
        <View style={styles.previewIcon}>
          <FileTypeIcon name={firstFile.originalName || ''} size={iconSize.action} />
        </View>
      );
    }
    return (
      <View style={styles.previewIcon}>
        {hasUrl
          ? <Link color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          : <FileText color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
      </View>
    );
  };

  return (
    <SafeAreaView edges={simpleScreenSafeAreaEdges()} style={styles.root}>
      <SimpleStackHeader title={t('composer.incomingShare.title')} onBack={back} syncing={loading || roster.loading} />
      {!activeBatch ? (
        <View style={styles.emptyWrap}>
          <Text style={styles.status}>{t('composer.incomingShare.empty')}</Text>
        </View>
      ) : (
        <KeyboardAvoidingView style={styles.content} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.preview} testID="incomingShare.preview">
            {renderPreviewLeading()}
            <View style={styles.rowContent}>
              {!!files.length && (
                <Text numberOfLines={1} style={styles.previewTitle}>
                  {files[0]!.originalName || t('composer.incomingShare.file')}
                </Text>
              )}
              {!!text && (
                <Text numberOfLines={files.length ? 1 : 2} style={files.length ? styles.note : styles.body}>
                  {text.replace(/\n{2,}/g, '\n')}
                </Text>
              )}
              {files.length > 1 && (
                <Text style={styles.metadata}>
                  {t('composer.incomingShare.fileCount', { count: files.length })}
                </Text>
              )}
            </View>
          </View>
          <View style={styles.search}>
            <Search color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              style={styles.searchInput}
              testID="incomingShare.search"
              placeholder={t('composer.incomingShare.search')}
              accessibilityLabel={t('composer.incomingShare.search')}
              placeholderTextColor={colors.textPlaceholder}
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
            />
            {!!query && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('composer.incomingShare.clearSearch')}
                style={({ pressed }) => [styles.clear, pressed && mobileInteractionStyles.pressed]}
                onPress={() => setQuery('')}
              >
                <X size={iconSize.sm} color={colors.textSecondary} strokeWidth={iconStroke.regular} />
              </Pressable>
            )}
          </View>
          <FlatList<Row>
            data={rows}
            keyExtractor={row => row.key}
            style={styles.content}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={styles.list}
            initialNumToRender={12}
            maxToRenderPerBatch={12}
            windowSize={7}
            renderItem={({ item: row }) => {
              if (row.kind === 'heading') return <Text style={styles.sectionLabel}>{row.label}</Text>;
              if (row.kind === 'status') {
                if (row.loading) {
                  return <View style={styles.loadingRow}><ActivityIndicator color={colors.textSecondary} /></View>;
                }
                if (row.retry) {
                  return (
                    <Pressable
                      style={({ pressed }) => [styles.retryRow, pressed && styles.pressed]}
                      accessibilityRole="button"
                      onPress={() => (row.retry === 'roster' ? void roster.refresh() : retryDirectory())}
                    >
                      <RotateCw color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                      <Text style={styles.note}>{row.label}</Text>
                    </Pressable>
                  );
                }
                return <Text style={styles.status}>{row.label}</Text>;
              }
              if (row.kind === 'new') {
                const canRetryDeviceList = !devices.length && !loading && deviceError;
                const disabled = !devices.length && !canRetryDeviceList;
                const subtitle = devices.length === 1
                  ? devices[0]!.name
                  : !devices.length
                    ? t(loading
                      ? 'composer.incomingShare.loadingDevices'
                      : deviceError
                        ? 'composer.incomingShare.retry'
                        : 'devices.list.error.noDevice')
                    : null;
                return (
                  <Pressable
                    accessibilityRole="button"
                    testID="incomingShare.newTask"
                    disabled={disabled}
                    style={({ pressed }) => [styles.row, disabled && styles.disabled, pressed && styles.pressed]}
                    onPress={() => {
                      if (canRetryDeviceList) {
                        retryDirectory();
                        return;
                      }
                      const first = devices[0];
                      if (!first) return;
                      const routes = navigation.getState?.()?.routes ?? [];
                      const existingNewRoute = routes.find((route) => route.name === 'sessions/new');
                      const existingParams = existingNewRoute?.params as Record<string, string | undefined> | undefined;
                      // Preserve existing params on an already-open /sessions/new route:
                      // StackRouter POP_TO without merge replaces params with {}.
                      const nextRoute = existingNewRoute
                        ? existingParams && Object.keys(existingParams).length > 0
                          ? { pathname: '/sessions/new' as const, params: existingParams }
                          : '/sessions/new' as const
                        : {
                          pathname: '/sessions/new' as const,
                          params: {
                            deviceId: first.deviceId,
                            deviceName: first.name,
                            deviceOptions: serializeNewSessionDeviceOptions(devices),
                          },
                        };
                      choose('new', () => router.dismissTo(nextRoute));
                    }}
                  >
                    <View style={styles.newTaskIcon}>
                      {canRetryDeviceList
                        ? <RotateCw color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                        : <Plus color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
                    </View>
                    <View style={styles.rowContent}>
                      <Text style={styles.title}>{t('composer.incomingShare.newTask')}</Text>
                      {!!subtitle && <Text numberOfLines={1} style={styles.note}>{subtitle}</Text>}
                    </View>
                    {!disabled && <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
                  </Pressable>
                );
              }
              if (row.kind === 'companions') {
                return (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={styles.companions}
                  >
                    {row.items.map(item => {
                      const name = resolveRemoteText(item.item.display.title, i18n.language);
                      const conversation = item.item.links.find(link => link.rel === 'conversation')?.target;
                      const hostOnline = isCompanionHostOnline(item.host);
                      const available = conversation?.kind === 'session' && hostOnline;
                      return (
                        <Pressable
                          key={item.key}
                          accessibilityRole="button"
                          accessibilityLabel={`${name}, ${item.host.deviceName}`}
                          accessibilityHint={available ? undefined : t('composer.incomingShare.unavailable')}
                          disabled={!available}
                          style={({ pressed }) => [styles.companion, !available && styles.disabled, pressed && mobileInteractionStyles.pressed]}
                          onPress={() => {
                            if (available && conversation?.kind === 'session') {
                              choose(
                                incomingShareDestination(item.host.deviceId, conversation.sessionId, item.item.ref),
                                () => router.dismissTo(teammateResourceRoute(item, i18n.language)),
                              );
                            }
                          }}
                        >
                          <RemoteCompanionAvatar avatar={item.item.display.avatar} deviceId={item.host.deviceId} name={name} online={hostOnline} size={iconSize.hero} framed />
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
              const taskTitle = (item.session.title ?? '').trim() || t('message.botStartedTasks.untitled');
              return (
                <Pressable
                  accessibilityRole="button"
                  style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                  onPress={() => {
                    const routes = navigation.getState?.()?.routes ?? [];
                    const existingSessionRoute = routes.find((route) => {
                      if (route.name !== 'sessions/[sessionId]') return false;
                      const p = route.params as { deviceId?: string; sessionId?: string } | undefined;
                      return p?.deviceId === item.deviceId && p?.sessionId === item.session.id;
                    });
                    const existingParams = existingSessionRoute?.params as Record<string, string | undefined> | undefined;
                    const preservedResourceParams = existingParams?.resourceKind && existingParams?.resourceId
                      ? {
                        ...(existingParams.resourceCollectionId ? { resourceCollectionId: existingParams.resourceCollectionId } : {}),
                        resourceKind: existingParams.resourceKind,
                        resourceId: existingParams.resourceId,
                      }
                      : {};
                    choose(
                      incomingShareDestination(item.deviceId, item.session.id),
                      () => router.dismissTo({
                        pathname: '/sessions/[sessionId]',
                        params: {
                          deviceId: item.deviceId,
                          deviceName: item.deviceName,
                          sessionId: item.session.id,
                          ...preservedResourceParams,
                        },
                      }),
                    );
                  }}
                >
                  <View style={styles.rowIcon}>
                    <MessageSquare color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                  </View>
                  <View style={styles.rowContent}>
                    <Text numberOfLines={1} style={styles.title}>{taskTitle}</Text>
                    <Text numberOfLines={1} style={styles.metadata}>{item.deviceName}</Text>
                  </View>
                  <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>
              );
            }}
          />
        </KeyboardAvoidingView>
      )}
    </SafeAreaView>
  );
}

const makeStyles = (c: ThemeColors) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.surface },
  content: { flex: 1 },
  emptyWrap: { flex: 1, paddingHorizontal: spacing.lg, paddingTop: spacing.lg },
  preview: {
    marginHorizontal: spacing.lg,
    marginTop: spacing.sm,
    marginBottom: spacing.md,
    padding: spacing.md,
    borderRadius: radius.container,
    backgroundColor: c.surfaceChip,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  previewIcon: {
    width: 44,
    height: 44,
    borderRadius: radius.control,
    backgroundColor: c.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewImage: {
    width: 44,
    height: 44,
    borderRadius: radius.control,
  },
  previewTitle: {
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    fontWeight: fontWeight.medium,
    color: c.textPrimary,
  },
  search: {
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingLeft: spacing.md,
    borderRadius: radius.pill,
    minHeight: 48,
    backgroundColor: c.surfaceChip,
  },
  searchInput: {
    flex: 1,
    minWidth: 0,
    paddingVertical: spacing.md,
    color: c.textPrimary,
    fontSize: typeScale.bodySmall,
    fontWeight: fontWeight.regular,
  },
  clear: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  list: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl },
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.xs,
    borderRadius: radius.container,
  },
  retryRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.xs,
    borderRadius: radius.container,
  },
  loadingRow: { paddingVertical: spacing.md, alignItems: 'flex-start' },
  newTaskIcon: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    backgroundColor: c.surfaceChip,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowIcon: { width: 40, alignItems: 'center', justifyContent: 'center' },
  rowContent: { flex: 1, minWidth: 0, gap: spacing.xs },
  pressed: { backgroundColor: c.surfaceChip },
  disabled: { opacity: 0.45 },
  companions: { gap: spacing.sm, paddingVertical: spacing.xs },
  companion: { width: 84, alignItems: 'center', gap: spacing.xs, paddingVertical: spacing.sm },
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
