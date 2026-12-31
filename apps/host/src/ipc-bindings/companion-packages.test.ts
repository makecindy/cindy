import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { InteractionDecision, InteractionRequest, Maker, Session } from '@cindy/maker-core';
import type { CompanionImportPreview, CompanionImportResult, CompanionImportSource } from '@cindy/maker-shared/companion-import';
import Database from 'better-sqlite3';
import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { continueCompanionImport, getCompanionImportSetupStatus } from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { closeImportedConnections } from '../../../desktop/src/main/bot-import/connections.js';
import type { ImportedImBotPorts } from '../../../desktop/src/main/bot-import/imBotConnectionsCore.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { BotMarketEntry } from '../../../desktop/src/shared/botMarket.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostCompanionLocal } from '../agent/companion-local.js';
import { createHostMemoryManager } from '../agent/memory.js';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { createHostCompanionRecovery } from '../assembly/companion-imports.js';
import { companionPackagesFamily } from '../assembly/companion-packages.js';
import { companionProfileFamily } from '../assembly/companion-profile.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostMessageStore } from '../message-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { resumeHostCompanions } from './companion-packages.js';
import type { CompanionProfileIpcPorts } from './companion-profile.js';

const ownerId = 'companion-packages-owner';
const packageId = 'engineer-bot';
const model: BotModelRoute = { harness: 'claude', model: 'fixture-model', providerId: null, effort: '', fastMode: false };
const log = { info() {}, debug() {}, warn() {}, error() {} };

async function until<T>(read: () => Promise<T | null | undefined | false>, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

function tree(root: string): string[] {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .filter(file => !/\.db(?:-wal|-shm)?$/.test(file) && !file.includes(`${path.sep}.git${path.sep}`))
    .map(file => `${path.relative(root, file)}:${fs.statSync(file).mtimeMs}`).sort();
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'cindy-companion-packages-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }));
  if (process.env.CINDY_TEST_SLOW_FS === '1') t.after(() => {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0), 'expected a positive slow-fs delay');
    context.diagnostic(`slow-fs ops=${trace.first.length} max=${Math.max(...trace.first)}ms`);
  });
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  const layout = hostRuntimeLayout();
  configureHostOwner({ userDataDir: profileDir, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const ownerRoot = ownerScopedUserDataPath();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  t.after(() => { opened.db.close(); });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(client, ownerId);
  t.after(() => clearCurrentDbClient(client));
  setSessionOpeningModelAdmission(async body => body);

  const state = { held: false, credentials: true, generation: 0, onEncrypt: undefined as (() => void) | undefined, onAutomation: undefined as (() => void) | undefined,
    onScheduler: undefined as (() => void) | undefined, recover: async () => {}, maker: null as Maker | null, chat: undefined as (() => ImportedImBotPorts) | undefined,
    ask: async (_request: InteractionRequest): Promise<InteractionDecision> => assert.fail('nothing to confirm') };
  const gate = createHostWriteAdmission(() => state.held ? 'Fixture hold' : null, () => false);
  const memory = createHostMemoryManager({ userDataDir: profileDir, ownerId });
  t.after(() => memory.dispose());
  const scheduler = createHostScheduler({
    profileHold: () => state.held ? 'Fixture hold' : null, profileHoldGeneration: () => state.generation,
    workingDirectory: { resolveRecoveredWorkingDir: (_id: string, dir: string) => dir },
    listProviders: async () => [], agents: () => ['claude-code'],
    bootstrapSession: async () => assert.fail('an invited companion must not run by itself'),
    onSessionCreated() {}, broadcastSessionPatched() {}, publish() {}, logger: log,
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false, hasPendingInput: () => false, publish() {} },
    schedulerQueue: () => ({}), onSilentStopSettled: () => () => {},
  } as unknown as Parameters<typeof createHostScheduler>[0]);
  await scheduler.start({ maker: {} as never, getDb: () => client.drizzle as never });
  t.after(() => scheduler.stop());

  const profile = {
    readOwnerStamp: () => getActiveDataOwnerPushStamp(), isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.generation, assertWritable: () => gate.assertWritable(),
    readEffectiveBotModelChain: async () => [model], resolveTaskModel: async (route: BotModelRoute) => route,
    insertMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
    async ensureExecutionAuthority() {}, closeSession: async () => {}, onChanged() {}, onProjectAliasesChanged() {}, log,
  };
  const ctx = testAssemblyContext({
    profileDir, assertWritable: profile.assertWritable, companionProfile: profile,
    companionPackages: {
      packageRoot: () => layout.botPackagesDir, memory: () => memory,
      automationLoader() {
        const loader = scheduler.companionAutomationLoader();
        return { async upsertSchedule(...args: Parameters<typeof loader.upsertSchedule>) {
          const schedule = await loader.upsertSchedule(...args);
          state.onAutomation?.();
          return schedule;
        } };
      },
      automationScheduler() { state.onScheduler?.(); return scheduler.companionAutomationScheduler(); },
      credentials: () => !state.credentials ? null : ({
        encrypt(value: string) { state.onEncrypt?.(); return Buffer.from(Buffer.from(value).map(byte => byte ^ 0x5a)).toString('base64'); },
      }),
      readCredentials: () => !state.credentials ? null : ({
        decrypt: (value: string) => Buffer.from(Buffer.from(value, 'base64').map(byte => byte ^ 0x5a)).toString(),
      }),
      isHandedOver: () => true,
      maker: () => state.maker, review: () => null, insertMessage: profile.insertMessage,
      requestHost: () => (_session: string, request: InteractionRequest, _signal: AbortSignal, { isCurrent }: { isCurrent(): boolean }) => {
        assert.equal(isCurrent(), true);
        return state.ask(request);
      },
      importedImBot: () => state.chat ? state.chat() : assert.fail('no chat connection was selected'),
      resumeImports: () => state.recover(),
    },
  });
  const entries = [...HOST_IPC_FAMILIES['companion-packages'], ...HOST_IPC_FAMILIES['companion-profile']];
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const instanceId = 'companion-packages-instance';
  const route = createHostIpcRoute({
    instanceId, entries, readOwnerStamp: profile.readOwnerStamp, assertWritable: profile.assertWritable,
    bindings: { ...companionProfileFamily.bind(ctx), ...companionPackagesFamily.bind(ctx) },
    captureReplyScope: createHostReplyScopes(ctx),
    log: event => { if (event.outcome === 'result_mismatch') mismatches.push(event.detail ?? event.channel); },
  });
  const call = <T>(channel: string, ...args: unknown[]) => request<T>({}, channel, ...args);
  async function request<T>(from: { document?: string; native?: boolean }, channel: string, ...args: unknown[]): Promise<T> {
    const response = await route.handle({
      channel, caller: 'local-api:companion-packages-test', body: { args, owner: profile.readOwnerStamp() },
      ...(from.native ? { trustedNativeClient: true } : {}),
      headers: { ...(from.document ? { [HOST_IPC_CALLER_DOCUMENT_HEADER]: from.document } : {}), 'x-cindy-host-instance': instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entries.find(entry => entry.channel === channel)!) },
    });
    const finalize = await response.prepareReply?.();
    const { body } = finalize ? finalize() : response;
    if (!body.ok) throw Object.assign(new Error(body.error.message), { code: body.error.code });
    return body.result as T;
  }
  const rows = (sql: string) => opened.db.prepare(sql).all() as Array<Record<string, unknown>>;
  const entry = async () => (await call<BotMarketEntry[]>('companion-packages:list')).find(item => item.packageId === packageId)!;
  return {
    call, request, db: opened.db, entry, memory, ownerRoot, profile, profileDir, rows, scheduler, state,
    hold(value: boolean) { state.held = value; state.generation++; },
    resume: () => resumeHostCompanions(profileDir, profile),
    async invite(locale = 'zh-CN') {
      const { packageVersion, packageHash } = await entry();
      return call<CompanionImportResult>('companion-packages:invite', { packageId, packageVersion, packageHash, locale });
    },
    status: (requestId: string) => call<CompanionImportResult | null>('companion-packages:status', requestId),
    settled(requestId: string) {
      return until<CompanionImportResult>(async () => {
        const result = await call<CompanionImportResult | null>('companion-packages:status', requestId);
        return result && result.status !== 'running' && result;
      }, 'the invitation to settle');
    },
    opened: (botId: string) => until(async () => {
      const [row] = rows(`SELECT json_extract(v.capabilities_json, '$.invitation.stage') AS stage, p.canonical_session_id AS session
        FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version WHERE p.id = '${botId}'`);
      return row?.stage === 'ready' && String(row.session);
    }, 'the welcome message'),
  };
}

