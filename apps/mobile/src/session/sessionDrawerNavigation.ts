import type { useRouter } from 'expo-router';
import { deviceDisplayName } from '@/device-link/deviceName';
import { homeDismissCount } from './teammateNavigation';
import type { RemoteSessionListItem } from './sessionList';
import type { RemoteSession } from './types';

export interface SessionDrawerRouteTarget {
  taskListEntry?: 'sidebar';
  sessionEntry?: 'taskList' | 'drillDown';
  deviceId: string;
  deviceIdSource?: 'mcp-app';
  deviceName: string;
  sessionId: string;
  focusClientId?: string;
  focusComposerRequestKey?: string;
  companionSettings?: 'capabilities';
  offlineWatchGeneration?: string;
  resourceCollectionId?: string;
  resourceKind?: string;
  resourceId?: string;
  resourceHistorySessionId?: string;
}

export interface SessionRouteParamsNavigation {
  replaceParams(params: SessionDrawerRouteTarget): void;
}

export function switchDrawerSessionInPlace(
  navigation: SessionRouteParamsNavigation,
  target: SessionDrawerRouteTarget,
  fromTaskList = true,
): void {
  navigation.replaceParams({
    deviceId: target.deviceId,
    deviceName: target.deviceName,
    sessionId: target.sessionId,
    ...(fromTaskList ? { sessionEntry: 'taskList' as const } : {}),
    ...(target.taskListEntry ? { taskListEntry: target.taskListEntry } : {}),
    ...(target.focusClientId ? { focusClientId: target.focusClientId } : {}),
    ...(target.resourceId ? {
      resourceCollectionId: target.resourceCollectionId,
      resourceKind: target.resourceKind,
      resourceId: target.resourceId,
      resourceHistorySessionId: target.resourceHistorySessionId,
      ...(target.companionSettings ? { companionSettings: target.companionSettings } : {}),
      ...(target.offlineWatchGeneration ? { offlineWatchGeneration: target.offlineWatchGeneration } : {}),
    } : {}),
  });
}

export function switchSideChatInPlace(
  navigation: SessionRouteParamsNavigation,
  current: { sessionEntry?: unknown; taskListEntry?: unknown } | undefined,
  target: Pick<SessionDrawerRouteTarget, 'deviceId' | 'deviceName' | 'sessionId' | 'focusComposerRequestKey'>,
): void {
  navigation.replaceParams({
    ...target,
    ...(current?.sessionEntry === 'drillDown' || current?.sessionEntry === 'taskList'
      ? { sessionEntry: current.sessionEntry } : {}),
    ...(current?.taskListEntry === 'sidebar' ? { taskListEntry: 'sidebar' as const } : {}),
  });
}

export function taskListSessionTarget(
  item: RemoteSessionListItem,
  findDevice: (sessionId: string) => string | null | undefined,
): SessionDrawerRouteTarget | null {
  const session = item.session as RemoteSession;
  const deviceId = (session.source === 'plugin-page' ? session.deviceLinkDeviceId : session.canonicalDeviceId)
    ?? session.deviceLinkDeviceId ?? findDevice(session.id);
  if (!deviceId) return null;
  const focusClientId = 'searchFocusClientId' in item
    ? (item as { searchFocusClientId?: string }).searchFocusClientId : undefined;
  return {
    deviceId,
    deviceName: deviceDisplayName(deviceId, session.deviceLinkDeviceName),
    sessionId: session.id,
    ...(focusClientId ? { focusClientId } : {}),
  };
}

export function pushSessionDrillDown(
  router: Pick<ReturnType<typeof useRouter>, 'push'>,
  params: SessionDrawerRouteTarget & { focusRequestKey?: string },
): void {
  router.push({
    pathname: '/sessions/[sessionId]',
    params: { ...params, sessionEntry: 'drillDown' },
  }, { dangerouslySingular: () => undefined });
}

export interface CreatedSessionNavigationState {
  key?: string;
  type?: string;
  index: number;
  routes: readonly { key: string; name: string; params?: object }[];
}

export interface CreatedSessionNavigation {
  getState?(): CreatedSessionNavigationState | undefined;
  dispatch?(action: { type: 'RESET'; target?: string; payload: object }): void;
}

let createdSessionRouteSequence = 0;

function isTaskListOriginRoute(name: string | undefined): boolean {
  return name === 'index' || name === 'devices/index' || name === 'devices/[deviceId]';
}

function isCollapsiblePeerRoute(route: { name: string; params?: object } | undefined): boolean {
  if (!route) return false;
  if (route.name === 'sessions/[sessionId]' || route.name === 'companions/cloud/[actorId]') return true;
  const params = route.params as { threadRootId?: string; resourceKind?: string } | undefined;
  if (route.name === 'companions/groups/[groupId]') return !params?.threadRootId;
  return route.name === 'resources/[collectionId]/[resourceId]' && params?.resourceKind === 'bot';
}

