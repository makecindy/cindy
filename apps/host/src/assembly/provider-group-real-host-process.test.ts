import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { accountDirectory, accountOwnerPrefix, updatePool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { requestHostStop } from '../control.mjs';
import { ownerDatabasePath } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { STAND_IN_COMPUTER, STAND_IN_MEMBER, standInOffline, THIS_COMPUTER } from '../test-support/stand-in-computer.js';
import {
  awaitCondition, connectRealHostClient, dedicatedHostProfile, launchUnsupervisedRealHost, LOCAL_OWNER, prepareLocalProfileSession, waitForRuntimeState,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

const MODEL = 'claude-sonnet-4-6';
const GROUP = 'anthropic';
const preload = [fileURLToPath(new URL('../test-support/provider-group-real-host-loader.ts', import.meta.url))];
const LOCAL = { key: 'local', kind: 'local', agentDeviceId: null, providerId: GROUP, limit: 4, weight: 1, paused: false };

const standInClaude = (log: string) => `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const home = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
const readAccount = () => JSON.parse(fs.readFileSync(path.join(home, 'stand-in-account.json'), 'utf8'));
const option = name => {
  const inline = args.find(arg => arg.startsWith(name + '='));
  return inline ? inline.slice(name.length + 1) : args.includes(name) ? args[args.indexOf(name) + 1] : null;
};
const resume = option('--resume');
const record = (kind, extra) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind, host: process.ppid, resume, home, ...extra }) + '\\n');
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
if (args.includes('status')) {
  send({ loggedIn: true, authMethod: 'claude.ai', email: path.basename(home) + '@example.com', subscriptionType: 'max' });
} else if (args.includes('--version')) {
  process.stdout.write('2.1.0 (Claude Code)\\n');
} else if (args.includes('stream-json')) {
  const sessionId = resume ?? option('--session-id') ?? require('node:crypto').randomUUID();
  const transcript = path.join(home, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
  const usage = { input_tokens: 1, output_tokens: 1 };
  const base = { session_id: sessionId, uuid: require('node:crypto').randomUUID() };
  const result = { type: 'result', ...base, duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: 'end_turn', total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [] };
  const keep = (role, content) => {
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.appendFileSync(transcript, JSON.stringify({
      type: role, uuid: require('node:crypto').randomUUID(), parentUuid: null, message: { role, content }, sessionId,
      isSidechain: false, cwd: process.cwd(), timestamp: new Date().toISOString(),
    }) + '\\n');
  };
  const say = (text, extra = {}) => send({
    type: 'assistant', ...base, parent_tool_use_id: null, ...extra,
    message: { id: 'msg-' + Date.now(), type: 'message', role: 'assistant', model: '${MODEL}', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage },
  });
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      if (message.request.subtype === 'apply_flag_settings') record('fast', { allowFast: message.request.settings.fastMode });
      const window = { utilization: readAccount().limited ? 100 : 10, resets_at: new Date(readAccount().resetAt).toISOString() };
      send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: message.request.subtype === 'get_usage'
        ? { subscription_type: 'max', rate_limits: { five_hour: window } }
        : { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] } } });
      return;
    }
    if (message.type !== 'user') return;
    send({
      type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model: '${MODEL}',
      permissionMode: 'default', slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.1.0',
    });
    keep('user', message.message.content);
    if (readAccount().limited) {
      record('limited', { sessionId, text: JSON.stringify(message.message.content) });
      const text = "You've hit your session limit · resets 3pm";
      send({ type: 'rate_limit_event', ...base, rate_limit_info: { status: 'rejected', resetsAt: Math.ceil(readAccount().resetAt / 1000), rateLimitType: 'five_hour' } });
      say(text, { error: 'rate_limit' });
      send({ ...result, subtype: 'success', is_error: true, api_error_status: 429, result: text });
      return;
    }
    record('answered', { sessionId, text: JSON.stringify(message.message.content) });
    keep('assistant', [{ type: 'text', text: 'ok' }]);
    say('ok');
    send({ ...result, subtype: 'success', is_error: false, result: 'ok' });
  }).on('close', () => process.exit(0));
}
`;

const options = { timeout: 300_000, skip: process.platform === 'win32' ? 'the stand-in engine is a POSIX executable script' : false } as const;
type View = { config: { strategy: string; members: { key: string; limit: number }[] } };
type Turn = { kind: string; host: number | string; resume?: string | null; sessionId?: string; text?: string; home?: string; allowFast?: boolean };

async function openProfile(context: TestContext, account: { mode: 'local' | 'cloud'; owner: string; env?: NodeJS.ProcessEnv }) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-group-switch-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = dedicatedHostProfile(root, 'app-data');
  const project = path.join(root, 'project');
  for (const dir of [profile, project]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (account.mode === 'local') await prepareLocalProfileSession(profile);
  else fs.writeFileSync(path.join(profile, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }), { mode: 0o600 });

  configureAppDataDir(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  commitVolatileAppSession(account.mode, account.owner, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(ownerScopedUserDataPath('model-disable-prefs.json'), JSON.stringify({ disabledProviders: { xd: true } }));
  const home = path.join(profile, 'home', '.claude');
  const setLimited = (limited: boolean, resetAt = Date.now() + 3 * 3_600_000, account = home) => {
    fs.mkdirSync(account, { recursive: true });
    const file = path.join(account, 'stand-in-account.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify({ limited, resetAt }));
    fs.renameSync(file + '.tmp', file);
  };
  setLimited(false);

  const engineLog = path.join(root, 'engine.jsonl'), engine = path.join(root, 'claude');
  fs.writeFileSync(engine, standInClaude(engineLog), { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'rg'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const seen = () => (fs.existsSync(engineLog) ? fs.readFileSync(engineLog, 'utf8').trim().split('\n').filter(Boolean) : [])
    .map(line => JSON.parse(line) as Turn);
  const turns = () => seen().filter(({ kind }) => kind !== 'fast');
  const fastTold = (host: number | string) => seen().filter(entry => entry.kind === 'fast' && entry.host === host).map(entry => entry.allowFast);
  const setOffline = (offline: boolean) => (offline ? fs.writeFileSync(standInOffline(engineLog), '') : fs.rmSync(standInOffline(engineLog)));

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const windowSpki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const start = async () => {
    const host = await launchUnsupervisedRealHost({ t, profileDir: profile, windowSpki, preload,
      env: { CINDY_TEST_CLAUDE_BINARY: engine, CINDY_TEST_CLAUDE_MODEL: MODEL, CINDY_TEST_SEARCH_DIR: root, ...account.env,
        ...(account.mode === 'cloud' ? { CINDY_TEST_COMPUTER_LOG: engineLog } : {}) } });
    await waitForRuntimeState(profile, host.endpoint.instanceId!, ['ready'], 150_000);
    const window = await connectRealHostClient({
      t, profileDir: profile, baseUrl: host.endpoint.baseUrl!, instanceId: host.endpoint.instanceId!, privateKey,
      owner: { dataOwnerId: account.owner, ownerGeneration: account.mode === 'cloud' ? 1 : 0 }, pickDialog: async () => ({ canceled: true, filePaths: [] }),
    });
    const call = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
      const reply = await window.invoke<T>(channel, args);
      assert.equal(reply.status, 200, `${channel}: ${JSON.stringify(reply.body)}\n${host.getLogs()}`);
      return reply.body.result as T;
    };
    const group = <T>(command: object) => call<T>('provider-group:command', command);
    return {
      pid: host.child.pid!, call, group,
      members: async () => (await group<View>({ action: 'get', providerId: GROUP })).config.members.map(member => [member.key, member.limit]),
      async say(sessionId: string, text: string) {
        const response = await fetch(`${host.endpoint.baseUrl}/api/input/enqueue`, {
          method: 'POST', headers: { authorization: `Bearer ${window.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, item: { clientId: randomUUID(), text } }),
        });
        assert.equal(response.status, 200, `${await response.text()}\n${host.getLogs()}`);
      },
      fastPolicyFromDesk: (command: RemoteAgentFastPolicy) => new Promise<unknown>(resolve => {
        const read = (packet: { type?: string; reply?: unknown } | null) => {
          if (packet?.type !== 'cindy-test-fast-policy') return;
          host.child.off('message', read);
          resolve(packet.reply);
        };
        host.child.on('message', read);
        host.child.send({ type: 'cindy-test-fast-policy', command });
      }),
      waitUntil: async (reached: () => boolean) =>
        assert.ok(await awaitCondition(reached, 60_000), `${JSON.stringify(turns())}\n${host.getLogs()}`),
      async stop() {
        await window.close();
        await requestHostStop(profile);
        assert.deepEqual(await host.exited, [0, null], host.getLogs());
      },
    };
  };
  const createTask = async (host: Awaited<ReturnType<typeof start>>) => {
    const task = randomUUID();
    await host.call('maker:create-session', {
      id: task, agentKind: 'claude-code', model: MODEL, workingDir: project, providerId: GROUP, permissionMode: 'default', deferRuntimeStart: true,
    });
    await host.say(task, 'first message');
    await host.waitUntil(() => turns().length === 1);
    return task;
  };
  const startTask = async (host: Awaited<ReturnType<typeof start>>) => {
    const task = await createTask(host);
    assert.deepEqual(await host.group({ action: 'session-group', sessionId: task }), { groupDeviceId: null, providerId: GROUP });
    return task;
  };
  const userRows = (task: string) => {
    const db = new Database(ownerDatabasePath(profile, account.owner), { readonly: true });
    try {
      const rows = db.prepare("SELECT content, agent_meta AS meta FROM messages WHERE session_id = ? AND role = 'user' ORDER BY rowid").all(task) as { content: string; meta: string }[];
      return rows.map(({ content, meta }) => {
        const { autoResume, autoResumeInfo } = JSON.parse(meta) as { autoResume?: boolean; autoResumeInfo?: { agentSwitch?: { to: string; cause: string } } };
        return autoResume ? { continuedOn: autoResumeInfo?.agentSwitch?.to, cause: autoResumeInfo?.agentSwitch?.cause } : content;
      });
    } finally {
      db.close();
    }
  };
  const addAccount = async () => {
    const id = `cindy-${accountOwnerPrefix()}-22222222-2222-4222-8222-222222222222`;
    const directory = path.join(path.dirname(home), path.basename(accountDirectory('anthropic', id)));
    setLimited(false, undefined, directory);
    await updatePool('anthropic', pool => ({ ...pool, accounts: ['default', id].map(account => ({ id: account, paused: false, limit: 4, weight: 1 })) }));
    return { id, directory };
  };
  return { start, startTask, createTask, setLimited, setOffline, addAccount, home, turns, fastTold, userRows };
}

const save = (members: object[], strategy = 'order') => ({ action: 'save', providerId: GROUP, config: { strategy, autoSwitch: true, members } });

test('the real Host builds a group, edits it, stops a grouped task at the usage limit and carries the same conversation on after a restart', options, async context => {
  const { start, startTask, setLimited, turns, userRows } = await openProfile(context, { mode: 'local', owner: LOCAL_OWNER });
  const waitsFile = ownerScopedUserDataPath('usage-limit-waits.json');
  const waiting = (task: string) => fs.existsSync(waitsFile) && fs.readFileSync(waitsFile, 'utf8').includes(task);

  const before = await start();
  assert.deepEqual(await before.group({ action: 'list' }), {});
  await before.group(save([LOCAL], 'expiring'));
  await before.group(save([{ ...LOCAL, limit: 2 }]));
  assert.deepEqual(await before.members(), [['local', 2]]);
  assert.equal(JSON.parse(fs.readFileSync(ownerScopedUserDataPath('provider-group-prefs.json'), 'utf8')).groups[GROUP].members[0].limit, 2);

  const task = await startTask(before);
  const conversation = turns()[0]!.sessionId;
  const resetAt = Date.now() + 20_000;
  setLimited(true, resetAt);
  await before.say(task, 'second message');
  await before.waitUntil(() => waiting(task));
  await before.stop();

  const after = await start();
  assert.deepEqual(await after.members(), [['local', 2]]);
  assert.equal(waiting(task), true);
  setLimited(false);
  await after.waitUntil(() => Date.now() > resetAt + 1_000);
  await after.say(task, 'third message');
  await after.waitUntil(() => turns().length === 3);
  assert.deepEqual(turns().map(turn => [turn.kind, turn.host, turn.resume]),
    [['answered', before.pid, null], ['limited', before.pid, conversation], ['answered', after.pid, conversation]]);
  await after.waitUntil(() => !waiting(task));
  await after.stop();
  assert.deepEqual(userRows(task), ['first message', 'second message', 'third message']);
});

test('the real Host moves a grouped task to the other computer at the usage limit, keeps it there after a restart, and saves the Fast switch another computer sends', options, async context => {
  const { start, startTask, setLimited, turns, userRows } = await openProfile(context, {
    mode: 'cloud', owner: 'provider-group-owner', env: { CINDY_TEST_SIGNED_IN_OWNER: 'provider-group-owner', XDT_DEVICE_ID_OVERRIDE: THIS_COMPUTER },
  });
  const members = [['local', 4], [STAND_IN_MEMBER.key, 4]];

  const before = await start();
  await before.group(save([LOCAL]));
  await before.group(save([LOCAL, STAND_IN_MEMBER]));
  assert.deepEqual(await before.members(), members);

  const task = await startTask(before);
  setLimited(true);
  await before.say(task, 'second message');
  await before.waitUntil(() => turns().length === 3);
  assert.deepEqual(turns().map(turn => [turn.kind, turn.host]),
    [['answered', before.pid], ['limited', before.pid], ['answered', STAND_IN_COMPUTER]]);
  assert.match(turns()[2]!.text!, /second message/);
  await before.stop();

  const after = await start();
  assert.deepEqual(await after.members(), members);
  assert.deepEqual(await after.group({ action: 'session-group', sessionId: task }), { groupDeviceId: null, providerId: GROUP });
  await after.say(task, 'third message');
  await after.waitUntil(() => turns().length === 4);
  assert.deepEqual([turns()[3]!.kind, turns()[3]!.host], ['answered', STAND_IN_COMPUTER]);
  assert.match(turns()[3]!.text!, /third message/);
  assert.deepEqual(await after.fastPolicyFromDesk({ group: GROUP, revision: 1, allowFast: false }), { revision: 1, allowFast: false });
  const { sources } = JSON.parse(fs.readFileSync(ownerScopedUserDataPath('provider-group-fast-policy.json'), 'utf8')) as { sources: Record<string, { allowFast: boolean }> };
  assert.equal(sources[JSON.stringify(['desk', GROUP])]?.allowFast, false);
  await after.stop();
  assert.deepEqual(userRows(task), ['first message', 'second message', { continuedOn: 'Mini', cause: 'usage-limit' }, 'third message']);
});

for (const grouped of [false, true]) {
  test(`the real Host carries ${grouped ? 'a grouped' : 'an ordinary'} task on with another account at the usage limit, sends nothing twice and keeps that account after a restart`, options, async context => {
    const { start, startTask, createTask, setLimited, addAccount, home, turns, userRows } = await openProfile(context, { mode: 'local', owner: LOCAL_OWNER });
    const other = await addAccount();

    const before = await start();
    if (grouped) await before.group(save([LOCAL]));
    const task = await (grouped ? startTask : createTask)(before);
    assert.equal(turns()[0]!.home, home);
    setLimited(true);
    await before.say(task, 'second message');
    await before.waitUntil(() => turns().length === 3);
    assert.deepEqual(turns().map(turn => [turn.kind, turn.home]), [['answered', home], ['limited', home], ['answered', other.directory]]);
    assert.match(turns()[2]!.text!, /first message/);
    assert.match(turns()[2]!.text!, /second message/);
    const conversation = turns()[2]!.sessionId;
    await before.stop();

    const after = await start();
    setLimited(false);
    await after.say(task, 'third message');
    await after.waitUntil(() => turns().length === 4);
    assert.deepEqual(turns().slice(3).map(turn => [turn.kind, turn.host, turn.home, turn.resume]), [['answered', after.pid, other.directory, conversation]]);
    await after.stop();
    assert.deepEqual(userRows(task), ['first message', 'second message', { continuedOn: undefined, cause: undefined }, 'third message']);
  });
}

test('without Codex the real Host turns Fast off in a running task, and after a restart sends an offline computer the missed change by itself', options, async context => {
  const { start, startTask, setOffline, turns, fastTold } = await openProfile(context, {
    mode: 'cloud', owner: 'provider-group-owner', env: { CINDY_TEST_SIGNED_IN_OWNER: 'provider-group-owner', XDT_DEVICE_ID_OVERRIDE: THIS_COMPUTER },
  });
  const group = save([LOCAL, STAND_IN_MEMBER]);

  const before = await start();
  await before.group(save([LOCAL]));
  await before.group(group);
  await startTask(before);
  await before.waitUntil(() => fastTold(STAND_IN_COMPUTER).includes(true));
  assert.deepEqual(fastTold(before.pid), []);
  setOffline(true);
  await before.group({ ...group, config: { ...group.config, allowFast: false } });
  await before.waitUntil(() => fastTold(before.pid).includes(false));
  await before.stop();
  assert.equal(fastTold(STAND_IN_COMPUTER).includes(false), false);

  setOffline(false);
  const after = await start();
  await after.waitUntil(() => fastTold(STAND_IN_COMPUTER).includes(false));
  await after.stop();
  assert.equal(turns().length, 1);
});
