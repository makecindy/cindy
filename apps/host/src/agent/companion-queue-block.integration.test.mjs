import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { createTaskDigestReader } from '../../../desktop/src/main/mcp-integrations/taskDigest.ts';
import { createHostGroupTaskTool } from './group-task-tool.ts';
import { createHostSessionControl } from './session-control.ts';
import { createHostSessionHandoff } from './session-handoff.ts';
import { exerciseHostCompanion } from '../../scripts/companion-runtime.integration.mjs';

async function until(check, message) {
  const deadline = Date.now() + 5000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

test('two public deliveries to a Codex companion retain their IDs through a pre-admission refusal', t =>
  exerciseHostCompanion(t, async ({ canonical, botId, assembly, maker, input, client }) => {
    const caller = 'fixture-sender';
    const missing = '11111111-1111-4111-8111-111111111111';
    const row = await client.queryOne('SELECT title, model, agent_kind AS agentKind FROM sessions WHERE id = ?', [canonical]);
    assert.equal(row.agentKind, 'codex');
    const profile = { agentKind: row.agentKind, model: row.model, providerId: null, effort: null, fastMode: false };
    const control = createHostSessionControl({
      input, getMaker: () => maker, getLiveActivity: () => null, isSelfDeviceId: () => true,
      getKnownDeviceName: () => null, readProviderGroupBinding: () => null,
      runtime: {
        readSessionRuntimeProfiles: async () => ({ baseline: profile, effective: profile,
          control: { generation: 0, lastRouteChange: null }, pendingMutation: null }),
        readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      },
    });
    const handoff = createHostSessionHandoff({
      input, agents: () => ['codex'], isSelfDeviceId: () => true,
      captureCompanionDelivery: async id => id === botId && assembly.runtime().canRun(id)
        ? () => assert.ok(assembly.runtime().canRun(id)) : null,
      assertProviderExecutionSupported() {},
    });
    const sendToSession = createHostGroupTaskTool({
      activeInput: () => undefined, provenance: () => undefined, handoff: () => handoff,
      isTaskCardOpener: (sender, target) => sender === caller && (target === canonical || target === missing),
      deviceId: () => 'fixture-host', readSource: async () => ({ title: 'Fixture sender' }),
    });
    const taskDigest = createTaskDigestReader({
      now: Date.now, watched: () => null,
      local: {
        readSession: async id => id === canonical ? { title: row.title, status: 'active', route: null } : null,
        readActivity: async id => (await control.getSessionRuntime({ targetSessionId: id })).runtime,
        queuedCount: async id => (await control.listSessionQueue(id)).messages.length,
        readLastExchange: async () => ({}), prStatus: async () => null,
      },
    });
    const server = createXdtHelperMcpServer({ sendToSession, sessionControl: control,
      history: { taskDigest, resolveSessionScope: async () => ({ ok: true, sessionIds: [canonical] }) },
    }, { agentKind: 'codex', sessionId: caller, workingDir: '.' });
    t.after(() => server.close());
    const call = async (name, args) => {
      const response = await server.hostTools.call(name, args);
      const result = JSON.parse(response.content[0].text);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    };
    const absent = await server.hostTools.call('send_to_session', { target_session_id: missing, message: 'Check missing task' });
    assert.equal(absent.isError, true);
    assert.deepEqual(JSON.parse(absent.content[0].text), {
      ok: false, errorCode: 'NOT_FOUND', data: {
        hint: 'Session does not exist\nBare task IDs and local:: IDs are resolved by the Cindy host handling this call. The message was not sent.',
      },
    });
    const coordinator = input.orcaCoordinator();
    const ids = [];
    coordinator.setExecutionPaused(canonical, true);
    for (const message of ['Check delivery A', 'Check delivery B']) {
      const receipt = await call('send_to_session', { target_session_id: canonical, message });
      assert.equal(receipt.target_session_id, canonical);
      const queued = (await control.listSessionQueue(canonical)).messages.find(entry => entry.content === message);
      assert.ok(queued, JSON.stringify(receipt));
      ids.push(queued.queuedMessageId);
    }
    assert.notEqual(ids[0], ids[1]);
    const createSession = maker.createSession.bind(maker);
    t.mock.method(maker, 'createSession', async opts => {
      const live = await createSession(opts);
      live.getTurnControlSnapshot = () => ({ turnGeneration: live.generation, gracefulStopState: 'none' });
      t.mock.method(live, 'send', () => { throw new Error('[NOT_FOUND] Session does not exist'); }, { times: 1 });
      return live;
    }, { times: 1 });
    await input.resume(canonical);
    await until(() => input.projection(canonical).recovery?.clientId === ids[0], 'first input was not retained');
    const statuses = () => Promise.all(['get_session_runtime', 'get_task_digest'].map(name => call(name, { session_id: canonical })));
    for (const status of await statuses()) assert.deepEqual(status.queue_block,
      { code: 'NOT_FOUND', queuedMessageId: ids[0], nextAction: 'list_session_queue' });
    const queue = () => input.projection(canonical).pendingQueue.map(item => item.clientId);
    assert.deepEqual(queue(), ids);
    const recorded = () => client.query('SELECT client_id AS id FROM messages WHERE session_id = ? AND role = ? ORDER BY rowid',
      [canonical, 'user']);
    assert.deepEqual((await recorded()).filter(item => ids.includes(item.id)), []);
    await input.retryLastError(canonical, { ownerConfirmed: true, confirmedRecoveryClientId: ids[0] });
    for (let turn = 0; turn < ids.length; turn++) {
      await until(() => maker.getSession(canonical)?.isTurnRunning(), 'retry did not start');
      const session = maker.getSession(canonical);
      const accepted = (await recorded()).map(item => item.id).filter(id => ids.includes(id));
      session.emit({ type: 'done', source: 'codex', data: {}, sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation });
      if (accepted.length === ids.length) break;
    }
    await until(() => !input.isTurnRunning(canonical), 'last input is still active');
    assert.deepEqual((await recorded()).map(item => item.id).filter(id => ids.includes(id)), ids);
    assert.deepEqual(maker.getSession(canonical).sent.join(' ').match(/Check delivery [AB]/g), ['Check delivery A', 'Check delivery B']);
    assert.deepEqual(queue(), []);
    for (const status of await statuses()) assert.equal(status.queue_block, undefined);
  }, 'codex'));
