// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  selfDeviceId: 'device-self' as string | null,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthDeviceId: () => mocks.selfDeviceId,
}));
vi.mock('@/hooks/useComposerDraftPresence', () => ({ useComposerDraftPresence: () => false }));
vi.mock('@/hooks/useSessionPausedQueue', () => ({ useSessionPausedQueue: () => false }));

import { sharedTaskHostPeer, type ProviderShareReceived } from '@cindy/device-link';
import { ANTIGRAVITY_MARK_DATA_URL, GOOGLE_GEMINI_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { VendorIcon } from '@/components/sidebar/VendorIcon';
import { isSilhouetteIcon, rememberPluginIconSilhouetteForTests } from '@/components/icons/pluginIconSilhouette';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SessionStatusIcon } from '@/features/cc-agent/sidebar/SessionStatusIcon';
import { resetProviderShareStoreForTests } from '@/features/provider-share/providerShareStore';
import {
  DEVICE_PLUGIN_ENGINES_REREAD_MS,
  evictRemotePluginEngines,
  hasRemotePluginEngineInterest,
  markRemotePluginEnginesStale,
  notifyRemotePluginEnginesChanged,
  prefetchRemotePluginEngines,
  revalidateRemotePluginEngines,
  resetPluginEnginesStoreForTests,
  useDevicesPluginEngines,
  usePluginEngineIdentity,
  usePluginEngines,
} from '@/hooks/usePluginEngines';
import type { Session } from '@/lib/ccAgent.types';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, modelCatalogKey } from '../../shared/controlledModelCatalog';
import { PLUGIN_ENGINES_INVOKE, type PluginEngineView } from '../../shared/pluginEngines';

afterEach(() => {
  cleanup();
  mocks.selfDeviceId = 'device-self';
  vi.unstubAllGlobals();
  resetPluginEnginesStoreForTests();
  resetProviderShareStoreForTests();
});

const pixels = (alpha: number[]) => alpha.flatMap((value) => [77, 107, 254, value]);

