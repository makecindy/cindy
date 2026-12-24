import { describe, expect, it } from 'vitest';
import type { BotProfile } from '../botStore';
import type { RemoteBot } from '../remoteBotRoster';
import type { BotGroupSummary } from '../../../../shared/botGroupChat';
import { EMPTY_COMPANION_CLOUD_SNAPSHOT } from '../../../../shared/companionCloud';
import {
  companionAttentionTargets,
  visibleCompanionTargets,
  type CompanionAttentionInput,
} from '../companionAttentionTargets';

function localBot(id: string, extra: Partial<BotProfile> = {}): BotProfile {
  return {
    id,
    name: id,
    description: '',
    avatar: '',
    avatarColor: '',
    enabled: true,
    status: 'active',
    skills: [],
    capabilities: {
      model: '',
      effort: 'medium',
      fastMode: false,
      harness: 'codex',
      modelChain: [],
      skillMode: 'inherit',
      skillsExcluded: [],
      toolsetMode: 'inherit',
      toolsets: [],
      mcpMode: 'inherit',
      mcpServers: [],
      memory: true,
      permissions: 'ask',
    },
    createdAt: 1,
    canonicalSessionId: id + '-main',
    sessions: [
      {
        id: id + '-main',
        title: '',
        kind: 'chat',
        role: 'canonical',
        status: 'active',
        updatedAt: 1,
      },
    ],
    ...extra,
  };
}

function remoteBot(id: string, extra: Partial<RemoteBot> = {}): RemoteBot {
  return {
    id,
    deviceId: 'mac',
    deviceName: '',
    name: id,
    avatar: '',
    avatarColor: '',
    description: '',
    preview: '',
    activityAt: 1,
    sessionId: id + '-remote-main',
    online: true,
    ...extra,
  };
}

function group(id: string, extra: Partial<BotGroupSummary> = {}): BotGroupSummary {
  return {
    id,
    name: id,
    createdAt: 1,
    updatedAt: 1,
    speakingBotIds: [],
    members: [],
    organizerBotId: null,
    projectDir: null,
    lastMessage: null,
    planningBotId: null,
    openPlan: null,
    replyMode: 'all',
    speakingMode: 'auto',
    ...extra,
  };
}

function input(extra: Partial<CompanionAttentionInput> = {}): CompanionAttentionInput {
  return {
    bots: [],
    remoteBots: [],
    groups: [],
    cloud: EMPTY_COMPANION_CLOUD_SNAPSHOT,
    hiddenRemoteKeys: new Set(),
    pinnedGroups: {},
    unreadByBotId: {},
    unreadGroupIds: new Set(),
    islandActivity: new Map(),
    ...extra,
  };
}

const keys = (value: CompanionAttentionInput) =>
  companionAttentionTargets(value).map((target) => target.key);

