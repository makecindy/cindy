import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER,
  makeProviderBindState, makeTaskDispatch, makeWelcome, parseHookMessage, serializeHookMessage, type HookMessage,
} from '@cindy/slack-hook-protocol';
import { createLoopbackCertificate } from '../../../../packages/anthropic-compat-proxy/src/test-loopback-server.ts';
import { ownerScopedPath, dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { officialAccountFingerprint } from '../../../desktop/src/main/hook-control/accountFingerprint.js';
import { createHookBindingStore } from '../../../desktop/src/main/hook-control/bindings.js';
import { createHookRequestLedger } from '../../../desktop/src/main/hook-control/requestLedger.js';
import { createSlackHookStore } from '../../../desktop/src/main/hook-control/store.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { ownerDatabasePath } from '../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from '../agent/production-cutover.js';
import type { HostRegion } from '../auth/region-policy.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { readHostProcessEvents } from '../test-support/host-cutover-process.ts';

const OWNER_ID = 'official-identity-owner';
const CONVERSATION = 'telegram:dm:4242:g0';
const TASK = 'task-before-switch';
const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const log = { info() {}, warn() {} };

type Writer = 'desktop' | 'previous Host';
type Frame<T extends HookMessage['type']> = Extract<HookMessage, { type: T }>;

async function telegramRelay(t: TestContext, root: string) {
  const { key, cert } = await createLoopbackCertificate(['localhost']);
  const ca = path.join(root, 'relay-ca.pem');
  fs.writeFileSync(ca, cert);
  const server = createServer({ key, cert });
  const relay = new WebSocketServer({ server });
  const frames: HookMessage[] = [];
  let device: WebSocket | undefined;
  const send = (message: HookMessage) => device!.send(serializeHookMessage(message));
  relay.on('connection', (socket, request) => {
    assert.equal(request.headers.authorization, 'Bearer fixture-access-token');
    device = socket;
    socket.on('message', data => {
      const parsed = parseHookMessage(data.toString());
      if (!parsed.ok) return;
      frames.push(parsed.message);
      if (parsed.message.type !== 'hello') return;
      send(makeWelcome({ serverName: 'fixture-relay', features: [
        HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_TELEGRAM, HOOK_FEATURE_SESSION_PICKER,
      ] }));
      send(makeProviderBindState({
        provider: 'telegram', replyTo: null, state: 'confirmed', attemptId: null, bindingId: 'fixture-binding',
        principalId: '4242', principalName: 'Fixture', scopeId: 'fixture-bot', scopeName: 'fixture_bot',
        connectUrl: null, expiresAt: null, reason: null, remediationUrl: null, actions: ['revoke'],
      }));
    });
  });
  server.listen(0, 'localhost');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of relay.clients) socket.terminate();
    relay.close();
    await new Promise(resolve => server.close(resolve));
  });
  return {
    ca, frames, url: `wss://localhost:${(server.address() as AddressInfo).port}/telegram`,
    dispatch: (requestId: string, prompt: string) => send(makeTaskDispatch({
      requestId, externalKey: CONVERSATION, workspace: 'alpha', sessionId: null, prompt, source: { im: 'telegram' },
    })),
    received: <T extends HookMessage['type']>(type: T, matches: (frame: Frame<T>) => boolean = () => true) =>
      frames.filter((frame): frame is Frame<T> => frame.type === type && matches(frame as Frame<T>)),
  };
}

