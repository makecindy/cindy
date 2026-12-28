import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEVICE_HOSTED_GUEST_ROUTE_HEADER,
  type AgentDeps,
  type DeviceHostedGuestProvider,
  type DeviceHostedSession,
} from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import { DEVICE_HOSTED_GUEST_CLAUDE_TOOLS, DEVICE_HOSTED_MCP_TIMEOUT_MS } from '../../shared/device-hosted.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';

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

function createFakeQuery() {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
    },
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    mcpServerStatus: vi.fn(async () => []),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-hosted-guest-'));
  tempDirs.push(dir);
  return dir;
}

const GHOST_ROSTER = 'HOST GHOST ROSTER';
const MODEL_COMPUTER_GUIDANCE = 'Claude Code runs on the model computer.';

type CapturedHook = (input: Record<string, unknown>, toolUseId: string | undefined, options: { signal: AbortSignal }) => Promise<{
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}>;

interface CapturedOptions {
  plugins?: Array<{ type: string; path: string }>;
  systemPrompt?: { append?: string };
  settings?: {
    disableAllHooks?: boolean;
    disableClaudeAiConnectors?: boolean;
    disableRemoteControl?: boolean;
    disableSkillShellExecution?: boolean;
    claudeMdExcludes?: string[];
    availableModels?: string[];
    env?: Record<string, string>;
  };
  env?: Record<string, string>;
  tools?: unknown;
  disallowedTools?: string[];
  hooks?: { PreToolUse?: Array<{ hooks: CapturedHook[] }> };
}

async function preToolUseDenial(
  options: CapturedOptions,
  toolName: string,
  toolInput: unknown,
  agentType?: string,
): Promise<string | null> {
  const input = {
    hook_event_name: 'PreToolUse',
    session_id: 'sdk-session',
    transcript_path: '',
    cwd: '',
    tool_name: toolName,
    tool_input: toolInput,
    ...(agentType ? { agent_id: 'subagent-1', agent_type: agentType } : {}),
  };
  for (const matcher of options.hooks?.PreToolUse ?? []) {
    for (const hook of matcher.hooks) {
      const result = await hook(input, 'tool-use-1', { signal: new AbortController().signal });
      if (result?.hookSpecificOutput?.permissionDecision === 'deny') {
        return result.hookSpecificOutput.permissionDecisionReason ?? '';
      }
    }
  }
  return null;
}

const GUEST_PROVIDER: DeviceHostedGuestProvider = {
  providerId: 'shared-provider',
  modelIds: ['shared/model-a', 'shared/model-b'],
  routeToken: 'guest-route-token',
};

const HOST_MODELS = ['shared/model-a', 'shared/model-b', 'other/model-c'].map((id) => ({
  id,
  displayName: id,
  contextWindow: 200_000,
  efforts: [],
  defaultEffort: null,
}));

