import '../boot-settings.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { ProviderGroupChange } from '@cindy/mcps';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { admitTaskAction } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { runPluginHostToolCall, type PluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupManagementCommand } from '../../../desktop/src/shared/providerManagement.js';
import { createHostToolService } from '../agent/host-tools.js';
import type { ProviderSettingsScope } from '../agent/wave4/providerSettingsCore.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostProviderSettings, type HostProviderSettingsCommands } from './provider-settings.js';

const ownerId = 'test-owner';
const providerId = 'anthropic';
const task = 'task';
const tool = 'configure_provider_group';
const request = (change: ProviderGroupChange, device?: string) =>
  ({ target: 'group' as const, callerSessionId: task, providerId, change, device });
const save = request({ action: 'save', autoSwitch: false });
const get = request({ action: 'get' });
const candidate = {
  key: 'device:studio:anthropic', kind: 'device', agentDeviceId: 'studio',
  providerId, label: 'Studio', providerName: 'Claude · private@example.invalid',
};
const initial = () => ({
  strategy: 'order', autoSwitch: true, allowFast: false,
  members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId, weight: 1, paused: false, limit: 4 }],
});

function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-group-settings-'));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  commitVolatileAppSession('cloud', ownerId);
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const sqlite = new Database(':memory:');
  cleanup.after(() => sqlite.close());
  for (const table of [sessions, botSessionLinks, botProfiles]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table)).map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.exec("INSERT INTO sessions(id,title,source,status,created_at,updated_at) VALUES ('task','Task','desktop','active',1,1)");
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  cleanup.after(() => clearCurrentDbClient(db));
  const state = {
    current: true, account: true, sync: true, peer: true, device: 'self',
    owner: getActiveDataOwnerPushStamp(), accessCount: 0, captures: 0,
    saved: initial() as unknown, candidates: [candidate] as unknown[],
    before: (_command: ProviderGroupManagementCommand, _scope: ProviderSettingsScope) => {},
    after: (_command: ProviderGroupManagementCommand) => {},
  };
  const calls: string[] = [];
  const commands: ProviderGroupManagementCommand[] = [];
  const run = async (device: string, scope: ProviderSettingsScope, command: ProviderGroupManagementCommand) => {
    state.before(command, scope);
    scope.assertCurrent();
    calls.push(device + '/' + command.action);
    commands.push(command);
    if (command.action === 'save-if-current') state.saved = command.config;
    if (command.action === 'delete-if-current') state.saved = null;
    const result = command.action === 'candidates' ? state.candidates : { providerId, config: state.saved, members: [candidate] };
    state.after(command);
    return result;
  };
  const ports: HostProviderSettingsCommands = {
    read: (scope, command) => run('self', scope, command),
    conditionalWrite: (scope, command) => run('self', scope, command),
    captureConnection(device) {
      assert.equal(device, 'other');
      state.captures++;
      return () => { if (!state.peer) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE]'); };
    },
    remoteManage(scope, device, req) {
      assert.equal(req.action, 'manage-group');
      return run(device, scope, req.command);
    },
  };
  const context = { ownerId, owner: () => state.owner, current: () => state.current, deviceId: () => state.device };
  const settings = createHostProviderSettings(ports, context, async (_, perform) => {
    const result = await perform(async () => {
      state.accessCount++;
      if (!state.account) throw new Error('account denied');
    }, () => { if (!state.sync) throw new Error('sync denied'); });
    return result;
  });
  const helper = (installed = true, remoteHostId?: string) => {
    const confirmations = createHostConfirmations({ current: context.current });
    cleanup.after(() => confirmations.close());
    const service = createHostToolService({
      ...context, profileDir, confirmations, getGhost: () => null, getSession: () => undefined, t: key => key,
      subscriptionUsage: {
        readLocal: async () => ({ scope: 'local', accounts: [] }),
        readProviderAccountUsage: async () => ({ status: 'unavailable', accounts: [] }),
      },
      taskActions: { input: () => ({ key: 'input', ownerInput: true, boundary: 'input' }) },
      ...(installed ? { providerSettings: ports } : {}),
    });
    cleanup.after(() => service.close());
    const provider = service.providers.find(p => p.name === 'cindy_helper');
    assert.ok(provider?.toHostTools);
    const runtime = provider.toHostTools({ sessionId: task, agentKind: 'codex', workingDir: profileDir, remoteHostId });
    cleanup.after(() => runtime.close());
    return {
      runtime,
      async call(change: unknown, name = tool, device?: string) {
        const result = await runtime.call(name, { providerId, change, ...(device ? { device } : {}) });
        const item = result.content.find(block => block.type === 'text');
        assert.ok(item && 'text' in item);
        return JSON.parse(String(item.text));
      },
    };
  };
  return { state, ports, calls, commands, db, settings, helper };
}

