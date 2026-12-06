import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { BotProfile } from '../botStore';
import {
  botEntryTarget,
  botOpenRoute,
  companionShortcutRoute,
  BotCanonicalSessionCreateTimeoutError,
  createBotCanonicalSessionWithRetry,
  isRetryableBotCanonicalSessionCreateError,
  resolveHardwareBotNavigationTarget,
  shouldDeferCanonicalBotSessionNavigation,
  withBotCanonicalSessionReadTimeout,
} from '../botNavigation';
import { EMPTY_COMPANION_CLOUD_SNAPSHOT, type CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { createCachedModuleLoader } from '../botRoutePreload';

describe('botEntryTarget', () => {
  const profile = (id: string, extra: Partial<BotProfile> = {}) => ({ id, name: id, status: 'active', createdAt: 1, ...extra }) as BotProfile;
  it.each(['active', 'paused', 'error'] as const)('falls back to the oldest available teammate (%s) without reordering the roster', (status) => {
    const bots = [profile('new', { createdAt: 20 }), profile('old', { status, createdAt: 1 }), profile('middle', { createdAt: 10 })];
    expect(botEntryTarget(bots, 'deleted')?.id).toBe('old');
    expect(botEntryTarget(bots)?.id).toBe('old');
    expect(bots.map(bot => bot.id)).toEqual(['new', 'old', 'middle']);
  });
  it('uses an existing built-in Cindy only as a fallback, without matching names or avatars', () => {
    const bots = [profile('ordinary', { name: 'Cindy' }), profile('builtin', { templateId: 'cindy', name: 'Renamed' })];
    expect(botEntryTarget(bots)?.id).toBe('builtin');
    expect(botEntryTarget(bots, 'ordinary')?.id).toBe('ordinary');
  });
  it('keeps a remembered paused teammate available for recovery', () => {
    expect(botEntryTarget([profile('active'), profile('paused', { status: 'paused' })], 'paused')?.id).toBe('paused');
  });
  it('excludes archived and deleting teammates even if remembered or built-in', () => {
    expect(botEntryTarget([profile('archived', { status: 'archived' }), profile('cindy', { status: 'deleting', templateId: 'cindy' })], 'cindy')).toBeNull();
    expect(botEntryTarget([])).toBeNull();
  });
});

// Sidebar opens used to always pass through /bots/:botId (spinner + session read)
// before the chat. Only a healthy main chat may skip it; every case the Bot page
// validates or repairs (cindy-bots-runtime §3.1) must keep going there.
describe('botOpenRoute', () => {
  const main = (status: 'active' | 'archived' | 'deleted') => ({ id: 'main', kind: 'chat', role: 'canonical', status, title: '', updatedAt: 1 });
  const bot = (extra: Partial<BotProfile> = {}) =>
    ({ id: 'bot-1', name: 'B', status: 'active', canonicalSessionId: 'main', sessions: [main('active')], ...extra }) as BotProfile;
  // #15768, unit. A task-slot index or display-name lookup picks the wrong
  // conversation after reordering or renaming two independently bound Buddies.
  it('uses the bound profile’s existing main chat after a rename and reorder', () => {
    const first = bot({ id: 'alpha', name: 'Before' });
    const second = bot({ id: 'beta', name: 'After',
      sessions: [{ ...first.sessions[0]!, id: 'main-b' }] });
    const roster = [second, { ...first, name: 'After', sessions: [
      { ...first.sessions[0]!, id: 'newer-task', role: 'history' }, ...first.sessions,
    ] } satisfies BotProfile];
    expect(companionShortcutRoute(roster, 'alpha')?.to).toBe('/bots/alpha/session/main');
    expect(companionShortcutRoute(roster, 'beta')?.to).toBe('/bots/beta/session/main-b');
    expect(companionShortcutRoute(roster, 'deleted')).toBeNull();
    expect(companionShortcutRoute([bot({ sessions: [] })], 'bot-1')).toBeNull();
  });
  it('opens a healthy main chat directly, marked as a direct entry', () => {
    expect(botOpenRoute(bot())).toEqual({ to: '/bots/bot-1/session/main', state: { botDirectEntry: true } });
  });
  it.each([
    ['no main chat link', bot({ sessions: [] })],
    ['an archived main chat', bot({ sessions: [main('archived')] as BotProfile['sessions'] })],
    ['a deleted main chat', bot({ sessions: [main('deleted')] as BotProfile['sessions'] })],
    ['a paused profile', bot({ status: 'paused' })],
    ['a pending invitation without a main chat pointer', bot({ canonicalSessionId: undefined, invitation: { stage: 'welcome' } as BotProfile['invitation'] })],
  ])('keeps the Bot page hand-off for %s', (_case, input) => {
    expect(botOpenRoute(input)).toEqual({ to: '/bots/bot-1' });
  });
});

// Unit, hardware key navigation resolver. Covers cross-computer bindings, cloud home migration,
// revoked peers, and paused local buddies matching sidebar click behavior.
describe('resolveHardwareBotNavigationTarget', () => {
  const main = { id: 'main', kind: 'chat', role: 'canonical', status: 'active', title: '', updatedAt: 1 };
  const profile = (id: string, extra: Partial<BotProfile> = {}) =>
    ({ id, name: id, enabled: true, status: 'active', canonicalSessionId: 'main', sessions: [main], createdAt: 1, ...extra }) as BotProfile;
  const cloud = (extra: Partial<CompanionCloudSnapshot> = {}): CompanionCloudSnapshot => ({
    ...EMPTY_COMPANION_CLOUD_SNAPSHOT,
    enabled: true,
    selfDeviceId: 'this-mac',
    ...extra,
  });

  it('opens active local buddies directly and paused local buddies via /bots/:id', () => {
    const localBots = [
      profile('active-1'),
      profile('paused-1', { enabled: false, status: 'paused' }),
      profile('archived-1', { status: 'archived' }),
    ];
    expect(resolveHardwareBotNavigationTarget({ botId: 'active-1' }, { localBots, cloud: EMPTY_COMPANION_CLOUD_SNAPSHOT, revokedDeviceIds: new Set() }))
      .toEqual({ to: '/bots/active-1/session/main', state: { botDirectEntry: true } });
    expect(resolveHardwareBotNavigationTarget({ botId: 'paused-1' }, { localBots, cloud: EMPTY_COMPANION_CLOUD_SNAPSHOT, revokedDeviceIds: new Set() }))
      .toEqual({ to: '/bots/paused-1' });
    expect(resolveHardwareBotNavigationTarget({ botId: 'archived-1' }, { localBots, cloud: EMPTY_COMPANION_CLOUD_SNAPSHOT, revokedDeviceIds: new Set() }))
      .toBeNull();
  });

  it('follows a cloud buddy whose home moved to another computer and routes explicit remote bindings safely', () => {
    const cloudState = cloud({
      demotedBotIds: ['cloud-bot'],
      actors: [
        { id: 'a1', externalId: 'cloud-bot', name: 'Cloud Buddy', avatar: null, homeDeviceId: 'studio-mac' },
        { id: 'a2', externalId: 'returned-bot', name: 'Back Here', avatar: null, homeDeviceId: 'this-mac' },
      ],
    });
    const localBots = [profile('cloud-bot'), profile('returned-bot')];
    expect(resolveHardwareBotNavigationTarget({ botId: 'cloud-bot' }, { localBots, cloud: cloudState, revokedDeviceIds: new Set() }))
      .toEqual({ to: '/bots/remote/studio-mac/cloud-bot' });
    expect(resolveHardwareBotNavigationTarget({ botId: 'cindy-default', deviceId: 'mini-mac' }, { localBots, cloud: cloudState, revokedDeviceIds: new Set() }))
      .toEqual({ to: '/bots/remote/mini-mac/cindy-default' });
    expect(resolveHardwareBotNavigationTarget({ botId: 'cindy-default', deviceId: 'mini-mac' }, { localBots, cloud: cloudState, revokedDeviceIds: new Set(['mini-mac']) }))
      .toBeNull();
    expect(resolveHardwareBotNavigationTarget({ botId: 'returned-bot', deviceId: 'old-mac' }, { localBots, cloud: cloudState, revokedDeviceIds: new Set() }))
      .toEqual({ to: '/bots/returned-bot/session/main', state: { botDirectEntry: true } });
  });

  it('routes stale remote bindings to local recovery on selfDeviceId and preserves B->C, paused return, same-ID, and revocation semantics', () => {
    const cloudState = cloud({
      selfDeviceId: 'mac-a',
      demotedBotIds: ['cloud-recovery'],
      actors: [
        { id: 'a1', externalId: 'cloud-bc', name: 'CloudBC', avatar: null, homeDeviceId: 'mac-c' },
        { id: 'a2', externalId: 'cloud-back-local', name: 'CloudLocal', avatar: null, homeDeviceId: 'mac-a' },
        { id: 'a3', externalId: 'cloud-back-paused', name: 'CloudPaused', avatar: null, homeDeviceId: 'mac-a' },
        { id: 'a4', externalId: 'cloud-recovery', name: 'CloudRecovery', avatar: null, homeDeviceId: 'mac-a' },
      ],
    });
    const localBots = [
      profile('cloud-back-local'),
      profile('cloud-back-paused', { enabled: false, status: 'paused' }),
      profile('cloud-recovery'),
      profile('cindy-default', { name: 'Cindy' }),
    ];

    // Exact cloud-recovery fixture: binding still points to B while home returned to A needing recovery (without re-saving).
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cloud-recovery', deviceId: 'mac-b' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set() },
      ),
    ).toEqual({ to: '/bots/remote/mac-a/cloud-recovery' });
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cloud-recovery' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set() },
      ),
    ).toEqual({ to: '/bots/remote/mac-a/cloud-recovery' });
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cloud-recovery', deviceId: 'mac-b' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set(['mac-a']) },
      ),
    ).toBeNull();

    // Real remote B -> C migration, migrated-back active/paused, and same-ID local vs remote separation.
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cloud-bc', deviceId: 'mac-b' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set(['mac-b']) },
      ),
    ).toEqual({ to: '/bots/remote/mac-c/cloud-bc' });
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cloud-bc', deviceId: 'mac-b' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set(['mac-c']) },
      ),
    ).toBeNull();
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cloud-back-local', deviceId: 'mac-b' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set() },
      ),
    ).toEqual({ to: '/bots/cloud-back-local/session/main', state: { botDirectEntry: true } });
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cloud-back-paused', deviceId: 'mac-b' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set() },
      ),
    ).toEqual({ to: '/bots/cloud-back-paused' });
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cindy-default' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set() },
      ),
    ).toEqual({ to: '/bots/cindy-default/session/main', state: { botDirectEntry: true } });
    expect(
      resolveHardwareBotNavigationTarget(
        { botId: 'cindy-default', deviceId: 'mac-b' },
        { localBots, cloud: cloudState, revokedDeviceIds: new Set() },
      ),
    ).toEqual({ to: '/bots/remote/mac-b/cindy-default' });
  });
});