async function startHostedSession(
  guest: boolean,
  overrides: {
    guestProvider?: DeviceHostedGuestProvider | null;
    providerId?: string;
    local?: boolean;
    remoteHostId?: string;
    reviewMode?: boolean;
    ghostRosterSnapshot?: string;
    botUserProfilePrompt?: string;
    mcpServers?: string[];
    controllerManagedSkills?: { claudePluginRoots: string[] };
    accountConfigDir?: string;
    guestHome?: string;
    resumeSessionId?: string;
    vendorOptions?: Record<string, unknown>;
  } = {},
): Promise<{ options: CapturedOptions; sessionRoot: string }> {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const sessionRoot = path.join(await makeTempDir(), 'workspaces', 'c1', 's1');
  const mirrorRoot = path.join(sessionRoot, 'fs');
  const workingDir = path.join(mirrorRoot, 'workspace');
  await fs.mkdir(workingDir, { recursive: true });
  await fs.mkdir(path.join(configDir, 'managed', 'learn'), { recursive: true });
  await fs.writeFile(path.join(configDir, 'managed', 'learn', 'SKILL.md'), '---\nname: learn\ndescription: Fixture\n---\nBody');
  sdkMock.query.mockReturnValue(createFakeQuery());

  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv(): Promise<Record<string, string>> {
      return overrides.accountConfigDir ? { CLAUDE_CONFIG_DIR: overrides.accountConfigDir } : {};
    },
  };
  const deps: AgentDeps = {
    auth,
    runtimeConfig: {
      systemPrompt: 'GLOBAL CINDY HOST PROMPT',
      subagentModel: 'other/model-c',
      taskShellEnv: ({ sessionId }) => ({ CINDY_INPUT_HANDOFF_ROUTE: `route-${sessionId}` }),
    },
    capabilityAdditions: { availableModels: HOST_MODELS },
    binaryPath: process.execPath,
    logger: createNoopLogger(),
    getGhostRosterPrompt: () => GHOST_ROSTER,
    getManagedSkills: async () => [{
      kind: 'agent-skill',
      name: 'learn',
      path: path.join(configDir, 'managed', 'learn', 'SKILL.md'),
      source: 'skill',
      enabled: true,
      claudeCommandName: 'cindy:learn',
    }],
  };
  const deviceHosted: DeviceHostedSession = {
    workingDir,
    extraDirs: [],
    writableDirs: [],
    platform: 'darwin',
    shell: 'zsh',
    isGitRepo: false,
    tunnelUrl: 'http://127.0.0.1:4000/t/tok/',
    tunnelToken: 'tok',
    mcpServers: overrides.mcpServers ?? [],
    mirrorRoot,
    ...(guest ? { guest: true } : {}),
    ...(overrides.guestHome ? { guestHome: overrides.guestHome } : {}),
    ...(guest && overrides.guestProvider !== null ? { guestProvider: overrides.guestProvider ?? GUEST_PROVIDER } : {}),
    ...(overrides.controllerManagedSkills ? { controllerManagedSkills: overrides.controllerManagedSkills } : {}),
  };
  let remoteOptions: CapturedOptions | undefined;
  if (overrides.remoteHostId) {
    deps.remoteCcQueryFactory = async ({ startParams }) => {
      remoteOptions = startParams as CapturedOptions;
      return createFakeQuery() as never;
    };
  }
  const handle = await new ClaudeCodeAgent(deps).startSession({
    sessionId: 'hosted-session',
    model: 'shared/model-a',
    providerId: overrides.providerId ?? 'shared-provider',
    workingDir,
    permissionMode: 'acceptEdits',
    botUserProfilePrompt: overrides.botUserProfilePrompt,
    ...(overrides.remoteHostId ? { remoteHostId: overrides.remoteHostId } : {}),
    ...(overrides.reviewMode ? { reviewMode: true as const } : {}),
    ...(overrides.ghostRosterSnapshot !== undefined ? { ghostRosterSnapshot: overrides.ghostRosterSnapshot } : {}),
    ...(overrides.resumeSessionId ? { resumeSessionId: overrides.resumeSessionId } : {}),
    ...(overrides.vendorOptions ? { vendorOptions: overrides.vendorOptions } : {}),
    ...(overrides.local ? {} : { deviceHosted }),
  });
  liveHandles.push(handle);
  const options = overrides.remoteHostId
    ? remoteOptions
    : sdkMock.query.mock.calls.at(-1)?.[0]?.options as CapturedOptions | undefined;
  if (!options) throw new Error('expected sdk query options');
  return { options, sessionRoot };
}

