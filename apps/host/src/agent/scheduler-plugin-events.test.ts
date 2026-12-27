import assert from 'node:assert/strict';
import test from 'node:test';
import type { Schedule } from '@cindy/maker-scheduler';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostToolService } from './host-tools.js';
import { createHostScheduler } from './scheduler.js';
import { hostPluginEventSources } from './pluginEventSources.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import {
  reportPluginEventStatus,
  resetPluginEventsForTest,
} from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';

const OWNER = 'host-scheduler-plugin-events';

test('Host scheduler MCP exposes plugin event sources and webhook status through cindy_scheduler', async () => {
  const sources = [{
    plugin: 'xd/xd-feishu',
    name: 'Feishu',
    state: 'listening',
    events: [{ type: 'message.received', name: 'Message received', fields: ['chatId'] }],
  }];
  const webhookStatus = {
    receiver: 'unavailable',
    hasSecret: true,
    received: 0,
    ignored: 0,
    plugins: [{ plugin: 'xd/xd-feishu', state: 'listening' }],
  };
  const schedule: Schedule = {
    id: 'plugin-schedule',
    name: 'Plugin event',
    prompt: 'handle',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    recurring: true,
    manual: true,
    agentKind: 'codex',
    workingDir: '/fixture',
    workspaceKind: 'project',
    useWorktree: false,
    notify: { desktop: false, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    webhookTrigger: {
      endpointId: 'endpoint',
      source: { preset: 'plugin', sources: [{ plugin: 'xd/xd-feishu' }] },
    },
  };
  const hostScheduler = createHostScheduler({
    pluginEventSources: async () => sources,
    webhookStatus: () => webhookStatus,
  } as never);
  assert.equal(typeof hostScheduler.mcp.pluginEventSources, 'function');
  assert.equal(typeof hostScheduler.mcp.webhookStatus, 'function');

  const database = { drizzle: {} };
  setCurrentDbClient(database as never, OWNER);
  let held: string | null = null;
  const ghost = {
    enabled: true,
    dir: '/fixture/scheduler',
    approvedHostToolGroups: ['scheduler'],
    approval: { state: 'approved', revision: 'r1' },
    manifest: {
      schemaVersion: 3,
      id: 'scheduler',
      name: 'Scheduler',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      agent: { hostTools: ['scheduler'] },
    },
  };
  const confirmations = createHostConfirmations({ current: () => true });
  const service = createHostToolService({
    readProviderAccountUsage: async () => ({ status: 'unavailable', accounts: [] }),
    profileDir: '/fixture',
    ownerId: OWNER,
    current: () => true,
    owner: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    getGhost: () => ghost as never,
    getSession: () => undefined,
    confirmations,
    profileHold: () => held,
    t: key => key,
    scheduler: {
      ...hostScheduler.mcp,
      getScheduler: (() => ({ get: async (id: string) => id === schedule.id ? schedule : null })) as never,
    },
  });
  const call = (tool: string, args: Record<string, unknown>) => service.request('scheduler', {
    type: 'host-tool-request',
    server: 'cindy_scheduler',
    tool,
    args,
  }, () => true);
  const body = (result: { content?: Array<{ type: string; text?: string }> }) =>
    JSON.parse(result.content!.find(item => item.type === 'text')!.text!);
  try {
    assert.deepEqual(body(await call('schedule_list_event_sources', {})), { ok: true, data: { sources } });
    const got = body(await call('schedule_get', { id: schedule.id }));
    assert.equal(got.ok, true, JSON.stringify(got));
    assert.deepEqual(got.data.webhookStatus, webhookStatus);

    held = '账号切换中';
    const refused = body(await call('schedule_list_event_sources', {}));
    assert.deepEqual(refused, {
      ok: false,
      errorCode: 'PRECONDITION_FAILED',
      data: { hint: '账号切换中' },
    });
  } finally {
    service.close();
    confirmations.close();
    clearCurrentDbClient(database as never);
  }
});

test('Host plugin event sources list only enabled plugins that declare routine events', () => {
  const declared = {
    dir: '/plugins/feishu',
    enabled: true,
    approval: { state: 'approved', revision: 'r1' },
    manifest: {
      id: 'feishu',
      name: 'Feishu',
      version: '1.0.0',
      routineEvents: { events: [{ type: 'message.received', name: 'Message received', fields: ['chatId'] }] },
    },
  };
  const disabled = { ...declared, dir: '/plugins/disabled', enabled: false,
    manifest: { ...declared.manifest, id: 'disabled' } };
  const plain = { ...declared, dir: '/plugins/plain',
    manifest: { id: 'plain', name: 'Plain', version: '1.0.0' } };
  const plugin = installedGhostStoragePart(declared as never);
  reportPluginEventStatus(plugin, 'listening');
  try {
    assert.deepEqual(hostPluginEventSources(null), []);
    assert.deepEqual(
      hostPluginEventSources({ availableGhostsReadOnly: () => [declared, disabled, plain] as never }),
      [{
        plugin,
        name: 'Feishu',
        state: 'listening',
        events: [{ type: 'message.received', name: 'Message received', fields: ['chatId'] }],
      }],
    );
  } finally {
    resetPluginEventsForTest();
  }
});
