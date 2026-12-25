import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ProviderShareListUnavailableError } from '../../../desktop/src/main/device-link/providerShareListContinuity.ts';
import { createHostServerApi } from '../server-api.ts';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { ACCESS_FAILURE_GOLDEN } from '../../../desktop/src/main/device-link/__tests__/providerShareAccessFailureGolden.ts';
import {
  ACCESS_FAILURE_SCENARIOS, PARITY_SCENARIOS, PARITY_START_MS, createParityServer, runAccessFailureScenario, runParityScenario,
  type ParityServer,
} from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { parityRow } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import type { ProviderShareListAgentNet } from './wave4/providerShareListMergeCore.ts';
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

test('with an Agent-Net list port, encrypted-only sharing lists received shares over the relay and confirms the list', async t => {
  const server = createParityServer();
  const relay = { server: 'https://relay.fixture.invalid', networkId: 'account:fixture', rootPublicKey: 'r'.repeat(43) };
  const reads: string[] = [];
  const agentNet = (): ProviderShareListAgentNet => ({
    device: () => 'host-fixture-device',
    selected: () => ({ v: 2, kind: 'provider-share', resourceId: 'pending-resource', ...relay, region: 'global', hostDeviceId: 'host-fixture-device' }),
    active: () => true, allowsLegacy: () => false, known: () => [], services: () => [], hosts: () => true,
    read: async (_route, listPath) => { reads.push(listPath); return { shares: [{ ...parityRow('relayed'), hostDeviceId: 'owner-mac' }] }; },
    rememberHost: () => null, rememberGuest: () => null, rememberAliases: () => {}, retireGuest: () => {},
  });
  const { guest, policy } = hostShares(t, server, { agentNet });
  policy.set(true);
  guest.start();
  await settle();
  assert.deepEqual([guest.state(), guest.list().map(share => share.shareId), server.hits], ['confirmed', ['relayed'], 0]);
  assert.deepEqual(reads, ['/api/device-link/provider-shares/received']);
});

const HOST_ACCESS_FAILURE_TAIL: Record<string, { epochs: number[]; events: string[] }[]> = {
  'refusal of a listed share': [{ epochs: [1, 0, 0], events: ['get', 'notify false'] }],
  'refusal without a share id': [{ epochs: [1, 0, 0], events: ['get', 'notify false'] }],
  'refusal of an unknown share id': [{ epochs: [1, 0, 0], events: ['get', 'notify false'] }],
  'two refusals within the refresh throttle': [
    { epochs: [1, 2, 0], events: ['get', 'notify false'] },
    { epochs: [1, 2, 0], events: [] },
    { epochs: [0, 2, 0], events: ['get', 'notify true', 'notify true'] },
  ],
};

for (const name of ACCESS_FAILURE_SCENARIOS) {
  test(`the Host access-failure refresh tail sends the desktop entry's list GETs without its epoch bump or denial notification: ${name}`, async t => {
    const events: string[] = [];
    const server = createParityServer(events);
    const { guest, authority } = hostShares(t, server);
    t.after(guest.onChanged(changed => { events.push('notify ' + changed); }));
    const trace = await runAccessFailureScenario(name, {
      start: async () => { guest.start(); await settle(); },
      refresh: () => guest.refresh('parity'),
      listDirect: () => authority.listReceived().catch(error => error),
      advance: ms => { t.mock.timers.setTime(Date.now() + ms); },
      settle,
      snapshot: () => guest.snapshot(),
      list: options => guest.list(options),
      accessEpoch: guest.accessEpoch,
      accessFailure: () => guest.refreshAfterAccessFailure(),
    }, server, events);
    const desktop = ACCESS_FAILURE_GOLDEN[name] as typeof trace;
    assert.deepEqual(trace.map(step => [step.label, step.hits, step.available]), desktop.map(step => [step.label, step.hits, step.available]));
    assert.deepEqual(trace.map(step => ({ epochs: step.epochs, events: step.events })), HOST_ACCESS_FAILURE_TAIL[name]);
  });
}

