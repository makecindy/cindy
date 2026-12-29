import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
const state = vi.hoisted(() => ({ rows: [] as unknown[][], ownerRoot: '', prepared: [] as unknown[] }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({
  drizzle: { select: () => {
    const q: Record<string, unknown> = {};
    for (const method of ['from', 'innerJoin', 'where', 'orderBy']) q[method] = () => q;
    q.limit = async () => state.rows.shift() ?? [];
    return q;
  } },
  tx: async (_name: string, payload: unknown) => { state.prepared.push(payload); },
}) }));
vi.mock('../../ownerContext.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../ownerContext.js')>(),
  ownerScopedPath: () => state.ownerRoot,
}));
import { hydrateBotProfileRuntime } from '../botProfileRuntime';
import { prepareBotWorkspaceRuntime } from '../botWorkspaceRuntime.js';
import { botRuntimeRefreshNeedsReplacement } from '../botCompactRuntimeRefresh';
import { chatGroupLaneRouteKey, groupLaneGuestPolicy, isReadOnlyProjectGroupLane, parseBotGroupPlanRouteKey } from '../../../shared/botGroupChat';
import { DEFAULT_GROUP_BOT_SETTINGS } from '../../../shared/groupBotSettings';
import type { MakerSessionCreateOpts } from '../sessionRequest';

it('keeps different group grants and guest policies in distinct model histories', () => {
  const keys = ['owner', 'chat', 'tools'].flatMap(mode => [1, 2].map(revision => chatGroupLaneRouteKey('group', { mode: mode as 'owner' | 'chat' | 'tools', revision })));
  expect(new Set(keys).size).toBe(6);
  for (const key of keys) expect(parseBotGroupPlanRouteKey(`${key}:plan:arrangement`)).toEqual({ groupId: 'group', planId: 'arrangement' });
  expect(parseBotGroupPlanRouteKey('group:group:plan:legacy')).toEqual({ groupId: 'group', planId: 'legacy' });

  const roKey = chatGroupLaneRouteKey('group', { mode: 'tools', revision: 2, guestPolicy: 'ro' });
  const autoKey = chatGroupLaneRouteKey('group', { mode: 'tools', revision: 2, guestPolicy: 'auto' });
  const fullKey = chatGroupLaneRouteKey('group', { mode: 'tools', revision: 2, guestPolicy: 'full' });
  expect(new Set([roKey, autoKey, fullKey]).size).toBe(3);
  expect(groupLaneGuestPolicy(roKey)).toBe('ro');
  expect(groupLaneGuestPolicy(autoKey)).toBe('auto');
  expect(groupLaneGuestPolicy(fullKey)).toBe('full');
  expect(isReadOnlyProjectGroupLane(roKey)).toBe(true);
  expect(isReadOnlyProjectGroupLane(autoKey)).toBe(false);
});

