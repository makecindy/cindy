import { DeviceLinkError, sharedTaskHostPeer } from '@cindy/device-link';
import { sharedTaskGuestPeer } from '@cindy/device-link';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSharedTaskApi, parseSharedTaskSnapshot, type SharedTaskDetail } from '@cindy/device-link';
import type { SharedTaskJournalEntry } from '../../localDb/sharedTasks.js';
import { SharedTaskHost, type SharedTaskHostOptions } from '../sharedTaskHost.js';
import { captureSharedTaskAgentCommand, executeSharedTaskAccountCommand, executeSharedTaskHostCommand } from '../sharedTaskCommands.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { createSharedTaskTools, type SharedTaskCaller } from '../../mcp-integrations/sharedTaskTools.js';
import { createSharedTaskProgressReader } from '../../mcp-integrations/sharedTaskProgress.js';
import { assertSharedTaskInvoke } from '../sharedTaskDispatch.js';
import { buildSessionDeepLink } from '../../../renderer/lib/deepLink.js';
import { reconcileSessionRefsForText } from '../../../shared/agentInputQueue.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createSharedTaskDelivery } from '../../mcp-integrations/sharedTaskDelivery.js';
import { parseSharedTaskTarget } from '../../mcp-integrations/sharedTaskTarget.js';
import { stampSharedTaskInput } from '../../maker-ipc/sharedTaskInput.js';

const detail = (revision = 1): SharedTaskDetail => ({
  sharedTaskId: 'sharedTask', sessionId: 'session', ownerAccountId: 'owner', hostDeviceId: 'desktop',
  revision, status: 'active', title: 'Task',
  guests: [
    { memberId: 'member-a', accountId: 'guest-a', deviceIds: ['phone-a'], version: 1 },
    { memberId: 'member-b', accountId: 'guest-b', deviceIds: ['phone-b'], version: 1 },
  ],
  memberLabels: [],
});
const api = {
  create: vi.fn(), list: vi.fn(), get: vi.fn(), invite: vi.fn(), join: vi.fn(),
  remove: vi.fn(), leave: vi.fn(), close: vi.fn(),
};
let records: Map<string, SharedTaskJournalEntry>;
let options: SharedTaskHostOptions;
let host: SharedTaskHost;
let current: boolean;
let serverDetail: SharedTaskDetail;
const canRead = (member = 'a') => host.authorize('sharedTask', { accountId: `guest-${member}`, deviceId: `phone-${member}` }, 'session', 'history.read').allowed;
beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  current = true;
  serverDetail = detail();
  records = new Map();
  api.create.mockResolvedValue({ sharedTaskId: 'sharedTask', revision: 1 });
  api.get.mockImplementation(async () => serverDetail);
  api.list.mockImplementation(async () => serverDetail.status === 'active' ? [serverDetail] : []);
  options = {
    api, ownerAccountId: 'owner', hostDeviceId: 'desktop', isCurrent: () => current,
    readSession: vi.fn(async (id) => ({ id, title: 'Task', status: 'active' })),
    revoke: vi.fn(), changed: vi.fn(), journal: {
      async latest() { return structuredClone([...records.values()]); },
      async recordAuthority(snapshot) {
        const previous = records.get(snapshot.sharedTaskId);
        if (previous?.terminal || (previous?.snapshot?.revision ?? 0) >= snapshot.revision) return false;
        records.set(snapshot.sharedTaskId, { sharedTaskId: snapshot.sharedTaskId, sessionId: snapshot.sessionId,
          terminal: snapshot.status === 'closed', snapshot: parseSharedTaskSnapshot(snapshot) });
        return true;
      },
      async close(identity) {
        records.set(identity.sharedTaskId, { sharedTaskId: identity.sharedTaskId, sessionId: identity.sessionId, terminal: true, snapshot: null });
      },
    },
  };
  host = new SharedTaskHost(options);
});
it('follows a copied guest link through the scoped host and stops on membership loss', async () => {
  await host.open('session');
  const peer = sharedTaskHostPeer('sharedTask', 'desktop');
  const link = buildSessionDeepLink('session', { deviceId: peer });
  expect(reconcileSessionRefsForText(link + ' cindy://session/mine', undefined)).toEqual([{ sessionId: 'mine' }]);
  let running = true;
  let answer = 'Tests are running';
  const earlierQuestion = 'Which platform needs the build?';
  const invoke = vi.fn(async (target: string, channel: string, args: unknown[]) => {
    expect(target).toBe(peer);
    const capture = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'));
    if (!capture) return { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'removed' } };
    assertSharedTaskInvoke(capture, { channel, args });
    if (channel === 'local-db:sessions:get') return { ok: true as const, result: { id: 'session', title: 'Tests' } };
    if (channel === 'maker:session-in-turn') return { ok: true as const, result: running };
    expect(channel).toBe('local-db:messages:list');
    const history = [
      { sessionId: 'session', id: 'latest', role: 'assistant', content: answer },
      ...Array.from({ length: 19 }, (_, n) => ({ sessionId: 'session', id: `resume-${n}`, role: 'user', content: '[UI_ACTION_TRIGGER] continue' })),
      { sessionId: 'session', id: 'question', role: 'ask_user', content: { questions: [{ question: earlierQuestion }] } },
    ];
    const { before, limit } = args[1] as { before?: string; limit: number };
    const start = before ? history.findIndex(row => row.id === before) + 1 : 0;
    return { ok: true as const, result: history.slice(start, start + limit) };
  });
  const reader = createSharedTaskProgressReader({ invoke, captureGroupAccess: async () => null,
    caller: () => ({ key: 'caller', current: true, accountScoped: true, planMode: true }) });
  const context = { agentKind: 'codex', workingDir: '/fixture', sessionId: 'mine', sessionInstanceId: 'instance' };
  expect(await reader({ task_link: buildSessionDeepLink('session', { deviceId: 'desktop' }) }, context)).toMatchObject({ ok: false });
  expect(invoke).not.toHaveBeenCalled();
  const read = (before?: string) => reader({ task_link: link, before }, context);
  const first = await read();
  expect(first).toMatchObject({ ok: true, inTurn: true, nextBefore: 'resume-18', events: [{ role: 'assistant', text: answer }] });
  if (!first.ok || !first.nextBefore) throw new Error('Expected a page cursor');
  expect(await read(first.nextBefore)).toMatchObject({ ok: true, nextBefore: null, events: [{ role: 'ask_user', text: earlierQuestion }] });
  running = false;
  answer = 'Tests passed';
  expect(await read()).toMatchObject({ ok: true, inTurn: false, events: [{ role: 'assistant', text: answer }] });
  serverDetail = { ...detail(2), guests: [] };
  await host.refresh('sharedTask');
  expect(await read()).toMatchObject({ ok: false, errorCode: 'REMOTE_ACCESS_REVOKED' });
  expect(api.invite).not.toHaveBeenCalled();
});

