import { createHash, createPublicKey, verify } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  route: null as null | { baseUrl: string; signing: { agentNet?: { certificate?: { deviceId: string } }; seed: string; deviceId: string } | null },
  mode: null as null | { seed: string; context: string; deviceId: string },
  retry: vi.fn(),
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, CryptoEncoding: { BASE64: 'base64' }, getRandomBytes: (size: number) => new Uint8Array(size),
  digestStringAsync: async (_algorithm: string, body: string) => (await import('node:crypto')).createHash('sha256').update(body).digest('base64'),
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({ getActiveSelfHostedRelay: () => state.route }));
vi.mock('@/device-link/agentNetIdentity', () => ({
  currentMobileAgentNetIdentity: () => null, currentMobileAgentNetModeIdentity: () => state.mode, retryMobileAgentNetModeIdentity: state.retry,
}));
vi.mock('@/device-link/agentNetPreferences', () => ({ getMobileAgentNetPreferences: () => ({ ready: true, enabled: false }) }));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: { available: () => true } }));
vi.mock('@/device-link/agentNetRefusal', () => ({ mobileAgentNetIdentityRefused: () => false }));
vi.mock('@/config/env', () => ({ getOfficialAgentNetApiBaseUrl: () => 'https://agent-net.example' }));
vi.mock('@/debug/stallWork', () => ({ timedStallWork: (_name: string, work: unknown) => work }));

import { resetAgentNetClockOffsets, seedAgentNetClockOffset } from '@cindy/agent-net-protocol';
import { deviceSignatureText } from '@cindy/device-link';
import { mobileAgentNetTransportProof, mobileDeviceSigner } from '@/device-link/agentNetMode';

const seed = Buffer.alloc(32, 7).toString('base64url');

describe('phone device signature', () => {
  beforeEach(() => { state.route = null; state.mode = null; state.retry.mockClear(); resetAgentNetClockOffsets(); });

  it('matches the fixed signature used by the other platforms', () => {
    state.route = { baseUrl: 'https://relay.example', signing: { agentNet: { certificate: { deviceId: 'phone' } }, seed, deviceId: 'phone' } };
    const key = mobileDeviceSigner.key()!;
    const body = '{"channel":"maker:input:send","args":["界"]}';
    const text = deviceSignatureText({ from: key.deviceId, to: 'desktop', kind: 'invoke', channel: 'maker:input:send', id: 'request-1',
      at: 1_790_000_000_000, order: 1_790_000_000_007, digest: mobileDeviceSigner.digest(body) });
    expect(key.sign(text)).toBe('YecZ48GHbw4UI0FFfGhCb1PwrTeffrOkDubu7_1op6U6IkEf-I4X5ZubO1t7Nw06LuDUhMZbiS_1i4gUuC40Ag');
    expect(key.sign(text)).toBe(key.sign(text));
  });

  it('gives the same summary from the system hash and the built-in one', async () => {
    const body = JSON.stringify({ channel: 'x', args: ['界\ud83d\ude00'.repeat(5_000), '\ud800'] });
    expect(await mobileDeviceSigner.digestLarge!(body)).toBe(mobileDeviceSigner.digest(body));
    expect(mobileDeviceSigner.digest(body)).toBe(createHash('sha256').update(body).digest('base64url'));
  });

  it('uses the enrolled key and the corrected time for the official service', () => {
    state.mode = { seed, context: 'slot', deviceId: 'phone' };
    seedAgentNetClockOffset('https://agent-net.example', 3_600_000);
    const key = mobileDeviceSigner.key()!;
    expect(Math.abs(key.now() - Date.now() - 3_600_000)).toBeLessThan(1_000);
    const proof = mobileAgentNetTransportProof('desktop', 'request') as { deviceId: string; signature: string };
    expect(proof.deviceId).toBe(key.deviceId);
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: 'Sdxzy-YpbBVykrjS9vjBiGLN5V0jdRGoAJy0_hLTsZQ' }, format: 'jwk' } as never);
    expect(verify(null, Buffer.from('x'), publicKey, Buffer.from(key.sign('x'), 'base64url'))).toBe(true);
  });

  it.each([
    ['has no certificate yet', {}],
    ['has a certificate for another device', { certificate: { deviceId: 'replaced-phone' } }],
  ])('signs no request for a self-hosted relay while it %s, and keeps its mode statement', (_name, agentNet) => {
    state.route = { baseUrl: 'https://relay.example', signing: { agentNet, seed, deviceId: 'phone' } };
    expect(mobileDeviceSigner.key()).toBeNull();
    expect(mobileAgentNetTransportProof('desktop', 'request')).toMatchObject({ deviceId: 'phone', enabled: false });
    state.route.signing!.agentNet = { certificate: { deviceId: 'phone' } };
    expect(mobileDeviceSigner.key()?.deviceId).toBe('phone');
  });

  it('has no key before enrollment and asks for the stored one again', () => {
    expect(mobileDeviceSigner.key()).toBeNull();
    expect(mobileAgentNetTransportProof('desktop', 'request')).toBeUndefined();
    expect(state.retry).toHaveBeenCalled();
    state.route = { baseUrl: 'https://relay.example', signing: null };
    expect(mobileDeviceSigner.key()).toBeNull();
  });
});
