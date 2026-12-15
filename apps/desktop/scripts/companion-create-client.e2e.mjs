import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { _electron as electron } from 'playwright-core';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { createCredentialStore } from '../../host/src/credentials/store.mjs';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../../host/src/control.mjs';
import { AUTH_SESSION_KEY } from '../src/main/authCredentialKeys.ts';

const entry = fileURLToPath(import.meta.url);
const desktop = fileURLToPath(new URL('../', import.meta.url));
const repo = path.resolve(desktop, '../..');
const hostEntry = path.join(repo, 'apps/host/src/main.ts');
const credentialScript = path.join(repo, 'apps/host/src/credentials/electron-codec.cjs');
const electronBinary = await realpath(createRequire(import.meta.url)('electron'));
const execute = promisify(childProcess.execFile);
const originalSpawnSync = childProcess.spawnSync;

function runMockCodec(profile, binary, args, options) {
  assert.deepEqual(args, [credentialScript]);
  assert.equal(realpathSync(binary), electronBinary);
  assert.equal(options.env.CINDY_HOST_DATA_DIR, profile);
  assert.equal(options.env.CINDY_HOST_CREDENTIAL_APP, 'CindyDev');
  return originalSpawnSync(electronBinary, [credentialScript, '--use-mock-keychain', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND'], options);
}

async function runFixtureHost() {
  const profile = process.env.CINDY_HOST_DATA_DIR;
  const root = await realpath(process.env.TMPDIR);
  assert.match(path.basename(root), /^cindy-companion-client-[a-zA-Z0-9]+$/);
  assert.equal(process.env.HOME, path.join(root, 'home'));
  assert.equal(profile, path.join(root, 'profile'));
  assert.equal(await realpath(profile), profile);
  assert.equal(await readFile(path.join(profile, 'keychain-identity'), 'utf8'), 'CindyDev\n');
  childProcess.spawnSync = (binary, args, options) => {
    if (Array.isArray(args) && args.some(argument => path.basename(String(argument)) === 'electron-codec.cjs')) {
      const result = runMockCodec(profile, binary, args, options);
      process.stdout.write('fixture-keychain: mock\n');
      return result;
    }
    assert.notEqual(path.basename(binary), path.basename(electronBinary), 'Unexpected Electron helper');
    return originalSpawnSync(binary, args, options);
  };
  syncBuiltinESMExports();
  process.argv = [process.execPath, hostEntry, 'serve'];
  await import('../../host/src/main.ts');
}

async function waitForHost(profile, child, owner) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    assert.equal(child.exitCode, null, 'Host exited before becoming ready');
    const status = await readHostProcessStatus(profile);
    if (status.runtime?.state === 'ready') {
      assert.equal(status.runtime.owner, owner);
      const endpoint = readHostEndpoint(profile);
      assert.equal(endpoint.pid, child.pid);
      return endpoint;
    }
    assert.ok(!['error', 'blocked'].includes(status.runtime?.state), 'Host rejected the synthetic session');
    await delay(200);
  }
  throw new Error('Host did not restore the synthetic session');
}

