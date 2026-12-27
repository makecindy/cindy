import { randomUUID } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  buildRelayJoinLink,
  createRelayJoinIdentity,
  createRelayPairSecret,
  createRelaySigningKey,
  issueRelayDeviceCert,
  parseRelayJoinLink,
  submitRelayPairRequest,
  waitForRelayApproval,
  type RelayFetch,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto as crypto } from '@cindy/device-link/node-relay-crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeviceCredential, initializeRelay, startRelayServer } from '../index';
import { Pairing } from '../pairing';
import { RelayStore, type StoredDevice } from '../store';

const OWNER_USER = 'user-owner';
const OWNER_DEVICE = 'owner-desktop';
const MEMBER_DEVICE = 'phone-retry';
const WAIT_MS = 20_000;
const REQUEST_TTL_MS = 10 * 60 * 1000;
const REQUEST_START = 'http.server.request.start';

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createRelay() {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-relay-retry-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const owner = createDeviceCredential();
  const ownerKey = createRelaySigningKey(crypto);
  const relayId = randomUUID();
  const now = Date.UTC(2026, 9, 28);
  await initializeRelay({
    dataDir,
    name: 'Test relay',
    ownerUserId: OWNER_USER,
    ownerDeviceId: OWNER_DEVICE,
    ownerDeviceName: 'Owner Mac',
    ownerCredentialHash: owner.credentialHash,
    relayId,
    ownerPublicKey: ownerKey.publicKey,
    ownerCert: issueRelayDeviceCert(crypto, ownerKey.seed, {
      relayId, deviceId: OWNER_DEVICE, publicKey: ownerKey.publicKey, role: 'owner', issuedAt: 1,
    }),
  });
  return { dataDir, owner, ownerKey, relayId, now };
}

