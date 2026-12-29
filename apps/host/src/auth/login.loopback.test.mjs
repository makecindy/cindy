import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

import { CindyAuthClient, parseAuthSessionRecord } from '@cindy/auth-client';

import { runHostLogin } from './login.mjs';

test('completes the loopback login against a stub provider and stores the session', async () => {
  const provider = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const redirect = url.searchParams.get('redirect_uri') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const target = new URL(redirect);
    target.searchParams.set('code', 'stub-authorization-code');
    target.searchParams.set('state', state);
    response.writeHead(302, { location: target.toString() }).end();
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const providerPort = provider.address().port;

  let openedUrl = '';
  const written = new Map();
  const exchanged = [];
  const signedIn = [];
  try {
    const result = await runHostLogin({
      client: {
        getProviders: async () => ({ social: ['google'] }),
        buildAuthorizeUrl: ({ redirectUri, codeChallenge, state }) => {
          const url = new URL(`http://127.0.0.1:${providerPort}/authorize`);
          url.searchParams.set('redirect_uri', redirectUri);
          url.searchParams.set('code_challenge', codeChallenge);
          url.searchParams.set('state', state);
          return url.toString();
        },
        exchangeAuthorizationCode: async (code, verifier) => {
          exchanged.push({ code, verifier });
          return { status: 'ok', refreshToken: 'fixture-refresh-value', accessToken: 'fixture-fresh-access' };
        },
      },
      store: { write: (key, value) => written.set(key, value) },
      region: 'global',
      authApiBaseUrl: 'https://auth.example.invalid',
      openBrowser: async (url) => {
        openedUrl = url;
        const authorized = await fetch(url, { redirect: 'manual' });
        await fetch(authorized.headers.get('location'), { redirect: 'manual' });
      },
      onSignedIn: async (token) => { signedIn.push({ token, saved: written.size }); },
    });

    assert.deepEqual(result, { authenticated: true, realm: 'global', method: 'google' });
    assert.deepEqual(signedIn, [{ token: 'fixture-fresh-access', saved: 1 }]);
    assert.equal(exchanged.length, 1);
    assert.equal(exchanged[0].code, 'stub-authorization-code');
    assert.ok(exchanged[0].verifier.length >= 43, 'PKCE verifier is sent with the exchange');
    const challenge = new URL(openedUrl).searchParams.get('code_challenge');
    assert.equal(
      challenge,
      createHash('sha256').update(exchanged[0].verifier).digest('base64url'),
    );
    const stored = [...written.values()][0];
    assert.match(stored, /fixture-refresh-value/);
    assert.match(stored, /"global"/);
  } finally {
    await new Promise((resolve) => provider.close(() => resolve()));
  }
});

function loopbackLogin(overrides = {}) {
  const authorize = {};
  const exchanged = [];
  const written = new Map();
  const callback = (params) => {
    const url = new URL(authorize.redirectUri);
    for (const [key, value] of Object.entries({ state: authorize.state, ...params })) url.searchParams.set(key, value);
    return url;
  };
  const deps = {
    client: {
      getProviders: async () => ({ social: ['google'] }),
      buildAuthorizeUrl: (input) => {
        Object.assign(authorize, input);
        return 'https://auth.example.invalid/authorize';
      },
      exchangeAuthorizationCode: async (code) => {
        exchanged.push(code);
        return { status: 'ok', refreshToken: 'fixture-refresh-value' };
      },
    },
    store: { write: (key, value) => written.set(key, value) },
    region: 'global',
    authApiBaseUrl: 'https://auth.example.invalid',
    openBrowser: async () => {},
    ...overrides,
  };
  return { deps, authorize, exchanged, written, callback };
}

test('sends the browser on to the sign-in result page without the authorization code', async () => {
  const login = loopbackLogin();
  let page;
  login.deps.openBrowser = async () => {
    page = await fetch(login.callback({ code: 'stub-code' }), { redirect: 'manual' });
  };
  await runHostLogin(login.deps);
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), 'https://auth.example.invalid/desktop/login-callback?status=ok');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
});

test('ignores a sign-in it did not start and keeps waiting for its own', async () => {
  const login = loopbackLogin();
  let other;
  login.deps.openBrowser = async () => {
    other = await fetch(login.callback({ code: 'other-code', state: 'other-state' }), { redirect: 'manual' });
    assert.equal((await fetch(new URL('/favicon.ico', login.authorize.redirectUri))).status, 404);
    await fetch(login.callback({ code: 'own-code' }), { redirect: 'manual' });
  };
  assert.equal((await runHostLogin(login.deps)).authenticated, true);
  assert.match(other.headers.get('location'), /status=error&detail=STATE_MISMATCH$/);
  assert.deepEqual(login.exchanged, ['own-code']);
});

