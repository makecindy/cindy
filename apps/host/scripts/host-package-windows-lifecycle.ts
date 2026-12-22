import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  findHostIpcEntry,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { readHostEndpoint } from '../src/control.mjs';
import { releaseCommand, holdPackagedPair, verifyPackagedHost } from './host-package-launch.ts';
import { lifecycleAccount } from './host-package-lifecycle-fixture.ts';
import { verifyExitTree, verifyStopReceipt, verifyStoppedStatus, verifySessionReadback } from './host-package-process-tree.ts';
import { cleanupFailedRun, holdOriginal, startProcessTrace } from './host-package-windows-observer.ts';

const run = promisify(execFile);
const app = fileURLToPath(new URL('..', import.meta.url));
const worker = fileURLToPath(new URL('./host-package-lifecycle-worker.ts', import.meta.url));
type Endpoint = { pid: number; instanceId: string; baseUrl: string };
type WorkerReceipt = { role: string; pid: number; port: number; nonce: string };
type Status = Endpoint & { running: boolean; runtime?: { state: string; owner: string } };
type OwnerStamp = { dataOwnerId: string; ownerGeneration: number };

const KNOWN_API_ERROR_CODES: ReadonlySet<string> = new Set([
  'internal_error',
  'unauthorized',
  'not_found',
  'origin_not_allowed',
  'host_stopping',
  'host_instance_required',
  'host_instance_changed',
  'owner_scope_changed',
  'owner_runtime_unavailable',
  'channel_unknown',
  'channel_unsupported',
  'audience_denied',
  'contract_mismatch',
  'ABORTED',
  'ALREADY_EXISTS',
  'INTERNAL',
  'INVALID_PARAMS',
  'PERMISSION_DENIED',
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'OWNER_CHANGED',
  'UNSUPPORTED_CAPABILITY',
  'HOST_PROFILE_IN_USE_BY_DESKTOP',
  'HOST_OWNER_WRITE_DRAINING',
  'HOST_PROFILE_RELEASE_FAILED',
  'HOST_TERMINAL_UNAVAILABLE',
  'TERMINAL_JOB_LIMIT',
  'TERMINAL_NOT_FOUND',
  'PROVIDER_ROUTE_UNAVAILABLE',
  'INVALID_ARGS',
]);

export const LIFECYCLE_PROVIDER_ID = 'cprov-win-lifecycle';
export const LIFECYCLE_MODEL_ID = 'fixture-model';
export const LIFECYCLE_AGENT_KIND = 'codex';

function safeApiErrorCodeFromValue(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unknown';
  const errorField = Object.hasOwn(value, 'error') ? Reflect.get(value, 'error') : undefined;
  const candidate = typeof errorField === 'string'
    ? errorField
    : errorField && typeof errorField === 'object' && !Array.isArray(errorField) && Object.hasOwn(errorField, 'code')
      ? Reflect.get(errorField, 'code')
      : undefined;
  return typeof candidate === 'string' && KNOWN_API_ERROR_CODES.has(candidate) ? candidate : 'unknown';
}

export function extractSafeApiErrorCode(bodyText: string): string {
  try {
    return safeApiErrorCodeFromValue(JSON.parse(bodyText));
  } catch {
    return 'unknown';
  }
}