async function seedProfile(root: string, region: HostRegion, writer: Writer, telegramHookWsUrl: string) {
  const appData = path.join(root, 'app-data');
  const profile = path.join(appData, 'CindyHost', region);
  const project = path.join(root, 'alpha');
  const endpoints = path.join(root, 'endpoints');
  const home = path.join(root, 'home');
  const events = path.join(root, 'events');
  const ownerRoot = ownerScopedPath(profile, OWNER_ID);
  for (const dir of [ownerRoot, project, endpoints, home, events, path.join(profile, '.dev-instances')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(endpoints, region === 'cn' ? 'endpoint.json' : 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://fixture.invalid', modelAccessApiBaseUrl: 'https://fixture.invalid',
    deviceLinkApiBaseUrl: 'https://fixture.invalid', telegramHookWsUrl,
  }));
  fs.writeFileSync(path.join(ownerRoot, 'model-disable-prefs.json'), JSON.stringify({ disabledProviders: { xd: true } }));

  const layout = hostRuntimeLayout();
  const tasks = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER_ID, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  await tasks.drizzle.insert(sessions).values({
    id: TASK, title: 'Before the switch', agentKind: 'codex', workingDir: project, status: 'active', createdAt: 1, updatedAt: 1, lastActivityAt: 1,
  } as typeof sessions.$inferInsert).run();
  tasks.db.close();
  officialRecords(ownerRoot, region, writer).write(project);

  await retireDesktopTransports(profile, () => ({ dataOwnerId: OWNER_ID, generation: 1 }), () => true, async () => {});
  const initial = await captureCutoverStartup(profile, true);
  assert.ok(initial && !('linux' in initial) && !('windows' in initial));
  const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
  const seeded = await openProductionCutover(profile, initial, barrier, async () => new Map());
  assert.ok(seeded?.cutover);
  try {
    await assert.rejects(admitHostProfile(profile, layout.drizzleDir, seeded.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally {
    await seeded.release();
  }
  return { region, appData, profile, project, endpoints, home, events, ownerRoot };
}

type Seeded = Awaited<ReturnType<typeof seedProfile>>;

function officialRecords(ownerRoot: string, region: HostRegion, writer: Writer) {
  const fingerprint = writer === 'desktop' ? officialAccountFingerprint(region, OWNER_ID) : dataOwnerStorageKey(OWNER_ID);
  const connection = `slack:${fingerprint}:telegram`;
  const settings = createSlackHookStore({ filePath: path.join(ownerRoot, 'slack-hook.json'), defaultUrl: () => '',
    getAccountFingerprint: () => fingerprint, log });
  const conversations = createHookBindingStore({ filePath: path.join(ownerRoot, 'hook-bindings.json'), log });
  const requests = createHookRequestLedger({ filePath: path.join(ownerRoot, 'hook-request-ledger.json'), log });
  return {
    settings, taskOf: () => conversations.get(connection, CONVERSATION), request: (id: string) => requests.get(connection, id),
    write(project: string) {
      settings.setProviderEnabled('telegram', true);
      settings.setWorkspaces({ alpha: project });
      conversations.set(connection, CONVERSATION, TASK);
      assert.equal(requests.set({
        connectionId: connection, requestId: 'before-switch', delivery: 'sent', completedAt: Date.now(),
        ack: { requestId: 'before-switch', result: 'accepted', reason: null, sessionId: TASK, queuePosition: null },
        turnEnd: { requestId: 'before-switch', externalKey: CONVERSATION, sessionId: TASK, status: 'ok',
          finalText: 'answered before the switch', errorMessage: null, usage: { durationMs: null } },
      }), true);
    },
  };
}

function startHost(t: ReturnType<typeof lifoCleanup>, seeded: Seeded, ca: string) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|tmpdir|lang|lc_all|lc_ctype|tsx_disable_cache|cindy_test_slow_fs.*|cindy_host_sqlite_vec_path)$/i.test(key)));
  const child = spawn(process.execPath, [
    '--require', './src/test-support/exit-on-test-disconnect.cjs', '--import', 'tsx',
    ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
    '--import', './src/loaders/register-raw.mjs', '--import', './src/test-support/host-cutover-process.ts',
    'src/main.ts', 'serve', '--handover-to-host',
  ], {
    cwd: hostDir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...inherited, HOME: seeded.home, XDG_CONFIG_HOME: path.join(seeded.home, 'config'),
      XDG_CACHE_HOME: path.join(seeded.home, 'cache'), XDG_DATA_HOME: path.join(seeded.home, 'data'),
      CINDY_HOST_DATA_DIR: seeded.profile, CINDY_HOST_APP_DATA_DIR: seeded.appData, CINDY_HOST_ENDPOINT_DIR: seeded.endpoints,
      CINDY_HOST_PROCESS_EVENTS_DIR: seeded.events, CINDY_HOST_OWNER: OWNER_ID, CINDY_HOST_PORT: '0',
      CINDY_HOST_REGION: seeded.region, XDT_DEVICE_ID_OVERRIDE: 'fixture-official-identity', XDT_DISABLE_MODELS_FETCH: '1',
      GIT_NO_LAZY_FETCH: '1', NODE_EXTRA_CA_CERTS: ca },
  });
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream!.on('data', chunk => { output = (output + chunk).slice(-12_000); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const until = async (label: string, ready: () => boolean | Promise<boolean>) => {
    const deadline = performance.now() + 90_000;
    while (!await ready()) {
      assert.equal(child.exitCode, null, `Host exited before ${label}\n${output}`);
      assert.ok(performance.now() < deadline, `${label} never happened\n${output}`);
      // real-wait: the separate Host process reaches this state on its own clock.
      await delay(25);
    }
  };
  return {
    until,
    ready: () => until('Host startup', async () => {
      if (readHostEndpoint(seeded.profile)?.pid !== child.pid) return false;
      const status = await readHostProcessStatus(seeded.profile);
      return 'runtime' in status && status.runtime?.state === 'ready';
    }),
    async stop() {
      await requestHostStop(seeded.profile);
      assert.deepEqual(await exited, [0, null], output);
    },
  };
}

for (const [region, writer] of [['cn', 'desktop'], ['global', 'desktop'], ['cn', 'previous Host']] as const) {
  test(`a real ${region} Host continues the official conversations and requests the ${writer} saved`, {
    skip: process.platform !== 'darwin', timeout: 180_000,
  }, async context => {
    const t = lifoCleanup(context);
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-official-identity-process-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const relay = await telegramRelay(context, root);
    const seeded = await seedProfile(root, region, writer, relay.url);

    const host = startHost(t, seeded, relay.ca);
    await host.ready();
    await host.until('the Telegram connection', () => relay.received('hello').length > 0);

    relay.dispatch('before-switch', 'already answered');
    relay.dispatch('after-switch', 'next message');
    await host.until('both replies', () => ['before-switch', 'after-switch'].every(id =>
      relay.received('turn.end', frame => frame.payload.requestId === id).length > 0));
    assert.deepEqual(relay.received('turn.end', frame => frame.payload.requestId === 'before-switch')
      .map(frame => frame.payload.finalText), ['answered before the switch']);
    for (const id of ['before-switch', 'after-switch']) {
      const acks = relay.received('task.ack', frame => frame.payload.requestId === id).map(frame => frame.payload);
      assert.deepEqual(acks.map(({ result, sessionId }) => ({ result, sessionId })), [{ result: 'accepted', sessionId: TASK }], id);
    }
    await host.stop();
    assert.equal(readHostProcessEvents(seeded.events)[0].slowFsSeed,
      process.env.CINDY_TEST_SLOW_FS === '1' ? Number(process.env.CINDY_TEST_SLOW_FS_SEED ?? 1) : null);

    const desktop = officialRecords(seeded.ownerRoot, region, 'desktop');
    assert.equal(desktop.settings.get().telegramEnabled, true);
    assert.equal(desktop.taskOf(), TASK);
    assert.equal(desktop.request('before-switch')?.turnEnd?.finalText, 'answered before the switch');
    assert.equal(desktop.request('after-switch')?.ack.sessionId, TASK);
    const tasks = new Database(ownerDatabasePath(seeded.profile, OWNER_ID), { readonly: true });
    try {
      assert.deepEqual(tasks.prepare("SELECT id FROM sessions WHERE source IS NOT 'bot'").all(), [{ id: TASK }]);
    } finally {
      tasks.close();
    }
  });
}
