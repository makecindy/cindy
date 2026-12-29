import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import { LOCAL_AGENT_CLIENT } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

const flagSettingsMock = vi.hoisted(() => ({
  fail: false,
  stagingDirs: [] as string[],
  wroteFile: false,
}));

vi.mock('../managed-skill-plugins.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../managed-skill-plugins.js')>();
  return {
    ...actual,
    prepareManagedSkillPlugins: async (
      ...args: Parameters<typeof actual.prepareManagedSkillPlugins>
    ) => {
      const prepared = await actual.prepareManagedSkillPlugins(...args);
      if (prepared.stagingDir) flagSettingsMock.stagingDirs.push(prepared.stagingDir);
      return prepared;
    },
  };
});

vi.mock('../flag-settings-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../flag-settings-file.js')>();
  return {
    ...actual,
    materializeClaudeFlagSettings: async (
      ...args: Parameters<typeof actual.materializeClaudeFlagSettings>
    ) => {
      if (flagSettingsMock.fail) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      const delivery = await actual.materializeClaudeFlagSettings(...args);
      flagSettingsMock.wroteFile = delivery.kind === 'file';
      return delivery;
    },
  };
});

import { ClaudeCodeAgent } from '../index.js';
import { CLAUDE_INLINE_SETTINGS_ARGV_BUDGET } from '../flag-settings-file.js';

const tempDirs: string[] = [];
const liveHandles: Awaited<ReturnType<ClaudeCodeAgent['startSession']>>[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createDeps(): AgentDeps {
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return {};
    },
  };
  return {
    auth,
    runtimeConfig: {
      systemPrompt: 'GLOBAL CINDY HOST PROMPT',
      answerDeliveryPrompt: 'CINDY ANSWER DELIVERY FIXTURE',
    },
    binaryPath: process.execPath,
    logger: createNoopLogger(),
    getGhostRosterPrompt: vi.fn(() => 'GLOBAL GHOST ROSTER'),
  };
}

function createFakeQuery() {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
    },
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    mcpServerStatus: vi.fn(async (): Promise<Array<{ name: string; status: string; scope?: string }>> => []),
    setMcpServers: vi.fn(async (servers: Record<string, unknown>) => ({ added: [], removed: servers.custom_magpie ? [] : ['custom_magpie'], errors: {} })),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-bot-skills-'));
  tempDirs.push(dir);
  return dir;
}

const OWN_SKILL_ROOT = '/userdata/bot-skills/bot-1';

