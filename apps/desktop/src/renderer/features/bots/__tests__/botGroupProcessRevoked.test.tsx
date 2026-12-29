// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { BotGroupProcess } from '../BotGroupProcess';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/chat/WorkGroupBlock', () => ({
  WorkGroupBlock: ({ childItems }: { childItems: Array<{ renderNode?: () => unknown }> }) => (
    <div data-testid="work-group">{childItems.map((item, i) => <div key={i}>{item.renderNode?.() as never}</div>)}</div>
  ),
  TeammateWorkSegment: () => null,
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('./botStore', () => ({ useBotProfiles: () => [] }));
vi.mock('./companionCloudStore', () => ({ useCompanionCloud: () => ({ selfDeviceId: 'self', actors: [] }) }));

afterEach(() => {
  cleanup();
  revokedDevicesStore.clearAll();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

describe('BotGroupProcess revocation gating', () => {
  it('skips subscribe and invoke while peer is revoked and recovers automatically on restore', async () => {
    vi.useFakeTimers();
    setDataOwnerGeneration('owner', 1);
    const subscribe = vi.fn(async () => ({ ok: true }));
    const unsubscribe = vi.fn(async () => ({ ok: true }));
    const invoke = vi.fn(async () => [
      { clientId: 'src', role: 'user', content: 'Request' },
      { clientId: 'ans', role: 'assistant', content: 'Done', agentMeta: { turnCompleted: true } },
    ]);
    const presenceListeners = new Set<(p: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void>();
    const statusListeners = new Set<(p: { status: string }) => void>();
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          subscribe,
          unsubscribe,
          invoke,
          onRemotePush: () => () => {},
          onPeerLinkReset: () => () => {},
          onResponsivenessChanged: () => () => {},
          onPresenceChanged: (cb: (p: { deviceId: string; online: boolean; remoteControlEnabled: boolean }) => void) => {
            presenceListeners.add(cb);
            return () => { presenceListeners.delete(cb); };
          },
          onStatusChanged: (cb: (p: { status: string }) => void) => {
            statusListeners.add(cb);
            return () => { statusListeners.delete(cb); };
          },
        },
      },
    });

    revokedDevicesStore.markRevoked('peer-mac');
    const view = render(
      <BotGroupProcess
        process={{ groupId: 'g1', executionId: 'revoked-test', sessionId: 'lane', clientId: 'src', deviceId: 'peer-mac' }}
        member={{ botId: 'b1', name: 'Bot', isOwned: true } as never}
      />,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(subscribe).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();

    await act(async () => {
      presenceListeners.forEach(cb => cb({ deviceId: 'peer-mac', online: true, remoteControlEnabled: true }));
      statusListeners.forEach(cb => cb({ status: 'online' }));
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(subscribe).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();

    await act(async () => {
      revokedDevicesStore.clearRevoked('peer-mac');
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalled();
    view.unmount();
  });

  it('reloads a cached settled process after access is restored', async () => {
    vi.useFakeTimers();
    setDataOwnerGeneration('owner', 1);
    const subscribe = vi.fn(async () => ({ ok: true }));
    const unsubscribe = vi.fn(async () => ({ ok: true }));
    const invoke = vi.fn(async () => [
      { clientId: 'src', role: 'user', content: 'Request' },
      { clientId: 'ans', role: 'assistant', content: 'Done', agentMeta: { turnCompleted: true } },
      { clientId: 'next', role: 'assistant', content: 'Next turn' },
    ]);
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          subscribe,
          unsubscribe,
          invoke,
          onRemotePush: () => () => {},
          onPeerLinkReset: () => () => {},
          onResponsivenessChanged: () => () => {},
          onPresenceChanged: () => () => {},
          onStatusChanged: () => () => {},
        },
      },
    });
    const element = (
      <BotGroupProcess
        process={{ groupId: 'g1', executionId: 'cached-test', sessionId: 'lane', clientId: 'src', deviceId: 'peer-mac' }}
        member={{ botId: 'b1', name: 'Bot', isOwned: true } as never}
      />
    );
    const first = render(element);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(invoke).toHaveBeenCalledTimes(1);
    first.unmount();

    const view = render(element);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).not.toContain('chat.teammateProcess.unavailable');

    await act(async () => {
      revokedDevicesStore.markRevoked('peer-mac');
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(view.container.textContent).toContain('chat.teammateProcess.unavailable');

    await act(async () => {
      revokedDevicesStore.clearRevoked('peer-mac');
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(view.container.textContent).not.toContain('chat.teammateProcess.unavailable');
    view.unmount();
  });
});
