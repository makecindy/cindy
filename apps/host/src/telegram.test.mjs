import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createInputQueue } from './agent/input-queue.mjs';
import { createInteractionBroker } from './agent/interactions.mjs';
import { createFakeMaker } from './test-support/input-queue-maker.mjs';
import { createCredentialStore } from './credentials/store.mjs';
import { publishHostEndpoint } from './control.mjs';
import { createHostServer } from './server.mjs';
import { createHostMessageStore } from './message-store.ts';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { createHostTelegramRuntime } from './telegram-runtime.ts';
import { runTelegramCommand } from './telegram-cli.mjs';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.ts';
import { drainSessionActiveTurnWrites, markSessionTurnEnded, markSessionTurnStartedDurable } from '../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { sessions } from '../../desktop/src/main/localDb/schema.ts';
import { initLogger } from '../../desktop/src/main/logger.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop(server) {
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

async function until(read, failure = async () => '') {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await read()) return;
    await delay(15);
  }
  assert.fail('Timed out waiting for the fixture operation\n' + await failure());
}

// Integration regression. A Native CLI command through the real Host server
// must reach the same Telegram settings transport that validates and stores
// the desktop token. A loopback Bot API and synthetic owner replace only the
// platform and model, while the encrypted owner records survive a restart.
test('local Telegram management validates, receives, resumes and removes the encrypted connection', { timeout: 20_000 }, async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-telegram-test-'));
  const logDir = path.join(profile, 'logs');
  initLogger({ logDir, level: 'debug', isPackaged: true, version: 'telegram-fixture' });
  configureAppDataDir(path.join(profile, 'application-data'));
  const ownerId = 'telegram-fixture-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(client, ownerId);
  setSessionOpeningModelAdmission(async options => options);
  const dbScope = getCurrentDbClientSnapshot();
  const key = Buffer.alloc(16, 23);
  const canary = '123456:cindy_synthetic_telegram_canary';
  const rejected = '123456:cindy_synthetic_rejected_canary';
  const owner = { id: 845, is_bot: false, first_name: 'Fixture' };
  const methods = [];
  const incoming = [];
  const delivered = [];
  let conflict = false;
  let sendFailure = null;
  let runtimeCurrent = true;
  let updateId = 0;
  const fake = createServer(async (request, response) => {
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(request.url);
    let raw = '';
    for await (const part of request) raw += part;
    const payload = JSON.parse(raw || '{}');
    const method = match?.[2];
    if (!match || match[1] !== canary) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error_code: 401, description: `Invalid ${rejected}` }));
      return;
    }
    methods.push(method);
    let result = true;
    if (method === 'getMe') result = { id: 123456, is_bot: true, first_name: 'Fixture', username: 'fixture_bot' };
    if (method === 'getUpdates') {
      if (conflict) {
        response.writeHead(409, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error_code: 409, description: `Another receiver for ${canary}` }));
        return;
      }
      await delay(20);
      result = incoming.splice(0).filter(update => update.update_id >= (payload.offset ?? 0));
    }
    if (method === 'sendMessage' || method === 'sendRichMessage') {
      delivered.push(payload.rich_message?.markdown ?? payload.text);
      result = { message_id: delivered.length, chat: { id: payload.chat_id, type: 'private' } };
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, result }));
  });
  const fakeUrl = await listen(fake);
  const push = text => {
    updateId++;
    incoming.push({
      update_id: updateId,
      message: { message_id: updateId, text, date: Math.floor(Date.now() / 1000), from: owner,
        chat: { id: owner.id, type: 'private' } },
    });
  };
  await fs.writeFile(path.join(profile, 'host-api-token'), 'synthetic-local-bearer', { mode: 0o600 });
  const server = createHostServer({ token: 'synthetic-local-bearer', instanceId: 'telegram-fixture',
    telegramControl: body => telegram.control(body) });
  const addr = await listen(server);
  const removeEndpoint = publishHostEndpoint(profile, addr, 'telegram-fixture');
  let telegram, queue;
  const shutdownRuntime = async () => {
    await telegram?.close();
    await queue?.dispose();
  };
  t.after(async () => {
    await shutdownRuntime();
    removeEndpoint();
    await stop(server);
    await stop(fake);
    clearCurrentDbClient(client);
    await client.dispose();
    await fs.rm(profile, { recursive: true, force: true });
  });

  const boot = async () => {
    const credentials = await createCredentialStore({ userDataDir: profile, platform: 'linux', keyPromise: Promise.resolve(key) });
    const maker = createFakeMaker();
    maker.on = () => () => {};
    maker.getCapabilities = () => ({ permissionModes: [{ id: 'auto' }] });
    maker.getAgentAuthState = async () => ({ authenticated: true });
    maker.recyclePiRuntimeIfResourcesDrifted = async () => false;
    const createSession = maker.createSession;
    maker.createSession = async options => {
      const session = await createSession(options);
      session.setInteractionListener = () => {};
      session.getStatus = () => 'active';
      session.hasStartedClosing = () => false;
      const send = session.send;
      session.send = async (message, options) => {
        const failure = sendFailure;
        if (!failure) return send(message, options);
        sendFailure = null;
        const previous = session.generation;
        // Session.send reserves a generation, then rolls it back if no provider accepts the turn.
        try {
          options.onTurnReserved?.(++session.generation);
          await options.beforeProviderStart();
          assert.equal(queue.isTurnRunning(session.id), true);
          if (failure === 'throw') throw new Error('Synthetic pre-dispatch error');
          return { accepted: false, reason: 'provider-rejected-before-dispatch' };
        } finally {
          session.generation = previous;
        }
      };
      return session;
    };
    maker.onSent(id => {
      const session = maker.getSession(id);
      const answer = `Fixture reply for ${JSON.stringify(session.sent.at(-1))}`;
      setImmediate(() => {
        session.emit({ type: 'text', data: { text: answer, isFinal: true } });
        session.emit({ type: 'done', data: {} });
      });
    });
    const hub = { publish() {} };
    const createMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: hub.publish });
    const interactions = createInteractionBroker({ hub });
    queue = createInputQueue({
      getMaker: () => maker, hub, interactions, getOwner: getCurrentDbClientSnapshot,
      readSession: async id => (await client.drizzle.select().from(sessions).where(eq(sessions.id, id)).limit(1))[0],
      admitLocalRoute: async () => {},
      persistMessage: createMessage,
      markStarted: markSessionTurnStartedDurable,
      async markEnded(id, endedAt) {
        markSessionTurnEnded(id, endedAt);
        await drainSessionActiveTurnWrites(id);
      },
    });
    telegram = await createHostTelegramRuntime({
      profileDir: profile, ownerId, owner: dbScope, ownerRoot: path.dirname(opened.dbPath), credentials,
      isCurrent: () => runtimeCurrent && getCurrentDbClientSnapshot() === dbScope,
      assertWritable() {}, maker, input: queue, interactions,
      selection: {
        imSessionControl: {
          registerSwitchedSessionVendorOptionsResolver: () => () => {},
          readPendingAgentSwitchRoute: () => undefined,
        },
        async applyPendingAgentSwitch() {},
      },
      autoReview: { oneShot: {} },
      listProviders: async () => [{
        id: 'xd', name: 'Cindy AI', connected: true, source: 'builtin', auth: { method: 'managed' },
        agents: ['claude-code'],
        routing: { 'claude-code': { upstream: 'https://fixture.invalid', authStrategy: 'gateway-key' } },
        models: { 'claude-code': [{
          id: 'claude-opus-4-8', displayName: 'Fixture model', mode: 'chat', contextWindow: 200_000,
          efforts: ['high', 'xhigh'], defaultEffort: 'high',
        }] },
      }],
      listPluginEngineViews: () => [],
      readGatewayKey: () => 'synthetic-gateway-key',
      pendingHandoff: { peek: () => undefined, consume() {} }, createMessage,
      publish: hub.publish, sessionCreated() {},
      fetch: (input, init) => fetch(fakeUrl + new URL(input).pathname, init),
    });
    telegram.start();
  };
  const cli = (args, token) => runTelegramCommand(profile, args, Readable.from(token ? [token + '\n'] : []));
  const hasNoCanary = value => ![canary, rejected].some(secret => {
    const serialized = JSON.stringify(value);
    return serialized.includes(secret) || serialized.includes(encodeURIComponent(secret));
  });
  const readTestLog = async () => {
    const files = (await fs.readdir(logDir)).filter(name => name.startsWith('main-') && name.endsWith('.log'));
    const lines = (await Promise.all(files.map(name => fs.readFile(path.join(logDir, name), 'utf8')))).join('\n');
    return lines.replaceAll(canary, '[redacted]').replaceAll(rejected, '[redacted]').slice(-5000);
  };

  await boot();
  const auth = { authorization: 'Bearer synthetic-local-bearer' };
  for (const [headers, expected] of [
    [{}, 401],
    [auth, 428],
    [{ ...auth, 'x-cindy-host-instance': 'old-instance' }, 409],
    [{ ...auth, 'x-cindy-host-instance': 'telegram-fixture', origin: 'http://127.0.0.1' }, 403],
  ]) {
    const response = await fetch(addr + '/control/telegram', {
      method: 'POST', headers, body: JSON.stringify({ action: 'connect', token: canary }),
    });
    assert.equal(response.status, expected);
    assert.ok(hasNoCanary(await response.json()), 'Rejected request exposed a credential');
  }
  assert.equal(methods.length, 0);
  assert.equal((await cli(['list'])).status.kind, 'idle');
  const invalid = await cli(['connect', String(owner.id)], rejected);
  assert.equal(invalid.saveErrorStatus.code, 'invalid-token');
  assert.ok(hasNoCanary(invalid), 'Rejected status carried a credential');
  await assert.rejects(cli(['connect', String(owner.id), rejected], canary), /Usage/);
  const configured = await cli(['connect', String(owner.id)], canary);
  assert.equal(configured.status.kind, 'connected');
  assert.ok(hasNoCanary(configured), 'Connected status carried a credential');
  assert.deepEqual(await telegram.listAdoptable(), { bots: [{ channel: 'telegram', identity: '@fixture_bot' }] });
  const secretDir = path.join(profile, 'safe-storage');
  const names = await fs.readdir(secretDir);
  assert.ok(names.some(name => name.endsWith('telegram-bot-token.enc')));
  for (const name of names) {
    assert.ok(hasNoCanary(await fs.readFile(path.join(secretDir, name), 'utf8')), 'Persisted IM data includes a clear credential');
  }

  push('first');
  await until(() => delivered.some(text => text.includes('Fixture reply for') && text.includes('first')), readTestLog);
  assert.equal(opened.db.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'telegram'").get().count, 1);
  assert.equal(opened.db.prepare("SELECT count(*) AS count FROM messages WHERE role = 'user'").get().count, 1);
  const { id: taskId } = opened.db.prepare("SELECT id FROM sessions WHERE source = 'telegram'").get();
  // Same production ingress and queue as above. A provider rejection or a
  // throw after the start marker, with no terminal event, must release this task.
  // Without cleanup, the failure reaches Telegram but the next input waits forever.
  for (const failure of ['reject', 'throw']) {
    await until(() => !queue.isTurnRunning(taskId), readTestLog);
    const before = delivered.length;
    sendFailure = failure;
    push(`rejected ${failure}`);
    await until(() => sendFailure === null && delivered.length > before, readTestLog);
    assert.equal(queue.isTurnRunning(taskId), false, `a rejected ${failure} left the Host task running`);
    const { active_turn_started_at: started, last_turn_ended_at: ended } = opened.db
      .prepare('SELECT active_turn_started_at, last_turn_ended_at FROM sessions WHERE id=?').get(taskId);
    assert.ok(started > 0 && ended >= started, 'the durable turn end must cover the abandoned start');
    push(`next accepted ${failure}`);
    await until(() => delivered.some(text => text.includes('Fixture reply for') && text.includes(`next accepted ${failure}`)), readTestLog);
  }
  await shutdownRuntime();
  await boot();
  await until(async () => (await cli(['list'])).status.kind === 'connected');
  push('after restart');
  await until(() => delivered.some(text => text.includes('Fixture reply for') && text.includes('after restart')), readTestLog);
  conflict = true;
  await until(async () => (await cli(['list'])).status.kind === 'conflict');
  assert.equal((await cli(['offline'])).status.kind, 'offline');
  assert.equal((await telegram.listAdoptable()).bots.length, 1);
  conflict = false;
  assert.equal((await cli(['online'])).status.kind, 'connected');
  assert.equal((await cli(['remove'])).status.kind, 'idle');
  await shutdownRuntime();
  await boot();
  await delay(50);
  const before = methods.length;
  push('after removal');
  assert.equal((await cli(['list'])).status.kind, 'idle');
  assert.deepEqual(await telegram.listAdoptable(), { bots: [] });
  await delay(75);
  assert.equal(methods.length, before);
  assert.ok(delivered.every(text => !text.includes('after removal')));
  // A pending profile-release callback can arrive after sign-out retires the owner.
  await telegram.pause();
  runtimeCurrent = false;
  assert.doesNotThrow(() => telegram.start());
  runtimeCurrent = true;
  for (const filename of await fs.readdir(logDir)) {
    if (!filename.endsWith('.log') && !filename.endsWith('.ndjson')) continue;
    assert.ok(hasNoCanary(await fs.readFile(path.join(logDir, filename), 'utf8')), 'Log includes a Telegram credential');
  }
});