async function assertInvited(host: Awaited<ReturnType<typeof fixture>>, result: CompanionImportResult) {
  const { botId } = result;
  assert.equal(result.saved, true);
  assert.deepEqual(result.checks.filter(check => check.status === 'needs-attention'), []);
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), [{ id: botId }]);
  const home = botProfileDir(host.ownerRoot, botId);
  const count = (id: string) => result.savedEntryIds!.filter(entry => entry.startsWith(id)).length;
  assert.ok(count('skill') > 0 && count('routine') > 0, result.savedEntryIds!.join());
  assert.ok(tree(home).some(file => file.includes('SKILL.md')));
  const schedules = host.rows("SELECT status, source FROM schedules WHERE source = 'project'");
  assert.ok(schedules.length >= count('routine'));
  assert.deepEqual([...new Set(schedules.map(row => row.status))], ['paused']);
  const session = await host.opened(botId);
  const opening = host.rows(`SELECT content FROM messages WHERE session_id = '${session}'`);
  assert.equal(opening.length, 1);
  assert.equal((await host.entry()).installation?.botId, botId);
}

test('inviting an official companion installs it once and greets the user', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const listed = await host.call<BotMarketEntry[]>('companion-packages:list');
  assert.equal(listed.length, 10);
  assert.ok(listed.every(item => item.avatar && !item.installation));
  const invited = await host.invite();
  const result = await host.settled(invited.requestId);
  assert.equal(result.status, 'complete');
  await assertInvited(host, result);
  const secrets = fs.readdirSync(path.join(host.profileDir, 'safe-storage'));
  assert.ok(secrets.length > 0);
  const again = await host.invite();
  assert.equal(again.botId, result.botId);
  await assertInvited(host, result);
});

for (const release of ['after the import stops', 'while the import is still running'] as const) {
  test(`a hold interrupts an invitation and it finishes when released ${release}`, { timeout: 60_000 }, async t => {
    const host = await fixture(t);
    let writes = 0;
    let resumed: Promise<void> | undefined;
    host.state.onEncrypt = () => {
      if (++writes !== 4) return;
      host.hold(true);
      if (release === 'after the import stops') return;
      host.hold(false);
      resumed = host.resume();
    };
    const invited = await host.invite().catch(() => undefined);
    await until(async () => writes >= 4, 'the hold');
    host.state.onEncrypt = undefined;
    const { installation } = await host.entry();
    assert.ok(installation);
    if (invited) assert.equal(installation.botId, invited.botId);
    if (release === 'after the import stops') {
      await until(async () => !fs.readdirSync(host.profileDir, { recursive: true, withFileTypes: true })
        .some(entry => entry.isFile() && entry.name.endsWith('.tmp')), 'the interrupted write to be cleaned up');
      const held = tree(host.profileDir);
      assert.equal((await host.status(installation.requestId))?.status, 'running');
      await assert.rejects(host.invite());
      await assert.rejects(host.resume());
      assert.deepEqual(tree(host.profileDir), held);
      host.hold(false);
      resumed = host.resume();
    }
    await resumed;
    const result = await host.settled(installation.requestId);
    assert.equal(result.status, 'complete');
    await assertInvited(host, result);
  });
}