describe('plugin engine identity icon', () => {
  it('keeps a legacy engine’s Harness mark separate from its provider mark', async () => {
    const legacy = remoteEngine('legacy:cli', 'Antigravity');
    vi.stubGlobal('electronAPI', { maker: {
      listPluginEngines: async () => [legacy], onPluginEnginesChanged: () => () => {},
    } });
    function Identity() {
      const identity = usePluginEngineIdentity(legacy.providerId);
      return <span data-harness-icon={identity.iconDataUrl} data-provider-icon={identity.providerIconDataUrl}>
        {identity.name} / {identity.providerName}
      </span>;
    }
    const { findByText } = render(<Identity />);
    const label = await findByText('Antigravity / Google Gemini');
    expect(label.getAttribute('data-harness-icon')).toBe(ANTIGRAVITY_MARK_DATA_URL);
    expect(label.getAttribute('data-provider-icon')).toBe(GOOGLE_GEMINI_MARK_DATA_URL);
  });

  it('does not expose a previous owner’s delayed local engine details', async () => {
    const initial = getDataOwnerGeneration();
    const modelId = 'gemini-4-neon';
    const engine = remoteEngine('agy-acp:agy', 'Antigravity');
    let resolveOld!: (list: PluginEngineView[]) => void;
    const list = vi.fn()
      .mockReturnValueOnce(new Promise<PluginEngineView[]>(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce([engine]);
    vi.stubGlobal('electronAPI', { maker: {
      listPluginEngines: list, onPluginEnginesChanged: () => () => {},
    } });
    function Detail() {
      const value = usePluginEngines()[0];
      return <span>{value?.reportedModelDetails?.[0]?.contextWindow ?? value?.name ?? '-'}</span>;
    }
    try {
      setDataOwnerGeneration('owner-old');
      const { container } = render(<Detail />);
      await act(async () => setDataOwnerGeneration('owner-new'));
      await act(async () => resolveOld([{ ...engine, reportedModelDetails: [{ modelId, contextWindow: 524_288 }] }]));
      expect(container.textContent).toBe('Google Gemini');
    } finally {
      cleanup();
      setDataOwnerGeneration(initial.dataOwnerId, initial.generation);
    }
  });

  it('uses a shape on a clear background as a silhouette, never an opaque or rounded-square icon', () => {
    expect(isSilhouetteIcon(pixels([0, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 0, 0]))).toBe(true);
    expect(isSilhouetteIcon(pixels(Array(16).fill(255)))).toBe(false);
    expect(isSilhouetteIcon(pixels([0, 255, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 255, 255, 0]))).toBe(false);
    expect(isSilhouetteIcon(pixels(Array(16).fill(0)))).toBe(false);
  });

  it('renders a grey silhouette when idle and keeps its own colours while running and breathing', () => {
    const whale = 'data:image/png;base64,whale';
    rememberPluginIconSilhouetteForTests(whale, true);
    const idle = render(<VendorIcon vendor="acp" iconDataUrl={whale} />).container;
    const mark = idle.querySelector<HTMLElement>('[data-plugin-icon="silhouette"]')!;
    expect(mark.style.backgroundColor).toBe('currentcolor');
    expect(mark.style.maskImage).toContain(whale);
    expect(idle.querySelector('img')).toBeNull();
    expect(idle.firstElementChild!.className).toContain('text-[hsl(var(--sidebar-muted))]');

    const running = render(<VendorIcon vendor="acp" iconDataUrl={whale} running />).container;
    const runningImg = running.querySelector<HTMLImageElement>('img[data-plugin-icon="original"]')!;
    expect(runningImg.getAttribute('src')).toBe(whale);
    expect(runningImg.className).not.toContain('grayscale');
    expect(running.querySelector('[data-plugin-icon="silhouette"]')).toBeNull();
    expect(running.firstElementChild!.className).toContain('session-status-breathing');
  });

  it('shows an opaque or unmeasured icon in greyscale when idle, and in its own colours while running', () => {
    const tile = 'data:image/png;base64,tile';
    rememberPluginIconSilhouetteForTests(tile, false);
    for (const url of [tile, 'data:image/png;base64,unmeasured']) {
      const idleImage = render(<VendorIcon vendor="acp" iconDataUrl={url} />).container.querySelector('img')!;
      expect(idleImage.getAttribute('data-plugin-icon')).toBe('greyscale');
      expect(idleImage.className).toContain('grayscale');
      cleanup();

      const running = render(<VendorIcon vendor="acp" iconDataUrl={url} running />).container;
      const runningImage = running.querySelector<HTMLImageElement>('img[data-plugin-icon="original"]')!;
      expect(runningImage.getAttribute('src')).toBe(url);
      expect(runningImage.className).not.toContain('grayscale');
      expect(running.firstElementChild!.className).toContain('session-status-breathing');
      cleanup();
    }
  });

  it('keeps Thinking Orange on the generic fallback puzzle while running without a plugin icon', () => {
    const running = render(<VendorIcon vendor="acp" running />).container;
    expect(running.querySelector('svg')).not.toBeNull();
    expect(running.firstElementChild!.className).toContain('text-[var(--warning-accent)]');
    expect(running.firstElementChild!.className).toContain('session-status-breathing');
  });
});

function remoteEngine(key: string, name: string, iconDataUrl?: string): PluginEngineView {
  return {
    key,
    providerId: `acp-plugin:${key}`,
    ghostId: key.split(':')[0]!,
    harnessId: key.split(':')[1]!,
    name,
    ...(iconDataUrl ? { iconDataUrl } : {}),
    availability: { state: 'available' },
    models: [],
    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    defaultPermissionMode: 'ask',
  };
}

function acpSession(overrides: Partial<Session>): Session {
  return {
    id: 's1',
    agentKind: 'acp',
    providerId: 'acp-plugin:dsh-plugin:dsh',
    status: 'active',
    ...overrides,
  } as Session;
}

describe('remote plugin engine icons in sidebar SessionStatusIcon', () => {
  it('limits a refused share to its task host and ignores a late refusal after an account change', async () => {
    const before = getDataOwnerGeneration();
    const engine = remoteEngine('dsh:dsh', 'Shared');
    const share = 'share:team';
    const first = modelCatalogKey(share, 'host-a')!;
    const second = modelCatalogKey(share, 'host-b')!;
    const peer = modelCatalogKey('device-c', 'host-a')!;
    const invoke = vi.fn().mockResolvedValue([engine]);
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    const denial = new Error('[REMOTE_AGENT_SHARE_REMOVED] removed');
    setDataOwnerGeneration('first');
    try {
      const { result, rerender } = renderHook(() => useDevicesPluginEngines([first, second, peer, share]));
      await act(async () => { result.current.read(); });
      invoke.mockRejectedValue(denial);
      await act(async () => { await revalidateRemotePluginEngines(first); });
      expect(result.current.catalogues.get(first)).toEqual([]);
      expect(result.current.catalogues.get(second)).toEqual([engine]);
      await act(async () => { await revalidateRemotePluginEngines(peer); });
      await act(async () => { await revalidateRemotePluginEngines(share); });
      expect(result.current.catalogues.get(peer)).toEqual([engine]);
      expect(result.current.catalogues.get(share)).toEqual([engine]);
      let rejectRead!: (error: Error) => void;
      invoke.mockReturnValueOnce(new Promise((_, reject) => { rejectRead = reject; }));
      const pending = revalidateRemotePluginEngines(second);
      await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('host-b', CONTROLLED_MODEL_CATALOG_CHANNEL, expect.anything()));
      setDataOwnerGeneration('second');
      rerender();
      invoke.mockResolvedValue([engine]);
      await act(async () => { await revalidateRemotePluginEngines(second); });
      await act(async () => { rejectRead(denial); expect(await pending).toEqual({ kind: 'superseded' }); });
      expect(result.current.catalogues.get(second)).toEqual([engine]);
      expect(result.current.catalogues.get(first)).toBeNull();
    } finally {
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });

  it('shares one remote catalogue read across multiple sidebar rows and switches from puzzle to plugin icon', async () => {
    const before = getDataOwnerGeneration();
    const icon = 'data:image/png;base64,remote-whale';
    const invoke = vi.fn(async () => [remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', icon)]);
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    setDataOwnerGeneration('acct-1');
    try {
      const view = render(
        <>
          <SessionStatusIcon
            session={acpSession({ id: 's1', deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'connected' })}
            isRunning
            isAttached={false}
            hasAttentionNotification={false}
            isActive={false}
          />
          <SessionStatusIcon
            session={acpSession({ id: 's2', deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'connected' })}
            isRunning
            isAttached={false}
            hasAttentionNotification={false}
            isActive={false}
          />
        </>,
      );

      await waitFor(() => {
        const imgs = view.container.querySelectorAll<HTMLImageElement>('img[data-plugin-icon="original"]');
        expect(imgs).toHaveLength(2);
        expect(imgs[0].getAttribute('src')).toBe(icon);
        expect(imgs[1].getAttribute('src')).toBe(icon);
      });
      expect(invoke.mock.calls).toEqual([['device-a', PLUGIN_ENGINES_INVOKE.LIST, []]]);
      expect(view.getAllByTitle('DeepSeek Harness')).toHaveLength(2);
    } finally {
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });

  it('uses the loaded plugin catalogue for task rows without demanding remote refreshes', async () => {
    const before = getDataOwnerGeneration();
    const deviceId = 'share:task-list';
    const invoke = vi.fn(async () => [remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness')]);
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    setDataOwnerGeneration('acct-1');
    function TaskEngine() {
      const { catalogues } = useDevicesPluginEngines([deviceId], 'observe');
      return <span>{catalogues.get(deviceId)?.[0]?.name ?? 'Unknown engine'}</span>;
    }
    try {
      const view = render(<TaskEngine />);
      expect(view.getByText('Unknown engine')).toBeTruthy();
      await act(() => prefetchRemotePluginEngines(deviceId));
      expect(view.getByText('DeepSeek Harness')).toBeTruthy();
      expect(hasRemotePluginEngineInterest(deviceId)).toBe(false);
      act(() => notifyRemotePluginEnginesChanged(deviceId));
      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });

  it('skips remote reads while disconnected and loads once the computer connects or reconnects', async () => {
    const before = getDataOwnerGeneration();
    const icon = 'data:image/png;base64,reconnected-icon';
    const invoke = vi.fn(async () => [remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', icon)]);
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    setDataOwnerGeneration('acct-1');
    try {
      const view = render(
        <SessionStatusIcon
          session={acpSession({ deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'disconnected' })}
          isRunning
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      expect(invoke).not.toHaveBeenCalled();
      expect(view.container.querySelector('svg')).not.toBeNull();

      view.rerender(
        <SessionStatusIcon
          session={acpSession({ deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'connected' })}
          isRunning
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      await waitFor(() => {
        expect(view.container.querySelector('img[data-plugin-icon="original"]')?.getAttribute('src')).toBe(icon);
      });
      expect(invoke).toHaveBeenCalledTimes(1);

      const updatedIcon = 'data:image/png;base64,refreshed-icon';
      invoke.mockResolvedValueOnce([remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', updatedIcon)]);
      markRemotePluginEnginesStale('device-a');
      expect(view.container.querySelector('img[data-plugin-icon="original"]')?.getAttribute('src')).toBe(icon);
      await act(async () => {
        await prefetchRemotePluginEngines('device-a');
      });
      expect(view.container.querySelector('img[data-plugin-icon="original"]')?.getAttribute('src')).toBe(updatedIcon);
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });

  it('reuses a loaded catalogue across missing providers without re-reading, recovers after transient failure cooldown, and clears on eviction', async () => {
    const before = getDataOwnerGeneration();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    let resolveInFlight!: (value: PluginEngineView[]) => void;
    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_BACKPRESSURE] busy'))
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise<PluginEngineView[]>((resolve) => { resolveInFlight = resolve; }));
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    setDataOwnerGeneration('acct-1');
    try {
      const failed = render(
        <SessionStatusIcon
          session={acpSession({ id: 's-fail', deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'connected' })}
          isRunning={false}
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      failed.unmount();

      now.mockReturnValue(1_000_000 + DEVICE_PLUGIN_ENGINES_REREAD_MS - 1);
      const duringCooldown = render(
        <SessionStatusIcon
          session={acpSession({ id: 's-cool', deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'connected' })}
          isRunning={false}
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      expect(invoke).toHaveBeenCalledTimes(1);
      duringCooldown.unmount();

      now.mockReturnValue(1_000_000 + DEVICE_PLUGIN_ENGINES_REREAD_MS + 1);
      const recovered = render(
        <SessionStatusIcon
          session={acpSession({ id: 's1', deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'connected' })}
          isRunning={false}
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
      recovered.unmount();

      const otherMissing = render(
        <SessionStatusIcon
          session={acpSession({
            id: 's2',
            providerId: 'acp-plugin:removed-plugin:other',
            deviceLinkDeviceId: 'device-a',
            deviceLinkConnectionStatus: 'connected',
          })}
          isRunning={false}
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      expect(invoke).toHaveBeenCalledTimes(2);
      otherMissing.unmount();

      markRemotePluginEnginesStale('device-a');
      const inflight = prefetchRemotePluginEngines('device-a');
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
      evictRemotePluginEngines('device-a');
      resolveInFlight([remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', 'data:image/png;base64,late')]);
      await inflight;

      const third = render(
        <SessionStatusIcon
          session={acpSession({ id: 's3', deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'disconnected' })}
          isRunning={false}
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      expect(third.container.querySelector('img')).toBeNull();
      third.unmount();

      let resolveFirstRead!: (value: PluginEngineView[]) => void;
      const freshIcon = 'data:image/png;base64,after-push';
      invoke.mockImplementationOnce(() => new Promise<PluginEngineView[]>((resolve) => {
        resolveFirstRead = resolve;
      }));
      invoke.mockImplementationOnce(async () => [remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', freshIcon)]);
      const trailingView = render(
        <SessionStatusIcon
          session={acpSession({ id: 's4', deviceLinkDeviceId: 'device-a', deviceLinkConnectionStatus: 'connected' })}
          isRunning={false}
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
      markRemotePluginEnginesStale('device-a');
      void prefetchRemotePluginEngines('device-a');
      resolveFirstRead([]);
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(5), { timeout: 2_000 });
      await waitFor(() => {
        expect(trailingView.container.querySelector('img')?.getAttribute('src')).toBe(freshIcon);
      });
    } finally {
      now.mockRestore();
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });

  it('uses the local engine list when a remote task runs its plugin engine on this computer, and stays fail-closed for shared tasks', async () => {
    const before = getDataOwnerGeneration();
    const localIcon = 'data:image/png;base64,local-engine-icon';
    const invoke = vi.fn(async () => []);
    const listPluginEngines = vi.fn(async () => [remoteEngine('dsh-plugin:dsh', 'Local DSH', localIcon)]);
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke },
      maker: { listPluginEngines, onPluginEnginesChanged: () => () => {} },
    });
    setDataOwnerGeneration('acct-1');
    try {
      const ownEngine = render(
        <SessionStatusIcon
          session={acpSession({
            deviceLinkDeviceId: 'device-a',
            deviceLinkConnectionStatus: 'connected',
            agentDeviceId: 'device-self',
          })}
          isRunning
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      await waitFor(() => {
        expect(ownEngine.container.querySelector('img[data-plugin-icon="original"]')?.getAttribute('src')).toBe(localIcon);
      });
      expect(invoke).not.toHaveBeenCalled();
      ownEngine.unmount();

      const shared = render(
        <SessionStatusIcon
          session={acpSession({
            id: 's-shared',
            deviceLinkDeviceId: sharedTaskHostPeer('share-1', 'host-device-1'),
            deviceLinkConnectionStatus: 'connected',
            agentDeviceId: 'share:share-1',
          })}
          isRunning
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );
      expect(invoke).not.toHaveBeenCalled();
      expect(shared.container.querySelector('img')).toBeNull();
      expect(shared.container.querySelector('svg')).not.toBeNull();
    } finally {
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });

  it('loads and shares a single catalogue read for shared plugin harness tasks, skipping offline or paused shares', async () => {
    const before = getDataOwnerGeneration();
    const sharedIcon = 'data:image/png;base64,shared-whale';
    const invoke = vi.fn(async () => [remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', sharedIcon)]);
    const listPluginEngines = vi.fn(async () => []);
    let onReceivedChanged: ((list: ProviderShareReceived[]) => void) | undefined;
    const baseShare: ProviderShareReceived = {
      shareId: 'share-1',
      memberId: 'member-1',
      providerId: 'acp-plugin:dsh-plugin:dsh',
      providerLabel: 'DeepSeek Harness',
      hostDeviceId: 'host-1',
      deviceName: 'Shared',
      owner: {
        displayName: 'Magi',
        avatarUrl: null,
        region: 'cn',
      },
      status: 'active',
      hostOnline: false,
      hostCapable: true,
    };
    let currentReceived: ProviderShareReceived[] = [baseShare];
    const command = vi.fn(async (req: { action: string }) => {
      if (req.action === 'received') return currentReceived;
      throw new Error('unsupported');
    });
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke, onRemotePush: () => () => {} },
      maker: { listPluginEngines, onPluginEnginesChanged: () => () => {} },
      providerShare: {
        command,
        onReceivedChanged: (cb: (list: ProviderShareReceived[]) => void) => {
          onReceivedChanged = cb;
          return () => {};
        },
      },
    });
    setDataOwnerGeneration('acct-1');
    try {
      const view = render(
        <>
          <SessionStatusIcon
            session={acpSession({ id: 's-share-1', agentDeviceId: 'share:share-1' })}
            isRunning
            isAttached={false}
            hasAttentionNotification={false}
            isActive={false}
          />
          <SessionStatusIcon
            session={acpSession({ id: 's-share-2', agentDeviceId: 'share:share-1' })}
            isRunning
            isAttached={false}
            hasAttentionNotification={false}
            isActive={false}
          />
        </>,
      );

      await waitFor(() => expect(command).toHaveBeenCalled());
      expect(invoke).not.toHaveBeenCalled();
      expect(listPluginEngines).not.toHaveBeenCalled();
      expect(view.container.querySelector('img')).toBeNull();

      currentReceived = [{ ...baseShare, hostOnline: true }];
      act(() => {
        onReceivedChanged?.(currentReceived);
      });

      await waitFor(() => {
        const imgs = view.container.querySelectorAll<HTMLImageElement>('img[data-plugin-icon="original"]');
        expect(imgs).toHaveLength(2);
        expect(imgs[0].getAttribute('src')).toBe(sharedIcon);
        expect(imgs[1].getAttribute('src')).toBe(sharedIcon);
      });
      expect(invoke.mock.calls).toEqual([['share:share-1', PLUGIN_ENGINES_INVOKE.LIST, []]]);
      expect(listPluginEngines).not.toHaveBeenCalled();
      expect(view.getAllByTitle('DeepSeek Harness')).toHaveLength(2);

      currentReceived = [{ ...baseShare, hostOnline: false }];
      await act(async () => {
        onReceivedChanged?.(currentReceived);
        await Promise.resolve();
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(view.container.querySelectorAll('img[data-plugin-icon="original"]')).toHaveLength(2);

      const refreshedIcon = 'data:image/png;base64,shared-whale-v2';
      invoke.mockResolvedValueOnce([remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', refreshedIcon)]);
      currentReceived = [{ ...baseShare, hostOnline: true }];
      await act(async () => {
        onReceivedChanged?.(currentReceived);
        await Promise.resolve();
      });
      await waitFor(() => {
        const imgs = view.container.querySelectorAll<HTMLImageElement>('img[data-plugin-icon="original"]');
        expect(imgs).toHaveLength(2);
        expect(imgs[0].getAttribute('src')).toBe(refreshedIcon);
        expect(imgs[1].getAttribute('src')).toBe(refreshedIcon);
      });
      expect(invoke).toHaveBeenCalledTimes(2);

      currentReceived = [{ ...baseShare, status: 'paused', hostOnline: true }];
      await act(async () => {
        onReceivedChanged?.(currentReceived);
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(view.container.querySelector('img')).toBeNull();
      });
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });

  it('routes shared plugin harness icon lookup through the controlled host when this computer did not receive that share', async () => {
    const before = getDataOwnerGeneration();
    const routedIcon = 'data:image/png;base64,routed-shared-whale';
    const invoke = vi.fn(async () => [remoteEngine('dsh-plugin:dsh', 'DeepSeek Harness', routedIcon)]);
    const command = vi.fn(async (req: { action: string }) => {
      if (req.action === 'received') return [];
      throw new Error('unsupported');
    });
    vi.stubGlobal('electronAPI', {
      deviceLink: { invoke, onRemotePush: () => () => {} },
      providerShare: {
        command,
        onReceivedChanged: () => () => {},
      },
    });
    setDataOwnerGeneration('acct-1');
    try {
      const view = render(
        <SessionStatusIcon
          session={acpSession({
            id: 's-routed-share',
            deviceLinkDeviceId: 'device-b',
            deviceLinkConnectionStatus: 'disconnected',
            agentDeviceId: 'share:only-on-b',
          })}
          isRunning
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );

      await waitFor(() => expect(command).toHaveBeenCalled());
      expect(invoke).not.toHaveBeenCalled();

      view.rerender(
        <SessionStatusIcon
          session={acpSession({
            id: 's-routed-share',
            deviceLinkDeviceId: 'device-b',
            deviceLinkConnectionStatus: 'connected',
            agentDeviceId: 'share:only-on-b',
          })}
          isRunning
          isAttached={false}
          hasAttentionNotification={false}
          isActive={false}
        />,
      );

      await waitFor(() => {
        expect(view.container.querySelector('img[data-plugin-icon="original"]')?.getAttribute('src')).toBe(routedIcon);
      });
      expect(invoke.mock.calls).toEqual([
        [
          'device-b',
          CONTROLLED_MODEL_CATALOG_CHANNEL,
          [{ op: 'read', agentDeviceId: 'share:only-on-b', channel: PLUGIN_ENGINES_INVOKE.LIST, args: [] }],
        ],
      ]);
    } finally {
      setDataOwnerGeneration(before.dataOwnerId, before.generation);
    }
  });
});
