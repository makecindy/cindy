import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../desktop/src/main/authCredentialKeys.ts';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../src/control.mjs';
import { createCredentialStore } from '../src/credentials/store.mjs';
import { cleanupFailedRun, holdOriginal } from './host-package-windows-observer.ts';
import {
  LIFECYCLE_AGENT_KIND,
  LIFECYCLE_MODEL_ID,
  LIFECYCLE_PROVIDER_ID,
  createLifecycleHostApi,
  extractSafeApiErrorCode,
  registerLifecycleProvider,
} from './host-package-windows-lifecycle.ts';
import { verifyExitTree, verifyStopReceipt, verifyStoppedStatus, verifySessionReadback } from './host-package-process-tree.ts';
import type { ProcessBirth, ProcessRecord, SealedTrace } from './host-package-process-tree.ts';

const wrapper = { pid: 11, birth: '101' };
const host = { pid: 12, birth: '102' };
const terminal = { pid: 13, birth: '103' };
const shell = { pid: 14, birth: '104' };
const late = { pid: 15, birth: '150' };
const survivor = { pid: 16, birth: '151' };
const unrelated = { pid: 20, birth: '99' };
const start = (process: ProcessBirth, parent: number) => ({ ...process, parent });
const exit = (process: ProcessBirth, time: number) => ({ ...process, exit: String(time) });
const records: ProcessRecord[] = [
  start(wrapper, 8), start(host, wrapper.pid), start(terminal, host.pid), start(shell, terminal.pid),
  exit(shell, 160), exit(terminal, 180), exit(host, 190), exit(wrapper, 199),
];
const pairs: [ProcessBirth,ProcessBirth][] = [[host,wrapper],[terminal,host],[shell,terminal]];
const check = (changes: Partial<SealedTrace> = {}) => verifyExitTree({
  eof: true, lost: [0,0,0], records: structuredClone(records), live: [unrelated], ...changes,
}, wrapper, [host,terminal,shell], unrelated, pairs);

test('lifecycle worker returns only valid challenges with a JSON response', { timeout: 10000 }, async context => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lifecycle-worker-'));
  const signal = AbortSignal.timeout(5000);
  const nonce = randomUUID();
  const challenge = randomUUID();
  const receiptName = 'unrelated.json';
  const ready = (async () => {
    for await (const event of watch(dir, { signal })) {
      if (event.eventType === 'rename' && event.filename === receiptName) {
        return JSON.parse(await readFile(path.join(dir, receiptName), 'utf8'));
      }
    }
    throw new Error('Lifecycle worker receipt was not published');
  })();
  const workerFile = fileURLToPath(new URL('./host-package-lifecycle-worker.ts', import.meta.url));
  const child = spawn(process.execPath, ['--experimental-strip-types', workerFile, 'unrelated', dir, nonce], { stdio: ['pipe', 'ignore', 'ignore'] });
  const closed = once(child, 'close');
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    try { await closed; } finally { await rm(dir, { recursive: true, force: true }); }
  });
  const { pid, port, role } = await Promise.race([ready, closed.then(() => { throw new Error('Lifecycle worker exited before readiness'); })]);
  const request = (route: string, query: URLSearchParams) => fetch('http://127.0.0.1:' + port + route + '?' + query,
    { headers: { connection: 'close' }, signal });
  const invalid = await request('/exit', new URLSearchParams({ nonce, challenge: 'not-a-uuid' }));
  assert.equal(invalid.status, 400);
  assert.equal(await invalid.text(), '');
  const response = await request('/exit', new URLSearchParams({ nonce, challenge }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await response.json(), { pid, role, nonce, challenge });
  assert.deepEqual(await closed, [0, null]);
});

