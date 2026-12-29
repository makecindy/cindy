import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8').replace(/\r\n/g, '\n');
}

describe('inactive session list subscriptions', () => {
  it('keeps the home unread mirror active between panes but pauses covered routes', () => {
    for (const [path, enabled] of [
      ['src/session/HomeSurface.tsx', 'screenFocused && !yielding'], ['app/devices/[deviceId].tsx', 'screenFocused'],
    ]) {
      const screen = source(path);
      expect(screen).toContain('const screenFocused = useIsFocused();');
      expect(screen).toContain(`<RemoteSessionStoreSubscriptionGate enabled={${enabled}}>`);
    }
    expect(source('src/session/HomeSurface.tsx')).toContain('<ResidentHomeList focused={screenFocused && active}');
  });

  it('pauses list and row subscriptions while their route is covered', () => {
    const store = source('src/session/remoteSessionStore.ts');
    expect(store).toContain(
      'gate ? gate.subscribe(subscribe, notify) : subscribe(notify)',
    );
    const sessionsHook = store.slice(
      store.indexOf('export function useRemoteSessions'),
      store.indexOf('export function useRemoteSessionLinkTarget'),
    );
    expect(sessionsHook).toContain('usePausableRemoteSessionStoreSnapshot(');
    expect(sessionsHook).toContain("'sessions'");
    expect(sessionsHook).toContain('remoteSessionStore.getVisibleSessions');
    expect(sessionsHook).toContain('remoteSessionStore.subscribeSessionCatalog');
    const previewHook = store.slice(
      store.indexOf('export function useRemoteSessionMessagePreview'),
      store.indexOf('// 本地「最近消息」缓存持久化'),
    );
    expect(previewHook).toContain('usePausableRemoteSessionStoreSnapshot(');
    expect(previewHook).toContain('remoteSessionStore.subscribeSessionMessagePreview(sessionId, cb)');
    const messageVersionHook = store.slice(
      store.indexOf('export function useRemoteMessageVersion'),
      store.indexOf('/** Home-list invalidation'),
    );
    expect(messageVersionHook).toContain('usePausableRemoteSessionStoreSnapshot(');
    expect(messageVersionHook).toContain('remoteSessionStore.getMessageVersion()');
    const storeVersionHook = store.slice(
      store.indexOf('export function useRemoteSessionStoreVersion'),
      store.indexOf('export function useRemoteNewMakerWorktreePreference'),
    );
    expect(storeVersionHook).toContain('usePausableRemoteSessionStoreSnapshot(');
    expect(storeVersionHook).toContain('remoteSessionStore.getStoreVersion');
    const runningHook = store.slice(
      store.indexOf('export function useSessionRunning'),
      store.indexOf('export function useSessionRunStatus'),
    );
    expect(runningHook).toContain('usePausableRemoteSessionStoreSnapshot(');
    expect(runningHook).toContain('() => remoteSessionStore.isSessionRunning(sessionId)');
    expect(runningHook).toContain('remoteSessionStore.subscribeSessionRunning(sessionId, cb)');
  });
});
