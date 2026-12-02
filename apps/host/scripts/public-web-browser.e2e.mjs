import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium, devices } from 'playwright-core';
import { desktopPorts } from './fixtures/desktop-ports.mjs';
import { configureHostOwner } from '../src/agent/claude-auth.mjs';
import { createHostCompanionReads } from '../src/companion-reads.ts';
import { hostBlobStore } from '../src/media-store.ts';
import { writeAppearanceSettingsPatch } from '../src/profile-settings.mjs';
import { INGRESS_HEADER } from '../src/public-web.mjs';
import { createWebAuth, WEB_SESSION_SECONDS } from '../src/web-auth.mjs';
import { hostRuntimeLayout } from '../src/runtime-layout.mjs';
import { httpResult, startPublicWebFixture } from '../src/test-support/public-web-fixture.mjs';
import { addRef, recordBlob } from '../../desktop/src/main/cindy-media/ledger.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { botProfiles } from '../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';

const domain = 'cindy-web.test';
const task = 'public-web-fixture-task';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOwCYgCAAGyAOdgNSkNAAAAAElFTkSuQmCC', 'base64');
const imagePath = '/api/attachments/image?' + new URLSearchParams({ sessionId: task, hash: createHash('sha256').update(png).digest('hex') });

async function desktop(t, { profileDir, owner }) {
  configureAppDataDir(path.join(profileDir, 'fixture-app-data'));
  configureHostOwner({ userDataDir: profileDir, ownerId: owner.dataOwnerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId: owner.dataOwnerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ ...opened, dispose: async () => opened.db.close() });
  setCurrentDbClient(db, owner.dataOwnerId);
  t.after(async () => { clearCurrentDbClient(); await db.dispose(); });
  const sessions = new OwnerSessionStorage({ db: () => db });
  await sessions.create({ id: task, title: 'Staging browser task', agentKind: 'codex', model: 'fixture-model', workDir: profileDir });
  await db.drizzle.insert(botProfiles).values({ id: 'fixture-companion', displayName: 'Staging companion', createdAt: 1, updatedAt: 1 });
  const blob = await hostBlobStore.writeBlob({ buffer: png, mimeType: 'image/png' });
  await recordBlob({ hash: blob.hash, ext: blob.ext, bytes: png.length, mimeType: 'image/png' }, db.drizzle);
  await addRef({ hash: blob.hash, refKind: 'session-attachment', refId: task }, db.drizzle);
  const ports = desktopPorts({ profile: profileDir, ownerId: owner.dataOwnerId, db: () => db,
    graph: () => ({ agents: [], capabilitiesByAgent: {} }), config: () => ({ publicViews: () => [] }),
    modelAccess: () => ({ sync: { getStatus: () => ({}) } }), input: { projection: sessionId => ({ sessionId, pendingQueue: [] }) } });
  return { ...ports, webDir: layout.webDir, shimPath: layout.shimPath, shimPrebuilt: false,
    companionReads: createHostCompanionReads(() => owner.dataOwnerId, () => false),
    settings: { setAppearance: patch => writeAppearanceSettingsPatch({ dataDir: profileDir, ownerId: owner.dataOwnerId }, patch) },
    getSessionAgentSwitchIntent: () => null, listRunningSessions: () => [],
    bootValues: () => ({ ...ports.profile(), auth: { user: ports.getAuthState().user, ownerId: owner.dataOwnerId, realm: 'cn' },
      platform: process.platform, locale: 'en', harness: { codex: true }, appVersion: layout.version }) };
}

function certificate(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-web-tls-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'openssl.cnf'), '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=' + domain + '\n[ext]\nsubjectAltName=DNS:' + domain + '\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'openssl.cnf',
    '-keyout', 'key.pem', '-out', 'cert.pem'], { cwd: dir, stdio: 'ignore' });
  const key = fs.readFileSync(path.join(dir, 'key.pem')), cert = fs.readFileSync(path.join(dir, 'cert.pem'));
  const pin = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  return { key, cert, pin };
}

