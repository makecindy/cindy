import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { CINDY_LEARN_SOURCE_DESCRIPTION } from '../../../shared/cindyBuiltInSkills';
import { DesktopCommandRegistry } from '../../../main/commands/registry';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  addPluginSkillSetupCommands,
  commandsForHelpCard,
  filterSlashCommands,
  firstAvailableSlashCommandIndex,
  hasAvailableSlashCommand,
  hasUnavailableProjectSkillPreview,
  invalidateSlashCommandCache,
  isCindyOfficialSlashCommand,
  isSlashCommandUnavailable,
  loadAllCommands,
  mergeCommands,
  nextAvailableSlashCommandIndex,
  peekCachedCommands,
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
  sources: { desktopCommands?: UnifiedCommand[]; agentCommands?: UnifiedCommand[]; hostClientMode?: boolean } = {},
) {
  vi.stubGlobal('window', {
    electronAPI: {
      hostClientMode: sources.hostClientMode,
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

it.each([false, true])('filters official Learn in client mode when the desktop source rejects (%s)', async (rejectDirectory) => {
  const personal = skill({ name: 'learn', source: 'user' });
  const jumpSkill = skill({ name: 'jump-session' });
  const jump: UnifiedCommand = { kind: 'desktop', name: 'jump-session', description: '' };
  const agent: UnifiedCommand = { kind: 'agent-builtin', name: 'compact', description: '' };
  stubCommandLists({ success: true, skills: [
    jumpSkill,
    skill({ name: 'learn', builtIn: true, description: CINDY_LEARN_SOURCE_DESCRIPTION }),
    personal,
  ] }, { desktopCommands: [jump], agentCommands: [agent], hostClientMode: true });
  if (rejectDirectory) {
    vi.mocked(window.electronAPI.maker.listDesktopCommands).mockRejectedValueOnce(Error('fixture IPC unavailable'));
  }
  await expect(loadAllCommands('claude-code', null))
    .resolves.toEqual([jumpSkill, personal, ...(rejectDirectory ? [] : [jump]), agent]);
});

it('keeps the parent embedded name precedence and official Learn', async () => {
  const jumpSkill = skill({ name: 'jump-session' });
  const jump: UnifiedCommand = { kind: 'desktop', name: 'jump-session', description: '' };
  const learn = skill({ name: 'learn', builtIn: true, description: CINDY_LEARN_SOURCE_DESCRIPTION });
  stubCommandLists({ success: true, skills: [jumpSkill, learn] }, { desktopCommands: [jump] });
  await expect(loadAllCommands('claude-code', null)).resolves.toEqual([learn, jumpSkill]);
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

it('pairs forced Device Link Pi reads only within one refresh', async () => {
  stubCommandLists({ success: true, skills: [] });
  const invoke = vi.fn(async (_device: string, _channel: string, _args: [string, { paletteRefreshId?: string }]) =>
    ({ success: true, commands: [], skills: [] }));
  Object.assign(window.electronAPI, { deviceLink: { invoke } });
  await loadAllCommands('pi', '/project', { forceReload: true }, 'task-computer');
  await loadAllCommands('pi', '/project', { forceReload: true }, 'task-computer');
  const ids = invoke.mock.calls.map(([, , args]) => args[1].paletteRefreshId);
  expect(ids).toEqual([expect.any(String), ids[0], expect.any(String), ids[2]]);
  expect(ids[0]).not.toBe(ids[2]);
});

it('returns newly installed skills when forced Pi refreshes share a queued skill read', async () => {
  stubCommandLists({ success: true, skills: [] });
  const installed = [skill({ name: 'first' })];
  const inspections = new Map<string, UnifiedCommand[]>();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const commands = vi.fn(async (_agent: string, { paletteRefreshId }: { paletteRefreshId: string }) => {
    inspections.set(paletteRefreshId, [...installed]);
    return { success: true, commands: [] };
  });
  const skills = vi.fn(async (_agent: string, { paletteRefreshId }: { paletteRefreshId: string }) => {
    const snapshot = inspections.get(paletteRefreshId) ?? [...installed];
    await blocked;
    return { success: true, skills: snapshot };
  });
  Object.assign(window.electronAPI.maker, { listAgentCommands: commands, listAgentSkills: skills });
  const refresh = () => loadAllCommands('pi', '/project', { forceReload: true });
  const first = refresh();
  const second = refresh();
  await vi.waitFor(() => expect(commands).toHaveBeenCalledTimes(2));
  const added = skill({ name: 'added' });
  installed.push(added);
  const latest = refresh();
  await vi.waitFor(() => expect(commands).toHaveBeenCalledTimes(3));
  release();
  const results = await Promise.all([first, second, latest]);
  expect(skills).toHaveBeenCalledTimes(2);
  expect(results[2]).toContainEqual(added);
});

describe('shared-task guest palette', () => {
  it('lists only this computer\'s Desktop commands instead of asking the host or this computer for its agent roster', async () => {
    stubCommandLists({ success: true, skills: [skill({ name: 'local-only' })] }, {
      agentCommands: [{ kind: 'agent-builtin', name: 'local-agent', description: 'Local' } as UnifiedCommand],
    });
    const invoke = vi.fn(async () => ({ success: true, commands: [], skills: [] }));
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const peer = sharedTaskHostPeer('shared-task', 'host-device');

    await expect(loadAllCommands('claude-code', '/project', { forceReload: true }, peer)).resolves.toEqual([
      { kind: 'desktop', name: 'learn', description: 'Learn' },
    ]);
    expect(invoke).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.listAgentCommands).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.listAgentSkills).not.toHaveBeenCalled();
    expect(window.electronAPI.maker.listDesktopCommands).toHaveBeenCalledWith({ deviceId: peer });

    await loadAllCommands('claude-code', '/project', { forceReload: true }, 'task-computer');
    expect(invoke).toHaveBeenCalledWith('task-computer', 'maker:list-agent-commands', expect.anything());
    expect(invoke).toHaveBeenCalledWith('task-computer', 'maker:list-agent-skills', expect.anything());
  });
});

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

describe('filterSlashCommands properties from fix history', () => {
  const nameArb = fc.string({ unit: fc.constantFrom('a', 'A', 'b', 'B', '-', ':', '图'), minLength: 1, maxLength: 5 });
  const commandArb: fc.Arbitrary<UnifiedCommand> = fc.oneof(
    fc.record({ name: nameArb, runtimeCommandName: fc.option(nameArb, { nil: undefined }) }).map(({ name, runtimeCommandName }) => ({
      kind: 'agent-skill' as const, name, source: 'skill' as const, ...(runtimeCommandName ? { runtimeCommandName } : {}),
    }) as UnifiedCommand),
    fc.record({ name: nameArb, label: fc.option(nameArb, { nil: undefined }) }).map(({ name, label }) => ({
      kind: 'desktop' as const, name, description: '', ...(label ? { label } : {}),
    }) as UnifiedCommand),
  );
  const visibleNames = (command: UnifiedCommand): string[] => {
    const names = [command.name];
    if (command.kind === 'agent-skill' && command.runtimeCommandName) names.push(command.runtimeCommandName);
    if (command.kind === 'desktop' && command.label) names.push(command.label);
    return names.map((name) => name.toLowerCase());
  };
  const bestRank = (command: UnifiedCommand, q: string): number => {
    const ranks = visibleNames(command).map((name) => (name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : 3));
    return Math.min(...ranks);
  };

  it('returns exactly the commands any visible name of which contains the query, best match first', () => {
    fc.assert(
      fc.property(
        fc.array(commandArb, { maxLength: 12 }),
        fc.string({ unit: fc.constantFrom('a', 'B', '-', ':', '图'), maxLength: 3 }),
        fc.constantFrom('', ' '),
        (commands, rawQuery, pad) => {
          const q = rawQuery.toLowerCase();
          const result = filterSlashCommands(commands, `${pad}${rawQuery}${pad}`);
          const expected = commands.filter((command) => !q || bestRank(command, q) < 3);
          expect(new Set(result)).toEqual(new Set(expected));
          expect(result).toHaveLength(expected.length);
          if (!q) return;
          for (let i = 1; i < result.length; i += 1) {
            const [prev, next] = [bestRank(result[i - 1], q), bestRank(result[i], q)];
            expect(prev).toBeLessThanOrEqual(next);
            if (prev === next) expect(commands.indexOf(result[i - 1])).toBeLessThan(commands.indexOf(result[i]));
          }
        },
      ),
      { seed: 0x9c01, numRuns: 400 },
    );
  });
});

describe('unified local and remote slash command cache', () => {
  afterEach(() => {
    setDataOwnerGeneration(null);
    vi.useRealTimers();
  });

  function setupCacheStubs() {
    const listDesktopCommands = vi.fn(async () => ({
      success: true,
      commands: [{ kind: 'desktop', name: 'clear', description: 'Clear' }] as UnifiedCommand[],
    }));
    const listAgentCommands = vi.fn(async () => ({
      success: true,
      commands: [{ kind: 'agent-builtin', name: 'compact', description: 'Compact' }] as UnifiedCommand[],
      runtimeStatus: undefined as 'loaded' | 'pending' | undefined,
    }));
    const listAgentSkills = vi.fn(async (_kind: string, params?: { workingDir?: string; sessionId?: string }) => ({
      success: true,
      skills: [skill({ name: `skill-${params?.sessionId ?? params?.workingDir ?? 'global'}` })],
    }));
    const invoke = vi.fn(async (_deviceId: string, channel: string) => (
      channel === 'maker:list-agent-commands'
        ? { success: true, commands: [{ kind: 'agent-builtin', name: 'remote-cmd', description: '' }] }
        : { success: true, skills: [skill({ name: 'remote-skill' })] }
    ));
    vi.stubGlobal('window', {
      electronAPI: {
        hostClientMode: false,
        maker: { listDesktopCommands, listAgentCommands, listAgentSkills },
        deviceLink: { invoke },
      },
    });
    return { listDesktopCommands, listAgentCommands, listAgentSkills, invoke };
  }

  it('caches local reads for peekCachedCommands and preferWarmCache while keeping default loadAllCommands fresh', async () => {
    const s = setupCacheStubs();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1' })).toBeNull();

    const first = await loadAllCommands('claude-code', '/alpha', { sessionId: 's1' });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);

    const peeked = peekCachedCommands('claude-code', '/alpha', { sessionId: 's1' });
    expect(peeked?.commands).toEqual(first);

    const warm = await loadAllCommands('claude-code', '/alpha', { sessionId: 's1', preferWarmCache: true });
    expect(warm).toEqual(first);
    expect(s.listAgentSkills).toHaveBeenCalledTimes(1);
    expect(s.listDesktopCommands).toHaveBeenCalledTimes(1);
    expect(s.listAgentCommands).toHaveBeenCalledTimes(1);

    await loadAllCommands('claude-code', '/alpha', { sessionId: 's1' });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(2);

    await loadAllCommands('claude-code', '/alpha', { sessionId: 's1', preferWarmCache: true, forceReload: true });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(3);

    await loadAllCommands('claude-code', '/alpha', { sessionId: 's1', preferWarmCache: true, requireReviewAvailability: true });
    expect(s.listAgentSkills).toHaveBeenCalledTimes(4);
  });

  it('isolates cache keys across owner generation, device, agent, pluginEngine, workingDir, sessionId, and skip flags', async () => {
    setupCacheStubs();
    setDataOwnerGeneration('owner-a');
    await loadAllCommands('claude-code', '/alpha', { sessionId: 's1' });

    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1' })).not.toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's2' })).toBeNull();
    expect(peekCachedCommands('claude-code', '/beta', { sessionId: 's1' })).toBeNull();
    expect(peekCachedCommands('codex', '/alpha', { sessionId: 's1' })).toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1', pluginEngineSkills: true })).toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1', skipAgentSkills: true })).toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1', skipAgentCommands: true })).toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1', allowManagedPiPackagePreview: false })).toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1' }, 'dev-1')).toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1', contextReady: false })).toBeNull();

    setDataOwnerGeneration('owner-b');
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 's1' })).toBeNull();
  });

  it('enforces 30s TTL expiration, 64-entry LRU eviction, and scoped invalidation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T00:00:00Z'));
    setupCacheStubs();

    await loadAllCommands('claude-code', '/alpha', { sessionId: 'ttl-test' });
    await loadAllCommands('claude-code', '/remote', { sessionId: 'remote-keep' }, 'dev-remote');

    vi.advanceTimersByTime(29_999);
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 'ttl-test' })).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 'ttl-test' })).toBeNull();

    await loadAllCommands('claude-code', '/alpha', { sessionId: 'local-inv' });
    await loadAllCommands('claude-code', '/remote', { sessionId: 'remote-keep' }, 'dev-remote');
    invalidateSlashCommandCache({ deviceId: null });
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 'local-inv' })).toBeNull();
    expect(peekCachedCommands('claude-code', '/remote', { sessionId: 'remote-keep' }, 'dev-remote')).not.toBeNull();

    invalidateSlashCommandCache();
    expect(peekCachedCommands('claude-code', '/remote', { sessionId: 'remote-keep' }, 'dev-remote')).toBeNull();

    for (let i = 0; i < 65; i += 1) {
      await loadAllCommands('claude-code', '/alpha', { sessionId: `lru-${i}` });
    }
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 'lru-0' })).toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 'lru-1' })).not.toBeNull();
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 'lru-64' })).not.toBeNull();
  });

  it('does not let an invalidated in-flight response repopulate the cache or queue a stale flight', async () => {
    const s = setupCacheStubs();
    type SkillResult = Awaited<ReturnType<typeof s.listAgentSkills>>;
    let resolveOld!: (value: SkillResult) => void;
    s.listAgentSkills.mockImplementationOnce(() => new Promise((resolve) => {
      resolveOld = resolve;
    }));

    const oldLoad = loadAllCommands('claude-code', '/alpha', { sessionId: 'stale-flight' });
    await Promise.resolve();
    invalidateSlashCommandCache();
    s.listAgentSkills.mockResolvedValueOnce({ success: true, skills: [skill({ name: 'fresh-skill' })] });
    const freshLoad = loadAllCommands('claude-code', '/alpha', {
      sessionId: 'stale-flight',
      forceReload: true,
    });

    expect(s.listAgentSkills).toHaveBeenCalledTimes(2);
    await freshLoad;
    resolveOld({ success: true, skills: [skill({ name: 'stale-skill' })] });
    await oldLoad;

    const cached = peekCachedCommands('claude-code', '/alpha', { sessionId: 'stale-flight' });
    expect(cached?.commands.map((command) => command.name)).toContain('fresh-skill');
    expect(cached?.commands.map((command) => command.name)).not.toContain('stale-skill');
  });

  it('never caches partial failures or pending Pi runtime status, and replays loaded Pi status on warm hit', async () => {
    const s = setupCacheStubs();
    s.listAgentSkills.mockResolvedValueOnce({ success: false, skills: [] });
    await loadAllCommands('claude-code', '/alpha', { sessionId: 'fail-skill' });
    expect(peekCachedCommands('claude-code', '/alpha', { sessionId: 'fail-skill' })).toBeNull();

    s.listAgentCommands.mockResolvedValueOnce({ success: true, commands: [], runtimeStatus: 'pending' });
    await loadAllCommands('pi', '/alpha', { sessionId: 'pi-pending' });
    expect(peekCachedCommands('pi', '/alpha', { sessionId: 'pi-pending' })).toBeNull();

    s.listAgentCommands.mockResolvedValueOnce({ success: true, commands: [], runtimeStatus: 'loaded' });
    await loadAllCommands('pi', '/alpha', { sessionId: 'pi-loaded' });
    expect(peekCachedCommands('pi', '/alpha', { sessionId: 'pi-loaded' })?.piRuntimeStatus).toBe('loaded');

    const onPiRuntimeStatus = vi.fn();
    await loadAllCommands('pi', '/alpha', { sessionId: 'pi-loaded', preferWarmCache: true, onPiRuntimeStatus });
    expect(onPiRuntimeStatus).toHaveBeenCalledWith('loaded');
  });
});
