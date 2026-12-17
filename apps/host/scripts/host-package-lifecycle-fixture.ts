import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { serializeAuthSessionRecord } from '@cindy/auth-client';
import { AUTH_SESSION_KEY } from '../../desktop/src/main/authCredentialKeys.ts';
import { createCredentialStore } from '../src/credentials/store.mjs';

export async function lifecycleAccount(dir: string, release: string, region: 'global' | 'cn') {
  assert.equal(process.platform, 'win32');
  const profile = path.join(dir, 'Host profile');
  const home = path.join(dir, 'test user');
  const endpoints = path.join(dir, 'endpoints');
  const temp = path.join(dir, 'temp');
  const appdata = path.join(home, 'Roaming');
  const local = path.join(home, 'Local');
  await Promise.all([profile, endpoints, temp, appdata, local].map(p => mkdir(p, { recursive: true })));
  const owner = 'win-test-' + randomUUID();
  const refresh = randomUUID();
  const access = randomUUID();
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'SystemDrive', 'ComSpec', 'Path', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData',
    'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS']) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: appdata, LOCALAPPDATA: local, TEMP: temp, TMP: temp,
    LANG: 'zh_CN.UTF-8', CINDY_TEST_MANAGED_STOP: '1', CINDY_HOST_PORT: '0', CINDY_HOST_DATA_DIR: profile, CINDY_HOST_APP_DATA_DIR: profile,
    CINDY_HOST_REGION: region, CINDY_HOST_ENDPOINT_DIR: endpoints, TSX_DISABLE_CACHE: '1', XDT_DISABLE_MODELS_FETCH: '1',
    XDT_DEVICE_ID_OVERRIDE: 'windows-lifecycle-fixture', NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' });
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'ca.pem');
  await promisify(execFile)('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',key,
    '-out',cert,'-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1'], { env, windowsHide: true, timeout: 20_000 });
  env.NODE_EXTRA_CA_CERTS = cert;
  const member = { id: owner, kind: 'personal', role: 'owner', displayName: 'Lifecycle test', email: null, orgId: null, orgName: null };
  const auth = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    let body: unknown;
    if (req.method === 'POST' && req.url === '/api/auth/refresh') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (JSON.parse(raw).refreshToken === refresh) body = { membership: member, accessToken: access, refreshToken: refresh };
    } else if (req.headers.authorization === 'Bearer ' + access) {
      if (req.url === '/api/me') body = { passportId: owner, membership: member, identities: [member] };
      if (req.url === '/api/model-access/models') body = { schemaVersion: 5, accountTier: 'paid', models: [] };
      if (req.url === '/api/model-access/credentials') body = { apiKey: 'synthetic-gateway-key', endpoint: url + '/gateway' };
    }
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? {}));
  });
  auth.listen(0, '127.0.0.1');
  await once(auth, 'listening');
  const url = 'https://127.0.0.1:' + (auth.address() as AddressInfo).port;
  const close = async () => { auth.closeAllConnections(); await new Promise<void>(r => auth.close(() => r())); };
  try {
    await writeFile(path.join(endpoints, region === 'global' ? 'endpoint.global.json' : 'endpoint.json'),
      JSON.stringify({ authApiBaseUrl: url, deviceLinkApiBaseUrl: url, modelAccessApiBaseUrl: url }));
    const manifest = JSON.parse(await readFile(path.join(release, 'release.json'), 'utf8'));
    assert.equal(manifest.region, region);
    const seed = { userDataDir: profile, electronBinary: path.join(release, manifest.electronBinary),
      run: (binary: string, argv: string[], options: Parameters<typeof spawnSync>[2]) =>
        spawnSync(binary, argv, { ...options, env: { ...env, CINDY_HOST_CREDENTIAL_APP: 'Cindy' } }) };
    const store = await createCredentialStore(seed);
    store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord(region, refresh));
    return { env, owner, profile, close };
  } catch (e) { await close(); throw e; }
}