export function createLifecycleHostApi(baseUrl: string, token: string, instanceId: string) {
  const post = async (pathname: string, label: string, body: unknown, extraHeaders: Record<string, string> = {}) => {
    const res = await fetch(baseUrl + pathname, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: 'Bearer ' + token,
        [HOST_INSTANCE_HEADER]: instanceId,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    let text: string;
    try {
      text = await res.text();
    } catch {
      assert.fail(`${label} returned ${res.status} (${res.ok ? 'body_read_failed' : 'unknown'})`);
    }
    if (!res.ok) {
      assert.fail(`${label} returned ${res.status} (${extractSafeApiErrorCode(text)})`);
    }
    try {
      return JSON.parse(text);
    } catch {
      assert.fail(`${label} returned ${res.status} (invalid_json)`);
    }
  };
  return {
    api: (route: string, body: unknown) => post('/api/' + route, route, body),
    ipc: async (channel: string, args: readonly unknown[], owner: OwnerStamp) => {
      const entry = findHostIpcEntry(channel);
      assert.ok(entry, `Host IPC entry missing for ${channel}`);
      const reply = await post(hostIpcPath(channel), channel, { args, owner }, {
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      });
      if (!reply || typeof reply !== 'object' || Array.isArray(reply) || Reflect.get(reply, 'ok') !== true) {
        assert.fail(`${channel} returned non-ok reply (${safeApiErrorCodeFromValue(reply)})`);
      }
      return Reflect.get(reply, 'result');
    },
  };
}

export async function registerLifecycleProvider(
  host: ReturnType<typeof createLifecycleHostApi>,
  owner: OwnerStamp,
) {
  const result = await host.ipc('maker:provider:custom:create', [
    {
      id: LIFECYCLE_PROVIDER_ID,
      name: 'Windows lifecycle fixture',
      auth: { method: 'none' },
      runtimes: {
        [LIFECYCLE_AGENT_KIND]: {
          baseUrl: 'http://127.0.0.1:9/v1',
          wireProtocol: 'openai-responses',
          models: [{ id: LIFECYCLE_MODEL_ID, name: 'Fixture model' }],
        },
      },
    },
    {},
  ], owner);
  if (!result || typeof result !== 'object' || Array.isArray(result) || Reflect.get(result, 'ok') !== true) {
    assert.fail(`maker:provider:custom:create did not confirm ok (${safeApiErrorCodeFromValue(result)})`);
  }
  return result;
}

async function until<T>(name: string, read: () => Promise<T | undefined>) {
  const limit = performance.now() + 45_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await delay(75);
  } while (performance.now() < limit);
  throw new Error('Deadline expired: ' + name);
}

async function listenerGone(base: string) {
  const socket = connect(Number(new URL(base).port), '127.0.0.1');
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(3000) });
    return undefined;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ECONNREFUSED') return true;
    if (code === 'ECONNRESET' || code === 'ABORT_ERR') return undefined;
    throw e;
  } finally { socket.destroy(); }
}

