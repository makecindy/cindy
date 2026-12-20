import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../apps/desktop/src/main/authCredentialKeys.ts';
import { deriveLinuxOsCryptKey } from '../../apps/host/src/credentials/oscrypt.mjs';
import { createCredentialStore } from '../../apps/host/src/credentials/store.mjs';
import { isolatedEnv } from '../shared/packaged-env.mts';
import { candidateRecord, prepareHostPackage, type Region } from './artifacts.mts';
import { startAuthFixture, startModelFixture, writeEndpointManifest, writeFakeSecretTool } from './fixtures.mts';
import { hostCall, readStatus, startHost, stopHost, type HostRun } from './host.mts';
import { countReplies, Latch, LATCH_EVENTS, taskInput, type LatchEventName } from './latch.mts';
import { collectWindowLogs, launchWindow, prepareWindow, windowPreflight, type PackagedWindow } from './window.ts';
import { cleanupDeadline } from './window-checks.ts';
import { PendingDesktop } from './pending-desktop.ts';
import { runWindowScenario } from './window-scenario.ts';
import { appendTimeline, fail, failureKind, until, writeJsonAtomic } from './run-dir.mts';

export const KEYRING_APPLICATION = 'CindyPackagedAttach';
export const WAIT_LOCK = 'packaged-attach-wait';
export type ServeOptions = { runDir: string; hostOutput: string; desktopOutput?: string; commit: string; region: Region; deadlineS: number };
type Op = { op: string; event?: string; turn?: string; session?: string; request?: string };

export function requireFields(input: Op, ...keys: ('turn' | 'session' | 'request')[]) {
  for (const key of keys) if (!input[key]) fail('usage', `${input.op} needs --${key}`);
  return input as Op & Required<Pick<Op, 'turn' | 'session' | 'request'>>;
}

