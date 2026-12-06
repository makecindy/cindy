import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '@/session/mobileColdStartCache';
import { createSessionResume } from '@/session/mobileSessionResume';
import { accountVaultKey } from '@cindy/auth-client';

// 生产入口为详情聚焦、真实首页聚焦和启动来源判定。依据 P1-4 的两小时窗口与显式导航优先契约。
// 现有 recentTasks/通知测试没有重建进程。最小输入是一条上次会话和一个延迟启动来源。tier: unit。
const owner = accountVaultKey('global', 'example');
const route = { deviceId: 'studio', sessionId: 'task-1' };
const entries = new Map<string, string>();
async function boot(account = owner, relay = 'official') {
  await cache.activateColdStartScope('', '');
  const resume = createSessionResume();
  cache.installColdStartStorage({
    getItem: async k => entries.get(k) ?? null,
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
