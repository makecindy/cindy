import { useCallback, useContext, useEffect, useRef } from 'react';
import { useNavigation, useRouter } from 'expo-router';
import { Keyboard } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import type { RemoteResourceRef } from '@cindy/device-link';
import type { HostedRemoteCollectionItem, RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { useTaskListBack } from '@/utils/useTaskListBack';
import { TaskListTransitionContext } from './SessionDrawerNavigationContext';
import { useHomeMode } from './useHomeMode';
import type { RowOpen } from './pendingOpen';
import { staleCompanionChatCount, teammateIdentity, teammateResourceRoute, teammateSessionPreview } from './teammateNavigation';
import { remoteSessionStore } from './remoteSessionStore';
import { CLOUD_ROW_REVISION } from '@/chat/cloudCompanion';
import { readRemoteCollectionCache, writeRemoteCollectionCache, type RemoteCollectionReplies } from '@/device-link/remoteResourceAvailability';

export function useTeammateNavigation(hostPush?: ReturnType<typeof useGuardedPush>) {
  const preferences = useHomeMode();
  const { user, accountGeneration } = useAuth();
  const { i18n } = useTranslation();
  const guardedPush = useGuardedPush();
  const push = hostPush ?? guardedPush;
  const router = useRouter();
  const navigation = useNavigation();
  const replaceTransition = useContext(TaskListTransitionContext);
  const current = useRef(accountGeneration); current.current = accountGeneration;
  const opening = useRef<{ generation: number } | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const backToTaskList = useTaskListBack({ instantHome: true });
  const returnHome = useCallback(() => {
    if (opening.current?.generation !== accountGeneration) backToTaskList();
  }, [accountGeneration, backToTaskList]);
  const openTeammate = useCallback(async (hosted: HostedRemoteCollectionItem,
    options?: { replace?: boolean; leaving?: { botId: string; deviceId: string }; settings?: 'capabilities'; watchForOffline?: boolean;
      onOpened?: () => void; request?: RowOpen; replyEpochs?: RemoteCollectionReplies }) => {
    const identity = teammateIdentity(hosted);
    const request = options?.request;
    if (!identity || !request && opening.current?.generation === accountGeneration) {
      request?.cancel();
      return;
    }
    const turn = { generation: accountGeneration };
    opening.current = turn;
    Keyboard.dismiss();
    try {
      await preferences.selectTeammate(identity);
      if (request && !request.live) return;
      if (opening.current === turn && mounted.current && current.current === accountGeneration) {
        const owner = `${user?.id ?? ''}:${accountGeneration}`;
        if (hosted.item.revision !== CLOUD_ROW_REVISION) {
          const cached = readRemoteCollectionCache(owner, identity.collectionId);
          writeRemoteCollectionCache(owner, identity.collectionId, [hosted, ...cached.filter(row => row.key !== hosted.key)].slice(0, 200), options?.replyEpochs);
        }
        const preview = teammateSessionPreview(hosted, user?.id ?? '', i18n.language);
        if (preview) {
          const existingSession = remoteSessionStore.getSessions().find(session => session.id === preview.id);
          const existingDeviceId = remoteSessionStore.getSessionDeviceId(preview.id);
          if (!existingSession && !existingDeviceId) {
            remoteSessionStore.upsertDeviceSession(hosted.host.deviceId, hosted.host.deviceName, preview);
          } else if (
            existingDeviceId
            && existingDeviceId !== hosted.host.deviceId
            && existingSession?.source === 'bot'
          ) {
            remoteSessionStore.rebindCompanionSessionDevice?.(hosted.host.deviceId, hosted.host.deviceName, preview);
          }
        }
        const destination = teammateResourceRoute(hosted, i18n.language, options?.settings);
        const route = options?.watchForOffline && destination.pathname === '/sessions/[sessionId]'
          ? { ...destination, params: { ...destination.params, offlineWatchGeneration: String(accountGeneration) } }
          : destination;
        if (options?.replace) {
          const apply = () => {
            if (!mounted.current || current.current !== accountGeneration) return;
            const state = options.leaving ? navigation.getState() : null;
            const routes = state?.routes.slice(0, state.index + 1) ?? [];
            const stale = options.leaving ? staleCompanionChatCount(routes, options.leaving.botId, options.leaving.deviceId) : 0;
            if (stale > 0) {
              navigation.reset({
                ...state,
                stale: false,
                index: routes.length - stale - 1,
                routes: [...routes.slice(0, routes.length - 1 - stale), { name: route.pathname.slice(1), params: route.params }],
              } as never);
            } else {
              router.replace(route);
            }
            options.onOpened?.();
          };
          if (replaceTransition?.(apply) !== true) apply();
        } else {
          const enter = () => options?.onOpened ? push(route, options.onOpened) : push(route);
          if (request) request.go(enter);
          else enter();
        }
      } else request?.cancel();
    } catch (error) {
      request?.cancel();
      throw error;
    } finally { if (opening.current === turn) opening.current = null; }
  }, [accountGeneration, i18n.language, navigation, preferences.selectTeammate, push, replaceTransition, router, user?.id]);
  const openCreatedTeammate = useCallback(async (host: RemoteResourceHostTarget, ref: RemoteResourceRef) => {
    if (!mounted.current || current.current !== accountGeneration || !host.deviceId || !ref.id || !ref.collectionId
      || ref.kind !== 'bot' || opening.current?.generation === accountGeneration) return;
    const turn = { generation: accountGeneration };
    opening.current = turn;
    Keyboard.dismiss();
    try {
      await preferences.selectTeammate({ deviceId: host.deviceId, collectionId: ref.collectionId, resourceKind: 'bot', resourceId: ref.id });
      if (opening.current === turn && mounted.current && current.current === accountGeneration) push({
        pathname: '/resources/[collectionId]/[resourceId]',
        params: { deviceId: host.deviceId, deviceName: host.deviceName, collectionId: ref.collectionId, resourceKind: ref.kind, resourceId: ref.id },
      });
    } finally { if (opening.current === turn) opening.current = null; }
  }, [accountGeneration, preferences.selectTeammate, push]);
  return { ...preferences, returnHome, openTeammate, openCreatedTeammate };
}
