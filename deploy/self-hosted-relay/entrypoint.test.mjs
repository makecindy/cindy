import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  applyClaim,
  buildChildArgs,
  createTrustedProxyMatcher,
  resolveClientIp,
  resolveSetupToken,
  SETUP_PATH,
  startSetupServer,
  validateClaimPayload,
} from './entrypoint.mjs';

function samplePayload(overrides = {}) {
  const relayId = '11111111-2222-4333-8444-555555555555';
  const ownerPublicKey = 'a'.repeat(43);
  return {
    init: {
      name: 'Docker relay',
      relayId,
      ownerUserId: 'user-1',
      ownerDeviceId: 'dev-1',
      ownerDeviceName: 'MacBook',
      ownerCredentialHash: 'b'.repeat(64),
      ownerPublicKey,
      ownerCert: { relayId, deviceId: 'dev-1', role: 'owner', signature: 'sig' },
    },
    agentNetBootstrap: {
      networkId: `private:${relayId}`,
      name: 'Docker relay',
      rootPublicKey: ownerPublicKey,
      ownerCertificate: { networkId: `private:${relayId}`, deviceId: 'dev-1', role: 'owner' },
    },
    publicUrl: 'https://relay.example.com/',
    auth: {
      issuer: 'https://auth.example.com/',
      region: 'global',
      peerIssuer: 'https://auth-cn.example.com/',
      peerRegion: 'cn',
    },
    ...overrides,
  };
}

