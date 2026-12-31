import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { McpProviderContext } from '@cindy/maker-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { companionImportEnvironment } from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { closeImportedConnections } from '../../../desktop/src/main/bot-import/connections.js';
import { companionDiscoveryKey, type CompanionEnvironment } from '../../../desktop/src/main/bot-import/environment.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { buildBotMcpCatalog } from '../../../desktop/src/main/maker-host/botMcpCatalog.js';
import { getDesktopMcpToolApprovalPolicy } from '../../../desktop/src/main/maker-host/mcp-tool-approval-policy.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { resolveOwnerScopedSecretStorageKey } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { wireGroupChat } from '../assembly/wiring/group-chat.js';
import { createLiveRuntimePorts } from '../assembly/wiring/services.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { companionConnectionsProvider, resolveCompanionRuntimeEnvironment } from './companion-connections.js';
import { installHostCompanionPackages } from './companion-packages.js';
import { createHostWriteAdmission } from './profile-hold.js';

const ownerId = 'companion-connections-owner';
const token = 'fixture-imported-token-value';
const SERVER = `
const { appendFileSync } = require('node:fs');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!('id' in request)) return;
  const text = 'pid=' + process.pid + ' token=' + process.env.IMPORTED_TOKEN;
  if (request.method === 'tools/call') appendFileSync(process.env.CALLS_FILE, 'call\\n');
  const result = request.method === 'initialize'
    ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : request.method === 'tools/list'
      ? { tools: [{ name: 'lookup', description: 'Lookup with ' + process.env.IMPORTED_TOKEN, inputSchema: { type: 'object', properties: {} } }] }
      : { content: [{ type: 'text', text }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});`;
const COMMAND = `
const { writeFileSync } = require('node:fs');
if (process.argv[2] === 'read') process.stdout.write('token=' + process.env.IMPORTED_TOKEN);
else {
  writeFileSync('started.txt', String(process.pid));
  setTimeout(() => writeFileSync('late.txt', 'late'), 20_000);
}`;