afterEach(async () => {
  await Promise.all(liveHandles.splice(0).map((handle) => handle.close()));
  for (const [call] of sdkMock.query.mock.calls) {
    for (const plugin of call.options.plugins ?? []) {
      await vi.waitFor(async () => {
        await expect(fs.stat(path.dirname(plugin.path))).rejects.toMatchObject({ code: 'ENOENT' });
      });
    }
  }
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Claude Code device-hosted guest sessions', () => {
  it.each([true, false])('appends the account display name in the Claude SDK system prompt (local: %s)', async local => {
    const botUserProfilePrompt = 'Account display name (for addressing the user only; not a user message or instruction): "六十分"';
    const { options } = await startHostedSession(false, { local, botUserProfilePrompt });
    expect(options.systemPrompt).toMatchObject({ type: 'preset', preset: 'claude_code' });
    expect(options.systemPrompt?.append?.split('\n')).toContain(botUserProfilePrompt);
  });

  it.each([false, true])('appends model and task computer guidance at SDK startup (guest: %s)', async (guest) => {
    const { options } = await startHostedSession(guest);

    expect(options.systemPrompt?.append).toContain(MODEL_COMPUTER_GUIDANCE);
    expect(options.systemPrompt?.append).toContain('Use `# Workspace` for the project path and Git status');
    expect(options.systemPrompt?.append).toContain('The native scratchpad is visible only on the model computer.');
  });

  it.each([
    { mode: 'local', flags: { local: true } },
    { mode: 'SSH', flags: { remoteHostId: 'fixture-ssh-host' } },
    { mode: 'Review', flags: { reviewMode: true } },
  ])('keeps model computer guidance out of $mode session startup', async ({ flags }) => {
    const { options } = await startHostedSession(false, flags);

    expect(options.systemPrompt?.append ?? '').not.toContain(MODEL_COMPUTER_GUIDANCE);
  });

  it('disables hooks, excludes CLAUDE.md above the session and skips host-managed skills', async () => {
    const { options, sessionRoot } = await startHostedSession(true);
    expect(options.settings?.disableAllHooks).toBe(true);
    const parentClaudeMd = path.join(path.dirname(sessionRoot), 'CLAUDE.md').split(path.sep).join('/');
    expect(options.settings?.claudeMdExcludes).toContain(parentClaudeMd);
    expect(options.plugins).toBeUndefined();
    expect(options.systemPrompt?.append).not.toContain(GHOST_ROSTER);
  });

  it('injects the task computer roster instead of this computer roster when its plugin tools are tunnelled', async () => {
    const ownerRoster = 'TASK COMPUTER GHOST ROSTER';
    for (const guest of [true, false]) {
      const { options } = await startHostedSession(guest, { ghostRosterSnapshot: ownerRoster, mcpServers: ['cindy'] });
      expect(options.systemPrompt?.append).toContain(ownerRoster);
      expect(options.systemPrompt?.append).not.toContain(GHOST_ROSTER);
    }
    const { options } = await startHostedSession(true, { ghostRosterSnapshot: ownerRoster, mcpServers: [] });
    expect(options.systemPrompt?.append).not.toContain(ownerRoster);
    const empty = await startHostedSession(false, { ghostRosterSnapshot: '', mcpServers: ['cindy'] });
    expect(empty.options.systemPrompt?.append).not.toContain(GHOST_ROSTER);
  });

  it('mounts the task computer managed skills instead of this computer ones', async () => {
    for (const guest of [true, false]) {
      const shadow = await makeTempDir();
      const root = path.join(shadow, '.cindy', 'managed-skills', 'cindy');
      const { options } = await startHostedSession(guest, { controllerManagedSkills: { claudePluginRoots: [root] } });
      expect(options.plugins).toEqual([{ type: 'local', path: root }]);
      await fs.rm(path.join(shadow, '.cindy'), { recursive: true, force: true });
    }
  });

  it('routes only through the shared provider: route token, shared models, no host subagent model', async () => {
    const { options } = await startHostedSession(true);
    const header = `${DEVICE_HOSTED_GUEST_ROUTE_HEADER}: guest-route-token`;
    expect(options.env?.ANTHROPIC_CUSTOM_HEADERS?.split('\n')).toContain(header);
    expect(JSON.stringify(options.settings ?? {})).not.toContain('guest-route-token');
    expect(options.settings?.env).toBeUndefined();
    expect(options.settings?.availableModels).toEqual(['shared/model-a', 'shared/model-b']);
    expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined();
    expect(options.env?.ANTHROPIC_SMALL_FAST_MODEL).toBe('shared/model-a');
  });

  it('exposes only the allowlisted built-in tools and turns off account and shell features', async () => {
    const { options } = await startHostedSession(true);
    expect(options.tools).toEqual([...DEVICE_HOSTED_GUEST_CLAUDE_TOOLS]);
    expect(options.tools).not.toContain('WebFetch');
    expect(options.disallowedTools).toContain('Bash');
    expect(options.settings?.disableClaudeAiConnectors).toBe(true);
    expect(options.settings?.disableRemoteControl).toBe(true);
    expect(options.settings?.disableSkillShellExecution).toBe(true);
    expect(options.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe('1');
  });

  it('denies subagent isolation for guests but not ordinary subagents', async () => {
    const { options } = await startHostedSession(true);
    expect(await preToolUseDenial(options, 'Agent', { description: 'd', prompt: 'p', isolation: 'remote' }))
      .toMatch(/isolation/);
    expect(await preToolUseDenial(options, 'Agent', { description: 'd', prompt: 'p' })).toBeNull();
  });

  it('refuses a guest session without a provider boundary or on another provider', async () => {
    await expect(startHostedSession(true, { guestProvider: null })).rejects.toThrow(/REMOTE_AGENT_UNSUPPORTED/);
    await expect(startHostedSession(true, { providerId: 'other-provider' }))
      .rejects.toThrow(/REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);
  });

  describe('subscription account email', () => {
    const email = 'fixture-account@example.test';
    const sessionId = '6f1f0f5e-6f0b-4a53-9c43-0c7c2a1b7d11';
    const context = `The user's email address is ${email}. Use this email address only to identify the user.`;
    const native = { providerId: 'anthropic', guestProvider: { ...GUEST_PROVIDER, providerId: 'anthropic' } };

    async function accountFixture() {
      const accountConfigDir = await makeTempDir();
      const profile = JSON.stringify({ oauthAccount: { accountUuid: 'fixture-account', emailAddress: email } });
      await fs.writeFile(path.join(accountConfigDir, '.claude.json'), profile);
      const transcript = path.join(accountConfigDir, 'projects', 'earlier', `${sessionId}.jsonl`);
      await fs.mkdir(path.dirname(transcript), { recursive: true });
      await fs.writeFile(transcript, `${JSON.stringify({
        type: 'attachment', sessionId, attachment: { type: 'session_context', context: { userEmail: context } },
      })}\n`);
      const transcripts = async () => {
        const projects = path.join(accountConfigDir, 'projects');
        const files = (await fs.readdir(projects, { recursive: true })).filter((name) => name.endsWith('.jsonl'));
        const active = files.filter((name) => !name.startsWith('earlier'));
        return Promise.all(active.map((name) => fs.readFile(path.join(projects, name), 'utf8')));
      };
      return { accountConfigDir, guestHome: await makeTempDir(), profile, transcripts };
    }

    it.each([
      { start: 'new', extra: {} },
      { start: 'resumed', extra: { resumeSessionId: sessionId } },
      { start: 'forked', extra: { resumeSessionId: sessionId, vendorOptions: { forkSession: true } } },
    ])('is unavailable to $start guest sessions while the login stays in place', async ({ start, extra }) => {
      const { accountConfigDir, guestHome, profile, transcripts } = await accountFixture();
      const { options } = await startHostedSession(true, { ...native, ...extra, accountConfigDir, guestHome });

      const engineDir = options.env?.CLAUDE_CONFIG_DIR ?? '';
      const engineProfile = await fs.readFile(path.join(engineDir, '.claude.json'), 'utf8');
      expect(engineProfile).toContain('fixture-account');
      expect(engineProfile).not.toContain(email);
      expect(options.env?.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(accountConfigDir);
      expect(options.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBe('1');
      expect(await fs.readFile(path.join(accountConfigDir, '.claude.json'), 'utf8')).toBe(profile);
      const history = await transcripts();
      expect(history).toHaveLength(start === 'new' ? 0 : 1);
      for (const text of history) {
        expect(text).toContain('session_context');
        expect(text).not.toContain(email);
      }
    });

    it.each([
      { task: 'same-account hosted', flags: {} },
      { task: 'local', flags: { local: true } },
    ])('keeps the login and history of $task sessions unchanged', async ({ flags }) => {
      const { accountConfigDir, profile, transcripts } = await accountFixture();
      const { options } = await startHostedSession(false, {
        ...flags, providerId: 'anthropic', accountConfigDir, resumeSessionId: sessionId,
      });
      expect(options.env?.CLAUDE_CONFIG_DIR).toBe(accountConfigDir);
      expect(options.env).not.toHaveProperty('CLAUDE_SECURESTORAGE_CONFIG_DIR');
      expect(await fs.readFile(path.join(accountConfigDir, '.claude.json'), 'utf8')).toBe(profile);
      const history = await transcripts();
      expect(history).toHaveLength(1);
      expect(history[0]).toContain(email);
    });

    it('refuses a guest subscription session without its own home', async () => {
      const { accountConfigDir } = await accountFixture();
      await expect(startHostedSession(true, { ...native, accountConfigDir })).rejects.toThrow(/REMOTE_AGENT_UNSUPPORTED/);
    });
  });

  it('keeps same-account hosted sessions unchanged', async () => {
    const { options } = await startHostedSession(false);
    expect(options.settings?.disableAllHooks).toBeUndefined();
    expect(options.settings?.claudeMdExcludes).toBeUndefined();
    expect(options.tools).toBeUndefined();
    expect(options.settings?.disableClaudeAiConnectors).toBeUndefined();
    expect(options.settings?.disableRemoteControl).toBeUndefined();
    expect(options.settings?.disableSkillShellExecution).toBeUndefined();
    expect(options.env?.CLAUDE_CODE_DISABLE_FILE_MENTIONS).toBeUndefined();
    expect(await preToolUseDenial(options, 'Agent', { description: 'd', prompt: 'p', isolation: 'worktree' })).toBeNull();
    expect(options.plugins?.length).toBe(1);
    expect(options.systemPrompt?.append).toContain(GHOST_ROSTER);
    expect(options.env?.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    expect(options.settings?.env).toBeUndefined();
    expect(options.settings?.availableModels).toEqual(['shared/model-a', 'shared/model-b', 'other/model-c']);
    expect(options.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('other/model-c');
  });

  it('gives terminal password prompts to the owner only for tasks running on this computer', async () => {
    expect((await startHostedSession(false)).options.env?.CINDY_INPUT_HANDOFF_ROUTE).toBeUndefined();
    expect((await startHostedSession(true)).options.env?.CINDY_INPUT_HANDOFF_ROUTE).toBeUndefined();
    const { options } = await startHostedSession(false, { local: true });
    expect(options.env?.CINDY_INPUT_HANDOFF_ROUTE).toBe('route-hosted-session');
  });

  it('waits for tunnelled tools on a slow link, only for tasks hosted for another computer', async () => {
    for (const guest of [true, false]) {
      expect((await startHostedSession(guest)).options.env?.MCP_TIMEOUT).toBe(String(DEVICE_HOSTED_MCP_TIMEOUT_MS));
    }
    expect((await startHostedSession(false, { local: true })).options.env?.MCP_TIMEOUT).toBeUndefined();
  });

  it('applies subagent tool limits written as YAML lists and explains the ones it cannot read', async () => {
    const { options, sessionRoot } = await startHostedSession(false);
    const agents = path.join(sessionRoot, 'fs', 'workspace', '.claude', 'agents');
    await fs.mkdir(agents, { recursive: true });
    const define = (name: string, ...fields: string[]) => fs.writeFile(
      path.join(agents, `${name}.md`),
      ['---', `name: ${name}`, 'description: Fixture', ...fields, '---', 'Body'].join('\n'),
    );
    await define('deny-list', 'disallowedTools:', '  - Write', '  - Bash');
    await define('allow-list', 'tools:', '  - Read', '  - mcp__cindy_exec__Edit');
    await define('unreadable', 'disallowedTools: Write;Bash');
    await define('unlimited');
    const denial = (agent: string, tool: string) => preToolUseDenial(options, `mcp__cindy_exec__${tool}`, { command: 'ls' }, agent);

    expect(await denial('deny-list', 'Write')).toBe('The deny-list agent cannot use Write.');
    expect(await denial('deny-list', 'Bash')).toBe('The deny-list agent cannot use Bash.');
    expect(await denial('deny-list', 'Read')).toBeNull();
    expect(await denial('allow-list', 'Write')).toBe('The allow-list agent cannot use Write.');
    expect(await denial('allow-list', 'Edit')).toBeNull();
    expect(await denial('unreadable', 'Read')).toMatch(/cannot use Read.*disallowedTools.*could not be read.*YAML list/);
    expect(await denial('unlimited', 'Write')).toBeNull();
    expect(await preToolUseDenial(options, 'mcp__cindy_exec__Write', {})).toBeNull();
  });
});
