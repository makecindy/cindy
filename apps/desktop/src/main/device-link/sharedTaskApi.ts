import { buildSharedTaskInvitationLink, createSharedTaskApi, parseSharedTaskInvitation, sharedTaskAccountName, SharedTaskScopeChangedError, type SharedTaskListItem } from '@cindy/device-link';
import { AsyncLocalStorage } from 'node:async_hooks';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getAccessToken, getActiveAuthRealm, getAuthState, getCurrentUserId } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { agentNetSelectionKey, isAgentNetActive, agentNetAllowsLegacy } from './agentNetRuntime.js';
import { agentNetSharingInvitation, agentNetSharingRoute, joinAgentNetSharedTask, listAgentNetSharedTasks,
  rememberAgentNetSharingHost, rememberAgentNetSharingService, requestAgentNetSharing, selectedAgentNetSharingRoute,
  captureAgentNetSharingBoundaryClose, retireAgentNetSharingGuest } from './agentNetSharing.js';

const callerGuard = new AsyncLocalStorage<() => void>();
export function runWithSharedTaskCallerGuard<T>(assertCurrent: () => void, work: () => Promise<T>): Promise<T> {
  return callerGuard.run(assertCurrent, work);
}

const LIST_REUSE_MS = 5_000;
let listWrites = 0;
let listCache: { key: string; writes: number; settledAt: number | null; result: Promise<SharedTaskListItem[]> } | null = null;
function trackListWrite<T>(method: string, work: () => Promise<T>): Promise<T> {
  if (method === 'GET') return work();
  listWrites++;
  return work().finally(() => { listWrites++; });
}

type RefreshView = 'owned' | 'list';
const REFRESH_PAIR_WINDOW_MS = 2;
let queuedRefresh: {
  view: RefreshView; guard: () => void; key: string; writes: number;
  dispatch(): void; result: Promise<SharedTaskListItem[]>;
} | null = null;
function listScopeKey(): string | null {
  if (!getAuthState().isAuthenticated || isAppSessionBoundaryPending()) return null;
  return JSON.stringify([activeOwnerScopeKey(), getActiveAuthRealm(), getClientEndpoint('deviceLinkApiBaseUrl'), agentNetSelectionKey()]);
}

async function refreshView(view: RefreshView, guard: () => void) {
  guard();
  const key = listScopeKey();
  if (key === null) throw new SharedTaskScopeChangedError();
  const pending = queuedRefresh;
  if (pending && pending.view !== view && pending.guard === guard && pending.key === key && pending.writes === listWrites) {
    pending.dispatch();
    return pending.result;
  }
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(dispatch, REFRESH_PAIR_WINDOW_MS);
  function dispatch() {
    clearTimeout(timer);
    if (queuedRefresh?.result === result) queuedRefresh = null;
    ready.resolve();
  }
  const result = ready.promise.then(() => {
    guard();
    if (listScopeKey() !== key) throw new SharedTaskScopeChangedError();
    return accountApi.list();
  });
  queuedRefresh = { view, guard, key, writes: listWrites, dispatch, result };
  return result;
}

export function forgetSharedTaskList(reason?: 'refresh'): void {
  if (reason !== 'refresh') queuedRefresh = null;
  listCache = null;
}