describe('shouldDeferCanonicalBotSessionNavigation', () => {
  it.each([
    ['Bot settings are open', { settingsOpen: true, addRequested: false }],
    [
      'a legacy ?add=1 deep link is still being redirected to the roster page',
      { settingsOpen: false, addRequested: true },
    ],
  ])('defers navigation while %s', (_label, input) => {
    expect(shouldDeferCanonicalBotSessionNavigation(input)).toBe(true);
  });

  it('allows canonical Session navigation once nothing is competing for the main area', () => {
    expect(
      shouldDeferCanonicalBotSessionNavigation({
        settingsOpen: false,
        addRequested: false,
      }),
    ).toBe(false);
  });
});

describe('Bot canonical Session creation retry', () => {
  it('retries a transient local DB readiness failure', async () => {
    const create = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockResolvedValueOnce('session-1');

    await expect(
      createBotCanonicalSessionWithRetry(create, {
        retryDelaysMs: [0],
        wait: async () => undefined,
      }),
    ).resolves.toBe('session-1');
    expect(create).toHaveBeenCalledTimes(2);
    expect(isRetryableBotCanonicalSessionCreateError(new Error('DbClient not ready'))).toBe(true);
  });

  it('bounds a hung IPC attempt before retrying it', async () => {
    const create = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce('session-1');

    await expect(
      createBotCanonicalSessionWithRetry(create, {
        attemptTimeoutMs: 1,
        retryDelaysMs: [0],
        wait: async () => undefined,
      }),
    ).resolves.toBe('session-1');
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('surfaces a timeout after the bounded retry budget is exhausted', async () => {
    const create = vi.fn<() => Promise<string>>(() => new Promise(() => undefined));

    await expect(
      createBotCanonicalSessionWithRetry(create, {
        attemptTimeoutMs: 1,
        retryDelaysMs: [],
      }),
    ).rejects.toBeInstanceOf(BotCanonicalSessionCreateTimeoutError);
  });

  it('bounds a canonical session metadata read', async () => {
    await expect(
      withBotCanonicalSessionReadTimeout(() => new Promise(() => undefined), 1),
    ).rejects.toBeInstanceOf(BotCanonicalSessionCreateTimeoutError);
  });
});

describe('伙伴创建兼容旧创建链接', () => {
  const router = readFileSync(resolve(__dirname, '..', '..', '..', 'router.tsx'), 'utf8');
  const home = readFileSync(resolve(__dirname, '..', 'BotsHomeView.tsx'), 'utf8');
  const sidebar = readFileSync(resolve(__dirname, '..', 'TeammatesSection.tsx'), 'utf8');

  it('挂在 /bots/roster,且静态段排在 :botId 之前', () => {
    expect(router).toMatch(/path: 'roster',\s*lazy: \(\) => import\('@\/features\/bots\/BotRosterView'\)/);
    expect(router.indexOf("path: 'roster'")).toBeLessThan(router.indexOf("path: ':botId'"));
  });

  it('空态不堆叠卖点卡', () => {
    // 四张功能卖点卡整体删除:它用产品内部术语介绍一个靠「挑一个合拍的」就能懂的东西。
    expect(home).not.toContain('emptyBenefits');
    expect(home).not.toContain('AddBotDialog');
  });

  it('旧 ?add=1 深链进入同一个创建入口', () => {
    expect(home).toContain("navigate('/bots/roster', { replace: true })");
  });

  it('侧栏加号复用同一个创建弹窗入口', () => {
    expect(sidebar).not.toContain('?add=1');
    // 伙伴段头的加号与空态入口都走同一个创建菜单。
    expect(sidebar).toContain('<BotCreateMenu variant="header" />');
    expect(sidebar).toContain("<BotCreateMenu label={t('bots.add')} />");
  });
});

describe('Bot task creation cannot leave navigation permanently gated', () => {
  const home = readFileSync(resolve(__dirname, '..', 'BotsHomeView.tsx'), 'utf8');

  it('releases the in-flight attempt token when the settings route takes over', () => {
    expect(home).toContain('creatingBotRef.current?.token === attemptToken');
    expect(home).toContain('creatingBotRef.current = null');
  });

  it('retries canonical creation instead of renewing a missing Session', () => {
    expect(home).toContain('retryCanonicalSessionCreation(selectedBot)');
    expect(home).not.toContain('onClick={() => void renewBotSession(selectedBot)}');
  });

  it('does not gate canonical navigation on a separate hydration flag', () => {
    expect(home).not.toContain('renewCheckedBotId !== selectedBot.id');
  });
});

describe('Bot task route recovery', () => {
  const source = readFileSync(resolve(__dirname, '..', 'BotSessionView.tsx'), 'utf8');

  // Retryable load failures are exercised through the rendered BotSessionView
  // in botIslandVisibility.test.tsx. Valid stale URLs may redirect to their task.

  // Roster-fed @ candidates and the unread boundary are exercised through the rendered
  // BotSessionView (botSessionPresentation / botSessionRead), without a second `bots.list`.
  it('passes the live Bot roster and the teammate identity into the shared task composer', () => {
    expect(source).toContain('botMentions={mentions}');
    expect(source).toContain('botIdentity={chatIdentity ?? gate.identity}');
    // The live identity is wrapped with canonicalChat so only the main private chat offers add-to-group.
    expect(source).toContain('{ ...(identity ?? gateIdentity), canonicalChat }');
    expect(source).toContain('botUnreadBoundaryAt={gate.unreadBoundaryAt}');
  });

  // Archived transcript identity/read-only coverage lives in the rendered
  // BotHistorySessionView cases in botSessionPresentation.test.tsx.

  it('keeps welcome delivery out of the renderer navigation projection', () => {
    // 欢迎语由 main 在创建伙伴和持久任务关系的同一边界内落库。URL 只负责
    // 校验归属与展示，不能因为打开页面再产生一次消息写入。
    expect(source).not.toContain('deliverPendingBotWelcome');
    expect(source).not.toContain('messageService.create');
    expect(source).toContain("if (gate.kind !== 'ready'");
  });
});

describe('createCachedModuleLoader', () => {
  it('deduplicates concurrent loads and clears the cache after failure so retries succeed', async () => {
    let attempt = 0;
    const importer = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('transient chunk error');
      return { loaded: attempt };
    });
    const loader = createCachedModuleLoader(importer);

    await expect(loader.load()).rejects.toThrow('transient chunk error');
    expect(importer).toHaveBeenCalledTimes(1);

    const [first, second] = await Promise.all([loader.load(), loader.load()]);
    expect(first).toBe(second);
    expect(first).toEqual({ loaded: 2 });
    expect(importer).toHaveBeenCalledTimes(2);

    loader.preload();
    expect(importer).toHaveBeenCalledTimes(2);
  });
});
