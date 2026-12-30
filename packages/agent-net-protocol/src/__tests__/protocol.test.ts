import { expect, it } from 'vitest';
import {
  RelayGoaway, relayUpgradeHeaders, relayPeerSet, encodeDatagrams, decodeDatagrams, MAX_FRAME_BYTES, buildAgentNetMediaKey, parseAgentNetMediaKey, isAgentNetMediaReference, agentNetStunServer,
  parseDirectMediaGrant, DirectMediaRouteState, directUploadPrimaryCutoffMs, isSlowDirectUpload, DIRECT_ACCELERATE_PREFERENCE_TTL_MS,
  sharingAccountPayload, sharingIdentityPayload, providerShareMembershipsValid, MAX_PROVIDER_SHARE_MEMBERSHIPS,
} from '../index.js';
it('separates account-only sharing identities from network sessions and validates membership answers', () => {
  const key = 'A'.repeat(43);
  expect(JSON.parse(sharingAccountPayload('device', key))[0]).not.toBe(JSON.parse(sharingIdentityPayload('network', key, 'device', key))[0]);
  const membership = { shareId: 'share-1', networkId: 'network-1', rootPublicKey: key };
  expect(providerShareMembershipsValid({ memberships: [] })).toBe(true);
  expect(providerShareMembershipsValid({ memberships: [membership, { ...membership, shareId: 'share-2', status: 'future-field' }] })).toBe(true);
  for (const invalid of [null, [], {}, { memberships: {} }, { memberships: [membership, membership] },
    { memberships: [{ ...membership, rootPublicKey: 'B'.repeat(43) }] }, { memberships: [{ ...membership, networkId: '' }] },
    { memberships: [{ ...membership, shareId: 7 }] }, { memberships: [null] },
    { memberships: Array.from({ length: MAX_PROVIDER_SHARE_MEMBERSHIPS + 1 }, (_, i) => ({ ...membership, shareId: 'share-' + i })) }])
    expect(providerShareMembershipsValid(invalid)).toBe(false);
});
it('round trips an addressed batch and rejects every incomplete boundary before delivering anything', () => {
  const packets = [Uint8Array.of(3, 4), Uint8Array.of(5, 6, 7)];
  const frame = encodeDatagrams('peer', packets);
  expect(decodeDatagrams(frame)).toEqual({ deviceId: 'peer', datagrams: packets });
  for (const length of [0, 1, 2, 5, 7, frame.length - 1]) expect(decodeDatagrams(frame.subarray(0, length))).toBeNull();
  const malformed = new Uint8Array(frame.length + 1); malformed.set(frame); malformed[frame.length] = 255;
  expect(decodeDatagrams(malformed)).toBeNull();
});
it('rejects invalid identifiers, empty packets and over-limit encoded batches', () => {
  expect(() => encodeDatagrams('../peer', [Uint8Array.of(1)])).toThrow();
  expect(() => encodeDatagrams('peer', [])).toThrow();
  expect(() => encodeDatagrams('peer', [new Uint8Array()])).toThrow();
  expect(() => encodeDatagrams('peer', [new Uint8Array(MAX_FRAME_BYTES)])).toThrow();
  const invalidId = Uint8Array.of(1, 1, 255, 0, 1, 1);
  expect(decodeDatagrams(invalidId)).toBeNull();
});
it.each([false, true])('preserves encrypted attachment receipts and their task scope (shared=%s)', shared => {
  const value = { slot: '11111111-1111-4111-8111-111111111111', networkId: 'private:unit',
    grantId: '22222222-2222-4222-8222-222222222222', id: '33333333-3333-4333-8333-333333333333',
    headerSha256: 'a'.repeat(64), contentType: 'image/png',
    ...(shared ? { sharedTask: { sharedTaskId: 'task-a', deviceId: 'device-a' } } : {}) };
  const encoded = buildAgentNetMediaKey(value);
  expect(parseAgentNetMediaKey(encoded)).toEqual(value); expect(isAgentNetMediaReference(encoded)).toBe(true);
  if (shared) {
    expect(encoded.split('/').slice(0, 5)).toEqual(['cindy', 'device-link', 'shared-task', 'task-a', 'device-a']);
    expect(parseAgentNetMediaKey(encoded + 'z')).toBeNull();
    expect(isAgentNetMediaReference(encoded + 'z')).toBe(true);
    expect(parseAgentNetMediaKey(encoded.replace('/task-a/', '/../'))).toBeNull();
  } else expect(encoded.startsWith('agent-net-v3/')).toBe(true);
});
it('builds the STUN target from a valid stunHost and falls back to the API host', () => {
  const base = 'https://agent-net.example.test';
  expect(agentNetStunServer(base, { udpPort: 3479, stunHost: 'agent-net-stun.example.test' })).toBe('agent-net-stun.example.test:3479');
  expect(agentNetStunServer(base, { udpPort: 3479, stunHost: '203.0.113.7' })).toBe('203.0.113.7:3479');
  expect(agentNetStunServer(base, { udpPort: 3479 })).toBe('agent-net.example.test:3479');
  for (const stunHost of ['', 'stun.example.test:3479', 'https://stun.example.test', 'user@stun.example.test', 'stun.example.test/path',
    '::1', '[::1]', '-stun.example.test', 'stun..example.test', '256.0.0.1', '010.0.0.1', '12345', ' stun.example.test', 'a'.repeat(254), 7])
    expect(agentNetStunServer(base, { udpPort: 3479, stunHost })).toBe('agent-net.example.test:3479');
  for (const udpPort of [undefined, null, 0, 65_536, 3479.5, '3479'])
    expect(agentNetStunServer(base, { udpPort, stunHost: 'agent-net-stun.example.test' })).toBeNull();
  expect(agentNetStunServer(base, null)).toBeNull();
  expect(agentNetStunServer('not a url', { udpPort: 3479 })).toBeNull();
});