async function lifecycle(root: string, dir: string, region: 'global' | 'cn', owned: { cleanup(): Promise<unknown> }[], record: (stage: string, detail?: unknown) => void) {
  record('isolated-login');
  const nonce = randomUUID();
  const node = path.join(root, 'bin', 'node.exe');
  const cwd = path.join(dir, 'working directory');
  await mkdir(cwd);
  const { profile, owner, env, close } = await lifecycleAccount(dir, root, region);
  const challenge = async (target: WorkerReceipt, url = '/') => {
    const query = new URLSearchParams({ nonce, challenge: randomUUID() });
    const response = await fetch(`http://127.0.0.1:${target.port}${url}?${query}`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    assert.deepEqual(await response.json(), { pid: target.pid, role: target.role, nonce, challenge: query.get('challenge') });
  };
  const ready = (role: string) => until(role, async () => {
    let text;
    try { text = await readFile(path.join(cwd, role + '.json'), 'utf8'); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
    const r: WorkerReceipt = JSON.parse(text);
    assert.equal(r.nonce, nonce); assert.equal(r.role, role);
    await challenge(r);
    return r;
  });
  const startWorker = (role: string) => {
    const child = spawn(node, ['--experimental-strip-types', worker, role, cwd, nonce], { cwd, env, windowsHide: true, stdio: 'ignore' });
    child.unref();
    return once(child, 'close', { signal: AbortSignal.timeout(180_000) });
  };
  const cli = (command: ['stop'] | ['status', '--json']) => releaseCommand(root, command, cwd, env);
  const status = async (): Promise<Status> => JSON.parse(await cli(['status', '--json']));
  const supervisor = async () => {
    const { stdout } = await run(process.execPath, ['--import', 'tsx', 'scripts/host-package-background.ts', root, profile],
      { cwd: app, env, timeout: 55_000, windowsHide: true });
    return JSON.parse(stdout) as Endpoint & { launcherPid: number; started: boolean; identity: ReturnType<typeof verifyPackagedHost> };
  };
  const attach = async () => {
    const h = await supervisor();
    assert.equal(h.started, true);
    const pair = await holdPackagedPair(root, h, env);
    owned.push(pair.host, pair.launcher);
    const endpoint: Endpoint = readHostEndpoint(profile);
    assert.equal(endpoint.pid, h.pid); assert.equal(endpoint.instanceId, h.instanceId);
    await until('synthetic writer ready', async () => {
      const s = await status();
      assert.equal(s.pid, h.pid); assert.equal(s.instanceId, h.instanceId); assert.equal(s.baseUrl, endpoint.baseUrl);
      assert.ok(!['error', 'blocked'].includes(s.runtime?.state ?? ''));
      if (s.runtime?.state === 'ready') { assert.equal(s.runtime.owner, owner); return true; }
    });
    const token = (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim();
    const client = createLifecycleHostApi(endpoint.baseUrl, token, h.instanceId);
    const auth = await client.api('auth/state', {});
    assert.equal(auth.dataOwnerId, owner); assert.equal(auth.canEnterApp, true);
    assert.ok(Number.isSafeInteger(auth.ownerGeneration));
    return { ...endpoint, ...pair, launcherPid: h.launcherPid, ...client, stamp: { dataOwnerId: owner, ownerGeneration: auth.ownerGeneration } };
  };
  const stop = async (h: Endpoint) => {
    const before = await status();
    assert.equal(before.running, true); assert.equal(before.pid, h.pid); assert.equal(before.instanceId, h.instanceId);
    const stdout = await cli(['stop']);
    verifyStopReceipt(stdout);
    record('stop-accepted', { pid: h.pid, instance: h.instanceId, receipt: 'Cindy Host is stopping.' });
    await until('original endpoint removed', async () => readHostEndpoint(profile) === null ? true : undefined);
    await until('original listener closed', () => listenerGone(h.baseUrl));
    verifyStoppedStatus(await status());
    record('endpoint-revoked', { instance: h.instanceId, running: false, listener: 'refused' });
  };

  let outside: WorkerReceipt | undefined;
  let outsideExit: Promise<unknown[]> | undefined;
  record('arm-process-observer');
  let failed = false;
  const trace = await startProcessTrace(dir, env).catch(async e => { await close(); throw e; });
  try {
    outsideExit = startWorker('unrelated');
    void outsideExit.catch(() => {});
    outside = await ready('unrelated');
    const u = await holdOriginal(outside.pid, env);
    record('prove-trace-ready');
    const preflight = await startProcessTrace(dir, env);
    try {
      const exit = startWorker('preflight');
      const [control, probeChild] = await Promise.all([ready('preflight'), ready('preflight-leaf')]);
      const [original, nested] = await Promise.all([holdOriginal(control.pid, env), holdOriginal(probeChild.pid, env)]);
      await challenge(probeChild, '/exit');
      assert.equal(await nested.exited, 0);
      await challenge(control, '/exit');
      assert.equal((await exit)[0], 0);
      assert.equal(await original.exited, 0);
      verifyExitTree(await preflight.seal(u.identity.pid), original.identity, [nested.identity], u.identity, [[nested.identity, original.identity]]);
    } finally { await preflight.close(); }
    record('start-h0');
    const h = await attach();
    const { launcher, host } = h;
    record('reattach');
    const attached = await supervisor();
    assert.equal(attached.started, false); assert.equal(attached.pid, h.pid); assert.equal(attached.instanceId, h.instanceId);
    record('persist-session');
    await registerLifecycleProvider(h, h.stamp);
    const title = 'Managed stop ' + randomUUID();
    const { id } = await h.api('sessions/create', {
      title,
      workingDir: cwd,
      agentKind: LIFECYCLE_AGENT_KIND,
      model: LIFECYCLE_MODEL_ID,
      providerId: LIFECYCLE_PROVIDER_ID,
    });
    assert.ok(typeof id === 'string' && id);
    const readSeed = async (instance: typeof h) => {
      const result = await instance.api('sessions/get', { sessionId: id, owner: instance.stamp });
      verifySessionReadback(result, instance.stamp, id, title);
    };
    await readSeed(h);
    record('create-terminal-descendants');
    const terminal = 'tree-' + nonce;
    await h.api('terminal/create', { id: terminal, cwd, shellPref: 'cmd', owner: h.stamp });
    const quoted = (s: string) => { assert.doesNotMatch(s, /["%!\r\n]/); return '"' + s + '"'; };
    const command = [quoted(node), '--experimental-strip-types', quoted(worker), 'parent', quoted(cwd), nonce].join(' ');
    await h.api('terminal/write', { id: terminal, data: command + '\r', owner: h.stamp });
    const [parent, leaf] = await Promise.all([ready('parent'), ready('leaf')]);
    const [p, l] = await Promise.all([holdOriginal(parent.pid, env, true), holdOriginal(leaf.pid, env, true)]);
    await Promise.all([challenge(outside), challenge(parent), challenge(leaf)]);
    owned.push(p, l);
    record('stop-h0');
    await stop(h);
    const [hostCode, launcherCode] = await Promise.all([host.exited, launcher.exited, p.exited, l.exited]);
    assert.equal(hostCode, 0); assert.equal(launcherCode, 0);
    record('seal-and-consume-h0');
    const sealed = await trace.seal(u.identity.pid);
    const members = verifyExitTree(sealed, launcher.identity, [host.identity,p.identity,l.identity],
      u.identity, [[host.identity,launcher.identity],[p.identity,host.identity],[l.identity,p.identity]]);
    record('sealed-h0', { members, eof: sealed.eof, lost: sealed.lost });
    await challenge(outside);
    record('start-h1');
    const h1Trace = await startProcessTrace(dir, env);
    try {
      const next = await attach();
      const { host: h1, launcher: wrapper } = next;
      assert.notDeepEqual(h1.identity, host.identity); assert.notEqual(next.instanceId, h.instanceId);
      record('read-original-session', { instance: next.instanceId, pid: next.pid });
      await readSeed(next);
      await challenge(outside);
      record('stop-h1');
      await stop(next);
      assert.deepEqual(await Promise.all([h1.exited, wrapper.exited]), [0,0]);
      const sealed = await h1Trace.seal(u.identity.pid);
      const members = verifyExitTree(sealed, wrapper.identity, [h1.identity], u.identity, [[h1.identity,wrapper.identity]]);
      record('sealed-h1', { members, eof: sealed.eof, lost: sealed.lost });
    } finally { await h1Trace.close(); }
    await challenge(outside, '/exit');
    outside = undefined;
    assert.equal((await outsideExit)[0], 0);
    assert.equal(await u.exited, 0);
    return { h0: host.identity, members, endpointsWithdrawn: 2, originalSessionRead: true, unrelatedSurvived: true };
  } catch (e) { failed = true; throw e; } finally {
    try {
      await trace.close();
      if (outside) await challenge(outside, '/exit').catch(() => {});
      await close();
    } catch (e) { if (!failed) throw e; console.error('Secondary lifecycle cleanup failure', e); }
  }
}

if (import.meta.main) {
  assert.equal(process.platform, 'win32'); assert.equal(process.arch, 'x64');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  const artifact = process.env.LIFECYCLE_RECEIPT;
  assert.ok(artifact && path.isAbsolute(artifact));
  const candidate = JSON.parse(await readFile(artifact, 'utf8'));
  assert.equal(candidate.runId, process.env.GITHUB_RUN_ID);
  assert.equal(candidate.commit, process.env.GITHUB_SHA);
  assert.equal(candidate.target, 'win32-x64'); assert.match(candidate.sha256, /^[0-9a-f]{64}$/);
  assert.ok(['global','cn'].includes(candidate.region));
  assert.equal(candidate.region, process.env.DESKTOP_REGION);
  const dest = path.join(process.env.RUNNER_TEMP!, 'windows-lifecycle.json');
  await runWindowsLifecycle(candidate, dest);
}

export async function runWindowsLifecycle(candidate: {
  root: string; region: 'global' | 'cn'; commit: string; runId: string; target: 'win32-x64'; sha256: string;
}, dest: string) {
  assert.equal(process.platform, 'win32');
  assert.equal(process.arch, 'x64');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'Cindy managed stop '));
  const timeline: { ms: number; stage: string; detail?: unknown }[] = [];
  const record = (stage: string, detail?: unknown) => timeline.push({ ms: Math.round(performance.now()), stage, detail });
  const metadata = { commit: candidate.commit, region: candidate.region, sha256: candidate.sha256,
    runId: candidate.runId, target: candidate.target, os: os.release(), timeline };
  const owned: { cleanup(): Promise<unknown> }[] = [];
  try {
    const receipt = await lifecycle(candidate.root, dir, candidate.region, owned, record);
    await writeFile(dest, JSON.stringify({ status: 'passed', ...metadata, ...receipt }));
    await rm(dir, { recursive: true, force: true });
  } catch (e) {
    await cleanupFailedRun(e, owned, cleanup => writeFile(dest, JSON.stringify({ status: 'failed', ...metadata, cleanup })));
  }
}
