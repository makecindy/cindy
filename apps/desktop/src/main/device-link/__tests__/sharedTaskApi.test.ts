import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ key: 'account:1', endpoint: 'https://relay.example.test', authenticated: true, boundary: false, accountId: 'owner', region: 'global', token: 'test-old-token' }));
const http = vi.hoisted(() => vi.fn());
const v2 = vi.hoisted(() => ({ enabled: false, known: new Set<string>(), request: vi.fn(), rememberService: vi.fn(),
  rememberHost: vi.fn(), route: { v: 2, kind: 'shared-task', resourceId: 'pending-resource', server: 'https://private.example.test',
    networkId: 'private:unit', rootPublicKey: 'unit-root', hostDeviceId: 'host', region: 'global' } }));
vi.mock('../agentNetRuntime.js', () => ({ agentNetSelectionKey: () => v2.enabled ? 'private-v2' : 'legacy', isAgentNetActive: () => v2.enabled, agentNetAllowsLegacy: () => true }));
vi.mock('../agentNetSharing.js', () => ({
  selectedAgentNetSharingRoute: () => v2.enabled ? v2.route : null,
  agentNetSharingRoute: (_kind: string, id: string) => v2.known.has(id) ? { ...v2.route, resourceId: id } : null,
  listAgentNetSharedTasks: async (legacy: () => Promise<unknown>) => v2.enabled ? legacy() : null,
  agentNetSharingInvitation: () => null, joinAgentNetSharedTask: async () => null,
  rememberAgentNetSharingService: v2.rememberService,
  rememberAgentNetSharingHost: (_kind: string, id: string) => { v2.known.add(id); v2.rememberHost(id); },
  requestAgentNetSharing: v2.request,
  captureAgentNetSharingBoundaryClose: () => () => null,
  retireAgentNetSharingGuest: () => {},
}));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => state.key, isAppSessionBoundaryPending: () => state.boundary }));
vi.mock('../../authManager.js', () => ({ getAuthState: () => ({ isAuthenticated: state.authenticated, user: { name: 'Account Guest' } }),
  getCurrentUserId: () => state.accountId, getActiveAuthRealm: () => state.region, getAccessToken: () => state.token }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => state.endpoint }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: http }));
import { captureSharedTaskBoundaryClose, forgetSharedTaskList, runWithSharedTaskCallerGuard, sharedTaskApi } from '../sharedTaskApi.js';
import { executeSharedTaskAccountCommand } from '../sharedTaskAccountCore.js';

