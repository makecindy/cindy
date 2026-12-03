import { afterEach, describe, expect, it, vi } from 'vitest';
import { CINDY_LEARN_SOURCE_DESCRIPTION } from '../../../shared/cindyBuiltInSkills';
import { DesktopCommandRegistry } from '../../../main/commands/registry';

import {
  addPluginSkillSetupCommands,
  commandsForHelpCard,
  filterSlashCommands,
  firstAvailableSlashCommandIndex,
  hasAvailableSlashCommand,
  hasUnavailableProjectSkillPreview,
  isCindyOfficialSlashCommand,
  isSlashCommandUnavailable,
  loadAllCommands,
  mergeCommands,
  nextAvailableSlashCommandIndex,
  pluginSkillSetupName,
  rebaseInlineRangesAfterSlashCommandRewrite,
  reconcilePiRuntimeCommandForDispatch,
  reconcilePiRuntimeCommandForDispatchWithRetry,
  rewriteAgentSkillInvocationForDispatch,
  rewritePiSkillAliasFromCommand,
  rewritePiSkillMessageForSend,
  rewriteBuiltInSkillDraftForSend,
  slashCommandInvocationName,
  type UnifiedCommand,
} from '@/lib/slashCommands';

const skill = (overrides: Partial<Extract<UnifiedCommand, { kind: 'agent-skill' }>> = {}) => ({
  kind: 'agent-skill' as const,
  name: 'demo',
  source: 'skill' as const,
  ...overrides,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubCommandLists(
  skillResult: { success: boolean; skills?: UnifiedCommand[] },
  sources: { desktopCommands?: UnifiedCommand[]; agentCommands?: UnifiedCommand[] } = {},
) {
  vi.stubGlobal('window', {
    electronAPI: {
      maker: {
        listDesktopCommands: vi.fn(async () => ({
          success: true,
          commands: sources.desktopCommands ?? [{ kind: 'desktop', name: 'learn', description: 'Learn' }],
        })),
        listAgentCommands: vi.fn(async () => ({ success: true, commands: sources.agentCommands ?? [] })),
        listAgentSkills: vi.fn(async () => skillResult),
      },
    },
  });
}

// Unit: repeated palette consumers previously logged each identical conflict.
// Existing merge tests checked precedence but not repeated renderer log IPC.
it('warns once per conflict while preserving command precedence across rebuilds', () => {
  const logToMain = vi.fn();
  vi.stubGlobal('window', { electronAPI: { logToMain } });
  const preferred = skill({ name: 'conflict-diagnostic-test' });
  const desktop: UnifiedCommand = { kind: 'desktop', name: preferred.name, description: 'fallback' };
  for (let i = 0; i < 3; i++) expect(mergeCommands([desktop], [], [preferred])).toEqual([preferred]);
  const warnings = () => logToMain.mock.calls.filter(([level]) => level === 'warn');
  expect(warnings()).toHaveLength(1);
  expect(mergeCommands([], [{ kind: 'agent-builtin', name: preferred.name, description: 'builtin' }], [preferred])).toEqual([preferred]);
  expect(warnings()).toHaveLength(2);
});

describe('loadAllCommands Learn fallback', () => {
  it.each([
    ['the Skill query fails', { success: false }],
    ['Learn is not discovered yet', { success: true, skills: [] }],
  ])('keeps the Desktop Learn command when %s', async (_label, result) => {
    stubCommandLists(result as { success: boolean; skills?: UnifiedCommand[] });

    await expect(loadAllCommands('claude-code', null)).resolves.toEqual([
      { kind: 'desktop', name: 'learn', description: 'Learn' },
    ]);
  });

  it('uses an available Agent Skill instead of the Desktop Learn fallback', async () => {
    const learnSkill = skill({ name: 'learn', builtIn: true });
    stubCommandLists({ success: true, skills: [learnSkill] });

    await expect(loadAllCommands('claude-code', null)).resolves.toEqual([learnSkill]);
  });
});

// #13507 unit regression: the real registry projection must retain its Cindy source through
// loadAllCommands; existing merge tests used anonymous desktop fixtures and missed this boundary.
// Minimal failure input: one registered /goal beside one engine command and one user Skill.
describe('Desktop registry source labels', () => {
  it('carries Cindy metadata through loadAllCommands without relabeling other sources', async () => {
    const registry = new DesktopCommandRegistry();
    registry.register({ name: 'goal', description: 'Set a goal', execute: () => undefined });
    const userSkill = skill({ name: 'custom', source: 'user' });
    const agentCommand: UnifiedCommand = {
      kind: 'agent-builtin', name: 'compact', description: 'Compact the conversation',
    };
    stubCommandLists({ success: true, skills: [userSkill] }, {
      desktopCommands: registry.list(),
      agentCommands: [agentCommand],
    });

    await expect(loadAllCommands('claude-code', null)).resolves.toEqual([
      userSkill,
      { kind: 'desktop', name: 'goal', description: 'Set a goal', meta: 'Cindy' },
      agentCommand,
    ]);
  });
});

// 用户要求（2026-11-25）：插件引擎任务的 `/` 也列出 Cindy Skill，由执行电脑上的引擎按人名展开
// （maker-core acp/skill-invocation.ts）。覆盖缺口：此前插件引擎直接跳过 Skill 清单。
// Review (#12732, Codex P2)：清单向插件引擎自己要（`acp`），不借 Pi 的清单；本机 Pi 不可用时 Pi 那份会失败而菜单为空。
// 最小失败输入：草稿仍是 Claude 身份的插件引擎，引擎返回一个项目 Skill（unit）。
describe('plugin engine Skills', () => {
  it('asks the plugin engine for its Skills and lists them by their human name, ready to send', async () => {
    const path = '/repo/.agents/skills/deploy/SKILL.md';
    stubCommandLists({ success: true, skills: [skill({ name: 'deploy', scope: 'repo', path })] });

    const commands = await loadAllCommands('claude-code', '/repo', { skipAgentCommands: true, pluginEngineSkills: true });

    expect(vi.mocked(window.electronAPI.maker.listAgentSkills)).toHaveBeenCalledWith('acp', { workingDir: '/repo' });
    expect(vi.mocked(window.electronAPI.maker.listAgentCommands)).not.toHaveBeenCalled();
    const deploy = commands.find((command) => command.name === 'deploy');
    expect(deploy).toEqual({ kind: 'agent-skill', name: 'deploy', source: 'skill', scope: 'repo', path });
    expect(isSlashCommandUnavailable(deploy!)).toBe(false);
    expect(rewriteAgentSkillInvocationForDispatch('/deploy now', deploy)).toBe('/deploy now');
  });
});

// #11963 / #12138: a plugin engine's own `/…` are the ones it broadcast to the running session
// (ACP `available_commands_update`), with descriptions. 覆盖缺口：此前插件引擎任务直接跳过命令清单这一路，
// 引擎广播的命令在 `/` 面板里一个都看不到。
// 最小失败输入：插件引擎会话，引擎广播了一条带描述的命令（unit）。
describe('plugin engine commands', () => {
  const review = { kind: 'agent-builtin' as const, name: 'review', description: 'Review the current change' };

  it("lists the commands the engine broadcast to the session, with their descriptions", async () => {
    stubCommandLists({ success: true, skills: [] });
    vi.mocked(window.electronAPI.maker.listAgentCommands).mockResolvedValue({ success: true, commands: [review] });

    const commands = await loadAllCommands('claude-code', '/repo', {
      skipAgentCommands: true, pluginEngineSkills: true, engineCommandKind: 'acp', sessionId: 'acp-task',
    });

    expect(vi.mocked(window.electronAPI.maker.listAgentCommands)).toHaveBeenCalledWith('acp', { sessionId: 'acp-task' });
    expect(commands).toContainEqual(review);
  });

  it('lists no engine command after the engine re-broadcasts an empty list', async () => {
    stubCommandLists({ success: true, skills: [] });
    vi.mocked(window.electronAPI.maker.listAgentCommands).mockResolvedValue({ success: true, commands: [review] });
    const opts = { skipAgentCommands: true, pluginEngineSkills: true, engineCommandKind: 'acp' as const, sessionId: 'acp-task' };
    expect(await loadAllCommands('claude-code', '/repo', opts)).toContainEqual(review);

    // The next read of the same open palette sees the engine's latest broadcast.
    vi.mocked(window.electronAPI.maker.listAgentCommands).mockResolvedValue({ success: true, commands: [] });
    const afterClear = await loadAllCommands('claude-code', '/repo', { ...opts, forceReload: true });
    expect(afterClear.some((command) => command.kind === 'agent-builtin')).toBe(false);
  });

  it('reads the engine list from the task computer for a Device Link session', async () => {
    stubCommandLists({ success: true, skills: [] });
    const invoke = vi.fn(async (_device: string, channel: string) => (channel === 'maker:list-agent-commands'
      ? { success: true, commands: [review] }
      : { success: true, skills: [] }));
    Object.assign(window.electronAPI, { deviceLink: { invoke } });

    const commands = await loadAllCommands('claude-code', '/project', {
      skipAgentCommands: true, pluginEngineSkills: true, engineCommandKind: 'acp', sessionId: 'acp-task',
    }, 'task-computer');

    expect(invoke).toHaveBeenCalledWith('task-computer', 'maker:list-agent-commands', ['acp', { sessionId: 'acp-task' }]);
    expect(commands).toContainEqual(review);
  });

  it('does not ask for engine commands while the task has no session yet', async () => {
    stubCommandLists({ success: true, skills: [] });

    const commands = await loadAllCommands('claude-code', '/repo', {
      skipAgentCommands: true, pluginEngineSkills: true, engineCommandKind: 'acp',
    });

    expect(vi.mocked(window.electronAPI.maker.listAgentCommands)).not.toHaveBeenCalled();
    expect(commands.some((command) => command.kind === 'agent-builtin')).toBe(false);
  });
});

// Unit: the creator's click-time name is not its final invocation identity.
// Resolve through the production IPC catalog after engine/task-computer changes.
describe('routed built-in draft dispatch', () => {
  const intent = { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' };
  it('resolves a Pi draft to the official Claude alias on the final task computer', async () => {
    stubCommandLists({ success: true, skills: [] });
    const invoke = vi.fn(async (_device, channel) => channel === 'maker:list-agent-skills'
      ? { success: true, skills: [
          skill({ name: 'cindy-plugin-creator' }),
          skill({ name: 'cindy:cindy-plugin-creator', runtimeCommandName: 'cindy:cindy-plugin-creator', builtIn: true }),
        ] }
      : { success: true, commands: [] });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    await expect(rewriteBuiltInSkillDraftForSend({
      message: '/cindy-plugin-creator Make a plugin', intent, agentKind: 'claude-code',
      deviceId: 'task-computer', workingDir: '/project',
    })).resolves.toBe('/cindy:cindy-plugin-creator Make a plugin');
    expect(invoke).toHaveBeenCalledWith('task-computer', 'maker:list-agent-skills', ['claude-code', { workingDir: '/project', forceReload: true }]);
    expect(window.electronAPI.maker.listAgentSkills).not.toHaveBeenCalled();
  });
  it('refuses a missing built-in and an SSH draft instead of sending a user Skill', async () => {
    stubCommandLists({ success: true, skills: [skill({ name: 'cindy-plugin-creator' })] });
    const request = { message: '/cindy-plugin-creator Make a plugin', intent, agentKind: 'pi' as const };
    await expect(rewriteBuiltInSkillDraftForSend(request)).resolves.toBeNull();
    vi.mocked(window.electronAPI.maker.listAgentSkills).mockClear();
    await expect(rewriteBuiltInSkillDraftForSend({ ...request, remoteHostId: 'ssh-host' })).resolves.toBeNull();
    expect(window.electronAPI.maker.listAgentSkills).not.toHaveBeenCalled();
  });
  it('refreshes a handed-off identity when project skills change after preflight', async () => {
    const catalog = { success: true, skills: [skill({ name: intent.name, builtIn: true })] };
    stubCommandLists(catalog);
    const request = { message: '/cindy-plugin-creator Make a plugin', intent, agentKind: 'claude-code' as const, workingDir: '/project' };
    expect(await rewriteBuiltInSkillDraftForSend(request)).toBe(request.message);
    catalog.skills = [skill({ name: intent.name }), skill({ name: `cindy:${intent.name}`, builtIn: true })];
    expect(await rewriteBuiltInSkillDraftForSend(request)).toBe('/cindy:cindy-plugin-creator Make a plugin');
    catalog.skills = [skill({ name: intent.name })];
    expect(await rewriteBuiltInSkillDraftForSend(request)).toBeNull();
  });
  it('respects an explicitly edited command instead of restoring the routed Skill', async () => {
    stubCommandLists({ success: true, skills: [] });
    await expect(rewriteBuiltInSkillDraftForSend({
      message: '/custom My changed request', intent, agentKind: 'pi',
    })).resolves.toBe('/custom My changed request');
    expect(window.electronAPI.maker.listAgentSkills).not.toHaveBeenCalled();
  });
});

describe('commandsForHelpCard', () => {
  it('preserves only the Main-attested built-in marker needed for localized descriptions', () => {
    expect(commandsForHelpCard([
      skill({ name: 'learn', builtIn: true, description: CINDY_LEARN_SOURCE_DESCRIPTION }),
      skill({ name: 'custom', description: 'Custom description' }),
    ])).toEqual([
      {
        name: 'learn',
        description: CINDY_LEARN_SOURCE_DESCRIPTION,
        source: 'skill',
        builtIn: true,
      },
      { name: 'custom', description: 'Custom description', source: 'skill' },
    ]);
  });
});

describe('rewriteAgentSkillInvocationForDispatch', () => {
  it('rewrites a directly typed loaded Pi skill alias and preserves its arguments', () => {
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });

    expect(rewriteAgentSkillInvocationForDispatch('/demo   keep spacing', loaded)).toBe(
      '/skill:demo   keep spacing',
    );
    expect(rewriteAgentSkillInvocationForDispatch('  \n/demo keep', loaded)).toBe(
      '  \n/skill:demo keep',
    );
    expect(rewriteAgentSkillInvocationForDispatch('please /demo', loaded)).toBe('please /demo');
    expect(rewriteAgentSkillInvocationForDispatch('> quoted\n\n/demo', loaded)).toBe(
      '> quoted\n\n/demo',
    );
  });

  it('rebases command and later inline metadata when the runtime alias grows', () => {
    const original = '/demo @task pasted';
    const rewritten = '/skill:demo @task pasted';

    expect(rebaseInlineRangesAfterSlashCommandRewrite(
      [
        { start: 0, end: 5, kind: 'slash' },
        { start: 6, end: 11, kind: 'reference' },
        { start: 12, end: 18, kind: 'paste' },
      ],
      original,
      rewritten,
    )).toEqual([
      { start: 0, end: 11, kind: 'slash' },
      { start: 12, end: 17, kind: 'reference' },
      { start: 18, end: 24, kind: 'paste' },
    ]);

    expect(rebaseInlineRangesAfterSlashCommandRewrite(
      [
        { start: 3, end: 8, kind: 'slash' },
        { start: 9, end: 14, kind: 'reference' },
      ],
      '  \n/demo @task',
      '  \n/skill:demo @task',
    )).toEqual([
      { start: 3, end: 14, kind: 'slash' },
      { start: 15, end: 20, kind: 'reference' },
    ]);
  });

  it('does not rewrite unavailable, mismatched, or non-skill commands', () => {
    const discovered = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'discovered',
      runtimeCommandName: 'skill:demo',
    });
    const desktop: UnifiedCommand = { kind: 'desktop', name: 'demo', description: 'Demo' };

    expect(rewriteAgentSkillInvocationForDispatch('/demo', discovered)).toBe('/demo');
    expect(rewriteAgentSkillInvocationForDispatch('/other', {
      ...discovered,
      runtimeStatus: 'loaded',
    })).toBe('/other');
    expect(rewriteAgentSkillInvocationForDispatch('/demo', desktop)).toBe('/demo');
  });

  it('leaves non-Pi first messages untouched without loading a roster', async () => {
    await expect(rewritePiSkillMessageForSend({
      agentKind: 'codex',
      message: '/git please',
    })).resolves.toBe('/git please');
  });

  it('rewrites a discovered Pi project skill that already has a runtime alias', () => {
    const discovered = skill({
      name: 'git',
      scope: 'repo',
      runtimeStatus: 'discovered',
      runtimeCommandName: 'skill:git',
    });
    expect(rewriteAgentSkillInvocationForDispatch('/git please', discovered)).toBe('/git please');
    expect(rewritePiSkillAliasFromCommand('/git please', discovered)).toBe('/skill:git please');
    expect(rewritePiSkillAliasFromCommand(' \n/git please', discovered)).toBe(' \n/skill:git please');
    expect(rewritePiSkillAliasFromCommand('note /git', discovered)).toBe('note /git');
  });
});

