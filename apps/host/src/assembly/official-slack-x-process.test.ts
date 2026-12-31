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
import { WebSocketServer, type WebSocket } from 'ws';
import {
  HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_X,
  HOOK_FEATURE_SESSION_PICKER, HOOK_FEATURE_SLACK_TOOLS, makeBindState, makeProviderBindState, makeTaskDispatch, makeWelcome,
  parseHookMessage, serializeHookMessage, type HookMessage,
} from '@cindy/slack-hook-protocol';
import { createLoopbackCertificate } from '../../../../packages/anthropic-compat-proxy/src/test-loopback-server.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { officialAccountFingerprint } from '../../../desktop/src/main/hook-control/accountFingerprint.js';
import { createSlackHookStore } from '../../../desktop/src/main/hook-control/store.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from '../agent/production-cutover.js';
import type { HostRegion } from '../auth/region-policy.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { readHostProcessEvents } from '../test-support/host-cutover-process.ts';

const OWNER_ID = 'official-slack-x-owner';
const HOST_STARTUP_TIMEOUT_MS = 180_000;
const STEP_TIMEOUT_MS = 90_000;
const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const log = { info() {}, warn() {} };

function hostLogExcerpt(profile: string): string {
  const dir = path.join(profile, 'logs');
  if (!fs.existsSync(dir)) return '';
  const parts: string[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (/^\.current\.log\.\d+\.tmp$/.test(name)) continue;
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat || !stat.isFile()) continue;
    try {
      parts.push(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
  }
  return parts.join('\n')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/(?:token|secret|password)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '[redacted]')
    .slice(-8_000);
}

type Frame<T extends HookMessage['type']> = Extract<HookMessage, { type: T }>;
type Channel = 'slack' | 'x';

const CHANNELS: Record<Channel, { externalKey: string; endpointKey: string; source: { im: 'x' } | undefined }> = {
  slack: { externalKey: 'slack:T1:C1:1.1:g0', endpointKey: 'slackHookWsUrl', source: undefined },
  x: { externalKey: 'x:dm:4242:g0', endpointKey: 'xHookWsUrl', source: { im: 'x' } },
};

async function relayFor(t: TestContext, root: string, channel: Channel) {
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
      if (channel === 'slack') {
        send(makeWelcome({ serverName: 'fixture-relay', features: [HOOK_FEATURE_MULTI_TEAM, HOOK_FEATURE_SLACK_TOOLS] }));
        send(makeBindState({ bindings: [{ teamId: 'T1', teamName: 'Team One', slackUserId: 'U1', slackUserName: 'one' }] }));
        return;
      }
      send(makeWelcome({ serverName: 'fixture-relay', features: [
        HOOK_FEATURE_PROVIDER_BIND, HOOK_FEATURE_PROVIDER_PREFS, HOOK_FEATURE_PROVIDER_X, HOOK_FEATURE_SESSION_PICKER,
      ] }));
      send(makeProviderBindState({
        provider: 'x', replyTo: null, state: 'confirmed', attemptId: null, bindingId: 'fixture-binding',
        principalId: '4242', principalName: 'Fixture', scopeId: null, scopeName: null,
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
  const { externalKey, source } = CHANNELS[channel];
  return {
    ca, frames, url: `wss://localhost:${(server.address() as AddressInfo).port}/${channel}`,
    dispatch: (requestId: string, prompt: string) => send(makeTaskDispatch({
      requestId, externalKey, workspace: 'alpha', sessionId: null, prompt, ...(source && { source }),
    })),
    received: <T extends HookMessage['type']>(type: T, matches: (frame: Frame<T>) => boolean = () => true) =>
      frames.filter((frame): frame is Frame<T> => frame.type === type && matches(frame as Frame<T>)),
  };
}

async function seedProfile(root: string, region: HostRegion, channel: Channel, relayUrl: string, extraEndpoints: Record<string, string> = {}) {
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
    deviceLinkApiBaseUrl: 'https://fixture.invalid', [CHANNELS[channel].endpointKey]: relayUrl, ...extraEndpoints,
  }));
  fs.writeFileSync(path.join(ownerRoot, 'model-disable-prefs.json'), JSON.stringify({ disabledProviders: { xd: true } }));

  const layout = hostRuntimeLayout();
  const tasks = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER_ID, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  tasks.db.close();
  const settings = createSlackHookStore({ filePath: path.join(ownerRoot, 'slack-hook.json'), defaultUrl: () => '',
    getAccountFingerprint: () => officialAccountFingerprint(region, OWNER_ID), log });
  if (channel === 'slack') {
    settings.setEnabled(true);
    settings.setBindingsCache([{ teamId: 'T1', teamName: 'Team One', slackUserId: 'U1', slackUserName: 'one' }]);
  } else {
    settings.setProviderEnabled('x', true);
  }
  settings.setWorkspaces({ alpha: project });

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
  return { region, appData, profile, project, endpoints, home, events, ownerRoot, settings };
}

