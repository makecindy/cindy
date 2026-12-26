import { expect, it } from 'vitest';
import { createSendToSessionCreateBreaker } from '../xdt-helper/sendToSessionCreateBreaker.js';

function fixture() {
  let host = 160;
  let clock = 0;
  let limit: number | null = 80;
  let owner = 'one';
  const active = new Set<string>();
  const breaker = createSendToSessionCreateBreaker({
    now: () => clock, getScopeKey: () => owner, listActiveSessionIds: () => active,
    getHostDailyLimit: () => host,
    getLocalSessionDailyLimit: () => limit,
  });
  const create = (isLocalTarget = true, callerKey = 'session:a', execute = async () => ({ ok: true })) =>
    breaker.run<{ ok: boolean }>({
      callerKey, callerSessionId: callerKey.startsWith('session:') ? callerKey.slice(8) : undefined,
      isLocalTarget, execute, cancelledResult: () => ({ ok: false }),
      rejectedResult: rejection => ({ ok: false, ...rejection }),
    });
  return {
    active, create, breaker,
    setHost(value: number) { host = value; },
    setLimit(value: number | null) { limit = value; },
    setOwner(value: string) { owner = value; },
    setTime(value: number) { clock = value; },
    async fill(n: number, key = 'session:a') {
      for (let i = 0; i < n; i++) {
        expect(await create(true, key)).toEqual({ ok: true });
        clock += 180_000;
      }
    },
  };
}

it('retains history through archive, raise, disable, restore, account switch and rolling expiry', async () => {
  const f = fixture();
  f.active.add('child');
  await f.fill(80);
  f.active.clear();
  expect(await f.create()).toMatchObject({ reason: 'caller_daily_limit', current: 80, message: expect.stringContaining('24 小时') });
  f.setLimit(100);
  await f.fill(20);
  expect(await f.create()).toMatchObject({ reason: 'caller_daily_limit', current: 100 });
  f.setLimit(null);
  await f.fill(60);
  expect(await f.create()).toMatchObject({ reason: 'host_daily_limit', current: 160 });
  expect(f.breaker.snapshot('a').caller?.[2]).toMatchObject({ limit: null, current: 160, remaining: null });
  f.setOwner('two');
  expect(f.breaker.snapshot().host[2]?.remaining).toBe(160);
  f.setOwner('one');
  f.setLimit(80);
  const next = 86_400_000 + 80 * 180_000;
  expect(f.breaker.snapshot('a').caller?.[2]).toMatchObject({ remaining: 0, nextAt: next });
  expect(await f.create()).toMatchObject({ current: 160, retryAfterSeconds: (next - 160 * 180_000) / 1000 });
  f.setTime(next - 1);
  expect(await f.create()).toMatchObject({ retryAfterSeconds: 1 });
  f.setTime(next);
  expect(await f.create()).toEqual({ ok: true });
});

it.each(['session:a', 'plugin:a', 'anonymous'])('keeps default for remote or unscoped %s', async key => {
  const f = fixture();
  f.setLimit(null);
  await f.fill(80, key);
  expect(await f.create(key !== 'session:a', key)).toMatchObject({ reason: 'caller_daily_limit' });
});

it('counts remote creation toward local usage without applying a local override remotely', async () => {
  const f = fixture();
  f.setLimit(1);
  expect(await f.create(false)).toEqual({ ok: true });
  expect(await f.create()).toMatchObject({ reason: 'caller_daily_limit', current: 1, limit: 1 });
  expect(await f.create(false)).toEqual({ ok: true });
  expect(f.breaker.snapshot('a').host[2].remaining).toBe(158);
});

it('reports reservations, failed releases and the first completed slot without inventing a caller', async () => {
  const f = fixture();
  const pending = Promise.withResolvers<{ ok: boolean }>();
  const result = f.create(true, 'session:a', () => pending.promise);
  expect(f.breaker.snapshot().caller).toBeNull();
  expect(f.breaker.snapshot('a').caller?.map(w => w.remaining)).toEqual([11, 29, 79]);
  expect(f.breaker.snapshot().host[0]).toMatchObject({ inFlight: 1, nextAt: null });
  pending.resolve({ ok: false });
  await result;
  expect(f.breaker.snapshot().host.map(w => w.remaining)).toEqual([24, 60, 160]);
  await f.fill(1);
  expect(f.breaker.snapshot('a').caller?.map(w => w.nextAt)).toEqual([600_000, 3_600_000, 86_400_000]);
});

it('shares the host limit across callers and applies both live settings independently', async () => {
  const f = fixture();
  await f.fill(80);
  await f.fill(80, 'session:b');
  const another = () => f.create(true, 'session:c');
  expect(await another()).toMatchObject({ reason: 'host_daily_limit', current: 160 });
  f.setLimit(300);
  expect(await another()).toMatchObject({ reason: 'host_daily_limit', current: 160 });
  f.setLimit(80);
  f.setHost(200);
  expect(await f.create()).toMatchObject({ reason: 'caller_daily_limit', limit: 80 });
  await f.fill(40, 'session:c');
  expect(await another()).toMatchObject({ reason: 'host_daily_limit', current: 200, limit: 200, message: expect.stringContaining('200') });
  f.setHost(120);
  expect(f.breaker.snapshot().host[2]).toMatchObject({ remaining: 0, nextAt: 86_400_000 + 80 * 180_000 });
  f.setHost(160);
  expect(await another()).toMatchObject({ reason: 'host_daily_limit', current: 200, limit: 160 });
  f.setTime(86_400_000 + 40 * 180_000);
  expect(await another()).toEqual({ ok: true });
});

it('keeps reservations across host changes and reports estimates until settlement', async () => {
  const f = fixture();
  const pending = Promise.withResolvers<{ ok: boolean }>();
  const result = f.create(true, 'session:a', () => pending.promise);
  f.setHost(1);
  expect(await f.create(true, 'session:b')).toMatchObject({ reason: 'host_daily_limit', message: expect.stringContaining('在途') });
  f.setHost(2);
  expect(f.breaker.snapshot('a').host[2]).toMatchObject({ remaining: 1, nextAt: null, inFlight: 1 });
  f.setTime(60_000);
  pending.resolve({ ok: true });
  await result;
  expect(f.breaker.recentCallers()).toEqual(['a']);
  expect(f.breaker.snapshot().host[2]).toMatchObject({ remaining: 1, nextAt: 86_460_000, inFlight: 0 });
  f.setTime(86_460_000);
  expect(f.breaker.recentCallers()).toEqual([]);
});

it('keeps unexpired caller history beyond the cleanup threshold', async () => {
  const f = fixture();
  f.setLimit(1);
  f.setHost(600);
  for (let i = 0; i < 513; i++) {
    f.setTime(i * 90_000);
    expect(await f.create(true, 'session:' + i)).toEqual({ ok: true });
  }
  expect(f.breaker.snapshot('0').caller?.[2].remaining).toBe(0);
  expect(await f.create(true, 'session:0')).toMatchObject({ reason: 'caller_daily_limit' });
});
