import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import test from 'node:test';
import { initLogger } from '../../desktop/src/main/logger.ts';
import { createCredentialStore } from './credentials/store.mjs';
import { createHostDiscord } from './discord.ts';
import { hostOutbound } from './outbound.mjs';
import { useHostChromiumProxySession } from './outbound-proxy.ts';
import { createDiscordPlatformFixture } from './test-support/discord-platform.mjs';

function watchProgress(t, read, idleChecks = 100) {
  const stuck = Promise.withResolvers();
  stuck.promise.catch(() => {});
  let last = read();
  let idle = 0;
  // real-wait: a blocked process runs no checks, so a stalled disk costs one check while an unanswered request uses them all.
  const timer = setInterval(() => {
    const current = read();
    idle = current === last ? idle + 1 : 0;
    last = current;
    if (idle < idleChecks) return;
    clearInterval(timer);
    stuck.reject(new Error(`Discord requests stopped making progress: ${current}`));
  }, 100);
  t.after(() => clearInterval(timer));
  return action => Promise.race([action, stuck.promise]);
}

test('Host Discord distinguishes REST redirects from CONNECT refusals without replaying writes', { timeout: 120_000 }, async t => {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'cindy-discord-rest-'));
  const ownerRoot = path.join(profileDir, 'owner');
  const logDir = path.join(profileDir, 'logs');
  const logStreams = [];
  const createWriteStream = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', (file, options) => {
    const stream = createWriteStream(file, options);
    if (typeof file === 'string' && file.startsWith(logDir + path.sep)) {
      stream.cork();
      logStreams.push(stream);
    }
    return stream;
  });
  async function settleLogStreams() {
    const results = await Promise.allSettled(logStreams.map(stream => {
      const completion = finished(stream, { cleanup: true, error: false });
      if (!stream.writableEnded && !stream.destroyed) stream.end();
      return completion;
    }));
    return results.find(result => result.status === 'rejected');
  }
  t.after(async () => {
    const failure = await settleLogStreams();
    try {
      await rm(profileDir, { recursive: true, force: true });
    } finally {
      if (failure) throw failure.reason;
    }
  });
  await mkdir(ownerRoot);
  initLogger({ logDir, level: 'debug', isPackaged: true, version: 'discord-rest-fixture' });
  const credentials = await createCredentialStore({
    userDataDir: profileDir, platform: 'linux', keyPromise: Promise.resolve(Buffer.alloc(16, 23)),
  });
  const platform = await createDiscordPlatformFixture();
  const proxy = await platform.useProxiedRest(t);
  let im;
  const host = createHostDiscord({
    profileDir, ownerRoot, ownerId: 'discord-rest-fixture', credentials,
    isCurrent: () => true,
    assertWritable() {},
    media: {}, files: {}, resolveImageUrl: () => null,
    attach(transport) {
      im = transport;
      return { async drain() {}, unregister() {} };
    },
  });
  const counts = () => ({
    connects: proxy.connects.length,
    direct: proxy.directDials.length,
    rest: platform.restRequests.length,
    messages: platform.restRequests.filter(({ method, endpoint }) =>
      method === 'POST' && endpoint.endsWith('/messages')).length,
  });
  let step = 'connecting';
  const progressing = watchProgress(t, () => JSON.stringify({ step, gateway: platform.opens, ...counts() }));
  async function measure(name, action) {
    step = name;
    const before = counts();
    await progressing(action());
    const after = counts();
    const delta = Object.fromEntries(Object.keys(before).map(key => [key, after[key] - before[key]]));
    const status = host.readStatus().status.kind;
    t.diagnostic(JSON.stringify({ name, status, ...delta }));
    assert.equal(status, 'connected');
    return delta;
  }
  const send = text => im.sendText(platform.ownerUserId, text);
  try {
    await progressing(host.start());
    const binding = await progressing(
      host.control({ action: 'connect', token: platform.token, ownerUserId: platform.ownerUserId }));
    assert.equal(binding.configured, true);
    if (host.readStatus().status.kind === 'connecting') {
      await progressing(new Promise(resolve => {
        const unsubscribe = im.onStatusChange(status => {
          if (status.kind === 'connected' || status.kind === 'error') {
            unsubscribe();
            resolve();
          }
        });
      }));
    }
    assert.deepEqual(await measure('healthy', async () => {
      assert.ok((await send('first fixture message')).messageId);
    }), { connects: 1, direct: 0, rest: 1, messages: 1 });

    proxy.refuse(502);
    assert.deepEqual(await measure('refused', async () => {
      await assert.rejects(send('refused fixture message'), TypeError);
    }), { connects: 1, direct: 0, rest: 0, messages: 0 });

    proxy.refuse(407);
    assert.deepEqual(await measure('authentication rejected', async () => {
      await assert.rejects(send('auth rejected fixture message'), TypeError);
    }), { connects: 1, direct: 0, rest: 0, messages: 0 });

    proxy.refuse(undefined);
    platform.setMessagePostStatus(302);
    assert.deepEqual(await measure('platform redirect', async () => {
      await assert.rejects(send('redirected fixture message'), error =>
        error instanceof TypeError && error.cause?.message === 'unexpected redirect');
    }), { connects: 1, direct: 0, rest: 1, messages: 1 });

    platform.setMessagePostStatus(400);
    assert.deepEqual(await measure('platform error', async () => {
      await assert.rejects(send('invalid fixture message'), { status: 400, code: 50035 });
    }), { connects: 1, direct: 0, rest: 1, messages: 1 });
    platform.setMessagePostStatus(undefined);

    assert.deepEqual(await measure('recovered', async () => {
      assert.ok((await send('recovered fixture message')).messageId);
    }), { connects: 1, direct: 0, rest: 1, messages: 1 });

    process.env.HTTPS_PROXY = process.env.HTTPS_PROXY.replace(/^http:/, 'https:');
    assert.deepEqual(await measure('unsupported proxy configuration', async () => {
      assert.ok((await send('fixture message after direct fallback')).messageId);
    }), { connects: 0, direct: 1, rest: 1, messages: 1 });

    proxy.useDirect();
    useHostChromiumProxySession({
      async resolveProxy() { throw new Error('synthetic proxy resolution failure'); },
    });
    assert.deepEqual(await measure('proxy resolution failed', async () => {
      assert.ok((await send('fixture message after resolution failure')).messageId);
    }), { connects: 0, direct: 1, rest: 1, messages: 1 });
    assert.deepEqual(platform.unexpected, []);
    assert.ok(proxy.connects.every(target => target === 'discord.com:443'));
  } finally {
    useHostChromiumProxySession(null);
    await host.close();
    hostOutbound.resetOutboundFetchStateForTest();
    await platform.close();
  }

  const failure = await settleLogStreams();
  if (failure) throw failure.reason;
  const mainLogs = new Set(logStreams.map(stream => stream.path).filter(file =>
    /^main-.*[.]log$/.test(path.basename(file))));
  const log = (await Promise.all([...mainLogs].map(file => readFile(file, 'utf8')))).join('\n');
  for (const canary of [platform.token, platform.rejectedToken, ...proxy.canaries]) {
    assert.equal(log.includes(canary) || log.includes(encodeURIComponent(canary)), false, 'log contained a credential');
  }
  const warnings = log.split('\n').filter(line => /\[WARN \]/.test(line) && /discord|proxy/i.test(line));
  for (const line of warnings) t.diagnostic(line);
  assert.equal(warnings.filter(line => /unsupported-proxy-scheme — using direct connection/.test(line)).length, 1);
  assert.equal(warnings.filter(line => /system proxy resolution failed — using direct connection/.test(line)).length, 1);
  const proxyWarnings = warnings.filter(line => line.includes('[host:discord] Discord REST'));
  assert.equal(proxyWarnings.length, 2);
  assert.ok(proxyWarnings[0].includes('Discord REST proxy refused CONNECT (HTTP 502)'));
  assert.ok(proxyWarnings[1].includes('Discord REST proxy refused CONNECT (HTTP 407)'));
});