describe('companion attention targets', () => {
  it('opens local unread with the canonical direct route and glance identity', () => {
    expect(
      companionAttentionTargets(input({ bots: [localBot('alice')], unreadByBotId: { alice: 2 } })),
    ).toMatchObject([
      {
        kind: 'local-bot',
        key: 'local:alice',
        to: '/bots/alice/session/alice-main',
        state: { botDirectEntry: true },
        canonicalSessionId: 'alice-main',
      },
    ]);
  });

  it.each(['needs-interaction', 'error'] as const)('includes local %s without unread', (phase) => {
    expect(
      keys(
        input({
          bots: [localBot('alice')],
          islandActivity: new Map([
            [
              'alice-main',
              {
                sessionId: 'alice-main',
                phase,
                attention: true,
                compactDetail: '',
                startedAtMs: null,
                lastActivityAtMs: null,
                currentActionSummary: null,
                workflow: null,
                turnGeneration: null,
                gracefulStopState: 'none',
                source: 'live',
              },
            ],
          ]),
        }),
      ),
    ).toEqual(['local:alice']);
  });

  it.each([true, false, undefined])(
    'checks pending choices independently of read local and remote activity (%s)',
    (hasPendingChoice) => {
      const value = input({
        bots: [localBot('alice', { lastMessageRole: 'assistant', hasPendingChoice })],
        remoteBots: [
          remoteBot('bob', {
            hasPendingChoice,
            teammateActivity: { phase: 'idle' },
            lastReplyAt: 1,
            readAt: 1,
          }),
        ],
      });
      expect(keys(value)).toEqual(hasPendingChoice ? ['local:alice', 'remote:mac:bob'] : []);
    },
  );

  it('includes delegation waiting and profile failure but ignores read completion', () => {
    expect(
      keys(
        input({
          bots: [
            localBot('waiting', {
              sessions: [
                {
                  id: 'delegated',
                  title: '',
                  kind: 'worker',
                  role: 'delegation',
                  status: 'active',
                  updatedAt: 1,
                },
              ],
            }),
            localBot('failed', { needsAttention: true }),
            localBot('read'),
          ],
          islandActivity: new Map([
            [
              'delegated',
              {
                sessionId: 'delegated',
                phase: 'needs-interaction',
                attention: true,
                compactDetail: '',
                startedAtMs: null,
                lastActivityAtMs: null,
                currentActionSummary: null,
                workflow: null,
                turnGeneration: null,
                gracefulStopState: 'none',
                source: 'live',
              },
            ],
            [
              'read-main',
              {
                sessionId: 'read-main',
                phase: 'completed',
                attention: false,
                compactDetail: '',
                startedAtMs: null,
                lastActivityAtMs: null,
                currentActionSummary: null,
                workflow: null,
                turnGeneration: null,
                gracefulStopState: 'none',
                source: 'live',
              },
            ],
          ]),
        }),
      ),
    ).toEqual(['local:failed', 'local:waiting']);
  });

  it('filters hidden, archived, deleting and cloud-shadowed local profiles', () => {
    const bots = [
      localBot('hidden', { hiddenAt: 2 }),
      localBot('archived', { status: 'archived' }),
      localBot('deleting', { status: 'deleting' }),
      localBot('shadowed'),
      localBot('elsewhere'),
    ];
    expect(
      keys(
        input({
          bots,
          unreadByBotId: Object.fromEntries(bots.map((bot) => [bot.id, 1])),
          cloud: {
            ...EMPTY_COMPANION_CLOUD_SNAPSHOT,
            enabled: true,
            selfDeviceId: 'pc',
            demotedBotIds: ['shadowed'],
            actors: [
              { id: 'actor', externalId: 'elsewhere', name: '', avatar: null, homeDeviceId: 'mac' },
            ],
          },
        }),
      ),
    ).toEqual([]);
  });

  it.each(['needs-interaction', 'error'] as const)(
    'includes remote %s and unread while hiding selected devices',
    (phase) => {
      expect(
        keys(
          input({
            remoteBots: [
              remoteBot('waiting', { teammateActivity: { phase } }),
              remoteBot('unread', { lastReplyAt: 5, readAt: 1 }),
              remoteBot('hidden', { lastReplyAt: 5, readAt: 1 }),
              remoteBot('archived', { status: 'archived', lastReplyAt: 5, readAt: 1, needsAttention: true }),
              remoteBot('deleting', { status: 'deleting', lastReplyAt: 5, readAt: 1, hasPendingChoice: true }),
              remoteBot('read', { lastReplyAt: 1, readAt: 1 }),
            ],
            hiddenRemoteKeys: new Set(['mac:hidden']),
          }),
        ),
      ).toEqual(['remote:mac:waiting', 'remote:mac:unread']);
    },
  );

  it('merges cloud homes without duplicate or stale-device targets', () => {
    const cloud = {
      ...EMPTY_COMPANION_CLOUD_SNAPSHOT,
      enabled: true,
      selfDeviceId: 'pc',
      actors: [
        { id: 'actor', externalId: 'cloud', name: 'Cloud', avatar: null, homeDeviceId: 'mac' },
        { id: 'other', externalId: 'offline', name: '', avatar: null, homeDeviceId: 'phone' },
      ],
    };
    const value = input({
      cloud,
      remoteBots: [
        remoteBot('cloud', { lastReplyAt: 5, readAt: 1 }),
        remoteBot('cloud', { deviceId: 'stale', lastReplyAt: 5, readAt: 1 }),
      ],
    });
    expect(visibleCompanionTargets(value).map((target) => target.key)).toEqual([
      'remote:mac:cloud',
      'remote:phone:offline',
    ]);
    expect(keys(value)).toEqual(['remote:mac:cloud']);
    expect(keys({ ...value, hiddenRemoteKeys: new Set(['mac:cloud']) })).toEqual([]);
  });

  it('keeps each Cindy device independently addressable and deduplicates identical roster entries', () => {
    const value = input({
      bots: [localBot('cindy', { templateId: 'cindy' })],
      unreadByBotId: { cindy: 1 },
      remoteBots: [
        remoteBot('cindy', { templateId: 'cindy', lastReplyAt: 5, readAt: 1 }),
        remoteBot('cindy', { templateId: 'cindy', lastReplyAt: 5, readAt: 1 }),
        remoteBot('cindy', { templateId: 'cindy', deviceId: 'linux' }),
      ],
    });
    expect(keys(value)).toEqual(['local:cindy', 'remote:mac:cindy']);
    expect(companionAttentionTargets(value)[1]?.to).toBe('/bots/remote/mac/cindy');
    expect(keys({ ...value, unreadByBotId: {} })).toEqual(['remote:mac:cindy']);
  });

  it.each([
    ['all', false, undefined, true],
    ['mentions', true, undefined, true],
    ['mentions', false, undefined, false],
    ['none', true, 'needs-interaction', false],
    ['mentions', false, 'needs-interaction', false],
    ['mentions', false, 'error', false],
  ] as const)(
    'honors group mode %s, mention %s and activity %s',
    (mode, mentioned, phase, expected) => {
      expect(
        keys(
          input({
            groups: [
              group('chat', {
                notificationMode: mode,
                serverUnread: { count: 1, mentioned },
                teammateActivity: phase ? { phase } : undefined,
              }),
            ],
            unreadGroupIds: new Set(['chat']),
          }),
        ),
      ).toEqual(expected ? ['group:chat'] : []);
    },
  );

  it('excludes archived and dissolved groups even when waiting and unread', () => {
    expect(
      keys(
        input({
          groups: [
            group('archived', { archived: true, teammateActivity: { phase: 'needs-interaction' } }),
            group('dissolved', { dissolvedAt: '2026-12-10', teammateActivity: { phase: 'error' } }),
          ],
          unreadGroupIds: new Set(['archived', 'dissolved']),
        }),
      ),
    ).toEqual([]);
  });

  it('ignores group lane permission waits without matching unread or mention, and ignores read groups', () => {
    expect(
      keys(
        input({
          bots: [
            localBot('alice', {
              sessions: [
                { id: 'group-task', title: '', kind: 'group', groupId: 'waiting', updatedAt: 1 },
              ],
            }),
          ],
          groups: [group('waiting', { notificationMode: 'mentions' }), group('read')],
          islandActivity: new Map([
            [
              'group-task',
              {
                sessionId: 'group-task',
                phase: 'needs-interaction',
                attention: true,
                compactDetail: '',
                startedAtMs: null,
                lastActivityAtMs: null,
                currentActionSummary: null,
                workflow: null,
                turnGeneration: null,
                gracefulStopState: 'none',
                source: 'live',
              },
            ],
          ]),
        }),
      ),
    ).toEqual([]);
  });

  it('keeps remote pins ahead of newer unpinned companions and ignores stale pin times', () => {
    const value = input({
      remoteBots: [
        remoteBot('old-pin', { activityAt: 1, pinned: true, pinnedAt: 10 }),
        remoteBot('unread', { activityAt: 100, lastReplyAt: 5, readAt: 1 }),
        remoteBot('stale', { activityAt: 90, pinned: false, pinnedAt: 20 }),
      ],
    });
    expect(visibleCompanionTargets(value).map((target) => target.key)).toEqual([
      'remote:mac:old-pin',
      'remote:mac:unread',
      'remote:mac:stale',
    ]);
  });
  it('orders local and group pins by pin time, then unpinned chats by activity, without mutating inputs', () => {
    const bots = [
      localBot('recent', { lastMessageAt: 90 }),
      localBot('old-pin', { pinnedAt: 10, lastMessageAt: 100 }),
      localBot('new-pin', { pinnedAt: 30, lastMessageAt: 1 }),
    ];
    const value = input({
      bots,
      remoteBots: [remoteBot('remote', { activityAt: 80 })],
      groups: [group('pinned'), group('latest', { createdAt: 200 })],
      pinnedGroups: { pinned: 20 },
    });
    expect(visibleCompanionTargets(value).map((target) => target.key)).toEqual([
      'local:new-pin',
      'group:pinned',
      'local:old-pin',
      'group:latest',
      'local:recent',
      'remote:mac:remote',
    ]);
    expect(bots.map((bot) => bot.id)).toEqual(['recent', 'old-pin', 'new-pin']);
  });
});