function createdSessionOrigin(routes: CreatedSessionNavigationState['routes'], editorIndex: number) {
  const editor = routes[editorIndex];
  if (editor?.name !== 'sessions/new') return null;
  const editorParams = editor.params as { sessionEntry?: string } | undefined;
  if (editorParams?.sessionEntry === 'drillDown') {
    return { keptEnd: editorIndex, sessionEntry: 'drillDown' as const };
  }
  let keptEnd = editorIndex;
  while (keptEnd > 0 && isCollapsiblePeerRoute(routes[keptEnd - 1])) {
    keptEnd -= 1;
  }
  const source = routes[keptEnd - 1]?.name;
  if (source === 'devices/[deviceId]') return { keptEnd, sessionEntry: 'drillDown' as const };
  return {
    keptEnd,
    sessionEntry: isTaskListOriginRoute(source) ? 'taskList' as const : undefined,
  };
}

export function createdSessionRouteParams(
  state: CreatedSessionNavigationState | undefined,
  params: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const origin = state && createdSessionOrigin(state.routes, state.index);
  return origin?.sessionEntry ? { ...params, sessionEntry: origin.sessionEntry } : params;
}

export function createdSessionNavigationState(
  state: CreatedSessionNavigationState | undefined,
  params: Record<string, string | undefined>,
): ({
  key?: string;
  type?: string;
  index: number;
  routes: Array<{ key: string; name: string; params?: object }>;
} & Record<string, unknown>) | null {
  if (!state || state.type !== 'stack') return null;
  const origin = createdSessionOrigin(state.routes, state.index);
  if (!origin || origin.keptEnd === state.index) return null;
  const { keptEnd, sessionEntry } = origin;
  const routeKey = `sessions/[sessionId]-created-${Date.now().toString(36)}-${++createdSessionRouteSequence}`;
  return {
    ...state,
    index: keptEnd,
    routes: [
      ...state.routes.slice(0, keptEnd),
      { key: routeKey, name: 'sessions/[sessionId]', params: sessionEntry ? { ...params, sessionEntry } : params },
    ],
  };
}

export function releaseCreatedSessionEditorState(
  state: CreatedSessionNavigationState | undefined,
  originKey: string,
): ({
  key?: string;
  type?: string;
  index: number;
  routes: Array<{ key: string; name: string; params?: object }>;
} & Record<string, unknown>) | null {
  if (!state) return null;
  const index = state.routes.findIndex(route => route.key === originKey);
  if (index < 0 || index >= state.index) return null;
  const origin = createdSessionOrigin(state.routes, index);
  if (!origin) return null;
  const { keptEnd } = origin;
  const removedCount = index - keptEnd + 1;
  return {
    ...state,
    index: state.index - removedCount,
    routes: [
      ...state.routes.slice(0, keptEnd),
      ...state.routes.slice(index + 1),
    ],
  };
}

export function replaceCreatedSessionRoute(
  navigation: CreatedSessionNavigation | undefined,
  router: Pick<ReturnType<typeof useRouter>, 'replace'>,
  params: Record<string, string | undefined>,
): void {
  const state = navigation?.getState?.();
  const resetState = createdSessionNavigationState(state, params);
  if (resetState && navigation?.dispatch) {
    navigation.dispatch({ type: 'RESET', payload: resetState });
    return;
  }
  router.replace({
    pathname: '/sessions/[sessionId]',
    params: createdSessionRouteParams(state, params),
  });
}

export function sessionReturnsToTaskList(
  params: { sessionEntry?: unknown; taskListEntry?: unknown } | undefined,
  companionChat: boolean,
  hasThreadRoot: boolean,
): boolean {
  if (hasThreadRoot) return false;
  if (params?.sessionEntry === 'drillDown') return false;
  if (companionChat) return true;
  return params?.sessionEntry === 'taskList' || params?.taskListEntry === 'sidebar';
}

export function stackBackMatchesTaskListReturn(
  state: { index?: number; routes?: readonly { key?: string; name: string; params?: object }[] } | undefined,
  routeKey?: string,
): boolean {
  if (!state || !Array.isArray(state.routes) || state.routes.length === 0) return true;
  const index = routeKey
    ? state.routes.findIndex(route => route.key === routeKey)
    : (typeof state.index === 'number' ? state.index : state.routes.length - 1);
  if (index < 0) return true;
  return homeDismissCount(state.routes.slice(0, index + 1)) === 1;
}

export function sessionSwipeReturnsToSource(
  state: { routes: readonly { key: string; name: string; params?: object }[] },
  routeKey: string,
): boolean {
  const index = state.routes.findIndex(route => route.key === routeKey);
  if (index <= 0) return false;
  const params = state.routes[index].params as { sessionEntry?: string; taskListEntry?: string } | undefined;
  if (params?.sessionEntry !== 'drillDown' && (params?.sessionEntry === 'taskList' || params?.taskListEntry === 'sidebar')) return false;
  const source = state.routes[index - 1].name;
  return !isTaskListOriginRoute(source);
}