type Seeded = Awaited<ReturnType<typeof seedProfile>>;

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
      CINDY_HOST_REGION: seeded.region, XDT_DEVICE_ID_OVERRIDE: 'fixture-official-slack-x', XDT_DISABLE_MODELS_FETCH: '1',
      GIT_NO_LAZY_FETCH: '1', NODE_EXTRA_CA_CERTS: ca },
  });
  const spawnedAt = performance.now();
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  let output = '';
  let bootMs: number | null = null;
  let endpointMs: number | null = null;
  for (const stream of [child.stdout, child.stderr]) stream!.on('data', chunk => { output = (output + chunk).slice(-12_000); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const diagnostics = async (label: string, elapsedMs: number) => {
    let endpoint: unknown = null;
    try {
      endpoint = readHostEndpoint(seeded.profile);
    } catch (error) {
      endpoint = { error: error instanceof Error ? error.message : String(error) };
    }
    const status = await readHostProcessStatus(seeded.profile).catch(error => ({
      error: error instanceof Error ? error.message : String(error),
    }));
    const events = readHostProcessEvents(seeded.events);
    const logs = hostLogExcerpt(seeded.profile);
    return [
      `stage=${label} elapsedMs=${Math.round(elapsedMs)} bootMs=${bootMs ?? 'none'} endpointMs=${endpointMs ?? 'none'} pid=${child.pid ?? 'none'} exitCode=${child.exitCode} signalCode=${child.signalCode}`,
      `endpoint=${JSON.stringify(endpoint)}`,
      `status=${JSON.stringify(status)}`,
      `events=${JSON.stringify(events)}`,
      `stdio:\n${output.trim() || '<empty>'}`,
      `hostLogs:\n${logs.trim() || '<empty>'}`,
    ].join('\n');
  };
  const until = async (label: string, ready: () => boolean | Promise<boolean>, timeoutMs = STEP_TIMEOUT_MS) => {
    const started = performance.now();
    const deadline = started + timeoutMs;
    while (!await ready()) {
      const elapsed = performance.now() - started;
      if (child.exitCode !== null || child.signalCode !== null) {
        assert.fail(`Host exited before ${label}\n${await diagnostics(label, elapsed)}`);
      }
      if (performance.now() >= deadline) {
        assert.fail(`${label} never happened\n${await diagnostics(label, elapsed)}`);
      }
      // real-wait: the separate Host process reaches this state on its own clock.
      await delay(25);
    }
  };
  return {
    until, output: () => output,
    async ready() {
      await until('Host startup', async () => {
        if (bootMs === null && readHostProcessEvents(seeded.events).some(event => event.type === 'process_boot')) {
          bootMs = Math.round(performance.now() - spawnedAt);
        }
        if (readHostEndpoint(seeded.profile)?.pid !== child.pid) return false;
        endpointMs ??= Math.round(performance.now() - spawnedAt);
        const status = await readHostProcessStatus(seeded.profile);
        return 'runtime' in status && status.runtime?.state === 'ready';
      }, HOST_STARTUP_TIMEOUT_MS);
      const totalMs = Math.round(performance.now() - spawnedAt);
      return { totalMs, bootMs, endpointMs: endpointMs ?? totalMs, readyMs: totalMs - (endpointMs ?? totalMs) };
    },
    async stop() {
      const started = performance.now();
      await requestHostStop(seeded.profile);
      const result = await exited;
      if (result[0] !== 0 || result[1] !== null) {
        assert.deepEqual(result, [0, null], await diagnostics('Host stop', performance.now() - started));
      }
    },
  };
}

for (const [region, channel] of [['cn', 'slack'], ['global', 'slack'], ['cn', 'x'], ['global', 'x']] as const) {
  test(`a real ${region} Host connects the official ${channel} relay and accepts the task it dispatches`, {
    skip: process.platform !== 'darwin', timeout: 240_000,
  }, async context => {
    const t = lifoCleanup(context);
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-official-slack-x-process-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const relay = await relayFor(context, root, channel);
    const seeded = await seedProfile(root, region, channel, relay.url);

    const host = startHost(t, seeded, relay.ca);
    const startup = await host.ready();
    context.diagnostic(`${region}/${channel} host startup: total=${startup.totalMs}ms boot=${startup.bootMs ?? 'n/a'}ms endpoint=${startup.endpointMs}ms ready=${startup.readyMs}ms`);
    await host.until(`the ${channel} connection`, () => relay.received('hello').length > 0);

    relay.dispatch('first-message', 'hello');
    await host.until('the reply', () => relay.received('turn.end', frame => frame.payload.requestId === 'first-message').length > 0);
    const acks = relay.received('task.ack', frame => frame.payload.requestId === 'first-message').map(frame => frame.payload);
    assert.deepEqual(acks.map(({ result }) => result), ['accepted']);
    const sessionId = acks[0]!.sessionId;
    assert.ok(sessionId);
    assert.match(relay.received('turn.end')[0]!.payload.errorMessage ?? '', /no available default model/, 'the fixture has no model, so the turn ends there and not at the relay');

    relay.dispatch('first-message', 'hello');
    await host.until('the duplicate answered from the ledger', () =>
      relay.received('turn.end', frame => frame.payload.requestId === 'first-message').length > 1);
    assert.deepEqual(relay.received('task.ack', frame => frame.payload.requestId === 'first-message')
      .map(frame => frame.payload.sessionId), [sessionId, sessionId], 'a repeated request resolves to the same task');
    assert.doesNotMatch(host.output(), /Invalid URL|endpoint is not configured/);
    await host.stop();
    assert.equal(readHostProcessEvents(seeded.events)[0].slowFsSeed,
      process.env.CINDY_TEST_SLOW_FS === '1' ? Number(process.env.CINDY_TEST_SLOW_FS_SEED ?? 1) : null);
  });
}