test('local pairing and a mobile HTTPS password form reach the same Host port and renderer', { timeout: 60_000 }, async t => {
  const { key, cert, pin } = certificate(t);
  let host;
  const ports = new Set();
  const seenByFixture = [];
  const upstream = req => {
    assert.equal(req.socket.servername, domain);
    assert.ok(req.headers[INGRESS_HEADER] !== host.secret);
    assert.ok(!req.headers.authorization);
    seenByFixture.push(req.url);
    return http.request(host.base + req.url, { method: req.method, agent: false,
      headers: { ...req.headers, host: host.tunnel.host, [INGRESS_HEADER]: host.secret } });
  };
  const edge = https.createServer({ key, cert }, (req, res) => {
    const backend = upstream(req);
    res.on('close', () => backend.destroy());
    backend.on('error', () => res.destroy());
    backend.on('response', reply => { res.writeHead(reply.statusCode, reply.headers); reply.on('error', () => res.destroy()); reply.pipe(res); });
    req.pipe(backend);
  });
  let upgradeStatus;
  edge.on('upgrade', (req, socket) => {
    const backend = upstream(req);
    backend.on('response', reply => { upgradeStatus = reply.statusCode; reply.resume(); socket.end('HTTP/1.1 ' + reply.statusCode + ' Forbidden\r\nConnection: close\r\n\r\n'); });
    backend.on('upgrade', (_reply, peer) => { upgradeStatus = 101; peer.destroy(); socket.destroy(); });
    backend.on('error', () => socket.destroy());
    backend.end();
  });
  edge.listen(0, '127.0.0.1');
  await once(edge, 'listening');
  t.after(() => { edge.closeAllConnections(); edge.close(); });
  const origin = 'https://' + domain + ':' + edge.address().port;
  const listenerCount = () => process.getActiveResourcesInfo().filter(kind => kind === 'TCPServerWrap').length;
  const before = listenerCount();
  let now = Date.now();
  host = await startPublicWebFixture(t, { origin, deps: async fixture => ({ ...await desktop(t, fixture), webAuth: createWebAuth({ now: () => now }) }) });
  assert.equal(listenerCount(), before + 1);
  for (const event of ['request', 'upgrade']) host.server.prependListener(event, req => ports.add(req.socket.localPort));
  const guestRequest = (pathname, headers = {}) => new Promise((resolve, reject) => {
    const req = https.request({ hostname: '127.0.0.1', port: edge.address().port, path: pathname, servername: domain, ca: cert,
      method: 'POST', headers: { host: 'localhost', [INGRESS_HEADER]: 'guest-supplied-value', ...headers } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(await guestRequest('/api/sessions/list', { origin }), 401);
  assert.equal(await guestRequest('/api/companions/list', { origin }), 401);
  assert.equal(await guestRequest('/api/settings/appearance/set', { origin }), 401);
  assert.equal(await guestRequest('/api/sessions/list', { origin: 'https://other.test' }), 403);
  const browser = await chromium.launch({ executablePath: process.env.CINDY_TEST_CHROMIUM, headless: true,
    args: ['--use-mock-keychain', '--no-proxy-server', '--disable-background-networking', '--disable-component-update',
      '--host-resolver-rules=EXCLUDE 127.0.0.1, MAP ' + domain + ' 127.0.0.1, MAP * ~NOTFOUND', '--ignore-certificate-errors-spki-list=' + pin] });
  try {
    const context = await browser.newContext({ ...devices['Pixel 7'], locale: 'en-US', serviceWorkers: 'block' });
    const desktopContext = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' });
    for (const client of [context, desktopContext]) await client.route('**/*', route => {
      const url = new URL(route.request().url());
      return [origin, host.base].includes(url.origin) || ['data:', 'blob:'].includes(url.protocol) ? route.continue() : route.abort();
    });
    const local = await desktopContext.newPage(), mobile = await context.newPage();
    const tasks = page => page.evaluate(async () => (await window.electronAPI.localDb.sessions.list()).map(row => row.id));
    await local.goto(host.base);
    assert.ok(await local.locator('#status').isVisible());
    const pair = await httpResult(host.base, '/web/pair', { method: 'POST', headers: { authorization: 'Bearer ' + host.bearer } });
    await local.goto(host.base + '/connect#pair=' + JSON.parse(pair.text).code);
    await local.waitForURL(host.base + '/');
    await local.waitForFunction(() => !!window.electronAPI?.localDb?.sessions);
    assert.ok((await tasks(local)).includes(task));
    await mobile.goto(origin);
    assert.equal(await mobile.locator('#password').isVisible(), true);
    assert.equal(await mobile.evaluate(() => typeof window.__cindyBoot), 'undefined');
    assert.equal((await mobile.goto(origin + imagePath)).status(), 401);
    await mobile.goto(origin);
    await mobile.locator('#password').fill('wrong');
    await mobile.getByRole('button', { name: 'Sign in' }).click();
    await mobile.getByRole('alert').waitFor();
    await mobile.locator('#password').fill(host.password);
    await mobile.getByRole('button', { name: 'Sign in' }).click();
    await mobile.waitForURL(origin + '/');
    await mobile.waitForFunction(() => !!window.electronAPI?.localDb?.sessions);
    assert.deepEqual(await tasks(mobile), await tasks(local));
    const companions = page => page.evaluate(async () => (await window.electronAPI.localDb.bots.list()).map(bot => bot.id));
    assert.deepEqual(await companions(mobile), ['fixture-companion']);
    assert.deepEqual(await companions(local), await companions(mobile));
    await mobile.goto(origin + '/#/cc-agent/' + task);
    await mobile.locator('[contenteditable="true"]').last().waitFor();
    assert.ok(await mobile.evaluate(() => !!document.querySelector('script[type=module][src^="/assets/"]')));
    const [session] = await context.cookies(origin);
    assert.deepEqual([session.name, session.httpOnly, session.secure, session.sameSite, session.domain, session.path],
      ['__Host-cindy_host_web', true, true, 'Strict', domain, '/']);
    assert.ok(!(await mobile.evaluate(() => document.cookie)).includes(session.value));
    const result = await mobile.evaluate(async ({ imagePath, task }) => {
      const upload = await fetch('/api/attachments/upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream',
        'x-cindy-attachment-type': 'text/plain', 'x-cindy-attachment-name': 'mobile.txt', 'x-cindy-attachment-size': '4', 'x-cindy-attachment-session': task }, body: 'demo' });
      const fetched = await fetch(imagePath);
      if (!fetched.ok) throw Error('Fixture image HTTP ' + fetched.status + ' ' + await fetched.text());
      const image = new Image(); image.src = imagePath; await image.decode();
      const settings = await fetch('/api/settings/appearance/set', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patch: { terminalSize: 17 } }) });
      const deniedImage = await fetch(imagePath.replace(task, 'another-task'));
      const events = await fetch('/events?protocol=2');
      const reader = events.body.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      const rejectedSocket = await new Promise(resolve => {
        const socket = new WebSocket('wss://' + location.host + '/control/platform/socket');
        socket.onopen = () => { socket.close(); resolve(false); }; socket.onerror = () => resolve(true);
      });
      return { upload: upload.status, receipt: !!(await upload.json()).ref, width: image.naturalWidth, deniedImage: deniedImage.status,
        terminalSize: (await settings.json()).terminalSize, subscribed: first.includes(': connected'), rejectedSocket, native: (await fetch('/api/runtime-plugins', { method: 'POST' })).status };
    }, { imagePath, task });
    assert.deepEqual(result, { upload: 200, receipt: true, width: 1, deniedImage: 404, terminalSize: 17, subscribed: true, rejectedSocket: true, native: 403 });
    assert.equal(await local.evaluate(async () => (await (await fetch('/api/profile', { method: 'POST' })).json()).appearance.terminalSize), 17);
    assert.equal(upgradeStatus, 403);
    assert.equal(await mobile.evaluate(async () => (await fetch('/api/auth/logout', { method: 'POST' })).status), 200);
    await mobile.reload();
    await mobile.locator('#password').waitFor();
    assert.equal((await context.cookies(origin)).length, 0);
    assert.ok((await tasks(local)).includes(task));
    await mobile.locator('#password').fill(host.password);
    await mobile.getByRole('button', { name: 'Sign in' }).click();
    await mobile.waitForFunction(() => !!window.electronAPI?.localDb?.sessions);
    now += WEB_SESSION_SECONDS * 1000;
    assert.equal((await mobile.goto(origin + imagePath)).status(), 401);
    await mobile.goto(origin);
    await mobile.locator('#password').waitFor();
    assert.deepEqual([...ports], [host.server.address().port]);
    assert.ok(seenByFixture.some(url => url.startsWith('/assets/')));
    assert.ok(!seenByFixture.some(url => url.startsWith('/web/pair') || url.startsWith('/web/session')));
  } finally { await browser.close(); }
});