describe('chat-only group runtime', () => {
  it.each([
    'group:test:access:chat:2',
    'group:test:access:chat:2:plan:one',
    'group:test:access:chat:2:thread:root',
    'group:test:access:chat:2:mask:human',
    'group:test:access:chat:2:mask:human:thread:root',
    'group:test:access:chat:2:mask:human:personal-digest',
  ])('keeps %s free of owner USER.md, memory, home and skills while preserving SOUL and workspace rules', async routeKey => {
    state.rows = [
      [{ botId: 'bot', role: 'group', routeKey, profileVersion: 1 }],
      [{ displayName: 'Companion', description: 'Public assistant' }],
      [{ identitySource: 'COMPANION_SOUL_RULES', capabilitiesJson: JSON.stringify({ memory: true, userContextSource: 'PRIVATE_USER', skills: ['private-skill'], mcpMode: 'inherit', toolsetMode: 'inherit' }) }],
      [],
    ];
    const deps = {
      readMemoryIndex: vi.fn(async () => 'PRIVATE_MEMORY'),
      listOwnSkills: vi.fn(),
      readProfileFolder: vi.fn(async () => ({
        homeDir: '/private/home',
        systemPromptOverride: 'PRIVATE_OVERRIDE',
        workspaceRules: 'WORKSPACE_AGENTS_RULE: Answer briefly.',
        coreMemorySummary: 'COMPANION_CORE_MEMORY',
      })),
      listTeammates: vi.fn(),
      listToolsets: vi.fn(),
      listSkills: vi.fn(async () => [{ name: 'private-skill', path: '/private/SKILL.md', enabled: true }]),
      listMcpServers: vi.fn(async () => [{ name: 'private-mcp', source: 'custom' as const, available: true }]),
      getUserName: vi.fn(() => 'PRIVATE_OWNER_NAME'),
      readGroupBotSettings: vi.fn(() => ({
        ...DEFAULT_GROUP_BOT_SETTINGS,
        systemPrompt: 'GROUP_RULE: Only answer Cindy questions.',
        allowGuestMemory: false,
      })),
    };
    const opts = { id: 'test', agentKind: 'pi', workingDir: '/isolated/group', model: 'test', extraDirs: ['/private'], writableDirs: ['/private'], makerMemoryIndexSnapshot: 'STALE_MEMORY' } as MakerSessionCreateOpts;
    const snapshot = await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(snapshot?.resolutionStatus).toBe('applied');
    for (const read of [deps.readMemoryIndex, deps.listOwnSkills, deps.listTeammates, deps.listToolsets]) expect(read).not.toHaveBeenCalled();
    expect(opts.makerMemoryEnabled).toBe(false);
    expect(opts.extraDirs).toEqual([]);
    expect(opts.writableDirs).toEqual([]);
    expect(opts.botRuntimeProfile?.skillPolicy.configured).toEqual([]);
    expect(opts.botRuntimeProfile?.mcpPolicy.configured).toEqual([]);
    expect(opts.botRuntimeProfile?.toolsetPolicy.configured).toEqual([]);
    const prompt = [opts.botProfilePrompt, opts.botUserProfilePrompt, opts.botProfileContextPrompt, opts.makerMemoryIndexSnapshot].join('\n');
    expect(prompt).toContain('COMPANION_SOUL_RULES');
    expect(prompt).toContain('WORKSPACE_AGENTS_RULE: Answer briefly.');
    expect(prompt).toContain('GROUP_RULE: Only answer Cindy questions.');
    expect(prompt).not.toContain('COMPANION_CORE_MEMORY');
    expect(prompt).not.toMatch(/PRIVATE_|STALE_MEMORY|\/private\/home/);
  });

  it('injects companion core memory read-only in chat-only lanes only when allowGuestMemory is enabled', async () => {
    state.rows = [
      [{ botId: 'bot', role: 'group', routeKey: 'group:test:access:chat:2', profileVersion: 1 }],
      [{ displayName: 'Companion', description: 'Public assistant' }],
      [{ identitySource: 'COMPANION_SOUL', capabilitiesJson: JSON.stringify({ memory: true, userContextSource: 'PRIVATE_USER' }) }],
      [],
    ];
    const deps = {
      readProfileFolder: vi.fn(async () => ({
        homeDir: '/private/home',
        systemPromptOverride: 'PRIVATE_OVERRIDE',
        workspaceRules: 'WORKSPACE_AGENTS_RULE',
        coreMemorySummary: 'COMPANION_SHARED_FAQ_MEMORY',
      })),
      readGroupBotSettings: vi.fn(() => ({
        ...DEFAULT_GROUP_BOT_SETTINGS,
        allowGuestMemory: true,
      })),
    };
    const opts = { id: 'test', agentKind: 'pi', workingDir: '/isolated/group', model: 'test' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.makerMemoryEnabled).toBe(false);
    expect(opts.botProfileContextPrompt).toContain('Teammate Memory (Read-Only)');
    expect(opts.botProfileContextPrompt).toContain('COMPANION_SHARED_FAQ_MEMORY');
    expect(opts.botUserProfilePrompt).not.toContain('PRIVATE_USER');
  });
});

