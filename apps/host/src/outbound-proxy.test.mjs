import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  describeHostOutboundProxy,
  getHostOutboundPathSnapshotFor,
  invalidateHostOutboundProxyCache,
  resolveHostOutboundProxy,
  useHostChromiumProxySession,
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

test('Host honors configured bypass domains before system proxy, keeps env precedence, and reacts immediately on cache invalidation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bypass-'));
  const prevDir = process.env.CINDY_HOST_DATA_DIR;
  let resolveCalls = 0;
  t.after(() => {
    useHostChromiumProxySession(null);
    if (prevDir === undefined) delete process.env.CINDY_HOST_DATA_DIR; else process.env.CINDY_HOST_DATA_DIR = prevDir;
    invalidateHostOutboundProxyCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.CINDY_HOST_DATA_DIR = dir;
  useHostChromiumProxySession({
    async resolveProxy() {
      resolveCalls += 1;
      return 'PROXY 127.0.0.1:7897';
    },
  });
  invalidateHostOutboundProxyCache();

  await withProxyEnv(t, {}, async () => {
    const target = 'https://chatgpt.com/backend-api/codex';
    assert.equal(await resolveHostOutboundProxy(target), 'http://127.0.0.1:7897');
    assert.equal(resolveCalls, 1);

    fs.writeFileSync(path.join(dir, 'outbound-proxy-bypass-settings.json'), JSON.stringify({ domains: 'chatgpt.com' }));
    invalidateHostOutboundProxyCache();

    assert.equal(await resolveHostOutboundProxy(target), null);
    assert.equal(resolveCalls, 1);
    const { at: _at, ...snap } = getHostOutboundPathSnapshotFor([target]);
    assert.deepEqual(snap, { source: 'system', kind: 'direct', upstream: 'https://chatgpt.com' });

    assert.equal(await resolveHostOutboundProxy('https://other.example.test/v1'), 'http://127.0.0.1:7897');
    assert.equal(resolveCalls, 2);

    fs.rmSync(path.join(dir, 'outbound-proxy-bypass-settings.json'), { force: true });
    invalidateHostOutboundProxyCache();
    assert.equal(await resolveHostOutboundProxy(target), 'http://127.0.0.1:7897');
    assert.equal(resolveCalls, 3);
  });

  fs.writeFileSync(path.join(dir, 'outbound-proxy-bypass-settings.json'), JSON.stringify({ domains: 'chatgpt.com' }));
  invalidateHostOutboundProxyCache();
  await withProxyEnv(t, { HTTPS_PROXY: 'http://127.0.0.1:7890' }, async () => {
    assert.equal(await resolveHostOutboundProxy('https://chatgpt.com/backend-api/codex'), 'http://127.0.0.1:7890');
  });
});
