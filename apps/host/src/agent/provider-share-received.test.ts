import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ProviderShareListUnavailableError } from '../../../desktop/src/main/device-link/providerShareListContinuity.ts';
import {
  PARITY_SCENARIOS, PARITY_START_MS, createParityServer, runParityScenario, type ParityServer,
} from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { PARITY_GOLDEN } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParityGolden.ts';
import { assembleHostReceivedShares } from '../test-support/received-shares.ts';

let owners = 0;

function hostShares(t: TestContext, server: ParityServer, overrides: Parameters<typeof assembleHostReceivedShares>[2] = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-received-shares-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'parity-owner-' + ++owners, true);
  t.after(() => { commitVolatileAppSession('signed-out', null, true); });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: PARITY_START_MS });
  t.mock.method(performance, 'now', () => 0);
  return assembleHostReceivedShares(t, server, overrides);
}

const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

for (const name of PARITY_SCENARIOS) {
  test(`the Host received-share list matches the desktop golden trace for the same server replies: ${name}`, async t => {
    const server = createParityServer();
    const { guest, authority } = hostShares(t, server);
    const trace = await runParityScenario(name, {
      start: async () => { guest.start(); await settle(); },
      refresh: () => guest.refresh('parity'),
      listDirect: () => authority.listReceived().catch(error => error),
      advance: ms => { t.mock.timers.setTime(Date.now() + ms); },
      settle,
      snapshot: () => guest.snapshot(),
      list: options => guest.list(options),
      accessEpoch: guest.accessEpoch,
    }, server);
    assert.deepEqual(trace, PARITY_GOLDEN[name]);
  });
}

test('with encrypted-only or Agent-Net sharing on, the Host reports the list unavailable instead of falling back to the server list', async t => {
  const server = createParityServer();
  let agentNet = false;
  const { guest, authority } = hostShares(t, server, { encryptedSharing: () => agentNet });
  server.reply({ rows: ['a'] });
  guest.start();
  await settle();
  assert.deepEqual([guest.state(), guest.list().map(share => share.shareId), server.hits], ['confirmed', ['a'], 1]);
  agentNet = true;
  await assert.rejects(authority.listReceived(), error => error instanceof ProviderShareListUnavailableError
    && error.message === 'AGENT_NET_SHARING_SERVICES_UNAVAILABLE' && error.unavailableShareIds.join() === 'a');
  await guest.refresh('agent-net');
  await settle();
  assert.equal(server.hits, 1, 'nothing was asked of the server once Agent-Net sharing is on');
  assert.deepEqual(guest.list(), []);
  assert.equal(guest.state(), 'unavailable');
});