const accountApi = createSharedTaskApi({
  captureScope() {
    const key = activeOwnerScopeKey();
    const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
    const selection = agentNetSelectionKey();
    const assertCallerCurrent = callerGuard.getStore();
    return { isCurrent: () => {
      assertCallerCurrent?.();
      return getAuthState().isAuthenticated && !isAppSessionBoundaryPending() &&
        activeOwnerScopeKey() === key && getClientEndpoint('deviceLinkApiBaseUrl') === endpoint && agentNetSelectionKey() === selection;
    } };
  },
  async request(path, options) {
    try {
      return await trackListWrite(options.method, async () => {
        const legacy = (timeoutMs = 15_000) => {
          if (!agentNetAllowsLegacy()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Encrypted sharing route required');
          return serverApiFetch<unknown>(path, {
        method: options.method,
        body: options.body,
        baseUrl: () => {
          if (!options.isCurrent()) throw new SharedTaskScopeChangedError();
          return getClientEndpoint('deviceLinkApiBaseUrl');
        },
        timeoutMs,
        cache: 'no-store',
        logLabel: '/api/device-link/shared-tasks',
        redactErrorDetails: true,
        allowedRedactedErrorCodes: ['NOT_FOUND', 'CONFLICT', 'PERMISSION_DENIED', 'INVALID_PARAMS', 'RATE_LIMITED',
          'SHARED_TASK_HOST_LIMIT', 'SHARED_TASK_JOIN_LIMIT', 'SHARED_TASK_GUEST_LIMIT', 'SHARED_TASK_SELF_JOIN'],
        }); };
        if (path === '/api/device-link/shared-tasks') {
          if (options.method === 'GET') {
            const value = await listAgentNetSharedTasks(() => legacy(1500)); return value ?? legacy();
          }
          const selected = selectedAgentNetSharingRoute('shared-task');
          if (selected) {
            rememberAgentNetSharingService(selected);
            const value = await requestAgentNetSharing(selected, path, options) as { sharedTaskId?: unknown };
            if (options.isCurrent() && typeof value.sharedTaskId === 'string') rememberAgentNetSharingHost('shared-task', value.sharedTaskId, selected);
            return value;
          }
          if (isAgentNetActive()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Agent-Net is not ready');
        }
        const match = /^\/api\/device-link\/shared-tasks\/([^/]+)/.exec(path);
        const route = match && match[1] !== 'join' ? agentNetSharingRoute('shared-task', decodeURIComponent(match[1])) : null;
        if (!route) return legacy();
        const value = await requestAgentNetSharing(route, path, options);
        if (path.endsWith('/leave')) retireAgentNetSharingGuest('shared-task', route.resourceId);
        return value;
      });
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (code === 'SHARED_TASK_HOST_LIMIT' || code === 'SHARED_TASK_JOIN_LIMIT' || code === 'SHARED_TASK_GUEST_LIMIT') {
        throwIpcError(code, 'Shared task limit reached');
      }
      if (code === 'NOT_FOUND' || code === 'PERMISSION_DENIED' || code === 'INVALID_PARAMS' || code === 'SHARED_TASK_SELF_JOIN') {
        throwIpcError(code, 'Shared task request rejected');
      }
      if (code === 'NETWORK_ERROR') throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Shared task service unreachable');
      throw error;
    }
  },
});

export const sharedTaskApi = {
  ...accountApi,
  list(view?: RefreshView): Promise<SharedTaskListItem[]> {
    const guard = callerGuard.getStore();
    if (guard) return view ? refreshView(view, guard) : accountApi.list();
    if (!getAuthState().isAuthenticated || isAppSessionBoundaryPending()) return accountApi.list();
    const key = [activeOwnerScopeKey(), getActiveAuthRealm(), getClientEndpoint('deviceLinkApiBaseUrl'), agentNetSelectionKey()].join('\n');
    const cached = listCache;
    const age = cached?.settledAt == null ? 0 : Date.now() - cached.settledAt;
    if (cached && cached.key === key && cached.writes === listWrites && age >= 0 && age < LIST_REUSE_MS) return cached.result;
    const entry: NonNullable<typeof listCache> = { key, writes: listWrites, settledAt: null, result: accountApi.list() };
    listCache = entry;
    entry.result.then(() => { entry.settledAt = Date.now(); }, () => { if (listCache === entry) listCache = null; });
    return entry.result;
  },
  async invite(sharedTaskId: string) {
    const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
    const result = await accountApi.invite(sharedTaskId);
    const region = import.meta.env.VITE_CINDY_AUTH_REGION;
    const app = region === 'cn' ? 'cindycn' : region === 'dev' ? 'cindydev' : 'cindy';
    return { ...result, invitationLink: agentNetSharingInvitation('shared-task', sharedTaskId, result.invitation, app)
      ?? buildSharedTaskInvitationLink(result.invitation, endpoint, app) };
  },
  async join(input: string, _displayName: string) {
    const value = await joinAgentNetSharedTask(input, sharedTaskAccountName(getAuthState().user?.name));
    if (value) { forgetSharedTaskList(); return value; }
    const parsed = parseSharedTaskInvitation(input, getClientEndpoint('deviceLinkApiBaseUrl'));
    if (!parsed.ok) throwIpcError(parsed.reason === 'different-server' ? 'REGION_MISMATCH' : 'INVALID_PARAMS', 'Invalid shared task invitation or service mismatch');
    return accountApi.join(parsed.invitation, sharedTaskAccountName(getAuthState().user?.name));
  },
};

export function captureSharedTaskBoundaryClose(ownerAccountId: string, region: ReturnType<typeof getActiveAuthRealm>) {
  if (getCurrentUserId() !== ownerAccountId || getActiveAuthRealm() !== region) return null;
  const token = getAccessToken();
  if (!token) return null;
  const endpoint = getClientEndpoint('deviceLinkApiBaseUrl');
  let closeV2: (sharedTaskId: string) => Promise<unknown> | null = () => null;
  try { closeV2 = captureAgentNetSharingBoundaryClose(token, getClientEndpoint('authApiBaseUrl')); }
  catch { }
  const api = createSharedTaskApi({
    captureScope: () => ({ isCurrent: () => true }),
    request: (path, options) => trackListWrite(options.method, () => serverApiFetch<unknown>(path, {
      method: options.method, body: options.body, token, baseUrl: endpoint,
      skipAutoRefresh: true, skipSessionInvalidation: true, timeoutMs: 3_000,
      cache: 'no-store', redactErrorDetails: true, logLabel: '/api/device-link/shared-tasks',
    })),
  });
  return (sharedTaskId: string) => closeV2(sharedTaskId) ?? api.close(sharedTaskId);
}
