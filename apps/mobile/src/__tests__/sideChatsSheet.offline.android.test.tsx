// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { SideChatsSheet, verifiedOfflineSideChatsDeviceId as admit } from '../session/SideChatsSheet';
import { captureSideChatsCacheScope, getCachedSideChats, putCachedSideChats } from '../session/sideChatsCache';
import type { RemoteSession } from '../session/types';

const labels = vi.hoisted(() => ({ t: (key: string) => key }));
const Panel = vi.hoisted(() => ({ children }: { children?: React.ReactNode }) => <div>{children}</div>);
vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  Platform: { OS: 'android' },
  Pressable: ({ children, testID, disabled, onPress, accessibilityLabel }: {
    children?: React.ReactNode; testID?: string; disabled?: boolean; onPress?(): void; accessibilityLabel?: string;
  }) => <button type="button" data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{children}</button>,
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: Panel,
  useWindowDimensions: () => ({ height: 800 }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => labels }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('lucide-react-native', () => ({ X: () => null }));
vi.mock('@/components/AppText', () => ({ Text: Panel }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: ({ message }: { message: string }) => <div>{message}</div> }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { testID?: string; disabled?: boolean; onPress?(): void; label: string } }) =>
    <button type="button" data-testid={action.testID} disabled={action.disabled} onClick={action.onPress}>{action.label}</button>,
}));
vi.mock('@/theme', () => ({
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
}));
vi.mock('../session/SheetModal', () => ({ SheetModal: ({ visible, children }: { visible: boolean; children?: React.ReactNode }) => visible ? <div>{children}</div> : null }));
vi.mock('../session/SheetSurface', () => ({ SheetSurface: Panel }));
vi.mock('../session/SessionDetailsNative', () => ({ SessionDetailsNative: Panel, SessionDetailsNativeActions: () => null }));
vi.mock('../session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessions: () => [] },
}));

const main = { id: 'main', status: 'active' } as const;
const child = { id: 'child', source: 'side-chat', parentSessionId: main.id, status: 'active' } as const;

describe('offline side chat picker', () => {
  it('admits only an exact paired task device in the complete directory', () => {
    const directory: NonNullable<Parameters<typeof admit>[2]> = { authoritative: true, complete: true, devices: [{ deviceId: 'device-a', name: 'Fixture', online: false }] };
    expect(admit('device-a', 'device-a', directory, false)).toBe('device-a');
    expect(admit('device-a', 'device-a', directory, true)).toBeUndefined();
    expect(admit('device-a', undefined, directory, false)).toBeUndefined();
    expect(admit('alias', 'device-a', directory, false)).toBeUndefined();
    expect(admit('device-a', 'device-a', { ...directory, complete: false }, false)).toBeUndefined();
    expect(admit('device-a', 'device-a', { ...directory, devices: [] }, false)).toBeUndefined();
    expect(admit('device-a', 'device-a', { ...directory, authoritative: false }, false)).toBeUndefined();
  });

  it('retains scoped cached follow-ups offline without acknowledging pending drafts as delivered', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const owner = getMobileAuthOwner();
    setMobileAuthOwner('side-sheet-offline', 'global');
    const session = { ...main, canonicalDeviceId: 'device-a', deviceLinkDeviceId: 'device-a' } as RemoteSession;
    const confirmed = { ...child, title: 'Confirmed host row' };
    const confirmedOnly = { ...child, id: 'confirmed-only' };
    const discarded = { ...child, id: 'discarded', pendingLocalCreation: true };
    const localDraft = { ...child, id: 'draft', pendingLocalCreation: true };
    putCachedSideChats(captureSideChatsCacheScope(), 'device-a', main.id, {
      rows: [confirmed, confirmedOnly, discarded] as unknown as RemoteSession[],
      confirmedHostIds: [confirmed.id, confirmedOnly.id],
    });
    const readPending = vi.fn(async (): Promise<RemoteSession[]> => [
      { ...confirmed, pendingLocalCreation: true }, localDraft,
    ] as unknown as RemoteSession[]);
    const maker = { listSideChats: vi.fn(async () => []), getSession: vi.fn() };
    const closeSideChat = vi.fn(async () => 'closed' as const);
    const host = document.createElement('div'), root = createRoot(host);
    const render = (remoteAvailable: boolean, target = session, revoked = false, visible = true) => act(async () => root.render(
      <SideChatsSheet visible={visible} session={target} maker={maker} remoteAvailable={remoteAvailable}
        offlineCacheDeviceId={!revoked && target.deviceLinkDeviceId === 'device-a' ? 'device-a' : undefined}
        readPending={readPending} onClose={() => {}} onSelect={() => {}} onCreate={async () => null} onCloseSideChat={closeSideChat} />,
    ));
    try {
      await render(false);
      expect(host.textContent).toContain('session.sideChat.loadFailed');
      expect(host.querySelectorAll('[data-testid="session.sideChat.open.child"]')).toHaveLength(1);
      expect(host.querySelector('[data-testid="session.sideChat.open.confirmed-only"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.draft"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.discarded"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.close.confirmed-only"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.close.draft"]')).not.toBeNull();
      expect(readPending).toHaveBeenLastCalledWith(session, new Set());
      expect(maker.listSideChats).not.toHaveBeenCalled();
      expect(maker.getSession).not.toHaveBeenCalled();
      readPending.mockResolvedValue([]);
      await render(false, session, true);
      expect(host.querySelector('[data-testid="session.sideChat.open.confirmed-only"]')).toBeNull();
      await render(false, { ...session, canonicalDeviceId: 'device-b', deviceLinkDeviceId: 'device-b' });
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).toBeNull();
      await render(false);
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).not.toBeNull();
      await render(false, session, false, false);
      putCachedSideChats(captureSideChatsCacheScope(), 'device-a', main.id, { confirmedHostIds: [], count: 0 });
      await render(false);
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).toBeNull();
      await render(true);
      expect(maker.listSideChats).toHaveBeenCalledTimes(1);
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).toBeNull();
      expect(getCachedSideChats('device-a', main.id)?.rows).toEqual([]);
    } finally {
      act(() => root.unmount());
      setMobileAuthOwner(owner.accountId, 'global');
    }
  });

});