describe('native handoff into a received shared task', () => {
  const context = { agentKind: 'codex', workingDir: '/source', sessionId: 'local-source', sessionInstanceId: 'instance' };
  const peer = sharedTaskHostPeer('sharedTask', 'desktop');
  const link = buildSessionDeepLink('session', { deviceId: peer });
  async function setup(reportedKind: unknown = 'cc') {
    await host.open('session');
    let source: SharedTaskCaller = { key: 'guest:source:input', current: true, accountScoped: true, planMode: false };
    let readOnly = false, lostAck = false, loseReads = false, oldHost = false, loseReceiptAfterAck = false;
    let beforeSend: (() => void) | undefined;
    const terminal = new Map<string, 'accepted' | 'removed'>();
    const pendingQueue: AgentInputQueuedMessage[] = [];
    const task = { agentKind: reportedKind === 'acp' ? 'acp' : 'pi', model: 'original-model', workingDir: '/original-workdir', permissionMode: 'ask', providerId: 'owner-provider' } as const;
    const invoke = vi.fn(async (target: string, channel: string, args: unknown[], options: { preSend: () => void }) => {
      expect(target).toBe(peer);
      if (channel === 'maker:input:enqueue') beforeSend?.();
      options.preSend();
      const actual = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'));
      if (!actual) return { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'Membership removed' } };
      const capture = { ...actual, authorize: (op: string) => (!readOnly || op !== 'input.send') && actual.authorize(op) };
      try { assertSharedTaskInvoke(capture, { channel, args }); }
      catch (error) { return { ok: false as const, error: { code: 'IPC_ERROR' as const, message: (error as Error).message } }; }
      if (channel === 'local-db:sessions:get') return { ok: true as const, result: { id: 'session', status: 'active', agentKind: reportedKind, clearedAt: null } };
      if (channel === 'maker:input:get-projection') {
        if (loseReads) throw new DeviceLinkError('NOT_CONNECTED', 'Lost receipt read before dispatch');
        const ids = (args[1] as { deliveryClientIds: string[] }).deliveryClientIds;
        return { ok: true as const, result: { sessionId: 'session', pendingQueue,
          ...(!oldHost ? { inputDeliveryVersion: 1, deliveryReceipts: ids.map(clientId => ({ clientId,
            state: terminal.get(clientId) ?? (pendingQueue.some(item => item.clientId === clientId) ? 'pending' : 'unknown') })) } : {}) } };
      }
      expect(channel).toBe('maker:input:enqueue');
      const item = stampSharedTaskInput(args[1] as AgentInputQueuedMessage, capture, task);
      pendingQueue.push(item);
      if (lostAck) { loseReads = true; throw new Error('Enqueue ack lost'); }
      if (loseReceiptAfterAck) loseReads = true;
      return { ok: true as const, result: { sessionId: 'session', pendingQueue } };
    });
    const action = vi.fn(async () => {});
    const delivery = createSharedTaskDelivery({ invoke, caller: () => source,
      captureGroupAccess: async () => null, assertActionCurrent: action });
    const send = (deliveryId?: string, target = link) => delivery({ target, message: 'Selected Feishu result', deliveryId, context });
    return { send, invoke, pendingQueue, task, terminal,
      change: (patch: Partial<SharedTaskCaller>) => { source = { ...source, ...patch }; },
      readOnly: () => { readOnly = true; }, oldHost: () => { oldHost = true; },
      lostAck: () => { lostAck = true; }, loseReceipt: () => { loseReceiptAfterAck = true; }, restoreReads: () => { loseReads = false; },
      beforeSend: (fn: () => void) => { beforeSend = fn; } };
  }

  it('queues explicit text on the original running task with verified guest author and unchanged execution settings', async () => {
    const h = await setup();
    const sent = await h.send();
    expect(sent).toMatchObject({ ok: true, task_link: link, target_session_id: link, wake_kind: 'queued', delivery_state: 'pending' });
    const [item] = h.pendingQueue;
    expect(item).toMatchObject({ text: 'Selected Feishu result', persistedContent: 'Selected Feishu result',
      createOpts: h.task, model: 'original-model', workingDir: '/original-workdir', permissionMode: 'ask',
      sharedTaskAuthor: { accountId: 'guest-a', memberId: 'member-a', sessionId: 'session' } });
    for (const key of ['files', 'sessionRefs', 'origin', 'sourceDevice', 'sourcePlugin']) expect(item).not.toHaveProperty(key);
    if (!sent.ok) throw new Error('Expected receipt');
    h.terminal.set(sent.delivery_id, 'accepted');
    expect(await h.send(sent.delivery_id)).toMatchObject({ ok: true, delivery_state: 'accepted', wake_kind: 'accepted' });
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
  });

  it('sends ACP text once and leaves the execution settings to the shared task', async () => {
    const h = await setup('acp');
    const sent = await h.send();
    expect(sent).toMatchObject({ ok: true, delivery_state: 'pending', delivery_id: expect.any(String) });
    if (!sent.ok) throw new Error('Expected receipt');
    expect(await h.send(sent.delivery_id)).toMatchObject({ ok: true, delivery_state: 'pending' });
    const writes = h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue');
    expect(writes).toHaveLength(1);
    expect((writes[0][2][1] as AgentInputQueuedMessage).createOpts).toEqual({ agentKind: 'acp', workingDir: '', model: '' });
    expect(h.pendingQueue).toMatchObject([{ clientId: sent.delivery_id, createOpts: h.task, sharedTaskAuthor: { memberId: 'member-a' } }]);
  });

  it('still requires send permission for a shared ACP task', async () => {
    const h = await setup('acp');
    h.readOnly();
    expect(await h.send()).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(h.pendingQueue).toHaveLength(0);
  });

  it.each([{ kind: 'unknown' }, { kind: ['acp'] }])('rejects unsupported engine $kind before reading receipts', async ({ kind }) => {
    const h = await setup(kind);
    expect(await h.send()).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(h.invoke.mock.calls.map(([, channel]) => channel)).toEqual(['local-db:sessions:get']);
  });

  it.each(['enqueue-ack', 'receipt-read'] as const)('reconciles a lost %s and never resends unknown, pending or removed delivery IDs', async lost => {
    const h = await setup();
    if (lost === 'enqueue-ack') h.lostAck(); else h.loseReceipt();
    const uncertain = await h.send();
    expect(uncertain).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN', task_link: link, delivery_id: expect.any(String) });
    if (uncertain.ok || !uncertain.delivery_id) throw new Error('Expected recovery ID');
    h.restoreReads();
    expect(await h.send(uncertain.delivery_id)).toMatchObject({ ok: true, delivery_state: 'pending' });
    expect(await h.send('not-observed')).toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
    h.terminal.set(uncertain.delivery_id, 'removed');
    expect(await h.send(uncertain.delivery_id)).toMatchObject({ ok: false, errorCode: 'DELIVERY_REMOVED' });
    expect(h.invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
  });

  it.each(['not-owner-input', 'plan', 'old-host', 'read-only', 'removed', 'source-changed'] as const)('does not enqueue for %s', async reason => {
    const h = await setup();
    if (reason === 'not-owner-input') h.change({ accountScoped: false });
    if (reason === 'plan') h.change({ planMode: true });
    if (reason === 'old-host') h.oldHost();
    if (reason === 'read-only') h.readOnly();
    if (reason === 'removed') { serverDetail = { ...detail(2), guests: [] }; await host.refresh('sharedTask'); }
    if (reason === 'source-changed') h.beforeSend(() => h.change({ key: 'other-account' }));
    const expected = { 'not-owner-input': 'PERMISSION_DENIED', plan: 'PLAN_MODE', 'old-host': 'UNSUPPORTED_CAPABILITY',
      'read-only': 'PERMISSION_DENIED', removed: 'REMOTE_ACCESS_REVOKED', 'source-changed': 'REMOTE_ACCESS_REVOKED' };
    expect(await h.send()).toMatchObject({ ok: false, errorCode: expected[reason] });
    expect(h.pendingQueue).toHaveLength(0);
  });

  it('preserves scoped IDs containing separators and rejects invitation, local and mixed target identities', async () => {
    const h = await setup();
    const scoped = sharedTaskHostPeer('sharedTask', 'desktop::part');
    expect(parseSharedTaskTarget(`${scoped}::session::part`)).toMatchObject({ peer: scoped, sessionId: 'session::part' });
    expect(parseSharedTaskTarget(`${peer}::session`)).toMatchObject({ peer, sessionId: 'session', taskLink: link });
    for (const target of [buildSessionDeepLink('session'), buildSessionDeepLink('session', { deviceId: 'desktop' }),
      'https://relay.example.test/shared-task/join#invitation', 'desktop::session',
      buildSessionDeepLink('session', { deviceId: sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a') }),
      `${link}&device=desktop`, `${link}#other`, `cindy://session/%ZZ?device=${encodeURIComponent(peer)}`,
      `cindy://session/wrong/../session?device=${encodeURIComponent(peer)}`]) {
      expect(await h.send(undefined, target)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    }
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe('native task invitation helper', () => {
  const context = { agentKind: 'codex' as const, workingDir: '/fixture', sessionId: 'session', sessionInstanceId: 'instance' };
  const invitation = 'A'.repeat(43);
  const invitationLink = 'https://relay.example.test/shared-task/join#' + invitation;
  const setup = () => {
    let caller: SharedTaskCaller = { key: 'owner:instance:input:permission', current: true, accountScoped: true, planMode: false };
    let available = true;
    const group = { assertCurrent: vi.fn(), refresh: vi.fn(async () => {}) };
    const action = vi.fn(async () => {});
    const captureGroupAccess = vi.fn(async () => group);
    const ready = vi.fn(async () => {});
    const tool = createSharedTaskTools({
      caller: () => caller, captureGroupAccess, assertActionCurrent: action,
      captureCommand: (sessionId, assertCurrent) => captureSharedTaskAgentCommand(sessionId, assertCurrent, {
        ready, online: () => true, available: () => available, host: () => host,
        runScoped: async (_guard, work) => work(),
      }),
    });
    api.invite.mockResolvedValue({ sharedTaskId: 'sharedTask', invitation, invitationLink });
    return { tool, group, action, ready, captureGroupAccess, change: (patch: Partial<SharedTaskCaller>) => { caller = { ...caller, ...patch }; }, unsupported: () => { available = false; } };
  };

  it('opens the original task once and returns the exact native invitation, including loopback development links', async () => {
    const { tool } = setup();
    serverDetail = { ...detail(), status: 'closed' };
    api.create.mockImplementation(async () => { serverDetail = detail(); return { sharedTaskId: 'sharedTask', revision: 1 }; });
    expect(await tool(context, 'invite')).toEqual({ ok: true, sessionId: 'session', device: 'local', available: true, sharedTaskId: 'sharedTask', invitationLink });
    const localLink = 'http://127.0.0.1:5090/shared-task/join#' + invitation + '?app=cindycn';
    api.invite.mockResolvedValue({ sharedTaskId: 'sharedTask', invitation, invitationLink: localLink });
    expect(await tool(context, 'invite')).toMatchObject({ ok: true, invitationLink: localLink });
    expect(api.create).toHaveBeenCalledExactlyOnceWith('session', 'Task', expect.any(Function));
    expect(api.invite).toHaveBeenCalledTimes(2);
    expect(api.close).not.toHaveBeenCalled();
  });

  it('finds a share after the create response was lost, without any mutation on a state query', async () => {
    const { tool } = setup();
    serverDetail = { ...detail(), status: 'closed' };
    api.create.mockImplementationOnce(async () => { serverDetail = detail(); throw new Error('private request details'); });
    const uncertain = await tool(context, 'invite');
    expect(uncertain).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
    expect(JSON.stringify(uncertain)).not.toContain('private request details');
    expect(await tool(context, 'state')).toMatchObject({ ok: true, available: true, sharedTaskId: 'sharedTask' });
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.invite).not.toHaveBeenCalled();
    expect(api.close).not.toHaveBeenCalled();
    expect(await tool(context, 'invite')).toMatchObject({ ok: true, sharedTaskId: 'sharedTask' });
    expect(api.create).toHaveBeenCalledOnce();
  });

  it('distinguishes unsupported hosts from an empty share without opening either', async () => {
    const { tool, unsupported } = setup();
    serverDetail = { ...detail(), status: 'closed' };
    expect(await tool(context, 'state')).toMatchObject({ ok: true, available: true, sharedTaskId: null });
    unsupported();
    expect(await tool(context, 'state')).toMatchObject({ ok: true, available: false, sharedTaskId: null });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it('reports a definite creation limit rather than an unknown write outcome', async () => {
    const { tool } = setup();
    serverDetail = { ...detail(), status: 'closed' };
    api.create.mockRejectedValue(createIpcError('SHARED_TASK_HOST_LIMIT', 'Shared task limit reached'));
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_HOST_LIMIT' });
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it('reports unknown after creation committed but the following authority read was denied', async () => {
    const { tool } = setup();
    serverDetail = { ...detail(), status: 'closed' };
    api.create.mockImplementationOnce(async () => { serverDetail = detail(); return { sharedTaskId: 'sharedTask', revision: 1 }; });
    api.get.mockRejectedValueOnce(createIpcError('PERMISSION_DENIED', 'Shared task request rejected'));
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
    expect(api.create).toHaveBeenCalledOnce();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it.each(['group', 'relay'])('captures closure before awaiting %s readiness', async (stage) => {
    const { tool, ready, captureGroupAccess, group } = setup();
    await host.open('session');
    api.create.mockClear();
    if (stage === 'relay') ready.mockImplementationOnce(async () => { await host.close('sharedTask'); });
    else captureGroupAccess.mockImplementationOnce(async () => { await host.close('sharedTask'); return group; });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it('does not reopen sharing if the owner closes it during the first state query', async () => {
    const { tool } = setup();
    await host.open('session');
    api.create.mockClear();
    api.list.mockImplementationOnce(async () => {
      await host.close('sharedTask');
      return [];
    });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it('does not reopen a known share that disappeared on the server during preparation', async () => {
    const { tool } = setup();
    await host.open('session');
    api.create.mockClear();
    api.list.mockResolvedValue([]);
    expect(await tool(context, 'state')).toMatchObject({ ok: true, sharedTaskId: null });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it('does not reopen a cold share that closes between its list and detail responses', async () => {
    const { tool } = setup();
    api.get.mockImplementationOnce(async () => { serverDetail = { ...detail(2), status: 'closed' }; return serverDetail; });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_UNAVAILABLE' });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
    expect(await tool(context, 'state')).toMatchObject({ ok: true, sharedTaskId: null });
  });

  it.each(['active', 'empty'])('does not reopen a cold share closed by background refresh during a pending %s list', async (response) => {
    const { tool } = setup();
    api.list.mockImplementationOnce(async () => {
      const stale = serverDetail;
      serverDetail = { ...detail(2), status: 'closed' };
      await host.refresh('sharedTask');
      return response === 'active' ? [stale] : [];
    });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
    expect(await tool(context, 'state')).toMatchObject({ ok: true, sharedTaskId: null });
    api.create.mockImplementationOnce(async () => {
      serverDetail = { ...detail(), sharedTaskId: 'fresh' };
      return { sharedTaskId: 'fresh', revision: 1 };
    });
    api.invite.mockResolvedValueOnce({ sharedTaskId: 'fresh', invitation, invitationLink });
    expect(await tool(context, 'invite')).toMatchObject({ ok: true, sharedTaskId: 'fresh', invitationLink });
    expect(api.create).toHaveBeenCalledOnce();
  });

  it('acquires the native runtime outside the invocation scope and retains the same host', async () => {
    let inScope = false;
    const acquire = vi.fn(() => { expect(inScope).toBe(false); return host; });
    const command = await captureSharedTaskAgentCommand('session', () => {}, {
      ready: async () => { expect(inScope).toBe(false); }, online: () => true, available: () => true, host: acquire,
      runScoped: async (_guard, work) => { inScope = true; try { return await work(); } finally { inScope = false; } },
    });
    await command({ action: 'state', sessionId: 'session' });
    await command({ action: 'state', sessionId: 'session' });
    expect(acquire).toHaveBeenCalledOnce();
  });

  it('denies a guest, a stale instance, and Plan writes; Plan state stays read-only', async () => {
    const { tool, change } = setup();
    change({ accountScoped: false });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    change({ accountScoped: true, current: false });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    change({ current: true, planMode: true });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'PLAN_MODE' });
    expect(await tool(context, 'state')).toMatchObject({ ok: true, sharedTaskId: 'sharedTask' });
    expect(api.create).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it.each(['input', 'permission', 'account', 'instance'])('withholds a late invitation after the %s boundary changes', async (boundary) => {
    const { tool, change } = setup();
    api.invite.mockImplementationOnce(async () => {
      change({ key: boundary + ':changed' });
      return { sharedTaskId: 'sharedTask', invitation, invitationLink };
    });
    const result = await tool(context, 'invite');
    expect(result).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
    expect(JSON.stringify(result)).not.toContain(invitation);
    expect(api.invite).toHaveBeenCalledOnce();
    expect(api.close).not.toHaveBeenCalled();
  });

  it('rechecks group and task action permission before writing', async () => {
    const { tool, group, action } = setup();
    action.mockImplementation(async () => { group.assertCurrent.mockImplementation(() => { throw new Error('revoked'); }); });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false });
    expect(group.refresh).toHaveBeenCalledOnce();
    expect(api.list).not.toHaveBeenCalled();
    expect(api.invite).not.toHaveBeenCalled();
  });

  it('does not return an invitation for a share closed and replaced while its response was pending', async () => {
    const { tool } = setup();
    api.invite.mockImplementationOnce(async () => {
      serverDetail = { ...detail(2), sharedTaskId: 'replacement' };
      return { sharedTaskId: 'sharedTask', invitation, invitationLink };
    });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
    expect(api.invite).toHaveBeenCalledOnce();
    expect(api.create).not.toHaveBeenCalled();
  });

  it('does not treat another owner or host as the current task share', async () => {
    const { tool } = setup();
    api.list.mockResolvedValue([{ ...detail(), ownerAccountId: 'other' }, { ...detail(), hostDeviceId: 'other' }]);
    expect(await tool(context, 'state')).toMatchObject({ ok: true, sharedTaskId: null });
    expect(api.get).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it('never leaks a malformed or mismatched native invitation receipt', async () => {
    const { tool } = setup();
    api.invite.mockResolvedValue({ sharedTaskId: 'other', invitation, invitationLink });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
    api.invite.mockResolvedValue({ sharedTaskId: 'sharedTask', invitation, invitationLink: 'http://unsafe.example.test/shared-task/join#' + invitation });
    expect(await tool(context, 'invite')).toMatchObject({ ok: false, errorCode: 'SHARED_TASK_RESULT_UNKNOWN' });
  });
});

describe('task host sharedTask lifecycle', () => {
  it.each(['get', 'close'] as const)('restores a healthy later share when the first %s fails and retries the failed share', async operation => {
    const other = { ...detail(), sharedTaskId: 'other-share', sessionId: 'other-session' };
    const failure = new Error('first share unavailable');
    records.set('sharedTask', { sharedTaskId: 'sharedTask', sessionId: 'session', terminal: operation === 'close',
      snapshot: operation === 'close' ? null : parseSharedTaskSnapshot(detail()) });
    records.set('other-share', { sharedTaskId: other.sharedTaskId, sessionId: other.sessionId,
      terminal: false, snapshot: parseSharedTaskSnapshot(other) });
    api.list.mockResolvedValue([detail(), other]);
    api.get.mockImplementation(async id => {
      if (id === 'sharedTask' && operation === 'get') throw failure;
      return id === 'sharedTask' ? detail() : other;
    });
    if (operation === 'close') api.close.mockRejectedValueOnce(failure);
    await expect(host.restore()).rejects.toBe(failure);
    expect(canRead()).toBe(false);
    expect(host.capturePeer(sharedTaskGuestPeer('other-share', 'member-a', 'phone-a'))?.isCurrent()).toBe(true);
    expect(await executeSharedTaskAccountCommand({ action: 'owned' }, api, 'owner', {
      hostedIds: () => host.activeSharedTaskIds(),
    })).toMatchObject([{ sharedTaskId: 'sharedTask', local: false }, { sharedTaskId: 'other-share', local: true }]);
    expect(records.get('sharedTask')?.terminal).toBe(operation === 'close');
    api.get.mockImplementation(async id => id === 'sharedTask' ? detail() : other);
    await host.restore();
    expect(canRead()).toBe(operation === 'get');
    expect(host.activeSharedTaskIds()).toContain('other-share');
    if (operation === 'close') expect(api.close.mock.calls).toEqual([['sharedTask'], ['sharedTask']]);
    await expect(executeSharedTaskAccountCommand({ action: 'close', sharedTaskId: 'other-share' }, api, 'owner', {
      hostedIds: () => host.activeSharedTaskIds(), closeHosted: id => host.close(id),
    })).resolves.toEqual({ closed: ['other-share'], failed: [] });
  });

  it.each(['reject', 'resolve'] as const)('stops before the next share when the owner changes during a %s detail response', async outcome => {
    const other = { ...detail(), sharedTaskId: 'other-share', sessionId: 'other-session' };
    api.list.mockResolvedValue([detail(), other]);
    api.get.mockImplementation(async () => {
      current = false;
      if (outcome === 'reject') throw new Error('connection lost');
      return detail();
    });
    await expect(host.restore()).rejects.toThrow('generation changed');
    expect(api.get).toHaveBeenCalledExactlyOnceWith('sharedTask');
    expect(records.size).toBe(0);
  });

  it('keeps a later task terminal when its boundary closes while the first share fails', async () => {
    const other = { ...detail(), sharedTaskId: 'other-share', sessionId: 'other-session' };
    records.set('other-share', { sharedTaskId: other.sharedTaskId, sessionId: other.sessionId,
      terminal: false, snapshot: parseSharedTaskSnapshot(other) });
    api.list.mockResolvedValue([detail(), other]);
    const failure = new Error('first share unavailable');
    api.get.mockImplementation(async () => {
      await host.closeLocallyForBoundary('other-session');
      throw failure;
    });
    await expect(host.restore()).rejects.toBe(failure);
    expect(records.get('other-share')?.terminal).toBe(true);
    expect(api.close).toHaveBeenCalledExactlyOnceWith('other-share');
    expect(api.get).toHaveBeenCalledExactlyOnceWith('sharedTask');
    expect(host.capturePeer(sharedTaskGuestPeer('other-share', 'member-a', 'phone-a'))).toBeNull();
  });

  it('preserves an unavailable share and still reconciles another authority that closed its share', async () => {
    await host.open('session');
    const other = { ...detail(), sharedTaskId: 'other-share', sessionId: 'other-session' };
    records.set('other-share', { sharedTaskId: other.sharedTaskId, sessionId: other.sessionId,
      terminal: false, snapshot: parseSharedTaskSnapshot(other) });
    const partial = Object.assign([], { unavailableSharedTaskIds: ['sharedTask'], authorityIncomplete: true as const });
    api.list.mockResolvedValue(partial);
    await host.restore();
    expect(records.get('sharedTask')?.terminal).toBe(false);
    expect(canRead()).toBe(true);
    expect(records.get('other-share')?.terminal).toBe(true);
    api.list.mockResolvedValue([]);
    await host.restore();
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(canRead()).toBe(false);
  });
  it.each(['cindy-make', 'cindy-make-merge'])('closes an upgraded %s share and removes it from owner and guest directories', async (source) => {
    records.set('sharedTask', { sharedTaskId: 'sharedTask', sessionId: 'session', terminal: false, snapshot: parseSharedTaskSnapshot(detail()) });
    options.readSession = vi.fn(async id => ({ id, title: 'Task', status: 'active', source }));
    api.close.mockImplementation(async () => { serverDetail = { ...detail(2), status: 'closed', guests: [] }; });
    await host.restore();
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(api.close).toHaveBeenCalledExactlyOnceWith('sharedTask');
    expect(api.get).not.toHaveBeenCalled();
    expect(canRead()).toBe(false);
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))).toBeNull();
    await expect(executeSharedTaskAccountCommand({ action: 'owned' }, api, 'owner')).resolves.toEqual([]);
    await expect(executeSharedTaskAccountCommand({ action: 'list' }, api, 'guest-a')).resolves.toEqual([]);
    await expect(api.list()).resolves.toEqual([]);
    await expect(host.open('session')).rejects.toThrow('unavailable');
    expect(api.create).not.toHaveBeenCalled();
  });

  it.each(['cindy-make', 'cindy-make-merge'])('closes an unjournaled legacy %s share without restoring access', async (source) => {
    options.readSession = vi.fn(async id => ({ id, title: 'Task', status: 'active', source }));
    await host.restore();
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(api.close).toHaveBeenCalledExactlyOnceWith('sharedTask');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('revokes only a hidden share offline and retries server closure after restart', async () => {
    await host.open('session');
    const hiddenCapture = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    const otherDetail = { ...detail(), sharedTaskId: 'other-share', sessionId: 'other-session' };
    api.create.mockResolvedValueOnce({ sharedTaskId: 'other-share', revision: 1 });
    api.get.mockResolvedValueOnce(otherDetail);
    await host.open('other-session');
    const otherCapture = host.capturePeer(sharedTaskGuestPeer('other-share', 'member-b', 'phone-b'))!;
    api.list.mockResolvedValue([detail(), otherDetail]);
    api.get.mockImplementation(async sharedTaskId => sharedTaskId === 'other-share' ? otherDetail : detail());
    options.readSession = vi.fn(async id => ({ id, title: 'Task', status: 'active', source: id === 'session' ? 'cindy-make' : 'cc' }));
    await host.restore(false);
    expect(hiddenCapture.isCurrent()).toBe(false);
    expect(otherCapture.isCurrent()).toBe(true);
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(records.get('other-share')?.terminal).toBe(false);
    expect(api.close).not.toHaveBeenCalled();
    api.close.mockRejectedValueOnce(new Error('offline'));
    await expect(host.restore()).rejects.toThrow('offline');
    expect(hiddenCapture.isCurrent()).toBe(false);
    const restarted = new SharedTaskHost(options);
    await restarted.restore();
    expect(api.close.mock.calls).toEqual([['sharedTask'], ['sharedTask']]);
    expect(records.get('other-share')?.terminal).toBe(false);
    expect(restarted.capturePeer(sharedTaskGuestPeer('other-share', 'member-b', 'phone-b'))?.isCurrent()).toBe(true);
    expect(restarted.authorize('sharedTask', { accountId: 'guest-a', deviceId: 'phone-a' }, 'session', 'history.read').allowed).toBe(false);
  });

  it('does not grant an already-shared hidden task through a direct refresh', async () => {
    options.readSession = vi.fn(async id => ({ id, title: 'Task', status: 'active', source: 'cindy-make' }));
    await expect(host.refresh('sharedTask')).rejects.toThrow('unavailable');
    expect(records.size).toBe(0);
    expect(canRead()).toBe(false);
  });

  it('does not close a cold ordinary share offline when local metadata is still absent', async () => {
    records.set('sharedTask', { sharedTaskId: 'sharedTask', sessionId: 'session', terminal: false, snapshot: parseSharedTaskSnapshot(detail()) });
    options.readSession = vi.fn(async () => null);
    await host.restore(false);
    expect(records.get('sharedTask')?.terminal).toBe(false);
    expect(api.close).not.toHaveBeenCalled();
    expect(api.list).not.toHaveBeenCalled();
    expect(options.revoke).not.toHaveBeenCalled();
  });

  it('consumes another instance closure offline and invalidates captured access without touching another share', async () => {
    await host.open('session');
    const old = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    const secondDetail = { ...detail(), sharedTaskId: 'other-share', sessionId: 'other-session' };
    api.create.mockResolvedValueOnce({ sharedTaskId: 'other-share', revision: 1 });
    api.get.mockResolvedValueOnce(secondDetail);
    await host.open('other-session');
    const other = host.capturePeer(sharedTaskGuestPeer('other-share', 'member-b', 'phone-b'))!;
    await options.journal.close(detail());
    vi.mocked(options.revoke).mockClear();
    api.list.mockRejectedValue(new Error('offline'));
    await host.restore(false);
    expect(old.isCurrent()).toBe(false);
    expect(canRead()).toBe(false);
    expect(other.isCurrent()).toBe(true);
    expect(options.revoke).toHaveBeenCalledExactlyOnceWith('sharedTask');
    expect(api.list).not.toHaveBeenCalled();
    await expect(host.restore()).rejects.toThrow('offline');
    expect(old.isCurrent()).toBe(false);
  });
  it.each(['archived', 'deleted'])('closes externally %s tasks even when the writing process never notified runtime', async (status) => {
    await host.open('session');
    const old = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    options.readSession = vi.fn(async (id) => ({ id, title: 'Task', status }));
    await host.restore();
    expect(old.isCurrent()).toBe(false);
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(api.close).toHaveBeenCalledWith('sharedTask');
  });
  it('closes a server-side share for a deleted task that was never restored locally', async () => {
    options.readSession = vi.fn(async () => null);
    await host.restore();
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(api.close).toHaveBeenCalledWith('sharedTask');
    expect(api.get).not.toHaveBeenCalled();
  });
  it('needs server authority only while a share is open or a closure is unconfirmed', async () => {
    serverDetail = { ...detail(), status: 'closed' };
    await host.restore();
    expect(host.needsAuthorityRefresh()).toBe(false);
    records.set('archived', { sharedTaskId: 'archived', sessionId: 'old', terminal: true, snapshot: null });
    await host.restore(false);
    expect(host.needsAuthorityRefresh()).toBe(true);
    await host.restore();
    expect(host.needsAuthorityRefresh()).toBe(false);
    serverDetail = detail();
    await host.open('session');
    expect(host.needsAuthorityRefresh()).toBe(true);
    api.close.mockRejectedValueOnce(new Error('offline'));
    await expect(host.close('sharedTask')).rejects.toThrow('offline');
    expect(host.needsAuthorityRefresh()).toBe(true);
    api.close.mockImplementation(async () => { serverDetail = { ...detail(2), status: 'closed', guests: [] }; });
    await host.restore();
    expect(api.close).toHaveBeenLastCalledWith('sharedTask');
    expect(host.needsAuthorityRefresh()).toBe(false);
  });
  it('does not settle a share created while a list request was in flight', async () => {
    serverDetail = { ...detail(), status: 'closed' };
    await host.restore();
    let finishList!: (items: unknown[]) => void;
    api.list.mockImplementationOnce(() => new Promise(resolve => { finishList = resolve; }));
    const restoring = host.restore();
    await vi.waitFor(() => expect(finishList).toBeTypeOf('function'));
    serverDetail = detail();
    let finishGet!: () => void;
    api.get.mockImplementationOnce(() => new Promise(resolve => { finishGet = () => resolve(serverDetail); }));
    const opening = host.open('session');
    await vi.waitFor(() => expect(finishGet).toBeTypeOf('function'));
    finishList([]); await restoring;
    finishGet(); await opening;
    api.close.mockRejectedValueOnce(new Error('offline'));
    await expect(host.close('sharedTask')).rejects.toThrow('offline');
    expect(host.needsAuthorityRefresh()).toBe(true);
  });
  it('rechecks the server after a create whose response was lost', async () => {
    serverDetail = { ...detail(), status: 'closed' };
    await host.restore();
    api.create.mockRejectedValueOnce(new Error('timeout'));
    await expect(host.open('session')).rejects.toThrow('timeout');
    expect(host.needsAuthorityRefresh()).toBe(true);
    await host.restore();
    expect(host.needsAuthorityRefresh()).toBe(false);
  });
  it('keeps every guest of an open share unaffected by reconnect syncs', async () => {
    await host.open('session');
    const capture = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    vi.mocked(options.revoke).mockClear();
    await host.restore();
    api.list.mockRejectedValueOnce(new Error('offline'));
    await expect(host.restore()).rejects.toThrow('offline');
    expect(options.revoke).not.toHaveBeenCalled();
    expect(canRead('a')).toBe(true);
    expect(canRead('b')).toBe(true);
    expect(capture.isCurrent()).toBe(true);
  });
  it('allows first sharing after an unshared task is archived and restored', async () => {
    await host.closeLocallyForBoundary('session');
    options.readSession = vi.fn(async (id) => ({ id, title: 'Task', status: 'archived' }));
    await expect(host.open('session')).rejects.toThrow('unavailable');
    expect(api.create).not.toHaveBeenCalled();
    options.readSession = vi.fn(async (id) => ({ id, title: 'Task', status: 'active' }));
    await expect(host.open('session')).resolves.toBe('sharedTask');
    expect(canRead()).toBe(true);
  });

  it('forwards session.source to api.create when present on the local session', async () => {
    options.readSession = vi.fn(async (id) => ({ id, title: 'Task', status: 'active', source: 'desktop' }));
    await host.open('session');
    expect(api.create).toHaveBeenCalledWith(
      'session',
      'Task',
      expect.any(Function),
      { sessionSource: 'desktop' },
    );
  });

  it('waits for archive durability and server closure before creating a fresh share', async () => {
    await host.open('session');
    const oldCapture = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    let finishRefresh!: (value: SharedTaskDetail) => void;
    api.get.mockImplementationOnce(() => new Promise<SharedTaskDetail>((resolve) => { finishRefresh = resolve; }));
    const refresh = host.refresh('sharedTask');
    const staleRejected = expect(refresh).rejects.toThrow('closed');
    await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));
    const persist = options.journal.close;
    let finishWrite!: () => void;
    options.journal.close = vi.fn(async (identity) => {
      await new Promise<void>((resolve) => { finishWrite = resolve; });
      await persist(identity);
    });
    const archive = host.closeLocallyForBoundary('session');
    await vi.waitFor(() => expect(finishWrite).toBeTypeOf('function'));
    const reopen = host.open('session');
    await Promise.resolve();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.close).not.toHaveBeenCalled();
    api.close.mockImplementation(async () => {
      expect(records.get('sharedTask')?.terminal).toBe(true);
      serverDetail = { ...detail(), sharedTaskId: 'fresh-sharedTask' };
    });
    api.create.mockImplementation(async () => {
      expect(api.close).toHaveBeenCalledWith('sharedTask');
      return { sharedTaskId: 'fresh-sharedTask', revision: 1 };
    });
    finishWrite();
    await archive;
    await expect(reopen).resolves.toBe('fresh-sharedTask');
    finishRefresh(detail(2));
    await staleRejected;
    expect(oldCapture.isCurrent()).toBe(false);
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(records.get('fresh-sharedTask')?.terminal).toBe(false);
    expect(host.capturePeer(sharedTaskGuestPeer('fresh-sharedTask', 'member-a', 'phone-a'))?.isCurrent()).toBe(true);
  });

  it('keeps an old open fenced when the restored task is already sharing again', async () => {
    let release!: () => void;
    vi.mocked(options.readSession).mockImplementationOnce(async (id) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { id, title: 'Task', status: 'active' };
    });
    const oldOpen = host.open('session');
    const rejected = expect(oldOpen).rejects.toThrow('closed');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await host.closeLocallyForBoundary('session');
    await expect(host.open('session')).resolves.toBe('sharedTask');
    release();
    await rejected;
    expect(api.create).toHaveBeenCalledOnce();
  });

  it('preserves an unfinished archive fence across same-profile host replacement', async () => {
    options.creationState = { pending: new Map(), identities: new Map() };
    host = new SharedTaskHost(options);
    await host.open('session');
    const persist = options.journal.close;
    let release!: () => void;
    options.journal.close = vi.fn(async (identity) => {
      await new Promise<void>((resolve) => { release = resolve; });
      await persist(identity);
    });
    const archive = host.closeLocallyForBoundary('session');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const disposing = host.dispose();
    host = new SharedTaskHost(options);
    const opening = host.open('session');
    await Promise.resolve();
    expect(api.create).toHaveBeenCalledOnce();
    api.create.mockResolvedValue({ sharedTaskId: 'fresh', revision: 1 });
    serverDetail = { ...detail(), sharedTaskId: 'fresh' };
    release();
    await archive;
    await disposing;
    await expect(opening).resolves.toBe('fresh');
    expect(records.get('fresh')?.terminal).toBe(false);
  });

  it('retries inherited terminal server closures before re-sharing, without reusing old invitations', async () => {
    await host.open('session');
    await host.closeLocallyForBoundary('session');
    await host.dispose();
    host = new SharedTaskHost(options);
    api.close.mockRejectedValueOnce(new Error('offline'));
    await expect(host.open('session')).rejects.toThrow('offline');
    expect(api.create).toHaveBeenCalledOnce();
    api.create.mockResolvedValue({ sharedTaskId: 'fresh', revision: 1 });
    serverDetail = { ...detail(), sharedTaskId: 'fresh' };
    await expect(host.open('session')).resolves.toBe('fresh');
    expect(api.close).toHaveBeenCalledTimes(2);
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))).toBeNull();
  });

  it.each([undefined, 'session'])('drains creates from a retired same-profile host at boundary (%s)', async (sessionId) => {
    let reply!: (value: unknown) => void;
    const request = vi.fn(() => new Promise<unknown>((resolve) => { reply = resolve; }));
    options.creationState = { pending: new Map(), identities: new Map() };
    options.api = createSharedTaskApi({ request, captureScope: () => ({ isCurrent: () => current }) });
    host = new SharedTaskHost(options);
    const opening = host.open('session');
    const rejected = expect(opening).rejects.toThrow('account or region changed');
    await vi.waitFor(() => expect(reply).toBeTypeOf('function'));
    current = false;
    await host.dispose();
    const replacement = new SharedTaskHost({ ...options, isCurrent: () => true });
    let finished = false;
    const closing = replacement.closeLocallyForBoundary(sessionId).then((ids) => { finished = true; return ids; });
    await Promise.resolve();
    expect(finished).toBe(false);
    reply({ sharedTaskId: 'late-sharedTask', revision: 1 });
    expect(await closing).toEqual(['late-sharedTask']);
    await rejected;
    expect(records.get('late-sharedTask')?.terminal).toBe(true);
    expect(replacement.capturePeer(sharedTaskGuestPeer('late-shared-task', 'member-a', 'phone-a'))).toBeNull();
  });
  it.each([undefined, 'session'])('drains a late committed create before releasing the outgoing profile (%s)', async (sessionId) => {
    let reply!: (value: unknown) => void;
    const request = vi.fn(() => new Promise<unknown>((resolve) => { reply = resolve; }));
    options.api = createSharedTaskApi({ request, captureScope: () => ({ isCurrent: () => current }) });
    const opening = host.open('session');
    const rejected = expect(opening).rejects.toThrow(sessionId ? 'Shared task was closed' : 'account or region changed');
    await vi.waitFor(() => expect(reply).toBeTypeOf('function'));
    if (!sessionId) current = false;
    let databaseReleased = false;
    const persist = options.journal.close;
    options.journal.close = vi.fn(async (identity) => {
      expect(databaseReleased).toBe(false);
      await persist(identity);
    });
    const boundary = host.closeLocallyForBoundary(sessionId).then((ids) => { databaseReleased = true; return ids; });
    await Promise.resolve();
    expect(databaseReleased).toBe(false);
    reply({ sharedTaskId: 'late-sharedTask', revision: 1 });
    expect(await boundary).toEqual(['late-sharedTask']);
    await rejected;
    expect(records.get('late-sharedTask')?.terminal).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    current = true;
    options.api = api;
    api.list.mockResolvedValue([{ ...detail(), sharedTaskId: 'late-sharedTask' }]);
    await new SharedTaskHost(options).restore();
    expect(api.close).toHaveBeenCalledWith('late-sharedTask');
  });
  it('retains a committed identity while the initial authority fetch is pending', async () => {
    let finish!: () => void;
    api.get.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return detail();
    });
    const opening = host.open('session');
    const rejected = expect(opening).rejects.toThrow('generation');
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    current = false;
    expect(await host.closeLocallyForBoundary()).toEqual(['sharedTask']);
    expect(records.get('sharedTask')?.terminal).toBe(true);
    finish();
    await rejected;
  });
  it('does not grant an in-flight restore after the task boundary begins', async () => {
    let release!: () => void;
    options.readSession = vi.fn(async (id) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { id, title: 'Task', status: 'active' };
    });
    const refreshing = host.refresh('sharedTask');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await host.closeLocallyForBoundary('session');
    release();
    await expect(refreshing).rejects.toThrow('closed');
    expect(canRead()).toBe(false);
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))).toBeNull();
  });
  it('durably closes the outgoing profile after its network generation is fenced', async () => {
    await host.open('session');
    current = false;
    await host.dispose();
    await host.closeLocallyForBoundary();
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(api.close).not.toHaveBeenCalled();
    current = true;
    const restored = new SharedTaskHost(options);
    await restored.restore();
    expect(api.close).toHaveBeenCalledWith('sharedTask');
    expect(restored.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))).toBeNull();
  });

  it('retries failed revocation but never repeats an acknowledged revocation on the same entry', async () => {
    await host.open('session');
    const revoke = vi.fn(() => {}).mockImplementationOnce(() => { throw new Error('revoke failed'); });
    options.revoke = revoke;
    await expect(host.closeLocallyForBoundary('session')).rejects.toThrow('revoke failed');
    expect(canRead()).toBe(false);
    await expect(host.open('session')).rejects.toThrow('revoke failed');
    expect(api.create).toHaveBeenCalledTimes(1);
    await host.closeLocallyForBoundary('session');
    expect(revoke).toHaveBeenCalledTimes(2);
    await host.closeLocallyForBoundary('session');
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(records.get('sharedTask')?.terminal).toBe(true);
  });

  it('a disk retry persists the terminal receipt without a second successful revocation', async () => {
    await host.open('session');
    const persist = options.journal.close;
    const revoke = vi.fn();
    options.revoke = revoke;
    options.journal.close = vi.fn().mockRejectedValueOnce(new Error('disk failed')).mockImplementation(persist);
    await expect(host.closeLocallyForBoundary('session')).rejects.toThrow('disk failed');
    await expect(host.open('session')).rejects.toThrow('disk failed');
    expect(api.create).toHaveBeenCalledTimes(1);
    await host.closeLocallyForBoundary('session');
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(canRead()).toBe(false);
  });

  it('waits for both closes and preserves the late failure for the first caller', async () => {
    await host.open('session');
    const persist = options.journal.close;
    const pending = Promise.withResolvers<void>();
    const firstWrite = Promise.withResolvers<void>();
    const secondWrite = Promise.withResolvers<void>();
    let writes = 0;
    options.journal.close = async identity => {
      if (++writes === 1) {
        firstWrite.resolve();
        return pending.promise;
      }
      await persist(identity);
      secondWrite.resolve();
    };
    const first = expect(host.closeLocallyForBoundary('session')).rejects.toThrow('late disk failure');
    await firstWrite.promise;
    let released = false;
    const second = host.closeLocallyForBoundary('session').finally(() => { released = true; });
    await secondWrite.promise;
    expect(released).toBe(false);
    expect(canRead()).toBe(false);
    pending.reject(new Error('late disk failure'));
    await first;
    await expect(second).resolves.toEqual(['sharedTask']);
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(options.revoke).toHaveBeenCalledTimes(1);
  });

  it('does not let a successor bypass a pending or failed closure from its predecessor', async () => {
    options.creationState = { pending: new Map(), identities: new Map() };
    host = new SharedTaskHost(options);
    await host.open('session');
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    options.journal.close = vi.fn().mockImplementationOnce(() => {
      entered.resolve();
      return pending.promise;
    }).mockImplementation(options.journal.close);
    const first = expect(host.closeLocallyForBoundary('session')).rejects.toThrow('prior disk failed');
    await entered.promise;
    const successor = new SharedTaskHost(options);
    const overlapping = expect(successor.closeLocallyForBoundary('session')).rejects.toThrow('prior disk failed');
    pending.reject(new Error('prior disk failed'));
    await Promise.all([first, overlapping]);
    await expect(successor.closeLocallyForBoundary('session')).rejects.toThrow('prior disk failed');
    await expect(successor.open('session')).rejects.toThrow('prior disk failed');
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  describe('account closure after a session journal failure', () => {
    beforeEach(async () => {
      options.creationState = { pending: new Map(), identities: new Map() };
      host = new SharedTaskHost(options);
      api.create.mockImplementation(async (sessionId: string) => ({ sharedTaskId: 'share-' + sessionId, revision: 1 }));
      api.get.mockImplementation(async (id: string) => ({
        ...detail(), sharedTaskId: id, sessionId: id.slice('share-'.length),
      }));
      await host.open('S1');
      await host.open('S2');
    });

    async function failFirstClose() {
      const persist = options.journal.close;
      options.journal.close = vi.fn().mockRejectedValueOnce(new Error('S1 disk failed')).mockImplementation(persist);
      await expect(host.closeLocallyForBoundary('S1')).rejects.toThrow('S1 disk failed');
    }

    it('retries the failed receipt and durably closes both tasks', async () => {
      await failFirstClose();
      await expect(host.closeLocallyForBoundary()).resolves.toEqual(['share-S1', 'share-S2']);
      expect(records.get('share-S1')?.terminal).toBe(true);
      expect(records.get('share-S2')?.terminal).toBe(true);
      await expect(host.dispose()).resolves.toBeUndefined();
      await expect(host.closeLocallyForBoundary()).resolves.toEqual(['share-S1', 'share-S2']);
    });

    it.each([false, true])('waits for the active close and respects a new error (%s)', async (fails) => {
      await failFirstClose();
      const persist = options.journal.close;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      options.journal.close = vi.fn().mockImplementationOnce(async (identity) => {
        entered.resolve();
        await release.promise;
        await persist(identity);
      }).mockImplementation(persist);
      const second = host.closeLocallyForBoundary('S2');
      const lateError = new Error('S2 disk failed');
      const secondResult = second.then(() => undefined, (error: unknown) => error);
      await entered.promise;
      const settled = vi.fn();
      const result = host.closeLocallyForBoundary().then(settled, settled);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const wasWaiting = settled.mock.calls.length === 0;
      if (fails) release.reject(lateError);
      else release.resolve();
      await result;
      expect(wasWaiting).toBe(true);
      if (fails) {
        expect(await secondResult).toBe(lateError);
        expect(settled).toHaveBeenCalledWith(lateError);
        expect(records.get('share-S2')?.terminal).toBe(false);
      } else {
        expect(await secondResult).toBeUndefined();
        expect(settled).toHaveBeenCalledWith(['share-S1', 'share-S2']);
        expect(records.get('share-S2')?.terminal).toBe(true);
      }
    });

    it('keeps a failed receipt as a barrier for opens and for a successor', async () => {
      await failFirstClose();
      await expect(host.open('S1')).rejects.toThrow('S1 disk failed');
      const successor = new SharedTaskHost(options);
      await expect(successor.open('S1')).rejects.toThrow('S1 disk failed');
      await expect(successor.closeLocallyForBoundary('S1')).rejects.toThrow('S1 disk failed');
      await expect(successor.closeLocallyForBoundary()).rejects.toThrow('S1 disk failed');
      expect(api.create).toHaveBeenCalledTimes(2);
    });

    it('clears the resolved failure from shared creationState for a same-scope successor', async () => {
      await failFirstClose();
      await expect(host.closeLocallyForBoundary()).resolves.toEqual(['share-S1', 'share-S2']);
      expect(records.get('share-S1')?.terminal).toBe(true);
      expect(records.get('share-S2')?.terminal).toBe(true);
      expect(options.creationState?.taskClosures?.size).toBe(0);
      await expect(host.dispose(true)).resolves.toBeUndefined();
      const successor = new SharedTaskHost(options);
      await expect(successor.closeLocallyForBoundary()).resolves.toEqual(['share-S1', 'share-S2']);
    });

    it('retains the shared failure for a successor when account retry also fails or is replaced by a newer failure', async () => {
      await failFirstClose();
      const persist = options.journal.close;
      options.journal.close = vi.fn().mockRejectedValueOnce(new Error('S1 retry failed')).mockImplementation(persist);
      await expect(host.closeLocallyForBoundary()).rejects.toThrow('S1 retry failed');
      expect(options.creationState?.taskClosures?.size).toBe(1);
      const blockedSuccessor = new SharedTaskHost(options);
      await expect(blockedSuccessor.closeLocallyForBoundary()).rejects.toThrow('S1 disk failed');

      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let callIndex = 0;
      options.journal.close = vi.fn(async (identity) => {
        callIndex += 1;
        if (callIndex === 1) {
          entered.resolve();
          await release.promise;
          await persist(identity);
          return;
        }
        if (identity.sessionId === 'S1') throw new Error('S1 replacement failed');
        await persist(identity);
      });
      const accountClose = host.closeLocallyForBoundary();
      await entered.promise;
      const replacement = host.closeLocallyForBoundary('S1').then(() => undefined, (error: unknown) => error);
      await expect(replacement).resolves.toMatchObject({ message: 'S1 replacement failed' });
      release.resolve();
      await expect(accountClose).resolves.toEqual(['share-S1', 'share-S2']);
      expect(options.creationState?.taskClosures?.size).toBe(1);
      const successorAfterReplacement = new SharedTaskHost(options);
      await expect(successorAfterReplacement.closeLocallyForBoundary()).rejects.toThrow('S1 replacement failed');
    });
  });

  it('closes only the archived task and propagates a journal failure', async () => {
    await host.open('session');
    await host.closeLocallyForBoundary('another-task');
    expect(canRead()).toBe(true);
    options.journal.close = vi.fn(async () => { throw new Error('disk failed'); });
    await expect(host.closeLocallyForBoundary('session')).rejects.toThrow('disk failed');
    expect(canRead()).toBe(false);
    await expect(host.dispose()).rejects.toThrow('disk failed');
  });
  it('keeps both guests revoked and retries closure after disk failure and relay disposal', async () => {
    await host.open('session');
    const a = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    const b = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-b', 'phone-b'))!;
    const persist = options.journal.close;
    options.journal.close = vi.fn().mockRejectedValueOnce(new Error('disk failed')).mockImplementation(persist);
    await expect(host.closeLocallyForBoundary()).rejects.toThrow('disk failed');
    expect(a.isCurrent()).toBe(false);
    expect(b.isCurrent()).toBe(false);
    expect(canRead('a')).toBe(false);
    expect(canRead('b')).toBe(false);
    await expect(host.dispose()).rejects.toThrow('disk failed');
    await expect(host.closeLocallyForBoundary()).resolves.toEqual(['sharedTask']);
    expect(records.get('sharedTask')?.terminal).toBe(true);
    await expect(host.dispose()).resolves.toBeUndefined();
    expect(a.isCurrent()).toBe(false);
    expect(b.isCurrent()).toBe(false);
  });
  it('invalidates old captures without revoking existing devices when a member adds a device', async () => {
    await host.open('session');
    expect(host.capturePeer(sharedTaskHostPeer('sharedTask', 'desktop'))).toBeNull();
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-b'))).toBeNull();
    const a = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    const b = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-b', 'phone-b'))!;
    expect(a.author.accountId).toBe('guest-a');
    expect(a.isCurrent()).toBe(true);
    serverDetail = { ...detail(2), guests: detail().guests.map((member) => member.memberId === 'member-a' ? { ...member, version: 2, deviceIds: [...member.deviceIds, 'second-phone'] } : member) };
    await host.refresh('sharedTask');
    expect(a.isCurrent()).toBe(false);
    expect(b.isCurrent()).toBe(true);
    expect(options.revoke).not.toHaveBeenCalled();
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))?.isCurrent()).toBe(true);
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'second-phone'))?.isCurrent()).toBe(true);
    await host.dispose();
    expect(b.isCurrent()).toBe(false);
  });
  it('opens an existing task and requires a server snapshot before granting access', async () => {
    expect(canRead()).toBe(false);
    expect(await host.open('session')).toBe('sharedTask');
    expect(api.create).toHaveBeenCalledWith('session', 'Task', expect.any(Function));
    expect(canRead()).toBe(true);
    expect(records.get('sharedTask')?.snapshot?.revision).toBe(1);
  });
  it('does not authorize from a persisted snapshot while offline', async () => {
    await options.journal.recordAuthority(detail());
    api.list.mockRejectedValue(new Error('offline'));
    await expect(host.restore()).rejects.toThrow('offline');
    expect(canRead()).toBe(false);
  });
  it('restores members without a new join request after the host restarts', async () => {
    await host.open('session');
    await host.dispose();
    host = new SharedTaskHost(options);
    expect(canRead()).toBe(false);
    await host.restore();
    expect(canRead()).toBe(true);
    expect(api.join).not.toHaveBeenCalled();
  });
  it('rejects another host or a different task returned for the create result', async () => {
    serverDetail = { ...detail(), hostDeviceId: 'other-desktop' };
    await expect(host.open('session')).rejects.toThrow('not hosted');
    serverDetail = { ...detail(), sessionId: 'other-session' };
    await expect(host.open('session')).rejects.toThrow('does not match');
    expect(records.size).toBe(0);
    expect(canRead()).toBe(false);
  });
  it('drops late replies after logout or host disposal', async () => {
    api.get.mockImplementation(async () => { current = false; return detail(); });
    await expect(host.open('session')).rejects.toThrow('generation');
    expect(records.size).toBe(0);
    expect(canRead()).toBe(false);
  });
  it('denies a removed member immediately while other peers continue working', async () => {
    await host.open('session');
    let finish!: () => void;
    api.remove.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const removing = host.remove('sharedTask', 'member-a');
    expect(canRead()).toBe(false);
    expect(canRead('b')).toBe(true);
    expect(options.revoke).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(api.remove).toHaveBeenCalled());
    serverDetail = { ...detail(2), guests: [detail().guests[1]] };
    finish();
    await removing;
    expect(options.revoke).toHaveBeenCalledExactlyOnceWith('sharedTask', 'member-a');
    expect(canRead()).toBe(false);
    expect(canRead('b')).toBe(true);
  });
  it('completes removal through the shared command when the guest already left', async () => {
    await host.open('session');
    const oldPeer = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    api.remove.mockImplementation(async () => {
      serverDetail = { ...detail(2), guests: [detail().guests[1]] };
      throw createIpcError('NOT_FOUND', 'Member no longer joined');
    });
    await expect(executeSharedTaskHostCommand(
      { action: 'remove', sharedTaskId: 'sharedTask', memberId: 'member-a' },
      { available: () => true, host: () => host },
    )).resolves.toEqual({ ok: true });
    expect(host.detail('sharedTask')?.status).toBe('active');
    expect(host.detail('sharedTask')?.guests.map((guest) => guest.memberId)).toEqual(['member-b']);
    expect(oldPeer.isCurrent()).toBe(false);
    expect(canRead()).toBe(false);
    expect(canRead('b')).toBe(true);
    expect(options.revoke).toHaveBeenCalledExactlyOnceWith('sharedTask', 'member-a');
    expect(api.close).not.toHaveBeenCalled();
  });
  it.each(['still-joined', 'closed', 'refresh-failed', 'account-changed'])(
    'does not treat NOT_FOUND as removal success when %s', async (outcome) => {
      await host.open('session');
      api.remove.mockRejectedValue(createIpcError('NOT_FOUND', 'Missing'));
      if (outcome === 'closed') serverDetail = { ...detail(2), status: 'closed', guests: [] };
      if (outcome === 'refresh-failed') api.get.mockRejectedValueOnce(new Error('offline'));
      if (outcome === 'account-changed') api.get.mockImplementationOnce(async () => {
        current = false; return { ...detail(2), guests: [] };
      });
      await expect(host.remove('sharedTask', 'member-a')).rejects.toThrow();
      if (outcome === 'refresh-failed') {
        expect(canRead()).toBe(false);
        expect(canRead('b')).toBe(true);
      }
    },
  );
  it.each(['PERMISSION_DENIED', 'DEVICE_LINK_NOT_CONNECTED'] as const)(
    'preserves %s even if the refreshed member has left', async (code) => {
      await host.open('session');
      const error = createIpcError(code, 'Request failed');
      api.remove.mockRejectedValue(error);
      serverDetail = { ...detail(2), guests: [detail().guests[1]] };
      await expect(host.remove('sharedTask', 'member-a')).rejects.toBe(error);
      expect(canRead('b')).toBe(true);
    },
  );
  it('retains a removal fence on network failure and recovers it only by reconciliation', async () => {
    await host.open('session');
    api.remove.mockRejectedValue(new Error('offline'));
    api.get.mockRejectedValueOnce(new Error('offline'));
    await expect(host.remove('sharedTask', 'member-a')).rejects.toThrow('offline');
    expect(canRead()).toBe(false);
    expect(canRead('b')).toBe(true);
    await host.refresh('sharedTask');
    expect(canRead()).toBe(true);
    expect(options.revoke).not.toHaveBeenCalled();
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))?.isCurrent()).toBe(true);
  });
  it('closes locally before awaiting the server and retries durable closure after restart', async () => {
    await host.open('session');
    api.close.mockRejectedValueOnce(new Error('offline'));
    const closing = host.close('sharedTask');
    expect(canRead()).toBe(false);
    expect(host.detail('sharedTask')?.status).toBe('closed');
    await expect(closing).rejects.toThrow('offline');
    await host.dispose();
    host = new SharedTaskHost(options);
    api.close.mockResolvedValue({ sharedTaskId: 'sharedTask', status: 'closed' });
    await host.restore();
    expect(api.close).toHaveBeenCalledTimes(2);
    expect(canRead()).toBe(false);
  });
  it('observes sharedTasks closed on another owner device without reviving cached members', async () => {
    await host.open('session');
    serverDetail = { ...detail(2), status: 'closed' };
    await host.restore();
    expect(canRead()).toBe(false);
    expect(records.get('sharedTask')?.terminal).toBe(true);
  });
  it.each(['dispose', 'account-switch'] as const)('persists closure despite a pending refresh and %s', async (boundary) => {
    await host.open('session');
    let finish!: (value: SharedTaskDetail) => void;
    api.get.mockImplementationOnce(() => new Promise<SharedTaskDetail>((resolve) => { finish = resolve; }));
    const refresh = host.refresh('sharedTask');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const refreshFailed = expect(refresh).rejects.toThrow('generation');
    const closing = host.close('sharedTask');
    const closeFailed = expect(closing).rejects.toThrow('generation');
    if (boundary === 'account-switch') current = false;
    else await host.dispose();
    expect(records.get('sharedTask')?.terminal).toBe(true);
    finish(detail(2));
    await refreshFailed;
    await closeFailed;
    expect(api.close).not.toHaveBeenCalled();
    current = true;
    host = new SharedTaskHost(options);
    await host.restore();
    expect(canRead()).toBe(false);
    expect(api.close).toHaveBeenCalledOnce();
  });
  it('waits for the bound journal on dispose without waiting for network requests', async () => {
    await host.open('session');
    const persist = options.journal.close;
    let finishWrite!: () => void;
    options.journal.close = vi.fn((identity) => new Promise<void>((resolve) => {
      finishWrite = () => { void persist(identity).then(resolve); };
    }));
    const closing = host.close('sharedTask');
    const closeFailed = expect(closing).rejects.toThrow('generation');
    let disposed = false;
    const disposing = Promise.resolve(host.dispose()).then(() => { disposed = true; });
    await Promise.resolve();
    expect(disposed).toBe(false);
    expect(canRead()).toBe(false);
    finishWrite();
    await disposing;
    await closeFailed;
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(api.close).not.toHaveBeenCalled();
  });
  it('surfaces journal failure during close and disposal instead of claiming durability', async () => {
    await host.open('session');
    options.journal.close = vi.fn().mockRejectedValue(new Error('disk unavailable'));
    await expect(host.close('sharedTask')).rejects.toThrow('disk unavailable');
    expect(canRead()).toBe(false);
    expect(api.close).not.toHaveBeenCalled();
    await expect(Promise.resolve(host.dispose())).rejects.toThrow('disk unavailable');
  });
  it('does not let late refresh revive an explicitly closed sharedTask', async () => {
    await host.open('session');
    let finish!: (value: SharedTaskDetail) => void;
    api.get.mockImplementationOnce(() => new Promise<SharedTaskDetail>((resolve) => { finish = resolve; }));
    const refresh = host.refresh('sharedTask');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const close = host.close('sharedTask');
    finish(detail(2));
    await expect(refresh).rejects.toThrow('closed');
    await close;
    expect(canRead()).toBe(false);
    expect(records.get('sharedTask')?.terminal).toBe(true);
  });
  it('keeps a live sharedTask usable when a background server refresh fails', async () => {
    await host.open('session');
    api.get.mockRejectedValueOnce(new Error('offline'));
    await expect(host.refresh('sharedTask')).rejects.toThrow('offline');
    expect(canRead()).toBe(true);
  });
  it('closes an unaccepted local share using journal identity even when restore never admitted it', async () => {
    await options.journal.recordAuthority(detail(3));
    api.get.mockRejectedValue(new Error('Conflicting sharedTask revision'));
    await expect(host.restore()).rejects.toThrow('Conflicting sharedTask revision');
    expect(host.activeSharedTaskIds()).toEqual([]);
    await host.close('sharedTask');
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(options.revoke).toHaveBeenCalledWith('sharedTask');
    expect(options.changed).toHaveBeenCalledWith('sharedTask');
    expect(api.close).toHaveBeenCalledExactlyOnceWith('sharedTask');
  });
  it('closes an unaccepted local share resolved from server list even without a prior journal entry', async () => {
    await host.close('sharedTask');
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(options.revoke).toHaveBeenCalledWith('sharedTask');
    expect(api.close).toHaveBeenCalledExactlyOnceWith('sharedTask');
  });
  it('still refuses to close a share hosted on another device', async () => {
    api.list.mockResolvedValue([{ ...detail(1), hostDeviceId: 'other-desktop' }]);
    await expect(host.close('sharedTask')).rejects.toThrow('SharedTask is not hosted here');
    expect(api.close).not.toHaveBeenCalled();
  });
  it('revokes captured guest access when refresh accepts the share while unaccepted close is resolving identity', async () => {
    let resolveList!: (items: SharedTaskDetail[]) => void;
    api.list.mockImplementationOnce(() => new Promise<SharedTaskDetail[]>((resolve) => { resolveList = resolve; }));
    const closing = host.close('sharedTask');
    await vi.waitFor(() => expect(resolveList).toBeDefined());
    await host.refresh('sharedTask');
    const captured = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'));
    expect(captured?.isCurrent()).toBe(true);
    expect(captured?.authorize('input.send')).toBe(true);
    resolveList([detail(1)]);
    await closing;
    expect(captured?.isCurrent()).toBe(false);
    expect(captured?.authorize('input.send')).toBe(false);
    expect(host.detail('sharedTask')?.status).toBe('closed');
    expect(records.get('sharedTask')?.terminal).toBe(true);
    expect(api.close).toHaveBeenCalledExactlyOnceWith('sharedTask');
  });
  it('accepts same-version additive guest devices without revoking existing captures and revokes on version-bumped removal', async () => {
    await host.open('session');
    const a = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))!;
    const b = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-b', 'phone-b'))!;
    serverDetail = {
      ...detail(2),
      guests: detail().guests.map((member) => member.memberId === 'member-a'
        ? { ...member, deviceIds: [...member.deviceIds, 'second-phone'] } : member),
    };
    await host.refresh('sharedTask');
    expect(a.isCurrent()).toBe(true);
    expect(b.isCurrent()).toBe(true);
    expect(options.revoke).not.toHaveBeenCalled();
    expect(records.get('sharedTask')?.snapshot?.revision).toBe(2);
    const second = host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'second-phone'))!;
    expect(second.isCurrent()).toBe(true);
    expect(host.peerStatus(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))).toBe('available');
    expect(host.peerStatus(sharedTaskGuestPeer('sharedTask', 'member-a', 'second-phone'))).toBe('available');

    serverDetail = {
      ...detail(3),
      guests: detail().guests.map((member) => member.memberId === 'member-a'
        ? { ...member, version: 2, deviceIds: ['second-phone'] } : member),
    };
    await host.refresh('sharedTask');
    expect(options.revoke).toHaveBeenCalledWith('sharedTask', 'member-a');
    expect(a.isCurrent()).toBe(false);
    expect(second.isCurrent()).toBe(false);
    expect(b.isCurrent()).toBe(true);
    expect(host.peerStatus(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))).toBe('revoked');
    expect(host.peerStatus(sharedTaskGuestPeer('sharedTask', 'member-a', 'second-phone'))).toBe('available');
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'second-phone'))?.isCurrent()).toBe(true);
  });
  it('rejects same-version guest device removal or replacement without mutating persisted authority', async () => {
    await host.open('session');
    serverDetail = {
      ...detail(2),
      guests: detail().guests.map((member) => member.memberId === 'member-a'
        ? { ...member, deviceIds: ['phone-a', 'second-phone'] } : member),
    };
    await host.refresh('sharedTask');
    serverDetail = {
      ...detail(3),
      guests: detail().guests.map((member) => member.memberId === 'member-a'
        ? { ...member, deviceIds: ['phone-a'] } : member),
    };
    await expect(host.refresh('sharedTask')).rejects.toThrow('Invalid sharedTask member revision');
    serverDetail = {
      ...detail(3),
      guests: detail().guests.map((member) => member.memberId === 'member-a'
        ? { ...member, deviceIds: ['phone-a', 'third-phone'] } : member),
    };
    await expect(host.refresh('sharedTask')).rejects.toThrow('Invalid sharedTask member revision');
    expect(records.get('sharedTask')?.snapshot?.revision).toBe(2);
    expect(host.detail('sharedTask')?.revision).toBe(2);
    expect(host.peerStatus(sharedTaskGuestPeer('sharedTask', 'member-a', 'second-phone'))).toBe('available');
  });
  it('heals a persisted single-device snapshot when restoring a same-version multi-device task after restart', async () => {
    await options.journal.recordAuthority(detail(1));
    serverDetail = {
      ...detail(2),
      guests: detail().guests.map((member) => member.memberId === 'member-a'
        ? { ...member, deviceIds: ['phone-a', 'second-phone'] } : member),
    };
    host = new SharedTaskHost(options);
    await host.restore();
    expect(records.get('sharedTask')?.snapshot?.revision).toBe(2);
    expect(host.detail('sharedTask')?.revision).toBe(2);
    expect(host.activeSharedTaskIds()).toEqual(['sharedTask']);
    expect(options.revoke).not.toHaveBeenCalled();
    expect(host.authorize('sharedTask', { accountId: 'guest-a', deviceId: 'phone-a' }, 'session', 'history.read').allowed).toBe(true);
    expect(host.authorize('sharedTask', { accountId: 'guest-a', deviceId: 'second-phone' }, 'session', 'history.read').allowed).toBe(true);
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'phone-a'))?.isCurrent()).toBe(true);
    expect(host.capturePeer(sharedTaskGuestPeer('sharedTask', 'member-a', 'second-phone'))?.isCurrent()).toBe(true);
  });
});