async function startBotSession(input: {
  query?: ReturnType<typeof createFakeQuery>;
  duplicateResolver?: AgentDeps['resolveLocalMcpDuplicateChoices'];
  ownSkillPluginRoots?: string[];
  reviewMode?: boolean;
  remote?: boolean;
  ordinary?: boolean;
  localHostOnly?: boolean;
  hostedGuest?: boolean;
  managed?: boolean;
  disabled?: boolean;
  allowManaged?: boolean;
  catalogState?: 'failed' | 'disabled' | 'missing' | 'user-collision';
  projectContext?: boolean;
  availableModels?: NonNullable<AgentDeps['capabilityAdditions']>['availableModels'];
  resolveSessionEnvironment?: AgentDeps['resolveSessionEnvironment'];
}) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();
  sdkMock.query.mockReturnValue(input.query ?? createFakeQuery());

  const deps = createDeps();
  if (input.availableModels) deps.capabilityAdditions = { availableModels: input.availableModels };
  if (input.resolveSessionEnvironment) deps.resolveSessionEnvironment = input.resolveSessionEnvironment;
  if (input.duplicateResolver) {
    deps.resolveLocalMcpDuplicateChoices = input.duplicateResolver;
    deps.mcpProviders = ['custom_magpie', 'other'].map(name => ({ name,
      toClaudeSdkConfig: () => ({ type: 'http', url: 'http://localhost:3425/mcp' }),
    }));
  }
  if (input.managed) {
    await fs.mkdir(`${configDir}/managed/learn`, { recursive: true });
    await fs.writeFile(`${configDir}/managed/learn/SKILL.md`, '---\nname: learn\ndescription: Fixture\n---\nBody');
    deps.getManagedSkills = async () => [{kind: 'agent-skill', name: 'learn', path: `${configDir}/managed/learn/SKILL.md`,
      source: 'skill', enabled: true, claudeCommandName: 'cindy:learn'}];
    if (input.disabled) deps.getDisabledSkillPaths = () => [`${configDir}/managed/learn`];
  }
  let remoteOptions: unknown;
  if (input.remote) {
    deps.remoteCcQueryFactory = async ({ startParams, botSession }) => {
      expect(botSession).toBe(!input.reviewMode && !input.ordinary);
      remoteOptions = startParams.extraOptions;
      return createFakeQuery() as never;
    };
  }
  const agent = new ClaudeCodeAgent(deps);
  const handle = await agent.startSession({
    sessionId: 'session-bot-skills',
    model: 'claude-opus-4-6',
    workingDir,
    ...(input.hostedGuest ? { deviceHosted: {
      workingDir, platform: process.platform, pathPlatform: process.platform,
      shell: 'fixture-shell', isGitRepo: false,
      extraDirs: [], writableDirs: [],
      tunnelUrl: 'http://127.0.0.1:12345', tunnelToken: 'fixture', mcpServers: ['notebook'],
      guest: true, guestHome: configDir,
      guestProvider: { providerId: 'fixture', modelIds: ['claude-opus-4-6'], routeToken: 'fixture' },
    }, providerId: 'fixture' } : {}),
    ...(input.localHostOnly !== undefined ? {
      [LOCAL_AGENT_CLIENT]: {url:'http://127.0.0.1:12345/mcp/fixture',token:'fixture-token',hostToolsOnly:input.localHostOnly,mcpName:'notebook'},
      makerMemoryEnabled: false,
      makerMemoryIndexSnapshot: 'PRIVATE_MEMORY_INDEX_CANARY',
    } : {}),
    ...(input.remote ? { remoteHostId: 'remote-bot-host' } : {}),
    permissionMode: 'acceptEdits',
    botProfilePrompt: 'BOT SOUL',
    botProfileContextPrompt: 'BOT HOME CONTEXT',
    userPrompt: 'GLOBAL USER PROMPT',
    ...(input.reviewMode ? { reviewMode: true as const } : {}),
    botRuntimeProfile: input.ordinary ? undefined : {
      botId: 'bot-1',
      profileVersion: 1,
      skillPolicy: {
        mode: input.allowManaged !== undefined ? 'allowlist' : 'inherit',
        configured: input.allowManaged ? [input.catalogState === 'user-collision' ? 'learn' : 'cindy:learn'] : [],
        catalog: !input.managed || input.catalogState === 'missing' ? [] : [
          { name: 'cindy:learn', runtimeCommandName: 'cindy:learn', path: `${configDir}/managed/learn`,
            enabled: input.catalogState !== 'disabled',
            runtimeStatus: input.catalogState === 'failed' ? 'failed' as const : 'loaded' as const },
          ...(input.catalogState === 'user-collision'
            ? [{ name: 'learn', path: `${configDir}/user/learn/SKILL.md`, enabled: true }] : []),
        ],
        ...(input.ownSkillPluginRoots
          ? {
              ownSkills: [{ name: 'weekly-report', path: `${OWN_SKILL_ROOT}/skills/weekly-report` }],
              ownSkillPluginRoots: input.ownSkillPluginRoots,
            }
          : {}),
      },
      mcpPolicy: { mode: 'inherit', configured: [], catalog: [] },
      toolsetPolicy: { mode: 'inherit', configured: [], catalog: [] },
      ...(input.projectContext ? { projectContext: true } : {}),
    },
  });

  liveHandles.push(handle);
  const options = (input.remote ? remoteOptions : sdkMock.query.mock.calls.at(-1)?.[0]?.options) as
    | {
        plugins?: Array<{ type: string; path: string }>;
        tools?: string[];
        mcpServers?: Record<string, {type:string;url:string;headers?:Record<string,string>}>;
        settingSources?: string[];
        disallowedTools?: string[];
        strictMcpConfig?: boolean;
        settings?: { autoMemoryEnabled?: boolean; autoDreamEnabled?: boolean; skillOverrides?: Record<string, string>; deniedMcpServers?: Array<{serverName: string}> };
        systemPrompt?: { append?: string };
      }
    | undefined;
  if (!options) throw new Error('expected sdk query options');
  return options;
}