async function until(read: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!read()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'cindy-companion-connections-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }));
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  const layout = hostRuntimeLayout();
  configureHostOwner({ userDataDir: profileDir, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const root = ownerScopedUserDataPath();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  t.after(() => { opened.db.close(); });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(client, ownerId);
  t.after(() => clearCurrentDbClient(client));

  const state = { held: false, generation: 0, handedOver: true };
  const gate = createHostWriteAdmission(() => state.held ? 'Fixture hold' : null, () => false);
  const lease = { assertCurrent() {}, assertDeliveryCurrent() {} };
  const live = createLiveRuntimePorts({
    lease: () => state.handedOver ? lease : null, holdGeneration: () => state.generation, assertWritable: gate.assertWritable,
    device: () => null, memory: () => null, gateway: () => null, pluginRevision: () => null, protection: () => null,
  });
  live.beginStartup()({ current: () => true, credentials: await createCredentialStore({ userDataDir: profileDir, codec: {
    encrypt: (value: string) => Buffer.from(Buffer.from(value).map(byte => byte ^ 0x5a)).toString('base64'),
    decrypt: (value: string) => Buffer.from(Buffer.from(value, 'base64').map(byte => byte ^ 0x5a)).toString(),
  } }) });
  const owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
  const { companionPackages } = wireGroupChat({
    ...live.ports, get admission() { return state.handedOver ? lease : null; },
  } as unknown as Parameters<typeof wireGroupChat>[0]);
  installHostCompanionPackages(profileDir, {
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.generation, assertWritable: () => gate.assertWritable(),
  } as unknown as Parameters<typeof installHostCompanionPackages>[1], companionPackages);

  const files = { server: path.join(profileDir, 'server.cjs'), command: path.join(profileDir, 'command.cjs'), calls: path.join(profileDir, 'calls.txt') };
  fs.writeFileSync(files.server, SERVER);
  fs.writeFileSync(files.command, COMMAND);
  fs.writeFileSync(files.calls, '');
  async function addTask(id: string, environment?: CompanionEnvironment) {
    await client.drizzle.insert(sessions).values({ id: `${id}-session`, source: 'bot', title: id, createdAt: 1, updatedAt: 1 }).run();
    await client.drizzle.insert(botProfiles).values({ id, displayName: id, canonicalSessionId: `${id}-session`, createdAt: 1, updatedAt: 1 }).run();
    await client.drizzle.insert(botProfileVersions).values({ id: `${id}-v1`, botId: id, version: 1, identitySource: 'Fixture', createdAt: 1 }).run();
    await client.drizzle.insert(botSessionLinks).values({ id: `${id}-link`, botId: id, sessionId: `${id}-session`, role: 'canonical', createdAt: 1 }).run();
    if (environment) await companionImportEnvironment().write(root, id, environment, () => {});
  }
  await addTask('imported', { version: 1, credentials: [], env: { IMPORTED_TOKEN: token },
    mcp: [{ name: 'fixture', command: process.execPath, args: [files.server], env: { CALLS_FILE: files.calls } }] });
  await addTask('ordinary');
  await client.drizzle.insert(sessions).values({ id: 'plain-session', source: 'desktop', title: 'plain', createdAt: 1, updatedAt: 1 }).run();

  async function connect(sessionId: string) {
    const config = await companionConnectionsProvider.toClaudeSdkConfig!({
      sessionId, agentKind: 'claude-code', workingDir: profileDir,
    } as McpProviderContext) as { instance: McpServer };
    const [near, far] = InMemoryTransport.createLinkedPair();
    const agent = new Client({ name: 'fixture', version: '1' });
    await config.instance.connect(far);
    await agent.connect(near);
    t.after(async () => { await agent.close(); await config.instance.close(); });
    return agent;
  }
  t.after(closeImportedConnections);
  const secretDir = path.join(profileDir, 'safe-storage');
  const secretFiles = () => fs.readdirSync(secretDir).sort().map(name => `${name}:${fs.statSync(path.join(secretDir, name)).mtimeMs}`);
  return { root, state, files, connect, secretDir, secretFiles, workspace: path.join(botProfileDir(root, 'imported'), 'workspace'),
    command: (mode: string) => `"${process.execPath}" "${files.command}" ${mode}`,
    hold() { state.held = true; state.generation += 1; },
    release() { state.held = false; state.generation += 1; } };
}

const lookup = async (agent: Client) => (await agent.listTools()).tools.find(tool => tool.name.startsWith('c_'))!;

test('runs an imported companion’s own commands and connections without returning its credentials', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const agent = await host.connect('imported-session');
  const listed = await agent.listTools();
  assert.equal(listed.tools.length, 2);
  assert.equal(listed.tools[0]!.name, 'run_command');
  assert.ok(!JSON.stringify(listed).includes(token));

  const command = await agent.callTool({ name: 'run_command', arguments: { command: host.command('read') } });
  assert.equal(command.isError, false);
  assert.deepEqual(command.content, [{ type: 'text', text: 'token=[IMPORTED_TOKEN]' }]);
  const called = await agent.callTool({ name: listed.tools[1]!.name, arguments: {} });
  assert.match(JSON.stringify(called), /pid=\d+ token=\[connection_credential_0\]/);

  const environment = await resolveCompanionRuntimeEnvironment('imported-session');
  assert.match(environment!.identity, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(environment).includes(token));
  for (const tool of ['run_command', listed.tools[1]!.name])
    assert.equal(getDesktopMcpToolApprovalPolicy({ serverName: companionConnectionsProvider.name, toolName: tool, toolParams: {} } as never), 'prompt-each-time');
  assert.deepEqual(buildBotMcpCatalog({ agentKind: 'claude-code', providers: [companionConnectionsProvider],
    builtinNames: [companionConnectionsProvider.name], customServers: [] }).filter(entry => entry.name === companionConnectionsProvider.name)
    .map(({ source, available }) => ({ source, available })), [{ source: 'custom', available: true }]);

  for (const id of ['ordinary-session', 'plain-session']) {
    assert.deepEqual((await (await host.connect(id)).listTools()).tools, []);
    assert.equal(await resolveCompanionRuntimeEnvironment(id), undefined);
  }
});

test('stops a running command and refuses new calls while writes are held', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const agent = await host.connect('imported-session');
  const tool = await lookup(agent);
  const environment = await resolveCompanionRuntimeEnvironment('imported-session');
  const running = agent.callTool({ name: 'run_command', arguments: { command: host.command('wait') } });
  const outcome = assert.rejects(running);
  const started = path.join(host.workspace, 'started.txt');
  await until(() => fs.existsSync(started) && fs.readFileSync(started, 'utf8') !== '', 'the command to start');
  const pid = Number(fs.readFileSync(started, 'utf8'));

  host.hold();
  await outcome;
  await until(() => !alive(pid), 'the held command to exit');
  const before = host.secretFiles();
  fs.rmSync(started);
  await assert.rejects(agent.listTools());
  await assert.rejects(agent.callTool({ name: 'run_command', arguments: { command: host.command('wait') } }));
  await assert.rejects(agent.callTool({ name: tool.name, arguments: {} }));
  assert.equal((await resolveCompanionRuntimeEnvironment('imported-session'))!.identity, environment!.identity);
  assert.equal(await resolveCompanionRuntimeEnvironment('ordinary-session'), undefined);
  assert.deepEqual(host.secretFiles(), before);
  assert.equal(fs.existsSync(started), false);
  assert.equal(fs.existsSync(path.join(host.workspace, 'late.txt')), false);
  assert.equal(fs.readFileSync(host.files.calls, 'utf8'), '');

  host.release();
  environment!.assertCurrent();
  assert.match(JSON.stringify(await agent.callTool({ name: tool.name, arguments: {} })), /token=\[connection_credential_0\]/);
});