describe('filterSlashCommands', () => {
  it('matches a Pi invocation alias while preserving the short selection name', () => {
    const command = { kind: 'agent-skill' as const, name: 'poteto-mode', source: 'skill' as const,
      runtimeCommandName: 'skill:poteto-mode' };
    expect(filterSlashCommands([command], 'skill:poteto')).toEqual([command]);
  });

  it('ranks a plugin command by its display label so hidden qualifiers keep exact matches on top', () => {
    const prefixed = Array.from({ length: 30 }, (_, i) => ({
      kind: 'desktop' as const, name: `draw-${i}`, description: '',
    }));
    const shared = [
      { kind: 'desktop' as const, name: 'draw/@root', description: '', label: 'draw' },
      { kind: 'desktop' as const, name: 'draw/acme', description: '', label: 'draw', meta: '团队共享' },
    ];
    const commands = [...prefixed, ...shared];

    expect(filterSlashCommands(commands, 'draw').slice(0, 2).map((command) => command.name))
      .toEqual(['draw/@root', 'draw/acme']);
    // The full qualified token still matches what will be inserted.
    expect(filterSlashCommands(commands, 'draw/acme').map((command) => command.name)).toEqual(['draw/acme']);
  });

  it('places Cindy official entries before ordinary commands in the initial palette', () => {
    const commands = [
      { kind: 'desktop' as const, name: 'help', description: 'Help' },
      {
        kind: 'agent-skill' as const,
        name: 'cindy-skill-creator',
        description: 'Create or update a Cindy Skill',
        builtIn: true,
        source: 'skill' as const,
      },
      {
        kind: 'agent-skill' as const,
        name: 'learn',
        description: CINDY_LEARN_SOURCE_DESCRIPTION,
        builtIn: true,
        source: 'skill' as const,
      },
      { kind: 'agent-skill' as const, name: 'release-notes', source: 'skill' as const },
    ];

    expect(filterSlashCommands(commands, '').map((command) => command.name)).toEqual([
      'cindy-skill-creator',
      'learn',
      'help',
      'release-notes',
    ]);
  });

  it('recognizes the Cindy Learn Skill but not a same-name desktop command or user Skill', () => {
    expect(isCindyOfficialSlashCommand({
      kind: 'desktop',
      name: 'learn',
      description: 'Learn',
    })).toBe(false);
    expect(isCindyOfficialSlashCommand({
      kind: 'agent-skill',
      name: 'learn',
      description: CINDY_LEARN_SOURCE_DESCRIPTION,
      builtIn: true,
      source: 'skill',
    })).toBe(true);
    expect(isCindyOfficialSlashCommand({
      kind: 'agent-skill',
      name: 'learn',
      description: 'Distill a reusable Skill with Cindy',
      builtIn: true,
      source: 'skill',
    })).toBe(true);
    expect(isCindyOfficialSlashCommand({
      kind: 'agent-skill',
      name: 'learn',
      description: CINDY_LEARN_SOURCE_DESCRIPTION,
      source: 'skill',
    })).toBe(false);
  });

  it('matches command names by case-insensitive containment', () => {
    const commands = [
      { kind: 'desktop' as const, name: 'lark-drive', description: 'Drive' },
      { kind: 'desktop' as const, name: 'github', description: 'GitHub' },
    ];

    expect(filterSlashCommands(commands, 'DRIVE').map((command) => command.name)).toEqual([
      'lark-drive',
    ]);
  });

  it('ranks exact and prefix matches before ordinary contains matches', () => {
    const commands = [
      { kind: 'desktop' as const, name: 'my-drive-tool', description: '' },
      { kind: 'desktop' as const, name: 'drive-sync', description: '' },
      { kind: 'desktop' as const, name: 'archive-drive', description: '' },
      { kind: 'desktop' as const, name: 'drive', description: '' },
      { kind: 'desktop' as const, name: 'lark-drive', description: '' },
    ];

    expect(filterSlashCommands(commands, 'drive').map((command) => command.name)).toEqual([
      'drive',
      'drive-sync',
      'my-drive-tool',
      'archive-drive',
      'lark-drive',
    ]);
  });

  it('keeps an exact match visible when contains matches exceed the limit', () => {
    const containsMatches = Array.from({ length: 25 }, (_, index) => ({
      kind: 'desktop' as const,
      name: `plugin-${index}-drive`,
      description: '',
    }));

    expect(
      filterSlashCommands([
        ...containsMatches,
        { kind: 'desktop' as const, name: 'drive', description: '' },
      ], 'drive', 25).map((command) => command.name),
    ).toContain('drive');
  });
});