it.each([false, true])('local client-only sessions expose only their own tools (shared=%s)', async (hostedGuest) => {
  const ordinary = await startBotSession({ordinary:true,managed:true});
  const partner = await startBotSession({ordinary:true,managed:true,localHostOnly:true,hostedGuest});
  expect(partner.tools).toEqual([]);
  expect(partner.settingSources).toEqual([]);
  expect(partner.plugins ?? []).toEqual([]);
  expect(partner.strictMcpConfig).toBe(true);
  expect(Object.keys(partner.mcpServers ?? {})).toEqual(['notebook']);
  expect(partner.mcpServers?.notebook.headers?.Authorization).toBe('Bearer fixture-token');
  const prompt = partner.systemPrompt?.append ?? '';
  expect(prompt).toContain('GLOBAL CINDY HOST PROMPT');
  expect(prompt).toContain('CINDY ANSWER DELIVERY FIXTURE');
  if (hostedGuest) expect(prompt).not.toContain('GLOBAL GHOST ROSTER');
  else expect(prompt).toContain('GLOBAL GHOST ROSTER');
  expect(prompt).toContain('GLOBAL USER PROMPT');
  expect(prompt).not.toContain('PRIVATE_MEMORY_INDEX_CANARY');
  if (!hostedGuest) expect(prompt).toBe(ordinary.systemPrompt?.append);
  const delegated = await startBotSession({ordinary:true,localHostOnly:false,hostedGuest});
  if (hostedGuest) expect(delegated.tools).toContain('WebSearch');
  else {
    expect(delegated.tools).toBeUndefined();
    expect(delegated.systemPrompt?.append).toBe(prompt);
  }
});