describe('read-only bound project guest lane (:policy:ro)', () => {
  beforeEach(async () => { state.ownerRoot = await mkdtemp(path.join(tmpdir(), 'cindy-group-privacy-')); });
  afterEach(async () => { await rm(state.ownerRoot, { recursive: true, force: true }); });

  it('enforces hard readOnlyTools, ask permission, no writes/skills/MCP, and mounts linked projects in follow mode', async () => {
    const routeKey = chatGroupLaneRouteKey('test', { mode: 'tools', revision: 3, guestPolicy: 'ro' });
    state.rows = [
      [{ botId: 'bot', role: 'group', routeKey, profileVersion: 1 }],
      [{ displayName: 'Ask Cindy', description: 'Support bot' }],
      [{ identitySource: 'ASK_CINDY_SOUL', capabilitiesJson: JSON.stringify({ memory: true, permissions: 'trusted', userContextSource: 'PRIVATE_USER', skills: ['private-skill'], mcpMode: 'inherit', toolsetMode: 'inherit' }) }],
      [],
    ];
    const deps = {
      readMemoryIndex: vi.fn(async () => 'PRIVATE_MEMORY'),
      listOwnSkills: vi.fn(),
      listTeammates: vi.fn(),
      listToolsets: vi.fn(),
      listLinkedProjectDirs: vi.fn(async () => ['/repos/cindy', '/repos/cindy-official-plugins']),
      readProfileFolder: vi.fn(async () => ({
        homeDir: '/private/home',
        systemPromptOverride: 'PRIVATE_OVERRIDE',
        workspaceRules: 'BRIEF_ONLY_RULE',
        coreMemorySummary: 'PRODUCT_FAQ_MEMORY',
      })),
      listSkills: vi.fn(async () => [{ name: 'private-skill', path: '/private/SKILL.md', enabled: true }]),
      listMcpServers: vi.fn(async () => [{ name: 'private-mcp', source: 'custom' as const, available: true }]),
      readGroupBotSettings: vi.fn(() => ({
        ...DEFAULT_GROUP_BOT_SETTINGS,
        projectMode: 'follow' as const,
        guestPermission: 'read-only-project' as const,
        allowGuestMemory: true,
        systemPrompt: 'Only answer Cindy product questions.',
      })),
    };
    const opts = {
      id: 'ro-test',
      agentKind: 'codex',
      workingDir: '/repos/cindy',
      model: 'gpt-5',
      permissionMode: 'bypassPermissions',
      extraDirs: ['/private/leak'],
      writableDirs: ['/private/leak'],
    } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.readOnlyTools).toBe(true);
    expect(opts.permissionMode).toBe('ask');
    expect(opts.makerMemoryEnabled).toBe(false);
    expect(opts.writableDirs).toEqual([]);
    expect(opts.extraDirs).toEqual([path.join(state.ownerRoot, 'bot-groups/test/attachments'), '/repos/cindy-official-plugins']);
    expect(opts.botRuntimeProfile?.skillPolicy.configured).toEqual([]);
    expect(opts.botRuntimeProfile?.mcpPolicy.configured).toEqual([]);
    expect(opts.botRuntimeProfile?.toolsetPolicy.configured).toEqual([]);
    expect(opts.botProfilePrompt).toContain('ASK_CINDY_SOUL');
    expect(opts.botProfileContextPrompt).toContain('Only answer Cindy product questions.');
    expect(opts.botProfileContextPrompt).toContain('BRIEF_ONLY_RULE');
    expect(opts.botProfileContextPrompt).toContain('PRODUCT_FAQ_MEMORY');
    expect(opts.botProfileContextPrompt).toContain('Read-only project mode');
    expect(opts.botUserProfilePrompt).not.toContain('PRIVATE_USER');
  });

  it('does not mount companion linked projects when group pins a specific project', async () => {
    const routeKey = chatGroupLaneRouteKey('test', { mode: 'tools', revision: 3, guestPolicy: 'ro' });
    state.rows = [
      [{ botId: 'bot', role: 'group', routeKey, profileVersion: 1 }],
      [{ displayName: 'Ask Cindy', description: 'Support bot' }],
      [{ identitySource: 'ASK_CINDY_SOUL', capabilitiesJson: JSON.stringify({ memory: true }) }],
      [],
    ];
    const deps = {
      listLinkedProjectDirs: vi.fn(async () => ['/repos/other-linked']),
      readProfileFolder: vi.fn(async () => ({
        homeDir: '/private/home',
        systemPromptOverride: '',
        workspaceRules: '',
        coreMemorySummary: '',
      })),
      readGroupBotSettings: vi.fn(() => ({
        ...DEFAULT_GROUP_BOT_SETTINGS,
        projectMode: 'project' as const,
        projectDir: '/repos/pinned',
        guestPermission: 'read-only-project' as const,
      })),
    };
    const opts = {
      id: 'ro-pinned',
      agentKind: 'codex',
      workingDir: '/repos/pinned',
      model: 'gpt-5',
    } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.readOnlyTools).toBe(true);
    expect(opts.extraDirs).toEqual([path.join(state.ownerRoot, 'bot-groups/test/attachments')]);
    expect(deps.listLinkedProjectDirs).not.toHaveBeenCalled();
  });

  it('lets the guest lane read only this group\'s attachment folder besides its projects', async () => {
    const routeKey = chatGroupLaneRouteKey('feedback-group', { mode: 'tools', revision: 3, guestPolicy: 'ro' });
    state.rows = [
      [{ botId: 'bot', role: 'group', routeKey, profileVersion: 1 }],
      [{ displayName: 'Ask Cindy', description: 'Support bot' }],
      [{ identitySource: 'ASK_CINDY_SOUL', capabilitiesJson: JSON.stringify({ memory: true }) }],
      [],
    ];
    const deps = {
      listLinkedProjectDirs: vi.fn(async () => ['/repos/cindy-official-plugins']),
      readProfileFolder: vi.fn(async () => ({
        homeDir: '/private/home',
        systemPromptOverride: '',
        workspaceRules: '',
        coreMemorySummary: '',
      })),
      readGroupBotSettings: vi.fn(() => ({
        ...DEFAULT_GROUP_BOT_SETTINGS,
        projectMode: 'follow' as const,
        guestPermission: 'read-only-project' as const,
      })),
    };
    const opts = {
      id: 'ro-attachments',
      agentKind: 'codex',
      workingDir: '/repos/cindy',
      model: 'gpt-5',
      extraDirs: ['/private/leak'],
      writableDirs: ['/private/leak'],
    } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.readOnlyTools).toBe(true);
    expect(opts.writableDirs).toEqual([]);
    expect(opts.extraDirs).toEqual([path.join(state.ownerRoot, 'bot-groups/feedback-group/attachments'), '/repos/cindy-official-plugins']);
  });
});

