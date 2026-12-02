// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { activateColdStartScope, getColdStartValue, installColdStartStorage, LAST_SESSION_WINDOW_MS, putColdStartValue } from '@/session/mobileColdStartCache';
import { claimLastSession, resolveResumeSource } from '@/session/mobileSessionResume';
import { useViewedSession } from '@/session/useViewedSession';

const router = vi.hoisted(() => ({ dismissTo: vi.fn() }));
const navigation = vi.hoisted(() => ({ isFocused: () => true }));
vi.mock('expo-router', () => ({
  useFocusEffect: (cb: () => void) => useEffect(cb, [cb]), useRouter: () => router, useNavigation: () => navigation,
}));
vi.mock('react-native', () => ({ AppState: { addEventListener: () => ({ remove() {} }) } }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 依据 P1-4：只有设备目录确认移除才退出自动打开的任务。既有设备列表测试没有覆盖详情导航。
// 最小失败输入为同一设备先返回 stale 空目录，再返回权威空目录。tier: unit，真实详情 Hook。
it('keeps the restored task through offline/stale rosters and dismisses once for a confirmed device removal', async () => {
  setMobileAuthOwner('member');
  const { accountKey } = getMobileAuthOwner();
  const deviceId = 'studio', sessionId = 'task', viewedAt = Date.now();
  installColdStartStorage({ getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, getAllKeys: async () => [] });
  await activateColdStartScope(accountKey, 'official');
  putColdStartValue('route', 'last', { deviceId, sessionId, accountKey, viewedAt }, viewedAt + LAST_SESSION_WINDOW_MS);
  for (const source of ['push', 'share', 'link'] as const) resolveResumeSource(source, false);
  expect(claimLastSession(true)).toEqual({ deviceId, sessionId });
  const readRoster = vi.fn<() => Promise<{ devices: {deviceId: string}[]; stale?: boolean }>>()
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ devices: [], stale: true })
    .mockResolvedValue({ devices: [] });
  function Detail({ status }: { status: string }) {
    useViewedSession(deviceId, sessionId, status, readRoster);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const render = (status: string) => act(async () => { root.render(createElement(Detail, { status })); });
  try {
    await render('online'); await render('offline'); await render('online');
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(getColdStartValue('route', 'last')?.sessionId).toBe(sessionId);
    await render('offline'); await render('online');
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    expect(getColdStartValue('route', 'last')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    await activateColdStartScope('', '');
    setMobileAuthOwner(null);
  }
});
