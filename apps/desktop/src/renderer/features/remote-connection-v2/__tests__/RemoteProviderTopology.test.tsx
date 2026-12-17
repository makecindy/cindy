// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  const { default: zh } = await import('../../../i18n/locales/zh-CN/common.json');
  function lookup(path: string): string {
    const parts = path.split('.');
    let cur: unknown = zh;
    for (const part of parts) {
      if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[part];
      } else {
        return path;
      }
    }
    return typeof cur === 'string' ? cur : path;
  }
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) => {
        let s = lookup(key);
        if (opts) {
          for (const [k, v] of Object.entries(opts)) {
            s = s.replaceAll(`{{${k}}}`, String(v));
          }
        }
        return s;
      },
    }),
  };
});

import type { ProviderShareReceived } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { resetSessionBackgroundActivityStoreForTests } from '@/lib/sessionBackgroundActivityStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { __resetAgentIslandActivityForTests } from '@/state/agentIslandActivity';
import type { AgentIslandSessionActivity } from '../../../../shared/agentIsland';
import { buildProviderTopology } from '../providerTopologyModel';
import { RemoteProviderTopology, RemoteProviderTopologyPanel } from '../RemoteProviderTopology';

afterEach(() => {
  cleanup();
  resetSessionBackgroundActivityStoreForTests();
  __resetAgentIslandActivityForTests();
  sessionsStore.reset();
});

function makeSession(partial: Partial<Session> & { id: string }): Session {
  return {
    userId: 'u-self',
    title: partial.title ?? partial.id,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: partial.model ?? 'Claude Opus 4.6',
    effort: 'medium',
    permissionMode: 'default',
    providerId: 'claude-code',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200_000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: partial.userSendAt ?? '2026-11-26T01:00:00Z',
    status: 'active',
    agentKind: 'cc',
    createdAt: '2026-11-26T00:00:00Z',
    updatedAt: partial.updatedAt ?? '2026-11-26T01:00:00Z',
    agentDeviceId: partial.agentDeviceId ?? null,
    deviceLinkDeviceId: null,
    ...partial,
  } as Session;
}

function buildFixtureModel({ mixed = false, shareUsesAgentNet = false } = {}) {
  const sessions: Session[] = [
    makeSession({ id: 'sess-1', title: '重构支付结算核心状态机', agentDeviceId: 'dev-mac', model: 'Claude Opus 4.6' }),
    makeSession({ id: 'sess-2', title: 'Orca 多 Worker 并发调度', agentDeviceId: 'dev-mac', model: 'Claude Sonnet 4.6' }),
    makeSession({ id: 'sess-3', title: '桌面端深色模式 Token 走查', agentDeviceId: 'dev-mac', model: 'Claude Sonnet 4.6' }),
    makeSession({ id: 'sess-share', title: '跨账号协议兼容检查', agentDeviceId: 'share:sh-1', model: 'Claude Opus 4.6' }),
  ];

  const devices: DeviceLinkDeviceView[] = [
    {
      deviceId: 'dev-mac',
      name: 'Mac Studio',
      platform: 'darwin',
      appVersion: '1.0.0',
      lastSeenAt: null,
      online: true,
      busy: true,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    },
  ];

  const receivedShares: ProviderShareReceived[] = [
    {
      shareId: 'sh-1',
      memberId: 'mem-1',
      providerId: 'claude-code',
      providerLabel: 'Claude Code',
      hostDeviceId: 'hidden-host-id',
      owner: { displayName: 'Chris', avatarUrl: null, region: 'cn' },
      deviceName: 'HIDDEN-HOST',
      status: 'active',
      hostOnline: true,
      hostCapable: true,
    },
  ];

  const peerLinks: DeviceLinkPeerLinksSnapshot = {
    links: [
      { deviceId: 'dev-mac', encrypted: true, open: true, path: mixed ? 'relay' : 'direct', rttMs: 4, sentAgoMs: 500, receivedAgoMs: 200 },
    ],
    agentNetRoutes: [
      { deviceId: 'dev-mac', path: 'direct', rttMs: 4, directRttMs: 4, relayRttMs: 18, pathPreference: 'auto' },
    ],
    providerShareRoutes: [
      {
        shareId: 'sh-1',
        path: 'relay',
        protocol: shareUsesAgentNet ? 'agent-net' : 'device-link',
        rttMs: 28,
        sentAgoMs: null,
        receivedAgoMs: null,
        relayKind: 'official',
        relayHost: null,
        relayTransport: shareUsesAgentNet ? 'udp' : 'websocket',
        relayRttMs: shareUsesAgentNet ? 16 : null,
        region: mixed ? undefined : 'cn-east',
      },
    ],
    relayRttMs: 16,
    relayProtocol: 'agent-net',
    relayTransport: 'udp',
  };

  return buildProviderTopology({
    sessions,
    runningSessionIds: new Set(['sess-1', 'sess-2', 'sess-3', 'sess-share']),
    devices,
    peerLinks,
    localGroups: {},
    receivedShares,
    shareDisplayNames: new Map([['sh-1', '来自 Chris 的分享']]),
    primaryRelayName: 'Cindy 中转',
    primarySelfHosted: false,
    officialRelayLabel: 'Cindy 中转',
    unresponsiveIds: new Set(),
    scope: 'running',
    query: '',
  });
}