describe('group project lane companion continuity', () => {
  it('injects workspace AGENTS.md and companion core memory summary when running in a group project folder', async () => {
    state.rows = [
      [{ botId: 'bot', role: 'group', routeKey: 'group:test:access:owner:1', profileVersion: 1 }],
      [{ displayName: 'Ask Cindy', description: 'Support bot' }],
      [{ identitySource: 'ASK_CINDY_SOUL', capabilitiesJson: JSON.stringify({ memory: true, projectMode: true }) }],
      [],
    ];
    const deps = {
      readProfileFolder: vi.fn(async () => ({
        homeDir: '/tmp/bots/bot',
        systemPromptOverride: '',
        workspaceRules: 'AGENTS_SHORT_REPLIES_ONLY',
        coreMemorySummary: 'COMPANION_DURABLE_MEMORY_SUMMARY',
      })),
      readGroupBotSettings: vi.fn(() => ({
        ...DEFAULT_GROUP_BOT_SETTINGS,
        systemPrompt: 'Keep replies under 3 lines.',
      })),
    };
    const opts = {
      id: 'owner-proj',
      agentKind: 'codex',
      workingDir: '/repos/cindy',
      workspaceKind: 'project',
      model: 'gpt-5',
    } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.botProfileContextPrompt).toContain('Keep replies under 3 lines.');
    expect(opts.botProfileContextPrompt).toContain('AGENTS_SHORT_REPLIES_ONLY');
    expect(opts.botProfileContextPrompt).toContain('COMPANION_DURABLE_MEMORY_SUMMARY');
  });

  it('caps :policy:auto guest lane permissionMode below bypassPermissions and strips USER.md', async () => {
    const routeKey = chatGroupLaneRouteKey('test', { mode: 'tools', revision: 4, guestPolicy: 'auto' });
    state.rows = [
      [{ botId: 'bot', role: 'group', routeKey, profileVersion: 1 }],
      [{ displayName: 'Ask Cindy', description: 'Support bot' }],
      [{ identitySource: 'ASK_CINDY_SOUL', capabilitiesJson: JSON.stringify({ memory: true, permissions: 'trusted', userContextSource: 'PRIVATE_USER' }) }],
      [],
    ];
    const deps = {
      readProfileFolder: vi.fn(async () => ({
        homeDir: '/tmp/bots/bot',
        systemPromptOverride: '',
        workspaceRules: 'WORKSPACE_RULE',
        coreMemorySummary: '',
      })),
      getUserName: vi.fn(() => 'PRIVATE_OWNER_NAME'),
    };
    const opts = {
      id: 'guest-auto',
      agentKind: 'codex',
      workingDir: '/repos/cindy',
      workspaceKind: 'project',
      permissionMode: 'bypassPermissions',
      model: 'gpt-5',
    } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.permissionMode).toBe('auto');
    expect(opts.botUserProfilePrompt).not.toContain('PRIVATE_USER');
    expect(opts.botUserProfilePrompt).not.toContain('PRIVATE_OWNER_NAME');
  });

  it.each(['auto', 'full'] as const)('keeps teammate memory off a :policy:%s guest lane unless allowGuestMemory is on', async guestPolicy => {
    const run = async (allowGuestMemory: boolean) => {
      state.rows = [
        [{ botId: 'bot', role: 'group', routeKey: chatGroupLaneRouteKey('test', { mode: 'tools', revision: 4, guestPolicy }), profileVersion: 1 }],
        [{ displayName: 'Ask Cindy', description: 'Support bot' }],
        [{ identitySource: 'ASK_CINDY_SOUL', capabilitiesJson: JSON.stringify({ memory: true, permissions: 'trusted' }) }],
        [],
      ];
      const deps = {
        readMemoryIndex: vi.fn(async () => 'PRIVATE_MEMORY'),
        readGroupBotSettings: vi.fn(() => ({ ...DEFAULT_GROUP_BOT_SETTINGS, guestPermission: guestPolicy === 'auto' ? 'auto' as const : 'same-as-owner' as const, allowGuestMemory })),
      };
      const opts = { id: `guest-${guestPolicy}`, agentKind: 'codex', workingDir: '/repos/cindy', workspaceKind: 'project', model: 'gpt-5', makerMemoryIndexSnapshot: 'STALE_MEMORY' } as MakerSessionCreateOpts;
      await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
      return { opts, deps };
    };
    const denied = await run(false);
    expect(denied.opts.makerMemoryEnabled).toBe(false);
    expect(denied.opts.makerMemoryScopeKey).toBeUndefined();
    expect(denied.deps.readMemoryIndex).not.toHaveBeenCalled();
    expect([denied.opts.botProfilePrompt, denied.opts.botProfileContextPrompt, denied.opts.makerMemoryIndexSnapshot].join('\n'))
      .not.toMatch(/PRIVATE_MEMORY|STALE_MEMORY/);

    const allowed = await run(true);
    expect(allowed.opts.makerMemoryEnabled).toBe(true);
    expect(allowed.opts.makerMemoryIndexSnapshot).toContain('PRIVATE_MEMORY');
  });
});