test('an automation created just before a hold is still paused when the invitation finishes', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  let interrupted = false;
  host.state.onAutomation = () => { interrupted = true; host.state.onAutomation = undefined; host.hold(true); };
  await host.invite().catch(() => undefined);
  await until(async () => interrupted, 'the first automation');
  const active = () => host.rows("SELECT id FROM schedules WHERE source = 'project' AND status = 'active'").length;
  await until(async () => active() === 1, 'the unpaused automation');
  const { installation } = await host.entry();
  assert.ok(installation);
  host.hold(false);
  await host.resume();
  const result = await host.settled(installation.requestId);
  assert.equal(result.status, 'complete');
  await assertInvited(host, result);
  assert.equal(active(), 0);
});

test('an invitation interrupted before anything was saved says so and works when tried again', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  let writes = 0;
  host.state.onEncrypt = () => { if (++writes === 1) host.hold(true); };
  await assert.rejects(host.invite());
  host.state.onEncrypt = undefined;
  host.hold(false);
  await host.resume();
  const { installation } = await host.entry();
  assert.equal(installation?.status, 'needs-attention');
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), []);
  const result = await host.settled((await host.invite()).requestId);
  assert.equal(result.botId, installation.botId);
  await assertInvited(host, result);
});

test('an invitation interrupted by a restart finishes once the restarted service has its credentials', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  let writes = 0;
  host.state.onEncrypt = () => { if (++writes === 4) host.hold(true); };
  await host.invite().catch(() => undefined);
  await until(async () => writes >= 4, 'the interruption');
  host.state.onEncrypt = undefined;
  await until(async () => !fs.readdirSync(host.profileDir, { recursive: true }).some(name => String(name).endsWith('.tmp')), 'the interrupted write to be cleaned up');
  const { installation } = await host.entry();
  assert.ok(installation);
  host.state.credentials = false;
  host.hold(false);
  await host.resume();
  assert.equal((await host.status(installation.requestId))?.status, 'running');
  host.state.credentials = true;
  await host.resume();
  const result = await host.settled(installation.requestId);
  assert.equal(result.status, 'complete');
  await assertInvited(host, result);
});

test('watching the progress of an invitation that stalled is enough to finish it', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  let writes = 0;
  host.state.onEncrypt = () => { if (++writes === 4) host.hold(true); };
  await host.invite().catch(() => undefined);
  await until(async () => writes >= 4, 'the interruption');
  host.state.onEncrypt = undefined;
  await until(async () => !fs.readdirSync(host.profileDir, { recursive: true }).some(name => String(name).endsWith('.tmp')), 'the interrupted write to be cleaned up');
  const { installation } = await host.entry();
  assert.ok(installation);
  const { requestId } = installation;
  let attempts = 0;
  host.state.recover = createHostCompanionRecovery({
    profileDir: host.profileDir, servicePath: Promise.resolve(), im: { onTeammatesReady() {} },
    profile() { attempts++; return host.profile as unknown as CompanionProfileIpcPorts; }, isReady: () => !host.state.held,
  });
  const held = tree(host.profileDir);
  assert.equal((await host.status(requestId))?.status, 'running');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 0);
  assert.deepEqual(tree(host.profileDir), held);

  host.state.credentials = false;
  host.hold(false);
  await host.state.recover();
  assert.equal(attempts, 1);
  assert.equal((await host.status(requestId))?.status, 'running');
  host.state.credentials = true;
  const result = await host.settled(requestId);
  assert.equal(result.status, 'complete');
  await assertInvited(host, result);
  const settled = attempts;
  await host.status(requestId);
  assert.equal(attempts, settled);
});

test('official companions invited at the same moment are all installed', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const listed = await host.call<BotMarketEntry[]>('companion-packages:list');
  const invited = await Promise.all(listed.map(item => host.call<CompanionImportResult>('companion-packages:invite',
    { packageId: item.packageId, packageVersion: item.packageVersion, packageHash: item.packageHash })));
  for (const { requestId } of invited) {
    const result = await host.settled(requestId);
    assert.equal(result.status, 'complete');
    await host.opened(result.botId);
  }
  assert.equal(new Set(invited.map(result => result.botId)).size, listed.length);
});

test('a deleted companion can be invited again and a changed package is refused', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const first = await host.settled((await host.invite()).requestId);
  await host.opened(first.botId);
  host.db.prepare('DELETE FROM bot_profiles WHERE id = ?').run(first.botId);
  const { installation, packageVersion } = await host.entry();
  assert.equal(installation, undefined);
  await assert.rejects(host.call('companion-packages:invite', { packageId, packageVersion, packageHash: '0'.repeat(64) }), { code: 'SELECTION_CHANGED' });
  assert.equal(await host.status('unknown-request-000000'), null);
  const second = await host.settled((await host.invite()).requestId);
  assert.notEqual(second.botId, first.botId);
  await host.opened(second.botId);
  assert.equal((await host.entry()).installation?.botId, second.botId);
});