beforeEach(() => {
  state.key = 'account:1'; state.endpoint = 'https://relay.example.test'; state.authenticated = true; state.boundary = false;
  state.accountId = 'owner'; state.region = 'global'; state.token = 'test-old-token';
  http.mockReset();
  v2.enabled = false; v2.known.clear(); v2.request.mockReset(); v2.rememberService.mockReset(); v2.rememberHost.mockReset();
});
describe('sharedTask Main HTTP adapter', () => {
  it('routes a new V2 task to its pinned management service while preserving V1 resources', async () => {
    v2.enabled = true; v2.request.mockResolvedValueOnce({ sharedTaskId: 'v2-task', revision: 1 });
    await expect(sharedTaskApi.create('session', 'Task')).resolves.toMatchObject({ sharedTaskId: 'v2-task' });
    expect(v2.rememberService).toHaveBeenCalledOnce(); expect(v2.rememberHost).toHaveBeenCalledWith('v2-task');
    expect(http).not.toHaveBeenCalled();
    v2.enabled = false; v2.request.mockResolvedValueOnce({ sharedTaskId: 'v2-task', status: 'closed' });
    await expect(sharedTaskApi.close('v2-task')).resolves.toMatchObject({ status: 'closed' });
    expect(http).not.toHaveBeenCalled();
    http.mockResolvedValueOnce({ sharedTaskId: 'old-task', status: 'closed' });
    await expect(sharedTaskApi.close('old-task')).resolves.toMatchObject({ status: 'closed' });
    expect(http).toHaveBeenCalledOnce();
  });
  it('blocks a guarded invitation retry and late success without affecting ordinary UI calls', async () => {
    let current = true;
    const guard = () => { if (!current) throw new Error('caller changed'); };
    const receipt = { sharedTaskId: 'shared', invitation: 'A'.repeat(43) };
    http.mockImplementationOnce(async (_path, options) => {
      options.baseUrl();
      current = false;
      options.baseUrl();
      return receipt;
    });
    await expect(runWithSharedTaskCallerGuard(guard, () => sharedTaskApi.invite('shared'))).rejects.toThrow();
    current = true;
    http.mockImplementationOnce(async () => { current = false; return receipt; });
    await expect(runWithSharedTaskCallerGuard(guard, () => sharedTaskApi.invite('shared'))).rejects.toThrow();
    http.mockResolvedValue(receipt);
    await expect(sharedTaskApi.invite('shared')).resolves.toMatchObject(receipt);
    expect(http).toHaveBeenCalledTimes(3);
  });
  it('adds a fragment invitation link without changing the legacy invite result', async () => {
    const invitation = 'A'.repeat(43);
    http.mockResolvedValue({ sharedTaskId: 'shared', invitation });
    await expect(sharedTaskApi.invite('shared')).resolves.toEqual({ sharedTaskId: 'shared', invitation,
      invitationLink: state.endpoint + '/shared-task/join#' + invitation });
  });
  it('joins a link using the account nickname even when an old caller supplies a custom name', async () => {
    const invitation = 'A'.repeat(43);
    http.mockResolvedValue({ sharedTaskId: 'shared', memberId: 'member', status: 'joined', created: true });
    await sharedTaskApi.join(state.endpoint + '/shared-task/join#' + invitation, 'Custom name');
    expect(http).toHaveBeenCalledWith('/api/device-link/shared-tasks/join', expect.objectContaining({
      body: { invitation, displayName: 'Account Guest' },
    }));
  });
  it('rejects another service before making any request', async () => {
    await expect(sharedTaskApi.join('https://other.example.test/shared-task/join#' + 'A'.repeat(43), 'Guest')).rejects.toThrow('REGION_MISMATCH');
    expect(http).not.toHaveBeenCalled();
  });
  it.each([['NOT_FOUND', 'NOT_FOUND'], ['PERMISSION_DENIED', 'PERMISSION_DENIED'],
    ['INVALID_PARAMS', 'INVALID_PARAMS'], ['NETWORK_ERROR', 'DEVICE_LINK_NOT_CONNECTED']])(
    'retains actionable %s across the Electron boundary without leaking details', async (code, ipcCode) => {
      http.mockRejectedValue(Object.assign(new Error('private invitation details'), { code }));
      const error = await sharedTaskApi.join('x'.repeat(43), 'Guest').catch((error: Error) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('[' + ipcCode + ']');
      expect((error as Error).message).not.toContain('private invitation details');
    });
  it.each(['SHARED_TASK_HOST_LIMIT', 'SHARED_TASK_JOIN_LIMIT', 'SHARED_TASK_GUEST_LIMIT'])(
    'preserves %s through redaction and Electron error serialization', async (code) => {
      http.mockImplementation(async (_path, options) => {
        expect(options.allowedRedactedErrorCodes).toContain(code);
        throw Object.assign(new Error('private server details'), { code });
      });
      await expect(sharedTaskApi.create('session', 'Task')).rejects.toThrow('[' + code + '] Shared task limit reached');
    });
  it('preserves the self-join code through redaction and Electron serialization', async () => {
    http.mockImplementation(async (_path, options) => {
      expect(options.allowedRedactedErrorCodes).toContain('SHARED_TASK_SELF_JOIN');
      throw Object.assign(new Error('private invitation details'), { code: 'SHARED_TASK_SELF_JOIN' });
    });
    await expect(sharedTaskApi.join('x'.repeat(43), 'Owner')).rejects.toThrow(
      '[SHARED_TASK_SELF_JOIN] Shared task request rejected',
    );
  });
  it('closes across a pending logout with fixed old credentials and no auth side effects', async () => {
    state.boundary = true;
    const close = captureSharedTaskBoundaryClose('owner', 'global')!;
    state.accountId = 'new-owner'; state.region = 'cn';
    state.token = 'test-new-token'; state.endpoint = 'https://new-relay.example.test';
    http.mockResolvedValue({ sharedTaskId: 'sharedTask', status: 'closed' });
    await close('sharedTask');
    expect(http).toHaveBeenCalledExactlyOnceWith('/api/device-link/shared-tasks/sharedTask/close',
      expect.objectContaining({ token: 'test-old-token', baseUrl: 'https://relay.example.test',
        skipAutoRefresh: true, skipSessionInvalidation: true, timeoutMs: 3_000, redactErrorDetails: true }));
  });
  it('cannot capture another account or region, or a cleared credential', () => {
    expect(captureSharedTaskBoundaryClose('another', 'global')).toBeNull();
    expect(captureSharedTaskBoundaryClose('owner', 'cn')).toBeNull();
    state.token = '';
    expect(captureSharedTaskBoundaryClose('owner', 'global')).toBeNull();
    expect(http).not.toHaveBeenCalled();
  });
  it('uses a redacted, bounded request through the existing auth client', async () => {
    http.mockImplementation(async (_path, options) => {
      expect(options.baseUrl()).toBe(state.endpoint);
      expect(options).toMatchObject({ timeoutMs: 15_000, cache: 'no-store', redactErrorDetails: true, logLabel: '/api/device-link/shared-tasks' });
      return { sharedTaskId: 'sharedTask', status: 'closed' };
    });
    await expect(sharedTaskApi.close('sharedTask')).resolves.toMatchObject({ status: 'closed' });
  });
  it.each(['account', 'region', 'logout', 'boundary'])('blocks a retry after %s changes', async (change) => {
    http.mockImplementation(async (_path, options) => {
      expect(options.baseUrl()).toBe(state.endpoint);
      if (change === 'account') state.key = 'account:2';
      if (change === 'region') state.endpoint = 'https://other-relay.example.test';
      if (change === 'logout') state.authenticated = false;
      if (change === 'boundary') state.boundary = true;
      return { endpoint: options.baseUrl() };
    });
    await expect(sharedTaskApi.close('sharedTask')).rejects.toThrow('account or region changed');
  });
  it('rejects late success when logout happens after sending', async () => {
    http.mockImplementation(async () => {
      state.authenticated = false;
      return { sharedTaskId: 'sharedTask', status: 'closed' };
    });
    await expect(sharedTaskApi.close('sharedTask')).rejects.toThrow('account or region changed');
  });
});

describe('sharedTask Main list reuse', () => {
  const listed = (id: string) => ({ sharedTasks: [{ sharedTaskId: id, sessionId: 'session', ownerAccountId: 'owner', hostDeviceId: 'desktop', title: 'Task', revision: 1 }] });
  const listCalls = () => http.mock.calls.filter(([path]) => path === '/api/device-link/shared-tasks').length;
  const guard = (): void => {};
  const readView = (view: 'owned' | 'list', check = guard) => runWithSharedTaskCallerGuard(check, () => sharedTaskApi.list(view));
  it('shares a queued refresh between owned and guest views while keeping the projections separate', async () => {
    state.key = 'online-refresh';
    v2.enabled = true;
    const owned = listed('mine').sharedTasks[0]!;
    const guest = { ...owned, sharedTaskId: 'theirs', ownerAccountId: 'other' };
    http.mockResolvedValue({ sharedTasks: [owned, guest] });
    const refresh = (action: 'owned' | 'list') => {
      forgetSharedTaskList('refresh');
      return executeSharedTaskAccountCommand({ action, fresh: true }, { ...sharedTaskApi, list: () => readView(action) }, state.accountId);
    };
    const [mine, theirs] = await Promise.all([refresh('owned'), refresh('list')]);
    expect(mine).toEqual([{ ...owned, local: false }]);
    expect(theirs).toEqual([guest]);
    expect(listCalls()).toBe(1);
    expect(http.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', timeoutMs: 1500 });
    await refresh('list');
    expect(listCalls()).toBe(2);
  });
  it('keeps explicit invalidation effective even before dispatch', async () => {
    state.key = 'force-invalidation';
    http.mockResolvedValueOnce(listed('old')).mockResolvedValueOnce(listed('new'));
    const first = readView('owned');
    forgetSharedTaskList();
    const second = readView('list');
    expect((await first)[0]?.sharedTaskId).toBe('old');
    expect((await second)[0]?.sharedTaskId).toBe('new');
    expect(listCalls()).toBe(2);
  });
  it('never joins a refresh after a request has already left the client', async () => {
    state.key = 'refresh-in-flight';
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<ReturnType<typeof listed>>();
    http.mockImplementationOnce(() => { started.resolve(); return first.promise; }).mockResolvedValue(listed('new'));
    const oldRead = readView('owned');
    await started.promise;
    forgetSharedTaskList('refresh');
    const newRead = readView('list');
    first.resolve(listed('old'));
    expect((await oldRead)[0]?.sharedTaskId).toBe('old');
    expect((await newRead)[0]?.sharedTaskId).toBe('new');
    expect(listCalls()).toBe(2);
  });
  it.each(['owner', 'endpoint', 'realm', 'selection', 'pending', 'logout'])('rejects a queued read after a change to %s', async change => {
    state.key = 'refresh-a';
    http.mockResolvedValue(listed('old'));
    const read = readView('owned');
    if (change === 'owner') state.key = 'refresh-b';
    if (change === 'endpoint') state.endpoint = 'https://changed.example.test';
    if (change === 'realm') state.region = 'cn';
    if (change === 'selection') v2.enabled = true;
    if (change === 'pending') state.boundary = true;
    if (change === 'logout') state.authenticated = false;
    await expect(read).rejects.toThrow('account or region changed');
    expect(listCalls()).toBe(0);
  });
  it('keeps helper reads, two refreshes of the same view and different caller guards separate', async () => {
    state.key = 'independent-reads';
    http.mockResolvedValue(listed('mine'));
    await Promise.all([readView('owned'), readView('owned'), readView('list', () => {}),
      runWithSharedTaskCallerGuard(guard, () => sharedTaskApi.list())]);
    expect(listCalls()).toBe(4);
  });
  it('does not pair reads across a write', async () => {
    state.key = 'intervening-write';
    http.mockImplementation(async path => path.endsWith('/close') ? { sharedTaskId: 'mine', status: 'closed' } : listed('mine'));
    const first = readView('owned');
    await sharedTaskApi.close('mine');
    await Promise.all([first, readView('list')]);
    expect(listCalls()).toBe(2);
  });
  it('checks the runtime before dispatch and drops a failed pair', async () => {
    state.key = 'retire-before-send';
    let active = true;
    const check = () => { if (!active) throw new Error('retired'); };
    const pair = Promise.allSettled([readView('owned', check), readView('list', check)]);
    active = false;
    expect((await pair).map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(listCalls()).toBe(0);
    active = true;
    http.mockResolvedValue(listed('mine'));
    await Promise.all([readView('owned', check), readView('list', check)]);
    expect(listCalls()).toBe(1);
  });
  it('rejects both views if the caller retires after dispatch', async () => {
    state.key = 'retire-after-send';
    let active = true;
    const check = () => { if (!active) throw new Error('retired'); };
    http.mockImplementationOnce(async () => { active = false; return listed('old'); });
    const pair = await Promise.allSettled([readView('list', check), readView('owned', check)]);
    expect(pair.map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(listCalls()).toBe(1);
  });
  it('recovers both views after a failed directory read without caching the error', async () => {
    state.key = 'offline-then-online';
    http.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'NETWORK_ERROR' })).mockResolvedValue(listed('new'));
    const pair = await Promise.allSettled([readView('list'), readView('owned')]);
    expect(pair.map(item => item.status)).toEqual(['rejected', 'rejected']);
    expect(listCalls()).toBe(1);
    const next = await Promise.all([readView('owned'), readView('list')]);
    expect(next.map(items => items[0]?.sharedTaskId)).toEqual(['new', 'new']);
    expect(listCalls()).toBe(2);
  });
  it('gives explicit helper queries fresh authority without contaminating UI caching or its caller scope', async () => {
    state.key = 'list-helper';
    http.mockResolvedValueOnce(listed('old')).mockResolvedValue(listed('new'));
    expect((await sharedTaskApi.list())[0]?.sharedTaskId).toBe('old');
    let current = true;
    const guard = () => { if (!current) throw new Error('caller changed'); };
    expect((await runWithSharedTaskCallerGuard(guard, () => sharedTaskApi.list()))[0]?.sharedTaskId).toBe('new');
    current = false;
    expect((await sharedTaskApi.list())[0]?.sharedTaskId).toBe('old');
    expect(listCalls()).toBe(2);
    await expect(runWithSharedTaskCallerGuard(guard, () => sharedTaskApi.list())).rejects.toThrow();
    expect(listCalls()).toBe(2);
  });
  it('shares concurrent and recent reads, but not across accounts or after a write', async () => {
    state.key = 'list-reuse:1';
    http.mockImplementation(async (path: string) => path.endsWith('/close') ? { sharedTaskId: 'a', status: 'closed' } : listed('a'));
    const [first, second] = await Promise.all([sharedTaskApi.list(), sharedTaskApi.list()]);
    expect(second).toBe(first);
    await sharedTaskApi.list();
    expect(listCalls()).toBe(1);
    state.key = 'list-reuse:2';
    await sharedTaskApi.list();
    expect(listCalls()).toBe(2);
    await sharedTaskApi.close('a');
    await sharedTaskApi.list();
    expect(listCalls()).toBe(3);
  });
  it('does not reuse a read that overlaps an in-flight write, nor a failed read', async () => {
    state.key = 'list-reuse:3';
    let finishClose!: () => void;
    http.mockImplementation((path: string) => path.endsWith('/close')
      ? new Promise(resolve => { finishClose = () => resolve({ sharedTaskId: 'a', status: 'closed' }); })
      : Promise.resolve(listed('a')));
    const closing = sharedTaskApi.close('a');
    await sharedTaskApi.list();
    finishClose(); await closing;
    await sharedTaskApi.list();
    expect(listCalls()).toBe(2);
    state.key = 'list-reuse:4';
    http.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' }));
    await expect(sharedTaskApi.list()).rejects.toThrow('DEVICE_LINK_NOT_CONNECTED');
    await expect(sharedTaskApi.list()).resolves.toHaveLength(1);
    expect(listCalls()).toBe(4);
  });
  it('makes a real request after an external event forgets the recent list', async () => {
    state.key = 'list-reuse:6';
    http.mockResolvedValue(listed('a'));
    await sharedTaskApi.list();
    forgetSharedTaskList();
    await sharedTaskApi.list();
    await sharedTaskApi.list();
    expect(listCalls()).toBe(2);
  });
  it('treats a cached list as stale after the clock moves backwards', async () => {
    state.key = 'list-reuse:5';
    http.mockResolvedValue(listed('a'));
    await sharedTaskApi.list();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 3_600_000);
    try {
      await sharedTaskApi.list();
      expect(listCalls()).toBe(2);
    } finally { now.mockRestore(); }
  });
});
