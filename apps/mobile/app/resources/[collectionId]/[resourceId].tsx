import { useIsFocused } from 'expo-router/react-navigation';
import { usePendingOpenArrival } from '@/session/pendingOpen';
import { sessionReturnsToTaskList } from '@/session/sessionDrawerNavigation';
import { inheritSessionEntry } from '@/session/taskListNavigationPolicy';
import { deviceDisplayName } from '@/device-link/deviceName';
import { randomUUID } from 'expo-crypto';
import { useAuth } from '@/auth/AuthContext';
import { Redirect, Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { stackGestureOptions } from '@/platform/stackScreenOptions';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, BackHandler, Platform, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText, type RemoteResource, type RemoteSessionLinkTarget } from '@cindy/device-link';

import { RemoteCompanionAvatar } from '@/components/RemoteCompanionAvatar';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { Text } from '@/components/AppText';
import { MainWindowActionButton, MainWindowEmptyState } from '@/components/MobilePrimitives';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { getRemoteResource, invokeRemoteResourceAction, isMobileRemoteCollectionSupported, type RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { createRemoteReadRecovery } from '@/device-link/remoteReadRecovery';
import { useTaskListBack, useTaskListNativeBackMatchesHome } from '@/utils/useTaskListBack';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { SimpleStackHeader, simpleScreenSafeAreaEdges } from '@/platform/chrome';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { fontWeight, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { iconSize, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { goBackGuarded } from '@/utils/backGuard';
import { CompanionProfileSheet } from '@/session/CompanionProfileSheet';
import { PiKernelResourceScreen } from '@/device-link/pi-kernel-resource-screen';

function firstParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export default function RemoteResourceResolverScreen() {
  const params = useLocalSearchParams<{ collectionId?: string | string[] }>();
  const collectionId = firstParam(params.collectionId);
  if (!isMobileRemoteCollectionSupported(collectionId)) return <Redirect href="/devices" />;
  if (collectionId === 'pi-kernel') return <PiKernelResourceScreen />;
  return <RemoteResourceResolverScreenContent />;
}

function RemoteResourceResolverScreenContent() {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n } = useTranslation();
  const router = useRouter();
  const returnToList = useTaskListBack();
  const { invoke, openLink, connectionEpoch, status, onRemoteResourceChanged, subscribe, unsubscribe } = useDeviceLink();
  const { accountGeneration } = useAuth();
  const { sessionEntry, taskListEntry, ...params } = useLocalSearchParams<{
    collectionId?: string;
    resourceId?: string;
    resourceKind?: string;
    deviceId?: string;
    deviceName?: string;
    title?: string;
    sessionEntry?: string;
    taskListEntry?: string;
  }>();
  usePendingOpenArrival(params, useIsFocused());
  const collectionId = firstParam(params.collectionId);
  const resourceId = firstParam(params.resourceId);
  const resourceKind = firstParam(params.resourceKind);
  const returnsToTaskList = sessionReturnsToTaskList({ sessionEntry, taskListEntry }, resourceKind === 'bot', false);
  const nativeBackMatchesHome = useTaskListNativeBackMatchesHome(returnsToTaskList);
  const handleBack = useCallback(() => {
    if (returnsToTaskList) returnToList();
    else goBackGuarded(router);
  }, [returnsToTaskList, returnToList, router]);
  useFocusEffect(useCallback(() => {
    if (Platform?.OS !== 'android' || !returnsToTaskList) return;
    const sub = BackHandler?.addEventListener?.('hardwareBackPress', () => { returnToList(); return true; });
    return () => sub?.remove?.();
  }, [returnsToTaskList, returnToList]));
  const deviceId = firstParam(params.deviceId);
  const binding = useMemo(() => ({ accountGeneration, connectionEpoch, deviceId, collectionId, resourceKind, resourceId }),
    [accountGeneration, connectionEpoch, deviceId, collectionId, resourceKind, resourceId]);
  const currentBinding = useRef(binding); currentBinding.current = binding;
  const deviceName = deviceDisplayName(deviceId, firstParam(params.deviceName));
  const title = firstParam(params.title) || t('devices.resources.titleFallback');
  const host = useMemo<RemoteResourceHostTarget>(
    () => ({ deviceId, deviceName }),
    [deviceId, deviceName],
  );
  const [error, setError] = useState<string | null>(null);
  const [preparation, setPreparation] = useState<{ binding: typeof binding; resource: RemoteResource; stage: string } | null>(null);
  const [retryingFor, setRetryingFor] = useState<typeof binding | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const profileOpenRef = useRef(false);
  const pendingHistory = useRef<string | null>(null);
  useEffect(() => {
    profileOpenRef.current = false;
    pendingHistory.current = null;
    setProfileOpen(false);
  }, [binding, deviceId, resourceId]);
  const [retryFailed, setRetryFailed] = useState<typeof binding | null>(null);
  const retryLock = useRef<{ binding: typeof binding; reportFailure: boolean } | null>(null);
  useEffect(() => () => { if (retryLock.current?.binding === binding) retryLock.current = null; }, [binding]);
  const visiblePreparation = preparation?.binding === binding ? preparation : null;
  const historyTarget = visiblePreparation?.resource.links.find(link => link.rel === 'conversation')?.target as RemoteSessionLinkTarget | undefined;
  const historySessionId = historyTarget?.kind === 'session' && typeof historyTarget.sessionId === 'string' ? historyTarget.sessionId : null;
  const [attempt, setAttempt] = useState(0);
  const resolveGenerationRef = useRef(0);
  const recovery = useRef<ReturnType<typeof createRemoteReadRecovery> | null>(null);

  const resolveConversation = useCallback(async () => {
    const generation = ++resolveGenerationRef.current;
    if (profileOpenRef.current) return true;
    setError(null);
    if (!collectionId || !resourceId || !resourceKind || !deviceId) {
      setError(t('devices.resources.noHosts'));
      return;
    }
    try {
      if (status !== 'online') { setError(t('devices.resources.hostOffline')); return; }
      await openLink(deviceId);
      if (resolveGenerationRef.current !== generation || currentBinding.current !== binding) return;
      const response = await getRemoteResource(invoke, host, {
        collectionId,
        id: resourceId,
        kind: resourceKind,
      }, i18n.language);
      if (resolveGenerationRef.current !== generation || currentBinding.current !== binding) return;
      if (profileOpenRef.current) return true;
      const invitation = response.blocks?.find(block => block.id === 'invitation' && block.primitive === 'status');
      const stage = (invitation?.data as { stage?: string } | undefined)?.stage;
      if (resourceKind === 'bot' && stage && stage !== 'failed') {
        if (retryLock.current?.binding === binding) retryLock.current.reportFailure = false;
        setRetryFailed(null);
      }
      if (resourceKind === 'bot' && stage && stage !== 'ready') {
        setPreparation({ binding, resource: response, stage });
        return stage !== 'failed';
      }
      const link = response.links.find((item) => item.rel === 'conversation');
      const target = link?.target as RemoteSessionLinkTarget | undefined;
      if (!target || target.kind !== 'session' || typeof target.sessionId !== 'string') {
        setError(t('devices.resources.noConversation'));
        return;
      }
      const session = await invoke<RemoteSession>(deviceId, 'local-db:sessions:get', [target.sessionId]);
      if (resolveGenerationRef.current !== generation || currentBinding.current !== binding) return;
      if (profileOpenRef.current) return true;
      if (!session || session.id !== target.sessionId || (resourceKind === 'bot' && session.source !== 'bot')) throw new Error(t('devices.resources.noConversation'));
      const existingOrigin = remoteSessionStore.getSessionDeviceId(session.id);
      if (existingOrigin && existingOrigin !== deviceId) {
        const rebound = resourceKind === 'bot' && session.source === 'bot'
          && remoteSessionStore.rebindCompanionSessionDevice?.(deviceId, deviceName, session) === true;
        if (!rebound) throw new Error(t('devices.resources.noConversation'));
      } else {
        remoteSessionStore.upsertDeviceSession(deviceId, deviceName, session);
      }
      recovery.current?.succeeded();
      setPreparation(null);
      router.replace(inheritSessionEntry({
        pathname: '/sessions/[sessionId]',
        params: {
          deviceId,
          deviceName,
          sessionId: target.sessionId,
          resourceCollectionId: collectionId,
          resourceId,
          resourceKind,
        },
      }, { sessionEntry, taskListEntry }));
    } catch (cause) {
      if (profileOpenRef.current) return true;
      if (resolveGenerationRef.current === generation && currentBinding.current === binding) {
        setError(humanizeRemoteError(cause)); recovery.current?.failed(cause);
      }
    }
  }, [binding, collectionId, deviceId, deviceName, host, i18n.language, invoke, openLink, resourceId, resourceKind, router, sessionEntry, status, t, taskListEntry]);

  useFocusEffect(useCallback(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loading = false;
    let refreshAgain = false;
    const load = async () => {
      if (disposed || AppState.currentState !== 'active') return;
      if (loading) { refreshAgain = true; return; }
      if (timer) clearTimeout(timer);
      loading = true;
      const pending = await resolveConversation();
      loading = false;
      if (disposed) return;
      if (refreshAgain) { refreshAgain = false; void load(); }
      else if (pending) timer = setTimeout(() => { void load(); }, 2500);
    };
    recovery.current = createRemoteReadRecovery(() => { void load(); },
      () => !disposed && status === 'online' && AppState.currentState === 'active');
    const offPush = onRemoteResourceChanged((source, payload) => {
      if (source === deviceId && payload.collectionId === collectionId) void load();
    });
    const offTopic = startFocusedTopicSubscription({ deviceId, owner: `resource-resolver:${resourceId}`, topic: 'sessions', subscribe, unsubscribe });
    const appState = AppState.addEventListener('change', state => {
      if (state === 'active') { recovery.current = createRemoteReadRecovery(() => { void load(); }, () => !disposed && status === 'online' && AppState.currentState === 'active'); void load(); }
      else { resolveGenerationRef.current += 1; recovery.current?.dispose(); if (timer) clearTimeout(timer); }
    });
    void load();
    return () => { disposed = true; recovery.current?.dispose(); resolveGenerationRef.current += 1; if (timer) clearTimeout(timer); offPush(); offTopic(); appState.remove(); };
  }, [attempt, collectionId, deviceId, onRemoteResourceChanged, resolveConversation, resourceId, status, subscribe, unsubscribe]));

  const retryInvitation = async () => {
    const action = visiblePreparation?.resource.actions?.find(item => !item.disabled);
    if (!action || currentBinding.current !== binding || retryLock.current?.binding === binding) return;
    const operation = { binding, reportFailure: true };
    retryLock.current = operation; setRetryingFor(binding); setRetryFailed(null);
    try {
      await invokeRemoteResourceAction(invoke, host, { collectionId, resourceRef: visiblePreparation!.resource.ref, actionId: action.id }, i18n.language);
      if (currentBinding.current === binding && retryLock.current === operation) setAttempt(value => value + 1);
    } catch {
      if (currentBinding.current === binding && retryLock.current === operation && operation.reportFailure) setRetryFailed(binding);
    } finally {
      if (retryLock.current === operation) { retryLock.current = null; setRetryingFor(null); }
    }
  };

  return (
    <SafeAreaView edges={simpleScreenSafeAreaEdges()} style={styles.safeArea} testID="remoteResourceResolver.screen">
      {returnsToTaskList ? <Stack.Screen options={stackGestureOptions(nativeBackMatchesHome)} /> : null}
      <SimpleStackHeader
        backTestID="remoteResourceResolver.backButton"
        onBack={handleBack}
        subtitle={deviceName}
        title={title}
        titleTestID="remoteResourceResolver.title"
      />
      {error ? (
        <View style={styles.content}>
          <MainWindowEmptyState
            copy={error}
            testID="remoteResourceResolver.error"
            title={t('devices.resources.openFailed')}
          />
          <MainWindowActionButton
            action={{
              label: t('devices.resources.retry'),
              onPress: () => setAttempt((value) => value + 1),
              testID: 'remoteResourceResolver.retry',
            }}
          />
        </View>
      ) : visiblePreparation ? (
        <View style={styles.center} testID="remoteResourceResolver.preparation">
          <RemoteCompanionAvatar avatar={visiblePreparation.resource.display.avatar} deviceId={deviceId} name={resolveRemoteText(visiblePreparation.resource.display.title, i18n.language)} online={status === 'online'} size={iconSize.glyph} />
          <Text style={styles.preparationTitle}>{t('devices.companions.invitation.waiting', { name: resolveRemoteText(visiblePreparation.resource.display.title, i18n.language) })}</Text>
          <Text style={styles.muted}>{t(visiblePreparation.stage === 'failed' ? 'devices.companions.invitation.failed' : 'devices.companions.invitation.background')}</Text>
          {visiblePreparation.stage !== 'failed' ? (
            <View accessibilityLiveRegion="polite" style={styles.preparationStage} testID="remoteResourceResolver.preparationStage">
              <ActivityIndicator color={colors.textSecondary} />
              <Text style={styles.preparationStageText}>{t(`devices.companions.invitation.${visiblePreparation.stage === 'ready' ? 'welcome' : visiblePreparation.stage}`, { name: resolveRemoteText(visiblePreparation.resource.display.title, i18n.language) })}</Text>
            </View>
          ) : visiblePreparation.resource.actions?.some(action => !action.disabled) ? (
            <MainWindowActionButton action={{ label: retryingFor === binding ? t('devices.resources.resolving') : t('devices.resources.retry'), onPress: () => { void retryInvitation(); }, testID: 'remoteResourceResolver.retryInvitation' }} />
          ) : null}
          {retryFailed === binding ? <Text accessibilityRole="alert" style={styles.muted} testID="remoteResourceResolver.retryInvitationFailed">{t('devices.companions.invitation.retryFailed')}</Text> : null}
          <MainWindowActionButton action={{
            label: t('devices.companionProfile.settingsTitle'),
            onPress: () => { profileOpenRef.current = true; setProfileOpen(true); },
            testID: 'remoteResourceResolver.settings',
          }} />
        </View>
      ) : (
        <View style={styles.center}>
          <ActivityIndicator color={colors.textSecondary} />
          <Text style={styles.muted}>{t('devices.resources.resolving')}</Text>
        </View>
      )}
      {visiblePreparation ? <CompanionProfileSheet
        visible={profileOpen}
        onClose={() => setProfileOpen(false)}
        onClosed={() => {
          const sessionId = pendingHistory.current; pendingHistory.current = null;
          profileOpenRef.current = false;
          if (sessionId) router.push({ pathname: '/sessions/[sessionId]', params: { sessionId, deviceId, deviceName, resourceCollectionId: collectionId, resourceId, resourceKind, openSearch: '1', openSearchRequest: randomUUID() } });
          else setAttempt(value => value + 1);
        }}
        onOpenSearch={historySessionId ? () => { pendingHistory.current = historySessionId; setProfileOpen(false); } : undefined}
        resource={visiblePreparation.resource}
        collectionId={collectionId} deviceId={deviceId} deviceName={deviceName} online={status === 'online'}
        onDeleted={handleBack}
      /> : null}
    </SafeAreaView>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { backgroundColor: colors.surface, flex: 1 },
  center: { alignItems: 'center', flex: 1, gap: spacing.lg, justifyContent: 'center', padding: spacing.xl },
  content: { flex: 1, gap: spacing.lg, justifyContent: 'center', padding: spacing.xl },
  preparationTitle: { color: colors.textPrimary, fontSize: typeScale.title, lineHeight: lineHeight.title, fontWeight: fontWeight.semibold, textAlign: 'center' },
  muted: { textAlign: 'center', color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  preparationStage: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  preparationStageText: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
});
