import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostScheduleAgentStarter } from './scheduler-agent-starter.ts';

test('a scheduled device task reviews tools and reports usage only for the current owner', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'host-scheduled-plugin-'));
  configureHostOwner({ userDataDir: dir, ownerId: 'fixture' });
  t.after(async () => {
    configureHostOwner({ userDataDir: dir, ownerId: null });
    await rm(dir, { recursive: true, force: true });
  });
  let current = true;
  const reviews = [];
  const usages = [];
  const decisions = [];
  const host = createRemoteAgentHost({
    isAgentAvailable: () => true, isControllerAuthorized: () => true,
    captureOwner: () => 'fixture', isOwnerCurrent: () => true, runsRoot: path.join(dir, 'runs'),
    async startHosted(input) {
      const events = new PassThrough({ objectMode: true });
      let resolve;
      return {
        id: 'scheduled-agent', agentKind: input.kind, model: input.options.model,
        events: () => events,
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver(next) { resolve = next; },
        async send() {
          const decision = await resolve({ kind: 'permission', requestId: 'approval', toolName: 'Bash', input: {} });
          decisions.push(decision.behavior);
          events.write({ type: 'done', source: input.kind, data: { usage: { inputTokens: 9 } } });
        },
        async close() { events.end(); },
        async abort() {},
      };
    },
  });
  const link = {
    captureRemoteAgentAccess: () => () => {},
    async invokeRemoteAgent(peer, channel, [request], options) {
      options.beforeDispatch();
      return { ok: true, result: await host.handle('controller', request) };
    },
  };
  const start = createHostScheduleAgentStarter({
    link: () => link, rgPath: () => 'rg', mcpProviders: [], disabledSkillPaths: () => [],
    prepareMcpBridge: async () => null,
    remotePlugins: {
      isAuthorized: () => current,
      port: {
        async review(session, agent, tool, id) { reviews.push([session, agent, tool, id]); return 'deny'; },
        usage(...args) { usages.push(args); },
      },
    },
  });
  const handle = await start({ deviceId: 'executor', agentKind: 'pi',
    options: { sessionId: 'scheduled', workingDir: dir, model: 'fixture' } });
  try {
    handle.setInteractionResolver(async () => ({ kind: 'permission', behavior: 'allow' }));
    const events = handle.events()[Symbol.asyncIterator]();
    for (const ownerCurrent of [true, false]) {
      current = ownerCurrent;
      await handle.send({ type: 'user', content: 'test' });
      let event;
      do { event = await events.next(); } while (!event.done && event.value.type !== 'done');
      assert.equal(event.value.type, 'done');
      await setImmediate();
    }
    assert.deepEqual(reviews, [['scheduled', 'pi', 'Bash', 'approval']]);
    assert.deepEqual(usages, [['scheduled', 'pi', { inputTokens: 9 }]]);
    assert.deepEqual(decisions, ['deny', 'allow']);
  } finally {
    await handle.close();
    await host.dispose();
  }
});
