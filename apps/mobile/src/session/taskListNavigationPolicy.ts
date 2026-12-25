import type { NavigationState } from 'expo-router/react-navigation';
import type { SessionDrawerRouteTarget } from './sessionDrawerNavigation';
import type { Href } from 'expo-router';

export type TaskListEntryParams = { taskListEntry?: 'sidebar' };

export function taskListEntryParams(params: unknown): TaskListEntryParams {
  return params && typeof params === 'object' && 'taskListEntry' in params && params.taskListEntry === 'sidebar'
    ? { taskListEntry: 'sidebar' } : {};
}

function taskListConversationKind(href: Href): 'session' | 'group' | 'cloud' | 'resolver' | null {
  if (typeof href !== 'object' || !href.params) return null;
  const params = href.params;
  const has = (key: string) => typeof params[key] === 'string' && !!params[key];
  switch (href.pathname) {
    case '/sessions/[sessionId]': return has('sessionId') && has('deviceId') ? 'session' : null;
    case '/companions/groups/[groupId]': return has('groupId') && !params.threadRootId ? 'group' : null;
    case '/companions/cloud/[actorId]': return has('actorId') ? 'cloud' : null;
    case '/resources/[collectionId]/[resourceId]':
      return params.resourceKind === 'bot' && has('collectionId') && has('resourceId') && has('deviceId') ? 'resolver' : null;
    default: return null;
  }
}

export function isPaneDetailRoute(segments: string[]) {
  if (segments[0] === 'sessions') return segments[1] === '[sessionId]' || segments[1] === 'new';
  return segments[0] === 'companions' && segments[1] === 'groups' && segments[2] === '[groupId]';
}

export function isTaskListConversation(href: Href): boolean {
  return taskListConversationKind(href) !== null;
}

export function taskListDestination(href: Href, sidebar: boolean): Href {
  if (!sidebar || !isTaskListConversation(href) || typeof href !== 'object') return href;
  return { ...href, params: { ...href.params, taskListEntry: 'sidebar' } } as Href;
}

export function isHomeRouteName(name: string | undefined): boolean {
  return name === 'index' || name === 'devices' || name === 'devices/index';
}

export function isRouteDirectlyAboveHome(
  state: Pick<NavigationState, 'routes'> | undefined,
  routeKey: string | undefined,
): boolean {
  if (!state?.routes || !routeKey) return false;
  const index = state.routes.findIndex((route) => route.key === routeKey);
  return index > 0 && isHomeRouteName(state.routes[index - 1]?.name);
}

export function shouldUseInstantAndroidHomeTransition(
  platform: string,
  state: Pick<NavigationState, 'routes'> | undefined,
  routeKey: string | undefined,
): boolean {
  return platform === 'android' && isRouteDirectlyAboveHome(state, routeKey);
}

export function rootStackScreenAnimation({
  platform,
  params,
  preparing = false,
  state,
  routeKey,
}: {
  platform: string;
  params: unknown;
  preparing?: boolean;
  state: Pick<NavigationState, 'routes'> | undefined;
  routeKey: string | undefined;
}): 'none' | 'default' {
  if (shouldUseInstantAndroidHomeTransition(platform, state, routeKey)) {
    return 'none';
  }
  return taskListScreenAnimation(params, preparing);
}

export function taskListScreenAnimation(params: unknown, preparing = false): 'none' | 'default' {
  return preparing || taskListEntryParams(params).taskListEntry === 'sidebar' ? 'none' : 'default';
}

export function inheritSessionEntry(destination: Href, sourceParams: { sessionEntry?: unknown; taskListEntry?: unknown }): Href {
  if (typeof destination !== 'object') return destination;
  const { sessionEntry } = sourceParams;
  return { ...destination, params: {
    ...destination.params,
    ...taskListEntryParams(sourceParams),
    ...(sessionEntry === 'drillDown' || sessionEntry === 'taskList' ? { sessionEntry } : {}),
  } } as Href;
}

export function drawerConversationTarget(href: Href): SessionDrawerRouteTarget | null {
  if (typeof href !== 'object' || taskListConversationKind(href) !== 'session') return null;
  const params = href.params as Record<string, unknown> | undefined;
  if (!params || typeof params.sessionId !== 'string' || !params.sessionId
    || typeof params.deviceId !== 'string' || !params.deviceId) return null;
  const keys = ['sessionId', 'deviceId', 'deviceName', 'focusClientId', 'resourceCollectionId',
    'resourceKind', 'resourceId', 'resourceHistorySessionId', 'companionSettings', 'offlineWatchGeneration', 'taskListEntry'];
  if (Object.keys(params).some(key => !keys.includes(key))) return null;
  if (Object.values(params).some(value => value !== undefined && typeof value !== 'string')) return null;
  if (params.taskListEntry !== undefined && params.taskListEntry !== 'sidebar') return null;
  if (params.companionSettings !== undefined && params.companionSettings !== 'capabilities') return null;
  return { ...params, deviceName: typeof params.deviceName === 'string' ? params.deviceName : '' } as SessionDrawerRouteTarget;
}

let drawerRouteSequence = 0;

export function existingDrawerConversationState(state: NavigationState | undefined, href: Href): NavigationState | null {
  if (!state || state.type !== 'stack' || typeof href !== 'object') return null;
  const kind = taskListConversationKind(href);
  if (!kind || kind === 'resolver' || kind === 'session' && !drawerConversationTarget(href)) return null;
  const params = href.params!;
  const name = href.pathname.slice(1);
  const sessionKey = (value: { deviceId?: unknown; sessionId?: unknown }) => JSON.stringify([value.deviceId, value.sessionId]);
  const routes = state.routes.slice(0, state.index + 1);
  const index = routes.findLastIndex(route => route.name === name && (
    kind === 'cloud' || kind === 'group' && !(route.params as { threadRootId?: string })?.threadRootId
      || kind === 'session' && sessionKey(route.params ?? {}) === sessionKey(params)));
  if (index < 0) return null;
  if (kind === 'session' && index < state.index) {
    const routeKey = `${name}-drawer-${Date.now().toString(36)}-${++drawerRouteSequence}`;
    return { ...state, index: routes.length,
      routes: [...routes, { key: routeKey, name, params }] };
  }
  return { ...state, index, routes: [...routes.slice(0, index), { ...routes[index], params }] };
}