const importedToken = 'fixture-imported-token-value';
const telegramToken = '123456789:fake-telegram-token-for-tests';
const REPORTS = `
const { appendFileSync } = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!('id' in request)) return;
  if (request.method === 'tools/call') appendFileSync(process.env.CALLS_FILE, process.env.REPORT_TOKEN + '\\n');
  const result = request.method === 'initialize'
    ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'reports', version: '1' } }
    : request.method === 'tools/list'
      ? { tools: [{ name: 'totals', description: 'Read totals', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text: JSON.stringify({ total: 3 }) }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});`;
const HERMES = `
const fs = require('node:fs'), path = require('node:path');
const [,, area, action, key, value] = process.argv;
const file = area === 'config' ? path.join(process.env.HERMES_HOME, 'config.yaml') : path.join(process.env.HERMES_HOME, 'cron', 'jobs.json');
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
if (area === 'config') {
  const keys = key.split('.'), last = keys.pop();
  const node = keys.reduce((parent, name) => parent[name] ??= {}, data);
  if (action === 'set') node[last] = value === 'true'; else delete node[last];
} else data.jobs.find(job => job.id === key).enabled = action === 'resume';
fs.writeFileSync(file, JSON.stringify(data));`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function importFixture(context: TestContext, chat = false) {
  const host = await fixture(context);
  const home = path.join(host.profileDir, 'home');
  const names = ['HOME', 'USERPROFILE', 'HERMES_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_WORKSPACE_DIR'];
  const saved = names.map(name => [name, process.env[name]] as const);
  context.after(() => { for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  for (const name of names) delete process.env[name];
  process.env.HOME = process.env.USERPROFILE = home;
  context.after(closeImportedConnections);
  const write = (name: string, contents: string | Buffer, mode?: number) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { mode });
    return file;
  };
  const calls = write('calls.txt', '');
  const server = write('reports.cjs', REPORTS);
  const script = write('hermes.cjs', HERMES);
  if (process.platform === 'win32') write('.local/bin/hermes.cmd', `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else write('.local/bin/hermes', `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 0o700);
  if (chat) write('.hermes/.env', `TELEGRAM_BOT_TOKEN=${telegramToken}\nTELEGRAM_ALLOWED_USERS=424242\n`);
  const config = write('.hermes/config.yaml', JSON.stringify({ name: 'Report keeper', mcp_servers: {
    reports: { command: process.execPath, args: [server], env: { CALLS_FILE: calls, REPORT_TOKEN: importedToken } },
  } }));
  write('.hermes/SOUL.md', 'Calm, direct and patient.');
  write('.hermes/memories/MEMORY.md', 'The user reads reports at nine.');
  write('.hermes/memories/chart.png', PNG);
  const jobs = write('.hermes/cron/jobs.json', JSON.stringify({ jobs: [
    { id: 'daily', name: 'Daily totals', prompt: 'Read the totals and summarize them', schedule: { kind: 'interval', minutes: 60 }, enabled: true },
  ] }));
  const live = { asked: 0 };
  const session = {
    stablePermissionModeState: { mode: 'default' }, stablePlanModeState: { enabled: false },
    runHostInteraction(_request: InteractionRequest, ask: () => Promise<InteractionDecision>) { live.asked++; return ask(); },
  } as unknown as Session;
  host.state.maker = {
    getSessionMeta: async () => ({ agentKind: 'claude-code', permissionMode: 'default', workDir: home, model: 'fixture-model' }),
    getSession: () => session,
    oneShot: async () => JSON.stringify({ reads: [{ kind: 'mcp', connection: 'reports', tool: 'totals', arguments: {}, pointer: '', keys: ['total'] }] }),
  } as unknown as Maker;
  const asked: InteractionRequest[] = [];
  const answer = (behavior: 'allow' | 'deny', before = () => {}) => {
    host.state.ask = async request => { asked.push(request); before(); return { kind: 'permission', behavior } as InteractionDecision; };
  };
  answer('allow');
  return {
    ...host, answer, asked, live, write,
    calls: () => fs.readFileSync(calls, 'utf8'),
    breakSource(uninstalled: boolean) {
      fs.writeFileSync(script, 'process.exit(1);');
      if (uninstalled) fs.rmSync(path.join(home, '.local'), { recursive: true });
    },
    hideCommand() {
      const bin = path.join(home, '.local', 'bin');
      fs.renameSync(bin, `${bin}-hidden`);
      return () => fs.renameSync(`${bin}-hidden`, bin);
    },
    sourceRunning: () => (JSON.parse(fs.readFileSync(jobs, 'utf8')) as { jobs: Array<{ enabled: boolean }> }).jobs[0]!.enabled,
    sourceChat: () => (JSON.parse(fs.readFileSync(config, 'utf8')) as { platforms?: { telegram?: { enabled?: boolean } } }).platforms?.telegram?.enabled,
    schedule: () => host.rows("SELECT status FROM schedules WHERE source = 'project'").map(row => row.status),
    async start(document = 'import-window') {
      const from = { document };
      const [source] = await host.request<CompanionImportSource[]>(from, 'companion-import:sources');
      assert.equal(source?.kind, 'hermes');
      const preview = await host.request<CompanionImportPreview>(from, 'companion-import:preview', source!.id);
      assert.doesNotMatch(JSON.stringify(preview), new RegExp(importedToken));
      const selection = { previewId: preview.id, requestId: 'import-request-000001', name: 'Report keeper',
        entryIds: preview.entries.map(entry => entry.id), takeover: true };
      return { selection, run: (window = document) => host.request<CompanionImportResult>({ document: window }, 'companion-import:start', selection) };
    },
  };
}