test('Host omits both provider settings tools until the optional command port is supplied', t => {
  const { helper } = fixture(t);
  const absent = helper(false);
  assert.ok(!absent.runtime.describe(tool));
  assert.ok(!absent.runtime.describe('configure_provider_policy'));
  const installed = helper();
  assert.ok(installed.runtime.describe(tool));
  assert.ok(installed.runtime.describe('get_provider_account_usage'));
});

test('Host helper routes a read and conditional save through the account and task authorizer', async t => {
  const f = fixture(t);
  const agent = f.helper();
  assert.equal((await agent.call({ action: 'get' })).ok, true);
  const result = await agent.call(save.change);
  assert.equal(result.saved, true, JSON.stringify(result));
  assert.equal(result.group.config.autoSwitch, false);
  assert.equal(result.group.config.allowFast, false);
  assert.deepEqual(f.calls, ['self/get', 'self/get', 'self/save-if-current']);
});

test('Host helper refuses invocation from an SSH session', async t => {
  const f = fixture(t);
  assert.equal((await f.helper(true, 'ssh').call(save.change)).errorCode, 'CAPABILITY_NOT_AVAILABLE');
  assert.deepEqual(f.calls, []);
});

test('Host rejects policy reads and writes and does not partially apply group Fast changes', async t => {
  const f = fixture(t);
  const agent = f.helper();
  for (const change of [{ action: 'get' }, { action: 'set', setting: 'allowFast', value: true },
    { action: 'set', setting: 'shareVisibility', value: { usage: true } }]) {
    assert.equal((await agent.call(change, 'configure_provider_policy')).errorCode, 'UNSUPPORTED_CAPABILITY');
  }
  assert.equal((await agent.call({ ...save.change, allowFast: false })).errorCode, 'UNSUPPORTED_CAPABILITY');
  assert.deepEqual(f.calls, []);
});

test('shared patch validates candidates and saves the exact current view on the selected computer', async t => {
  const f = fixture(t);
  const result = await f.settings.call(request({ action: 'save', add: [candidate.key], update: [{ key: candidate.key, limit: 7 }] }, 'other'));
  assert.equal(result.saved, true);
  assert.deepEqual(f.calls, ['other/get', 'other/candidates', 'other/save-if-current']);
  assert.equal(f.state.captures, 1);
  const write = f.commands[2];
  assert.ok(write?.action === 'save-if-current');
  assert.equal(write.expectedConfig?.allowFast, false);
  assert.equal(write.expectedConfig?.autoSwitch, true);
  assert.equal(write.expectedConfig?.members.length, 1);
  assert.equal(write.config.members[1]?.key, candidate.key);
  assert.equal(write.config.members[1]?.limit, 7);
});

test('explicit local device get and candidates never need a connection', async t => {
  const f = fixture(t);
  assert.equal((await f.settings.call(request({ action: 'get' }, 'self'))).scope, 'local');
  const result = await f.settings.call(request({ action: 'candidates' }, 'local'));
  assert.deepEqual(result.candidates, [candidate]);
  assert.deepEqual(f.calls, ['self/get', 'self/candidates']);
  assert.equal(f.state.captures, 0);
});