it('parses direct media grants with optional accelerate while ignoring malformed accelerate entries', () => {
  const primary = { method: 'POST' as const, url: 'https://oss-cn.example.test/obj?position=0', headers: { 'content-md5': 'abc==' }, expiresAt: 100_000 };
  const accelerate = { method: 'POST' as const, url: 'https://oss-accelerate.example.test/obj?position=0', headers: { 'content-md5': 'abc==' }, expiresAt: 100_000 };
  expect(parseDirectMediaGrant({ request: primary, accelerate }, false)).toEqual({ request: primary, accelerate });
  expect(parseDirectMediaGrant({ request: primary, accelerate, preferAccelerate: true }, false)).toEqual({ request: primary, accelerate, preferAccelerate: true });
  expect(parseDirectMediaGrant({ request: primary, accelerate, preferAccelerate: false }, false)).toEqual({ request: primary, accelerate });
  expect(parseDirectMediaGrant({ request: primary, accelerate, preferAccelerate: 'yes' }, false)).toEqual({ request: primary, accelerate });
  expect(parseDirectMediaGrant({ request: primary, preferAccelerate: true }, false)).toEqual({ request: primary });
  expect(parseDirectMediaGrant({ request: primary, accelerate: 'invalid', preferAccelerate: true }, false)).toEqual({ request: primary });
  expect(parseDirectMediaGrant({ request: primary }, false)).toEqual({ request: primary });
  expect(parseDirectMediaGrant({ request: primary, accelerate: { ...accelerate, url: primary.url } }, false)).toEqual({ request: primary });
  expect(parseDirectMediaGrant({ request: primary, accelerate: { ...accelerate, method: 'PUT' } }, false)).toEqual({ request: primary });
  expect(parseDirectMediaGrant({ request: primary, accelerate: { ...accelerate, url: 'http://oss-accelerate.example.test/obj' } }, false)).toEqual({ request: primary });
  expect(parseDirectMediaGrant({ request: primary, accelerate: { ...accelerate, url: 'ftp://oss-accelerate.example.test/obj' } }, true)).toEqual({ request: primary });
  expect(parseDirectMediaGrant({ request: primary, accelerate: 'invalid' }, false)).toEqual({ request: primary });
  expect(() => parseDirectMediaGrant({ request: { ...primary, url: 'http://oss-cn.example.test/obj' } }, false)).toThrow('INSECURE_DIRECT_MEDIA_REQUEST');
  expect(() => parseDirectMediaGrant({ request: { ...primary, headers: { host: 'evil' } } }, false)).toThrow('INVALID_DIRECT_MEDIA_REQUEST');
});