test('accepts the address pasted from a browser on another device', async () => {
  const warnings = [];
  const login = loopbackLogin({ warn: (line) => warnings.push(line) });
  const port = () => new URL(login.authorize.redirectUri).port;
  const answers = [
    () => 'not an address',
    () => login.callback({ code: 'other-code', state: 'other-state' }).href,
    () => login.callback({ code: 'other-code' }).href.replace(port(), String(Number(port()) - 1)),
    () => login.callback({ code: 'other-code' }).href.replace('127.0.0.1', 'example.invalid'),
    () => login.callback({ code: 'pasted-code' }).href.replace('http://', ''),
  ];
  login.deps.readCallbackAddress = async () => answers.shift()();
  assert.equal((await runHostLogin(login.deps)).authenticated, true);
  assert.deepEqual(login.exchanged, ['pasted-code']);
  assert.equal(warnings.length, 4);
  assert.doesNotMatch(warnings.join('\n'), /other-code|other-state/);
});

test('stops asking for an address once the browser on this computer finishes', async () => {
  const login = loopbackLogin();
  let stopped = false;
  login.deps.readCallbackAddress = (signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => { stopped = true; resolve(null); }, { once: true });
    void fetch(login.callback({ code: 'browser-code' }), { redirect: 'manual' });
  });
  await runHostLogin(login.deps);
  assert.equal(stopped, true);
  assert.deepEqual(login.exchanged, ['browser-code']);
});

test('reports provider errors, cancellation and expired codes without storing a session', async () => {
  const denied = loopbackLogin();
  denied.deps.openBrowser = async () => {
    await fetch(denied.callback({ error: 'SOCIAL_AUTH_DENIED' }), { redirect: 'manual' });
  };
  await assert.rejects(runHostLogin(denied.deps), /authorization failed: SOCIAL_AUTH_DENIED/);

  const cancelled = loopbackLogin({ readCallbackAddress: async () => { throw new Error('Sign-in cancelled'); } });
  await assert.rejects(runHostLogin(cancelled.deps), /Sign-in cancelled/);
  await assert.rejects(fetch(cancelled.callback({ code: 'late-code' })), 'the callback listener is closed');

  const expired = loopbackLogin();
  expired.deps.readCallbackAddress = async () => expired.callback({ code: 'expired-code' }).href;
  expired.deps.client.exchangeAuthorizationCode = async () => { throw Object.assign(new Error('raw'), { code: 'INVALID_AUTH_CODE' }); };
  await assert.rejects(runHostLogin(expired.deps), /expired or was already used/);

  for (const login of [denied, cancelled, expired]) assert.equal(login.written.size, 0);
});

async function fakeAuthServers(kind, logout = 'ok') {
  const hits = [];
  const servers = {};
  for (const region of ['cn', 'global']) {
    const server = createServer((request, response) => {
      hits.push(`${region} ${request.url}`);
      const json = (value) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      const membership = { id: `fixture-${region}-member`, kind, role: 'owner', displayName: 'Fixture', email: null,
        orgId: kind === 'org' ? 'fixture-org' : null, orgName: kind === 'org' ? 'Fixture Org' : null };
      if (request.url === '/api/auth/providers') return json({ region, attribution: 'email', email: true, phone: false, social: ['google'] });
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname.endsWith('/authorize')) {
        const target = new URL(url.searchParams.get('redirect_uri'));
        target.searchParams.set('code', 'fixture-code');
        target.searchParams.set('state', url.searchParams.get('client_state'));
        return response.writeHead(302, { location: target.href }).end();
      }
      if (request.url === '/api/auth/token') return json({ status: 'ok', accessToken: 'fixture-access-value', refreshToken: `fixture-refresh-${region}`, membership });
      if (request.url === '/api/auth/logout') {
        if (logout === 'hang') return undefined;
        if (logout === 'fail') return response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'INTERNAL' } }));
        return json({ status: 'ok' });
      }
      return response.writeHead(404).end('{}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers[region] = { server, url: `http://127.0.0.1:${server.address().port}` };
  }
  const close = () => Promise.all(Object.values(servers).map(({ server }) => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  }));
  return { hits, servers, close };
}