test('new group creation compares with absence and deletes only the resulting current config', async t => {
  const f = fixture(t);
  f.state.saved = null;
  await f.settings.call(request({ action: 'save', add: [candidate.key] }));
  const creation = f.commands[2];
  assert.ok(creation?.action === 'save-if-current');
  assert.equal(creation.expectedConfig, null);
  const deletion = await f.settings.call(request({ action: 'delete' }));
  assert.equal(deletion.deleted, true);
  const write = f.commands.at(-1);
  assert.ok(write?.action === 'delete-if-current');
  assert.deepEqual(write.expectedConfig?.members.map(m => m.key), ['local', candidate.key]);
  assert.equal(f.state.saved, null);
});

test('blocked additions use the desktop validator and do not write', async t => {
  const f = fixture(t);
  f.state.candidates = [{ ...candidate, blocked: 'offline' }];
  await assert.rejects(f.settings.call(request({ action: 'save', add: [candidate.key] })), /INVALID_CHANGE/);
  assert.deepEqual(f.calls, ['self/get', 'self/candidates']);
});

for (const device of ['self', 'other']) {
  test(device + ' conditional conflict keeps the other writer and never retries', async t => {
    const f = fixture(t);
    f.state.before = command => {
      if (command.action === 'save-if-current') {
        f.state.saved = { ...initial(), strategy: 'expiring' };
        throw new Error('[PROVIDER_GROUP_CHANGED] private');
      }
    };
    const response = await f.helper().call(save.change, tool, device);
    assert.equal(response.errorCode, 'PROVIDER_GROUP_CHANGED');
    assert.match(response.data.hint, /get/);
    assert.doesNotMatch(response.data.hint, /private/);
    assert.deepEqual(f.state.saved, { ...initial(), strategy: 'expiring' });
    assert.deepEqual(f.calls, [device + '/get']);
  });

  test(device + ' lost write acknowledgement uses the unconfirmed message and sends exactly once', async t => {
    const f = fixture(t);
    f.state.after = command => {
      if (command.action === 'delete-if-current') throw new Error('private detail');
    };
    const result = await f.helper().call({ action: 'delete' }, tool, device);
    assert.equal(result.ok, false);
    assert.match(result.data.hint, /未确认完成.*不要自动重发.*先 get/);
    assert.doesNotMatch(result.data.hint, /private/);
    assert.deepEqual(f.calls, [device + '/get', device + '/delete-if-current']);
    assert.equal(f.state.saved, null);
  });
}

for (const [label, revoke] of [
  ['runtime retired', (f) => { f.state.current = false; }],
  ['owner changed', (f) => { f.state.owner = { ...f.state.owner, dataOwnerId: 'new' }; }],
  ['owner generation advanced', (f) => { f.state.owner = { ...f.state.owner, ownerGeneration: f.state.owner.ownerGeneration + 1 }; }],
  ['database reinstalled', (f) => setCurrentDbClient(f.db, ownerId)],
  ['device changed', (f) => { f.state.device = 'new'; }],
  ['sync account permission lost', (f) => { f.state.sync = false; }],
] as Array<[string, (f: ReturnType<typeof fixture>) => void]>) {
  test(label + ' at the local commit prevents a conditional save', async t => {
    const f = fixture(t);
    f.state.before = command => { if (command.action === 'save-if-current') revoke(f); };
    await assert.rejects(f.settings.call(save), /PERMISSION_DENIED|sync denied/);
    assert.deepEqual(f.calls, ['self/get']);
    assert.deepEqual(f.state.saved, initial());
  });
}

test('account data access is required before reading', async t => {
  const f = fixture(t);
  f.state.account = false;
  await assert.rejects(f.settings.call(get), /account denied/);
  assert.deepEqual(f.calls, []);
});

