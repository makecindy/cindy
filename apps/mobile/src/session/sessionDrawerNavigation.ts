import type { useRouter } from 'expo-router';
import { deviceDisplayName } from '@/device-link/deviceName';
import type { RemoteSessionListItem } from './sessionList';
import type { RemoteSession } from './types';

export interface SessionDrawerRouteTarget {
  taskListEntry?: 'sidebar';
  sessionEntry?: 'taskList';
  deviceId: string;
  deviceIdSource?: 'mcp-app';
  deviceName: string;
  sessionId: string;
  focusClientId?: string;
  companionSettings?: 'capabilities';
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
    } : {}),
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
  params: SessionDrawerRouteTarget & { focusRequestKey?: string; focusComposerRequestKey?: string },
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

export function shouldStampCreatedSessionTaskListEntry(
  state: CreatedSessionNavigationState | undefined,
): boolean {
  if (!state) return false;
  const routes = state.routes.slice(0, state.index + 1);
  const current = routes[routes.length - 1];
  if (!current || current.name !== 'sessions/new') return false;
  const currentParams = current.params as { sessionEntry?: string } | undefined;
  if (currentParams?.sessionEntry === 'drillDown') return false;
  let keptEnd = routes.length - 1;
  while (keptEnd > 0 && routes[keptEnd - 1]!.name === 'sessions/[sessionId]') {
    keptEnd -= 1;
  }
  if (keptEnd < routes.length - 1) return true;
  return keptEnd > 0 && isTaskListOriginRoute(routes[keptEnd - 1]!.name);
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
  const routes = state.routes.slice(0, state.index + 1);
  const current = routes[routes.length - 1];
  if (!current || current.name !== 'sessions/new') return null;
  const currentParams = current.params as { sessionEntry?: string } | undefined;
  if (currentParams?.sessionEntry === 'drillDown') return null;
  let keptEnd = routes.length - 1;
  while (keptEnd > 0 && routes[keptEnd - 1]!.name === 'sessions/[sessionId]') {
    keptEnd -= 1;
  }
  if (keptEnd === routes.length - 1) return null;
  const routeKey = `sessions/[sessionId]-created-${Date.now().toString(36)}-${++createdSessionRouteSequence}`;
  const nextParams = { ...params, sessionEntry: 'taskList' as const };
  return {
    ...state,
    index: keptEnd,
    routes: [
      ...routes.slice(0, keptEnd),
      { key: routeKey, name: 'sessions/[sessionId]', params: nextParams },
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
  const originParams = state.routes[index]!.params as { sessionEntry?: string } | undefined;
  let keptEnd = index;
  if (originParams?.sessionEntry !== 'drillDown') {
    while (keptEnd > 0 && state.routes[keptEnd - 1]!.name === 'sessions/[sessionId]') {
      keptEnd -= 1;
    }
  }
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
  const stampTaskList = shouldStampCreatedSessionTaskListEntry(state);
  router.replace({
    pathname: '/sessions/[sessionId]',
    params: stampTaskList ? { ...params, sessionEntry: 'taskList' } : params,
  });
}

export function sessionSwipeReturnsToSource(
  state: { routes: readonly { key: string; name: string; params?: object }[] },
  routeKey: string,
): boolean {
  const index = state.routes.findIndex(route => route.key === routeKey);
  if (index <= 0) return false;
  const params = state.routes[index].params as { sessionEntry?: string } | undefined;
  if (params?.sessionEntry === 'taskList') return false;
  const source = state.routes[index - 1].name;
  return !isTaskListOriginRoute(source);
}