test('lifecycle worker exits automatically when parent stdin closes or max lifetime expires', { timeout: 10000 }, async context => {
  const workerFile = fileURLToPath(new URL('./host-package-lifecycle-worker.ts', import.meta.url));

  const pipeDir = await mkdtemp(path.join(os.tmpdir(), 'lifecycle-worker-pipe-'));
  const pipeSignal = AbortSignal.timeout(5000);
  const pipeNonce = randomUUID();
  const pipeReady = (async () => {
    for await (const event of watch(pipeDir, { signal: pipeSignal })) {
      if (event.eventType === 'rename' && event.filename === 'unrelated.json') {
        return JSON.parse(await readFile(path.join(pipeDir, 'unrelated.json'), 'utf8'));
      }
    }
    throw new Error('Lifecycle worker receipt was not published');
  })();
  const piped = spawn(process.execPath, ['--experimental-strip-types', workerFile, 'unrelated', pipeDir, pipeNonce], { stdio: ['pipe', 'ignore', 'ignore'] });
  const pipedClosed = once(piped, 'close');
  context.after(async () => {
    if (piped.exitCode === null && piped.signalCode === null) piped.kill();
    try { await pipedClosed; } finally { await rm(pipeDir, { recursive: true, force: true }); }
  });
  await Promise.race([pipeReady, pipedClosed.then(() => { throw new Error('Lifecycle worker exited before readiness'); })]);
  piped.stdin.end();
  assert.deepEqual(await pipedClosed, [0, null]);

  const ttlDir = await mkdtemp(path.join(os.tmpdir(), 'lifecycle-worker-ttl-'));
  const ttlSignal = AbortSignal.timeout(5000);
  const ttlNonce = randomUUID();
  const ttlReady = (async () => {
    for await (const event of watch(ttlDir, { signal: ttlSignal })) {
      if (event.eventType === 'rename' && event.filename === 'unrelated.json') {
        return JSON.parse(await readFile(path.join(ttlDir, 'unrelated.json'), 'utf8'));
      }
    }
    throw new Error('Lifecycle worker receipt was not published');
  })();
  const timed = spawn(process.execPath, ['--experimental-strip-types', workerFile, 'unrelated', ttlDir, ttlNonce], {
    stdio: 'ignore',
    env: { ...process.env, CINDY_LIFECYCLE_WORKER_MAX_LIFETIME_MS: '300' },
  });
  const timedClosed = once(timed, 'close');
  context.after(async () => {
    if (timed.exitCode === null && timed.signalCode === null) timed.kill();
    try { await timedClosed; } finally { await rm(ttlDir, { recursive: true, force: true }); }
  });
  await Promise.race([ttlReady, timedClosed.then(() => { throw new Error('Lifecycle worker exited before readiness'); })]);
  assert.deepEqual(await timedClosed, [0, null]);
});

test('managed stop requires the stopping receipt and a determinate stopped status', () => {
  verifyStopReceipt('Cindy Host is stopping.\r\n');
  verifyStoppedStatus({ running: false, authenticated: true });
  for (const text of ['', 'Cindy Host is not running.', 'Cindy Host is stopping.\nCindy Host is not running.']) {
    assert.throws(() => verifyStopReceipt(text));
  }
  for (const running of [true, null, undefined]) assert.throws(() => verifyStoppedStatus({ running }));
});

test('handle exit is provisional until EOF includes a late short-lived parent and its last child', () => {
  assert.throws(() => check({ eof: false }), /fully consumed/);
  const deliveredLast = [start(survivor,late.pid), exit(late,159), start(late,shell.pid)];
  assert.throws(() => check({ records: [...records,...deliveredLast], live: [unrelated,survivor] }), /No exit/);
  const members = check({ records: [...records,exit(survivor,175),...deliveredLast] });
  assert.equal(members.length, 6);
  for (const lost of [[1,0,0],[0,1,0],[0,0,1]]) assert.throws(() => check({ lost }), /lost/);
});

test('original handles and process lifetimes distinguish a reused PID or an unrelated process', () => {
  assert.equal(check().length, 4);
  assert.throws(() => check({ live: [unrelated,shell] }), /contradicts/);
  assert.throws(() => check({ live: [unrelated,{ pid: shell.pid, birth: 'unknown' }] }), /Unverified/);
  assert.throws(() => check({ live: [] }), /Unrelated/);
  for (const p of [host,shell]) assert.throws(() => check({ records: records.filter(r => !(r.pid === p.pid && r.exit)) }), /No exit/);
  assert.throws(() => check({ records: [...records,start({pid: host.pid,birth: '103'},8)] }), /Ambiguous parent/);
  const newHost = { ...host, birth: '201' };
  const another = { pid: 30, birth: '202' };
  assert.equal(check({ records: [...records,start(newHost,8),start(another,newHost.pid)], live: [unrelated,newHost,another] }).length, 4);
  assert.throws(() => check({ records: records.map(r => r.parent === terminal.pid ? { ...r, parent: unrelated.pid } : r) }), /outside/);
  assert.throws(() => check({ records: [...records,exit(survivor,175)] }), /unmatched/);
});

