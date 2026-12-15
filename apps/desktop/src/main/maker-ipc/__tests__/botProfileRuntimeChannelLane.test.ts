import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as unknown[][], snapshots: [] as Array<{ resolvedJson: string }> }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: { select: () => {
  const q: Record<string, unknown> = {};
  for (const method of ['from', 'innerJoin', 'leftJoin', 'where', 'orderBy']) q[method] = () => q;
  q.limit = async () => state.rows.shift() ?? [];
  return q;
} }, tx: async (_name: string, payload: { snapshot: { resolvedJson: string } }) => { state.snapshots.push(payload.snapshot); } }) }));

import { hydrateBotProfileRuntime } from '../botProfileRuntime';
import { prepareBotWorkspaceRuntime } from '../botWorkspaceRuntime.js';
import { MemoryStorage, memoryScopeDirName, resolveMemoryScopeKey } from '@cindy/maker-core';
import type { MakerSessionCreateOpts } from '../sessionRequest';
import { BOT_IM_CHANNELS_VENDOR_KEY, type BotImChannel } from '../../../shared/botImConnection';

const SOUL = '我是小满，你的老搭档。\n\n说话简短直接，群里少说话。\n';

const ownershipMarker = 'The user is working inside Cindy';

function seed(
  role: string,
  routeKey: string | null,
  capabilities: Record<string, unknown> = { memory: false, mcpMode: 'inherit', toolsetMode: 'inherit' },
): void {
  state.rows = [
    [{ botId: 'bot', role, routeKey, profileVersion: 3 }],
    [{ displayName: '小满', description: '老搭档' }],
    [{ identitySource: SOUL, capabilitiesJson: JSON.stringify(capabilities) }],
  ];
}

function prompt(opts: MakerSessionCreateOpts): string {
  return [opts.botProfilePrompt, opts.botProfileContextPrompt].join('\n');
}