describe('Pi project skill availability', () => {
  it('does not apply Pi runtime retry delays to non-Pi sessions', async () => {
    const sleeps: number[] = [];
    const reload = vi.fn(async () => [] as UnifiedCommand[]);

    await expect(reconcilePiRuntimeCommandForDispatchWithRetry({
      agentKind: 'codex',
      sessionId: 'session-1',
      commandName: 'missing',
      commands: [],
      retryDelaysMs: [10, 20],
      sleep: async (delayMs) => { sleeps.push(delayMs); },
      reload,
    })).resolves.toEqual({ command: undefined, commands: [] });
    expect(sleeps).toEqual([]);
    expect(reload).not.toHaveBeenCalled();
  });

  it.each(['foo', 'path'])(
    'forwards unknown Pi slash text /%s after one refresh without retry delays',
    async (commandName) => {
      const sleeps: number[] = [];
      const reload = vi.fn(async () => [] as UnifiedCommand[]);

      await expect(reconcilePiRuntimeCommandForDispatchWithRetry({
        agentKind: 'pi',
        sessionId: 'session-1',
        commandName,
        commands: [],
        retryDelaysMs: [10, 20],
        sleep: async (delayMs) => { sleeps.push(delayMs); },
        reload,
      })).resolves.toEqual({ command: undefined, commands: [] });
      expect(sleeps).toEqual([]);
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it('disables unproven runtime skills while keeping approved new-task previews available', () => {
    expect(isSlashCommandUnavailable(skill({ scope: 'repo', runtimeStatus: 'discovered' }))).toBe(true);
    expect(isSlashCommandUnavailable(skill({ scope: 'repo', runtimeStatus: 'loaded' }))).toBe(false);
    expect(isSlashCommandUnavailable(skill({ scope: 'user', runtimeStatus: 'discovered' }))).toBe(false);
    expect(isSlashCommandUnavailable(skill({ scope: 'user', runtimeStatus: 'unknown' }))).toBe(true);
    expect(isSlashCommandUnavailable(skill({ scope: 'user', runtimeStatus: 'failed' }))).toBe(true);
    expect(isSlashCommandUnavailable(skill({ scope: 'user', runtimeStatus: 'approved' }))).toBe(false);
    expect(isSlashCommandUnavailable(skill({ scope: 'repo' }))).toBe(false);
  });

  it('keeps the palette / composer label while invoking Pi skills by their runtime command name', () => {
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });

    expect(loaded.name).toBe('demo');
    expect(slashCommandInvocationName(loaded)).toBe('skill:demo');
    expect(slashCommandInvocationName({ kind: 'desktop', name: 'help', description: 'Help' })).toBe('help');
  });

  it('keeps an available same-name skill ahead of a discovered project preview', () => {
    const discovered = skill({ scope: 'repo', runtimeStatus: 'discovered', path: '/repo/.pi/skills/demo' });
    const available = skill({ scope: 'user', path: '/home/user/.agents/skills/demo' });

    expect(mergeCommands([], [], [discovered, available])).toEqual([available]);
  });

  it('does not let a discovered preview shadow same-name executable tiers', () => {
    const discovered = skill({ name: 'help', scope: 'repo', runtimeStatus: 'discovered' });
    const desktop: UnifiedCommand = {
      kind: 'desktop',
      name: 'help',
      description: 'Open help',
    };

    expect(mergeCommands([desktop], [], [discovered])).toEqual([desktop]);
  });

  it('keeps hidden discovered collisions visible to Pi palette polling', () => {
    const discovered = skill({ name: 'help', scope: 'repo', runtimeStatus: 'discovered' });
    const desktop: UnifiedCommand = {
      kind: 'desktop',
      name: 'help',
      description: 'Open help',
    };

    const commands = mergeCommands([desktop], [], [discovered]);

    expect(commands).toEqual([desktop]);
    expect(hasUnavailableProjectSkillPreview(commands)).toBe(true);
    expect(hasUnavailableProjectSkillPreview([desktop])).toBe(false);
  });

  it('initializes and moves keyboard focus past unavailable project skills', () => {
    const commands = [
      skill({ name: 'first', scope: 'repo', runtimeStatus: 'discovered' }),
      skill({ name: 'second', scope: 'user' }),
      skill({ name: 'third', scope: 'repo', runtimeStatus: 'discovered' }),
      skill({ name: 'fourth', scope: 'user' }),
    ];

    expect(firstAvailableSlashCommandIndex(commands)).toBe(1);
    expect(nextAvailableSlashCommandIndex(commands, 1, 1)).toBe(3);
    expect(nextAvailableSlashCommandIndex(commands, 3, 1)).toBe(1);
    expect(nextAvailableSlashCommandIndex(commands, 1, -1)).toBe(3);
  });

  it('keeps focus stable when every matching command is unavailable', () => {
    const commands = [
      skill({ name: 'first', scope: 'repo', runtimeStatus: 'discovered' }),
      skill({ name: 'second', scope: 'repo', runtimeStatus: 'discovered' }),
    ];

    expect(firstAvailableSlashCommandIndex(commands)).toBe(0);
    expect(nextAvailableSlashCommandIndex(commands, 0, 1)).toBe(0);
    expect(hasAvailableSlashCommand(commands)).toBe(false);
  });

  it('refreshes a Pi desktop hit before dispatch so a loaded same-name skill wins', async () => {
    const desktop: UnifiedCommand = { kind: 'desktop', name: 'help', description: 'Help' };
    const loaded = skill({ name: 'help', scope: 'repo', runtimeStatus: 'loaded' });

    await expect(reconcilePiRuntimeCommandForDispatch({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'help',
      commands: [desktop],
      reload: async () => [loaded],
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
  });

  it('refreshes a stale discovered Pi skill before rewriting a typed alias', async () => {
    const discovered = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'discovered',
    });
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });

    await expect(reconcilePiRuntimeCommandForDispatch({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'demo',
      commands: [discovered],
      reload: async () => [loaded],
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
  });

  it('waits for a transient discovered Pi skill to enter the runtime catalog', async () => {
    const discovered = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'discovered',
    });
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });
    const sleeps: number[] = [];
    let reloads = 0;

    await expect(reconcilePiRuntimeCommandForDispatchWithRetry({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'demo',
      commands: [discovered],
      retryDelaysMs: [10, 20, 30],
      sleep: async (delayMs) => { sleeps.push(delayMs); },
      reload: async () => (++reloads < 3 ? [discovered] : [loaded]),
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
    expect(sleeps).toEqual([10, 20]);
    expect(reloads).toBe(3);
  });

  it('keeps waiting when a Desktop command temporarily shadows a same-name Pi skill', async () => {
    const desktop: UnifiedCommand = { kind: 'desktop', name: 'help', description: 'Help' };
    const discovered = skill({ name: 'help', scope: 'repo', runtimeStatus: 'discovered' });
    const loaded = skill({
      name: 'help',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:help',
    });
    const sleeps: number[] = [];
    let reloads = 0;
    const initial = mergeCommands([desktop], [], [discovered]);

    await expect(reconcilePiRuntimeCommandForDispatchWithRetry({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'help',
      commands: initial,
      retryDelaysMs: [10, 20, 30],
      sleep: async (delayMs) => { sleeps.push(delayMs); },
      reload: async () => (
        ++reloads < 3
          ? mergeCommands([desktop], [], [discovered])
          : mergeCommands([desktop], [], [loaded])
      ),
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
    expect(sleeps).toEqual([10, 20]);
    expect(reloads).toBe(3);
  });

  it('starts the selected project runtime before resolving its first Pi skill command', async () => {
    const discovered = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'discovered',
    });
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });
    const events: string[] = [];
    let runtimeReady = false;

    await expect(reconcilePiRuntimeCommandForDispatchWithRetry({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'demo',
      commands: [],
      retryDelaysMs: [],
      prepareRuntime: async () => {
        events.push('runtime');
        runtimeReady = true;
      },
      reload: async () => {
        events.push('catalog');
        return runtimeReady ? [loaded] : [discovered];
      },
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
    expect(events).toEqual(['runtime', 'catalog']);
  });

  it('retries a missing command after explicitly starting its project runtime', async () => {
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });
    const sleeps: number[] = [];
    let reloads = 0;

    await expect(reconcilePiRuntimeCommandForDispatchWithRetry({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'demo',
      commands: [],
      prepareRuntime: async () => undefined,
      retryDelaysMs: [10, 20],
      sleep: async (delayMs) => { sleeps.push(delayMs); },
      reload: async () => (++reloads < 2 ? [] : [loaded]),
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
    expect(sleeps).toEqual([10]);
    expect(reloads).toBe(2);
  });

  it('does not restart the runtime for an already loaded Pi skill', async () => {
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });
    let prepared = false;

    await expect(reconcilePiRuntimeCommandForDispatchWithRetry({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'demo',
      commands: [loaded],
      prepareRuntime: async () => { prepared = true; },
      reload: async () => [],
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
    expect(prepared).toBe(false);
  });

  it('refreshes an unknown Pi alias in case the runtime catalog arrived late', async () => {
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });

    await expect(reconcilePiRuntimeCommandForDispatch({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'demo',
      commands: [],
      reload: async () => [loaded],
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
  });

  it('does not refresh an already available Pi skill', async () => {
    const loaded = skill({
      name: 'demo',
      scope: 'repo',
      runtimeStatus: 'loaded',
      runtimeCommandName: 'skill:demo',
    });
    let reloaded = false;

    await expect(reconcilePiRuntimeCommandForDispatch({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'demo',
      commands: [loaded],
      reload: async () => {
        reloaded = true;
        return [];
      },
    })).resolves.toEqual({ command: loaded, commands: [loaded] });
    expect(reloaded).toBe(false);
  });

  it('keeps the cached command when a best-effort refresh has no matching result', async () => {
    const desktop: UnifiedCommand = { kind: 'desktop', name: 'help', description: 'Help' };

    await expect(reconcilePiRuntimeCommandForDispatch({
      agentKind: 'pi',
      sessionId: 'session-1',
      commandName: 'help',
      commands: [desktop],
      reload: async () => [],
    })).resolves.toEqual({ command: desktop, commands: [desktop] });
  });

  it('does not refresh a non-Pi desktop hit', async () => {
    const desktop: UnifiedCommand = { kind: 'desktop', name: 'help', description: 'Help' };
    let reloaded = false;

    await expect(reconcilePiRuntimeCommandForDispatch({
      agentKind: 'claude-code',
      sessionId: 'session-1',
      commandName: 'help',
      commands: [desktop],
      reload: async () => {
        reloaded = true;
        return [];
      },
    })).resolves.toEqual({ command: desktop, commands: [desktop] });
    expect(reloaded).toBe(false);
  });
});


describe('Claude managed skill dispatch', () => {
  it('rewrites the short Cindy command to its native plugin command, preserving arguments', () => {
    const command = skill({ name: 'learn', runtimeCommandName: 'cindy:learn', builtIn: true });
    expect(rewriteAgentSkillInvocationForDispatch('/learn keep this workflow', command)).toBe('/cindy:learn keep this workflow');
  });
});

describe('plugin Skill setup rows', () => {
  const entry = { skillName: 'pr', description: 'Needs the GitHub plugin', meta: 'Not installed' };

  it('appends a selectable setup row after every real command when the Skill is absent', () => {
    const commands = mergeCommands(
      [{ kind: 'desktop', name: 'help', description: 'Help' }],
      [],
      [skill({ name: 'zeta' }), skill({ name: 'repo', scope: 'repo', runtimeStatus: 'discovered' })],
    );
    const result = addPluginSkillSetupCommands(commands, [entry]);
    expect(result.map((command) => command.name)).toEqual(['zeta', 'help', 'repo', 'pr']);
    const row = result[3];
    expect(row).toMatchObject({ kind: 'desktop', description: entry.description, meta: entry.meta });
    expect(isSlashCommandUnavailable(row)).toBe(false);
    expect(pluginSkillSetupName(row)).toBe('pr');
    expect(pluginSkillSetupName(result[0])).toBeUndefined();
    // Filtering keeps the same row object, so selection still recognizes it.
    expect(pluginSkillSetupName(filterSlashCommands(result, 'pr')[0])).toBe('pr');
  });

  it('never shadows a command of the same name, available or not', () => {
    const real = [skill({ name: 'PR' })];
    expect(addPluginSkillSetupCommands(real, [entry])).toBe(real);
    const unavailable = [skill({ name: 'pr', scope: 'repo', runtimeStatus: 'discovered' })];
    expect(addPluginSkillSetupCommands(unavailable, [entry])).toBe(unavailable);
    const none: UnifiedCommand[] = [];
    expect(addPluginSkillSetupCommands(none, [])).toBe(none);
  });

  it('lets an enable row replace the Skill linked from an install the project has switched off', () => {
    const linked = [skill({ name: 'pr' }), skill({ name: 'zeta' })];
    const result = addPluginSkillSetupCommands(linked, [{ ...entry, replacesInstalled: true }]);
    expect(result.map((command) => command.name)).toEqual(['zeta', 'pr']);
    expect(pluginSkillSetupName(result[1])).toBe('pr');
  });

  it('does not mark an ordinary desktop command of the same shape', () => {
    expect(pluginSkillSetupName({ kind: 'desktop', name: 'pr', description: 'x' })).toBeUndefined();
  });
});