afterEach(async () => {
  await Promise.all(liveHandles.splice(0).map((handle) => handle.close()));
  for (const [call] of sdkMock.query.mock.calls) {
    for (const plugin of call.options.plugins ?? []) {
      if (plugin.path === OWN_SKILL_ROOT) continue;
      await vi.waitFor(async () => {
        await expect(fs.stat(path.dirname(plugin.path))).rejects.toMatchObject({ code: 'ENOENT' });
      });
    }
  }
  vi.restoreAllMocks();
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  flagSettingsMock.wroteFile = false;
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Claude Code mounts the Bot\'s own learned Skills', () => {
  it.each(['cindy', 'claude'] as const)('applies the explicit %s source choice to ordinary local sessions', async choice => {
    const duplicateResolver = vi.fn(async () => ({
      skipHostServers: choice === 'claude' ? ['custom_magpie'] : [],
      denyNativeServers: choice === 'cindy' ? ['magpie'] : [],
      nativeServersToKeep: choice === 'claude' ? ['magpie'] : [],
    }));
    const query = createFakeQuery();
    query.mcpServerStatus.mockResolvedValue([{ name: 'magpie', status: 'connected', scope: 'user' }]);
    const options = await startBotSession({ ordinary: true, duplicateResolver, query });
    expect(Object.keys(options.mcpServers ?? {})).toEqual(['custom_magpie', 'other']);
    if (choice === 'claude') {
      expect(query.setMcpServers).toHaveBeenNthCalledWith(1, options.mcpServers);
      expect(query.setMcpServers).toHaveBeenNthCalledWith(2, { other: options.mcpServers!.other });
      expect(query.setMcpServers.mock.calls[1]![0].other).toBe(options.mcpServers!.other);
    } else expect(query.setMcpServers).not.toHaveBeenCalled();
    expect(options.settings?.deniedMcpServers ?? []).toEqual(choice === 'cindy' ? [{ serverName: 'magpie' }] : []);
    expect(options.settingSources).toEqual(['user', 'project', 'local']);
    expect(options.strictMcpConfig).toBeUndefined();
  });
  it.each(['missing', 'failed', 'pending', 'error', 'update-error'])('keeps available connections when native selection is %s', async status => {
    const query = createFakeQuery();
    if (status === 'error') query.mcpServerStatus.mockRejectedValue(new Error('status unavailable'));
    else query.mcpServerStatus.mockResolvedValue(status === 'missing' ? [] : [{ name: 'magpie', status: status === 'update-error' ? 'connected' : status, scope: 'user' }]);
    if (status === 'update-error') query.setMcpServers.mockResolvedValueOnce({ added: [], removed: [], errors: {} })
      .mockRejectedValueOnce(new Error('update unavailable'));
    const options = await startBotSession({ ordinary: true, query,
      duplicateResolver: async () => ({ skipHostServers: ['custom_magpie'], denyNativeServers: [], nativeServersToKeep: ['magpie'] }),
    });
    expect(options.mcpServers).toHaveProperty('custom_magpie');
    expect(query.setMcpServers).toHaveBeenNthCalledWith(1, options.mcpServers);
    expect(query.setMcpServers).toHaveBeenCalledTimes(status === 'update-error' ? 2 : 1);
    const prompt = sdkMock.query.mock.calls.at(-1)![0].prompt as AsyncIterable<unknown>;
    const next = prompt[Symbol.asyncIterator]().next();
    await liveHandles.at(-1)!.send({ type: 'user', content: 'use the connection' });
    expect((await next).value).toMatchObject({ type: 'user' });
  });
  it.each([['dynamic', 'magpie'], ['project', 'magpie'], [undefined, 'magpie'], ['user', 'other']] as const)(
    'does not replace Cindy with a %s-scoped connection named %s', async (scope, name) => {
      const query = createFakeQuery();
      query.mcpServerStatus.mockResolvedValue([{ name, status: 'connected', scope }]);
      const options = await startBotSession({ ordinary: true, query,
        duplicateResolver: async () => ({ skipHostServers: ['custom_magpie'], denyNativeServers: [], nativeServersToKeep: [name] }),
      });
      expect(query.setMcpServers).toHaveBeenCalledTimes(1);
      expect(query.setMcpServers).toHaveBeenCalledWith(options.mcpServers);
    });
  it.each([{ ordinary: false }, { ordinary: true, remote: true }, { ordinary: true, reviewMode: true }, { ordinary: true, localHostOnly: true }])(
    'does not apply local duplicate choices in isolated/remote runtimes: %j', async context => {
      const duplicateResolver = vi.fn(async () => ({ skipHostServers: ['custom_magpie'], denyNativeServers: ['magpie'] }));
      await startBotSession({ ...context, duplicateResolver });
      expect(duplicateResolver).not.toHaveBeenCalled();
    },
  );
  it('runs a V2 teammate as an ordinary task with its identity on top', async () => {
    const ordinary = await startBotSession({ ordinary: true });
    const v2 = await startBotSession({ projectContext: true, ownSkillPluginRoots: [OWN_SKILL_ROOT] });
    expect(v2.settingSources).toEqual(ordinary.settingSources);
    expect(v2.strictMcpConfig).toBeUndefined();
    expect(v2.settings?.autoMemoryEnabled).toBe(false);
    expect(v2.settings?.autoDreamEnabled).toBe(false);
    expect(v2.plugins).toEqual([{ type: 'local', path: OWN_SKILL_ROOT }]);
    expect(v2.systemPrompt?.append).toContain('GLOBAL USER PROMPT');
    expect(v2.systemPrompt?.append).toContain('BOT SOUL');
    const classic = await startBotSession({});
    expect(classic.settingSources).toEqual([]);
    expect(classic.systemPrompt?.append).not.toContain('GLOBAL USER PROMPT');
  });

  it('passes the per-Bot skill root as a local plugin', async () => {
    const options = await startBotSession({ ownSkillPluginRoots: [OWN_SKILL_ROOT] });
    expect(options.plugins).toEqual([{ type: 'local', path: OWN_SKILL_ROOT }]);
    expect(options.settingSources).toEqual([]);
    expect(options.disallowedTools).toBeUndefined();
    expect(options.strictMcpConfig).toBe(true);
    expect(options.settings).toMatchObject({ autoMemoryEnabled: false, autoDreamEnabled: false });
  });

  it('keeps remote Bot tools and memory in the same scope as local Bots', async () => {
    const options = await startBotSession({ remote: true });
    expect(options.disallowedTools).toBeUndefined();
    expect(options.strictMcpConfig).toBe(true);
    expect(options.settings).toMatchObject({ autoMemoryEnabled: false, autoDreamEnabled: false });
  });

  it('preserves ordinary session native delegation and MCP settings', async () => {
    const options = await startBotSession({ ordinary: true });
    expect(options.disallowedTools).toBeUndefined();
    expect(options.strictMcpConfig).toBeUndefined();
    expect(options.settingSources).toEqual(['user', 'project', 'local']);
  });

  it('omits the field entirely when the Bot has not learned anything', async () => {
    const options = await startBotSession({});
    expect(options.plugins).toBeUndefined();
  });

  it('carries no Bot skill root into a review session', async () => {
    const options = await startBotSession({
      ownSkillPluginRoots: [OWN_SKILL_ROOT],
      reviewMode: true,
    });
    expect(options.plugins).toBeUndefined();
  });

  it('de-duplicates a repeated root instead of mounting it twice', async () => {
    const options = await startBotSession({
      ownSkillPluginRoots: [OWN_SKILL_ROOT, OWN_SKILL_ROOT],
    });
    expect(options.plugins).toEqual([{ type: 'local', path: OWN_SKILL_ROOT }]);
  });

  it('keeps global Cindy identity, roster, and user prompt out of Bot context', async () => {
    const options = await startBotSession({});
    const prompt = options.systemPrompt?.append ?? '';
    expect(prompt).toContain('BOT SOUL');
    expect(prompt).toContain('BOT HOME CONTEXT');
    expect(prompt).not.toContain('GLOBAL CINDY HOST PROMPT');
    expect(prompt).not.toContain('GLOBAL GHOST ROSTER');
    expect(prompt).not.toContain('GLOBAL USER PROMPT');
  });
});


describe('Cindy managed skills use Claude session plugins', () => {
  it('mounts managed skills for ordinary sessions without setting a global config directory', async () => {
    const options = await startBotSession({ ordinary: true, managed: true });
    expect(options.plugins).toHaveLength(1);
    expect(await fs.readdir(path.join(options.plugins![0]!.path, 'skills'))).toEqual(['learn']);
    expect(options.settingSources).toEqual(['user', 'project', 'local']);
  });
  it('reclaims the session plugin when the handle closes, preserving its source skill', async () => {
    const options = await startBotSession({ ordinary: true, managed: true });
    const root = options.plugins![0]!.path;
    const source = await fs.realpath(path.join(root, 'skills', 'learn'));
    await liveHandles.at(-1)!.close();
    await vi.waitFor(async () => { await expect(fs.stat(path.dirname(root))).rejects.toMatchObject({ code: 'ENOENT' }); });
    expect(await fs.readFile(path.join(source, 'SKILL.md'), 'utf8')).toContain('Fixture');
  });

  it('disables only the namespaced command, preserving a user learn skill', async () => {
    const options = await startBotSession({ ordinary: true, managed: true, disabled: true });
    expect(options.plugins).toBeUndefined();
    expect(options.settings?.skillOverrides?.learn).toBeUndefined();
  });
  it.each([false, true])('respects the Bot managed skill allowlist: %s', async (allowManaged) => {
    const options = await startBotSession({ managed: true, allowManaged });
    if (allowManaged) {
      expect(options.plugins).toHaveLength(1);
      expect(await fs.readdir(path.join(options.plugins![0]!.path, 'skills'))).toEqual(['learn']);
    } else expect(options.plugins).toBeUndefined();
  });
  it.each(['failed', 'disabled', 'missing', 'user-collision'] as const)('does not mount an unproven managed Bot skill: %s', async (catalogState) => {
    const options = await startBotSession({ managed: true, allowManaged: true, catalogState });
    expect(options.plugins).toBeUndefined();
  });
  it('keeps managed commands ahead of Bot plugin aliases', async () => {
    const options = await startBotSession({ managed: true, allowManaged: true, ownSkillPluginRoots: [OWN_SKILL_ROOT] });
    expect(options.plugins).toHaveLength(2);
    expect(await fs.readdir(path.join(options.plugins![0]!.path, 'skills'))).toEqual(['learn']);
    expect(options.plugins![1]!.path).toBe(OWN_SKILL_ROOT);
  });
  it('does not grant ambient managed skills to a Bot with a legacy inherit policy', async () => {
    const options = await startBotSession({ managed: true });
    expect(options.plugins).toBeUndefined();
  });
  it.each([{reviewMode: true}, {remote: true}])('does not send local managed plugins to restricted runtimes %o', async (flags) => {
    const options = await startBotSession({ ...flags, managed: true });
    expect(options.plugins).toBeUndefined();
  });
});


describe('managed skill command collisions', () => {
  async function isolatedWorkingDir(): Promise<string> {
    const workingDir = await makeTempDir();
    await fs.mkdir(path.join(workingDir, '.git'));
    return workingDir;
  }
  it('keeps user /learn and exposes Cindy under its full native name', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const userSkill = path.join(configDir, 'skills', 'learn');
    await fs.mkdir(userSkill, { recursive: true });
    await fs.writeFile(path.join(userSkill, 'SKILL.md'), '---\nname: learn\ndescription: User Learn\n---\nUser body');
    const deps = createDeps();
    deps.getManagedSkills = async () => [{ kind: 'agent-skill', name: 'learn', source: 'skill',
      path: '/cindy/learn/SKILL.md', enabled: true, claudeCommandName: 'cindy:learn' }];
    const agent = new ClaudeCodeAgent(deps);
    const result = await agent.listRuntimeSkills({ workingDir: await isolatedWorkingDir(), runtimeConfigDir: configDir });
    expect(result.skills.map((skill) => skill.name)).toEqual(['cindy:learn', 'learn']);
    expect(result.skills[0]?.runtimeCommandName).toBe('cindy:learn');
    expect(result.skills[1]?.path).toBe(path.join(userSkill, 'SKILL.md'));
  });

  it('keeps the short display name when unambiguous and namespaces collisions between plugins', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const deps = createDeps();
    deps.getManagedSkills = async () => ['cindy', 'cindy-plugin-a', 'cindy-plugin-b'].map((plugin, index) => ({
      kind: 'agent-skill', name: index ? 'demo' : 'learn', source: 'skill', enabled: true,
      path: `/${plugin}/SKILL.md`, claudeCommandName: `${plugin}:${index ? 'demo' : 'learn'}`,
    }));
    const result = await new ClaudeCodeAgent(deps).listRuntimeSkills({ workingDir: await isolatedWorkingDir(), runtimeConfigDir: configDir });
    expect(result.skills.map((skill) => skill.name)).toEqual(['learn', 'cindy-plugin-a:demo', 'cindy-plugin-b:demo']);
  });
});