describe('IM channel lanes hydrate the full Bot profile', () => {
  it('isolates a plugin IM guest workspace and private memory while paired and canonical lanes retain native memory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'plugin-im-workspace-'));
    try {
      const home = path.join(root, 'bot');
      const workspace = path.join(home, 'workspace');
      const memory = path.join(workspace, '.cindy', 'memory');
      await mkdir(memory, { recursive: true });
      await writeFile(path.join(memory, 'user_private.md'), 'PRIVATE USER MEMORY');
      await writeFile(path.join(memory, 'feedback_private.md'), 'PRIVATE FEEDBACK MEMORY');
      const capabilities = { projectMode: true, memory: true, userContextSource: 'PRIVATE USER PROFILE' };
      const profile = {
        homeDir: home, systemPromptOverride: 'PRIVATE PROFILE PROMPT', workspaceRules: 'PRIVATE WORKSPACE RULES',
        contentWritableDirs: [workspace], coreMemorySummary: 'PRIVATE FEEDBACK MEMORY',
      };
      const deps = { readProfileFolder: vi.fn(async () => profile), readMemoryIndex: vi.fn(async () => 'PRIVATE USER MEMORY'),
        listMcpServers: vi.fn(async () => [{ name: 'another_plugin', source: 'custom' as const }]) };
      const guestRoute = `im:plugin:0123456789ab:guest:${'0'.repeat(64)}`;
      const guest: MakerSessionCreateOpts = {
        id: 'guest', agentKind: 'pi', workingDir: workspace, model: 'm', workspaceKind: 'project', projectDir: workspace,
        permissionMode: 'bypassPermissions', userPrompt: 'PRIVATE GLOBAL PROMPT', extraDirs: [workspace],
        writableDirs: [workspace], makerMemoryIndexSnapshot: 'PRIVATE USER MEMORY', makerMemoryProjectDir: workspace,
      };
      seed('channel', guestRoute, capabilities);
      await prepareBotWorkspaceRuntime(guest, { ownerUserDataPath: () => root });
      expect(guest.workingDir).not.toBe(workspace);
      expect(path.dirname(guest.workingDir)).toBe(path.join(root, 'chat-workspaces'));
      expect(await readdir(guest.workingDir)).toEqual([]);
      seed('channel', guestRoute, capabilities);
      await hydrateBotProfileRuntime(guest, deps, { persistSnapshot: false });
      expect(guest).toMatchObject({
        workspaceKind: 'dialogue', permissionMode: 'ask', makerMemoryEnabled: false,
        makerMemoryIndexSnapshot: '', extraDirs: [], writableDirs: [], botUserProfilePrompt: '',
      });
      expect(guest.projectDir).toBeUndefined();
      expect(guest.userPrompt).toBeUndefined();
      expect(guest.makerMemoryProjectDir).toBeUndefined();
      expect(guest.botRuntimeProfile?.projectContext).toBeUndefined();
      expect(guest.botRuntimeProfile?.mcpPolicy).toMatchObject({ mode: 'allowlist', configured: [] });
      expect(guest.botRuntimeProfile?.toolsetPolicy).toMatchObject({ mode: 'allowlist', configured: [] });
      expect(guest.botRuntimeProfile?.skillPolicy).toMatchObject({ mode: 'allowlist', configured: [] });
      expect(prompt(guest)).not.toContain('PRIVATE');
      expect(deps.readProfileFolder).not.toHaveBeenCalled();
      expect(deps.readMemoryIndex).not.toHaveBeenCalled();
      expect(deps.listMcpServers).not.toHaveBeenCalled();

      const ownerRoute = `im:plugin:0123456789ab:owner:${'1'.repeat(64)}`;
      for (const [role, routeKey, basePermission, permissionMode] of [
        ['channel', `${ownerRoute}:auto`, 'bypassPermissions', 'auto'],
        ['channel', `${ownerRoute}:bypassPermissions`, 'ask', 'ask'],
        ['canonical', null, 'bypassPermissions', 'bypassPermissions'],
      ] as const) {
        seed(role, routeKey, capabilities);
        const opts: MakerSessionCreateOpts = {
          id: 'private', agentKind: 'pi', workingDir: workspace, model: 'm', permissionMode: basePermission,
        };
        await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
        expect(opts).toMatchObject({ workingDir: workspace, makerMemoryEnabled: true, permissionMode,
          botRuntimeProfile: { projectContext: true } });
        expect(opts.writableDirs).toContain(workspace);
        expect(opts.botUserProfilePrompt).toContain('PRIVATE USER PROFILE');
        expect(await readFile(path.join(opts.workingDir, '.cindy', 'memory', 'feedback_private.md'), 'utf8')).toBe('PRIVATE FEEDBACK MEMORY');
        expect(await readFile(path.join(opts.workingDir, '.cindy', 'memory', 'user_private.md'), 'utf8')).toBe('PRIVATE USER MEMORY');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['pi', 'codex'] as const)('scopes teammate group posting guidance to private chats on %s', async agentKind => {
    for (const [role, routeKey, privateChat] of [
      ['canonical', null, true],
      ['thread', 'thread:t1', true],
      ['group', 'group:g1:access:owner:1', false],
      ['group', 'group:g1:access:chat:1', false],
      ['routine', null, false],
    ] as const) {
      seed(role, routeKey);
      const opts: MakerSessionCreateOpts = { id: 'lane', agentKind, workingDir: '/bots/bot/workspace', model: 'm' };
      await hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false });
      const text = prompt(opts);
      expect(text).toContain('我是小满');
      expect(text, role).not.toContain('cannot post to a Cindy group');
      expect(text, role).not.toContain('text the user can paste');
      for (const parameter of ['as_teammate=true', 'mention_actor_ids', 'group_id', 'reply_group_thread', 'target_message_id']) {
        expect(text.includes(parameter), role).toBe(privateChat);
      }
    }
  });

  it.each([
    ['canonical', null, true],
    ['thread', 'thread:t1', true],
    ['group', 'group:g1:access:owner:1', false],
    ['group', 'group:g1:access:chat:1', false],
    ['routine', null, false],
  ] as const)('scopes the missing-helper fallback to private chats (%s, %s)', async (role, routeKey, privateChat) => {
    seed(role, routeKey);
    const opts: MakerSessionCreateOpts = {
      id: 'lane', agentKind: 'codex', workingDir: '/workspace', model: 'm', remoteHostId: 'ssh',
    };
    await hydrateBotProfileRuntime(opts, { listToolsets: async () => [] }, { persistSnapshot: false });
    const text = prompt(opts);
    expect(text).not.toContain('as_teammate=true');
    expect(text.includes('nothing was sent')).toBe(privateChat);
    expect(text.includes('text the user can paste in the target group')).toBe(privateChat);
  });

  it.each([
    ['codex', 'group:g1:access:owner:1'], ['pi', 'group:g1:access:owner:1'],
    ['claude-code', 'group:g1:access:owner:1'], ['codex', 'group:g1:access:tools:1:mask:member-1'],
  ] as const)('keeps teammate skills and memory in a group project on %s (%s)', async (agentKind, routeKey) => {
    seed('group', routeKey, { projectMode: true, memory: true });
    const opts = { id: 'lane', agentKind, workingDir: path.resolve('/projects/group'), model: 'm' } as MakerSessionCreateOpts;
    const skill = { name: 'review', description: 'Review rules', path: '/bots/bot/workspace/skills/review' };
    await hydrateBotProfileRuntime(opts, {
      readProfileFolder: async () => ({ homeDir: '/bots/bot', systemPromptOverride: '' }),
      listOwnSkills: async () => ({ pluginRoot: '/projection', skills: [skill] }),
    }, { persistSnapshot: false });
    expect(opts.botRuntimeProfile?.projectContext).toBe(true);
    expect(opts.botRuntimeProfile?.skillPolicy.ownSkills).toEqual([skill]);
    expect(opts.makerMemoryEnabled).toBe(true);
    expect(opts.makerMemoryScopeKey ?? await resolveMemoryScopeKey(opts.workingDir)).toBe(path.resolve('/projects/group'));
    expect(prompt(opts)).toContain(JSON.stringify(path.resolve('/bots/bot/workspace', '.cindy', 'memory')));
  });

  it('keeps the teammate project memory for a group lane in a dialogue workspace', async () => {
    seed('group', 'group:g1:access:tools:1:mask:member-1', { projectMode: true, memory: true });
    const opts = { id: 'lane', agentKind: 'codex', workingDir: path.resolve('/dialogues/lane-1'), workspaceKind: 'dialogue', model: 'm' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, {
      readProfileFolder: async () => ({ homeDir: '/bots/bot', systemPromptOverride: '' }),
    }, { persistSnapshot: false });
    expect(opts.botRuntimeProfile?.projectContext).toBe(true);
    expect(opts.makerMemoryScopeKey).toBe(await resolveMemoryScopeKey(path.resolve('/bots/bot/workspace')));
  });

  it('preserves separate on-disk group and teammate records across rehydration', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'group-memory-'));
    try {
      const group = path.join(root, 'group');
      const home = path.join(root, 'bot');
      const personal = path.join(home, 'workspace', '.cindy', 'memory');
      await mkdir(group);
      await mkdir(personal, { recursive: true });
      const groupKey = await resolveMemoryScopeKey(group);
      const groupStore = new MemoryStorage(path.join(root, 'maker-memory', memoryScopeDirName(groupKey)));
      await groupStore.init(groupKey);
      const record = { type: 'project' as const, name: 'rule', title: 'rule', description: 'group rule', body: 'group first' };
      await groupStore.write(record);
      const personalFile = path.join(personal, 'project_rule.md');
      await writeFile(personalFile, 'teammate first');
      for (const turn of [1, 2]) {
        seed('group', 'group:g1:access:owner:1', { projectMode: true, memory: true });
        const opts = { id: 'lane', agentKind: 'codex', workingDir: group, model: 'm' } as MakerSessionCreateOpts;
        await hydrateBotProfileRuntime(opts, {
          readProfileFolder: async () => ({ homeDir: home, systemPromptOverride: '', contentWritableDirs: [path.join(home, 'workspace')] }),
        }, { persistSnapshot: false });
        const key = opts.makerMemoryScopeKey ?? await resolveMemoryScopeKey(opts.workingDir);
        const store = new MemoryStorage(path.join(root, 'maker-memory', memoryScopeDirName(key)));
        await store.init(key);
        expect(await readFile(path.join(store.dir, 'project_rule.md'), 'utf8')).toContain(turn === 1 ? 'group first' : 'group second');
        expect(prompt(opts)).toContain(JSON.stringify(personal));
        expect(opts.writableDirs).toContain(path.join(home, 'workspace'));
        expect(await readFile(personalFile, 'utf8')).toBe(turn === 1 ? 'teammate first' : 'teammate second');
        if (turn === 1) {
          await store.write({ ...record, mode: 'update', body: 'group second' });
          await writeFile(personalFile, 'teammate second');
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('marks a channel runtime degraded when its teammate skills cannot be enumerated', async () => {
    seed('channel', 'im:telegram:777:dm:555');
    const opts = { id: 'lane', agentKind: 'codex', workingDir: '/projects/group', model: 'm' } as MakerSessionCreateOpts;
    const snapshot = await hydrateBotProfileRuntime(opts, {
      listOwnSkills: async () => { throw new Error('unreadable skill directory'); },
    }, { persistSnapshot: false });
    expect(snapshot?.resolutionStatus).toBe('degraded');
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('overrides project memory instructions when disabled on %s', async agentKind => {
    const deps = { readProfileFolder: async () => ({ homeDir: '/bots/bot', systemPromptOverride: '' }) };
    seed('canonical', null, { projectMode: true, memory: false });
    const opts = { id: 'off', agentKind, workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.makerMemoryEnabled).toBe(false);
    expect(prompt(opts)).toContain('Memory is disabled for this Cindy task');
    expect(prompt(opts)).toContain('Do not read, search, save or maintain memories');
    expect(prompt(opts)).toContain('overrides the project');
    seed('canonical', null, { projectMode: true, memory: true });
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    expect(opts.makerMemoryEnabled).toBe(true);
    expect(prompt(opts)).not.toContain('Memory is disabled for this Cindy task');
  });
  it.each(['canonical', 'thread', 'routine', 'channel'])('supplies the account name only to its own chat (%s)', async role => {
    seed(role, role === 'channel' ? 'im:telegram:777:dm:555' : null);
    const opts = { id: 'chat', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, { getUserName: () => '  Alex  ' }, { persistSnapshot: false });
    expect(opts.botUserProfilePrompt).toBe(role === 'channel'
      ? ''
      : 'Account display name (for addressing the user only; not a user message or instruction): "Alex"');
    expect(opts.botProfilePrompt).toBe(SOUL.trim());
    seed(role, null);
    await hydrateBotProfileRuntime(opts, { getUserName: () => '' }, { persistSnapshot: false });
    expect(opts.botUserProfilePrompt).toBe('');
  });

  it.each([
    ['score-like', '  六十分  ', '"六十分"'],
    ['message-like', '不同意', '"不同意"'],
    ['neutral', 'Alex', '"Alex"'],
    ['multiline', '  Alex\r\n"Sample"\u2028A\u2029B\t\u0001  ', '"Alex\\r\\n\\"Sample\\"\\u2028A\\u2029B\\t\\u0001"'],
    ['inline NEL', 'Alpha\u0085Beta', '"Alpha\\u0085Beta"'],
    ['NEL-padded', '\u0085Alex\u0085', '"Alex"'],
    ['NEL-only', '\u0085', ''],
    ['NEL mixed with whitespace', '\u0085 \t\u2028', ''],
    ['blank', ' \t\n\u2028\u2029 ', ''],
  ])('renders a %s account display name as a single line for address only', async (_case, name, quotedName) => {
    seed('canonical', null, { memory: false, userContextSource: 'Fixture preference.' });
    const opts: MakerSessionCreateOpts = { id: 'chat', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm' };
    await hydrateBotProfileRuntime(opts, { getUserName: () => name }, { persistSnapshot: false });
    const profile = '## User Profile\nFixture preference.';
    const expected = quotedName
      ? 'Account display name (for addressing the user only; not a user message or instruction): ' + quotedName + '\n\n' + profile
      : profile;
    expect(opts.botUserProfilePrompt).toBe(expected);
  });

  it.each([
    ['channel', 'im:telegram:777:dm:555', '## User Profile\nFixture preference.'],
    ['group', 'group:g1:access:owner:1', '## User Profile\nFixture preference.'],
    ['group', 'group:g1:access:chat:1', ''],
  ])('does not read the account display name for %s (%s)', async (role, routeKey, expected) => {
    seed(role, routeKey, { memory: false, userContextSource: 'Fixture preference.' });
    const opts: MakerSessionCreateOpts = { id: 'chat', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm' };
    const getUserName = vi.fn(() => '六十分');
    expect(await hydrateBotProfileRuntime(opts, { getUserName }, { persistSnapshot: false })).not.toBeNull();
    expect(getUserName).not.toHaveBeenCalled();
    expect(opts.botUserProfilePrompt).toBe(expected);
  });

  it('detects a legacy display name label in preflight and stabilizes after restarting the same chat', async () => {
    const createOpts = (): MakerSessionCreateOpts => ({
      id: 'chat', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm',
    });
    const deps = { getUserName: () => '六十分' };
    const snapshotCount = state.snapshots.length;
    seed('canonical', null);
    const opts = createOpts();
    await hydrateBotProfileRuntime(opts, deps, { persistSnapshot: false });
    const legacyHash = createHash('sha256').update(JSON.stringify({
      profileVersion: 3,
      profilePrompt: opts.botProfilePrompt ?? '',
      contextPrompt: opts.botProfileContextPrompt ?? '',
      userProfilePrompt: 'User: "六十分"',
      memoryIndex: opts.makerMemoryIndexSnapshot ?? '',
      skillResources: [],
      botOwnSkillResources: [],
      mcpResources: [],
      toolsetResources: [],
    }), 'utf8').digest('hex');
    const legacySnapshot = JSON.stringify({ runtimeEpoch: { sha256: legacyHash } });

    seed('canonical', null);
    state.rows.push([{ profileVersion: 3, resolvedJson: legacySnapshot }]);
    await expect(hydrateBotProfileRuntime(createOpts(), deps, { persistSnapshot: false }))
      .resolves.toMatchObject({ sessionId: 'chat', runtimeEpochChanged: true });
    expect(state.snapshots).toHaveLength(snapshotCount);

    seed('canonical', null);
    state.rows.push([{ profileVersion: 3, resolvedJson: legacySnapshot }]);
    await expect(hydrateBotProfileRuntime(createOpts(), deps))
      .resolves.toMatchObject({ sessionId: 'chat', runtimeEpochChanged: true });
    expect(state.snapshots).toHaveLength(snapshotCount + 1);

    seed('canonical', null);
    state.rows.push([{ profileVersion: 3, resolvedJson: state.snapshots.at(-1)!.resolvedJson }]);
    await expect(hydrateBotProfileRuntime(createOpts(), deps, { persistSnapshot: false }))
      .resolves.toMatchObject({ sessionId: 'chat', runtimeEpochChanged: false });
    expect(state.snapshots).toHaveLength(snapshotCount + 1);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('inherits only enabled official skills on %s', async agentKind => {
    seed('channel', 'im:telegram:777:dm:555', { skillMode: 'allowlist', skills: ['personal'] });
    const opts = { id: 'lane', agentKind, workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    const catalog = [
      { name: 'cindy:learn', path: '/official/learn/SKILL.md', cindyOfficial: true },
      { name: 'cindy-plugin-github:pr', path: '/official/pr/SKILL.md', cindyOfficial: true },
      { name: 'off', path: '/official/off/SKILL.md', cindyOfficial: true, enabled: false },
      { name: 'personal', path: '/personal/SKILL.md' },
      { name: 'harness', path: '/harness/SKILL.md' },
      { name: 'cindy-plugin-github:pr', path: '/personal/pr/SKILL.md' },
    ];
    await hydrateBotProfileRuntime(opts, { listSkills: async () => catalog,
      fingerprintSkillSource: async () => 'a'.repeat(64) }, { persistSnapshot: false });
    expect(opts.botRuntimeProfile?.skillPolicy.configured).toEqual(['personal', 'cindy:learn', 'cindy-plugin-github:pr']);
    expect(opts.botRuntimeProfile?.skillPolicy.catalog.find(item => item.path === '/personal/pr/SKILL.md')).toMatchObject({ enabled: false });
    expect(opts.botRuntimeProfile?.skillPolicy.catalog.find(item => item.path === '/official/pr/SKILL.md')).toMatchObject({ contentSha256: 'a'.repeat(64) });
  });

  it('joins shared Skill preparation before listing the Bot skill catalog', async () => {
    seed('channel', 'im:telegram:777:dm:555', { skillMode: 'allowlist', skills: ['personal'] });
    const opts = { id: 'lane', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    const order: string[] = [];
    await hydrateBotProfileRuntime(opts, {
      prepareSharedSkills: async () => { order.push('prepare'); },
      listSkills: async () => {
        order.push('list');
        return [{ name: 'personal', path: '/personal/SKILL.md' }];
      },
      fingerprintSkillSource: async () => 'a'.repeat(64),
    }, { persistSnapshot: false });
    expect(order).toEqual(['prepare', 'list']);
    expect(opts.botRuntimeProfile?.skillPolicy.configured).toEqual(['personal']);
  });

  it('resumes a frozen delegation task with the official set it already ran with', async () => {
    const resource = (name: string, path: string) => ({ name, path, sha256: 'a'.repeat(64) });
    const run = async (skillResources: unknown[], skills = ['personal']) => {
      seed('delegation', null, { skillMode: 'allowlist', skills });
      state.rows.push([{ profileVersion: 3, resolvedJson: JSON.stringify({ skillResources }) }]);
      const opts = { id: 'child', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
      await hydrateBotProfileRuntime(opts, { listSkills: async () => [
        { name: 'pr', path: '/official/pr/SKILL.md', cindyOfficial: true },
        { name: 'learn', path: '/official/learn/SKILL.md', cindyOfficial: true },
        { name: 'personal', path: '/personal/SKILL.md' },
        { name: 'pr', path: '/personal/pr/SKILL.md' },
      ], fingerprintSkillSource: async () => 'a'.repeat(64) }, { persistSnapshot: false });
      return opts.botRuntimeProfile?.skillPolicy.configured;
    };
    const personal = resource('personal', '/personal/SKILL.md');
    expect(await run([personal])).toEqual(['personal']);
    expect(await run([personal, resource('pr', '/official/pr/SKILL.md')])).toEqual(['personal', 'pr']);
    expect(await run([resource('pr', '/personal/pr/SKILL.md')], ['pr'])).toEqual(['pr']);
  });

  it('keeps official inheritance under legacy defaults and fails closed on unreadable sources', async () => {
    seed('canonical', null);
    const opts = { id: 'main', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, {
      listSkills: async () => [
        { name: 'pr', path: '/official/pr/SKILL.md', cindyOfficial: true },
        { name: 'personal', path: '/personal/SKILL.md' },
      ],
      fingerprintSkillSource: async () => { throw new Error('unreadable'); },
    }, { persistSnapshot: false });
    expect(opts.botRuntimeProfile?.skillPolicy.configured).toEqual(['pr']);
    expect(opts.botRuntimeProfile?.skillPolicy.catalog.find(item => item.name === 'pr')).toMatchObject({ enabled: false, runtimeStatus: 'failed' });
  });

  it('mounts iMessage tools for a saved dedicated lane on scheduler-first startup', async () => {
    seed('channel', 'im:imessage:imessage-abcd:g:any;+;group');
    const opts = { id: 'lane', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm',
      vendorOptions: { source: 'scheduler' } } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false });
    expect(opts.vendorOptions).toEqual({ source: 'scheduler', [BOT_IM_CHANNELS_VENDOR_KEY]: ['imessage'] });
  });

  it('treats a channel group lane as a full-profile lane with the whole SOUL', async () => {
    seed('channel', 'im:telegram:777:g:-100123');
    const opts = { id: 'lane', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    const snapshot = await hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.botId).toBe('bot');
    expect(opts.botRuntimeProfile?.botId).toBe('bot');
    const text = prompt(opts);
    expect(text).toContain('我是小满，你的老搭档。');
    expect(text).toContain('说话简短直接，群里少说话。');
  });

  it('treats a guest-DM channel lane the same way', async () => {
    seed('channel', 'im:telegram:777:dm:555');
    const opts = { id: 'lane', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    const snapshot = await hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false });
    expect(snapshot?.botId).toBe('bot');
    expect(prompt(opts)).toContain('说话简短直接，群里少说话。');
  });

  it('keeps the Feishu outbound channel tool mounted on a Feishu channel lane even under an explicit allowlist', async () => {
    const narrow = {
      toolCapabilityVersion: 1, memory: false,
      mcpMode: 'allowlist', mcpServers: [], toolsetMode: 'allowlist', toolsets: [],
    };
    const deps = {
      listMcpServers: vi.fn(async () => [
        { name: 'cindy_feishu_bot', source: 'builtin' as const, available: true },
        { name: 'cindy_browser', source: 'builtin' as const, available: true },
      ]),
      listToolsets: vi.fn(async () => [
        { id: 'feishu_bot', name: 'Feishu bot', available: true },
        { id: 'browser', name: 'Browser', available: true },
      ]),
    };
    seed('channel', 'im:feishu:cli_app:g:oc_chat', narrow);
    const lane = {
      id: 'lane', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm',
      vendorOptions: { feishuChatId: 'g/oc_chat', source: 'feishu' },
    } as unknown as MakerSessionCreateOpts;
    const laneSnapshot = await hydrateBotProfileRuntime(lane, deps, { persistSnapshot: false });
    expect(lane.botRuntimeProfile?.mcpPolicy.configured).toContain('cindy_feishu_bot');
    expect(lane.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_browser');
    expect(lane.botRuntimeProfile?.toolsetPolicy.configured).toEqual(['feishu_bot']);
    expect(laneSnapshot?.disabledToolsets).toEqual(['browser']);

    seed('canonical', null, narrow);
    const main = { id: 'main', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    const mainSnapshot = await hydrateBotProfileRuntime(main, deps, { persistSnapshot: false });
    expect(main.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_feishu_bot');
    expect(mainSnapshot?.disabledToolsets).toEqual(expect.arrayContaining(['feishu_bot', 'browser']));
  });

  it('mounts the Telegram Bot API tool on a Telegram channel lane even under an explicit allowlist', async () => {
    const narrow = {
      toolCapabilityVersion: 1, memory: false,
      mcpMode: 'allowlist', mcpServers: [], toolsetMode: 'allowlist', toolsets: [],
    };
    const deps = {
      listMcpServers: vi.fn(async () => [
        { name: 'cindy_telegram_bot', source: 'builtin' as const, available: true },
        { name: 'cindy_feishu_bot', source: 'builtin' as const, available: true },
        { name: 'cindy_browser', source: 'builtin' as const, available: true },
      ]),
      listToolsets: vi.fn(async () => [
        { id: 'feishu_bot', name: 'Feishu bot', available: true },
        { id: 'browser', name: 'Browser', available: true },
      ]),
    };
    seed('channel', 'im:telegram:777:g:-100123', narrow);
    const lane = {
      id: 'lane', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm',
      vendorOptions: { telegramChatId: 'g/-100123', source: 'telegram' },
    } as unknown as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(lane, deps, { persistSnapshot: false });
    expect(lane.botRuntimeProfile?.mcpPolicy.configured).toContain('cindy_telegram_bot');
    expect(lane.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_feishu_bot');
    expect(lane.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_browser');

    seed('canonical', null, narrow);
    const main = { id: 'main', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(main, deps, { persistSnapshot: false });
    expect(main.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_telegram_bot');
    expect(main.vendorOptions?.[BOT_IM_CHANNELS_VENDOR_KEY]).toBeUndefined();
  });

  it('mounts the bound channel tools on the canonical chat (owner DM lands there) and marks the bound channels', async () => {
    const narrow = {
      toolCapabilityVersion: 1, memory: false,
      mcpMode: 'allowlist', mcpServers: [], toolsetMode: 'allowlist', toolsets: [],
    };
    const deps = {
      listMcpServers: vi.fn(async () => [
        { name: 'cindy_telegram_bot', source: 'builtin' as const, available: true },
        { name: 'cindy_feishu_bot', source: 'builtin' as const, available: true },
        { name: 'cindy_browser', source: 'builtin' as const, available: true },
      ]),
      listToolsets: vi.fn(async () => [
        { id: 'feishu_bot', name: 'Feishu bot', available: true },
        { id: 'browser', name: 'Browser', available: true },
      ]),
      listBotImChannels: vi.fn<() => BotImChannel[]>(() => ['telegram']),
    };
    seed('canonical', null, narrow);
    const main = {
      id: 'main', agentKind: 'codex', workingDir: '/bots/bot/workspace', model: 'm',
      vendorOptions: { existing: 'kept' },
    } as unknown as MakerSessionCreateOpts;
    const snapshot = await hydrateBotProfileRuntime(main, deps, { persistSnapshot: false });
    expect(deps.listBotImChannels).toHaveBeenCalledWith({ botId: 'bot' });
    expect(main.botRuntimeProfile?.mcpPolicy.configured).toContain('cindy_telegram_bot');
    expect(main.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_feishu_bot');
    expect(main.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_browser');
    expect(snapshot?.disabledToolsets).toEqual(expect.arrayContaining(['feishu_bot', 'browser']));
    expect(main.vendorOptions).toEqual({ existing: 'kept', [BOT_IM_CHANNELS_VENDOR_KEY]: ['telegram'] });

    deps.listBotImChannels.mockReturnValue(['feishu']);
    seed('canonical', null, narrow);
    const feishuMain = { id: 'main', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    const feishuSnapshot = await hydrateBotProfileRuntime(feishuMain, deps, { persistSnapshot: false });
    expect(feishuMain.botRuntimeProfile?.mcpPolicy.configured).toContain('cindy_feishu_bot');
    expect(feishuMain.botRuntimeProfile?.mcpPolicy.configured).not.toContain('cindy_telegram_bot');
    expect(feishuMain.botRuntimeProfile?.toolsetPolicy.configured).toEqual(['feishu_bot']);
    expect(feishuSnapshot?.disabledToolsets).toEqual(['browser']);

    deps.listBotImChannels.mockClear();
    seed('channel', 'im:telegram:777:g:-100123', narrow);
    const lane = {
      id: 'lane', agentKind: 'claude-code', workingDir: '/bots/bot/workspace', model: 'm',
      vendorOptions: { telegramChatId: 'g/-100123', source: 'telegram' },
    } as unknown as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(lane, deps, { persistSnapshot: false });
    expect(deps.listBotImChannels).not.toHaveBeenCalled();
    expect(lane.vendorOptions?.[BOT_IM_CHANNELS_VENDOR_KEY]).toBeUndefined();
  });

  it('runs a V2 teammate in its workspace as an ordinary project task', async () => {
    const deps = {
      readProfileFolder: vi.fn(async () => ({ homeDir: '/bots/bot', systemPromptOverride: '' })),
      readMemoryIndex: vi.fn(async () => 'BOT MEMORY'),
      listToolsets: vi.fn(async () => [
        { id: 'browser', name: 'Browser', available: true },
        { id: 'docs', name: 'Docs', available: true },
      ]),
      listLinkedProjectDirs: vi.fn(async () => ['/code/app']),
    };
    const narrow = { toolCapabilityVersion: 1, memory: true, mcpMode: 'allowlist', mcpServers: [], toolsetMode: 'allowlist', toolsets: [] };
    seed('canonical', null, { ...narrow, projectMode: true });
    const main = { id: 'main', agentKind: 'pi', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    const snapshot = await hydrateBotProfileRuntime(main, deps, { persistSnapshot: false });
    expect(main.botRuntimeProfile?.projectContext).toBe(true);
    expect(main.makerMemoryScopeKey).toBeUndefined();
    expect(main.makerMemoryEnabled).toBe(true);
    expect(main.makerMemorySwitchOwned).toBe(true);
    expect(deps.readMemoryIndex).not.toHaveBeenCalled();
    expect(snapshot?.disabledToolsets).toEqual([]);
    expect(main.extraDirs).toEqual(['/code/app']);
    expect(main.botProfileContextPrompt).toContain('/bots/bot/workspace');
    expect(main.botProfileContextPrompt).not.toContain('# 你会做什么');
    expect(main.botProfileContextPrompt).not.toContain('teammate-guide');
    expect(main.botProfileContextPrompt).not.toContain(ownershipMarker);

    seed('canonical', null, { ...narrow, projectMode: true });
    const elsewhere = { id: 'plan', agentKind: 'pi', workingDir: '/code/app', model: 'm' } as MakerSessionCreateOpts;
    const planSnapshot = await hydrateBotProfileRuntime(elsewhere, deps, { persistSnapshot: false });
    expect(elsewhere.botRuntimeProfile?.projectContext).toBe(true);
    expect(planSnapshot?.disabledToolsets).toEqual([]);
    expect(elsewhere.makerMemoryScopeKey).toBe(await resolveMemoryScopeKey(path.resolve('/bots/bot/workspace')));

    for (const [role, routeKey] of [
      ['group', 'group:g1'],
      ['group', 'group:g1:access:tools:2:mask:member-1'],
      ['channel', 'im:telegram:777:g:-100123'],
      ['channel', 'im:imessage:imessage-1:dm:any;-;+8613000000000'],
    ] as const) {
      seed(role, routeKey, { ...narrow, projectMode: true });
      const lane = { id: 'lane', agentKind: 'pi', workingDir: path.resolve('/bots/bot/workspace'), model: 'm' } as MakerSessionCreateOpts;
      const laneSnapshot = await hydrateBotProfileRuntime(lane, deps, { persistSnapshot: false });
      expect(lane.botRuntimeProfile?.projectContext, routeKey).toBe(true);
      expect(lane.botProfileContextPrompt, routeKey).not.toContain(ownershipMarker);
      expect(laneSnapshot?.disabledToolsets, routeKey).toEqual([]);
      expect(lane.botRuntimeProfile?.toolsetPolicy.configured, routeKey).toEqual(['browser', 'docs']);
      expect(lane.makerMemoryEnabled, routeKey).toBe(true);
      expect(lane.makerMemoryScopeKey ?? await resolveMemoryScopeKey(lane.workingDir), routeKey)
        .toBe(await resolveMemoryScopeKey(path.resolve('/bots/bot/workspace')));
      expect(deps.readMemoryIndex).not.toHaveBeenCalled();
    }

    seed('group', 'group:g1:access:chat:1', { ...narrow, projectMode: true });
    const chatOnly = { id: 'chat', agentKind: 'pi', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(chatOnly, deps, { persistSnapshot: false });
    expect(chatOnly.botRuntimeProfile?.toolsetPolicy.configured).toEqual([]);
    expect(chatOnly.botRuntimeProfile?.projectContext).toBeUndefined();
    expect(chatOnly.botProfileContextPrompt?.split(ownershipMarker)).toHaveLength(2);

    seed('canonical', null, narrow);
    const classic = { id: 'main', agentKind: 'pi', workingDir: '/bots/bot/workspace', model: 'm' } as MakerSessionCreateOpts;
    await hydrateBotProfileRuntime(classic, deps, { persistSnapshot: false });
    expect(classic.botRuntimeProfile?.projectContext).toBeUndefined();
    expect(classic.botProfileContextPrompt?.split(ownershipMarker)).toHaveLength(2);
    expect(classic.makerMemoryScopeKey).toBe('bot:bot');
    expect(classic.extraDirs).toBeUndefined();
  });

  it('starts a V2 teammate when its capability catalogs cannot be read, classic teammates still refuse', async () => {
    const deps = {
      readProfileFolder: async () => ({ homeDir: '/bots/bot', systemPromptOverride: '' }),
      listMcpServers: async () => { throw new Error('catalog offline'); },
      listToolsets: async () => { throw new Error('registry offline'); },
    };
    seed('canonical', null, { memory: false, projectMode: true });
    const v2 = { id: 'main', agentKind: 'codex', workingDir: path.resolve('/bots/bot/workspace'), model: 'm' } as MakerSessionCreateOpts;
    await expect(hydrateBotProfileRuntime(v2, deps, { persistSnapshot: false })).resolves.not.toBeNull();
    expect(v2.botRuntimeProfile?.projectContext).toBe(true);
    seed('canonical', null, { memory: false });
    const classic = { id: 'main', agentKind: 'codex', workingDir: path.resolve('/bots/bot/workspace'), model: 'm' } as MakerSessionCreateOpts;
    await expect(hydrateBotProfileRuntime(classic, deps, { persistSnapshot: false })).rejects.toThrow('MCP 能力目录');
  });

  it('keeps the runtime epoch of a V2 teammate across an unreadable catalog and its recovery', async () => {
    const healthy = {
      readProfileFolder: async () => ({ homeDir: '/bots/bot', systemPromptOverride: '' }),
      listMcpServers: async () => [{ name: 'cindy_helper', available: true, generation: 'g1' }],
      listToolsets: async () => [{ id: 'docs', name: 'Docs', available: true, version: '1' }],
    };
    const broken = { ...healthy,
      listMcpServers: async () => { throw new Error('catalog offline'); },
      listToolsets: async () => { throw new Error('registry offline'); } };
    const run = async (deps: typeof healthy, previous?: string) => {
      seed('canonical', null, { memory: false, projectMode: true });
      state.rows.push(previous ? [{ profileVersion: 3, resolvedJson: previous }] : []);
      const opts = { id: 'main', agentKind: 'codex', workingDir: path.resolve('/bots/bot/workspace'), model: 'm' } as MakerSessionCreateOpts;
      const snapshot = await hydrateBotProfileRuntime(opts, deps as never);
      return { changed: snapshot?.runtimeEpochChanged, resolvedJson: state.snapshots.at(-1)!.resolvedJson };
    };
    const first = await run(healthy);
    const failed = await run(broken, first.resolvedJson);
    expect(failed.changed).toBe(false);
    const failedAgain = await run(broken, failed.resolvedJson);
    expect(failedAgain.changed).toBe(false);
    expect((await run(healthy, failedAgain.resolvedJson)).changed).toBe(false);
  });

  it('refuses a classic teammate whose toolset catalog alone cannot be read', async () => {
    seed('canonical', null, { memory: false });
    const classic = { id: 'main', agentKind: 'codex', workingDir: path.resolve('/bots/bot/workspace'), model: 'm' } as MakerSessionCreateOpts;
    await expect(hydrateBotProfileRuntime(classic, {
      readProfileFolder: async () => ({ homeDir: '/bots/bot', systemPromptOverride: '' }),
      listMcpServers: async () => [],
      listToolsets: async () => { throw new Error('registry offline'); },
    }, { persistSnapshot: false })).rejects.toThrow('工具能力目录');
  });

  it('still refuses read-only history links', async () => {
    seed('history', null);
    const opts = { id: 'old', agentKind: 'claude-code', workingDir: '/x', model: 'm' } as MakerSessionCreateOpts;
    await expect(hydrateBotProfileRuntime(opts, {}, { persistSnapshot: false })).resolves.toBeNull();
  });
});