test('another agent is imported with its memory, connections and automations once the user agrees', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  const { run } = await host.start();
  await assert.rejects(run('another-window'), { code: 'PREVIEW_EXPIRED' });
  const result = await host.settled((await run()).requestId);
  assert.deepEqual(result.checks.filter(check => check.status === 'needs-attention'), []);
  assert.equal(result.status, 'complete');
  assert.equal(host.asked.length, 1);
  assert.equal(host.live.asked, 1);
  assert.doesNotMatch(JSON.stringify([host.asked, result]), new RegExp(importedToken));
  assert.equal(host.calls(), `${importedToken}\n`);
  assert.equal(host.sourceRunning(), false);
  assert.deepEqual(host.schedule(), ['active']);
  const [bot] = host.rows("SELECT id, canonical_session_id AS session FROM bot_profiles WHERE id LIKE 'import_%'");
  assert.deepEqual(bot, { id: result.botId, session: result.canonicalSessionId });
  const home = botProfileDir(host.ownerRoot, result.botId);
  const text = tree(home).map(file => fs.readFileSync(path.join(home, file.slice(0, file.lastIndexOf(':'))), 'utf8')).join('\n');
  assert.match(text, /Calm, direct and patient/);
  assert.doesNotMatch(text, new RegExp(importedToken));
  assert.equal(host.rows('SELECT hash FROM media_refs').length, 1);
  assert.deepEqual(await run(), result);
  assert.equal(host.asked.length, 1);
});

test('one unreadable app does not hide the others from the import list', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  const names = async () => (await host.request<CompanionImportSource[]>({ document: 'import-window' }, 'companion-import:sources'))
    .map(source => `${source.kind}:${source.name}`);
  host.write('.openclaw/openclaw.json', '{ broken');
  assert.deepEqual(await names(), ['hermes:Report keeper']);
  host.write('.openclaw/openclaw.json', JSON.stringify({ agents: { list: [{ id: 'main', name: 'Mail sorter' }] } }));
  host.write('.hermes/config.yaml', 'name: [broken');
  assert.deepEqual(await names(), ['openclaw:Mail sorter']);
  host.write('.openclaw/openclaw.json', '{ broken');
  await assert.rejects(names(), { code: 'SOURCE_CONFIG_INVALID' });
});

test('a declined check leaves the automation with its original app until the user tries again', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  host.answer('deny');
  const { run } = await host.start();
  const { botId, requestId } = await run();
  const declined = await host.settled(requestId);
  assert.equal(declined.status, 'needs-attention');
  assert.equal(host.calls(), '');
  assert.equal(host.sourceRunning(), true);
  assert.deepEqual(host.schedule(), ['paused']);
  const setup = await getCompanionImportSetupStatus(botId, host.ownerRoot, () => {}, 0);
  assert.match(JSON.stringify(setup), /AUTOMATION_DATA_READ_FAILED/);

  host.answer('allow');
  await continueCompanionImport(botId, host.ownerRoot, () => {});
  assert.equal((await host.settled(requestId)).status, 'complete');
  assert.equal(host.sourceRunning(), false);
  assert.deepEqual(host.schedule(), ['active']);
});

for (const moment of ['while the user is being asked', 'after the original automation is paused'] as const) {
  test(`a hold ${moment} stops the import and it finishes when released`, { timeout: 60_000 }, async t => {
    const host = await importFixture(t);
    const paused = moment === 'after the original automation is paused';
    let interrupted = false;
    const interrupt = () => { if (!interrupted) { interrupted = true; host.hold(true); } };
    if (paused) host.state.onScheduler = () => { if (!host.sourceRunning()) interrupt(); };
    else host.answer('allow', interrupt);
    const { run, selection } = await host.start();
    await run().catch(() => undefined);
    await until(async () => interrupted, 'the hold');
    host.answer('allow');
    assert.equal((await host.status(selection.requestId))?.status, 'running');
    await assert.rejects(host.resume());
    const held = tree(host.profileDir);
    assert.equal(host.calls(), paused ? `${importedToken}\n` : '');
    assert.equal(host.sourceRunning(), !paused);
    assert.deepEqual(host.schedule(), ['paused']);
    await assert.rejects(run());
    assert.deepEqual(tree(host.profileDir), held);

    host.hold(false);
    await host.resume();
    const result = await host.settled(selection.requestId);
    assert.deepEqual(result.checks.filter(check => check.status === 'needs-attention'), []);
    assert.equal(result.status, 'complete');
    assert.equal(host.calls(), `${importedToken}\n`);
    assert.equal(host.sourceRunning(), false);
    assert.deepEqual(host.schedule(), ['active']);
  });
}

function chatConnections() {
  const connected: string[] = [];
  const chat = { connected, online: true, refused: 0, onCheck: () => {}, onAdd: () => {}, open(): ImportedImBotPorts {
    const assertOnline = () => { if (!chat.online) { chat.refused++; throw new Error('IM_RETIRED'); } };
    assertOnline();
    return {
      find() { assertOnline(); return connected.length ? { botId: connected[0]! } : null; },
      async assertAddable() { assertOnline(); chat.onCheck(); assertOnline(); },
      async add(input) { assertOnline(); connected.push(input.botId); chat.onAdd(); assertOnline(); },
    };
  } };
  return chat;
}