async function setup() {
  const { dataDir, owner, ownerKey, relayId, now } = await createRelay();
  const handle = await startRelayServer({ dataDir, port: 0, now: () => now });
  cleanups.push(() => handle.close());

  const ownerPost = async (pathname: string, body: unknown = {}) => {
    const response = await fetch(`${handle.localUrl}/api/device-link/relay/admin/${pathname}`, {
      method: 'POST',
      headers: { authorization: `CindyRelay ${owner.credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return await response.json() as Record<string, string>;
  };
  const { code } = await ownerPost('join-codes');
  const link = parseRelayJoinLink(buildRelayJoinLink({
    app: 'cindy', baseUrl: handle.localUrl, code, ownerPublicKey: ownerKey.publicKey, pairSecret: createRelayPairSecret(crypto),
  }))!;
  const identity = createRelayJoinIdentity(crypto, link, relayId, MEMBER_DEVICE);
  const request = await submitRelayPairRequest(fetch, link, {
    deviceId: MEMBER_DEVICE, deviceName: 'Phone', platform: 'ios', appVersion: '1.0.0',
    accountUserId: OWNER_USER, publicKey: identity.publicKey, proof: identity.proof,
  });

  const polls: ServerResponse[] = [];
  const onRequest = (message: unknown) => {
    const { request: incoming, response } = message as { request: IncomingMessage; response: ServerResponse };
    if (incoming.url?.includes(`/relay/pair/${request.requestId}?`)) polls.push(response);
  };
  subscribe(REQUEST_START, onRequest);
  cleanups.push(() => { unsubscribe(REQUEST_START, onRequest); });

  return {
    link,
    request,
    pollCount: () => polls.length,
    pollArrived: (count: number) => vi.waitFor(() => expect(polls).toHaveLength(count)),
    pollClosed: (index: number) => vi.waitFor(() => expect(polls[index].destroyed).toBe(true)),
    approve: () => ownerPost(`pair-requests/${request.requestId}/approve`, {
      cert: issueRelayDeviceCert(crypto, ownerKey.seed, {
        relayId, deviceId: MEMBER_DEVICE, publicKey: identity.publicKey, role: 'member', issuedAt: 2,
      }),
    }),
    poll: async (signal?: AbortSignal) => {
      const response = await fetch(`${handle.localUrl}/api/device-link/relay/pair/${request.requestId}?wait=20`, {
        headers: { 'x-cindy-relay-poll-token': request.pollToken }, signal,
      });
      return await response.json() as { status: string; credential?: string };
    },
    devicesStatus: async (credential: string) => (await fetch(`${handle.localUrl}/api/device-link/devices`, {
      headers: { authorization: `CindyRelay ${credential}` },
    })).status,
  };
}

async function setupPairing() {
  const { dataDir, ownerKey, relayId, now } = await createRelay();
  const store = await RelayStore.open(dataDir, () => undefined);
  cleanups.push(() => store.flush());
  const clock = { now };
  const admitted: StoredDevice[] = [];
  const pairing = new Pairing(store, () => clock.now, (device) => admitted.push(device));
  const { publicKey } = createRelaySigningKey(crypto);
  const { requestId, pollToken } = pairing.submit({
    code: pairing.createJoinCode().code, deviceId: MEMBER_DEVICE, deviceName: 'Phone',
    accountUserId: OWNER_USER, publicKey, proof: 'p'.repeat(43),
  }, 'test');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return {
    pairing,
    requestId,
    clock,
    admitted,
    store,
    poll: (waitMs = WAIT_MS, signal?: AbortSignal) => pairing.poll(requestId, pollToken, waitMs, signal),
    approve: () => pairing.decide(requestId, true, issueRelayDeviceCert(crypto, ownerKey.seed, {
      relayId, deviceId: MEMBER_DEVICE, publicKey, role: 'member', issuedAt: 2,
    })),
  };
}

describe('pairing approval across a dropped long poll', () => {
  it('delivers an approval made while the client is between retries', async () => {
    const h = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const dropped = new AbortController();
    let attempts = 0;
    const flakyFetch: RelayFetch = (url, init) =>
      fetch(url, ++attempts === 1 ? { ...init, signal: dropped.signal } : init);
    const outcome = waitForRelayApproval(flakyFetch, h.link, h.request).then(
      (result) => ({ status: 'approved', credential: result.credential }),
      (error: { code: string }) => ({ status: error.code, credential: '' }),
    );
    await h.pollArrived(1);
    dropped.abort();
    await h.pollClosed(0);
    await h.approve();
    await vi.advanceTimersByTimeAsync(2_000);

    const joined = await outcome;
    vi.useRealTimers();
    expect(attempts).toBe(2);
    expect(joined.status).toBe('approved');
    expect(await h.devicesStatus(joined.credential)).toBe(200);
  });

  it('delivers the approval to the retry while the stale connection is still open', async () => {
    const h = await setup();
    const staleConnection = new AbortController();
    cleanups.push(() => staleConnection.abort());
    const stale = h.poll(staleConnection.signal).catch(() => null);
    await h.pollArrived(1);
    const retry = h.poll();
    await h.pollArrived(2);
    await h.approve();

    const joined = await retry;
    expect(await stale).toEqual({ status: 'pending' });
    expect(joined.status).toBe('approved');
    expect(await h.devicesStatus(joined.credential!)).toBe(200);
    expect(await h.poll()).toEqual({ status: 'expired' });
    expect(await h.devicesStatus(joined.credential!)).toBe(200);
  });

  it('keeps two approval clients waiting without extra polls until a decision', async () => {
    const h = await setup();
    const controller = new AbortController();
    cleanups.push(() => controller.abort());
    const wait = () => waitForRelayApproval(fetch, h.link, h.request, { signal: controller.signal }).then(
      () => 'approved',
      (error: { code: string }) => error.code,
    );
    const first = wait();
    await h.pollArrived(1);
    const second = wait();
    await vi.waitFor(() => expect(h.pollCount()).toBeGreaterThanOrEqual(2));
    const beforeApproval = h.pollCount();
    await h.approve();

    expect(beforeApproval).toBe(2);
    expect(await second).toBe('approved');
    expect(await first).toBe('EXPIRED');
    expect(h.pollCount()).toBe(3);
  });

  it('delivers an uninterrupted approval once', async () => {
    const h = await setup();
    const waiting = h.poll();
    await h.pollArrived(1);
    await h.approve();

    const joined = await waiting;
    expect(joined.status).toBe('approved');
    expect(await h.devicesStatus(joined.credential!)).toBe(200);
    expect(await h.poll()).toEqual({ status: 'expired' });
  });
});

describe('pairing poll ownership', () => {
  it('releases a disconnected wait immediately and keeps the result for the next poll', async () => {
    const h = await setupPairing();
    const connection = new AbortController();
    const dropped = h.poll(WAIT_MS, connection.signal);
    expect(vi.getTimerCount()).toBe(1);
    connection.abort();
    expect(vi.getTimerCount()).toBe(0);
    expect(await dropped).toEqual({ status: 'pending' });

    h.approve();
    expect(await h.poll(WAIT_MS, connection.signal)).toEqual({ status: 'pending' });
    expect(h.admitted).toHaveLength(0);
    expect(await h.poll()).toMatchObject({ status: 'approved', deviceId: MEMBER_DEVICE });
    expect(h.admitted).toHaveLength(1);
  });

  it('keeps the result when the connection drops just after approval wakes the wait', async () => {
    const h = await setupPairing();
    const connection = new AbortController();
    const dropped = h.poll(WAIT_MS, connection.signal);
    h.approve();
    connection.abort();

    expect(await dropped).toEqual({ status: 'pending' });
    expect(h.admitted).toHaveLength(0);
    expect(await h.poll()).toMatchObject({ status: 'approved' });
    expect(h.admitted).toHaveLength(1);
  });

  it('gives the result only to the newest poll, whichever side of the approval it arrives on', async () => {
    const h = await setupPairing();
    const first = h.poll();
    const second = h.poll();
    expect(vi.getTimerCount()).toBe(2);
    h.approve();
    const newest = h.poll();
    expect(await first).toEqual({ status: 'pending' });

    const joined = await newest;
    expect(await second).toEqual({ status: 'pending' });
    if (joined.status !== 'approved') throw new Error(`unexpected status ${joined.status}`);
    expect(h.store.findByCredential(joined.credential)?.deviceId).toBe(MEMBER_DEVICE);
    expect(h.admitted).toHaveLength(1);
    expect(await h.poll()).toEqual({ status: 'expired' });
    expect(h.admitted).toHaveLength(1);
  });

  it('does not let an old connection closing late cancel the newest wait', async () => {
    const h = await setupPairing();
    const oldConnection = new AbortController();
    const old = h.poll(WAIT_MS, oldConnection.signal);
    const newest = h.poll();
    oldConnection.abort();
    expect(vi.getTimerCount()).toBe(1);
    h.approve();
    expect(await old).toEqual({ status: 'pending' });
    expect(await newest).toMatchObject({ status: 'approved' });
  });

  it('lets the older client retry when the newest poll disconnects', async () => {
    const h = await setupPairing();
    const older = h.poll();
    const connection = new AbortController();
    const latest = h.poll(WAIT_MS, connection.signal);
    connection.abort();
    expect(await latest).toEqual({ status: 'pending' });
    expect(vi.getTimerCount()).toBe(1);

    h.approve();
    expect(await older).toEqual({ status: 'pending' });
    expect(h.admitted).toHaveLength(0);
    expect(await h.poll()).toMatchObject({ status: 'approved' });
    expect(await h.poll()).toEqual({ status: 'expired' });
    expect(h.admitted).toHaveLength(1);
  });

  it('cleans up each disconnected poll without dropping other waits', async () => {
    const h = await setupPairing();
    const first = new AbortController();
    const waiting = h.poll(WAIT_MS, first.signal);
    for (let i = 0; i < 5; i++) {
      const retry = new AbortController();
      const next = h.poll(WAIT_MS, retry.signal);
      retry.abort();
      expect(await next).toEqual({ status: 'pending' });
      expect(getEventListeners(retry.signal, 'abort')).toHaveLength(0);
      expect(getEventListeners(first.signal, 'abort')).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
    }
    first.abort();
    expect(await waiting).toEqual({ status: 'pending' });
    expect(getEventListeners(first.signal, 'abort')).toHaveLength(0);
    expect(h.pairing['waiters'].size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the remaining waits and listeners when the request expires', async () => {
    const h = await setupPairing();
    h.clock.now += REQUEST_TTL_MS - 10;
    const signal = new AbortController().signal;
    const short = h.poll(5, signal);
    const long = h.poll(WAIT_MS, signal);
    const latest = h.poll(WAIT_MS, signal);
    h.clock.now += 5;
    await vi.advanceTimersByTimeAsync(5);
    expect(await short).toEqual({ status: 'pending' });
    expect(getEventListeners(signal, 'abort')).toHaveLength(2);

    h.clock.now += 6;
    await vi.advanceTimersByTimeAsync(6);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(h.pairing['waiters'].size).toBe(0);
    expect(await long).toEqual({ status: 'pending' });
    expect(await latest).toEqual({ status: 'expired' });
    expect(h.admitted).toHaveLength(0);
  });

  it('does not let a wrong token take over the current wait', async () => {
    const h = await setupPairing();
    const waiting = h.poll();
    await expect(h.pairing.poll(h.requestId, 'wrong', WAIT_MS)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    h.approve();
    expect(await waiting).toMatchObject({ status: 'approved' });
  });

  it('reports a rejection once to the newest poll', async () => {
    const h = await setupPairing();
    const old = h.poll();
    const newest = h.poll();
    h.pairing.decide(h.requestId, false);
    expect(await old).toEqual({ status: 'pending' });
    expect(await newest).toEqual({ status: 'rejected' });
    expect(await h.poll()).toEqual({ status: 'expired' });
    expect(h.admitted).toHaveLength(0);
  });

  it('keeps a wait timeout pending and expires requests past their lifetime', async () => {
    const h = await setupPairing();
    const waiting = h.poll();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect(await waiting).toEqual({ status: 'pending' });

    const last = h.poll();
    h.clock.now += REQUEST_TTL_MS + 1;
    expect(h.pairing.listPending()).toEqual([]);
    expect(await last).toEqual({ status: 'expired' });
    expect(await h.poll()).toEqual({ status: 'expired' });
  });

  it('expires an approval nobody collected', async () => {
    const h = await setupPairing();
    h.approve();
    h.clock.now += REQUEST_TTL_MS + 1;
    expect(await h.poll()).toEqual({ status: 'expired' });
    expect(h.admitted).toHaveLength(0);
  });
});