describe('managed skill staging cleanup when settings materialization fails', () => {
  it('removes the staging dir created before the failure', async () => {
    flagSettingsMock.stagingDirs.length = 0;
    flagSettingsMock.fail = true;
    try {
      await expect(startBotSession({ managed: true, allowManaged: true })).rejects.toMatchObject({
        cause: { code: 'ENOSPC' },
      });
    } finally {
      flagSettingsMock.fail = false;
    }

    expect(flagSettingsMock.stagingDirs).toHaveLength(1);
    await expect(fs.stat(flagSettingsMock.stagingDirs[0]!)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('companion scope invalidated while flag settings are written', () => {
  it('rejects startSession and does not call the SDK when the Bot scope dies after the settings file is written', async () => {
    const catalogIds = Array.from({ length: 280 }, (_, index) =>
      `vendor/${'gateway'.repeat(12)}-model-${index}`,
    );
    expect(JSON.stringify(catalogIds).length).toBeGreaterThan(CLAUDE_INLINE_SETTINGS_ARGV_BUDGET);

    let scopeChecks = 0;
    await expect(startBotSession({
      availableModels: catalogIds.map((id) => ({
        id,
        displayName: 'Catalog',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
      })),
      resolveSessionEnvironment: async (sessionId) => {
        expect(sessionId).toBe('session-bot-skills');
        return {
          identity: 'companion-scope',
          assertCurrent() {
            scopeChecks += 1;
            if (scopeChecks > 2 && flagSettingsMock.wroteFile) throw new Error('OWNER_CHANGED');
          },
        };
      },
    })).rejects.toThrow('OWNER_CHANGED');

    expect(sdkMock.query).not.toHaveBeenCalled();
    expect(flagSettingsMock.wroteFile).toBe(true);
    expect(scopeChecks).toBe(3);
  });
});

describe('concurrent multi-session managed skill projection reuse', () => {
  it('shares one projection directory across parallel sessions in the same repo and reclaims only when the last closes', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    await fs.mkdir(path.join(workingDir, '.git'), { recursive: true });
    await fs.mkdir(path.join(workingDir, '.claude', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(workingDir, '.claude', 'agents', 'reviewer.md'),
      '---\nname: reviewer\ndescription: Code review\nmodel: claude-opus-4-6\n---\nBody',
    );
    const disabledRepoSkill = path.join(workingDir, '.claude', 'skills', 'disabled-one');
    await fs.mkdir(disabledRepoSkill, { recursive: true });
    await fs.writeFile(
      path.join(disabledRepoSkill, 'SKILL.md'),
      '---\nname: disabled-one\ndescription: Disabled skill\n---\nBody',
    );
    const skillDir = path.join(configDir, 'managed', 'learn');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: learn\ndescription: Fixture\n---\nBody');
    const otherSkillDir = path.join(configDir, 'managed', 'review');
    await fs.mkdir(otherSkillDir, { recursive: true });
    await fs.writeFile(path.join(otherSkillDir, 'SKILL.md'), '---\nname: review\ndescription: Review\n---\nBody');

    const captured = new Map<string, { root: string; disabledOverride: string | undefined }>();
    sdkMock.query.mockImplementation((arg: {
      options?: {
        env?: Record<string, string>;
        plugins?: Array<{ path: string }>;
        settings?: { skillOverrides?: Record<string, string> };
      };
    }) => {
      const sid = arg.options?.env?.CINDY_TEST_SID;
      const pluginPath = arg.options?.plugins?.[0]?.path;
      if (sid && pluginPath) {
        captured.set(sid, {
          root: pluginPath,
          disabledOverride: arg.options?.settings?.skillOverrides?.['disabled-one'],
        });
      }
      return createFakeQuery();
    });

    const launch = async (sessionId: string, skillPath: string, commandName: string, skillName: string) => {
      const deps = createDeps();
      deps.runtimeConfig.taskShellEnv = ({ sessionId: sid }) => ({ CINDY_TEST_SID: sid });
      deps.getDisabledSkillPaths = () => [disabledRepoSkill];
      deps.getManagedSkills = async () => [{
        kind: 'agent-skill',
        name: skillName,
        path: skillPath,
        source: 'skill',
        enabled: true,
        claudeCommandName: commandName,
      }];
      const agent = new ClaudeCodeAgent(deps);
      const handle = await agent.startSession({
        sessionId,
        model: 'claude-opus-4-6',
        workingDir,
        permissionMode: 'acceptEdits',
      });
      liveHandles.push(handle);
      return { handle, ...captured.get(sessionId)! };
    };

    const [s1, s2, s3, s4, other] = await Promise.all([
      launch('parallel-1', path.join(skillDir, 'SKILL.md'), 'cindy:learn', 'learn'),
      launch('parallel-2', path.join(skillDir, 'SKILL.md'), 'cindy:learn', 'learn'),
      launch('parallel-3', path.join(skillDir, 'SKILL.md'), 'cindy:learn', 'learn'),
      launch('parallel-4', path.join(skillDir, 'SKILL.md'), 'cindy:learn', 'learn'),
      launch('parallel-other', path.join(otherSkillDir, 'SKILL.md'), 'cindy:review', 'review'),
    ]);

    const sharedStaging = path.dirname(s1.root);
    expect(new Set([s1.root, s2.root, s3.root, s4.root]).size).toBe(1);
    expect(path.dirname(other.root)).not.toBe(sharedStaging);
    for (const s of [s1, s2, s3, s4, other]) {
      expect(s.disabledOverride).toBe('off');
    }

    await Promise.all([s1.handle.close(), s2.handle.close(), s3.handle.close()]);
    expect(await fs.readdir(path.join(s4.root, 'skills'))).toEqual(['learn']);
    expect(await fs.readdir(path.join(other.root, 'skills'))).toEqual(['review']);

    await s4.handle.close();
    await vi.waitFor(async () => {
      await expect(fs.stat(sharedStaging)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    expect(await fs.readdir(path.join(other.root, 'skills'))).toEqual(['review']);

    await other.handle.close();
    await vi.waitFor(async () => {
      await expect(fs.stat(path.dirname(other.root))).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('applies disabled global skillOverrides on the next startup immediately after an overriding project skill is deleted', async () => {
    const home = await makeTempDir();
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const workingDir = await makeTempDir();
    await fs.mkdir(path.join(workingDir, '.git'), { recursive: true });

    const globalSameDir = path.join(home, '.claude', 'skills', 'same');
    await fs.mkdir(globalSameDir, { recursive: true });
    await fs.writeFile(
      path.join(globalSameDir, 'SKILL.md'),
      '---\nname: same\ndescription: Global disabled copy\n---\nBody',
    );
    const projectSameDir = path.join(workingDir, '.claude', 'skills', 'same');
    await fs.mkdir(projectSameDir, { recursive: true });
    await fs.writeFile(
      path.join(projectSameDir, 'SKILL.md'),
      '---\nname: same\ndescription: Project enabled copy\n---\nBody',
    );

    const launchAndReadSkillOverrides = async (sessionId: string) => {
      sdkMock.query.mockReturnValue(createFakeQuery());
      const deps = createDeps();
      deps.getDisabledSkillPaths = () => [globalSameDir];
      const agent = new ClaudeCodeAgent(deps);
      const handle = await agent.startSession({
        sessionId,
        model: 'claude-opus-4-6',
        workingDir,
        permissionMode: 'acceptEdits',
      });
      liveHandles.push(handle);
      const call = sdkMock.query.mock.calls.at(-1)?.[0] as
        | { options?: { settings?: { skillOverrides?: Record<string, string> } } }
        | undefined;
      if (!call?.options) throw new Error('expected sdk query options');
      return call.options.settings?.skillOverrides;
    };

    const firstOverrides = await launchAndReadSkillOverrides('seq-delete-1');
    expect(firstOverrides?.same).toBeUndefined();

    await fs.rm(projectSameDir, { recursive: true, force: true });
    const secondOverrides = await launchAndReadSkillOverrides('seq-delete-2');
    expect(secondOverrides).toMatchObject({ same: 'off' });
  });

  it('clears disabled global skillOverrides on the next startup immediately after an enabled project skill is added', async () => {
    const home = await makeTempDir();
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    const workingDir = await makeTempDir();
    await fs.mkdir(path.join(workingDir, '.git'), { recursive: true });

    const globalSameDir = path.join(home, '.claude', 'skills', 'same');
    await fs.mkdir(globalSameDir, { recursive: true });
    await fs.writeFile(
      path.join(globalSameDir, 'SKILL.md'),
      '---\nname: same\ndescription: Global disabled copy\n---\nBody',
    );

    const launchAndReadSkillOverrides = async (sessionId: string) => {
      sdkMock.query.mockReturnValue(createFakeQuery());
      const deps = createDeps();
      deps.getDisabledSkillPaths = () => [globalSameDir];
      const agent = new ClaudeCodeAgent(deps);
      const handle = await agent.startSession({
        sessionId,
        model: 'claude-opus-4-6',
        workingDir,
        permissionMode: 'acceptEdits',
      });
      liveHandles.push(handle);
      const call = sdkMock.query.mock.calls.at(-1)?.[0] as
        | { options?: { settings?: { skillOverrides?: Record<string, string> } } }
        | undefined;
      if (!call?.options) throw new Error('expected sdk query options');
      return call.options.settings?.skillOverrides;
    };

    const firstOverrides = await launchAndReadSkillOverrides('seq-add-1');
    expect(firstOverrides).toMatchObject({ same: 'off' });

    const projectSameDir = path.join(workingDir, '.claude', 'skills', 'same');
    await fs.mkdir(projectSameDir, { recursive: true });
    await fs.writeFile(
      path.join(projectSameDir, 'SKILL.md'),
      '---\nname: same\ndescription: Newly added project copy\n---\nBody',
    );
    const secondOverrides = await launchAndReadSkillOverrides('seq-add-2');
    expect(secondOverrides?.same).toBeUndefined();
  });
});