test('async account check runs again between candidates and conditional save', async t => {
  const f = fixture(t);
  f.state.after = command => { if (command.action === 'candidates') f.state.account = false; };
  await assert.rejects(f.settings.call(request({ action: 'save', add: [candidate.key] })), /account denied/);
  assert.deepEqual(f.calls, ['self/get', 'self/candidates']);
});

test('a same-owner session restart during a read prevents saving', async t => {
  const f = fixture(t);
  f.state.after = () => {
    commitVolatileAppSession('cloud', ownerId, true);
    f.state.owner = getActiveDataOwnerPushStamp();
  };
  await assert.rejects(f.settings.call(save), /PERMISSION_DENIED/);
  assert.deepEqual(f.calls, ['self/get']);
});

test('account boundary and Device Link inbound callers cannot use the local tool path', async t => {
  const f = fixture(t);
  const release = beginAppSessionBoundary();
  try {
    await assert.rejects(f.settings.call(get), /PERMISSION_DENIED/);
  } finally { release(); }
  await assert.rejects(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: 'provider-group:command' },
    () => f.settings.call(save)), /PERMISSION_DENIED/);
  assert.deepEqual(f.calls, []);
});

test('disconnect before remote preSend rejects a late write without a local fallback', async t => {
  const f = fixture(t);
  f.state.before = command => { if (command.action === 'save-if-current') f.state.peer = false; };
  await assert.rejects(f.settings.call({ ...save, device: 'other' }), /DEVICE_LINK_DEVICE_OFFLINE/);
  assert.deepEqual(f.calls, ['other/get']);
  assert.equal(f.state.captures, 1);
});

test('remote connection lost after sending discards the receipt and never resends', async t => {
  const f = fixture(t);
  f.state.after = command => { if (command.action === 'save-if-current') f.state.peer = false; };
  const error = await f.helper().call(save.change, tool, 'other');
  assert.equal(error.errorCode, 'DEVICE_LINK_DEVICE_OFFLINE');
  assert.match(error.data.hint, /先 get/);
  assert.deepEqual(f.calls, ['other/get', 'other/save-if-current']);
});

test('account access lost while queued on another computer prevents preSend', async t => {
  const f = fixture(t);
  const manage = f.ports.remoteManage;
  f.ports.remoteManage = async (scope, device, req) => {
    if (req.command.action === 'save-if-current') {
      f.state.account = false;
      await scope.assertAccess();
    }
    return manage(scope, device, req);
  };
  await assert.rejects(f.settings.call({ ...save, device: 'other' }), /account denied/);
  assert.deepEqual(f.calls, ['other/get']);
});

test('retaining a read scope past its command never authorizes another send', async t => {
  const f = fixture(t);
  let first: ProviderSettingsScope | undefined;
  f.state.before = (command, scope) => {
    if (command.action === 'get') first = scope;
    else assert.throws(() => first!.assertCurrent(), /finished/);
  };
  await f.settings.call(save);
  assert.ok(first);
  await assert.rejects(first.assertAccess(), /finished/);
});

async function authorizedWrite(f: ReturnType<typeof fixture>, asyncGuard: () => Promise<void>, syncGuard: () => void) {
  const decision = await admitTaskAction({ server: 'cindy_helper', tool, sessionId: task, args: save }, {
    key: 'test', ownerInput: true, delegated: false, assertCurrent: asyncGuard, assertCurrentSync: syncGuard,
  });
  assert.ok(decision.ok && decision.run);
  return decision.run(() => f.settings.call(save));
}

test('write action authorization is checked again after reading and before queuing a save', async t => {
  const f = fixture(t);
  let valid = true;
  f.state.after = () => { valid = false; };
  await assert.rejects(authorizedWrite(f, async () => { if (!valid) throw new Error('task ended'); }, () => {}), /task ended/);
  assert.deepEqual(f.calls, ['self/get']);
});

test('the task action sync guard is live at the actual commit', async t => {
  const f = fixture(t);
  let valid = true;
  f.state.before = command => { if (command.action === 'save-if-current') valid = false; };
  await assert.rejects(authorizedWrite(f, async () => {}, () => { if (!valid) throw new Error('task revoked'); }), /task revoked/);
  assert.deepEqual(f.calls, ['self/get']);
});