describe('resolveSetupToken', () => {
  it('requires operator-provisioned SETUP_TOKEN or SETUP_TOKEN_FILE (>= 16 chars) and rejects placeholders', async () => {
    await assert.rejects(() => resolveSetupToken({}), /SETUP_TOKEN_REQUIRED/);
    await assert.rejects(() => resolveSetupToken({ SETUP_TOKEN: 'too-short-123' }), /INVALID_SETUP_TOKEN/);
    await assert.rejects(() => resolveSetupToken({ SETUP_TOKEN: 'replace-with-random-token-16-chars' }), /INVALID_SETUP_TOKEN/);
    await assert.rejects(() => resolveSetupToken({ SETUP_TOKEN: '${SETUP_TOKEN:?required}' }), /INVALID_SETUP_TOKEN/);

    const fromEnv = await resolveSetupToken({ SETUP_TOKEN: '  valid-env-setup-token-1234  ' });
    assert.deepEqual(fromEnv, { token: 'valid-env-setup-token-1234', source: 'env' });

    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-relay-token-'));
    try {
      const tokenPath = path.join(dir, 'token');
      await writeFile(tokenPath, 'valid-file-setup-token-5678\n', 'utf8');
      const fromFile = await resolveSetupToken({ SETUP_TOKEN_FILE: tokenPath, SETUP_TOKEN: 'ignored-env-token-9999' });
      assert.deepEqual(fromFile, { token: 'valid-file-setup-token-5678', source: 'file' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveClientIp', () => {
  it('walks X-Forwarded-For only for trusted proxies and ignores spoofed headers from untrusted peers', () => {
    const trusted = createTrustedProxyMatcher(['172.18.0.0/16']);
    assert.equal(
      resolveClientIp(
        { socket: { remoteAddress: '::ffff:172.18.0.2' }, headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.42' } },
        trusted,
      ),
      '203.0.113.42',
    );
    assert.equal(
      resolveClientIp(
        { socket: { remoteAddress: '198.51.100.9' }, headers: { 'x-forwarded-for': '203.0.113.42' } },
        trusted,
      ),
      '198.51.100.9',
    );
  });
});

describe('validateClaimPayload', () => {
  it('accepts valid public initialization payload and normalizes trailing slashes', () => {
    const result = validateClaimPayload(samplePayload());
    assert.equal(result.ok, true);
    assert.equal(result.value.publicUrl, 'https://relay.example.com');
    assert.equal(result.value.auth.issuer, 'https://auth.example.com');
    assert.equal(result.value.auth.peerIssuer, 'https://auth-cn.example.com');
  });

  it('rejects agentNetBootstrap identity mismatch', () => {
    const payload = samplePayload();
    payload.agentNetBootstrap.networkId = 'private:99999999-2222-4333-8444-555555555555';
    const result = validateClaimPayload(payload);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'RELAY_MISMATCH');
  });

  it('rejects non-https publicUrl for remote domains', () => {
    const result = validateClaimPayload(samplePayload({ publicUrl: 'http://relay.example.com' }));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_REQUEST');
  });

  it('rejects duplicate auth peer region', () => {
    const payload = samplePayload();
    payload.auth.peerRegion = 'global';
    const result = validateClaimPayload(payload);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BAD_REQUEST');
  });
});

describe('startSetupServer', () => {
  it('serves no web UI, enforces token + rate limit, and disables setup after one claim', async () => {
    let claimedPayload = null;
    const server = await startSetupServer({
      host: '127.0.0.1',
      port: 0,
      setupToken: 'secret-setup-token-1234',
      onClaim: async (payload) => {
        claimedPayload = payload;
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: 'waiting-for-claim' });

      assert.equal((await fetch(`${base}/`)).status, 404);
      assert.equal((await fetch(`${base}${SETUP_PATH}`)).status, 404);

      const bad = await fetch(`${base}${SETUP_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
        body: JSON.stringify(samplePayload()),
      });
      assert.equal(bad.status, 401);
      assert.equal((await bad.json()).error.code, 'SETUP_TOKEN_INVALID');

      const ok = await fetch(`${base}${SETUP_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer secret-setup-token-1234' },
        body: JSON.stringify(samplePayload()),
      });
      assert.equal(ok.status, 200);
      const okBody = await ok.json();
      assert.equal(okBody.event, 'initialized');
      assert.equal(okBody.relayId, samplePayload().init.relayId);
      assert.ok(claimedPayload);
      await server.claimed;

      const second = await fetch(`${base}${SETUP_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer secret-setup-token-1234' },
        body: JSON.stringify(samplePayload()),
      });
      assert.equal(second.status, 404);
    } finally {
      await server.close();
    }
  });

  it('rate-limits repeated invalid setup token attempts', async () => {
    const server = await startSetupServer({
      host: '127.0.0.1',
      port: 0,
      setupToken: 'valid-token-abcdefgh',
      onClaim: async () => {},
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${base}${SETUP_PATH}`, {
          method: 'POST',
          headers: { authorization: 'Bearer bad' },
          body: '{}',
        });
        assert.equal(res.status, 401);
      }
      const blocked = await fetch(`${base}${SETUP_PATH}`, {
        method: 'POST',
        headers: { authorization: 'Bearer valid-token-abcdefgh' },
        body: JSON.stringify(samplePayload()),
      });
      assert.equal(blocked.status, 429);
      assert.equal((await blocked.json()).error.code, 'RATE_LIMITED');
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    } finally {
      await server.close();
    }
  });

  it('rate-limits per verified client IP behind a trusted proxy without blocking other clients', async () => {
    const server = await startSetupServer({
      host: '127.0.0.1',
      port: 0,
      setupToken: 'valid-token-abcdefgh',
      onClaim: async () => {},
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      for (let i = 0; i < 10; i++) {
        const res = await fetch(`${base}${SETUP_PATH}`, {
          method: 'POST',
          headers: { authorization: 'Bearer bad', 'x-forwarded-for': '198.51.100.50' },
          body: '{}',
        });
        assert.equal(res.status, 401);
      }
      const attackerBlocked = await fetch(`${base}${SETUP_PATH}`, {
        method: 'POST',
        headers: { authorization: 'Bearer valid-token-abcdefgh', 'x-forwarded-for': '198.51.100.50' },
        body: JSON.stringify(samplePayload()),
      });
      assert.equal(attackerBlocked.status, 429);

      const ownerOk = await fetch(`${base}${SETUP_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer valid-token-abcdefgh',
          'x-forwarded-for': '203.0.113.77',
        },
        body: JSON.stringify(samplePayload()),
      });
      assert.equal(ownerOk.status, 200);
    } finally {
      await server.close();
    }
  });

  it('still resolves claimed lifecycle if the client disconnects before the 200 response finishes', async () => {
    let releaseClaim;
    const claimStarted = new Promise((resolve) => {
      releaseClaim = resolve;
    });
    let continueClaim;
    const claimGate = new Promise((resolve) => {
      continueClaim = resolve;
    });
    const server = await startSetupServer({
      host: '127.0.0.1',
      port: 0,
      setupToken: 'valid-token-abcdefgh',
      onClaim: async () => {
        releaseClaim();
        await claimGate;
      },
    });
    try {
      const body = JSON.stringify(samplePayload());
      const req = http.request({
        host: '127.0.0.1',
        port: server.port,
        path: SETUP_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          authorization: 'Bearer valid-token-abcdefgh',
        },
      });
      req.on('error', () => undefined);
      req.end(body);

      await claimStarted;
      req.destroy();
      await new Promise((r) => setTimeout(r, 50));
      continueClaim();

      const claimed = await Promise.race([
        server.claimed,
        new Promise((_, reject) => setTimeout(() => reject(new Error('claimed did not resolve after disconnect')), 3_000)),
      ]);
      assert.equal(claimed.init.relayId, samplePayload().init.relayId);
    } finally {
      await server.close();
    }
  });
});

describe('buildChildArgs', () => {
  it('wires plain-HTTP gateway, proxy trust, matching UDP port and auth flags', () => {
    const { relayArgs, agentNetArgs } = buildChildArgs({
      dataDir: '/var/lib/cindy-relay',
      relayBundle: '/opt/cindy-relay/relay.mjs',
      agentNetBundle: '/opt/cindy-relay/agent-net.mjs',
      httpHost: '0.0.0.0',
      httpPort: 8080,
      udpHost: '0.0.0.0',
      udpPort: 4479,
      legacyPort: 47820,
      agentNetPort: 3348,
      trustedProxies: '127.0.0.0/8,172.16.0.0/12',
      publicUrl: 'https://relay.example.com',
      auth: { issuer: 'https://auth.example.com', region: 'global', peerIssuer: 'https://auth-cn.example.com', peerRegion: 'cn' },
    });
    assert.ok(relayArgs.includes('--trust-proxy'));
    assert.ok(relayArgs.includes('https://relay.example.com'));
    assert.ok(agentNetArgs.includes('--gateway-plain-http'));
    assert.ok(agentNetArgs.includes('--gateway-trust-proxy'));
    assert.equal(agentNetArgs[agentNetArgs.indexOf('--gateway-port') + 1], '8080');
    assert.equal(agentNetArgs[agentNetArgs.indexOf('--udp-port') + 1], '4479');
    assert.equal(agentNetArgs[agentNetArgs.indexOf('--trusted-proxies') + 1], '127.0.0.0/8,172.16.0.0/12');
    assert.equal(agentNetArgs[agentNetArgs.indexOf('--auth-issuer') + 1], 'https://auth.example.com');
    assert.equal(agentNetArgs[agentNetArgs.indexOf('--auth-peer-region') + 1], 'cn');
  });
});

describe('applyClaim', () => {
  it('recovers an interrupted state-only volume and rejects once both state and bootstrap exist', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-relay-claim-'));
    const dataDir = path.join(dir, 'data');
    const fakeRelay = path.join(dir, 'fake-relay.mjs');
    try {
      await writeFile(
        fakeRelay,
        [
          "import { writeFileSync } from 'node:fs';",
          "import path from 'node:path';",
          "const dataDir = process.argv[process.argv.indexOf('--data') + 1];",
          "writeFileSync(path.join(dataDir, 'relay-state.json'), JSON.stringify({ initialized: true }));",
          "process.stdout.write(JSON.stringify({ event: 'initialized' }) + '\\n');",
        ].join('\n'),
        'utf8',
      );
      await applyClaim({ dataDir, relayBundle: fakeRelay }, samplePayload());
      assert.ok(JSON.parse(await readFile(path.join(dataDir, 'relay-state.json'), 'utf8')).initialized);
      assert.equal(
        JSON.parse(await readFile(path.join(dataDir, 'agent-net-bootstrap.json'), 'utf8')).networkId,
        samplePayload().agentNetBootstrap.networkId,
      );

      await assert.rejects(
        () => applyClaim({ dataDir, relayBundle: fakeRelay }, samplePayload()),
        (err) => err?.message === 'ALREADY_INITIALIZED' && err?.status === 409,
      );

      await rm(path.join(dataDir, 'agent-net-bootstrap.json'));
      await applyClaim({ dataDir, relayBundle: fakeRelay }, samplePayload());
      assert.ok(JSON.parse(await readFile(path.join(dataDir, 'relay-state.json'), 'utf8')).initialized);
      assert.equal(
        JSON.parse(await readFile(path.join(dataDir, 'agent-net-bootstrap.json'), 'utf8')).networkId,
        samplePayload().agentNetBootstrap.networkId,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
