import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '@/session/mobileColdStartCache';
import { createSessionResume } from '@/session/mobileSessionResume';
import { accountVaultKey } from '@cindy/auth-client';

const owner = accountVaultKey('global', 'example');
const route = { deviceId: 'studio', sessionId: 'task-1' };
const entries = new Map<string, string>();
async function boot(account = owner, relay = 'official', getItem = async (key: string) => entries.get(key) ?? null) {
  await cache.activateColdStartScope('', '');
  const resume = createSessionResume();
  cache.installColdStartStorage({
    getItem,
    setItem: async (k, v) => { entries.set(k, v); },
    removeItem: async k => { entries.delete(k); }, getAllKeys: async () => [...entries.keys()],
  });
  await cache.activateColdStartScope(account, relay);
  return { cache, resume };
}
type Resume = Awaited<ReturnType<typeof boot>>['resume'];
function iconLaunch(resume: Resume) {
  for (const source of ['push', 'link', 'share'] as const) resume.resolveResumeSource(source, false);
  return resume.claimLastSession(true);
}
beforeEach(async () => {
  vi.useFakeTimers(); entries.clear();
  const { cache, resume } = await boot();
  resume.rememberFocusedSession(route.deviceId, route.sessionId);
  await cache.flushColdStartCache();
  await cache.activateColdStartScope('', '');
});
afterEach(async () => { await cache.activateColdStartScope('', ''); vi.useRealTimers(); });

it.each(['task', 'back', 'list'])('remembers the last screen after a temporary startup read failure: %s', async action => {
  await boot();
  cache.putColdStartValue('defaults', 'studio', { codex: null });
  await cache.flushColdStartCache();
  const read = vi.fn(async (key: string) => entries.get(key) ?? null)
    .mockRejectedValueOnce(new Error('temporary read failure'));
  const { resume } = await boot(owner, 'official', read);
  expect(iconLaunch(resume)).toBeNull();
  const latest = { deviceId: 'studio', sessionId: 'task-2' };
  if (action !== 'list') resume.rememberFocusedSession(latest.deviceId, latest.sessionId);
  if (action !== 'task') resume.enterSessionList(action === 'list');
  await cache.flushColdStartCache();
  expect(iconLaunch((await boot()).resume)).toEqual(action === 'task' ? latest : null);
  expect(cache.getColdStartValue('defaults', 'studio')).toEqual({ codex: null });
});

it('leaves the snapshot alone until storage recovers and remembers an explicit return to the list', async () => {
  let readable = false;
  const previous = [...entries];
  const { resume } = await boot(owner, 'official', async key => {
    if (!readable) throw new Error('storage unavailable');
    return entries.get(key) ?? null;
  });
  resume.rememberFocusedSession('studio', 'task-2');
  await cache.flushColdStartCache();
  expect([...entries]).toEqual(previous);
  resume.enterSessionList();
  await cache.flushColdStartCache();
  expect([...entries]).toEqual(previous);
  readable = true;
  await cache.flushColdStartCache();
  expect(iconLaunch((await boot()).resume)).toBeNull();
});

it('waits for all cold inputs, restores once, and clears on an explicit return to the home list', async () => {
  const { cache, resume } = await boot();
  resume.enterSessionList();
  resume.resolveResumeSource('push', false);
  resume.resolveResumeSource('link', false);
  expect(resume.claimLastSession(true)).toBeNull();
  resume.resolveResumeSource('share', false);
  expect(resume.claimLastSession(true)).toEqual(route);
  expect(resume.claimLastSession(true)).toBeNull();
  resume.confirmRestoredSession(route.deviceId, route.sessionId);
  resume.enterSessionList();
  await cache.flushColdStartCache();
  expect(iconLaunch((await boot()).resume)).toBeNull();
});
it.each(['push', 'link', 'share'] as const)('gives a late explicit %s entry priority over the stored route', async source => {
  const { resume } = await boot();
  for (const other of ['push', 'link', 'share'] as const) if (other !== source) resume.resolveResumeSource(other, false);
  expect(resume.claimLastSession(true)).toBeNull();
  resume.resolveResumeSource(source, true);
  expect(resume.claimLastSession(true)).toBeNull();
});
it('keeps any explicit initial screen and subsequent home visits in place', async () => {
  const { resume } = await boot();
  expect(resume.claimLastSession(false)).toBeNull();
  expect(iconLaunch(resume)).toBeNull();
});
it('skips another realm or relay, retains across 2 hours, and discards the record at the 24-hour boundary', async () => {
  expect(iconLaunch((await boot(accountVaultKey('cn', 'example'))).resume)).toBeNull();
  expect(iconLaunch((await boot(owner, 'another-relay')).resume)).toBeNull();
  const baseTime = Date.now();
  vi.setSystemTime(baseTime + 2 * 60 * 60_000);
  expect(iconLaunch((await boot()).resume)).toEqual(route);
  vi.setSystemTime(baseTime + cache.LAST_SESSION_WINDOW_MS);
  const { cache: expiredCache, resume } = await boot();
  expect(iconLaunch(resume)).toBeNull();
  await expiredCache.flushColdStartCache();
  expect(entries.size).toBe(0);
});
it('a confirmed missing target silently returns once and cannot reopen after a second launch', async () => {
  const { cache, resume } = await boot();
  expect(iconLaunch(resume)).toEqual(route);
  expect(resume.discardMissingSession('another-device', route.sessionId)).toBe(false);
  expect(resume.discardMissingSession(route.deviceId, route.sessionId)).toBe(true);
  expect(resume.discardMissingSession(route.deviceId, route.sessionId)).toBe(false);
  await cache.flushColdStartCache();
  expect(iconLaunch((await boot()).resume)).toBeNull();
});
