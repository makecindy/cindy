// @vitest-environment jsdom
import { act, render, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { miniTodos, type MiniSidebarRow } from '../../../../../shared/catMini';
import type { RemoteBot } from '@/features/bots/remoteBotRoster';
import { MiniSidebarSync } from '../MiniSidebarSync';
import {
  clearComposerTypingActive,
  pulseComposerTypingActive,
} from '@/features/bots/companionVoiceActivity';
import { miniKey, useMiniRowStatus, useMiniHeaderCat } from '../miniRowStatus';
import type { SidebarRightStatusKind } from '../sidebarRightStatus';
const stores = vi.hoisted(() => ({
  owner: { dataOwnerId: 'scope', generation: 1 },
  running: new Set(['lead']),
  local: new Map(),
  kinds: new Map(),
  remote: new Map(),
  listeners: new Set<() => void>(),
  profiles: [] as {
    id: string;
    name: string;
    sessionId: string;
    lastMessagePreview?: string | null;
    lastMessageRole?: string | null;
    lastMessageAt?: number | null;
  }[],
  unread: {} as Record<string, number>,
  remoteBots: [] as Pick<
    RemoteBot,
    'id' | 'name' | 'sessionId' | 'deviceId' | 'lastReplyAt' | 'readAt' | 'preview' | 'previewRole'
  >[],
  cloud: {
    enabled: false,
    selfDeviceId: null,
    humanActorId: null,
    actors: [],
    demotedBotIds: [] as string[],
  },
}));
vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () => stores.profiles,
  useBotUnreadCounts: () => stores.unread,
  canonicalBotSessionId: (p: { sessionId?: string }) => p.sessionId,
}));
vi.mock('@/features/bots/useRemoteBots', () => ({ useRemoteBots: () => stores.remoteBots }));
vi.mock('@/features/bots/companionCloudStore', () => ({
  useCompanionCloud: () => stores.cloud,
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => stores.owner,
  subscribeDataOwnerGeneration: () => () => {},
}));
vi.mock('../../hooks/useLocalSessionDisplayActivity', () => ({
  useLocalSessionDisplayActivity: () => ({
    displayRunningSessionIds: stores.running,
    localActivities: stores.local,
  }),
}));
vi.mock('../../lib/orcaLeadWorkerAttention', () => ({
  useSessionAttentionKindsWithOrcaLeads: () => stores.kinds,
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  subscribeRemoteSessionActivity: () => () => {},
  getRemoteSessionActivityRevision: () => stores.remote.size,
  getRemoteSessionPhaseRevision: () => stores.remote.size,
  useRemoteSessionActivityRevision: () => stores.remote.size,
  getRemoteSessionActivity: (id: string, device: string) => stores.remote.get(miniKey(id, device)),
}));
describe('primary sidebar to desktop cat', () => {
  it('publishes the rendered row, companion handoff, remote owner, and underlying running set on change', async () => {
    let latest: MiniSidebarRow[] = [];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onCatMiniVisible: () => () => {},
        catMiniSwitch: async () => true,
        catMiniPublish: (_owner: unknown, rows: MiniSidebarRow[]) => {
          latest = rows;
        },
      },
    });
    stores.remote.set(miniKey('r', 'laptop'), {
      phase: 'needs-interaction',
      attention: true,
      compactDetail: '等你批准',
    });
    const sessions = ['lead', 'r', 'schedule'].map((id) => ({
      id,
      status: 'active',
      title: id,
      updatedAt: '2026-01-01',
      ...(id === 'r' ? { deviceLinkDeviceId: 'laptop' } : {}),
    })) as Session[];
    const set = new Set<string>(['schedule']);
    function Fixture({ row }: { row: SidebarRightStatusKind }) {
      useMiniRowStatus('lead', undefined, row);
      useMiniHeaderCat('buddy', null, row === 'error' ? 'error' : 'working', '伙伴');
      return (
        <MiniSidebarSync
          sessions={sessions}
          viewed="r"
          notifications={set}
          urgent={set}
          schedules={set}
        />
      );
    }
    const rendered = render(<Fixture row="running" />);
    await waitFor(() => expect(latest.find((s) => s.id === 'lead')?.phase).toBe('running'));
    expect(latest[0]).toMatchObject({
      id: 'r',
      deviceId: 'laptop',
      local: false,
      current: true,
      phase: 'needs-interaction',
      cat: 'awaiting',
    });
    expect(latest.find((s) => s.id === 'buddy')?.cat).toBe('working');
    expect(latest.find((s) => s.id === 'schedule')).toMatchObject({ phase: 'error', cat: 'error' });
    for (const [row, phase, cat] of [
      ['awaiting', 'needs-interaction', 'awaiting'],
      ['error', 'error', 'error'],
      ['done', 'completed', 'done'],
      ['time', 'idle', 'idle'],
    ] as const) {
      await act(async () => rendered.rerender(<Fixture row={row} />));
      await waitFor(() =>
        expect(latest.find((s) => s.id === 'lead')).toMatchObject({ rowStatus: row, phase, cat }),
      );
    }
    rendered.unmount();
  });

  it('offers a local companion to the desktop cat, but not a read-only copy of one living on another computer', async () => {
    let latest: MiniSidebarRow[] = [];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onCatMiniVisible: () => () => {},
        catMiniSwitch: async () => true,
        catMiniPublish: (_owner: unknown, rows: MiniSidebarRow[]) => {
          latest = rows;
        },
      },
    });
    stores.profiles = [
      { id: 'home-bot', name: '本机伙伴', sessionId: 'home-s' },
      { id: 'away-bot', name: '远端伙伴', sessionId: 'away-s' },
    ];
    stores.cloud = { ...stores.cloud, demotedBotIds: ['away-bot'] };
    const sessions = ['home-s', 'away-s'].map((id) => ({
      id,
      status: 'active',
      title: id,
      updatedAt: '2026-01-01',
    })) as Session[];
    const none = new Set<string>();
    const rendered = render(
      <MiniSidebarSync
        sessions={sessions}
        viewed="away-s"
        notifications={none}
        urgent={none}
        schedules={none}
      />,
    );
    await waitFor(() => expect(latest.find((r) => r.id === 'home-s')?.companion).toBe('本机伙伴'));
    expect(latest.find((r) => r.id === 'away-s')?.companion).toBeUndefined();
    rendered.unmount();
    stores.profiles = [];
    stores.cloud = { ...stores.cloud, demotedBotIds: [] };
  });

  it('uses companion read positions rather than task notifications or cat expressions', async () => {
    let latest: MiniSidebarRow[] = [];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onCatMiniVisible: () => () => {},
        catMiniSwitch: async () => true,
        catMiniPublish: (_owner: unknown, rows: MiniSidebarRow[]) => {
          latest = rows;
        },
      },
    });
    stores.profiles = [
      {
        id: 'bot',
        name: 'Local buddy',
        sessionId: 'chat',
        lastMessageRole: 'assistant',
        lastMessagePreview: '**本机伙伴**已完成检查，见 [报告](https://example.com/r)',
        lastMessageAt: 180,
      },
    ];
    stores.unread = { bot: 1 };
    stores.remoteBots = [
      {
        id: 'bot',
        deviceId: 'laptop',
        name: 'Remote buddy',
        sessionId: 'chat',
        lastReplyAt: 200,
        readAt: 100,
        previewRole: 'assistant',
        preview: '### 远端回复\n![图](cindy-media://blobs/x.png) 已同步更新到最新构建',
      },
    ];
    const sessions = ['chat', 'task'].map((id) => ({
      id,
      status: 'active',
      title: id,
      updatedAt: '2026-01-01',
    })) as Session[];
    const notifications = new Set(['chat', 'task']);
    const none = new Set<string>();
    function Fixture() {
      useMiniHeaderCat('chat', undefined, 'listening', 'Local buddy');
      useMiniRowStatus('task', undefined, 'done');
      return (
        <MiniSidebarSync
          sessions={sessions}
          notifications={notifications}
          urgent={none}
          schedules={none}
        />
      );
    }
    const rendered = render(<Fixture />);
    const unreadKeys = () => miniTodos(latest).unread.map((row) => row.sessionId);
    try {
      await waitFor(() =>
        expect(unreadKeys()).toEqual([miniKey('chat'), miniKey('chat', 'laptop')]),
      );
      expect(latest.find((row) => row.sessionId === miniKey('chat'))?.preview).toBe(
        '本机伙伴已完成检查，见 报告',
      );
      expect(latest.find((row) => row.sessionId === miniKey('chat', 'laptop'))?.preview).toBe(
        '远端回复 已同步更新到最新构建',
      );
      expect(latest.find((row) => row.id === 'chat')?.cat).toBe('listening');
      expect(latest.find((row) => row.id === 'task')).toMatchObject({
        phase: 'completed',
        unread: false,
      });

      stores.profiles = stores.profiles.map((profile) => ({
        ...profile,
        lastMessageRole: 'user',
        lastMessagePreview: 'user draft',
      }));
      stores.remoteBots = stores.remoteBots.map((bot) => ({
        ...bot,
        previewRole: undefined,
        preview: 'old host preview',
      }));
      rendered.rerender(<Fixture />);
      await waitFor(() => expect(miniTodos(latest).unread.every((row) => !row.preview)).toBe(true));
      expect(unreadKeys()).toHaveLength(2);
      stores.unread = {};
      stores.remoteBots = stores.remoteBots.map((bot) => ({ ...bot, readAt: bot.lastReplyAt }));
      rendered.rerender(<Fixture />);
      await waitFor(() => expect(unreadKeys()).toEqual([]));
      expect(miniTodos(latest).count).toBe(0);
    } finally {
      rendered.unmount();
      stores.profiles = [];
      stores.unread = {};
      stores.remoteBots = [];
    }
  });

  it('publishes main composer client coordinates while typing so the desktop cat faces the composer', async () => {
    let latestRows: MiniSidebarRow[] = [];
    let latestPoint: { x: number; y: number } | null | undefined;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onCatMiniVisible: () => () => {},
        catMiniSwitch: async () => true,
        catMiniPublish: (
          _owner: unknown,
          rows: MiniSidebarRow[],
          _dark: boolean,
          composerPoint?: { x: number; y: number } | null,
        ) => {
          latestRows = rows;
          latestPoint = composerPoint;
        },
      },
    });
    const editor = document.createElement('div');
    editor.className = 'ProseMirror';
    editor.setAttribute('contenteditable', 'true');
    editor.getBoundingClientRect = () =>
      ({
        left: 240,
        top: 680,
        right: 740,
        bottom: 740,
        width: 500,
        height: 60,
        x: 240,
        y: 680,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(editor);

    const sessions = [
      { id: 'chat-1', status: 'active', title: 'chat-1', updatedAt: '2026-01-01' },
    ] as Session[];
    const none = new Set<string>();
    const rendered = render(
      <MiniSidebarSync
        sessions={sessions}
        viewed="chat-1"
        notifications={none}
        urgent={none}
        schedules={none}
      />,
    );
    await waitFor(() => expect(latestRows.find((r) => r.id === 'chat-1')?.cat).toBe('idle'));
    expect(latestPoint).toBeNull();

    await act(async () => {
      pulseComposerTypingActive('chat-1');
    });
    await waitFor(() => expect(latestRows.find((r) => r.id === 'chat-1')?.cat).toBe('listening'));
    expect(latestPoint).toEqual({ x: 490, y: 710 });

    await act(async () => {
      clearComposerTypingActive('chat-1');
    });
    await waitFor(() => expect(latestRows.find((r) => r.id === 'chat-1')?.cat).toBe('idle'));
    expect(latestPoint).toBeNull();

    rendered.unmount();
    editor.remove();
  });
});
