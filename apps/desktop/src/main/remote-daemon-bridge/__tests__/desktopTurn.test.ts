import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateIdentity, issueCertificate, publicBytes, verifyRequestProof } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { expect, it, vi } from 'vitest';
import { createDesktopTurnProvisioner } from '../desktopTurn.js';

const test = vi.hoisted(() => ({ request: vi.fn(), client: null as AgentNetClient | null, token: 'test-session' }));
vi.mock('../../authManager.js', () => ({
  getAccessToken: () => test.token, getCurrentUserId: () => 'account', getDeviceId: () => 'host',
}));
vi.mock('../../device-link/deviceLinkApi.desktop.js', () => ({ officialDeviceLinkApiBase: () => 'https://relay.invalid' }));
vi.mock('../../device-link/agentNetOfficial.js', () => ({ currentOfficialAgentNetClient: () => test.client }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: test.request }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: vi.fn() }));

it('binds the enable proof to the access token and retries an offline revocation before reissuing after restart', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-turn-'));
  try {
    const identity = generateIdentity('host');
    const root = generateKeyPairSync('ed25519').privateKey;
    const certificate = issueCertificate(root, { networkId: 'account:test', subject: 'account', identity, role: 'owner' });
    const rootPublicKey = publicBytes(root);
    test.client = new AgentNetClient('https://agent.invalid', identity, certificate, rootPublicKey);
    const config = {
      mode: 'agent-net' as const, relayUrl: test.client.base, deviceName: 'Mac', certificate, rootPublicKey,
      signingPrivateKey: identity.signingPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      transportPrivateKey: identity.transportPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    const grantId = randomBytes(32).toString('base64url');
    test.request.mockResolvedValueOnce({ grantId, expiresIn: 1209600 });
    const initial = createDesktopTurnProvisioner(profile);
    const next = await initial.provision(config, 'first', () => true);
    expect(next).toMatchObject({ desktopTurn: { grantId } });
    expect(JSON.stringify(next)).not.toContain(test.token);
    const [route, options] = test.request.mock.calls[0]!;
    expect(route).toBe('/api/device-link/desktop-turn');
    expect(options).toMatchObject({ method: 'PUT', token: test.token, redirect: 'error', skipAutoRefresh: true });
    const { proof } = JSON.parse(Buffer.from(options.body.authorization.slice(9), 'base64url').toString());
    const accessHash = createHash('sha256').update(test.token).digest('base64url');
    expect(verifyRequestProof(certificate.signingKey, proof, 'POST', '/api/agent-net/desktop-turn',
      JSON.stringify({ action: 'enable', accessHash }), Date.now())).toBe(true);
    expect(await initial.provision(config, 'first', () => true)).toEqual(next);
    expect(test.request).toHaveBeenCalledOnce();
    test.request.mockRejectedValueOnce(new Error('offline'));
    await initial.revoke();
    const restored = createDesktopTurnProvisioner(profile);
    test.request.mockRejectedValueOnce(new Error('offline'));
    expect(await restored.provision(config, 'first', () => true)).toEqual(config);
    test.request.mockResolvedValueOnce({ revoked: true }).mockResolvedValueOnce({ grantId, expiresIn: 1209600 });
    expect(await restored.provision(config, 'next', () => true)).toMatchObject({ desktopTurn: { grantId } });
    expect(test.request.mock.calls.map(([, request]) => request.method)).toEqual(['PUT', 'DELETE', 'DELETE', 'DELETE', 'PUT']);
  } finally {
    test.client = null;
    await rm(profile, { recursive: true, force: true });
  }
});
