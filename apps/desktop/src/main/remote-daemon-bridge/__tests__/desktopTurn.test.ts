import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resetAgentNetClockOffsets } from '@cindy/agent-net-protocol';
import { generateIdentity, issueCertificate, publicBytes, verifyRequestProof } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { afterEach, expect, it, vi } from 'vitest';
import { createServerApiClient } from '../../serverApiClient.js';
import { createDesktopTurnProvisioner } from '../desktopTurn.js';

afterEach(() => {
  vi.useRealTimers();
  resetAgentNetClockOffsets();
});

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

it('calibrates desktop TURN PUT proof clock offset on cold start when local clock is 135s fast and retries at most once', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T05:00:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-turn-skew-'));
  try {
    const identity = generateIdentity('host');
    const root = generateKeyPairSync('ed25519').privateKey;
    const certificate = issueCertificate(root, {
      networkId: 'account:test', subject: 'account', identity, role: 'owner', now: serverNow,
    });
    const rootPublicKey = publicBytes(root);
    test.client = new AgentNetClient('https://agent-skew.invalid', identity, certificate, rootPublicKey);
    const config = {
      mode: 'agent-net' as const, relayUrl: test.client.base, deviceName: 'Mac', certificate, rootPublicKey,
      signingPrivateKey: identity.signingPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      transportPrivateKey: identity.transportPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    const grantId = randomBytes(32).toString('base64url');
    const accessHash = createHash('sha256').update(test.token).digest('base64url');
    const statuses: number[] = [];
    const recordedAt: number[] = [];
    let currentServerNow = serverNow;
    const apiClient = createServerApiClient({
      fetch: vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { authorization?: string };
        const { proof } = JSON.parse(Buffer.from((body.authorization ?? '').slice(9), 'base64url').toString());
        recordedAt.push(proof.at);
        const ok = verifyRequestProof(certificate.signingKey, proof, 'POST', '/api/agent-net/desktop-turn',
          JSON.stringify({ action: 'enable', accessHash }), currentServerNow);
        const headers = { date: new Date(currentServerNow).toUTCString() };
        if (!ok) {
          statuses.push(403);
          return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403, headers });
        }
        statuses.push(200);
        return Response.json({ grantId, expiresIn: 1209600 }, { headers });
      }),
      locale: () => 'zh-CN',
      auth: {
        getAccessToken: () => test.token,
        refresh: async () => false,
        invalidateSession: async () => undefined,
      },
      log: { debug() {}, warn() {}, error() {} },
    });
    test.request.mockImplementation((...args: Parameters<typeof apiClient>) => apiClient(...args));

    const first = createDesktopTurnProvisioner(profile);
    const provisioned = await first.provision(config, 'grant-1', () => true);
    expect(provisioned).toMatchObject({ desktopTurn: { grantId } });
    expect(statuses).toEqual([403, 200]);

    test.client = new AgentNetClient('https://agent-skew.invalid', identity, certificate, rootPublicKey);
    expect(test.client.clockOffsetMs()).toBe(0);
    const second = createDesktopTurnProvisioner(profile);
    const secondResult = await second.provision(config, 'grant-1', () => true);
    expect(secondResult).toMatchObject({ desktopTurn: { grantId } });
    expect(statuses).toEqual([403, 200, 200]);

    currentServerNow = Date.now();
    const third = createDesktopTurnProvisioner(profile);
    expect(await third.provision(config, 'grant-1', () => true)).toMatchObject({ desktopTurn: { grantId } });
    const fourth = createDesktopTurnProvisioner(profile);
    expect(await fourth.provision(config, 'grant-1', () => true)).toMatchObject({ desktopTurn: { grantId } });
    expect(recordedAt.at(-1)).toBe(Date.now());
  } finally {
    test.request.mockReset();
    test.client = null;
    vi.useRealTimers();
    await rm(profile, { recursive: true, force: true });
  }
});

it('does not retry desktop TURN PUT 403 when local clock is accurate', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T05:30:00.000Z').getTime();
  vi.setSystemTime(serverNow);
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-turn-accurate-'));
  try {
    const identity = generateIdentity('host');
    const root = generateKeyPairSync('ed25519').privateKey;
    const certificate = issueCertificate(root, {
      networkId: 'account:test', subject: 'account', identity, role: 'owner', now: serverNow,
    });
    const rootPublicKey = publicBytes(root);
    test.client = new AgentNetClient('https://agent-accurate.invalid', identity, certificate, rootPublicKey);
    const config = {
      mode: 'agent-net' as const, relayUrl: test.client.base, deviceName: 'Mac', certificate, rootPublicKey,
      signingPrivateKey: identity.signingPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      transportPrivateKey: identity.transportPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    const fetchMock = vi.fn(async () => Response.json(
      { error: { code: 'FORBIDDEN' } },
      { status: 403, headers: { date: new Date(serverNow).toUTCString() } },
    ));
    const apiClient = createServerApiClient({
      fetch: fetchMock,
      locale: () => 'zh-CN',
      auth: {
        getAccessToken: () => test.token,
        refresh: async () => false,
        invalidateSession: async () => undefined,
      },
      log: { debug() {}, warn() {}, error() {} },
    });
    test.request.mockImplementation((...args: Parameters<typeof apiClient>) => apiClient(...args));
    const provisioner = createDesktopTurnProvisioner(profile);
    expect(await provisioner.provision(config, 'grant-accurate', () => true)).toEqual(config);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    test.request.mockReset();
    test.client = null;
    vi.useRealTimers();
    await rm(profile, { recursive: true, force: true });
  }
});

it('caps desktop TURN PUT retries at 1 even when every 403 shifts Date by more than 60s', async () => {
  vi.useFakeTimers();
  const baseNow = new Date('2026-12-23T05:45:00.000Z').getTime();
  vi.setSystemTime(baseNow);
  const profile = await mkdtemp(path.join(os.tmpdir(), 'desktop-turn-cap-'));
  try {
    const identity = generateIdentity('host');
    const root = generateKeyPairSync('ed25519').privateKey;
    const certificate = issueCertificate(root, {
      networkId: 'account:test', subject: 'account', identity, role: 'owner', now: baseNow,
    });
    const rootPublicKey = publicBytes(root);
    test.client = new AgentNetClient('https://agent-cap.invalid', identity, certificate, rootPublicKey);
    const config = {
      mode: 'agent-net' as const, relayUrl: test.client.base, deviceName: 'Mac', certificate, rootPublicKey,
      signingPrivateKey: identity.signingPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      transportPrivateKey: identity.transportPrivateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    let shift = 0;
    const fetchMock = vi.fn(async () => {
      shift += 120_000;
      return Response.json(
        { error: { code: 'FORBIDDEN' } },
        { status: 403, headers: { date: new Date(baseNow - shift).toUTCString() } },
      );
    });
    const apiClient = createServerApiClient({
      fetch: fetchMock,
      locale: () => 'zh-CN',
      auth: {
        getAccessToken: () => test.token,
        refresh: async () => false,
        invalidateSession: async () => undefined,
      },
      log: { debug() {}, warn() {}, error() {} },
    });
    test.request.mockImplementation((...args: Parameters<typeof apiClient>) => apiClient(...args));
    const provisioner = createDesktopTurnProvisioner(profile);
    expect(await provisioner.provision(config, 'grant-cap', () => true)).toEqual(config);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    test.request.mockReset();
    test.client = null;
    vi.useRealTimers();
    await rm(profile, { recursive: true, force: true });
  }
});
