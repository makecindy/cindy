import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { INGRESS_HEADER } from '../public-web.mjs';
import { createHostServer } from '../server.mjs';

const password = randomBytes(20).toString('hex');
const salt = randomBytes(16);
const hash = scryptSync(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 }).toString('hex');

export function httpResult(base, pathname, { method = 'GET', headers = {}, body, agent = false } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(new URL(pathname, base), { method, headers, agent }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

export async function startPublicWebFixture(t, { origin = 'https://cindy-web.test', configure, deps = {} } = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-web-auth-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const owner = { canEnterApp: true, dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
  const record = { profile: profileDir, publicOrigin: origin, ownerHash: createHash('sha256').update(owner.dataOwnerId).digest('hex'),
    salt: salt.toString('hex'), hash };
  const secret = randomBytes(32).toString('hex');
  const bearer = randomBytes(32).toString('base64url');
  const recordPath = path.join(profileDir, 'password.json'), ingressPath = path.join(profileDir, 'ingress');
  fs.writeFileSync(recordPath, JSON.stringify(record), { mode: 0o600 });
  fs.writeFileSync(ingressPath, secret + '\n', { mode: 0o600 });
  const env = { CINDY_HOST_PUBLIC_WEB_PASSWORD_FILE: recordPath, CINDY_HOST_PUBLIC_WEB_INGRESS_FILE: ingressPath };
  configure?.({ env, record, recordPath, ingressPath });
  const webDir = path.join(profileDir, 'web');
  fs.mkdirSync(path.join(webDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), '<html><head></head><body><main>Fixture task</main></body></html>');
  fs.writeFileSync(path.join(webDir, 'assets', 'fixture.txt'), 'private fixture asset');
  const shimPath = path.join(webDir, 'shim.js');
  fs.writeFileSync(shimPath, 'window.fixtureReady = true;');
  const tasks = [{ id: 'task-1', title: 'Fixture task' }];
  const events = createEventHub();
  const ports = typeof deps === 'function' ? await deps({ profileDir, owner, events }) : deps;
  const server = createHostServer({ publicWeb: { env, profileDir, readOwner: () => owner },
    token: bearer, instanceId: 'fixture-host', isOwnerReady: () => true, serverLog: { warn() {} },
    ipcRoute: createHostIpcRoute({ entries: [], bindings: {}, readOwnerStamp: () => owner }),
    events, webDir, shimPath, shimPrebuilt: true, bootValues: { auth: { user: { id: owner.dataOwnerId }, ownerId: owner.dataOwnerId } },
    getAuthState: () => ({ ...owner, authenticated: true, mode: 'cloud', user: { id: owner.dataOwnerId } }),
    me: () => ({ owner: owner.dataOwnerId }), listSessions: () => tasks, profile: () => ({}),
    settings: { setAppearance: input => input }, probe: () => ({ service: 'cindy-host' }), ...ports });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const tunnel = { host: new URL(origin).host, [INGRESS_HEADER]: secret };
  const post = (pathname, body, headers) => httpResult(base, pathname, { method: 'POST', body: JSON.stringify(body),
    headers: { ...tunnel, origin, 'content-type': 'application/json', ...headers } });
  const login = (value = password) => httpResult(base, '/web/login', { method: 'POST',
    body: new URLSearchParams({ password: value }).toString(), headers: { ...tunnel, origin, 'content-type': 'application/x-www-form-urlencoded' } });
  return { base, server, origin, owner, bearer, secret, password, recordPath, ingressPath, webDir, tunnel, login, post, tasks, events };
}
