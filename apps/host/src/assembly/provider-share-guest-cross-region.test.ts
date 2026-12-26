import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { crossRegionAccountKey } from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import type { createHostServerApi } from '../server-api.js';
import { createHostProviderShareGuestCrossRegion, type HostCrossRegionEndpoints, type HostCrossRegionGuestDeps } from './provider-share-guest-cross-region.ts';

const TOKEN = 'T'.repeat(43);
const CREDENTIAL = 'C'.repeat(43);
const INVITATION = 'I'.repeat(43);
const ENDPOINTS: Record<'cn' | 'global', HostCrossRegionEndpoints> = {
  global: { authApiBaseUrl: 'https://auth.global.fixture.invalid/', deviceLinkApiBaseUrl: 'https://link.global.fixture.invalid/' },
  cn: { authApiBaseUrl: 'https://auth.cn.fixture.invalid/', deviceLinkApiBaseUrl: 'https://link.cn.fixture.invalid/' },
};

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

type Call = { path: string; baseUrl: unknown; token?: unknown; headers?: Record<string, string>; body?: unknown; skipAutoRefresh?: boolean };

function fixture(t: TestContext, overrides: Partial<HostCrossRegionGuestDeps> = {}) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cross-assembly-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const calls: Call[] = [];
  const state = { writable: true, denial: 'PRECONDITION_FAILED', hold: 1, failure: undefined as unknown, beforeDispatch: undefined as (() => void) | undefined };
  const replies: Record<string, unknown> = {
    '/api/me/identity-card': { card: 'card' },
    '/api/device-link/provider-shares/x/requests': {
      requestId: 'request-x', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:10:00.000Z', requestToken: TOKEN,
    },
    '/api/device-link/provider-shares/x/session': {
      shares: [crossRegionParityShare('share-x', 'cn')], credential: CREDENTIAL, expiresAt: '2999-01-01T00:00:00.000Z',
    },
    [`/api/device-link/provider-shares/x/received/member-share-x/leave`]: {},
  };
  const serverApi = (async (requestPath: string, init: Call & { beforeDispatch?: () => void }) => {
    state.beforeDispatch?.();
    init.beforeDispatch?.();
    calls.push({ path: requestPath, baseUrl: init.baseUrl, token: init.token, headers: init.headers, body: init.body, skipAutoRefresh: init.skipAutoRefresh });
    if (state.failure) throw state.failure;
    return replies[requestPath];
  }) as unknown as ReturnType<typeof createHostServerApi>;
  const deps: HostCrossRegionGuestDeps = {
    serverApi,
    authRealm: () => 'global',
    userId: () => 'user-1',
    epoch: () => 'epoch-1',
    userDataDir,
    device: () => ({ id: 'device-1', name: 'Desk', platform: 'linux' }),
    writable: () => { if (!state.writable) throw createIpcError(state.denial as 'PRECONDITION_FAILED', 'held'); },
    holdGeneration: () => state.hold,
    changed: () => {},
    endpoints: region => ENDPOINTS[region],
    ...overrides,
  };
  const cross = createHostProviderShareGuestCrossRegion(deps);
  return { cross, calls, state, userDataDir };
}

