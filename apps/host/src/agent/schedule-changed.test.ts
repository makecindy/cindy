import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentEvent, Session } from '@cindy/maker-core';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { collectScheduleChanges, scheduleChangesSent } from '../test-support/schedule-changes.js';
import { configureHostOwner } from './claude-auth.mjs';
import { notifyHostScheduleChanged } from './schedule-changed.js';
import { createHostUsageRecording } from './usage-recording.js';

function ownerSwitch(t: TestContext) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-schedule-changed-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  return (ownerId: string) => configureHostOwner({ userDataDir, ownerId });
}

test('costs written close together announce each automation once, and later costs announce it again', t => {
  const useOwner = ownerSwitch(t);
  useOwner('fixture-owner-a');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changes = collectScheduleChanges(cleanup => t.after(cleanup));
  for (let index = 0; index < 20; index += 1) notifyHostScheduleChanged('schedule-1');
  notifyHostScheduleChanged('schedule-2');
  assert.equal(changes.length, 0);
  t.mock.timers.tick(1_000);
  assert.deepEqual(changes.map(change => change.scheduleId), ['schedule-1', 'schedule-2']);
  notifyHostScheduleChanged('schedule-1');
  t.mock.timers.tick(1_000);
  assert.deepEqual(changes.map(change => change.scheduleId), ['schedule-1', 'schedule-2', 'schedule-1']);
});

test('a notice waiting when the account changes is not sent to the next account', t => {
  const useOwner = ownerSwitch(t);
  useOwner('fixture-owner-a');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const changes = collectScheduleChanges(cleanup => t.after(cleanup));
  notifyHostScheduleChanged('schedule-1');
  useOwner('fixture-owner-b');
  notifyHostScheduleChanged('schedule-1');
  t.mock.timers.tick(1_000);
  assert.deepEqual(changes, [{ scheduleId: 'schedule-1', owner: 'fixture-owner-b' }]);
});

for (const { name, reply, expected } of [
  { name: 'a run that ends without a reply announces its automation once the cost is stored', reply: undefined, expected: ['schedule-1'] },
  { name: 'a run with a reply sends no extra automation notice', reply: 'reply-1', expected: [] },
]) {
  test(name, async t => {
    const cleanup = lifoCleanup(t);
    const userDataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-schedule-cost-')));
    cleanup.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
    configureAppDataDir(userDataDir);
    configureHostOwner({ userDataDir, ownerId: 'fixture-owner-a' });
    const layout = hostRuntimeLayout();
    const { db, drizzle } = await openOwnerDatabase({ userDataDir, ownerId: 'fixture-owner-a', isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
    const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
    setCurrentDbClient(client, 'fixture-owner-a');
    cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
    db.exec(`INSERT INTO sessions(id, source, status, created_at, updated_at, model) VALUES ('task-1', 'desktop', 'active', 1, 1, 'claude-sonnet-4-6');
      INSERT INTO messages(id, session_id, client_id, role, content, agent_meta, created_at) VALUES ('message-1', 'task-1', 'reply-1', 'assistant', '"done"', '{}', 2);
      INSERT INTO schedules(id, name, prompt, kind, cron_expr, timezone, recurring, manual, agent_kind, status, created_at, updated_at)
        VALUES ('schedule-1', 'fixture', 'run', 'cron', '0 9 * * *', 'UTC', 1, 0, 'claude-code', 'active', 1, 1);
      INSERT INTO schedule_runs(id, schedule_id, session_id, fired_at, finished_at, status, cost_attribution)
        VALUES ('run-1', 'schedule-1', 'task-1', 1, 2, 'failed', 'unavailable')`);
    setSessionProvider('task-1', 'fixture-api');
    const usage = createHostUsageRecording({
      pricing: { getGatewayModelPricing: async () => null, getGatewayModelPricingForModel: async () => null, getGatewayAccountCurrency: async () => 'USD' },
      isOpenAiSubscriptionProviderId: () => false, readGatewayKey: () => null, loadDeviceProviders: async () => undefined, codexProxyAuthInjection: () => 'env-key', isProfileHeld: () => false,
    });
    cleanup.after(() => usage.close());
    const changes = collectScheduleChanges(stop => cleanup.after(stop));
    const event = { type: 'done', source: 'claude-code', turnOrigin: { kind: 'scheduler', scheduleId: 'schedule-1', runId: 'run-1' },
      data: { total_cost_usd: 2, modelUsageCumulativeStartsAtZero: true,
        modelUsage: { 'claude-sonnet-4-6': { inputTokens: 100, outputTokens: 20, costUSD: 2 } } } } as unknown as AgentEvent;
    usage.record({ id: 'task-1', agentKind: 'claude-code', remoteHostId: null } as unknown as Session, event, reply,
      { enqueueDurableWrite: async (_label, write) => write() }, getCurrentDbClientSnapshot());
    await scheduleChangesSent();
    await usage.drain();
    assert.equal(db.prepare("SELECT cost_amount FROM schedule_runs WHERE id = 'run-1'").pluck().get(), 2);
    assert.deepEqual(changes.map(change => change.scheduleId), expected);
  });
}