export async function serveDriver(options: ServeOptions) {
  if (options.desktopOutput) windowPreflight(process.env);
  if (!options.desktopOutput && process.platform !== 'linux') fail('environment', 'Signed-in Host runs seed the session through the Linux keyring fixture; other platforms are covered by the manual macOS run');
  const deadline = Date.now() + options.deadlineS * 1000;
  const dir = (name: string) => path.join(options.runDir, name);
  for (const name of ['home', 'profile', 'bin', 'endpoints', 'auth', 'packages', 'workspace']) await mkdir(dir(name));
  const runId = randomUUID();
  const owner = `attach-${randomBytes(4).toString('hex')}`;
  const [refreshToken, secret] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')];
  let writes = Promise.resolve();
  const latch = new Latch((event, current) => {
    const snapshot = current.snapshot();
    writes = writes.then(() => appendTimeline(options.runDir, event)).then(() => writeJsonAtomic(dir('latch.json'), snapshot));
  });
  const pkg = await prepareHostPackage(options.hostOutput, dir('packages'), options.commit, options.region);
  const desktop = options.desktopOutput ? await prepareWindow(options.desktopOutput, options.runDir, options.commit, options.region) : undefined;
  await writeJsonAtomic(dir('candidate.json'), { ...candidateRecord(runId, options.commit, pkg),
    ...(desktop ? { desktop: { version: desktop.index.version, sha256: desktop.index.archive.sha256 } } : {}) });
  const model = await startModelFixture(latch);
  const auth = await startAuthFixture(dir('auth'), owner, refreshToken);
  await writeEndpointManifest(dir('endpoints'), options.region, auth.baseUrl);
  if (process.platform !== 'darwin') {
    const seed = process.platform === 'linux'
      ? { keyPromise: Promise.resolve(deriveLinuxOsCryptKey(secret)) }
      : { electronBinary: path.join(pkg.root, JSON.parse(await readFile(path.join(pkg.root, 'release.json'), 'utf8')).electronBinary) };
    if (process.platform === 'linux') await writeFakeSecretTool(dir('bin'), KEYRING_APPLICATION, secret);
    const store = await createCredentialStore({ userDataDir: dir('profile'), ...seed });
    store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord(options.region, refreshToken));
  }
  const home = dir('home');
  const env = { ...isolatedEnv(home), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'),
    PATH: `${dir('bin')}${path.delimiter}${process.env.PATH ?? ''}`, NODE_EXTRA_CA_CERTS: auth.caFile,
    CINDY_HOST_ENDPOINT_DIR: dir('endpoints'), CINDY_HOST_DATA_DIR: dir('profile'), CINDY_HOST_APP_DATA_DIR: dir('profile'),
    CINDY_HOST_PORT: '0', CINDY_HOST_REGION: options.region, CINDY_HOST_KEYRING_APPLICATION: KEYRING_APPLICATION,
    XDT_DEVICE_ID_OVERRIDE: 'cindy-packaged-attach', XDT_DISABLE_MODELS_FETCH: '1', NODE_USE_ENV_PROXY: '1' };
  for (const key of ['CINDY_HOST_OWNER', 'XDT_USER_DATA_DIR', 'XDT_USER_DATA_DIR_EPOCH', 'XDT_ISOLATED', 'XDT_ISOLATED_NAME',
    'GITHUB_TOKEN', 'GH_TOKEN', 'NODE_DEBUG', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) delete (env as NodeJS.ProcessEnv)[key];
  if (process.platform === 'win32') Object.assign(env, { APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local') });
  const signedOut = process.platform === 'darwin';
  const launch = () => startHost(pkg.root, dir('profile'), env, dir('host.log'), deadline, signedOut);
  let host: HostRun = await launch();
  await writeJsonAtomic(dir('status-before.json'), await readStatus(dir('profile')));
  const locks = new Set<string>();
  const describeHost = () => ({ hostPid: host.pid, hostInstance: host.instanceId, hostStarted: host.started });

  if (desktop) env.CINDY_HOST_PORT = new URL(host.baseUrl).port;
  const pending = new PendingDesktop();
  let attached: PackagedWindow | undefined;
  const liveWindow = () => attached?.alive() ? attached : undefined;
  let transition: Promise<unknown> = Promise.resolve();
  function serialized<T>(op: () => Promise<T>) {
    const next = transition.then(op);
    transition = next.catch(() => {});
    return next;
  }
  const windows = {
    open: () => serialized(async () => {
      if (!desktop) return fail('usage', 'start needs --desktop for window commands');
      attached = liveWindow() ?? await launchWindow(desktop, options.runDir, env, host, deadline, pending, signedOut);
      return attached;
    }),
    get: () => liveWindow() ?? fail('usage', 'No attached Desktop'),
    close: (closeDeadline?: number) => serialized(async () => {
      await pending.reap();
      const current = attached;
      if (!current) return { exited: true };
      try {
        return await current.close(closeDeadline);
      } finally {
        if (!current.alive()) attached = undefined;
      }
    }),
  };
  const ops: Record<string, (input: Op) => Promise<unknown>> = {
    'launch-desktop': async () => (await windows.open()).receipt,
    'close-desktop': () => windows.close(),
    'window-scenario': async () => {
      try { return await runWindowScenario(options.runDir, summary, input => ops[input.op](input as Op), windows, deadline); }
      catch (error) {
        const assertion = /\bA[1-9]\b/.exec((error as Error).message)?.[0];
        await writeJsonAtomic(dir('window-result.json'), { completed: false, kind: failureKind(error), assertion });
        throw error;
      }
    },
    status: async () => ({ desktop: liveWindow()?.receipt, runId, latch: latch.snapshot(), backgroundRequests: model.background(), authRefreshes: auth.refreshes(),
      ...describeHost(), host: await readStatus(dir('profile')) }),
    release: async input => ({ requestId: input.request, released: model.release(requireFields(input, 'request').request) }),
    'lock-queue': async input => {
      requireFields(input, 'session');
      await hostCall(host, '/api/input/set-interaction-lock', { sessionId: input.session, lockId: WAIT_LOCK, locked: true }, 'A5');
      locks.add(input.session!);
      return { session: input.session, locked: true };
    },
    'release-queue': async input => {
      requireFields(input, 'session', 'turn');
      await hostCall(host, '/api/input/set-interaction-lock', { sessionId: input.session, lockId: WAIT_LOCK, locked: false }, 'A5');
      locks.delete(input.session!);
      latch.mark('queue-released', input.turn!);
      return { session: input.session, locked: false };
    },
    wait: async input => {
      if (input.event === 'attached') return until('Desktop attachment', deadline, () => liveWindow()?.receipt);
      const event = input.event as LatchEventName;
      if (!LATCH_EVENTS.includes(event)) fail('usage', `Unknown event ${input.event}`);
      if ((event === 'turn-committed' || event === 'queue-waiting') && (!input.session || !input.turn)) fail('usage', `${event} needs --session and --turn`);
      const found = await until(event, deadline, async () => {
        if (event === 'turn-committed') {
          latch.committed(input.turn!, countReplies(await hostCall(host, '/api/messages/list', { sessionId: input.session, limit: 200 }, 'A3'), input.turn!));
        }
        if (event === 'queue-waiting' && !latch.find(event, input.turn)) {
          const projection = await hostCall(host, '/api/input/projection', { sessionId: input.session }, 'A5');
          if (locks.has(input.session!) && projection?.pendingQueue?.length > 0 && latch.requests(input.turn!) === 0) latch.mark(event, input.turn!);
        }
        return latch.find(event, input.turn);
      }, 100);
      return { ...found, at: new Date().toISOString() };
    },
    'restart-host': async () => {
      const previous = describeHost();
      await stopHost(dir('profile'), host, deadline);
      host = await launch();
      return { previous, ...describeHost() };
    },
  };

  const controlToken = randomBytes(24).toString('hex');
  let stopping: Promise<unknown> | null = null;
  const server = createServer(async (request, response) => {
    let reply: { status: number; body: unknown };
    try {
      if (request.headers.authorization !== `Bearer ${controlToken}` || request.method !== 'POST') fail('usage', 'Control request rejected');
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const input = JSON.parse(raw) as Op;
      if (input.op === 'stop') {
        stopping ??= stop();
        reply = { status: 200, body: await stopping };
      } else {
        if (stopping) fail('cleanup', 'Driver is stopping');
        const op = Object.hasOwn(ops, input.op) ? ops[input.op] : fail('usage', `Unknown command ${input.op}`);
        reply = { status: 200, body: await op(input) };
      }
    } catch (error) {
      const kind = failureKind(error);
      reply = { status: 500, body: { kind, message: (error as Error).message } };
    }
    response.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
  });

  async function stop() {
    const problems: string[] = [];
    for (const hold of latch.holds.filter(item => !item.released)) model.release(hold.id);
    for (const session of locks) {
      await hostCall(host, '/api/input/set-interaction-lock', { sessionId: session, lockId: WAIT_LOCK, locked: false }, 'cleanup').catch(() => {});
    }
    await pending.stop().catch(error => problems.push((error as Error).message));
    await windows.close(cleanupDeadline(deadline)).catch(error => problems.push((error as Error).message));
    await stopHost(dir('profile'), host, cleanupDeadline(deadline)).catch(error => problems.push((error as Error).message));
    if (desktop) await collectWindowLogs(options.runDir, host.baseUrl).catch(() => problems.push('Window evidence collection failed'));
    await writes;
    await writeJsonAtomic(dir('status-after.json'), { runId, latch: latch.snapshot(), backgroundRequests: model.background(),
      authRefreshes: auth.refreshes(), ...describeHost(), host: await readStatus(dir('profile')), problems });
    await Promise.all([model.close(), auth.close()]);
    setImmediate(() => { server.closeAllConnections(); server.close(); process.exitCode = problems.length ? 7 : 0; });
    if (problems.length) fail('cleanup', problems.join('; '));
    return { stopped: true };
  }

  server.requestTimeout = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const controlUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const summary = { runId, baseUrl: host.baseUrl, modelBaseUrl: model.baseUrl, ...describeHost(), owner, taskInput: taskInput('first'), queuedInput: taskInput('queued'),
    waitCondition: { kind: 'interaction-lock', lockId: WAIT_LOCK } };
  await writeJsonAtomic(dir('driver.json'), { pid: process.pid, controlUrl, controlToken, deadline, summary });
  return summary;
}
