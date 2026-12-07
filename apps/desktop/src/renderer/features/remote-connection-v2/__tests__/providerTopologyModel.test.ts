// @vitest-environment node

import type { ProviderShareReceived } from '@cindy/device-link';
import { describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type { ProviderGroupConfig } from '../../../../shared/providerGroup';
import {
  TASK_BUNDLE_THRESHOLD,
  buildProviderTopology,
  layoutProviderTopology,
} from '../providerTopologyModel';

function makeSession(partial: Partial<Session> & { id: string }): Session {
  return {
    userId: 'u-self',
    title: partial.title ?? partial.id,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: partial.model ?? 'claude-opus-4-6',
    effort: 'medium',
    permissionMode: 'default',
    providerId: partial.providerId ?? 'claude-code',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 200_000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: partial.userSendAt ?? '2026-11-26T01:00:00.000Z',
    status: partial.status ?? 'active',
    agentKind: 'cc',
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: partial.updatedAt ?? '2026-11-26T01:00:00.000Z',
    agentDeviceId: partial.agentDeviceId ?? null,
    deviceLinkDeviceId: partial.deviceLinkDeviceId ?? null,
    ...partial,
  } as Session;
}

function makeDevice(partial: Partial<DeviceLinkDeviceView> & { deviceId: string }): DeviceLinkDeviceView {
  return {
    name: partial.name ?? partial.deviceId,
    platform: partial.platform ?? 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: null,
    online: partial.online ?? true,
    busy: partial.busy ?? false,
    remoteControlEnabled: partial.remoteControlEnabled ?? true,
    controlEnabled: true,
    isSelf: partial.isSelf ?? false,
    ...partial,
  };
}

function makeShare(partial: Partial<ProviderShareReceived> & { shareId: string }): ProviderShareReceived {
  return {
    memberId: `mem-${partial.shareId}`,
    providerId: partial.providerId ?? 'claude-code',
    providerLabel: partial.providerLabel ?? 'Claude Code',
    hostDeviceId: 'hidden-host-id',
    owner: partial.owner ?? { displayName: 'Chris', avatarUrl: null, region: 'cn' },
    deviceName: 'CHRIS-SECRET-MACBOOK-PRO',
    status: partial.status ?? 'active',
    hostOnline: partial.hostOnline ?? true,
    hostCapable: true,
    ...partial,
  };
}

function makePeerLinks(partial: Partial<DeviceLinkPeerLinksSnapshot> = {}): DeviceLinkPeerLinksSnapshot {
  return {
    links: [],
    agentNetRoutes: [],
    providerShareRoutes: [],
    relayRttMs: 14,
    relayProtocol: 'agent-net',
    relayTransport: 'udp',
    ...partial,
  };
}

describe('buildProviderTopology', () => {
  it('groups own machines, local provider groups, and cross-account shares without leaking sharer hostname', () => {
    const share = makeShare({
      shareId: 'sh-1',
      owner: { displayName: 'Chris', avatarUrl: 'https://example.com/a.png', region: 'cn' },
      deviceName: 'TOP-SECRET-HOST-NAME',
    });

    const localGroups: Record<string, ProviderGroupConfig> = {
      'claude-code': {
        strategy: 'order',
        autoSwitch: true,
        members: [
          { key: 'own:mac', kind: 'device', agentDeviceId: 'dev-mac', providerId: 'claude-code', label: 'Mac Studio', limit: 4, weight: 1, paused: false },
          { key: 'own:tokyo', kind: 'device', agentDeviceId: 'dev-tokyo', providerId: 'claude-code', label: 'Tokyo Cloud', limit: 4, weight: 1, paused: false },
          { key: 'own:idle', kind: 'device', agentDeviceId: 'dev-idle', providerId: 'claude-code', label: 'Office PC', limit: 4, weight: 1, paused: false },
        ],
      },
    };

    const sessions: Session[] = [
      makeSession({ id: 't1', title: 'Payment refactor', agentDeviceId: 'dev-mac', model: 'Claude Opus 4.6' }),
      makeSession({ id: 't2', title: 'Dark mode audit', agentDeviceId: 'dev-mac', model: 'Claude Sonnet 4.6' }),
      makeSession({ id: 't3', title: 'SQL index check', agentDeviceId: 'dev-mac', model: 'Claude Opus 4.6' }),
      makeSession({ id: 't4', title: 'Load test script', agentDeviceId: 'dev-tokyo', model: 'GPT-5.3-Codex' }),
      makeSession({ id: 't5', title: 'Protocol check', agentDeviceId: 'share:sh-1', model: 'Claude Opus 4.6' }),
      makeSession({ id: 't-local', title: 'Local task', agentDeviceId: null }),
      makeSession({ id: 't-archived', title: 'Old task', agentDeviceId: 'dev-mac', status: 'archived' }),
    ];

    const devices: DeviceLinkDeviceView[] = [
      makeDevice({ deviceId: 'self-pc', name: 'My Laptop', isSelf: true }),
      makeDevice({ deviceId: 'dev-mac', name: 'Mac Studio', platform: 'darwin', busy: true }),
      makeDevice({ deviceId: 'dev-tokyo', name: 'Tokyo Cloud', platform: 'linux', busy: true }),
      makeDevice({ deviceId: 'dev-idle', name: 'Office PC', platform: 'win32', online: true }),
      makeDevice({ deviceId: 'dev-standby', name: 'Standby Mini', platform: 'darwin', online: true }),
    ];

    const peerLinks = makePeerLinks({
      links: [
        { deviceId: 'dev-mac', open: true, path: 'direct', rttMs: 4, sentAgoMs: 500, receivedAgoMs: 200 },
        { deviceId: 'dev-tokyo', open: true, path: 'relay', rttMs: 26, sentAgoMs: 800, receivedAgoMs: 300 },
      ],
      agentNetRoutes: [
        { deviceId: 'dev-mac', path: 'direct', rttMs: 4, directRttMs: 4, relayRttMs: 18, pathPreference: 'auto' },
        { deviceId: 'dev-tokyo', path: 'relay', rttMs: 26, directRttMs: null, relayRttMs: 26, pathPreference: 'auto' },
      ],
      providerShareRoutes: [
        {
          shareId: 'sh-1',
          path: 'relay',
          rttMs: 29,
          sentAgoMs: null,
          receivedAgoMs: null,
          relayKind: 'sharer-relay',
          relayHost: 'chris-relay.example',
          relayTransport: 'udp',
          relayRttMs: 17,
          region: 'sg',
        },
      ],
    });

    const shareDisplayNames = new Map<string, string>([['sh-1', '来自 Chris 的分享']]);

    const model = buildProviderTopology({
      sessions,
      runningSessionIds: new Set(['t1', 't4']),
      devices,
      peerLinks,
      localGroups,
      receivedShares: [share],
      shareDisplayNames,
      primaryRelayName: 'hk-edge-01',
      primarySelfHosted: true,
      officialRelayLabel: 'Cindy 中转',
      unresponsiveIds: new Set(),
      scope: 'all',
      query: '',
    });

    expect(model.unfilteredTaskCount).toBe(5);
    expect(model.unfilteredRunningCount).toBe(2);
    expect(model.machines).toHaveLength(3);

    const shareMachine = model.machines.find((m) => m.kind === 'share');
    expect(shareMachine?.name).toBe('来自 Chris 的分享');
    expect(JSON.stringify(model)).not.toContain('TOP-SECRET-HOST-NAME');

    expect(model.relays.map((r) => r.kind).sort()).toEqual(['self-hosted', 'sharer-relay']);
    expect(model.relays.find((r) => r.kind === 'self-hosted')?.name).toBe('hk-edge-01');
    expect(model.relays.find((r) => r.kind === 'sharer-relay')?.name).toBe('chris-relay.example');

    const groupBlock = model.blocks.find((b) => b.kind === 'group');
    expect(groupBlock?.kind).toBe('group');
    if (groupBlock?.kind === 'group') {
      expect(groupBlock.machines.map((m) => m.targetId).sort()).toEqual(['dev-mac', 'dev-tokyo']);
      expect(groupBlock.idleMembers.map((m) => m.name)).toEqual(['Office PC']);
    }

    expect(model.idleProviders.map((p) => p.name)).toEqual(['Standby Mini']);

    const layout = layoutProviderTopology(model, 820, new Set());
    const macLayout = layout.machines.find((ml) => ml.machine.targetId === 'dev-mac')!;
    const tokyoLayout = layout.machines.find((ml) => ml.machine.targetId === 'dev-tokyo')!;
    expect(macLayout.machine.visibleTasks.length).toBeGreaterThanOrEqual(TASK_BUNDLE_THRESHOLD);
    expect(macLayout.useBundle).toBe(true);
    expect(tokyoLayout.useBundle).toBe(false);
    expect(tokyoLayout.taskBoxes).toHaveLength(1);

    const sortedRelays = [...layout.relays].sort((a, b) => a.top - b.top);
    for (let i = 1; i < sortedRelays.length; i += 1) {
      expect(sortedRelays[i].top).toBeGreaterThanOrEqual(sortedRelays[i - 1].top + sortedRelays[i - 1].h);
    }

    const sortedMachines = [...layout.machines].sort((a, b) => a.machTop - b.machTop);
    for (let i = 1; i < sortedMachines.length; i += 1) {
      expect(sortedMachines[i].machTop).toBeGreaterThanOrEqual(
        sortedMachines[i - 1].machTop + sortedMachines[i - 1].machH,
      );
    }
  });

  it('filters by running scope and matches search query across task title, machine name, and relay name', () => {
    const sessions: Session[] = [
      makeSession({ id: 't1', title: 'Alpha build', agentDeviceId: 'dev-a' }),
      makeSession({ id: 't2', title: 'Beta idle', agentDeviceId: 'dev-a' }),
      makeSession({ id: 't3', title: 'Gamma check', agentDeviceId: 'dev-b' }),
    ];
    const devices = [
      makeDevice({ deviceId: 'dev-a', name: 'Studio A' }),
      makeDevice({ deviceId: 'dev-b', name: 'Worker B' }),
    ];
    const peerLinks = makePeerLinks({
      agentNetRoutes: [
        { deviceId: 'dev-a', path: 'direct', rttMs: 5, directRttMs: 5, relayRttMs: 20, pathPreference: 'auto' },
        { deviceId: 'dev-b', path: 'relay', rttMs: 30, directRttMs: null, relayRttMs: 30, pathPreference: 'auto' },
      ],
    });

    const runningOnly = buildProviderTopology({
      sessions,
      runningSessionIds: new Set(['t1']),
      devices,
      peerLinks,
      localGroups: {},
      receivedShares: [],
      shareDisplayNames: new Map(),
      primaryRelayName: 'tokyo-relay',
      primarySelfHosted: true,
      officialRelayLabel: 'Cindy 中转',
      unresponsiveIds: new Set(),
      scope: 'running',
      query: '',
    });
    expect(runningOnly.machines).toHaveLength(1);
    expect(runningOnly.machines[0].targetId).toBe('dev-a');
    expect(runningOnly.machines[0].visibleTasks.map((t) => t.id)).toEqual(['t1']);

    const byRelay = buildProviderTopology({
      sessions,
      runningSessionIds: new Set(['t1']),
      devices,
      peerLinks,
      localGroups: {},
      receivedShares: [],
      shareDisplayNames: new Map(),
      primaryRelayName: 'tokyo-relay',
      primarySelfHosted: true,
      officialRelayLabel: 'Cindy 中转',
      unresponsiveIds: new Set(),
      scope: 'all',
      query: 'tokyo-relay',
    });
    expect(byRelay.machines.map((m) => m.targetId)).toEqual(['dev-b']);
  });

  it('deduplicates default official relay across own devices and shares, and matches provider groups by providerId', () => {
    const share = makeShare({
      shareId: 'sh-official',
      owner: { displayName: 'Dash', avatarUrl: null, region: 'cn' },
    });
    const localGroups: Record<string, ProviderGroupConfig> = {
      'claude-code': {
        strategy: 'order',
        autoSwitch: true,
        members: [
          { key: 'own:dual', kind: 'device', agentDeviceId: 'dev-dual', providerId: 'claude-code', label: 'Dual Host', limit: 4, weight: 1, paused: false },
          { key: 'own:other', kind: 'device', agentDeviceId: 'dev-other', providerId: 'claude-code', label: 'Other Host', limit: 4, weight: 1, paused: false },
        ],
      },
      codex: {
        strategy: 'order',
        autoSwitch: true,
        members: [
          { key: 'own:dual', kind: 'device', agentDeviceId: 'dev-dual', providerId: 'codex', label: 'Dual Host', limit: 4, weight: 1, paused: false },
          { key: 'own:other2', kind: 'device', agentDeviceId: 'dev-other', providerId: 'codex', label: 'Other Host', limit: 4, weight: 1, paused: false },
        ],
      },
    };
    const sessions: Session[] = [
      makeSession({ id: 't-codex', title: 'Codex run', agentDeviceId: 'dev-dual', providerId: 'codex', model: 'gpt-5.4' }),
      makeSession({ id: 't-share', title: 'Share run', agentDeviceId: 'share:sh-official', providerId: 'claude-code' }),
    ];
    const devices = [
      makeDevice({ deviceId: 'dev-dual', name: 'Dual Host' }),
      makeDevice({ deviceId: 'dev-other', name: 'Other Host' }),
    ];
    const peerLinks = makePeerLinks({
      agentNetRoutes: [
        { deviceId: 'dev-dual', path: 'relay', rttMs: 42, directRttMs: null, relayRttMs: 42, pathPreference: 'auto' },
      ],
      providerShareRoutes: [
        {
          shareId: 'sh-official',
          path: 'relay',
          rttMs: 55,
          sentAgoMs: null,
          receivedAgoMs: null,
          relayKind: 'official',
          relayHost: null,
          relayTransport: 'udp',
          relayRttMs: 14,
        },
      ],
    });

    const model = buildProviderTopology({
      sessions,
      runningSessionIds: new Set(['t-codex', 't-share']),
      devices,
      peerLinks,
      localGroups,
      receivedShares: [share],
      shareDisplayNames: new Map([['sh-official', '来自 Dash 的分享']]),
      primaryRelayName: 'Cindy 中转',
      primarySelfHosted: false,
      officialRelayLabel: 'Cindy 中转',
      unresponsiveIds: new Set(),
      scope: 'running',
      query: '',
    });

    expect(model.relays).toHaveLength(1);
    expect(model.stats.relayCount).toBe(1);
    expect(model.machines.every((m) => m.relayId === model.relays[0].id)).toBe(true);

    const groupBlock = model.blocks.find((b) => b.kind === 'group');
    expect(groupBlock?.kind).toBe('group');
    if (groupBlock?.kind === 'group') {
      expect(groupBlock.providerId).toBe('codex');
    }
  });

  it('writes the protocol that actually carries each provider and the matching transport', () => {
    const ids = ['dev-an', 'dev-dl', 'dev-dl-relay', 'dev-an-route', 'share:sh-an', 'share:sh-dl'];
    const sessions = ids.map((agentDeviceId, i) => makeSession({ id: `t${i}`, agentDeviceId }));
    const model = buildProviderTopology({
      sessions,
      runningSessionIds: new Set(ids.map((_, i) => `t${i}`)),
      devices: ['dev-an', 'dev-dl', 'dev-dl-relay', 'dev-an-route'].map((deviceId) => makeDevice({ deviceId })),
      peerLinks: makePeerLinks({
        relayTransport: 'websocket',
        links: [
          { deviceId: 'dev-an', encrypted: true, open: true, path: 'direct', rttMs: 4, sentAgoMs: null, receivedAgoMs: null },
          { deviceId: 'dev-dl', encrypted: false, open: true, path: 'direct', rttMs: 6, sentAgoMs: null, receivedAgoMs: null },
          { deviceId: 'dev-dl-relay', encrypted: false, open: true, path: 'relay', rttMs: 40, sentAgoMs: null, receivedAgoMs: null },
        ],
        agentNetRoutes: [{ deviceId: 'dev-an-route', path: 'relay', rttMs: 30, directRttMs: null, relayRttMs: 30, pathPreference: 'auto' }],
        providerShareRoutes: [
          { shareId: 'sh-an', path: 'relay', protocol: 'agent-net', rttMs: 20, sentAgoMs: null, receivedAgoMs: null,
            relayKind: 'official', relayHost: null, relayTransport: 'udp', relayRttMs: 10 },
          { shareId: 'sh-dl', path: 'relay', protocol: 'device-link', rttMs: 50, sentAgoMs: null, receivedAgoMs: null,
            relayKind: 'official', relayHost: null, relayTransport: 'websocket', relayRttMs: null },
        ],
      }),
      localGroups: {},
      receivedShares: [makeShare({ shareId: 'sh-an' }), makeShare({ shareId: 'sh-dl' })],
      shareDisplayNames: new Map(),
      primaryRelayName: 'Cindy 中转',
      primarySelfHosted: false,
      officialRelayLabel: 'Cindy 中转',
      unresponsiveIds: new Set(),
      scope: 'all',
      query: '',
    });

    const byId = new Map(model.machines.map((m) => [m.agentDeviceId, [m.protocol, m.transport]]));
    expect(Object.fromEntries(byId)).toEqual({
      'dev-an': ['agent-net', 'udp'],
      'dev-dl': ['device-link', 'webrtc'],
      'dev-dl-relay': ['device-link', 'websocket'],
      'dev-an-route': ['agent-net', 'websocket'],
      'share:sh-an': ['agent-net', 'udp'],
      'share:sh-dl': ['device-link', 'websocket'],
    });

    const mixed = layoutProviderTopology(model, 900, new Set());
    expect(mixed.relays).toHaveLength(1);
    expect(mixed.relays[0]).toMatchObject({ protocol: null, mixedProtocols: true });
  });

  it('puts a single protocol on the relay when every machine through it uses the same one', () => {
    const model = buildProviderTopology({
      sessions: [makeSession({ id: 't1', agentDeviceId: 'dev-a' }), makeSession({ id: 't2', agentDeviceId: 'dev-b' })],
      runningSessionIds: new Set(['t1', 't2']),
      devices: [makeDevice({ deviceId: 'dev-a' }), makeDevice({ deviceId: 'dev-b' })],
      peerLinks: makePeerLinks({
        agentNetRoutes: [
          { deviceId: 'dev-a', path: 'relay', rttMs: 30, directRttMs: null, relayRttMs: 30, pathPreference: 'auto' },
          { deviceId: 'dev-b', path: 'relay', rttMs: 40, directRttMs: null, relayRttMs: 40, pathPreference: 'auto' },
        ],
      }),
      localGroups: {},
      receivedShares: [],
      shareDisplayNames: new Map(),
      primaryRelayName: 'Cindy 中转',
      primarySelfHosted: false,
      officialRelayLabel: 'Cindy 中转',
      unresponsiveIds: new Set(),
      scope: 'all',
      query: '',
    });
    const layout = layoutProviderTopology(model, 900, new Set());
    expect(layout.relays).toHaveLength(1);
    expect(layout.relays[0]).toMatchObject({ protocol: 'agent-net', mixedProtocols: false });
    expect(layout.h).toBeGreaterThanOrEqual(layout.relays[0].top + layout.relays[0].h + 20);
  });

  it('counts only tasks of this computer that borrow another computer’s model', () => {
    const model = buildProviderTopology({
      sessions: [
        makeSession({ id: 'mine', agentDeviceId: 'dev-mini' }),
        makeSession({ id: 'remote-local', deviceLinkDeviceId: 'dev-remote' }),
        makeSession({ id: 'remote-borrowing', deviceLinkDeviceId: 'dev-remote', agentDeviceId: 'dev-mini' }),
      ],
      runningSessionIds: new Set(['mine', 'remote-local', 'remote-borrowing']),
      devices: [makeDevice({ deviceId: 'dev-mini' }), makeDevice({ deviceId: 'dev-remote' })],
      peerLinks: makePeerLinks(),
      localGroups: {},
      receivedShares: [],
      shareDisplayNames: new Map(),
      primaryRelayName: 'Cindy 中转',
      primarySelfHosted: false,
      officialRelayLabel: 'Cindy 中转',
      unresponsiveIds: new Set(),
      scope: 'all',
      query: '',
    });
    expect(model.machines.map((m) => [m.agentDeviceId, m.allTasks.map((t) => t.id)])).toEqual([['dev-mini', ['mine']]]);
  });
});
