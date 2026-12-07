/**
 * Real entrypoint tests for the single-container self-hosted relay Docker setup flow.
 * Covers payload validation, one-time token-protected setup server (no web UI, rate limit,
 * single-use closeout), and child process CLI argument construction.
 * Minimal failure inputs: mismatched bootstrap identity, bad setup token, repeated bad tokens, GET /.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildChildArgs, SETUP_PATH, startSetupServer, validateClaimPayload } from './entrypoint.mjs';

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

      // No web UI exposed on GET / or GET setup path.
      assert.equal((await fetch(`${base}/`)).status, 404);
      assert.equal((await fetch(`${base}${SETUP_PATH}`)).status, 404);

      // Invalid token returns 401.
      const bad = await fetch(`${base}${SETUP_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
        body: JSON.stringify(samplePayload()),
      });
      assert.equal(bad.status, 401);
      assert.equal((await bad.json()).error.code, 'SETUP_TOKEN_INVALID');

      // Valid token claims once.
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

      // Setup endpoint is permanently closed once claimed.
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