function plugin(check: () => void): PluginHostToolCaller {
  return {
    caller: { kind: 'plugin', pluginId: 'test', ...getActiveDataOwnerPushStamp() },
    server: 'cindy_helper', tool, argsJson: '{}', assertCurrent: check,
  };
}

test('plugin names are redacted only in the returned view and candidates', async t => {
  const f = fixture(t);
  const caller = plugin(() => {});
  await runPluginHostToolCall(caller, async () => {
    for (const change of [{ action: 'get' }, { action: 'candidates' }] as const) {
      const result = await f.settings.call({ ...request(change), callerSessionId: undefined });
      assert.doesNotMatch(JSON.stringify(result), /private@example/);
      assert.match(JSON.stringify(result), /Claude/);
    }
  });
  assert.match(JSON.stringify(await f.settings.call(get)), /private@example/);
});

test('a plugin must not impersonate a task or another owner or borrow a different tool', async t => {
  const f = fixture(t);
  const caller = plugin(() => {});
  const read = () => f.settings.call({ ...get, callerSessionId: undefined });
  await assert.rejects(read(), /PERMISSION_DENIED/);
  await assert.rejects(runPluginHostToolCall(caller, () => f.settings.call(get)), /PERMISSION_DENIED/);
  await assert.rejects(runPluginHostToolCall({ ...caller, tool: 'other' }, read), /PERMISSION_DENIED/);
  await assert.rejects(runPluginHostToolCall({ ...caller, caller: { ...caller.caller, dataOwnerId: 'other' } }, read), /PERMISSION_DENIED/);
  assert.deepEqual(f.calls, []);
});

test('plugin revoked before remote write cannot use a previously captured approval', async t => {
  const f = fixture(t);
  let allowed = true;
  f.state.before = command => { if (command.action === 'save-if-current') allowed = false; };
  await assert.rejects(runPluginHostToolCall(plugin(() => { if (!allowed) throw new Error('plugin revoked'); }),
    () => f.settings.call({ ...save, device: 'other', callerSessionId: undefined })), /plugin revoked/);
  assert.deepEqual(f.calls, ['other/get']);
});

test('an invalid acknowledgement cannot be treated as a confirmed save', async t => {
  const f = fixture(t);
  let attempts = 0;
  f.ports.conditionalWrite = async () => { attempts++; return { providerId, config: null, members: [] }; };
  const result = await f.helper().call(save.change);
  assert.equal(result.ok, false);
  assert.match(result.data.hint, /未确认完成/);
  assert.equal(attempts, 1);
});

test('a reply from another provider cannot become the expected configuration', async t => {
  const f = fixture(t);
  f.ports.read = async () => ({ providerId: 'other', config: initial(), members: [] });
  await assert.rejects(f.settings.call(save), /PRECONDITION_FAILED/);
  assert.deepEqual(f.calls, []);
});

test('malformed direct requests never reach local or remote ports', async t => {
  const f = fixture(t);
  for (const input of [{ ...get, device: 'share:untrusted' }, { ...save, providerId: 'bad/id' },
    request({ action: 'save', order: ['local', 'local'] })]) {
    await assert.rejects(f.settings.call(input), /INVALID_PARAMS/);
  }
  assert.deepEqual(f.calls, []);
  assert.equal(f.state.captures, 0);
});

for (const config of [{}, { members: [] }, { members: [{ kind: 'unknown' }] }]) {
  test('a malformed save receipt is not success for ' + JSON.stringify(config), async t => {
    const f = fixture(t);
    let attempts = 0;
    f.ports.conditionalWrite = async () => { attempts++; return { providerId, config, members: [] }; };
    const result = await f.helper().call(save.change);
    assert.equal(result.ok, false);
    assert.match(result.data.hint, /未确认完成.*不要自动重发.*先 get/);
    assert.equal(attempts, 1);
  });
}