test('login follows the Desktop rule: personal accounts stay in the package region, organizations may cross', async () => {
  for (const [packageRegion, region, kind, admitted] of [
    ['global', 'cn', 'personal', false],
    ['cn', 'global', 'personal', false],
    ['global', 'cn', 'org', true],
    ['cn', 'global', 'org', true],
    ['global', 'global', 'personal', true],
    ['cn', 'cn', 'personal', true],
  ]) {
    const label = `package ${packageRegion}, --region=${region}, ${kind}`;
    const fake = await fakeAuthServers(kind);
    const written = new Map();
    try {
      const login = runHostLogin({
        client: new CindyAuthClient({ baseUrl: fake.servers[region].url, region, deviceId: 'fixture-device', clientType: 'desktop', fetch }),
        store: { write: (key, value) => written.set(key, value) },
        deviceId: 'fixture-device',
        region,
        packageRegion,
        authApiBaseUrl: fake.servers[region].url,
        openBrowser: async (url) => { await fetch(url); },
      });
      if (admitted) {
        assert.deepEqual(await login, { authenticated: true, realm: region, method: 'google' }, label);
        assert.equal(parseAuthSessionRecord([...written.values()][0])?.realm, region, label);
      } else {
        await assert.rejects(login, (error) => error.code === 'HOST_CROSS_REGION_PERSONAL_ACCOUNT'
          && error.message.includes(`"${region}" region`) && error.message.includes(`"${packageRegion}" region`), label);
        assert.equal(written.size, 0, `${label}: no session is saved`);
        assert.deepEqual(fake.hits.filter((hit) => hit.endsWith('/api/auth/logout')), [`${region} /api/auth/logout`], label);
      }
      if (admitted) assert.equal(fake.hits.some((hit) => hit.endsWith('/api/auth/logout')), false, label);
      assert.ok(fake.hits.length > 0 && fake.hits.every((hit) => hit.startsWith(`${region} `)), label);
    } finally {
      await fake.close();
    }
  }
});

test('a refused login ends its session at most best effort and stays refused', async () => {
  for (const logout of ['fail', 'hang']) {
    const fake = await fakeAuthServers('personal', logout);
    const warnings = [];
    const written = new Map();
    try {
      await assert.rejects(runHostLogin({
        client: new CindyAuthClient({ baseUrl: fake.servers.cn.url, region: 'cn', deviceId: 'fixture-device', clientType: 'desktop', fetch }),
        store: { write: (key, value) => written.set(key, value) }, deviceId: 'fixture-device',
        region: 'cn', packageRegion: 'global', authApiBaseUrl: fake.servers.cn.url,
        openBrowser: async (url) => { await fetch(url); }, warn: (line) => warnings.push(line), refusedSessionLogoutTimeoutMs: 50,
      }), (error) => error.code === 'HOST_CROSS_REGION_PERSONAL_ACCOUNT', logout);
      assert.equal(written.size, 0, logout);
      assert.equal(warnings.length, 1, logout);
      assert.doesNotMatch(warnings[0], /fixture-access-value|fixture-cn-member|fixture-device/, logout);
      assert.ok(fake.hits.every((hit) => hit.startsWith('cn ')), logout);
    } finally {
      await fake.close();
    }
  }
});

test('a cn release judges sign-in against cn with CINDY_HOST_REGION unset', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const hostDir = fileURLToPath(new URL('../..', import.meta.url));
  const script = `
    globalThis.__CINDY_HOST_RELEASE__ = { region: 'cn' };
    const { hostPackageRegion, assertHostSessionRegion } = await import(${JSON.stringify(new URL('./region-policy.ts', import.meta.url).href)});
    const verdict = (sessionRealm) => { try { assertHostSessionRegion({ packageRegion: hostPackageRegion(), sessionRealm, membershipKind: 'personal' }); return 'admitted'; } catch (error) { return error.code; } };
    process.stdout.write(JSON.stringify({ region: hostPackageRegion(), cn: verdict('cn'), global: verdict('global') }));`;
  const env = { ...process.env };
  delete env.CINDY_HOST_REGION;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--input-type=module', '-e', script], { cwd: hostDir, env });
  assert.deepEqual(JSON.parse(stdout), { region: 'cn', cn: 'admitted', global: 'HOST_CROSS_REGION_PERSONAL_ACCOUNT' });
});
