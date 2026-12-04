/** Real-process acceptance; separate from the unit suite. Never uses a real profile. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../desktop/src/main/authCredentialKeys.ts';
import { deriveLinuxOsCryptKey } from '../src/credentials/oscrypt.mjs';
import { createCredentialStore } from '../src/credentials/store.mjs';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../src/control.mjs';

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-lifecycle-'));
const appDir = fileURLToPath(new URL('..', import.meta.url));
const releaseDir = process.env.CINDY_TEST_HOST_RELEASE;
const env = { ...process.env, CINDY_HOST_DATA_DIR: profile, CINDY_HOST_PORT: '0',
  XDT_DEVICE_ID_OVERRIDE: 'cindy-lifecycle-isolated-test' };
env.HOME = path.join(profile, 'home');
env.USERPROFILE = env.HOME;
await fs.mkdir(env.HOME);
delete env.CINDY_HOST_OWNER;
delete env.CINDY_HOST_OWNER_KEY;
delete env.NODE_OPTIONS;
delete env.NODE_PATH;
const children = new Set();
let background;
async function stopBackground() {
  await requestHostStop(profile);
  const deadline = Date.now() + 10_000;
  while (readHostEndpoint(profile) && Date.now() < deadline) await delay(25);
  assert.equal(readHostEndpoint(profile), null, 'Host must release its profile before removing the fixture');
  background = null;
}
async function attachFromShortLivedLauncher() {
  const startedAt = performance.now();
  const options = { profile, command: releaseDir
    ? path.join(releaseDir, 'bin', process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath,
    args: releaseDir ? [path.join(releaseDir, 'bin/host.mjs'), 'serve']
      : ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', 'src/main.ts', 'serve'],
    cwd: releaseDir ? profile : appDir };
  // A real launcher exits completely; no parent object can keep its child alive.
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    'const {ensureBackgroundHost}=await import(process.argv[1]); console.log(JSON.stringify(await ensureBackgroundHost(JSON.parse(process.argv[2]))));',
    new URL('../src/background.mjs', import.meta.url).href, JSON.stringify(options)],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 0, `${stderr || '(no stderr)'} (${formatExitContext(code, signal, performance.now() - startedAt)})`);
  return JSON.parse(stdout);
}
const LIFECYCLE_TIMEOUT_MS = 180_000;
const timings = new Map();
let stageStarted;
let timedOut = false;
function beginStage(name) {
  if (stageStarted) timings.set(stageStarted.name, performance.now() - stageStarted.time);
  stageStarted = { name, time: performance.now() };
}
function formatExitContext(code, signal, elapsedMs) {
  const stage = stageStarted?.name ?? 'unknown';
  const timeoutNote = timedOut ? `, script deadline ${LIFECYCLE_TIMEOUT_MS}ms exceeded` : '';
  return `stage=${stage}, elapsed=${Math.round(elapsedMs)}ms, code=${code}, signal=${signal}${timeoutNote}`;
}
function launch({ profile: dataDir = profile, env: childEnv = env } = {}) {
  const startedAt = performance.now();
  const child = spawn(releaseDir ? path.join(releaseDir, 'bin', process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath,
    releaseDir ? [path.join(releaseDir, 'bin/host.mjs'), 'serve']
      : ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', 'src/main.ts', 'serve'], {
    cwd: releaseDir ? dataDir : appDir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let output = '';
  const exit = once(child, 'exit').then(([code, signal]) => { children.delete(child); return { code, signal, output }; });
  const listening = new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { output += chunk; if (output.includes('cindy-host listening on ')) resolve(); });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(
      `Host exited before listening (${formatExitContext(code, signal, performance.now() - startedAt)}): ${output || '(no output)'}`,
    )));
  });
  listening.catch(() => undefined);
  return { child, exit, listening };
}
// Test value (integration): start the real Linux serve CLI for a freshly signed-in
// profile and observe authenticated readiness. #14827 field acceptance found two
// missing keyring application arguments: first owner discovery and provider route
// store setup. The existing locked-owner test explicitly names the owner, and its
// secret-tool always returns one key. Here a profile has no owner DB, and the
// default and custom application names return different keys and record lookups.
async function checkKeyringStartup() {
  const bin = path.join(profile, 'fixture-bin');
  const ca = path.join(profile, 'fixture-ca.pem');
  const endpoints = path.join(profile, 'fixture-endpoints');
  for (const dir of [bin, endpoints]) await fs.mkdir(dir);
  const keys = { Cindy: 'synthetic-default-key', 'CindyLifecycleFixture': 'synthetic-custom-key' };
  const lookup = path.join(bin, 'secret-tool');
  await fs.writeFile(lookup, `#!/bin/sh
[ "$1" = lookup ] && [ "$2" = application ] || exit 1
printf '%s\n' "$3" >> "$FIXTURE_KEYRING_LOOKUPS"
case "$3" in
  Cindy) printf '%s\n' '${keys.Cindy}' ;;
  CindyLifecycleFixture) printf '%s\n' '${keys.CindyLifecycleFixture}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });

  const owner = 'lifecycle-keyring-owner';
  const membership = { id: owner, kind: 'personal', role: 'owner', displayName: 'Lifecycle fixture',
    email: null, orgId: null, orgName: null };
  const accessToken = 'synthetic-lifecycle-access';
  const refreshToken = 'synthetic-lifecycle-refresh';
  const keyFile = path.join(profile, 'fixture-key.pem');
  // This helper runs before any tracked Host process. Bound the wait even if it ignores SIGTERM.
  await promisify(execFile)('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '1',
    '-keyout', keyFile, '-out', ca, '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { timeout: 10_000, killSignal: 'SIGKILL' });
  const cert = { key: await fs.readFile(keyFile), cert: await fs.readFile(ca) };
  let refreshed = 0;
  const server = createServer(cert, async (req, res) => {
    let body;
    if (req.method === 'POST' && req.url === '/api/auth/refresh') {
      req.setEncoding('utf8');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (JSON.parse(raw).refreshToken === refreshToken) {
        refreshed++;
        body = { membership, accessToken, refreshToken };
      }
    }
    if (req.headers.authorization === `Bearer ${accessToken}`) {
      if (req.url === '/api/me') body = { passportId: owner, membership, identities: [membership] };
      if (req.url === '/api/model-access/models') body = { schemaVersion: 5, accountTier: 'paid', models: [] };
      if (req.url === '/api/model-access/credentials') {
        body = { apiKey: 'synthetic-lifecycle-gateway-key', endpoint: `https://127.0.0.1:${server.address().port}/gateway` };
      }
    }
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const auth = `https://127.0.0.1:${server.address().port}`;
    await fs.writeFile(path.join(endpoints, 'endpoint.global.json'), JSON.stringify({
      authApiBaseUrl: auth, deviceLinkApiBaseUrl: auth, modelAccessApiBaseUrl: auth,
    }));
    for (const keyringApplication of ['CindyLifecycleFixture', undefined]) {
      const application = keyringApplication ?? 'Cindy';
      beginStage(`keyring-${application}`);
      const dataDir = path.join(profile, application);
      await fs.mkdir(dataDir);
      const trace = path.join(dataDir, 'lookups');
      const store = await createCredentialStore({ userDataDir: dataDir,
        keyPromise: Promise.resolve(deriveLinuxOsCryptKey(keys[application])) });
      store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', refreshToken));
      assert.deepEqual((await fs.readdir(dataDir)).sort(), ['safe-storage'], 'fresh login has no owner database');
      const before = refreshed;
      const started = launch({ profile: dataDir, env: {
        HOME: dataDir, USERPROFILE: dataDir, XDG_CONFIG_HOME: path.join(dataDir, 'config'),
        XDG_DATA_HOME: path.join(dataDir, 'data'), XDG_CACHE_HOME: path.join(dataDir, 'cache'),
        XDG_STATE_HOME: path.join(dataDir, 'state'),
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        NODE_EXTRA_CA_CERTS: ca, CINDY_HOST_ENDPOINT_DIR: endpoints, CINDY_HOST_DATA_DIR: dataDir,
        CINDY_HOST_APP_DATA_DIR: dataDir, CINDY_HOST_PORT: '0', CINDY_HOST_REGION: 'global',
        ...(keyringApplication ? { CINDY_HOST_KEYRING_APPLICATION: keyringApplication } : {}),
        FIXTURE_KEYRING_LOOKUPS: trace, XDT_DEVICE_ID_OVERRIDE: 'cindy-keyring-startup-fixture',
        XDT_DISABLE_MODELS_FETCH: '1', NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
      } });
      await started.listening;
      const limit = performance.now() + 60_000;
      let status = await readHostProcessStatus(dataDir);
      while (status.running && !['ready', 'error', 'blocked'].includes(status.runtime?.state) && performance.now() < limit) {
        await delay(50);
        status = await readHostProcessStatus(dataDir);
      }
      assert.equal(status.runtime?.state, 'ready', `${application}: ${status.runtime?.detail ?? 'startup did not finish'}`);
      assert.equal(status.runtime.owner, owner);
      assert.equal(refreshed, before + 1, 'serve adopted the saved login through the auth loopback');
      const names = (await fs.readFile(trace, 'utf8')).trim().split('\n');
      assert.deepEqual([...new Set(names)], [application], 'all startup stores, including model routing, use the configured application');
      assert.deepEqual(await requestHostStop(dataDir), { stopping: true });
      assert.equal((await started.exit).code, 0);
      console.log(`PASS: fresh Linux Host adopts the saved login and initializes all stores using ${application}`);
    }
  } finally {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
}

const deadline = setTimeout(() => {
  timedOut = true;
  for (const child of children) child.kill('SIGTERM');
}, LIFECYCLE_TIMEOUT_MS);
try {
  if (process.platform === 'linux' && !releaseDir) await checkKeyringStartup();
  beginStage('first');
  const first = launch();
  await first.listening;
  const endpoint = readHostEndpoint(profile);
  assert.equal(endpoint.pid, first.child.pid);
  assert.equal((await readHostProcessStatus(profile)).running, true);
  if (releaseDir) {
    // A copied release must serve its compiled adapter without esbuild, tsx,
    // a development cwd, or a neighboring Desktop renderer directory.
    const shim = await fetch(`${endpoint.baseUrl}/shim.js`);
    assert.equal(shim.status, 200);
    assert.match(shim.headers.get('content-type'), /javascript/);
    assert.match(await shim.text(), /electronAPI/);
  }
  beginStage('busy');
  const second = launch();
  const secondExit = await second.exit;
  assert.notEqual(secondExit.code, 0);
  assert.match(secondExit.output, /profile is busy/);
  assert.deepEqual(readHostEndpoint(profile), endpoint);
  assert.deepEqual(await requestHostStop(profile), { stopping: true });
  assert.equal((await first.exit).code, 0);
  assert.equal(readHostEndpoint(profile), null);
  assert.deepEqual(await readHostProcessStatus(profile), { running: false });
  // The operating-system lease must be reusable after an orderly stop.
  beginStage('replacement');
  const replacement = launch();
  await replacement.listening;
  assert.notEqual(readHostEndpoint(profile).instanceId, endpoint.instanceId);
  replacement.child.kill('SIGTERM');
  assert.equal((await replacement.exit).code, 0);
  assert.equal(readHostEndpoint(profile), null);
  beginStage('background');
  background = await attachFromShortLivedLauncher();
  assert.equal(background.started, true);
  assert.equal((await readHostProcessStatus(profile)).instanceId, background.instanceId);
  // New launcher (possibly from a new source checkout) reuses the live backend.
  beginStage('reattach');
  const reattached = await attachFromShortLivedLauncher();
  assert.equal(reattached.started, false);
  assert.equal(reattached.pid, background.pid);
  assert.equal(reattached.instanceId, background.instanceId);
  await stopBackground();
  console.log(`PASS: ${releaseDir ? 'installed' : 'source'} Host start, duplicate exclusion, authenticated managed stop, signal shutdown and restart`);
  console.log('PASS: background Host survives launcher exit; replacement launcher attaches to the same process and instance');
} finally {
  clearTimeout(deadline);
  if (stageStarted) timings.set(stageStarted.name, performance.now() - stageStarted.time);
  for (const [stage, ms] of timings) console.log(`lifecycle ${stage}: ${Math.round(ms)} ms`);
  if (timedOut) console.error(`lifecycle timed out after ${LIFECYCLE_TIMEOUT_MS} ms`);
  const remaining = [...children];
  const exits = remaining.map(child => child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve() : once(child, 'exit'));
  for (const child of remaining) child.kill('SIGTERM');
  await Promise.all(exits);
  // A detached child can have published its endpoint before the launcher fails
  // to return its receipt. The private fixture profile remains the authority.
  if (background || readHostEndpoint(profile)) await stopBackground();
  await fs.rm(profile, { recursive: true, force: true });
}