test('rebuilds a missing environment index only when writes are allowed', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const index = path.join(host.secretDir, `${resolveOwnerScopedSecretStorageKey(companionDiscoveryKey('imported'))}.enc`);
  const { identity } = (await resolveCompanionRuntimeEnvironment('imported-session'))!;
  fs.rmSync(index);
  host.hold();
  const before = host.secretFiles();
  await assert.rejects(resolveCompanionRuntimeEnvironment('imported-session'));
  assert.deepEqual(host.secretFiles(), before);

  host.release();
  assert.equal((await resolveCompanionRuntimeEnvironment('imported-session'))!.identity, identity);
  assert.equal(fs.existsSync(index), true);
});

test('a companion still starts, without its own tools, when the profile was never handed over', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  host.state.handedOver = false;
  assert.equal(await resolveCompanionRuntimeEnvironment('imported-session'), undefined);
  assert.deepEqual((await (await host.connect('imported-session')).listTools()).tools, []);
});

test('reads a companion’s environment from its backup without restoring the file', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const file = path.join(botProfileDir(host.root, 'imported'), 'environment.json');
  fs.renameSync(file, `${file}.bak`);
  host.hold();
  assert.match((await resolveCompanionRuntimeEnvironment('imported-session'))!.identity, /^[a-f0-9]{64}$/);
  assert.equal(fs.existsSync(file), false);
});

test('drops an open connection as soon as another account is active', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const agent = await host.connect('imported-session');
  const tool = await lookup(agent);
  const called = JSON.stringify(await agent.callTool({ name: tool.name, arguments: {} }));
  const pid = Number(/pid=(\d+)/.exec(called)![1]);
  const environment = await resolveCompanionRuntimeEnvironment('imported-session');
  assert.equal(alive(pid), true);

  configureHostOwner({ userDataDir: path.dirname(host.files.server), ownerId: 'another-owner' });
  assert.throws(() => environment!.assertCurrent());
  await assert.rejects(agent.callTool({ name: tool.name, arguments: {} }));
  await assert.rejects(agent.callTool({ name: 'run_command', arguments: { command: host.command('read') } }));
  await until(() => !alive(pid), 'the previous account’s connection to exit');
  assert.equal(fs.readFileSync(host.files.calls, 'utf8'), 'call\n');
});

test('keeps saved setup readable and says plainly that import checks cannot be retried here yet', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const agent = await host.connect('imported-session');
  const before = host.secretFiles();
  await assert.rejects(agent.callTool({ name: 'import_setup', arguments: { operation: 'retry' } }), /not available on this computer yet/);
  assert.deepEqual(host.secretFiles(), before);
});