it('tracks direct media route preference, slow primary promotion, TTL expiry and reset', () => {
  let now = 10_000;
  const route = new DirectMediaRouteState(() => now);
  expect(route.prefersAccelerate()).toBe(false);
  expect(route.shouldProbeFirstChunk()).toBe(true);
  expect(directUploadPrimaryCutoffMs(100 * 1024)).toBe(6_000);
  expect(directUploadPrimaryCutoffMs(1024 * 1024)).toBe(8_000);
  expect(directUploadPrimaryCutoffMs(2 * 1024 * 1024)).toBe(16_000);
  expect(directUploadPrimaryCutoffMs(8 * 1024 * 1024)).toBe(30_000);
  expect(isSlowDirectUpload(200 * 1024, 1_000)).toBe(false);
  expect(isSlowDirectUpload(200 * 1024, 10_000)).toBe(true);
  expect(isSlowDirectUpload(1024 * 1024, 3_000)).toBe(false);

  route.notePrimaryUploadOutcome(200 * 1024, 10_000, false);
  expect(route.prefersAccelerate()).toBe(false);
  expect(route.shouldProbeFirstChunk()).toBe(false);

  route.reset();
  expect(route.shouldProbeFirstChunk()).toBe(true);
  route.notePrimaryUploadOutcome(200 * 1024, 10_000, true);
  expect(route.prefersAccelerate()).toBe(true);
  expect(route.shouldProbeFirstChunk()).toBe(false);

  now += DIRECT_ACCELERATE_PREFERENCE_TTL_MS - 1;
  expect(route.prefersAccelerate()).toBe(true);
  route.noteAccelerateHealthy();
  now += DIRECT_ACCELERATE_PREFERENCE_TTL_MS - 1;
  expect(route.prefersAccelerate()).toBe(true);
  now += 2;
  expect(route.prefersAccelerate()).toBe(false);
  expect(route.shouldProbeFirstChunk()).toBe(true);
});

it('honors server preferAccelerate hint without pinning it, suppresses broken accelerate for TTL, and resets cleanly', () => {
  let now = 50_000;
  const route = new DirectMediaRouteState(() => now);
  expect(route.prefersAccelerate(true)).toBe(true);
  expect(route.shouldProbeFirstChunk(true)).toBe(false);
  expect(route.prefersAccelerate(false)).toBe(false);
  expect(route.shouldProbeFirstChunk(false)).toBe(true);

  route.noteAccelerateHealthy();
  expect(route.prefersAccelerate(false)).toBe(false);
  expect(route.prefersAccelerate(true)).toBe(true);

  route.clearAccelerate();
  expect(route.prefersAccelerate(true)).toBe(false);
  expect(route.shouldProbeFirstChunk(true)).toBe(true);
  route.notePrimaryUploadOutcome(100 * 1024, 3_000, true);
  expect(route.prefersAccelerate(true)).toBe(false);
  expect(route.prefersAccelerate(false)).toBe(false);
  expect(route.shouldProbeFirstChunk(true)).toBe(false);
  route.notePrimarySlow();
  expect(route.prefersAccelerate(true)).toBe(false);

  now += DIRECT_ACCELERATE_PREFERENCE_TTL_MS - 1;
  expect(route.prefersAccelerate(true)).toBe(false);
  now += 2;
  expect(route.prefersAccelerate(true)).toBe(true);
  route.notePrimarySlow();
  expect(route.prefersAccelerate(false)).toBe(true);

  route.clearAccelerate();
  expect(route.prefersAccelerate(true)).toBe(false);
  route.preferAccelerate();
  expect(route.prefersAccelerate(false)).toBe(true);
  route.clearAccelerate();
  expect(route.prefersAccelerate(true)).toBe(false);
  route.reset();
  expect(route.prefersAccelerate(true)).toBe(true);
  expect(route.prefersAccelerate(false)).toBe(false);
});

it('negotiates only explicit relay migrations and remembers one bounded goaway before listener attachment', () => {
  expect(relayUpgradeHeaders()).toEqual({});
  expect(relayUpgradeHeaders({ goaway: true })).toEqual({ 'x-agent-net-relay-goaway': '1' });
  expect(relayUpgradeHeaders({ goaway: true, handoff: new AbortController().signal })).toEqual({
    'x-agent-net-relay-goaway': '1', 'x-agent-net-relay-handoff': '1',
  });
  const goaway = new RelayGoaway(), seen: number[] = [];
  for (const graceMs of [0, -1, 0.5, '100', 3001, null, undefined]) expect(() => goaway.receive({ type: 'goaway', graceMs })).toThrow('INVALID_CONTROL');
  goaway.receive({ type: 'goaway', graceMs: 600 });
  goaway.listen(ms => seen.push(ms));
  goaway.receive({ type: 'goaway', graceMs: 2000 });
  expect(seen).toEqual([600]);
  expect(() => relayPeerSet({ type: 'hello', relayPeers: [null] })).toThrow('INVALID_CONTROL');
});