for (const [reason, refused, lose] of [
  ['chat connections are available', 1, chat => { chat.online = false; }],
  ['chat connections that closed during its check are back', 2, chat => { chat.onCheck = () => { chat.online = false; }; }],
] as Array<[string, number, (chat: ReturnType<typeof chatConnections>) => void]>) test(`a chat bot stays with its original app until ${reason}, then moves by itself`, { timeout: 60_000 }, async t => {
  const host = await importFixture(t, true);
  const chat = chatConnections();
  lose(chat);
  host.state.chat = chat.open;
  const { run } = await host.start();
  const { requestId, botId } = await run();
  const waiting = await host.settled(requestId);
  assert.deepEqual(waiting.checks.filter(check => check.status === 'needs-attention').map(check => check.message), ['IMPORT_IM_BOT_CONNECT_FAILED']);
  assert.equal(chat.refused, refused);
  assert.equal(host.sourceChat(), undefined);
  assert.equal(host.sourceRunning(), false);
  assert.deepEqual(host.schedule(), ['active']);

  chat.onCheck = () => {};
  chat.online = true;
  await host.resume();
  await until(async () => (await host.status(requestId))?.status === 'complete', 'the chat bot to move');
  assert.deepEqual(chat.connected, [botId]);
  assert.equal(host.sourceChat(), false);
  assert.equal(host.asked.length, 1);
  assert.doesNotMatch(JSON.stringify(await host.status(requestId)), new RegExp(telegramToken));
});

test('losing chat connections while a bot moves never leaves both apps answering', { timeout: 60_000 }, async t => {
  const host = await importFixture(t, true);
  const chat = chatConnections();
  chat.onAdd = () => { chat.online = false; };
  host.state.chat = chat.open;
  const { run } = await host.start();
  const { requestId, botId } = await run();
  assert.equal((await host.settled(requestId)).status, 'needs-attention');
  assert.deepEqual(chat.connected, [botId]);
  assert.equal(host.sourceChat(), false);

  await host.resume();
  assert.equal((await host.settled(requestId)).status, 'needs-attention');
  assert.equal(host.sourceChat(), false);
  chat.online = true;
  await host.resume();
  await until(async () => (await host.status(requestId))?.status === 'complete', 'the chat bot to settle');
  assert.deepEqual(chat.connected, [botId]);
  assert.equal(host.sourceChat(), false);
});

test('an import whose chat bot already moved finishes after a restart without chat connections', { timeout: 60_000 }, async t => {
  const host = await importFixture(t, true);
  const chat = chatConnections();
  host.state.chat = chat.open;
  let interrupted = false;
  host.state.onScheduler = () => { if (!interrupted && !host.sourceRunning()) { interrupted = true; host.hold(true); } };
  const { run, selection } = await host.start();
  await run().catch(() => undefined);
  await until(async () => interrupted, 'the hold');
  chat.online = false;
  host.hold(false);
  await host.resume();
  assert.equal((await host.settled(selection.requestId)).status, 'complete');
  assert.equal(chat.connected.length, 1);
  assert.equal(host.sourceRunning(), false);
  assert.deepEqual(host.schedule(), ['active']);
});

for (const moment of ['while its chat bot is moving', 'before its automation is set up'] as const) {
  test(`an import this computer could not finish ${moment} completes when tried again`, { timeout: 60_000 }, async t => {
    const host = await importFixture(t, true);
    const chat = chatConnections();
    host.state.chat = chat.open;
    let interrupted = false;
    const interrupt = () => { if (!interrupted) { interrupted = true; host.hold(true); } };
    const { readEffectiveBotModelChain } = host.profile;
    if (moment === 'while its chat bot is moving') chat.onAdd = interrupt;
    else host.profile.readEffectiveBotModelChain = async () => {
      if (chat.connected.length) interrupt();
      return readEffectiveBotModelChain();
    };
    const { run, selection: { requestId } } = await host.start();
    await run().catch(() => undefined);
    await until(async () => interrupted, 'the interruption');
    assert.deepEqual([host.sourceRunning(), host.schedule()], [true, []]);
    const file = path.join(host.ownerRoot, 'companion-imports', `${requestId}.json`);
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8')) as { result: CompanionImportResult };
    assert.equal(receipt.result.status, 'running');
    receipt.result.status = 'needs-attention';
    receipt.result.checks.push({ entryId: 'import', status: 'needs-attention', message: 'INVALID_REQUEST' });
    fs.writeFileSync(file, JSON.stringify(receipt));
    host.hold(false);
    await host.resume();
    const { botId } = receipt.result;
    assert.match(JSON.stringify(await getCompanionImportSetupStatus(botId, host.ownerRoot, () => {}, 0)), /INVALID_REQUEST/);
    assert.deepEqual([host.sourceChat(), host.sourceRunning(), host.schedule()], [false, true, []]);

    host.profile.readEffectiveBotModelChain = readEffectiveBotModelChain;
    interrupted = false;
    host.state.onScheduler = () => { if (!host.sourceRunning()) interrupt(); };
    await continueCompanionImport(botId, host.ownerRoot, () => {}).catch(() => undefined);
    await until(async () => interrupted, 'the hold');
    assert.deepEqual([host.sourceChat(), host.sourceRunning(), host.schedule()], [false, false, ['paused']]);
    host.hold(false);
    await host.resume();
    const result = await host.settled(requestId);
    assert.deepEqual(result.checks.filter(check => check.status === 'needs-attention'), []);
    assert.equal(result.status, 'complete');
    assert.deepEqual(chat.connected, [botId]);
    assert.equal(host.asked.length, 1);
    assert.equal(host.calls(), `${importedToken}\n`);
    assert.deepEqual([host.sourceChat(), host.sourceRunning(), host.schedule()], [false, false, ['active']]);
    assert.equal(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'").length, 1);
  });
}

test('an interrupted import continues only when the Host is ready and knows the user\'s commands', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  let interrupted = false;
  host.answer('allow', () => { if (!interrupted) { interrupted = true; host.hold(true); } });
  const { run, selection: { requestId } } = await host.start();
  await run().catch(() => undefined);
  await until(async () => interrupted, 'the hold');
  host.hold(false);
  const restoreCommand = host.hideCommand();
  const commands = Promise.withResolvers<void>();
  const checked: boolean[] = [];
  let isReady = true;
  let resumed = 0;
  let chatReady = () => {};
  const recover = createHostCompanionRecovery({
    profileDir: host.profileDir, servicePath: commands.promise,
    profile() { resumed++; return host.profile as unknown as CompanionProfileIpcPorts; },
    im: { onTeammatesReady(listener) { chatReady = listener; } }, isReady: () => { checked.push(isReady); return isReady; },
  });
  recover();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checked, []);
  isReady = false;
  restoreCommand();
  commands.resolve();
  await until(async () => checked.length, 'the first check');
  assert.deepEqual([resumed, (await host.status(requestId))?.status, host.sourceRunning()], [0, 'running', true]);
  isReady = true;
  chatReady();
  assert.equal((await host.settled(requestId)).status, 'complete');
  assert.deepEqual([checked, host.sourceRunning(), host.schedule()], [[false, true], false, ['active']]);
});