test('restart reads the original owner, server id and title even if another session has the same title', () => {
  const owner = { dataOwnerId: 'synthetic', ownerGeneration: 3 };
  const session = { id: 'original-id', title: 'original-title' };
  const read = (result: Parameters<typeof verifySessionReadback>[0]) =>
    verifySessionReadback(result, owner, session.id, session.title);
  read({ owner, session });
  assert.throws(() => read({ owner, session: { ...session, id: 'new-id' } }), /replaced/);
  assert.throws(() => read({ owner, session: { ...session, title: 'new-title' } }), /title/);
  assert.throws(() => read({ owner: { ...owner, dataOwnerId: 'other' }, session }), /owner/);
});

const owner = { dataOwnerId: 'synthetic', ownerGeneration: 1 };
for (const [stage, action] of Object.entries({
  stop: () => verifyStopReceipt('Cindy Host is not running.'),
  readback: () => verifySessionReadback({ owner, session: { id: 'replacement', title: 'seed' } }, owner, 'original', 'seed'),
})) {
  test('failed ' + stage + ' preserves the original failure and cleans the owned process', { timeout: 20000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = once(child, 'exit');
    await once(child, 'spawn');
    const records: (string[] | undefined)[] = [];
    try {
      const originalHandle = process.platform === 'win32' ? await holdOriginal(child.pid!, process.env, true) : undefined;
      assert.ok(child.exitCode === null && child.signalCode === null);
      let original: unknown;
      await assert.rejects(async () => {
        try { action(); } catch (e) {
          original = e;
          await cleanupFailedRun(e, [{ async cleanup() {
            assert.deepEqual(records, [undefined]);
            if (originalHandle) await originalHandle.cleanup(); else child.kill();
            await exited;
          } }], async result => { records.push(result); });
        }
      }, e => e === original);
      assert.deepEqual(records, [undefined, ['fulfilled']]);
      assert.ok(child.signalCode !== null || child.exitCode !== null);
    } finally { child.stdin.end(); await exited; }
  });
}

