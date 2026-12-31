import assert from 'node:assert/strict';
import test from 'node:test';

import {
  describeHostOutboundProxy, getHostOutboundPathSnapshotFor, resolveHostOutboundProxy,
  startHostSystemProxySettings, useHostChromiumProxySession,
} from './outbound-proxy.ts';

const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'CINDY_CLI_PROXY_BRIDGE_URL'];

async function withProxyEnv(t, env, fn) {
  const saved = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of PROXY_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  });
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  return fn();
}

const ENV_ROWS = [
  ['credentialed HTTPS_PROXY, returned verbatim', { HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' }, 'https://api.example.test/v1', 'http://user:secret@127.0.0.1:7890'],
  ['lowercase https_proxy', { https_proxy: 'http://127.0.0.1:7890' }, 'https://api.example.test/v1', 'http://127.0.0.1:7890'],
  ['HTTP_PROXY does not cover an https upstream', { HTTP_PROXY: 'http://127.0.0.1:7890' }, 'https://api.example.test/v1', null],
  ['HTTP_PROXY covers an http upstream', { HTTP_PROXY: 'http://127.0.0.1:7890' }, 'http://api.example.test/v1', 'http://127.0.0.1:7890'],
  ['ALL_PROXY as the fallback', { ALL_PROXY: 'socks5://127.0.0.1:7891' }, 'https://api.example.test/v1', 'socks5://127.0.0.1:7891'],
  ['NO_PROXY exempts the upstream domain', { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'example.test' }, 'https://api.example.test/v1', null],
  ['a loopback upstream is never proxied', { HTTPS_PROXY: 'http://127.0.0.1:7890' }, 'https://127.0.0.1:8443/v1', null],
  ['no proxy variable at all', {}, 'https://api.example.test/v1', null],
  ['only NO_PROXY', { NO_PROXY: 'other.example' }, 'https://api.example.test/v1', null],
  ['inherited Cindy cli-proxy-bridge is ignored', { HTTPS_PROXY: 'http://127.0.0.1:54620', https_proxy: 'http://127.0.0.1:54620', CINDY_CLI_PROXY_BRIDGE_URL: 'http://127.0.0.1:54620' }, 'https://api.example.test/v1', null],
];

test('the Host forwards through the same proxy for every proxy-variable setting as before', async t => {
  for (const [name, env, upstream, expected] of ENV_ROWS) {
    await t.test(name, st => withProxyEnv(st, env, async () => {
      assert.equal(await resolveHostOutboundProxy(upstream), expected);
    }));
  }
});

test('the CLI bridge preserves the Host direct path on platforms without system proxy support', async t => {
  await withProxyEnv(t, {}, async () => {
    const url = 'https://cli-no-system-proxy.example.test/';
    t.after(() => useHostChromiumProxySession(null));
    await startHostSystemProxySettings({ platform: 'linux', makeHelper: () => assert.fail('unexpected helper') });
    assert.deepEqual(await resolveHostOutboundProxy.resolveCliProxyRoute(url), { proxy: null });
    assert.equal(getHostOutboundPathSnapshotFor([url]).kind, 'unknown');
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
    const { proxy } = await resolveHostOutboundProxy.resolveCliProxyRoute(url);
    assert.equal(proxy.port, 3128);
    assert.equal(proxy.hostname, '127.0.0.1');
  });
});

test('the CLI bridge rejects a missing or failed system session on supported hosts', async t => {
  await withProxyEnv(t, {}, async () => {
    const url = 'https://cli-session-unavailable.example.test/';
    t.after(() => useHostChromiumProxySession(null));
    await startHostSystemProxySettings({ platform: 'linux' });
    await assert.rejects(startHostSystemProxySettings({
      platform: 'win32', makeHelper: () => { throw new Error('synthetic helper startup failure'); },
    }), /synthetic helper startup failure/);
    await assert.rejects(resolveHostOutboundProxy.resolveCliProxyRoute(url), /route resolution failed/);
    useHostChromiumProxySession({ async resolveProxy() { throw new Error('synthetic PAC failure'); } });
    await assert.rejects(resolveHostOutboundProxy.resolveCliProxyRoute(url), /route resolution failed/);
    assert.equal(await resolveHostOutboundProxy(url), null);
  });
});

test('without proxy variables the Host records an unresolved path, not a confirmed direct one', async t => {
  for (const [name, env, upstream] of [
    ['no proxy variable at all', {}, 'https://none.example.test/v1'],
    ['only NO_PROXY', { NO_PROXY: 'other.example' }, 'https://no-proxy-only.example.test/v1'],
  ]) {
    await t.test(name, st => withProxyEnv(st, env, async () => {
      assert.equal(await resolveHostOutboundProxy(upstream), null);
      const { at, ...snapshot } = getHostOutboundPathSnapshotFor([upstream]);
      assert.equal(typeof at, 'number');
      assert.deepEqual(snapshot, { source: 'system', kind: 'unknown', reason: 'session_unavailable', upstream: new URL(upstream).origin });
    }));
  }
  await withProxyEnv(t, { HTTPS_PROXY: 'http://user:secret@127.0.0.1:7890' }, async () => {
    await resolveHostOutboundProxy('https://env.example.test/v1');
    const { at: _at, ...snapshot } = getHostOutboundPathSnapshotFor(['https://env.example.test']);
    assert.deepEqual(snapshot, { source: 'env', kind: 'proxy', proxy: 'http://127.0.0.1:7890', upstream: 'https://env.example.test' });
  });
  await withProxyEnv(t, {
    HTTPS_PROXY: 'http://127.0.0.1:54620',
    https_proxy: 'http://127.0.0.1:54620',
    CINDY_CLI_PROXY_BRIDGE_URL: 'http://127.0.0.1:54620',
  }, async () => {
    assert.equal(describeHostOutboundProxy().environmentVariables, false);
    assert.equal(await resolveHostOutboundProxy('https://bridge-leak.example.test/v1'), null);
    const { at: _at, ...snapshot } = getHostOutboundPathSnapshotFor(['https://bridge-leak.example.test']);
    assert.deepEqual(snapshot, { source: 'system', kind: 'unknown', reason: 'session_unavailable', upstream: 'https://bridge-leak.example.test' });
  });
});
