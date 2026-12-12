import { describe, expect, it, vi } from 'vitest';
import type { Bootstrap } from '@cindy/agent-net-relay';
import { claimDockerRelay, DOCKER_SETUP_PATH, DockerRelayClaimError, type DockerRelayInitArgs } from '../selfHostedRelayDocker.js';
import { buildDockerComposeSnippet, normalizeDockerRelayAddress, parseSelfHostedRelayCommand } from '../../../shared/selfHostedRelay.js';

const RELAY_ID = '11111111-2222-4333-8444-555555555555';
const PUB_KEY = 'A'.repeat(43);

const SAMPLE_INIT: DockerRelayInitArgs = {
  name: 'Docker Relay',
  relayId: RELAY_ID,
  ownerUserId: 'user-1',
  ownerDeviceId: 'dev-1',
  ownerDeviceName: 'MacBook',
  ownerCredentialHash: 'b'.repeat(64),
  ownerPublicKey: PUB_KEY,
  ownerCert: { relayId: RELAY_ID, deviceId: 'dev-1', role: 'owner' },
};

const SAMPLE_BOOTSTRAP = {
  networkId: `private:${RELAY_ID}`,
  name: 'Docker Relay',
  rootPublicKey: PUB_KEY,
  ownerCertificate: { networkId: `private:${RELAY_ID}`, deviceId: 'dev-1', role: 'owner' },
} as unknown as Bootstrap;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('claimDockerRelay', () => {
  it('posts public init material, retries until relay info responds, and verifies Agent-Net', async () => {
    let infoCalls = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === `https://relay.example.com${DOCKER_SETUP_PATH}`) {
        expect(init?.method).toBe('POST');
        expect((init?.headers as Record<string, string>).authorization).toBe('Bearer setup-token-12345678');
        const sent = JSON.parse(String(init?.body)) as { init: DockerRelayInitArgs; publicUrl: string };
        expect(sent.init.relayId).toBe(RELAY_ID);
        expect(sent.publicUrl).toBe('https://relay.example.com');
        return jsonResponse(200, { event: 'initialized', relayId: RELAY_ID });
      }
      if (url === 'https://relay.example.com/api/device-link/relay/info') {
        infoCalls += 1;
        if (infoCalls === 1) return jsonResponse(502, {});
        return jsonResponse(200, { relayId: RELAY_ID, relayVersion: '0.6.0', ownerPublicKey: PUB_KEY });
      }
      throw new Error(`unexpected url ${url}`);
    });
    const verifyAgentNet = vi.fn(async () => undefined);

    const result = await claimDockerRelay({
      baseUrl: 'https://relay.example.com/',
      setupToken: 'setup-token-12345678',
      init: SAMPLE_INIT,
      agentNetBootstrap: SAMPLE_BOOTSTRAP,
      verifyAgentNet,
      fetchImpl: fetchMock,
      retryDelayMs: 0,
    });

    expect(result.relayVersion).toBe('0.6.0');
    expect(infoCalls).toBe(2);
    expect(verifyAgentNet).toHaveBeenCalledWith('https://relay.example.com');
  });

  it.each([
    [401, { error: { code: 'SETUP_TOKEN_INVALID' } }, 'SETUP_TOKEN_INVALID'],
    [409, { error: { code: 'ALREADY_INITIALIZED' } }, 'ALREADY_INITIALIZED'],
    [404, { error: { code: 'NOT_FOUND' } }, 'ALREADY_INITIALIZED'],
    [429, { error: { code: 'RATE_LIMITED' } }, 'RATE_LIMITED'],
  ] as const)('maps HTTP %i setup failure to %s', async (status, body, expectedCode) => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(status, body));
    await expect(
      claimDockerRelay({
        baseUrl: 'https://relay.example.com',
        setupToken: 'setup-token-12345678',
        init: SAMPLE_INIT,
        agentNetBootstrap: SAMPLE_BOOTSTRAP,
        verifyAgentNet: async () => undefined,
        fetchImpl: fetchMock,
        retryDelayMs: 0,
      }),
    ).rejects.toMatchObject({ name: 'DockerRelayClaimError', code: expectedCode });
  });

  it('recovers an already-claimed container on retry when /relay/info matches local identity', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === 'https://relay.example.com/api/device-link/relay/info') {
        return jsonResponse(200, { relayId: RELAY_ID, relayVersion: '0.6.1', ownerPublicKey: PUB_KEY });
      }
      throw new Error(`should not call ${url}`);
    });
    const verifyAgentNet = vi.fn(async () => undefined);

    const result = await claimDockerRelay({
      baseUrl: 'https://relay.example.com',
      setupToken: 'setup-token-12345678',
      init: SAMPLE_INIT,
      agentNetBootstrap: SAMPLE_BOOTSTRAP,
      tryVerifyExisting: true,
      verifyAgentNet,
      fetchImpl: fetchMock,
      retryDelayMs: 0,
    });

    expect(result.relayVersion).toBe('0.6.1');
    expect(verifyAgentNet).toHaveBeenCalledWith('https://relay.example.com');
  });

  it('rejects recovery with ALREADY_INITIALIZED when /relay/info belongs to another relay', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === 'https://relay.example.com/api/device-link/relay/info') {
        return jsonResponse(200, { relayId: '99999999-2222-4333-8444-555555555555', ownerPublicKey: 'B'.repeat(43) });
      }
      return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
    });

    await expect(
      claimDockerRelay({
        baseUrl: 'https://relay.example.com',
        setupToken: 'setup-token-12345678',
        init: SAMPLE_INIT,
        agentNetBootstrap: SAMPLE_BOOTSTRAP,
        tryVerifyExisting: true,
        verifyAgentNet: async () => undefined,
        fetchImpl: fetchMock,
        retryDelayMs: 0,
      }),
    ).rejects.toMatchObject({ name: 'DockerRelayClaimError', code: 'ALREADY_INITIALIZED' });
  });

  it('rejects plain http non-loopback target URLs before sending token', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    await expect(
      claimDockerRelay({
        baseUrl: 'http://relay.example.com',
        setupToken: 'setup-token-12345678',
        init: SAMPLE_INIT,
        agentNetBootstrap: SAMPLE_BOOTSTRAP,
        verifyAgentNet: async () => undefined,
        fetchImpl: fetchMock,
        retryDelayMs: 0,
      }),
    ).rejects.toBeInstanceOf(DockerRelayClaimError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('claim-docker command parsing', () => {
  it('normalizes domain or https URL and rejects http URLs or short tokens (< 16 chars)', () => {
    expect(normalizeDockerRelayAddress('https://Relay.Example.com/')).toBe('relay.example.com');
    expect(normalizeDockerRelayAddress('http://relay.example.com')).toBeNull();

    expect(
      parseSelfHostedRelayCommand({
        type: 'claim-docker',
        address: 'https://relay.example.com/',
        name: 'My Docker Relay',
        setupToken: '  token-1234567890ab  ',
      }),
    ).toEqual({
      type: 'claim-docker',
      address: 'relay.example.com',
      name: 'My Docker Relay',
      setupToken: 'token-1234567890ab',
    });

    expect(
      parseSelfHostedRelayCommand({
        type: 'claim-docker',
        address: 'relay.example.com',
        name: 'My Docker Relay',
        setupToken: 'short-token-12',
      }),
    ).toBeNull();
  });

  it('escapes YAML quotes, backslashes, and Compose interpolation in custom Docker setup tokens', () => {
    const token = 'abc"def\\nghi$HOME1234';
    const snippet = buildDockerComposeSnippet('https://relay.example.com', token);
    const tokenLine = snippet.split('\n').find((line) => line.includes('SETUP_TOKEN:'));
    expect(tokenLine).toBe('      SETUP_TOKEN: "abc\\"def\\\\nghi$$HOME1234"');

    const rawYamlScalar = tokenLine!.slice(tokenLine!.indexOf('SETUP_TOKEN:') + 'SETUP_TOKEN:'.length).trim();
    const afterComposeInterpolation = rawYamlScalar.replace(/\$\$/g, '$');
    expect(JSON.parse(afterComposeInterpolation)).toBe(token);

    const placeholderSnippet = buildDockerComposeSnippet('${PUBLIC_URL:?set PUBLIC_URL, e.g. https://relay.example.com}', null);
    expect(placeholderSnippet).toContain('SETUP_TOKEN: "${SETUP_TOKEN:?set a random SETUP_TOKEN (>= 16 chars)}"');
    expect(placeholderSnippet).toContain('UDP_PORT: "13479"');
    expect(placeholderSnippet).toContain('"13479:13479/udp"');
    expect(placeholderSnippet).toContain('"127.0.0.1:18080:8080"');
  });
});