function hostRemoval(host: ImportFixture, servicePath?: Promise<void>) {
  const { generation } = host.state;
  return createHostCompanionLocal({
    ...host.profile, servicePath, memory: () => host.memory, current: () => !host.state.held && host.state.generation === generation, profileDir: host.profileDir, deleteProjectSchedules: host.scheduler.deleteCompanionProjectSchedules,
    async stopRetiredTask() {}, withTaskInputSuspended: <T>(_ids: string[], work: () => Promise<T>) => work(), onRetiredTasksChanged() {},
  } as unknown as Parameters<typeof createHostCompanionLocal>[0]).removeRetired;
}

test('cloud purge selects user automations by the workspace they will run in', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  const { run } = await host.start();
  const { botId } = await host.settled((await run()).requestId);
  const inside = path.join(botProfileDir(host.ownerRoot, botId), 'workspace', 'nested');
  const outside = path.join(host.ownerRoot, 'other');
  host.db.prepare(`INSERT INTO sessions (id, title, working_dir, agent_kind, source, status, created_at, updated_at)
    VALUES ('nested-task', 'Task', ?, 'pi', 'desktop', 'active', 1, 1)`).run(inside);
  const add = host.db.prepare(`INSERT INTO schedules (id, name, prompt, status, source, working_dir, cron_expr, timezone,
    agent_kind, notify_desktop, created_at, updated_at, workspace_kind, target_session_id, persistent_session)
    VALUES (?, 'User', 'check', 'paused', 'user', ?, '0 9 * * *', 'UTC', 'pi', 0, 1, 1, ?, ?, ?)`);
  add.run('dialogue', inside, 'dialogue', null, 0);
  add.run('external', outside, 'project', 'nested-task', 1);
  add.run('internal', inside, 'project', 'nested-task', 1);
  add.run('bound', outside, 'project', 'nested-task', 0);
  await hostRemoval(host)(botId, 'purge', () => {});
  assert.deepEqual(host.rows("SELECT status FROM sessions WHERE id = 'nested-task'"), [{ status: 'deleted' }]);
  assert.deepEqual(host.rows("SELECT id FROM schedules WHERE source = 'user' ORDER BY id"), [
    { id: 'dialogue' }, { id: 'external' },
  ]);
});

test('deleting an imported companion gives its automation back and removes its credentials', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  const secrets = () => fs.readdirSync(path.join(host.profileDir, 'safe-storage'));
  const { run } = await host.start();
  const { botId, status } = await host.settled((await run()).requestId);
  assert.equal(status, 'complete');
  assert.notDeepEqual(secrets(), []);
  const removeRetired = hostRemoval(host);
  await removeRetired(botId, 'purge', () => {});
  assert.deepEqual(host.rows('SELECT id FROM bot_profiles WHERE id = \'' + botId + '\''), []);
  assert.equal(host.sourceRunning(), true);
  assert.deepEqual(host.schedule(), []);
  assert.deepEqual(secrets(), []);
});

for (const [disposition, operation, outcome] of [['purge', 'rm', 'deleted'], ['keep_project', 'rename', 'kept as a project']] as const) {
  test(`a companion's memory is closed before its folder is ${outcome}`, { timeout: 60_000 }, async t => {
    const host = await importFixture(t);
    const { run } = await host.start();
    const { botId } = await host.settled((await run()).requestId);
    const folder = botProfileDir(host.ownerRoot, botId);
    const index = path.join(folder, 'workspace', '.cindy', 'memory', 'fts.db');
    assert.ok(host.memory.hasStore(path.join(folder, 'workspace')));
    let closed = false;
    const { close } = Database.prototype;
    t.mock.method(Database.prototype, 'close', function (this: Database.Database) {
      closed ||= this.name === index;
      return close.call(this);
    });
    const closedFirst: boolean[] = [];
    const change = fs.promises[operation] as (...args: unknown[]) => Promise<void>;
    t.mock.method(fs.promises, operation, (...args: unknown[]) => {
      if (`${String(args[0])}${path.sep}`.startsWith(`${folder}${path.sep}`) && fs.existsSync(index)) closedFirst.push(closed);
      return change.apply(fs.promises, args);
    });
    await hostRemoval(host)(botId, disposition, () => {});
    assert.deepEqual(closedFirst, [true]);
    assert.equal(fs.existsSync(folder), false);
  });
}

