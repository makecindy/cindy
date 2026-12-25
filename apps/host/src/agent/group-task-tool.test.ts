import assert from 'node:assert/strict';
import test from 'node:test';
import { admitTaskAction, type TaskActionScope } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import type { SessionHandoffSendParams } from '../../../desktop/src/main/maker-ipc/sessionHandoffCore.ts';
import { createHostGroupTaskTool } from './group-task-tool.ts';

function fixture(options?: { sendOk?: boolean }) {
  const sent: SessionHandoffSendParams[] = [];
  const returned: Array<[string, string, string | null | undefined]> = [];
  const handoff = {
    send: async (params: SessionHandoffSendParams) => {
      sent.push(params);
      if (options?.sendOk === false) return { ok: false as const, errorCode: 'NOT_FOUND', message: 'gone' };
      return { ok: true as const, agentKind: 'codex', wakeKind: 'already-active', targetTitle: 'Opener', targetLastUserSendAt: null };
    },
  };
  const tool = createHostGroupTaskTool({
    activeInput: () => undefined,
    provenance: () => ({ clientId: 'child-turn-1' }) as never,
    isTaskCardOpener: (sender, target) => sender === 'child' && target === 'opener',
    noteTaskReturn: (taskId, openerTaskId, inputClientId) => { returned.push([taskId, openerTaskId, inputClientId]); },
    handoff: () => handoff as never,
    authority: { deny: () => new Error('denied') } as never,
    deviceId: () => 'host',
    readSource: async () => ({ title: 'Child task' }),
  });
  const reply = async (dispatchReceipt?: TaskActionScope['dispatchReceipt']) => {
    const scope: TaskActionScope = {
      key: 'child-input', ownerInput: false, delegated: !!dispatchReceipt?.receiptRoute, assertCurrent: async () => {},
      ...(dispatchReceipt ? { dispatchReceipt } : {}),
    };
    const decision = await admitTaskAction({ sessionId: 'child', server: 'cindy_helper', tool: 'send_to_session',
      args: { target_session_id: 'opener', message: 'Blocked on access' } }, scope);
    assert.ok(decision.ok && decision.run);
    return decision.run(() => tool({ dispatcherSessionId: 'child', targetSessionId: 'opener', message: 'Blocked on access' } as never));
  };
  return { sent, returned, reply };
}

test('Node Host stamps the dispatch receipt on a reply to the dispatching task', async () => {
  const { sent, reply } = fixture();
  const result = await reply({ targetSessionId: 'opener', status: 'blocked', receiptRoute: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].targetSessionId, 'opener');
  assert.deepEqual(sent[0].origin, {
    kind: 'session', senderSessionId: 'child', senderSessionTitle: 'Child task', displayText: 'Blocked on access',
    dispatchReceipt: { status: 'blocked' },
  });
});

test('Node Host leaves ordinary task messages without receipt metadata', async () => {
  const { sent, returned, reply } = fixture();
  assert.equal((await reply()).ok, true);
  assert.equal((await reply({ targetSessionId: 'someone-else', status: 'done' })).ok, true);
  assert.equal(sent.length, 2);
  for (const delivery of sent) assert.equal((delivery.origin as { dispatchReceipt?: unknown }).dispatchReceipt, undefined);
  assert.deepEqual(returned, [['child', 'opener', 'child-turn-1'], ['child', 'opener', 'child-turn-1']]);
});

test('Node Host does not note a task return when handoff delivery fails', async () => {
  const { returned, reply } = fixture({ sendOk: false });
  assert.equal((await reply()).ok, false);
  assert.deepEqual(returned, []);
});
