import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createParityServer, PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostGroupShareRead, type GroupShareReadLink } from './provider-group-share-read.ts';

const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
let counter = 0;

function files(root: string): string[] {
  return fs.readdirSync(root, { recursive: true }).map(String)
    .filter(name => fs.statSync(path.join(root, name)).isFile()).sort();
}

function setup(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'group-share-read-'));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'group-share-read-owner-' + ++counter, true);
  const server = createParityServer();
  const real = readAuthEndpoints('global').deviceLinkApiBaseUrl ?? '';
  const requests: string[] = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, beforeDispatch?: () => void) => {
    requests.push((request.method ?? 'GET') + ' ' + new URL(url).pathname);
    beforeDispatch?.();
    return server.fetch(real && url.startsWith(real) ? PARITY_ENDPOINT + url.slice(real.length) : url, request);
  });
  const state = { held: false, hold: 0, link: null as GroupShareReadLink | null, deviceReads: 0, warnings: [] as string[] };
  const link = (): GroupShareReadLink => ({
    settingsRevocation: null as unknown as GroupShareReadLink['settingsRevocation'],
    async invokeGuardedDeviceRead() { state.deviceReads++; throw new Error('no device in this test'); },
    readDeviceLinkSettings: () => ({ agentNetOnlyEncrypted: false }),
  });
  state.link = link();
  const read = createHostGroupShareRead({
    serverApi: createHostServerApi({ token: () => 'synthetic-group-share-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    account: () => ({ realm: 'global', authenticated: true }),
    deviceId: () => 'group-share-device',
    deviceLink: () => state.link,
    holdGeneration: () => state.hold,
    isProfileHeld: () => state.held,
    warn: code => state.warnings.push(code),
  });
  t.after(() => {
    read.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, server, requests, state, read, link, real };
}

test('the group share read lists received shares with GET only and writes no file, even when the list changes and shares leave', async t => {
  const f = setup(t);
  assert.ok(f.real, 'the test rewrites the real device-link endpoint to the parity server');
  const before = files(f.root);
  f.server.reply({ rows: ['a', 'b'] });
  const shares = f.read.ports.receivedShares();
  assert.ok(shares);
  await settle();
  assert.equal(shares.state(), 'confirmed');
  assert.deepEqual(shares.list().map(share => share.shareId).sort(), ['a', 'b']);
  f.server.reply({ rows: ['a'] });
  await shares.requests().refresh('test');
  await settle();
  assert.deepEqual(shares.list().map(share => share.shareId), ['a']);
  f.server.reply({ status: 503 });
  await shares.requests().refresh('test').catch(() => undefined);
  await settle();
  assert.ok(f.requests.length >= 3);
  assert.deepEqual(f.requests.filter(request => !request.startsWith('GET ')), [], 'only list reads, no route, seed or removal writes');
  assert.deepEqual(files(f.root), before, 'no share usage, member, link, limit, routing or seed file was written');
  assert.equal(f.state.deviceReads, 0, 'listing never asks a device');
  assert.deepEqual(f.state.warnings, []);
});

test('the group runtime and the reshare executor share one received-share instance per scope', async t => {
  const f = setup(t);
  f.server.reply({ rows: ['a'] });
  assert.ok(f.read.ports.receivedShares());
  const directory = f.read.directory();
  assert.ok(directory);
  assert.equal(f.read.ports.shareDirectory(), directory);
  assert.deepEqual(f.read.reshareReceived.list(), f.read.ports.receivedShares()!.list(), 'the reshare executor reads the same list');
  await settle();
  assert.deepEqual(f.read.reshareReceived.list().map(share => share.shareId), ['a']);
  assert.equal(f.read.directory(), directory);
  assert.equal(f.server.hits, 1, 'one list poll, not one per consumer');
  f.server.reply({ rows: ['a'] });
  f.state.link = f.link();
  assert.ok(f.read.ports.receivedShares());
  assert.notEqual(f.read.directory(), directory, 'a new device link object is a new scope');
  f.state.link = null;
  assert.equal(f.read.ports.receivedShares(), null, 'no device link, no share read');
  assert.equal(f.read.ports.shareDirectory(), null);
});