describe('companion attention review regressions', () => {
  it('does not treat a disconnected ordinary remote companion as an unread or waiting message', () => {
    expect(
      keys(
        input({
          remoteBots: [
            remoteBot('offline', { online: false }),
            remoteBot('unknown', { online: false, connectionKnown: false }),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it.each(['unread', 'failed', 'needs-interaction', 'error'] as const)(
    'keeps an offline companion eligible when it has %s evidence',
    (signal) => {
      const bot = remoteBot('offline', {
        online: false,
        ...(signal === 'unread' ? { lastReplyAt: 5, readAt: 1 } : {}),
        ...(signal === 'failed' ? { needsAttention: true } : {}),
        ...(signal === 'needs-interaction' || signal === 'error'
          ? { teammateActivity: { phase: signal } }
          : {}),
      });
      expect(keys(input({ remoteBots: [bot] }))).toEqual(['remote:mac:offline']);
    },
  );

  it.each([
    ['all', false, false, false],
    ['all', true, false, true],
    ['mentions', false, true, false],
    ['mentions', true, false, false],
    ['mentions', true, true, true],
    ['none', true, true, false],
  ] as const)(
    'keeps group error projection idle for %s unread=%s mentioned=%s',
    (notificationMode, unread, mentioned, expected) => {
      expect(
        keys(
          input({
            groups: [
              group('chat', {
                notificationMode,
                teammateActivity: { phase: 'error' },
                serverUnread: { count: unread ? 1 : 0, mentioned },
              }),
            ],
            unreadGroupIds: new Set(unread ? ['chat'] : []),
          }),
        ),
      ).toEqual(expected ? ['group:chat'] : []);
    },
  );
});