test('extractSafeApiErrorCode keeps whitelisted codes and drops raw body and sensitive fields', { timeout: 10000 }, async t => {
  assert.equal(
    extractSafeApiErrorCode(JSON.stringify({ error: 'internal_error', message: 'Bearer secret-token leaked', stderr: 'raw stack' })),
    'internal_error',
  );
  assert.equal(
    extractSafeApiErrorCode(JSON.stringify({ ok: false, error: { code: 'INVALID_PARAMS', message: 'sensitive /Users/secret' } })),
    'INVALID_PARAMS',
  );
  assert.equal(
    extractSafeApiErrorCode(JSON.stringify({ error: 'owner_scope_changed' })),
    'owner_scope_changed',
  );
  const identifierMarker = 'synthetic_marker_' + randomUUID().replace(/-/g, '').slice(0, 12);
  for (const raw of [
    '',
    '<html>500 Bearer super-secret-token</html>',
    'null',
    '[]',
    '123',
    '{}',
    JSON.stringify({ message: 'only-message-no-error' }),
    JSON.stringify({ error: '' }),
    JSON.stringify({ error: identifierMarker }),
    JSON.stringify({ ok: false, error: { code: identifierMarker } }),
    JSON.stringify({ error: 'owner.scope:v1-changed_2' }),
    JSON.stringify({ error: 'has space secret' }),
    JSON.stringify({ error: 'line1\nline2' }),
    JSON.stringify({ error: 'path/with/slash' }),
    JSON.stringify({ error: 'tok=abc==' }),
    JSON.stringify({ error: 'a'.repeat(65) }),
    JSON.stringify({ error: 500 }),
    JSON.stringify({ error: [] }),
    JSON.stringify({ error: { code: '' } }),
    JSON.stringify({ error: { code: 'Bearer secret' } }),
    '{"__proto__":{"error":"internal_error"}}',
  ]) {
    assert.equal(extractSafeApiErrorCode(raw), 'unknown', raw);
  }

  const secret = 'sensitive-body-token-' + randomUUID();
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/sessions/create') {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: 'internal_error', message: secret }));
      return;
    }
    if (req.url === '/api/unlisted/top') {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: identifierMarker, message: secret }));
      return;
    }
    if (req.url === '/api/ok/non-json') {
      res.statusCode = 200;
      res.end(`SECRET_PREFIX ${secret} not-valid-json`);
      return;
    }
    if (req.url === '/api/ipc/maker%3Aprovider%3Acustom%3Aupdate') {
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: { code: identifierMarker, message: secret } }));
      return;
    }
    if (req.url === '/api/ipc/maker%3Aprovider%3Acustom%3Adelete') {
      res.statusCode = 200;
      res.end(`NON_JSON_IPC ${secret}`);
      return;
    }
    if (req.url?.startsWith('/api/ipc/')) {
      res.statusCode = 400;
      res.end(JSON.stringify({ ok: false, error: { code: 'INVALID_PARAMS', message: secret } }));
      return;
    }
    res.statusCode = 502;
    res.end(`<html>${secret}</html>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const client = createLifecycleHostApi(baseUrl, 'fixture-token', 'fixture-instance');

  await assert.rejects(
    client.api('sessions/create', {}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'sessions/create returned 500 (internal_error)');
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    client.api('unlisted/top', {}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'unlisted/top returned 500 (unknown)');
      assert.equal(error.message.includes(identifierMarker), false);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    client.api('ok/non-json', {}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'ok/non-json returned 200 (invalid_json)');
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    client.ipc('maker:provider:custom:create', [], { dataOwnerId: 'owner', ownerGeneration: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'maker:provider:custom:create returned 400 (INVALID_PARAMS)');
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    client.ipc('maker:provider:custom:update', [], { dataOwnerId: 'owner', ownerGeneration: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'maker:provider:custom:update returned 400 (unknown)');
      assert.equal(error.message.includes(identifierMarker), false);
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    client.ipc('maker:provider:custom:delete', [], { dataOwnerId: 'owner', ownerGeneration: 1 }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'maker:provider:custom:delete returned 200 (invalid_json)');
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
  await assert.rejects(
    client.api('unknown/html', {}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'unknown/html returned 502 (unknown)');
      assert.equal(error.message.includes(secret), false);
      return true;
    },
  );
});

test('real Host custom provider allows sessions/create and sessions/get readback across restart', { timeout: 180_000 }, async t => {
  const hostDir = fileURLToPath(new URL('..', import.meta.url));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lifecycle-host-session-'));
  const profile = path.join(dir, 'Host profile');
  const home = path.join(dir, 'test user');
  const endpoints = path.join(dir, 'endpoints');
  const cwd = path.join(dir, 'working directory');
  const owner = 'lifecycle-regression-' + randomUUID();
  const children = new Set<ReturnType<typeof spawn>>();
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const endpoint = readHostEndpoint(profile);
        if (endpoint?.pid === child.pid) await requestHostStop(profile).catch(() => child.kill());
        else child.kill();
        await once(child, 'exit', { signal: AbortSignal.timeout(8000) }).catch(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        });
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  await Promise.all([
    profile,
    home,
    endpoints,
    cwd,
    path.join(profile, '.dev-instances'),
    path.join(home, 'AppData', 'Local'),
    path.join(home, 'AppData', 'Roaming'),
  ].map(p => mkdir(p, { recursive: true })));
  await writeFile(path.join(endpoints, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://fixture.invalid',
    deviceLinkApiBaseUrl: 'https://fixture.invalid',
    modelAccessApiBaseUrl: 'https://fixture.invalid',
  }));

  const codec = {
    encrypt: (value: string) => 'synthetic:' + Buffer.from(String(value), 'utf8').toString('base64'),
    decrypt: (value: string) => Buffer.from(value.slice('synthetic:'.length), 'base64').toString('utf8'),
  };
  const store = await createCredentialStore(Object.assign({ userDataDir: profile }, { codec }));
  store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', 'fixture-refresh'));

  const loaderFile = path.join(dir, 'synthetic-host-loader.mjs');
  const storeUrl = pathToFileURL(path.join(hostDir, 'src/credentials/store.mjs')).href;
  const authFetchUrl = pathToFileURL(path.join(hostDir, 'src/auth-fetch.mjs')).href;
  const hookModeUrl = pathToFileURL(path.join(hostDir, 'src/loaders/hook-mode.mjs')).href;
  await writeFile(loaderFile, [
    "import * as nodeModule from 'node:module';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "import { isMainThread } from 'node:worker_threads';",
    `const storeUrl = ${JSON.stringify(storeUrl)};`,
    `const authFetchUrl = ${JSON.stringify(authFetchUrl)};`,
    `const realStoreUrl = storeUrl + '?real=1';`,
    `const hookModeUrl = ${JSON.stringify(hookModeUrl)};`,
    "const norm = fileUrl => { const p = path.resolve(fileURLToPath(fileUrl)); return process.platform === 'win32' ? p.toLowerCase() : p; };",
    "const storePath = norm(storeUrl);",
    "const authFetchPath = norm(authFetchUrl);",
    "const selfPath = norm(import.meta.url);",
    'if (isMainThread) {',
    '  const { useSynchronousHooks } = await import(hookModeUrl);',
    '  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });',
    '  else nodeModule.register(import.meta.url);',
    '}',
    'export function resolve(specifier, context, next) {',
    '  if (specifier === realStoreUrl) return next(storeUrl, context);',
    "  if (context.parentURL && specifier.startsWith('.')) {",
    '    const requested = norm(new URL(specifier, context.parentURL).href);',
    '    if (requested === storePath && norm(context.parentURL) !== selfPath) {',
    "      return { url: import.meta.url + '?kind=store', shortCircuit: true };",
    '    }',
    '    if (requested === authFetchPath) {',
    "      return { url: import.meta.url + '?kind=auth', shortCircuit: true };",
    '    }',
    '  }',
    '  return next(specifier, context);',
    '}',
    'export function load(url, context, next) {',
    "  if (url === import.meta.url + '?kind=store') {",
    '    return {',
    "      format: 'module',",
    '      shortCircuit: true,',
    '      source: `',
    `        import { createCredentialStore as realCreateCredentialStore, SafeStorageUnavailableError } from ${JSON.stringify(storeUrl + '?real=1')};`,
    '        export { SafeStorageUnavailableError };',
    '        const codec = {',
    "          encrypt: value => 'synthetic:' + Buffer.from(String(value), 'utf8').toString('base64'),",
    "          decrypt: value => Buffer.from(value.slice('synthetic:'.length), 'base64').toString('utf8'),",
    '        };',
    '        export function createCredentialStore(options) {',
    '          return realCreateCredentialStore({ ...options, codec });',
    '        }',
    '      `,',
    '    };',
    '  }',
    "  if (url === import.meta.url + '?kind=auth') {",
    '    return {',
    "      format: 'module',",
    '      shortCircuit: true,',
    '      source: `',
    '        export async function hostAuthFetch(input, _init, beforeDispatch) {',
    "          const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);",
    `          const owner = ${JSON.stringify(owner)};`,
    "          const membership = { id: owner, kind: 'personal', role: 'owner', displayName: 'Lifecycle test', email: null, orgId: null, orgName: null };",
    "          if (url.origin === 'https://fixture.invalid') {",
    '            beforeDispatch?.();',
    "            if (url.pathname === '/api/auth/refresh') return Response.json({ accessToken: 'fixture-access', refreshToken: 'fixture-refresh', membership });",
    "            if (url.pathname === '/api/me') return Response.json({ membership, passportId: owner, identities: [membership] });",
    "            if (url.pathname === '/api/model-access/models') return Response.json({ schemaVersion: 5, accountTier: 'paid', models: [] });",
    "            if (url.pathname === '/api/model-access/credentials') return Response.json({ apiKey: 'synthetic-gateway-key', endpoint: 'https://fixture.invalid/gateway' });",
    '          }',
    "          throw new Error('Unexpected auth fetch: ' + url.href);",
    '        }',
    '      `,',
    '    };',
    '  }',
    '  return next(url, context);',
    '}',
  ].join('\n'));

  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|systemroot|systemdrive|comspec|pathext|programfiles|programfiles\(x86\)|programdata|processor_architecture|number_of_processors|tmpdir|tmp|temp|lang|tsx_disable_cache)$/i.test(k)));
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_DATA_HOME: path.join(home, 'data'),
    CINDY_HOST_DATA_DIR: profile,
    CINDY_HOST_APP_DATA_DIR: profile,
    CINDY_HOST_ENDPOINT_DIR: endpoints,
    ...(process.env.CINDY_HOST_SQLITE_VEC_PATH ? { CINDY_HOST_SQLITE_VEC_PATH: process.env.CINDY_HOST_SQLITE_VEC_PATH } : {}),
    CINDY_HOST_PORT: '0',
    CINDY_HOST_REGION: 'global',
    XDT_DISABLE_MODELS_FETCH: '1',
    XDT_DEVICE_ID_OVERRIDE: 'lifecycle-regression-device',
    GIT_NO_LAZY_FETCH: '1',
  };

  const KNOWN_RUNTIME_STATES = new Set(['starting', 'ready', 'blocked', 'error', 'signed_out', 'stopping']);
  const safeRuntimeState = (state: unknown) =>
    typeof state === 'string' && KNOWN_RUNTIME_STATES.has(state) ? state : 'unknown';

  const startHost = async (stage: 'h0' | 'h1') => {
    const child = spawn(process.execPath, [
      '--require', './src/test-support/exit-on-test-disconnect.cjs',
      '--import', 'tsx',
      '--import', './src/loaders/register-raw.mjs',
      '--import', pathToFileURL(loaderFile).href,
      'src/main.ts', 'serve',
    ], { cwd: hostDir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    children.add(child);
    const exited = once(child, 'exit').finally(() => children.delete(child));
    exited.catch(() => {});
    const stdout = child.stdout;
    const stderr = child.stderr;
    assert.ok(stdout && stderr);
    stderr.resume();
    const exitSummary = () => `exitCode=${child.exitCode ?? 'null'} signal=${child.signalCode ?? 'null'}`;
    const lines = createInterface({ input: stdout });
    try {
      for await (const [line] of on(lines, 'line', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(45_000)]), close: ['close'] })) {
        if (line.startsWith('cindy-host listening on ')) break;
      }
    } finally {
      lines.close();
      stdout.resume();
    }
    const endpoint = readHostEndpoint(profile);
    assert.ok(endpoint && endpoint.pid === child.pid, `${stage}:endpoint-missing (${exitSummary()})`);
    let ready = false;
    let lastState = 'unknown';
    const readyDeadline = performance.now() + 45_000;
    while (performance.now() < readyDeadline) {
      assert.ok(child.exitCode === null && child.signalCode === null, `${stage}:exited-before-ready (${exitSummary()})`);
      const status = await readHostProcessStatus(profile);
      const runtime = 'runtime' in status ? status.runtime : undefined;
      lastState = safeRuntimeState(runtime?.state);
      if (lastState === 'ready') {
        ready = true;
        break;
      }
      assert.ok(lastState !== 'blocked' && lastState !== 'error', `${stage}:runtime-failed (state=${lastState}, ${exitSummary()})`);
      await delay(5, undefined, { signal: t.signal });
    }
    assert.equal(ready, true, `${stage}:ready-timeout (state=${lastState}, ${exitSummary()})`);
    const token = (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim();
    const client = createLifecycleHostApi(endpoint.baseUrl, token, endpoint.instanceId);
    const auth = await client.api('auth/state', {});
    assert.equal(auth.dataOwnerId, owner);
    assert.equal(auth.canEnterApp, true);
    assert.ok(Number.isSafeInteger(auth.ownerGeneration));
    return {
      child,
      exited,
      endpoint,
      client,
      stamp: { dataOwnerId: owner, ownerGeneration: auth.ownerGeneration },
    };
  };

  const stopHost = async (stage: 'h0' | 'h1', instance: Awaited<ReturnType<typeof startHost>>) => {
    assert.deepEqual(await requestHostStop(profile), { stopping: true });
    const [code, signal] = instance.child.exitCode !== null || instance.child.signalCode !== null
      ? [instance.child.exitCode, instance.child.signalCode]
      : await once(instance.child, 'exit', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(15_000)]) });
    assert.equal(code, 0, `${stage}:stop-exit (exitCode=${code ?? 'null'} signal=${signal ?? 'null'})`);
    assert.equal(readHostEndpoint(profile), null, `${stage}:endpoint-not-withdrawn`);
  };

  const h0 = await startHost('h0');
  const title = 'Managed stop ' + randomUUID();
  await assert.rejects(
    h0.client.api('sessions/create', { title, workingDir: cwd, agentKind: 'pi' }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'sessions/create returned 500 (internal_error)');
      assert.equal(error.message.includes('模型'), false);
      return true;
    },
  );
  await registerLifecycleProvider(h0.client, h0.stamp);
  const created = await h0.client.api('sessions/create', {
    title,
    workingDir: cwd,
    agentKind: LIFECYCLE_AGENT_KIND,
    model: LIFECYCLE_MODEL_ID,
    providerId: LIFECYCLE_PROVIDER_ID,
  });
  assert.ok(typeof created.id === 'string' && created.id);
  const read0 = await h0.client.api('sessions/get', { sessionId: created.id, owner: h0.stamp });
  verifySessionReadback(read0, h0.stamp, created.id, title);
  await stopHost('h0', h0);

  const h1 = await startHost('h1');
  assert.notEqual(h1.endpoint.instanceId, h0.endpoint.instanceId);
  const read1 = await h1.client.api('sessions/get', { sessionId: created.id, owner: h1.stamp });
  verifySessionReadback(read1, h1.stamp, created.id, title);
  await stopHost('h1', h1);
});
