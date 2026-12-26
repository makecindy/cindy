import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareDirectReceiptRoute as Route } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createShareDirectLeaseClock } from './providerShareDirectLeaseClockCore.js';

function fixture() {
  const time = { wall: 1_800_000_000_000, mono: 5_000 };
  const clock = createShareDirectLeaseClock({ wall: () => time.wall, mono: () => time.mono });
  const route = (generation: string, expiresAt = time.wall + 60_000): Route => ({
    ownerScope: 'global:owner', ownerDeviceId: 'host', shareId: 's1', memberId: 'm1', guestDeviceId: 'guest', sessionId: 'task',
    executorDeviceId: 'member-pc', executorProviderId: 'local', agentKind: 'codex', providerId: 'openai', memberKey: 'device:m',
    model: 'gpt', generation, expiresAt, memberJoinedAt: '2026-12-01T00:00:00.000Z',
  });
  return { time, clock, route };
}

test('a direct lease ends at the earlier of its wall and monotonic deadlines, so neither clock moving back revives it', () => {
  const { time, clock, route } = fixture();
  const saved = route('g1');
  assert.equal(clock.alive(saved), true);
  time.mono += 60_001;
  time.wall -= 3_600_000;
  assert.equal(clock.alive(saved), false);

  const other = route('g2');
  assert.equal(clock.alive(other), true);
  time.wall += 3_600_000 + 60_001;
  assert.equal(clock.alive(other), false);
});

test('seeing the same generation again, or a repeated renewal reply for it, never extends its deadline', () => {
  const { time, clock, route } = fixture();
  const previous = route('g0');
  const issued = clock.issue(previous, { generation: 'g1', leaseDurationMs: 60_000 });
  assert.equal(issued, time.wall + 60_000);
  time.mono += 30_000;
  time.wall += 30_000;
  assert.equal(clock.issue(previous, { generation: 'g1', leaseDurationMs: 600_000 }), issued);
  const renewed = { ...route('g1'), expiresAt: time.wall + 600_000 };
  time.mono += 30_001;
  assert.equal(clock.alive(renewed), false);
  assert.throws(() => clock.issue(previous, { generation: 'g1', leaseDurationMs: 600_000 }), /already expired/);
  assert.ok(clock.issue(previous, { generation: 'g2', leaseDurationMs: 60_000 }) > time.wall);
  assert.throws(() => clock.issue(previous, { generation: 'g3', leaseDurationMs: 0 }), /Invalid direct lease reply/);
});

test('after a restart the remaining wall time is pinned once, and a later wall rollback does not stretch it', () => {
  const { time, clock, route } = fixture();
  const restored = route('g1', time.wall + 10_000);
  assert.equal(clock.alive(restored), true);
  time.wall -= 86_400_000;
  time.mono += 10_001;
  assert.equal(clock.alive(restored), false);
  assert.equal(clock.alive({ ...restored, expiresAt: Number.NaN }), false);
});
