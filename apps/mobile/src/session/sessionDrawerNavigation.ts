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

export function sessionSwipeReturnsToSource(
  state: { routes: readonly { key: string; name: string; params?: object }[] },
  routeKey: string,
): boolean {
  const index = state.routes.findIndex(route => route.key === routeKey);
  if (index <= 0) return false;
  const params = state.routes[index].params as { sessionEntry?: string } | undefined;
  if (params?.sessionEntry === 'taskList') return false;
  const source = state.routes[index - 1].name;
  return source !== 'index' && source !== 'devices/index' && source !== 'devices/[deviceId]';
}