test('peer requests go to the other region without the account token, and the identity card comes from this region', async t => {
  const f = fixture(t);
  const sent = await f.cross.local.requests(() => {}, () => {}).sendRequest('cn', INVITATION);
  assert.equal(sent.requestToken, TOKEN);
  assert.deepEqual(f.calls.map(call => [call.path, call.baseUrl, call.token]), [
    ['/api/me/identity-card', 'https://auth.global.fixture.invalid', undefined],
    ['/api/device-link/provider-shares/x/requests', 'https://link.cn.fixture.invalid', null],
  ]);
  assert.deepEqual(f.calls[0]?.body, { audience: 'cindy-provider-share', purpose: 'share-request', nonce: f.calls[0] && (f.calls[0].body as { nonce: string }).nonce });
  assert.equal(f.calls[1]?.skipAutoRefresh, true);
  assert.equal(f.calls[1]?.headers, undefined);
  const marker = JSON.parse(fs.readFileSync(path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json'), 'utf8'));
  assert.deepEqual(marker.accounts, { [crossRegionAccountKey('global', 'user-1')]: ['cn'] });
});

test('a session read asks for a share-session card and leaving sends the guest credential, never the account token', async t => {
  const f = fixture(t);
  await f.cross.received.refresh('cn');
  assert.deepEqual((f.calls[0]?.body as { purpose: string }).purpose, 'share-session');
  assert.deepEqual(f.calls[1]?.body, { identityCard: 'card', deviceId: 'device-1', deviceName: 'Desk', platform: 'linux' });
  assert.equal(await f.cross.local.requests(() => {}, () => {}).leave('member-share-x', () => {}), true);
  const leave = f.calls.find(call => call.path.endsWith('/leave'));
  assert.equal(leave?.token, null);
  assert.deepEqual(leave?.headers, { Authorization: `ProviderShareGuest ${CREDENTIAL}` });
});

test('a hold, a lost writer or a hold generation change between call and dispatch refuses before the request leaves', async t => {
  const f = fixture(t);
  f.state.writable = false;
  await assert.rejects(f.cross.local.requests(() => {}, () => {}).sendRequest('cn', INVITATION), code('PRECONDITION_FAILED'));
  assert.deepEqual(f.calls, []);
  f.state.writable = true;
  f.state.beforeDispatch = () => { f.state.hold++; };
  await assert.rejects(f.cross.local.requests(() => {}, () => {}).sendRequest('cn', INVITATION), code('PRECONDITION_FAILED'));
  assert.deepEqual(f.calls, []);
  assert.equal(fs.existsSync(path.join(f.userDataDir, 'remote-agent', 'provider-share-regions.json')), false);
});

test('a local refusal that says permission denied is not mistaken for the peer revoking the share', async t => {
  const f = fixture(t);
  await f.cross.received.refresh('cn');
  assert.deepEqual(f.cross.received.received().map(share => share.shareId), ['share-x']);
  const sent = f.calls.length;
  f.state.writable = false;
  f.state.denial = 'PERMISSION_DENIED';
  await f.cross.received.refresh('cn');
  await assert.rejects(f.cross.local.requests(() => {}, () => {}).sendRequest('cn', INVITATION), code('PRECONDITION_FAILED'));
  assert.equal(f.calls.length, sent);
  assert.deepEqual(f.cross.received.received().map(share => share.shareId), ['share-x']);
  f.state.writable = true;
  assert.equal(await f.cross.local.requests(() => {}, () => {}).leave('member-share-x', () => {}), true);
  const leave = f.calls.find(call => call.path.endsWith('/leave'));
  assert.deepEqual(leave?.headers, { Authorization: `ProviderShareGuest ${CREDENTIAL}` });
});

test('provider share refusals keep their codes, including when the request was never sent', async t => {
  const f = fixture(t);
  f.state.failure = { code: 'PROVIDER_SHARE_ALREADY_MEMBER', statusCode: 409 };
  await assert.rejects(f.cross.local.requests(() => {}, () => {}).preview('cn', INVITATION), code('PROVIDER_SHARE_ALREADY_MEMBER'));
  f.state.failure = { code: 'REQUEST_NOT_SENT', cause: { code: 'PROVIDER_SHARE_LINK_EXPIRED' } };
  await assert.rejects(f.cross.local.requests(() => {}, () => {}).preview('cn', INVITATION), code('PROVIDER_SHARE_LINK_EXPIRED'));
});

test('a peer endpoint that is missing, not https, has a path or equals this region is a region mismatch', async t => {
  const link = { invitation: INVITATION, server: 'https://link.cn.fixture.invalid' };
  assert.equal(await fixture(t).cross.local.resolve(link), 'cn');
  for (const peer of [
    { authApiBaseUrl: 'https://auth.cn.fixture.invalid/' },
    { ...ENDPOINTS.cn, deviceLinkApiBaseUrl: 'http://link.cn.fixture.invalid/' },
    { ...ENDPOINTS.cn, deviceLinkApiBaseUrl: 'https://link.cn.fixture.invalid/api' },
    { ...ENDPOINTS.cn, deviceLinkApiBaseUrl: ENDPOINTS.global.deviceLinkApiBaseUrl },
  ]) {
    const f = fixture(t, { endpoints: region => region === 'cn' ? peer : ENDPOINTS.global });
    await assert.rejects(f.cross.local.resolve(link), code('REGION_MISMATCH'));
    await assert.rejects(f.cross.local.requests(() => {}, () => {}).sendRequest('cn', INVITATION), code('REGION_MISMATCH'));
    assert.deepEqual(f.calls, []);
  }
});
