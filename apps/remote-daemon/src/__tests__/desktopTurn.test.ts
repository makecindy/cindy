import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { resetAgentNetClockOffsets } from '@cindy/agent-net-protocol';
import { generateIdentity, issueCertificate, publicBytes, verifyRequestProof } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { requestDesktopTurn } from '../credentials/desktopTurn.js';

afterEach(() => {
  vi.useRealTimers();
  resetAgentNetClockOffsets();
});

it('retries desktop TURN request at most once on cold start when local clock is 135s fast and reuses offset across clients', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T06:00:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const identity = generateIdentity('daemon-host');
  const root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, {
    networkId: 'account:test', subject: 'account', identity, role: 'owner', now: serverNow,
  });
  const rootPublicKey = publicBytes(root);
  const grant = {
    baseUrl: 'https://turn-skew.invalid',
    grantId: randomBytes(32).toString('base64url'),
    expiresAt: serverNow + 600_000,
  };
  const statuses: number[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const { proof } = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8'));
    const body = JSON.parse(String(init?.body ?? '{}'));
    const valid = verifyRequestProof(certificate.signingKey, proof, 'POST', '/api/agent-net/desktop-turn',
      JSON.stringify({ action: 'ice', ...body }), serverNow);
    const headers = { date: new Date(serverNow).toUTCString() };
    if (!valid) {
      statuses.push(403);
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403, headers });
    }
    statuses.push(200);
    return Response.json({
      iceServers: [{ urls: ['turn:relay.invalid:3478'], username: 'u', credential: 'c' }],
      expiresAt: new Date(serverNow + 600_000).toISOString(),
    }, { headers });
  });
  const makeClient = () => new AgentNetClient('https://agent-daemon.invalid', identity, certificate, rootPublicKey);

  const first = await requestDesktopTurn(makeClient(), grant, fetchImpl, { action: 'ice', peerDeviceId: 'phone-1' });
  expect(first).toMatchObject({ iceServers: [{ username: 'u' }] });
  const second = await requestDesktopTurn(makeClient(), grant, fetchImpl, { action: 'ice', peerDeviceId: 'phone-1' });
  expect(second).toMatchObject({ iceServers: [{ username: 'u' }] });
  expect(statuses).toEqual([403, 200, 200]);
});

it('does not retry desktop TURN denial when local clock is accurate and resets offset when clock recovers', async () => {
  vi.useFakeTimers();
  let serverNow = new Date('2026-12-23T07:00:00.000Z').getTime();
  vi.setSystemTime(serverNow);
  const identity = generateIdentity('daemon-accurate');
  const root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, {
    networkId: 'account:test', subject: 'account', identity, role: 'owner', now: serverNow,
  });
  const rootPublicKey = publicBytes(root);
  const grant = {
    baseUrl: 'https://turn-accurate.invalid',
    grantId: randomBytes(32).toString('base64url'),
    expiresAt: serverNow + 600_000,
  };
  const accurateFetch = vi.fn<typeof fetch>(async () => Response.json(
    { error: { code: 'FORBIDDEN' } },
    { status: 403, headers: { date: new Date(serverNow).toUTCString() } },
  ));
  const makeClient = () => new AgentNetClient('https://agent-accurate.invalid', identity, certificate, rootPublicKey);

  await expect(requestDesktopTurn(makeClient(), grant, accurateFetch, { action: 'revoke' })).rejects.toThrow('DESKTOP_TURN_DENIED');
  expect(accurateFetch).toHaveBeenCalledTimes(1);

  vi.setSystemTime(serverNow + 135_000);
  const recordedAt: number[] = [];
  const recoveryFetch = vi.fn<typeof fetch>(async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const { proof } = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
    recordedAt.push(proof.at);
    const headers = { date: new Date(serverNow).toUTCString() };
    if (Math.abs(proof.at - serverNow) > 90_000) {
      return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403, headers });
    }
    return Response.json({ revoked: true }, { headers });
  });
  await expect(requestDesktopTurn(makeClient(), grant, recoveryFetch, { action: 'revoke' })).resolves.toEqual({ revoked: true });
  serverNow = Date.now();
  await expect(requestDesktopTurn(makeClient(), grant, recoveryFetch, { action: 'revoke' })).resolves.toEqual({ revoked: true });
  await expect(requestDesktopTurn(makeClient(), grant, recoveryFetch, { action: 'revoke' })).resolves.toEqual({ revoked: true });
  expect(recordedAt.at(-1)).toBe(Date.now());
});

it.each([
  { action: 'ice' as const, peerDeviceId: 'phone-1' },
  { action: 'revoke' as const },
])('caps remote-daemon desktop TURN $action retries at 1 when every rejection shifts Date by >60s', async (operation) => {
  vi.useFakeTimers();
  const baseNow = new Date('2026-12-23T07:30:00.000Z').getTime();
  vi.setSystemTime(baseNow);
  const identity = generateIdentity('daemon-cap');
  const root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, {
    networkId: 'account:test', subject: 'account', identity, role: 'owner', now: baseNow,
  });
  const rootPublicKey = publicBytes(root);
  const grant = {
    baseUrl: `https://turn-cap-${operation.action}.invalid`,
    grantId: randomBytes(32).toString('base64url'),
    expiresAt: baseNow + 600_000,
  };
  let shift = 0;
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    shift += 120_000;
    return Response.json(
      { error: { code: 'FORBIDDEN' } },
      { status: 403, headers: { date: new Date(baseNow - shift).toUTCString() } },
    );
  });
  const client = new AgentNetClient('https://agent-cap-daemon.invalid', identity, certificate, rootPublicKey);
  await expect(requestDesktopTurn(client, grant, fetchImpl, operation)).rejects.toThrow('DESKTOP_TURN_DENIED');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});