describe('bound group project instructions', () => {
  beforeEach(async () => { state.ownerRoot = await mkdtemp(path.join(tmpdir(), 'cindy-group-project-rules-')); });
  afterEach(async () => { await rm(state.ownerRoot, { recursive: true, force: true }); });

  const lanes = [
    { name: 'read-only guest', mode: 'tools', guestPolicy: 'ro', capabilities: { projectMode: true } },
    { name: 'legacy owner, projectMode unset', mode: 'owner', guestPolicy: undefined, capabilities: {} },
    { name: 'legacy owner, projectMode false', mode: 'owner', guestPolicy: undefined, capabilities: { projectMode: false } },
    { name: 'chat-only guest', mode: 'chat', guestPolicy: undefined, capabilities: { projectMode: true } },
  ] as const;

  it.each((['pi', 'codex', 'claude-code'] as const).flatMap(agentKind => lanes.map(lane => ({ agentKind, ...lane }))))(
    'scopes project rules to the $name lane on $agentKind', async ({ agentKind, mode, guestPolicy, capabilities }) => {
      const project = path.join(state.ownerRoot, 'bound-project');
      const projectRule = 'PROJECT_RULE_CANARY: Use the public API names.';
      await mkdir(project);
      await writeFile(path.join(project, 'AGENTS.md'), projectRule);
      const routeKey = chatGroupLaneRouteKey('test', { mode, guestPolicy, revision: 1 });
      const link = { botId: 'bot', role: 'group', routeKey, profileVersion: 1 };
      state.rows = [
        [link],
        [{ workingDir: project, workspaceKind: 'project', projectDir: project }],
        [link],
        [{ status: 'active', displayName: 'Companion', description: 'Support bot' }],
        [{ identitySource: 'COMPANION_SOUL', capabilitiesJson: JSON.stringify({ memory: false, ...capabilities }) }],
        [],
      ];
      const opts: MakerSessionCreateOpts = { id: 'lane', agentKind, workingDir: project, model: 'fixture', permissionMode: 'bypassPermissions' };
      await prepareBotWorkspaceRuntime(opts, { ownerUserDataPath: () => state.ownerRoot });
      await hydrateBotProfileRuntime(opts, {
        readProfileFolder: async () => ({ homeDir: path.join(state.ownerRoot, 'companion'), systemPromptOverride: '' }),
        readGroupBotSettings: () => ({
          ...DEFAULT_GROUP_BOT_SETTINGS, projectMode: 'project', projectDir: project,
          guestPermission: guestPolicy === 'ro' ? 'read-only-project' : 'chat',
        }),
      }, { persistSnapshot: false });

      const context = [opts.botProfilePrompt, opts.botProfileContextPrompt, opts.botUserProfilePrompt].join('\n');
      expect(context).toContain('COMPANION_SOUL');
      if (mode === 'chat') {
        expect(opts.workingDir).not.toBe(project);
        expect(context).not.toContain(projectRule);
      } else {
        expect(opts).toMatchObject({ projectDir: project, workingDir: project });
        if (guestPolicy === 'ro') {
          expect(opts).toMatchObject({ readOnlyTools: true, permissionMode: 'ask', writableDirs: [] });
        }
        expect(context.includes(projectRule), 'session context is missing the bound project rule').toBe(true);
      }
    },
  );

  it('reuses the stored runtime when refresh preflights run from a plan worktree with its own rules', async () => {
    const repo = path.join(state.ownerRoot, 'bound-repo');
    const worktree = path.join(state.ownerRoot, 'plan-worktree');
    await mkdir(repo);
    await mkdir(worktree);
    await writeFile(path.join(repo, 'AGENTS.md'), 'BOUND_REPO_RULE: Follow the bound repository rules.');
    await writeFile(path.join(worktree, 'AGENTS.md'), 'PLAN_WORKTREE_RULE: Follow the plan worktree rules.');
    const routeKey = `${chatGroupLaneRouteKey('test', { mode: 'owner', revision: 1 })}:plan:plan-1`;
    const link = { botId: 'bot', role: 'group', routeKey, profileVersion: 1 };
    const sessionLink = { ...link, projectDir: repo };
    const lane = { workingDir: worktree, workspaceKind: 'project', projectDir: repo };
    const profile = [{ status: 'active', displayName: 'Companion', description: 'Support bot' }];
    const version = [{ identitySource: 'COMPANION_SOUL', capabilitiesJson: JSON.stringify({ memory: false }) }];
    const deps = {
      readProfileFolder: async () => ({ homeDir: path.join(state.ownerRoot, 'companion'), systemPromptOverride: '' }),
      readGroupBotSettings: () => ({
        ...DEFAULT_GROUP_BOT_SETTINGS, projectMode: 'project' as const, projectDir: repo, guestPermission: 'chat' as const,
      }),
    };

    state.rows = [[link], [lane], [sessionLink], profile, version, []];
    const startupOpts: MakerSessionCreateOpts = {
      id: 'plan-lane', agentKind: 'pi', workingDir: worktree, model: 'fixture', permissionMode: 'bypassPermissions',
    };
    await prepareBotWorkspaceRuntime(startupOpts, { ownerUserDataPath: () => state.ownerRoot });
    expect(startupOpts).toMatchObject({ projectDir: repo, workingDir: worktree, workspaceKind: 'project' });
    await hydrateBotProfileRuntime(startupOpts, deps);
    expect(startupOpts.botProfileContextPrompt).toContain('BOUND_REPO_RULE');
    expect(startupOpts.botProfileContextPrompt).not.toContain('PLAN_WORKTREE_RULE');
    const stored = state.prepared.at(-1) as { snapshot: { resolvedJson: string } };

    for (let round = 0; round < 2; round += 1) {
      state.rows = [
        [sessionLink], profile, version,
        [{ profileVersion: 1, resolvedJson: stored.snapshot.resolvedJson }],
      ];
      const preflight = await hydrateBotProfileRuntime({
        id: 'plan-lane', agentKind: 'pi', workingDir: worktree, workspaceKind: 'project',
        model: 'fixture', permissionMode: 'bypassPermissions',
      }, deps, { persistSnapshot: false });
      expect(preflight?.runtimeEpochChanged, 'preflight must compare against the bound project rules').toBe(false);
      expect(botRuntimeRefreshNeedsReplacement(preflight!)).toBe(false);
    }
  });
});