async function runDesktopTest() {
  const embedded = process.argv.includes('--embedded');
  const hostOnly = process.argv[2] === '--host-only';
  if (!hostOnly) await access(path.join(desktop, '.vite/build/index.js'));
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-companion-client-')));
  const profile = path.join(root, 'profile');
  const home = path.join(root, 'home');
  const endpoints = path.join(root, 'endpoints');
  const ca = path.join(root, 'loopback-cert.pem');
  const privateKey = path.join(root, 'loopback-key.pem');
  const trace = { refreshes: 0, mockKeychain: false, actorReads: 0, postCreationReads: 0 };
  const owner = 'companion-ui-fixture-owner';
  const deviceId = 'companion-client-fixture';
  const human = { id: 'companion-fixture-human', externalId: owner, kind: 'human', name: 'Companion UI Fixture' };
  const actors = new Map();
  const preferences = new Map();
  const installationKey = 'companion.install.v1';
  const name = 'Fixture Companion';
  const model = 'Companion Fixture Model';
  const provider = 'cprov-companion-ui-fixture';
  const refresh = randomUUID();
  const accessToken = randomUUID();
  const membership = { id: owner, kind: 'personal', role: 'owner', displayName: 'Companion UI Fixture',
    email: null, orgId: null, orgName: null };
  const env = { HOME: home, USERPROFILE: home, TMPDIR: root, PATH: process.env.PATH,
    LANG: 'en_US.UTF-8', NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost', NODE_EXTRA_CA_CERTS: ca,
    XDT_USER_DATA_DIR: profile, XDT_ISOLATED: '1', XDT_ISOLATED_NAME: 'companion-client-fixture',
    XDT_DEVICE_ID_OVERRIDE: deviceId, ...(embedded ? {} : { XDT_SCHEDULER_PASSIVE: '1' }),
    XDT_DISABLE_MODELS_FETCH: '1', CINDY_HOST_DATA_DIR: profile,
    CINDY_HOST_APP_DATA_DIR: path.join(root, 'app-data'), CINDY_HOST_ENDPOINT_DIR: endpoints,
    CINDY_HOST_REGION: 'global', CINDY_HOST_PORT: '0' };
  let server;
  let child;
  let hostExit;
  let app;
  let creationVisibilityFailure = false;
  let stage = 'prepare';
  try {
    await Promise.all([profile, home, endpoints, env.CINDY_HOST_APP_DATA_DIR].map(dir => mkdir(dir, { mode: 0o700 })));
    await writeFile(path.join(profile, 'keychain-identity'), 'CindyDev\n', { mode: 0o600 });
    await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', privateKey, '-out', ca, '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { timeout: 10_000 });
    const respond = async (request, response) => {
      let data;
      if (request.method === 'POST' && request.url === '/api/auth/refresh') {
        try {
          const body = await Array.fromAsync(request);
          if (JSON.parse(Buffer.concat(body)).refreshToken === refresh) {
            trace.refreshes++;
            data = { membership, accessToken, refreshToken: refresh };
          }
        } catch { }
      } else if (request.headers.authorization === 'Bearer ' + accessToken) {
        if (['/api/me', '/api/auth/me'].includes(request.url)) data = { passportId: owner, membership, identities: [membership] };
        if (request.url === '/api/model-access/models') data = { schemaVersion: 5, accountTier: 'paid', models: [] };
        if (request.url === '/api/model-access/credentials') data = { apiKey: randomUUID(), endpoint: origin };
        const route = new URL(request.url, origin);
        const method = request.method;
        const readBody = async () => JSON.parse(Buffer.concat(await Array.fromAsync(request)));
        const caller = actors.get(request.headers['x-chat-actor']);
        try {
          if (method === 'GET' && route.pathname === '/v1/me') {
            data = { actor: human, deviceId, capabilities: { companionHome: true } };
          } else if (method === 'GET' && route.pathname === '/v1/actors') {
            trace.actorReads++;
            if (actors.size) trace.postCreationReads++;
            data = [human, ...actors.values()];
          } else if (method === 'POST' && route.pathname === '/v1/actors') {
            const body = await readBody();
            if (body.kind === 'bot' && typeof body.externalId === 'string' && typeof body.operationId === 'string') {
              data = [...actors.values()].find(actor => actor.externalId === body.externalId) ?? {
                id: randomUUID(), kind: 'bot', externalId: body.externalId, name: body.name, homeDeviceId: null,
              };
              actors.set(data.id, data);
            }
          } else if (method === 'PATCH' && route.pathname.startsWith('/v1/actors/')) {
            const actor = actors.get(route.pathname.split('/')[3]);
            const body = await readBody();
            if (actor?.homeDeviceId === null && body.expectedHomeDeviceId === null && body.homeDeviceId === deviceId) {
              actor.homeDeviceId = deviceId;
              data = actor;
            }
          } else if (caller?.homeDeviceId === deviceId && route.pathname === '/v1/preferences') {
            const rows = preferences.get(caller.id) ?? new Map();
            if (method === 'GET') {
              const key = route.searchParams.get('key');
              data = [...rows.values()].filter(row => key === null || row.key === key);
            } else if (method === 'POST') {
              const body = await readBody();
              const revision = rows.get(body.key)?.revision ?? 0;
              if (body.expectedRevision === revision && typeof body.operationId === 'string'
                  && (body.key !== installationKey || body.value?.deviceId === deviceId && typeof body.value.installationId === 'string')) {
                data = { key: body.key, value: body.value, revision: revision + 1 };
                rows.set(body.key, data);
                preferences.set(caller.id, rows);
              }
            }
          } else if (method === 'POST' && route.pathname === '/v1/profile/refresh') {
            data = {};
          }
        } catch { }
      }
      response.writeHead(data ? 200 : 404, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data ?? {}));
    };
    server = embedded ? createHttpServer(respond) : createServer({ key: await readFile(privateKey), cert: await readFile(ca) }, respond);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = (embedded ? 'http' : 'https') + '://127.0.0.1:' + server.address().port;
    const manifest = path.join(endpoints, 'endpoint.global.json');
    const defaults = JSON.parse(await readFile(path.join(repo, 'config/endpoint.global.json'), 'utf8'));
    for (const [key, value] of Object.entries(defaults)) {
      if (typeof value === 'string' && value.startsWith('https://')) defaults[key] = origin;
      else if (typeof value === 'string' && value.startsWith('wss://')) defaults[key] = origin.replace(/^http/, 'ws');
    }
    await writeFile(manifest, JSON.stringify(defaults));
    const seed = await createCredentialStore({ userDataDir: profile, electronBinary,
      run: (binary, args, options) => runMockCodec(profile, binary, args, { ...options, env: { ...env,
        CINDY_HOST_DATA_DIR: options.env.CINDY_HOST_DATA_DIR, CINDY_HOST_CREDENTIAL_APP: options.env.CINDY_HOST_CREDENTIAL_APP } }) });
    seed.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('global', refresh));

    let endpoint;
    if (!embedded) {
      stage = 'host authorization';
      child = childProcess.spawn(process.execPath, ['--import', 'tsx', '--import', './apps/host/src/loaders/register-raw.mjs',
        entry, '--fixture-host'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
      hostExit = once(child, 'close');
      child.stdout.setEncoding('utf8').on('data', chunk => { trace.mockKeychain ||= chunk.includes('fixture-keychain: mock'); });
      child.stderr.resume();
      endpoint = await waitForHost(profile, child, owner);
      assert.ok(trace.refreshes > 0 && trace.mockKeychain, 'Expected a real Host refresh using the mock keychain');
      console.log('PASS: isolated Host restored the authorized synthetic account');
    }
    if (hostOnly) return;
    if (!embedded) {
      stage = 'warm Host actor registry without WebSocket';
      for (let attempt = 0; trace.actorReads === 0 && attempt < 100; attempt++) await delay(100);
      assert.ok(trace.actorReads > 0, 'Expected the Host to cache the empty actor registry before UI submission');
      assert.equal(actors.size, 0);
    }

    stage = 'desktop authorization';
    app = await electron.launch({ executablePath: electronBinary, cwd: desktop,
      args: [desktop, '--use-mock-keychain', '--isolated=companion-client-fixture', ...(embedded ? [] : ['--passive']), '--lang=en-US',
        '--proxy-server=http://127.0.0.1:9', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
      env: { ...env, XDT_ENDPOINT_MANIFEST_FILE: manifest,
        ...(endpoint ? { CINDY_HOST_API: endpoint.baseUrl, CINDY_HOST_INSTANCE: endpoint.instanceId } : {}) } });
    app.process().stderr?.setEncoding('utf8').on('data', chunk => {
      if (stage === 'submit' && /local-db:bots:create[^-].*MODEL_VISIBILITY_NOT_READY/.test(chunk)) creationVisibilityFailure = true;
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(20_000);
    const identity = await app.evaluate(({ app }) => ({ profile: app.getPath('userData'), name: app.name,
      mock: app.commandLine.hasSwitch('use-mock-keychain') }));
    assert.deepEqual(identity, { profile, name: 'CindyDev', mock: true });
    const expected = { expectedOwner: owner, clientMode: !embedded };
    await page.waitForFunction(async ({ expectedOwner, clientMode }) => {
      const state = await window.electronAPI?.authInitialize?.();
      return window.electronAPI?.hostClientMode === clientMode && state?.isAuthenticated && state.dataOwnerId === expectedOwner;
    }, expected, { timeout: 30_000 });
    assert.equal(await page.evaluate(async ({ expectedOwner, clientMode }) => {
      const state = await window.electronAPI.authInitialize();
      return window.electronAPI.hostClientMode === clientMode && state.isAuthenticated && state.dataOwnerId === expectedOwner;
    }, expected), true, 'Desktop must have an authenticated session for the same owner');
    assert.ok(trace.refreshes > 0, 'Expected an authorized session refresh');

    stage = 'configure synthetic model';
    await page.waitForFunction(async () => {
      try { return Array.isArray(await window.electronAPI.maker.listAvailableAgents()); }
      catch (error) {
        if (String(error).includes('No handler registered')) return false;
        throw error;
      }
    }, undefined, { timeout: 60_000, polling: 200 });
    const configured = await page.waitForFunction(async ({ model, origin, provider }) => {
      try {
        return await window.electronAPI.maker.createCustomProvider({
          id: provider, name: 'Companion UI Fixture', auth: { method: 'apiKey' },
          runtimes: { codex: { baseUrl: origin + '/v1', wireProtocol: 'openai-responses',
            models: [{ id: 'companion-fixture-model', name: model, contextWindow: 32768, maxOutput: 1024, defaultEnabled: true }] } },
        }, { codex: 'fixture-only' });
      } catch (error) {
        if (String(error).includes("No handler registered for 'maker:provider:custom:create'")) return false;
        throw error;
      }
    }, { model, origin, provider }, { timeout: 30_000, polling: 250 });
    assert.equal((await configured.jsonValue()).ok, true);
    console.log('PASS: Desktop uses the same authorized owner and loopback model');

    stage = 'choose model';
    const catalogs = await Promise.all(['zh-CN', 'en'].map(async locale =>
      JSON.parse(await readFile(new URL('../src/renderer/i18n/locales/' + locale + '/common.json', import.meta.url), 'utf8')).bots));
    const title = page.getByRole('button', { name: catalogs[0].title, exact: true })
      .or(page.getByRole('button', { name: catalogs[1].title, exact: true }));
    const terms = page.getByTestId('legal-terms-update-dialog');
    const header = page.locator('[class~="group/sidebar-header"]').filter({ has: title });
    await header.or(terms).first().waitFor({ state: 'visible' });
    if (await terms.isVisible()) {
      await terms.getByTestId('legal-terms-update-agree').click();
      await terms.waitFor({ state: 'hidden' });
    }
    await header.waitFor({ state: 'visible' });
    const heading = (await header.locator(title).innerText()).trim();
    const bots = catalogs.find(catalog => catalog.title === heading);
    assert.ok(bots, 'Expected a supported fixture locale');
    await header.hover();
    await header.getByRole('button', { name: bots.list.createMenu, exact: true }).click();
    await page.getByRole('menuitem', { name: bots.list.createTeammate, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: bots.guided.title, exact: true });
    await dialog.getByRole('textbox', { name: bots.creationName, exact: true }).fill(name);
    await dialog.getByTestId('bot-model-chain-editor').getByRole('button', { name: /model|模型/i }).first().click();
    await page.getByRole('option', { name: new RegExp(model) }).click();

    stage = 'submit';
    const failure = dialog.getByText(bots.createWizard.createFailed, { exact: true });
    await dialog.getByRole('button', { name: bots.guided.generate, exact: true }).click();
    const failed = await Promise.race([
      failure.waitFor({ state: 'visible' }).then(() => true),
      page.waitForURL(/#\/bots\/[^/?#]+(?:\/session\/[^/?#]+)?$/).then(() => false),
    ]);
    const created = await page.evaluate(async expectedName => (await window.electronAPI.localDb.bots.list())
      .filter(item => item.name === expectedName).map(item => item.id), name);
    if (failed) {
      assert.deepEqual(created, [], 'A failure must not leave a partial companion');
      assert.equal(creationVisibilityFailure, true, 'New companion failed without MODEL_VISIBILITY_NOT_READY from the create handler');
    } else {
      assert.equal(created.length, 1);
      assert.equal(decodeURIComponent(new URL(page.url()).hash.split('/')[2]), created[0]);
      await dialog.waitFor({ state: 'hidden' });
      await page.waitForFunction(async botId => (await window.electronAPI.localDb.bots.list()).some(item =>
        item.id === botId && item.invitation?.stage === 'ready' && item.canonicalSessionId
        && item.capabilities.modelChain[0]?.model === 'companion-fixture-model'), created[0], { timeout: 25_000, polling: 250 });
      await page.waitForURL(/#\/bots\/[^/?#]+\/session\/[^/?#]+$/);
    }
    if (!embedded && !failed) {
      const actor = [...actors.values()].find(item => item.externalId === created[0]);
      assert.ok(trace.postCreationReads > 0, 'Expected a fresh actor read despite no WebSocket delivery');
      assert.equal(actor?.homeDeviceId, deviceId);
      assert.equal(preferences.get(actor.id)?.get(installationKey)?.value.deviceId, deviceId);
    }
    const evidence = process.env.CINDY_COMPANION_E2E_EVIDENCE_DIR;
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await page.screenshot({ path: path.join(evidence, 'companion-submit.png') });
      await writeFile(path.join(evidence, 'companion-submit.json'), JSON.stringify({
        outcome: failed ? 'reproduced' : 'created', errorCode: failed ? 'MODEL_VISIBILITY_NOT_READY' : null,
        channel: 'local-db:bots:create', authRefreshes: trace.refreshes, clientMode: !embedded,
        companionsCreated: created.length, invitationReady: !failed,
        verifiedHostAuthority: !embedded && !failed,
      }, null, 2) + '\n');
    }
    if (failed) {
      throw new Error('REPRODUCED: New companion UI returned MODEL_VISIBILITY_NOT_READY');
    }
    console.log('PASS: New companion UI opened the created companion');
  } catch (error) {
    throw new Error('Companion client E2E (' + stage + '): ' + error.message, { cause: error });
  } finally {
    try { await app?.close(); } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        await requestHostStop(profile).catch(() => child.kill('SIGTERM'));
        const stop = setTimeout(() => child.kill('SIGKILL'), 10_000);
        try { await hostExit; } finally { clearTimeout(stop); }
      }
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      await rm(root, { recursive: true });
    }
  }
}

assert.equal(process.platform, 'darwin', 'This fixture requires the macOS mock keychain');
if (process.argv[2] === '--fixture-host') await runFixtureHost();
else await runDesktopTest();
