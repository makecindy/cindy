import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { PROVIDER_SHARE_ACTIONABLE_CODES } from '../../../../desktop/src/main/device-link/providerShareListAuthority.js';
import type { ShareOwnerHandle } from './providerShareLifecycleCore.js';
import {
  createHostProviderShareOwnerWriteApi, hostProviderShareOwnerRuntime, type HostProviderShareOwnerWriteNetwork,
} from './providerShareOwnerWriteHostCore.js';

const endpoint = 'https://share.example';
const auth = 'https://auth.example';
const invitation = 'a'.repeat(43);

function harness(reply: (path: string, init: { method?: string; body?: unknown }) => unknown | Promise<unknown>) {
  const state = { owner: 'owner-a', held: false, hold: 0, legacy: true, captured: [] as string[], committed: [] as string[] };
  const calls: Array<{ path: string; base: string; method?: string; body?: unknown }> = [];
  const net: HostProviderShareOwnerWriteNetwork = {
    serverApi: (async (path: string, init: { method?: string; body?: unknown; baseUrl: () => string; beforeDispatch?: () => void }) => {
      const base = init.baseUrl();
      init.beforeDispatch?.();
      calls.push({ path, base, method: init.method, body: init.body });
      return reply(path, init);
    }) as unknown as HostProviderShareOwnerWriteNetwork['serverApi'],
    endpoint: () => endpoint, authEndpoint: () => auth, deviceId: () => 'device-1',
    ownerScopeKey: () => state.owner, profileHoldGeneration: () => state.hold,
    isAuthenticated: () => true, isBoundaryPending: () => false, isProfileHeld: () => state.held,
    allowsLegacy: () => state.legacy,
    owner: () => ({
      captureMemberCommit: memberId => {
        state.captured.push(`${memberId}@${calls.length}`);
        return status => { state.committed.push(status); return { isCurrent: () => true, allowsResume: () => true }; };
      },
    }),
  };
  return { api: createHostProviderShareOwnerWriteApi(net), calls, state };
}

test('legacy create-link signs with a share-link identity card for this device and provider', async () => {
  const { api, calls } = harness(path => path === '/api/me/identity-card'
    ? { card: 'card-1' }
    : { shareId: 'share-1', invitation, expiresAt: '2026-12-22T00:00:00.000Z', linkId: 'b'.repeat(64) });
  const created = await api.createLink({ providerId: 'openai', providerLabel: 'OpenAI', deviceName: 'Cindy' }, () => undefined);
  assert.equal(created.invitation, invitation);
  assert.deepEqual(calls.map(call => [call.base, call.path, call.method]), [
    [auth, '/api/me/identity-card', 'POST'], [endpoint, '/api/device-link/provider-shares/links', 'POST']]);
  assert.deepEqual(calls[0]!.body, { audience: 'cindy-provider-share', purpose: 'share-link',
    nonce: createHash('sha256').update('device-1:openai').digest('hex') });
  assert.equal((calls[1]!.body as { identityCard: string }).identityCard, 'card-1');
});

test('an invalid identity card or a closed legacy route stops before the link request', async () => {
  const bad = harness(() => ({ card: '' }));
  await assert.rejects(bad.api.createLink({ providerId: 'openai', providerLabel: 'OpenAI', deviceName: 'Cindy' }, () => undefined),
    (error: { code?: string }) => error.code === 'PROVIDER_SHARE_IDENTITY_INVALID');
  assert.equal(bad.calls.length, 1);
  const closed = harness(() => ({ memberId: 'member-a', status: 'paused' }));
  closed.state.legacy = false;
  await assert.rejects(closed.api.setMember('member-a', 'pause'), (error: { code?: string }) => error.code === 'DEVICE_LINK_NOT_CONNECTED');
  assert.equal(closed.calls.length, 0);
});

test('set-member captures the authority before the write and binds the proof to the write scope', async () => {
  const { api, state } = harness(() => ({ memberId: 'member-a', status: 'paused' }));
  const result = await api.setMember('member-a', 'pause');
  assert.deepEqual([state.captured, state.committed], [['member-a@0'], ['paused']]);
  assert.equal(result.authorityCommit?.isCurrent(), true);
  state.held = true;
  assert.equal(result.authorityCommit?.isCurrent(), false);
  assert.equal(result.authorityCommit?.allowsResume(), false);
});

test('a profile hold or owner switch during set-member refuses and never commits the authority', async () => {
  for (const change of [(s: { held: boolean; hold: number; owner: string }) => { s.held = true; s.hold++; },
    (s: { owner: string }) => { s.owner = 'owner-b'; }]) {
    let flip = () => undefined as void;
    const { api, state } = harness(() => { flip(); return { memberId: 'member-a', status: 'paused' }; });
    flip = () => change(state);
    await assert.rejects(api.setMember('member-a', 'pause'), ProviderShareScopeChangedError);
    assert.deepEqual(state.committed, []);
  }
});

test('server refusals map to the same IPC codes as the desktop', async () => {
  const { api } = harness(() => { throw Object.assign(new Error('rate'), { code: 'RATE_LIMITED', status: 429, retryAt: 123 }); });
  await assert.rejects(api.approve('request-a'), (error: { code?: string; statusCode?: number; retryAt?: number }) =>
    error.code === PROVIDER_SHARE_ACTIONABLE_CODES.RATE_LIMITED && error.statusCode === 429 && error.retryAt === 123);
  const offline = harness(() => { throw Object.assign(new Error('net'), { code: 'NETWORK_ERROR' }); });
  await assert.rejects(offline.api.reject('request-a'), (error: { code?: string }) => error.code === 'DEVICE_LINK_NOT_CONNECTED');
});

test('member writes resolve the provider from the complete snapshot and report vanished or changed members', () => {
  let complete: ReturnType<ShareOwnerHandle['complete']> = [{ shareId: 'share-a', providerId: 'anthropic', providerLabel: 'A',
    hostDeviceId: 'device-1', createdAt: '2026-12-01T00:00:00.000Z', requests: [],
    members: [{ memberId: 'member-a', status: 'active', joinedAt: '2026-12-01T00:00:00.000Z', displayName: 'G', avatarUrl: null, region: 'global' }] }];
  let valid = true;
  const seen: string[] = [];
  const owner = {
    complete: () => complete,
    captureMemberWrite: (memberId: string, providerId: string) => { seen.push(memberId + '@' + providerId); return () => { if (!valid) throw new Error('expired'); }; },
  } as unknown as ShareOwnerHandle;
  const runtime = hostProviderShareOwnerRuntime(owner);
  assert.equal(hostProviderShareOwnerRuntime(owner), runtime);
  const check = runtime.captureMemberWrite('member-a');
  assert.deepEqual(seen, ['member-a@anthropic']);
  check();
  valid = false;
  assert.throws(check, (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.throws(() => runtime.captureMemberWrite('member-x'), (error: { code?: string }) => error.code === 'NOT_FOUND');
  complete = null;
  assert.throws(() => runtime.requireComplete(), (error: { code?: string }) => error.code === 'DEVICE_LINK_NOT_CONNECTED');
});