test('guest requests read the confirmed list and forward settled requests and preference retries to the Host ports', async t => {
  const server = createParityServer();
  const settled: string[] = [];
  let retries = 0;
  const { guest } = hostShares(t, server, {
    guestPrefs: { isCredentialConsentSkipped: () => false, retryRemovals: () => { retries++; } },
    guestEvents: { settled: state => { settled.push(`${state.requestId}:${state.status}`); } },
  });
  server.reply({ rows: ['a'] });
  guest.start();
  await settle();
  assert.equal(guest.requests.notifies(), true);
  assert.equal(guest.requests.find('a')?.memberId, 'member-a');
  assert.equal(guest.requests.find('missing'), null);
  assert.ok(retries > 0, 'a confirmed list retries pending preference removals');
  const session = guest.requests.session();
  assert.equal(session.shareOfMember('member-a'), 'a');
  session.settled({ requestId: 'request-1', status: 'approved', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' }, null);
  assert.deepEqual(settled, ['request-1:approved']);
});

test('without Host request ports the guest stays quiet and reports that request updates cannot be delivered', async t => {
  const server = createParityServer();
  const { guest } = hostShares(t, server);
  server.reply({ rows: ['a'] });
  guest.start();
  await settle();
  assert.equal(guest.requests.notifies(), false);
  guest.requests.session().settled({ requestId: 'request-1', status: 'approved', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' }, null);
  assert.equal(guest.requests.find('a')?.shareId, 'a');
});

test('when one relay fails after a policy change, the shares it last confirmed stay hidden while the other sources show theirs', async t => {
  const server = createParityServer();
  const relay = { server: 'https://relay.fixture.invalid', networkId: 'account:fixture', rootPublicKey: 'r'.repeat(43) };
  let relayReply: () => Promise<unknown> = async () => ({ shares: [{ ...parityRow('relayed-old'), hostDeviceId: 'owner-mac' }] });
  let generation = 0;
  const agentNet = (): ProviderShareListAgentNet => ({
    device: () => 'host-fixture-device',
    selected: () => ({ v: 2, kind: 'provider-share', resourceId: 'pending-resource', ...relay, region: 'global', hostDeviceId: 'host-fixture-device' }),
    active: () => false, allowsLegacy: () => true, known: () => [], services: () => [], hosts: () => true,
    read: () => relayReply(),
    rememberHost: () => null, rememberGuest: () => null, rememberAliases: () => {}, retireGuest: () => {},
  });
  const { guest, authority } = hostShares(t, server, { agentNet, sharingPolicyGeneration: () => generation });
  const visible = () => guest.list().map(share => share.shareId).sort();
  server.reply({ rows: ['legacy'] });
  guest.start();
  await settle();
  assert.deepEqual([guest.state(), visible()], ['confirmed', ['legacy', 'relayed-old']]);

  generation++;
  relayReply = async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); };
  server.reply({ rows: ['legacy'] });
  await guest.refresh('policy changed');
  await settle();
  assert.deepEqual(visible(), ['legacy'], 'the healthy server list is shown under the new policy');
  assert.equal(guest.requests.find('relayed-old'), null, 'a row the failed relay confirmed under the old policy is not released');
  assert.equal(guest.requests.find('legacy')?.shareId, 'legacy');
  assert.deepEqual(['legacy', 'relayed-old', 'never-listed'].map(authority.confirmedShares()), [true, false, false],
    'a share no current list holds is never treated as confirmed');
  assert.deepEqual([guest.snapshot().unavailableShareIds, guest.state()], [['relayed-old'], 'unavailable']);

  relayReply = async () => ({ shares: [] });
  server.reply({ rows: ['legacy'] });
  await guest.refresh('relay back');
  await settle();
  assert.deepEqual([guest.state(), visible()], ['confirmed', ['legacy']], 'the revoked relay share never comes back');
});

test('a received share counts as removed only on removal evidence or a confirmed list, never while offline or before the first list', async t => {
  const server = createParityServer();
  const { guest } = hostShares(t, server);
  server.reply({ offline: true });
  guest.start();
  await settle();
  assert.deepEqual([guest.state(), guest.removed('a'), guest.removed('never-listed')], ['unavailable', false, false],
    'an offline start with no confirmed list proves nothing');

  server.reply({ rows: ['a', 'b'] });
  await guest.refresh('online');
  await settle();
  assert.deepEqual([guest.state(), guest.removed('a'), guest.removed('b'), guest.removed('never-listed')],
    ['confirmed', false, false, true], 'a confirmed list is the fallback evidence for a share it does not hold');

  server.reply({ rows: ['a'] });
  await guest.refresh('b removed');
  await settle();
  assert.equal(guest.removed('b'), true, 'a share dropped from a confirmed list is removed');

  server.reply({ offline: true });
  await guest.refresh('offline');
  await settle();
  assert.deepEqual([guest.state(), guest.removed('a'), guest.removed('never-listed')], ['unavailable', false, false],
    'a failed read keeps a listed share and an unknown share out of removed');
});

test('after an empty confirmed list, a scope-change or network read failure never shows a newly added share as removed', async t => {
  const server = createParityServer();
  const real = createHostServerApi({ token: () => 'synthetic-share-list-token', refresh: async () => false, invalidate: async () => {},
    locale: () => 'en' });
  let failure: Error | null = null;
  const serverApi = (async (...args: Parameters<typeof real>) => {
    if (failure) throw failure;
    return real(...args);
  }) as typeof real;
  const { guest } = hostShares(t, server, { serverApi });
  server.reply({ rows: [] });
  guest.start();
  await settle();
  assert.deepEqual([guest.state(), guest.removed('added-later')], ['confirmed', true], 'a confirmed empty list proves absence');
  for (const error of [new ProviderShareScopeChangedError(), new Error('AGENT_NET_OWNER_CHANGED'), new Error('network down')]) {
    failure = error;
    await guest.refresh('scope switch').catch(() => {});
    await settle();
    assert.equal(guest.removed('added-later'), false, error.message + ' clears this read\'s confirmation');
    failure = null;
    server.reply({ rows: [] });
    await guest.refresh('read again');
    await settle();
    assert.equal(guest.removed('added-later'), true, 'the next successful empty read confirms absence again');
  }
});

test('the Host reports no confirmed received set until every region is confirmed, so group pruning never runs on a partial list', async t => {
  const server = createParityServer();
  let agentNet = false;
  const { guest } = hostShares(t, server, { encryptedSharing: () => agentNet });
  assert.equal(guest.confirmedIds(), null, 'before the first list');
  server.reply({ rows: ['a', 'b'] });
  guest.start();
  await settle();
  assert.equal(guest.state(), 'confirmed', 'the local list itself is confirmed');
  assert.equal(guest.confirmedIds(), null, 'the other region is not confirmed on the Host yet');
  server.reply({ offline: true });
  await guest.refresh('offline');
  await settle();
  assert.equal(guest.confirmedIds(), null, 'after the list could not be fetched');
  agentNet = true;
  await guest.refresh('agent-net');
  await settle();
  assert.equal(guest.confirmedIds(), null, 'while the list source is unavailable');
});
