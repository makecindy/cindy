import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { AgentNetClient } from '../client.js';
import { generateIdentity, issueCertificate, publicBytes } from '../identity.js';
import { startAgentNetRelay, type Bootstrap, type RelayHandle } from '../server.js';
import { Store } from '../store.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture(options: { now: () => number }) {
  const root = generateKeyPairSync('ed25519').privateKey;
  const owner = generateIdentity('owner');
  const rootPublicKey = publicBytes(root);
  const certificate = issueCertificate(root, { networkId: 'private-net', subject: 'household', identity: owner, role: 'owner' });
  const bootstrap: Bootstrap = { networkId: certificate.networkId, name: 'Private network', rootPublicKey, ownerCertificate: certificate };
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-idle-'));
  cleanup.push(async () => {
    if (!path.resolve(dataDir).startsWith(path.join(tmpdir(), 'cindy-agent-net-idle-'))) throw new Error('UNSAFE_TEST_CLEANUP');
    await rm(dataDir, { recursive: true, force: true });
  });
  let relay: RelayHandle = await startAgentNetRelay({ dataDir, bootstrap, udpPort: 0, now: options.now });
  cleanup.push(() => relay.close());
  return { dataDir, root, rootPublicKey, certificate, relay,
    client: () => new AgentNetClient(relay.url, owner, certificate, rootPublicKey) };
}

it('skips the state rewrite while the single-node idle sweep has nothing to expire', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let at = Date.now();
  const f = await fixture({ now: () => at });
  const transaction = vi.spyOn(Store.prototype, 'transaction');
  cleanup.push(() => transaction.mockRestore());
  at += 30_000;
  await vi.advanceTimersByTimeAsync(30_000);
  at += 30_000;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(transaction).not.toHaveBeenCalled();
});

it('writes once when a join code goes stale and then stops', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let at = Date.now();
  const f = await fixture({ now: () => at });
  const client = f.client();
  await client.request('POST', '/join-codes');
  const transaction = vi.spyOn(Store.prototype, 'transaction');
  cleanup.push(() => transaction.mockRestore());
  at += 300_000;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(transaction).toHaveBeenCalledTimes(1);
  at += 30_000;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(transaction).toHaveBeenCalledTimes(1);
});