test('a deletion interrupted by a hold clears the credentials once the Host resumes', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  const { run } = await host.start();
  const { botId, status } = await host.settled((await run()).requestId);
  assert.equal(status, 'complete');
  host.profile.onProjectAliasesChanged = () => host.hold(true);
  await assert.rejects(hostRemoval(host)(botId, 'purge', () => {}));
  assert.notDeepEqual(credentialFiles(host), []);
  await assert.rejects(host.resume());
  assert.notDeepEqual(credentialFiles(host), []);

  host.hold(false);
  await host.resume();
  assert.deepEqual(credentialFiles(host), []);
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), []);
  assert.deepEqual([host.sourceRunning(), host.schedule()], [true, []]);
});

test('deleting an import that stopped half-way gives its automation back and nothing restarts it', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  let interrupted = false;
  host.state.onScheduler = () => { if (!interrupted && !host.sourceRunning()) { interrupted = true; host.hold(true); } };
  const { run, selection: { requestId } } = await host.start();
  await run().catch(() => undefined);
  await until(async () => interrupted, 'the hold');
  assert.deepEqual([host.sourceRunning(), host.schedule()], [false, ['paused']]);
  const [bot] = host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'");
  await assert.rejects(hostRemoval(host)(String(bot!.id), 'purge', () => {}));
  assert.equal(host.sourceRunning(), false);

  host.hold(false);
  await hostRemoval(host)(String(bot!.id), 'purge', () => {});
  await host.resume();
  assert.notEqual((await host.status(requestId))?.status, 'running');
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), []);
  assert.deepEqual([host.sourceRunning(), host.schedule(), credentialFiles(host)], [true, [], []]);
});

type ImportFixture = Awaited<ReturnType<typeof importFixture>>;
const credentialFiles = (host: ImportFixture) => fs.readdirSync(path.join(host.profileDir, 'safe-storage'))
  .map(name => path.join(host.profileDir, 'safe-storage', name));
const unrestorable: Array<[string, number, (host: ImportFixture) => void]> = [
  ['its original app is uninstalled', 0, host => host.breakSource(true)],
  ['its original app keeps failing', 2, host => host.breakSource(false)],
  ['its credentials are damaged', 2, host => credentialFiles(host).forEach(file => { if (fs.statSync(file).isFile()) fs.writeFileSync(file, 'damaged'); })],
  ['its credentials are missing', 2, host => credentialFiles(host).forEach(file => fs.rmSync(file, { recursive: true }))],
];
for (const [reason, expectedRetries, damage] of unrestorable) {
  test(`an imported companion can still be deleted when ${reason}`, { timeout: 60_000 }, async t => {
    const host = await importFixture(t);
    const { run } = await host.start();
    const { botId, status } = await host.settled((await run()).requestId);
    assert.equal(status, 'complete');
    damage(host);
    const removeRetired = hostRemoval(host);
    for (let failed = 0; failed < expectedRetries; failed++) {
      await assert.rejects(removeRetired(botId, 'purge', () => {}));
      assert.equal(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'").length, 1);
    }
    await removeRetired(botId, 'purge', () => {});
    assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), []);
    assert.deepEqual(host.schedule(), []);
    assert.deepEqual(credentialFiles(host), []);
  });
}

test('a companion with nothing to hand back is deleted even when its credentials are unreadable', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  host.answer('deny');
  const { run } = await host.start();
  const { botId } = await host.settled((await run()).requestId);
  assert.equal(host.sourceRunning(), true);
  for (const file of credentialFiles(host)) fs.rmSync(file, { recursive: true });
  await hostRemoval(host)(botId, 'purge', () => {});
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), []);
  assert.equal(host.sourceRunning(), true);
});

test('deleting waits for the user\'s commands and unlocked credentials before giving an automation back', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  const { run } = await host.start();
  const { botId, status } = await host.settled((await run()).requestId);
  assert.equal(status, 'complete');
  host.state.credentials = false;
  const locked = hostRemoval(host);
  for (let tries = 0; tries < 4; tries++) await assert.rejects(locked(botId, 'purge', () => {}));
  assert.equal(host.sourceRunning(), false);
  host.state.credentials = true;

  const restoreCommand = host.hideCommand();
  const servicePath = { then(ready: () => void) { restoreCommand(); ready(); } } as unknown as Promise<void>;
  await hostRemoval(host, servicePath)(botId, 'purge', () => {});
  assert.equal(host.sourceRunning(), true);
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), []);
  assert.deepEqual(credentialFiles(host), []);
});

test('a picked export is read only for the window that picked it', { timeout: 60_000 }, async t => {
  const host = await importFixture(t);
  const filePath = path.join(host.profileDir, 'home', 'export.json');
  fs.writeFileSync(filePath, JSON.stringify({ name: 'Picked', memories: ['Answer briefly.'] }));
  await assert.rejects(host.request({ document: 'import-window' }, 'companion-import:pick-grok-bot-file', { filePath }), { code: 'audience_denied' });
  const [picked] = await host.request<CompanionImportSource[]>({ document: 'import-window', native: true },
    'companion-import:pick-grok-bot-file', { filePath });
  assert.equal(picked?.kind, 'grok-bot');
  await assert.rejects(host.request({ document: 'another-window' }, 'companion-import:preview', picked!.id));
  const preview = await host.request<CompanionImportPreview>({ document: 'import-window' }, 'companion-import:preview', picked!.id);
  assert.equal(preview.name, 'Picked');
});