describe('RemoteProviderTopology', () => {
  it('keeps both protocols visible on machine cards when the mixed relay branches are too short', () => {
    const width = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 600 } as DOMRect);
    try {
      const model = buildFixtureModel({ mixed: true });
      const { container } = render(<RemoteProviderTopology model={model} onOpenTask={vi.fn()} />);
      const cards = [...container.querySelectorAll('.rcv2-prov-card')].map((card) => card.textContent);
      expect(cards.some((card) => card?.includes('Mac Studio') && card.includes('Agent-Net'))).toBe(true);
      expect(cards.some((card) => card?.includes('Device Link'))).toBe(true);
    } finally {
      width.mockRestore();
    }
  });

  it('shows end-to-end relay latency in the share card and keeps the hop latency on the relay', async () => {
    const model = buildFixtureModel({ shareUsesAgentNet: true });
    const { container } = render(<RemoteProviderTopology model={model} onOpenTask={vi.fn()} />);
    expect(container.querySelector('.rcv2-prov-relay')?.textContent).toContain('16 ms');
    const shareCard = container.querySelector('.rcv2-prov-host-badge')?.closest('button');
    expect(shareCard).not.toBeNull();
    fireEvent.click(shareCard!);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('28 ms')).toBeTruthy();
    expect(within(dialog).queryByText('16 ms')).toBeNull();
  });

  it('reuses .rcv2-tile + PlatformGlyph on own hosts and opens jumpable task list without redundant jump text', () => {
    const model = buildFixtureModel();
    const onOpenTask = vi.fn();

    const { container } = render(
      <RemoteProviderTopology
        model={model}
        onOpenTask={onOpenTask}
      />,
    );

    const liveTile = container.querySelector('.rcv2-tile[data-live="true"]');
    expect(liveTile).not.toBeNull();
    expect(liveTile?.querySelector('svg')).not.toBeNull();
    expect(liveTile?.querySelector('.rcv2-busy')).not.toBeNull();

    expect(container.textContent).not.toContain('HIDDEN-HOST');
    const shareBadge = container.querySelector('.rcv2-prov-host-badge');
    expect(shareBadge).not.toBeNull();
    expect(shareBadge?.parentElement?.textContent?.trim()).toBe('C');

    const directPill = container.querySelector('.rcv2-prov-direct-pill');
    expect(directPill?.textContent).toBe('直连 · UDP 4 ms');
    expect(directPill?.nextElementSibling?.textContent).toBe('Agent-Net');
    const relayNode = container.querySelector('.rcv2-prov-relay');
    expect(relayNode?.textContent).toContain('WS');
    expect(relayNode?.previousElementSibling?.textContent).toBe('Device Link');
    const relayRtt = container.querySelector('.rcv2-prov-rtt-pill');
    expect(relayRtt?.textContent).toBe('28 ms');
    expect(container.querySelectorAll('.rcv2-prov-protocol-tag')).toHaveLength(2);

    const bundleButton = screen.getByRole('button', { name: /3 个运行中/ });
    fireEvent.click(bundleButton);

    const taskRows = Array.from(document.querySelectorAll<HTMLButtonElement>('.rcv2-prov-task-row'));
    expect(taskRows).toHaveLength(3);
    const targetRow = taskRows.find((el) => el.textContent?.includes('重构支付结算核心状态机'));
    expect(targetRow).toBeDefined();
    expect(targetRow?.textContent).not.toContain('跳转');

    fireEvent.click(targetRow!);
    expect(onOpenTask).toHaveBeenCalledTimes(1);
    expect(onOpenTask.mock.calls[0][0].id).toBe('sess-1');
  });

  it('jumps directly when clicking a single task card and allows switching path preference in machine popover', async () => {
    const model = buildFixtureModel();
    const onOpenTask = vi.fn();
    const onPathPreferenceChange = vi.fn().mockResolvedValue(true);

    render(
      <RemoteProviderTopology
        model={model}
        primaryRelayName="Cindy 中转"
        onOpenTask={onOpenTask}
        onPathPreferenceChange={onPathPreferenceChange}
      />,
    );

    const singleTaskBtn = screen.getByRole('button', { name: /跨账号协议兼容检查/ });
    fireEvent.click(singleTaskBtn);
    expect(onOpenTask).toHaveBeenCalledTimes(1);
    expect(onOpenTask.mock.calls[0][0].id).toBe('sess-share');

    const macCard = screen.getByRole('button', { name: /Mac Studio/ });
    fireEvent.click(macCard);
    expect(screen.getByText('经「Cindy 中转」中转')).not.toBeNull();
    expect(screen.getByText('4 ms')).not.toBeNull();
    expect(screen.getByText('18 ms')).not.toBeNull();
    expect(screen.getByText('最近测得')).not.toBeNull();
    expect(screen.queryByText('延迟')).toBeNull();
    expect(screen.getByText('连接方式')).not.toBeNull();
    const machineCard = within(screen.getByRole('dialog'));
    expect(machineCard.getByText('Agent-Net')).not.toBeNull();
    expect(machineCard.getByText('· UDP')).not.toBeNull();
    const infoBtn = screen.getByRole('button', { name: '自动选路规则' });
    fireEvent.click(infoBtn);
    expect(screen.getByText(/25–50 ms/)).not.toBeNull();
    const relayOption = screen.getByRole('radio', { name: '中转' });
    await act(async () => {
      fireEvent.click(relayOption);
    });
    expect(onPathPreferenceChange).toHaveBeenCalledWith('dev-mac', 'relay');
  });

  it('shows remote plugin-engine tasks active via background activity or Agent Island even when makerChatStore snapshot is empty', async () => {
    let pushBgActivity: ((payload: { sessionId: string; active: boolean }) => void) | null = null;
    let pushIslandActivity: ((list: AgentIslandSessionActivity[]) => void) | null = null;

    const acpSessionBg = makeSession({
      id: 'acp-bg-1',
      title: '远端插件引擎后台活动任务',
      agentKind: 'acp' as Session['agentKind'],
      providerId: 'acp-plugin:sample-acp:engine',
      agentDeviceId: 'dev-remote-mac',
      model: 'gemini-4-neon',
    });
    const acpSessionIsland = makeSession({
      id: 'acp-island-2',
      title: '远端插件引擎实时运行任务',
      agentKind: 'acp' as Session['agentKind'],
      providerId: 'acp-plugin:sample-acp:engine',
      agentDeviceId: 'dev-remote-mac',
      model: 'gemini-4-neon',
    });

    const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localDb: {
        sessions: {
          list: vi.fn().mockResolvedValue([acpSessionBg, acpSessionIsland]),
        },
      },
      maker: {
        onSessionBackgroundActivityChanged: vi.fn((cb: (payload: { sessionId: string; active: boolean }) => void) => {
          pushBgActivity = cb;
          return () => {};
        }),
        listSessionBackgroundActivity: vi.fn().mockResolvedValue({ sessionIds: ['acp-bg-1'] }),
        onSessionBackgroundWorkChanged: vi.fn(() => () => {}),
        listSessionBackgroundWork: vi.fn().mockResolvedValue({ sessionIds: [] }),
      },
      agentIsland: {
        onSessionActivity: vi.fn((cb: (list: AgentIslandSessionActivity[]) => void) => {
          pushIslandActivity = cb;
          return () => {};
        }),
      },
    };

    try {
      const devices: DeviceLinkDeviceView[] = [
        {
          deviceId: 'dev-self',
          name: 'Windows PC',
          platform: 'win32',
          appVersion: '1.0.0',
          lastSeenAt: null,
          online: true,
          busy: false,
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: true,
        },
        {
          deviceId: 'dev-remote-mac',
          name: 'Mac Studio',
          platform: 'darwin',
          appVersion: '1.0.0',
          lastSeenAt: null,
          online: true,
          busy: true,
          remoteControlEnabled: true,
          controlEnabled: true,
          isSelf: false,
        },
      ];
      const peerLinks: DeviceLinkPeerLinksSnapshot = {
        links: [
          { deviceId: 'dev-remote-mac', encrypted: true, open: true, path: 'direct', rttMs: 5, sentAgoMs: 100, receivedAgoMs: 100 },
        ],
        agentNetRoutes: [
          { deviceId: 'dev-remote-mac', path: 'direct', rttMs: 5, directRttMs: 5, relayRttMs: 20, pathPreference: 'auto' },
        ],
        providerShareRoutes: [],
        relayRttMs: 20,
        relayProtocol: 'agent-net',
        relayTransport: 'udp',
      };

      render(
        <MemoryRouter>
          <RemoteProviderTopologyPanel
            devices={devices}
            peerLinks={peerLinks}
            primaryRelayName="Cindy 中转"
            primarySelfHosted={false}
            unresponsiveIds={new Set()}
            tabControl={null}
            statusRight={null}
          />
        </MemoryRouter>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        pushBgActivity?.({ sessionId: 'acp-bg-1', active: true });
        pushIslandActivity?.([
          {
            sessionId: 'acp-island-2',
            phase: 'running',
            currentTurnActive: true,
            compactDetail: 'Working',
            startedAtMs: Date.now() - 1000,
            lastActivityAtMs: Date.now(),
            currentActionSummary: 'Working',
            attention: false,
            workflow: null,
            turnGeneration: 1,
            gracefulStopState: 'none',
            source: 'live',
          },
        ]);
      });

      expect(screen.getByText('远端插件引擎后台活动任务')).not.toBeNull();
      expect(screen.getByText('远端插件引擎实时运行任务')).not.toBeNull();
      expect(screen.getByText('Mac Studio')).not.toBeNull();
      expect(screen.queryByText(/当前没有运行中的远程供应商任务/)).toBeNull();
    } finally {
      (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
    }
  });
});
