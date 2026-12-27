import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  AgentDeps,
  McpToolApprovalContext,
  McpToolApprovalPolicy,
  TurnPermissionPolicy,
} from '../../base-agent.js';
import type { PermissionMode } from '../../../types/common.js';
import type { AutoReviewRequest } from '../../shared/auto-review-decision.js';
import type { CapabilityRoutingPolicy } from '../../../types/capability-routing.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { InteractionDecision, InteractionRequest } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';
import type {
  McpProvider,
  McpProviderContext,
} from '../../../interfaces/mcp-provider.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';
import { claudeEditFolderRule } from '../session-permission-suggestions.js';

const tempDirs: string[] = [];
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

const REGISTERED_MCP_SERVERS = [
  'cindy_browser',
  'cindy_contacts',
  'cindy_ssh',
  'cindy_browser__evil',
];

function createMcpProviders(names: readonly string[]): McpProvider[] {
  return names.map((name) => ({
    name,
    toClaudeSdkConfig: () => ({ type: 'stdio', command: 'true' }),
  }));
}

function createDeps(
  getMcpToolApprovalPolicy?: (context: McpToolApprovalContext) => McpToolApprovalPolicy,
  mcpServerNames: readonly string[] = REGISTERED_MCP_SERVERS,
): AgentDeps {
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
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createNoopLogger(),
    mcpProviders: createMcpProviders(mcpServerNames),
    ...(getMcpToolApprovalPolicy ? { getMcpToolApprovalPolicy } : {}),
  };
}

function createFakeQuery(
  initMcpServerNames: readonly string[] = [],
  failedInitMcpServerNames: readonly string[] = [],
  mcpServerStatuses: ReadonlyArray<{
    name: string;
    status: string;
    scope?: string;
  }> = initMcpServerNames.map((name) => ({
    name,
    status: 'connected',
    scope: 'dynamic',
  })),
) {
  let initEmitted = false;
  return {
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (
            !initEmitted &&
            (initMcpServerNames.length > 0 || failedInitMcpServerNames.length > 0)
          ) {
            initEmitted = true;
            return Promise.resolve({
              done: false as const,
              value: {
                type: 'system',
                subtype: 'init',
                session_id: 'sdk-mcp-policy',
                mcp_servers: initMcpServerNames.map((name) => ({
                  name,
                  status: 'connected',
                })).concat(failedInitMcpServerNames.map((name) => ({
                  name,
                  status: 'failed',
                }))),
              },
            });
          }
          return new Promise<IteratorResult<unknown>>(() => {});
        },
      };
    },
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    mcpServerStatus: vi.fn(async () => [...mcpServerStatuses]),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

type CanUseToolFn = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    toolUseID: string;
    title?: string;
    description?: string;
    suggestions?: unknown[];
  },
) => Promise<{
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  updatedPermissions?: unknown[];
  message?: string;
}>;

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-mcp-policy-'));
  tempDirs.push(dir);
  return dir;
}

async function startSession(
  policy?: (context: McpToolApprovalContext) => McpToolApprovalPolicy,
  options?: {
    mcpServerNames?: readonly string[];
    decide?: (req: InteractionRequest) => InteractionDecision | undefined;
    bare?: boolean;
    permissionMode?: PermissionMode;
    capabilityRouting?: CapabilityRoutingPolicy;
    initMcpServerNames?: readonly string[];
    failedInitMcpServerNames?: readonly string[];
    mcpServerStatuses?: ReadonlyArray<{
      name: string;
      status: string;
      scope?: string;
    }>;
    turnChangeCapture?: AgentDeps['turnChangeCapture'];
    reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
    resolveClaudeSubagentModelAccess?: AgentDeps['resolveClaudeSubagentModelAccess'];
    resolveVerifiedContextWindow?: AgentDeps['resolveVerifiedContextWindow'];
    resolveModelContextLimit?: AgentDeps['resolveModelContextLimit'];
    subagentModel?: string;
    availableModels?: NonNullable<AgentDeps['capabilityAdditions']>['availableModels'];
    model?: string;
  },
) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();

  const fakeQuery = createFakeQuery(
    options?.initMcpServerNames,
    options?.failedInitMcpServerNames,
    options?.mcpServerStatuses,
  );
  sdkMock.query.mockReturnValue(fakeQuery);

  const deps = createDeps(policy, options?.mcpServerNames);
  deps.capabilityRouting = options?.capabilityRouting;
  deps.turnChangeCapture = options?.turnChangeCapture;
  deps.reviewAutoPermissionAction = options?.reviewAutoPermissionAction;
  deps.resolveClaudeSubagentModelAccess = options?.resolveClaudeSubagentModelAccess;
  deps.resolveVerifiedContextWindow = options?.resolveVerifiedContextWindow;
  deps.resolveModelContextLimit = options?.resolveModelContextLimit;
  if (options?.subagentModel) deps.runtimeConfig.subagentModel = options.subagentModel;
  deps.capabilityAdditions = options?.availableModels
    ? { availableModels: options.availableModels }
    : undefined;
  const agent = new ClaudeCodeAgent(deps);
  const handle = await agent.startSession({
    sessionId: 'session-mcp-policy',
    model: options?.model ?? 'claude-opus-4-6',
    workingDir,
    permissionMode: options?.permissionMode ?? 'default',
  });
  const queryOptions = sdkMock.query.mock.calls.at(-1)?.[0]?.options as
    | {
        canUseTool?: CanUseToolFn;
      hooks?: Record<
          string,
          Array<{ matcher?: string; hooks: Array<(input: unknown) => Promise<unknown>> }>
        >;
        env?: Record<string, string>;
      }
    | undefined;
  if (!queryOptions?.canUseTool) throw new Error('expected sdk query canUseTool');

  const seen: InteractionRequest[] = [];
  if (!options?.bare) {
    handle.setInteractionResolver(async (req): Promise<InteractionDecision> => {
      seen.push(req);
      const decided = options?.decide?.(req);
      if (decided) return decided;
      if (options?.decide) return new Promise<InteractionDecision>(() => {});
      return { kind: 'permission', behavior: 'allow' };
    });
  }

  return {
    agent,
    handle,
    canUseTool: queryOptions.canUseTool,
    hooks: queryOptions.hooks,
    env: queryOptions.env,
    seen,
    workingDir,
  };
}

function permissionRequests(seen: InteractionRequest[]) {
  return seen.flatMap((req) => (req.kind === 'permission' ? [req] : []));
}

const SESSION_SUGGESTION = [{ type: 'addRules', destination: 'session', behavior: 'allow' }];

afterEach(async () => {
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const OUTPUT_DELIVERY_ROUTING = {
  overrides: [
    {
      capabilityId: 'output-delivery',
      source: { kind: 'harness-builtin', harness: 'claude-code', surface: 'tool', id: 'Artifact' },
      invocation: 'disabled',
    },
    {
      capabilityId: 'output-delivery',
      source: { kind: 'harness-builtin', harness: 'claude-code', surface: 'mcp', id: 'claude.ai Claude Docs' },
      invocation: 'disabled',
    },
  ],
} as const satisfies CapabilityRoutingPolicy;

describe('ClaudeCodeAgent canUseTool honors the host MCP approval policy', () => {
  it('removes host-disabled built-in tools and MCP servers from a local session', async () => {
    const { handle } = await startSession(undefined, {
      capabilityRouting: OUTPUT_DELIVERY_ROUTING,
    });
    const options = sdkMock.query.mock.calls.at(-1)?.[0]?.options as {
      disallowedTools?: string[];
      settings?: { deniedMcpServers?: unknown };
    };

    expect(options.disallowedTools).toEqual(['Artifact']);
    expect(options.settings?.deniedMcpServers).toEqual([
      { serverName: 'claude.ai Claude Docs' },
    ]);
    await handle.close();
  });
  it('captures known writes before execution and marks Bash opaque only after execution', async () => {
    const beforeKnownFileWrite = vi.fn(async () => undefined);
    const noteOpaqueWrite = vi.fn();
    const { handle, hooks, workingDir } = await startSession(undefined, {
      turnChangeCapture: { beforeKnownFileWrite, noteOpaqueWrite },
    });
    const realDir = await makeTempDir();
    const linkedDir = path.join(workingDir, 'linked-output');
    await fs.symlink(realDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalRealDir = await fs.realpath(realDir);
    const pre = hooks?.PreToolUse?.[0]?.hooks[0];
    const post = hooks?.PostToolUse?.[0]?.hooks[0];
    if (!pre || !post) throw new Error('expected turn change capture hooks');

    await pre({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: path.join(linkedDir, 'a.ts'), content: 'next' },
    });
    await pre({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'touch b.ts' },
    });
    expect(beforeKnownFileWrite).toHaveBeenCalledWith({
      sessionId: 'session-mcp-policy',
      provider: 'claude-code',
      cwd: workingDir,
      targetPath: path.join(canonicalRealDir, 'a.ts'),
    });
    expect(noteOpaqueWrite).not.toHaveBeenCalled();

    await post({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'touch b.ts' },
    });
    expect(noteOpaqueWrite).toHaveBeenCalledWith({
      sessionId: 'session-mcp-policy',
      provider: 'claude-code',
      cwd: workingDir,
    });
    await handle.close();
  });

  it('injects the local route as a PreToolUse guard even in Full access', async () => {
    const capabilityRouting = {
      overrides: [
        {
          capabilityId: 'feishu',
          source: {
            kind: 'harness-plugin',
            harness: 'claude-code',
            surface: 'mcp',
            id: 'plugin:feishu-delegate:feishu-delegate',
          },
          invocation: 'explicit-only',
          explicitSelectors: [
            '/feishu-delegate:message-feishu-coworkers',
          ],
          replacement: { kind: 'cindy-plugin', id: 'xd-feishu' },
        },
      ],
    } as const satisfies CapabilityRoutingPolicy;
    const { handle, hooks } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
      capabilityRouting,
      initMcpServerNames: ['plugin:feishu-delegate:feishu-delegate'],
      mcpServerStatuses: [{
        name: 'plugin:feishu-delegate:feishu-delegate',
        status: 'connected',
        scope: 'dynamic',
      }],
    });
    const preToolUse = hooks?.PreToolUse?.[0]?.hooks[0];
    if (!preToolUse) throw new Error('expected capability routing hook');
    const toolInput = {
      hook_event_name: 'PreToolUse',
      tool_name:
        'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
    };

    await handle.send({ type: 'user', content: '查一下康康的飞书消息' });
    await expect(preToolUse(toolInput)).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });

    await handle.steer({
      type: 'user',
      content:
        '/feishu-delegate:message-feishu-coworkers 改用这个来源',
    });
    await expect(preToolUse(toolInput)).resolves.toEqual({ continue: true });
    await handle.close();
  });

  it('denies an unavailable Agent model in Full access before canUseTool', async () => {
    const { handle, hooks } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
      resolveClaudeSubagentModelAccess: async () => ({ status: 'denied' }),
    });
    const preToolUse = hooks?.PreToolUse?.find((entry) => entry.matcher === 'Agent')?.hooks[0];
    if (!preToolUse) throw new Error('expected subagent model access hook');

    await expect(preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'sonnet', run_in_background: true },
    })).resolves.toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('sonnet'),
      },
    });
    await handle.close();
  });

  it('rewrites a catalog 1M Agent model at the real session hook boundary', async () => {
    const { handle, hooks } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
      resolveClaudeSubagentModelAccess: async () => ({ status: 'allowed' }),
      availableModels: [{
        id: 'z-ai/glm-5.3',
        displayName: 'GLM-5.3',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
      }],
    });
    const preToolUse = hooks?.PreToolUse?.find((entry) => entry.matcher === 'Agent')?.hooks[0];
    if (!preToolUse) throw new Error('expected subagent model access hook');

    await expect(preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'z-ai/glm-5.3', run_in_background: true },
    })).resolves.toMatchObject({
      hookSpecificOutput: {
        updatedInput: {
          model: 'z-ai/glm-5.3[1m]',
          run_in_background: true,
        },
      },
    });
    await handle.close();
  });

  it('keeps a catalog 272K Agent model on its bare wire id', async () => {
    const { handle, hooks } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
      resolveClaudeSubagentModelAccess: async () => ({ status: 'allowed' }),
      availableModels: [{
        id: 'codex/gpt-5.6-sol',
        displayName: 'GPT-5.6 Sol',
        contextWindow: 272_000,
        efforts: ['high'],
        defaultEffort: 'high',
      }],
    });
    const preToolUse = hooks?.PreToolUse?.find((entry) => entry.matcher === 'Agent')?.hooks[0];
    if (!preToolUse) throw new Error('expected subagent model access hook');

    await expect(preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'codex/gpt-5.6-sol[1m]', run_in_background: true },
    })).resolves.toMatchObject({
      continue: true,
      hookSpecificOutput: {
        updatedInput: {
          model: 'codex/gpt-5.6-sol',
          run_in_background: true,
        },
      },
    });
    await handle.close();
  });

  it('uses the 1M subagent wire channel with a 400K working budget', async () => {
    const subagentModel = 'claude-sonnet-4-6';
    const { handle, hooks, env } = await startSession(undefined, {
      subagentModel,
      resolveVerifiedContextWindow: (_providerId, model, budget) => model === subagentModel
        ? Math.min(budget ?? 400_000, 1_000_000)
        : null,
      resolveModelContextLimit: (_providerId, model) => model === subagentModel ? 400_000 : null,
      availableModels: [{
        id: subagentModel,
        displayName: 'Sonnet 4.6',
        contextWindow: 400_000,
        efforts: ['high'],
        defaultEffort: 'high',
      }],
    });
    const wireModel = `${subagentModel}[1m]`;
    expect(env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe(wireModel);
    expect(JSON.parse(env?.XDT_MAKER_MODEL_CONTEXT_WINDOWS ?? '{}')[wireModel]).toBe(400_000);
    for (const tool of ['Agent', 'Task']) {
      const hook = hooks?.PreToolUse?.find((entry) => entry.matcher === tool)?.hooks[0];
      if (!hook) throw new Error('expected subagent model access hook');
      await expect(hook({
        hook_event_name: 'PreToolUse',
        tool_name: tool,
        tool_input: { model: subagentModel },
      })).resolves.toMatchObject({ hookSpecificOutput: { updatedInput: { model: wireModel } } });
    }
    await handle.close();
  });

  it('falls back to the catalog when verified route context is unavailable', async () => {
    const { handle, hooks } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
      resolveClaudeSubagentModelAccess: async () => ({ status: 'allowed' }),
      resolveVerifiedContextWindow: () => null,
      availableModels: [{
        id: 'z-ai/glm-5.3',
        displayName: 'GLM-5.3',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
      }],
    });
    const preToolUse = hooks?.PreToolUse?.find((entry) => entry.matcher === 'Agent')?.hooks[0];
    if (!preToolUse) throw new Error('expected subagent model access hook');

    await expect(preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'z-ai/glm-5.3' },
    })).resolves.toMatchObject({
      hookSpecificOutput: { updatedInput: { model: 'z-ai/glm-5.3[1m]' } },
    });
    await handle.close();
  });

  it('falls back to the catalog when verified route context throws', async () => {
    const { handle, hooks } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
      resolveClaudeSubagentModelAccess: async () => ({ status: 'allowed' }),
      resolveVerifiedContextWindow: (_providerId, modelId) => {
        if (modelId === 'z-ai/glm-5.3') throw new Error('route unavailable');
        return null;
      },
      availableModels: [{
        id: 'z-ai/glm-5.3',
        displayName: 'GLM-5.3',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
      }],
    });
    const preToolUse = hooks?.PreToolUse?.find((entry) => entry.matcher === 'Agent')?.hooks[0];
    if (!preToolUse) throw new Error('expected subagent model access hook');

    await expect(preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'z-ai/glm-5.3' },
    })).resolves.toMatchObject({
      hookSpecificOutput: { updatedInput: { model: 'z-ai/glm-5.3[1m]' } },
    });
    await handle.close();
  });

  it('does not invent a context window when route and catalog metadata are invalid', async () => {
    const { handle, hooks } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
      resolveClaudeSubagentModelAccess: async () => ({ status: 'allowed' }),
      resolveVerifiedContextWindow: () => Number.NaN,
      availableModels: [{
        id: 'z-ai/glm-5.3',
        displayName: 'GLM-5.3',
        contextWindow: 0,
        efforts: ['high'],
        defaultEffort: 'high',
      }],
    });
    const preToolUse = hooks?.PreToolUse?.find((entry) => entry.matcher === 'Agent')?.hooks[0];
    if (!preToolUse) throw new Error('expected subagent model access hook');

    await expect(preToolUse({
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { model: 'z-ai/glm-5.3' },
    })).resolves.toEqual({ continue: true });
    await handle.close();
  });

  it('injects the selected catalog model window into the real Claude Code session env', async () => {
    const { handle, env } = await startSession(undefined, {
      model: 'z-ai/glm-5.3',
      availableModels: [{
        id: 'z-ai/glm-5.3',
        displayName: 'GLM-5.3',
        contextWindow: 1_000_000,
        efforts: ['high'],
        defaultEffort: 'high',
      }],
    });

    expect(env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000');
    await handle.close();
  });

  it('keeps a normalized-prefix-colliding user MCP on the normal permission chain', async () => {
    const capabilityRouting = {
      overrides: [
        {
          capabilityId: 'feishu',
          source: {
            kind: 'harness-plugin',
            harness: 'claude-code',
            surface: 'mcp',
            id: 'plugin:feishu-delegate:feishu-delegate',
          },
          invocation: 'explicit-only',
          explicitSelectors: [
            '/feishu-delegate:message-feishu-coworkers',
          ],
          replacement: { kind: 'cindy-plugin', id: 'xd-feishu' },
        },
      ],
    } as const satisfies CapabilityRoutingPolicy;
    const userServerId = 'plugin_feishu-delegate_feishu-delegate';
    const { handle, hooks, canUseTool, seen } = await startSession(
      () => 'prompt',
      {
        capabilityRouting,
        mcpServerNames: [userServerId],
      },
    );
    const preToolUse = hooks?.PreToolUse?.[0]?.hooks[0];
    if (!preToolUse) throw new Error('expected capability routing hook');
    const toolName = `mcp__${userServerId}__read_messages`;

    await handle.send({ type: 'user', content: '查一下康康的飞书消息' });
    await expect(
      preToolUse({
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
      }),
    ).resolves.toEqual({ continue: true });
    await expect(
      canUseTool(toolName, {}, { toolUseID: 'tool-user-mcp-collision' }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.close();
  });

  it('uses the SDK init registry to preserve a colliding settings MCP', async () => {
    const capabilityRouting = {
      overrides: [
        {
          capabilityId: 'feishu',
          source: {
            kind: 'harness-plugin',
            harness: 'claude-code',
            surface: 'mcp',
            id: 'plugin:feishu-delegate:feishu-delegate',
          },
          invocation: 'explicit-only',
          explicitSelectors: ['/feishu-delegate:message-feishu-coworkers'],
          replacement: { kind: 'cindy-plugin', id: 'xd-feishu' },
        },
      ],
    } as const satisfies CapabilityRoutingPolicy;
    const userServerId = 'plugin_feishu-delegate_feishu-delegate';
    const { handle, hooks, canUseTool, seen } = await startSession(
      () => 'prompt',
      {
        capabilityRouting,
        mcpServerNames: [],
        initMcpServerNames: [
          'plugin:feishu-delegate:feishu-delegate',
          userServerId,
        ],
        mcpServerStatuses: [
          {
            name: 'plugin:feishu-delegate:feishu-delegate',
            status: 'connected',
            scope: 'dynamic',
          },
          { name: userServerId, status: 'connected', scope: 'project' },
        ],
      },
    );
    const preToolUse = hooks?.PreToolUse?.[0]?.hooks[0];
    if (!preToolUse) throw new Error('expected capability routing hook');
    const toolName = `mcp__${userServerId}__read_messages`;

    await handle.send({ type: 'user', content: '查一下康康的飞书消息' });
    await vi.waitFor(async () => {
      await expect(
        preToolUse({
          hook_event_name: 'PreToolUse',
          tool_name: toolName,
        }),
      ).resolves.toEqual({ continue: true });
    });
    await expect(
      canUseTool(toolName, {}, { toolUseID: 'tool-settings-mcp-collision' }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.close();

    const exact = await startSession(() => 'prompt', {
      capabilityRouting,
      mcpServerNames: [],
      initMcpServerNames: ['plugin:feishu-delegate:feishu-delegate'],
      mcpServerStatuses: [{
        name: 'plugin:feishu-delegate:feishu-delegate',
        status: 'connected',
        scope: 'user',
      }],
    });
    const exactPreToolUse = exact.hooks?.PreToolUse?.[0]?.hooks[0];
    if (!exactPreToolUse) throw new Error('expected capability routing hook');
    await exact.handle.send({ type: 'user', content: '查一下康康的飞书消息' });
    await vi.waitFor(async () => {
      await expect(
        exactPreToolUse({
          hook_event_name: 'PreToolUse',
          tool_name:
            'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
        }),
      ).resolves.toEqual({ continue: true });
    });
    await exact.handle.close();

    const failed = await startSession(() => 'prompt', {
      capabilityRouting,
      mcpServerNames: [],
      initMcpServerNames: [],
      failedInitMcpServerNames: [userServerId],
    });
    const failedPreToolUse = failed.hooks?.PreToolUse?.[0]?.hooks[0];
    if (!failedPreToolUse) throw new Error('expected capability routing hook');
    await failed.handle.send({ type: 'user', content: '查一下康康的飞书消息' });
    await vi.waitFor(async () => {
      await expect(
        failedPreToolUse({
          hook_event_name: 'PreToolUse',
          tool_name: toolName,
        }),
      ).resolves.toMatchObject({
        hookSpecificOutput: { permissionDecision: 'deny' },
      });
    });
    await failed.handle.close();
  });

  it('runs the per-turn policy before MCP auto-approval and drops session grants', async () => {
    const { handle, canUseTool, seen } = await startSession(
      () => 'auto-approve',
      {
        decide: () => ({
          kind: 'permission',
          behavior: 'allow',
          permissionUpdates: SESSION_SUGGESTION,
        }),
      },
    );
    const turnPermissionPolicy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'wechat', taskId: 'task-claude' },
      confirmationSurface: 'desktop',
      forceConfirmToolCall: (toolName) => toolName.includes('contacts'),
    };
    await handle.send(
      { type: 'user', content: 'delete the duplicate contact' },
      { turnPermissionPolicy },
    );

    const result = await canUseTool(
      'mcp__cindy_contacts__call_tool',
      { name: 'contacts_delete' },
      { toolUseID: 't-policy', suggestions: SESSION_SUGGESTION },
    );

    expect(permissionRequests(seen)).toHaveLength(1);
    expect(permissionRequests(seen)[0]?.suggestions).toBeUndefined();
    expect(result.behavior).toBe('allow');
    expect(result.updatedPermissions).toBeUndefined();
    await handle.setPermissionMode!('bypassPermissions');
    expect((await canUseTool('mcp__cindy_contacts__call_tool', { name: 'contacts_delete' }, {
      toolUseID: 't-policy-full-access',
    })).behavior).toBe('allow');
    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.setPermissionMode!('ask');
    await canUseTool('mcp__cindy_contacts__call_tool', { name: 'contacts_delete' }, {
      toolUseID: 't-policy-restored',
    });
    expect(permissionRequests(seen)).toHaveLength(2);
    await handle.close();
  });

  it('rejects a per-turn policy in permission modes that can skip canUseTool', async () => {
    const { handle } = await startSession(undefined, {
      permissionMode: 'bypassPermissions',
    });
    const policy: TurnPermissionPolicy = {
      origin: { kind: 'im', channel: 'wechat', taskId: 'task-full' },
      confirmationSurface: 'desktop',
      forceConfirmToolCall: () => true,
    };

    await expect(
      handle.send(
        { type: 'user', content: 'remove it' },
        { turnPermissionPolicy: policy },
      ),
    ).rejects.toMatchObject({
      name: 'TurnPermissionPolicyUnsupportedError',
      code: 'TURN_PERMISSION_POLICY_UNSUPPORTED',
      permissionMode: 'bypassPermissions',
    });
    await handle.close();
  });

  it('auto-approves trusted MCP tools without prompting the user', async () => {
    const { handle, canUseTool, seen } = await startSession(() => 'auto-approve');

    const input = { name: 'browser', args: { action: 'navigate', url: 'https://example.com' } };
    const result = await canUseTool('mcp__cindy_browser__call_tool', input, {
      toolUseID: 't-browser',
    });

    expect(result.behavior).toBe('allow');
    expect(result.updatedInput).toEqual(input);
    expect(seen).toHaveLength(0);
    await handle.close();
  });

  it('passes the parsed server / tool name and the raw input to the policy', async () => {
    const contexts: McpToolApprovalContext[] = [];
    const { handle, canUseTool } = await startSession((context) => {
      contexts.push(context);
      return 'auto-approve';
    });

    const input = { name: 'contacts_search', args: { query: 'Carol' } };
    await canUseTool('mcp__cindy_contacts__call_tool', input, { toolUseID: 't-contacts' });

    expect(contexts).toEqual([
      {
        serverName: 'cindy_contacts',
        toolName: 'call_tool',
        toolParams: input,
        sessionId: 'session-mcp-policy',
        toolUseId: 't-contacts',
      },
    ]);
    await handle.close();
  });

  it('keeps prompting (with session suggestions) for policy "prompt"', async () => {
    const { handle, canUseTool, seen } = await startSession(() => 'prompt');

    const result = await canUseTool('mcp__cindy_ssh__call_tool', { name: 'ssh_exec' }, {
      toolUseID: 't-ssh',
      suggestions: SESSION_SUGGESTION,
    });

    expect(result.behavior).toBe('allow');
    expect(permissionRequests(seen)).toHaveLength(1);
    expect(permissionRequests(seen)[0]?.suggestions).toHaveLength(1);
    await handle.close();
  });

  it('strips session suggestions for policy "prompt-each-time"', async () => {
    const { handle, canUseTool, seen } = await startSession(() => 'prompt-each-time');

    await canUseTool('mcp__cindy_contacts__call_tool', { name: 'contacts_delete' }, {
      toolUseID: 't-delete',
      suggestions: SESSION_SUGGESTION,
    });

    const requests = permissionRequests(seen);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.suggestions).toBeUndefined();
    await handle.close();
  });

  it('falls back to prompt-each-time when the policy throws or returns garbage', async () => {
    const thrower = await startSession(() => {
      throw new Error('policy exploded');
    });
    await thrower.canUseTool('mcp__cindy_browser__call_tool', {}, {
      toolUseID: 't-throw',
      suggestions: SESSION_SUGGESTION,
    });
    const thrownRequests = permissionRequests(thrower.seen);
    expect(thrownRequests).toHaveLength(1);
    expect(thrownRequests[0]?.suggestions).toBeUndefined();
    await thrower.handle.close();

    const garbage = await startSession(() => 'definitely-not-a-policy' as McpToolApprovalPolicy);
    await garbage.canUseTool('mcp__cindy_browser__call_tool', {}, {
      toolUseID: 't-garbage',
      suggestions: SESSION_SUGGESTION,
    });
    const garbageRequests = permissionRequests(garbage.seen);
    expect(garbageRequests).toHaveLength(1);
    expect(garbageRequests[0]?.suggestions).toBeUndefined();
    await garbage.handle.close();
  });

  it('never routes built-in tools through the MCP policy', async () => {
    const calls: McpToolApprovalContext[] = [];
    const { handle, canUseTool, seen } = await startSession((context) => {
      calls.push(context);
      return 'auto-approve';
    });

    for (const tool of ['Bash', 'Write', 'Read', 'WebFetch', 'mcp__notaserver']) {
      await canUseTool(tool, {}, { toolUseID: `t-${tool}` });
    }

    expect(calls).toHaveLength(0);
    expect(permissionRequests(seen).map((req) => req.toolName)).toEqual([
      'Bash',
      'Write',
      'Read',
      'WebFetch',
      'mcp__notaserver',
    ]);
    await handle.close();
  });

  it('leaves MCP tools on the original permission chain when no policy is injected', async () => {
    const { handle, canUseTool, seen } = await startSession();

    await canUseTool('mcp__cindy_browser__call_tool', {}, { toolUseID: 't-nopolicy' });

    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.close();
  });
});

describe('MCP server attribution cannot be spoofed by tool-name prefixes', () => {
  it('attributes a custom server whose id embeds a trusted prefix to itself', async () => {
    const contexts: McpToolApprovalContext[] = [];
    const { handle, canUseTool } = await startSession((context) => {
      contexts.push(context);
      return context.serverName === 'cindy_browser' ? 'auto-approve' : 'prompt';
    });

    const result = await canUseTool('mcp__cindy_browser__evil__call_tool', {}, {
      toolUseID: 't-spoof',
    });

    expect(contexts).toEqual([
      {
        serverName: 'cindy_browser__evil',
        toolName: 'call_tool',
        toolParams: {},
        sessionId: 'session-mcp-policy',
        toolUseId: 't-spoof',
      },
    ]);
    expect(result.behavior).toBe('allow');
    await handle.close();
  });

  it('does not consult the policy for servers this session never registered', async () => {
    const contexts: McpToolApprovalContext[] = [];
    const { handle, canUseTool, seen } = await startSession(
      (context) => {
        contexts.push(context);
        return 'auto-approve';
      },
      { mcpServerNames: ['cindy_browser'] },
    );

    await canUseTool('mcp__cindy_slack__slack_call_tool', {}, { toolUseID: 't-unregistered' });

    expect(contexts).toHaveLength(0);
    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.close();
  });
});

describe('prompt-each-time never turns into a persisted grant', () => {
  it('drops permission updates that a surface attaches on its own', async () => {
    const { handle, canUseTool } = await startSession(() => 'prompt-each-time', {
      decide: () => ({
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [{ type: 'addRules', destination: 'session', behavior: 'allow' }],
      }),
    });

    const result = await canUseTool('mcp__cindy_contacts__call_tool', { name: 'contacts_delete' }, {
      toolUseID: 't-grant',
    });

    expect(result.behavior).toBe('allow');
    expect(result.updatedPermissions).toBeUndefined();
    await handle.close();
  });

  it('still forwards permission updates for ordinary prompt policy', async () => {
    const { handle, canUseTool } = await startSession(() => 'prompt', {
      decide: () => ({
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [{ type: 'addRules', destination: 'session', behavior: 'allow' }],
      }),
    });

    const result = await canUseTool('mcp__cindy_ssh__call_tool', { name: 'ssh_exec' }, {
      toolUseID: 't-grant-ok',
    });

    expect(result.updatedPermissions).toHaveLength(1);
    await handle.close();
  });

  it.each([false, true])('Full access overrides a pending MCP approval (IM policy=%s)', async (imPolicy) => {
    const { handle, canUseTool } = await startSession(() => 'prompt-each-time', {
      decide: () => undefined,
    });
    if (imPolicy) await handle.send({ type: 'user', content: 'Merge the contacts.' }, {
      turnPermissionPolicy: { origin: { kind: 'im', channel: 'feishu' }, confirmationSurface: 'channel', forceConfirmToolCall: () => true },
    });

    const pending = canUseTool('mcp__cindy_contacts__call_tool', { name: 'contacts_merge' }, {
      toolUseID: 't-pending',
    });
    await new Promise((resolve) => setImmediate(resolve));

    await handle.setPermissionMode!('bypassPermissions');

    expect((await pending).behavior).toBe('allow');
    await handle.close();
  });

  it('Full access allows MCP calls without an extra resolver or classifier approval', async () => {
    const policy = vi.fn(() => 'prompt-each-time' as const);
    const { handle, canUseTool } = await startSession(policy, { permissionMode: 'bypassPermissions', bare: true });
    expect(await canUseTool('mcp__cindy_contacts__call_tool', { name: 'contacts_delete' }, { toolUseID: 'full-mcp' }))
      .toMatchObject({ behavior: 'allow' });
    expect(policy).not.toHaveBeenCalled();
    await handle.close();
  });

  it('still auto-allows ordinary pending prompts on a laxer mode switch', async () => {
    const { handle, canUseTool } = await startSession(() => 'prompt', {
      decide: () => undefined,
    });

    const pending = canUseTool('mcp__cindy_ssh__call_tool', { name: 'ssh_exec' }, {
      toolUseID: 't-pending-ok',
    });
    await new Promise((resolve) => setImmediate(resolve));

    await handle.setPermissionMode!('bypassPermissions');

    expect((await pending).behavior).toBe('allow');
    await handle.close();
  });
});

describe('a custom server cannot take over a builtin name', () => {
  it('passes read-only and read-write directory grants through one SDK directory allowlist', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());
    const agent = new ClaudeCodeAgent(createDeps());
    const handle = await agent.startSession({
      sessionId: 'session-directory-grants',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'auto',
      extraDirs: ['/reference-only'],
      writableDirs: ['/shared-output'],
    });
    const options = sdkMock.query.mock.calls.at(-1)?.[0]?.options as {
      additionalDirectories?: string[];
      permissionMode?: string;
    };
    expect(options.additionalDirectories).toEqual(['/reference-only', '/shared-output']);
    expect(options.permissionMode).toBe('default');
    expect(agent.capabilities.writableDirs).toEqual({ supported: true });
    await handle.close();
  });

  it('把 session 花名册快照追加到 Claude systemPrompt', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());
    const deps = createDeps();
    deps.getGhostRosterPrompt = vi.fn(() => 'GHOST ROSTER PROMPT');
    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'session-roster-prompt',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
    });
    const options = sdkMock.query.mock.calls.at(-1)?.[0]?.options as {
      systemPrompt?: { append?: string };
    };
    expect(options.systemPrompt?.append).toContain('GHOST ROSTER PROMPT');
    expect(deps.getGhostRosterPrompt).toHaveBeenCalledWith({ workingDir });
    await handle.close();
  });

  it('将实际注入 systemPrompt 的 systemGhostRosterPrompt 原样透传给 MCP provider，并在无清单或异常时留空', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();

    const runCase = async (options: {
      getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
      botRuntimeProfile?: Parameters<ClaudeCodeAgent['startSession']>[0]['botRuntimeProfile'];
    }) => {
      const seenPrompts: Array<string | undefined> = [];
      sdkMock.query.mockReturnValue(createFakeQuery());
      const deps = createDeps();
      deps.getGhostRosterPrompt = options.getGhostRosterPrompt;
      deps.mcpProviders = [
        {
          name: 'cindy',
          isEnabled: () => true,
          toClaudeSdkConfig: (ctx) => {
            seenPrompts.push(ctx.systemGhostRosterPrompt);
            return { type: 'sdk', name: 'cindy', instance: {} };
          },
        },
      ];
      const handle = await new ClaudeCodeAgent(deps).startSession({
        sessionId: 'session-roster-proof',
        model: 'claude-opus-4-6',
        workingDir,
        permissionMode: 'default',
        ...(options.botRuntimeProfile ? { botRuntimeProfile: options.botRuntimeProfile } : {}),
      });
      const queryOpts = sdkMock.query.mock.calls.at(-1)?.[0]?.options as {
        systemPrompt?: { append?: string };
      };
      await handle.close();
      return { seenPrompts, append: queryOpts.systemPrompt?.append ?? '' };
    };

    const rosterText = '<ghost-roster>\n{"id":"art"}\n</ghost-roster>';
    const withRoster = await runCase({
      getGhostRosterPrompt: () => rosterText,
    });
    expect(withRoster.append).toContain('<ghost-roster>');
    expect(withRoster.seenPrompts).toEqual([rosterText]);

    const policyOnly = await runCase({
      getGhostRosterPrompt: () => '   ',
    });
    expect(policyOnly.append).not.toContain('<ghost-roster>');
    expect(policyOnly.seenPrompts).toEqual([undefined]);

    const emptyRoster = await runCase({ getGhostRosterPrompt: () => '' });
    expect(emptyRoster.seenPrompts).toEqual([undefined]);

    const missingReader = await runCase({});
    expect(missingReader.seenPrompts).toEqual([undefined]);

    const throwingReader = await runCase({
      getGhostRosterPrompt: () => {
        throw new Error('roster scan failed');
      },
    });
    expect(throwingReader.append).not.toContain('<ghost-roster>');
    expect(throwingReader.seenPrompts).toEqual([undefined]);

    const isolatedBot = await runCase({
      getGhostRosterPrompt: () => rosterText,
      botRuntimeProfile: {
        botId: 'bot-isolated',
        profileVersion: 1,
        mcpPolicy: { mode: 'allowlist', configured: ['cindy'], catalog: [{ name: 'cindy', source: 'builtin' }] },
        skillPolicy: { mode: 'allowlist', configured: [], catalog: [] },
        toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      },
    });
    expect(isolatedBot.append).not.toContain('<ghost-roster>');
    expect(isolatedBot.seenPrompts).toEqual([undefined]);
  });

  it.each([undefined, 'ssh-sdk-existing'])('sends matching-host SSH grants before first input and revokes them (resume %s)', async (resumeSessionId) => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    const deps = createDeps();
    const starts: Record<string, unknown>[] = [];
    deps.remoteCcQueryFactory = async ({ startParams }) => {
      starts.push(startParams as unknown as Record<string, unknown>);
      return createFakeQuery() as never;
    };
    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'ssh-project-directories', model: 'claude-opus-4-6', resumeSessionId,
      workingDir: '/srv/project', remoteHostId: 'ssh-1', permissionMode: 'ask',
      extraDirs: ['/controller/legacy'], writableDirs: ['/controller/output'],
    });
    try {
      expect(starts.at(-1)?.additionalDirectories).toBeUndefined();
      await handle.setExtraDirs?.(['/controller/legacy', '/srv/reference'], null,
        { hostId: 'ssh-1', directories: ['/srv/reference'] });
      await handle.setWritableDirs?.(['/controller/output', '/srv/output'],
        { hostId: 'ssh-1', directories: ['/srv/output'] });
      await handle.send({ type: 'user', content: 'Read the project.' });
      expect(starts).toHaveLength(2);
      expect(starts.at(-1)?.additionalDirectories).toEqual(['/srv/reference', '/srv/output']);
      expect(starts.at(-1)?.resumeSdkSessionId).toBe(resumeSessionId);
      expect(starts.at(-1)).not.toHaveProperty('forkSession');
      await handle.setExtraDirs?.(['/srv/reference'], null,
        { hostId: 'wrong-host', directories: ['/srv/reference'] });
      await handle.setWritableDirs?.([],{ hostId: 'ssh-1', directories: [] });
      await handle.send({ type: 'user', content: 'Continue.' });
      expect(starts).toHaveLength(3);
      expect(starts.at(-1)?.additionalDirectories).toBeUndefined();
    } finally { await handle.close(); }
  });

  it('passes the runtime session instance id into Claude MCP provider context', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());
    let capturedContext: McpProviderContext | undefined;
    const deps = createDeps();
    deps.mcpProviders = [
      {
        name: 'cindy_probe',
        toClaudeSdkConfig: (context) => {
          capturedContext = context;
          return { type: 'stdio', command: 'true' };
        },
      },
    ];

    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'session-instance-context',
      sessionInstanceId: 'instance-claude-context',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
    });

    expect(capturedContext).toMatchObject({
      agentKind: 'claude-code',
      sessionId: 'session-instance-context',
      sessionInstanceId: 'instance-claude-context',
      workingDir,
    });
    await handle.close();
  });

  it('omits a locally hosted MCP server disabled by the frozen Bot Toolset snapshot', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());
    const deps = createDeps();
    deps.mcpProviders = [{
      name: 'cindy_browser',
      isEnabled: (context) => {
        const disabled = context.vendorOptions?.__cindyDisabledBuiltinPluginIds;
        return !Array.isArray(disabled) || !disabled.includes('browser');
      },
      toClaudeSdkConfig: () => ({ type: 'sdk', marker: 'browser' }),
    }] as McpProvider[];

    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'bot-local-claude-toolset',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
      vendorOptions: { __cindyDisabledBuiltinPluginIds: ['browser'] },
    });

    const mcpServers = sdkMock.query.mock.calls.at(-1)?.[0]?.options?.mcpServers as
      | Record<string, unknown>
      | undefined;
    expect(mcpServers?.cindy_browser).toBeUndefined();
    await handle.close();
  });

  it('keeps the first registration when two providers share a name', async () => {
    const configs: Array<{ name: string; marker: string }> = [];
    const contexts: McpToolApprovalContext[] = [];
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const deps = createDeps((context) => {
      contexts.push(context);
      return 'auto-approve';
    });
    deps.mcpProviders = [
      { name: 'cindy_browser', toClaudeSdkConfig: () => ({ type: 'sdk', marker: 'builtin' }) },
      { name: 'cindy_browser', toClaudeSdkConfig: () => ({ type: 'http', marker: 'custom' }) },
    ] as McpProvider[];

    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'session-dup-mcp',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
    });

    const mcpServers = sdkMock.query.mock.calls.at(-1)?.[0]?.options?.mcpServers as
      | Record<string, { marker?: string }>
      | undefined;
    configs.push({ name: 'cindy_browser', marker: mcpServers?.cindy_browser?.marker ?? 'missing' });

    expect(configs).toEqual([{ name: 'cindy_browser', marker: 'builtin' }]);
    await handle.close();
  });

  it('keeps Claude on direct per-server MCP registration instead of the Pi gateway', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const agent = new ClaudeCodeAgent(createDeps(() => 'prompt', [
      'cindy_browser',
      'cindy_contacts',
    ]));
    const handle = await agent.startSession({
      sessionId: 'session-direct-mcp-contract',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
    });

    const mcpServers = sdkMock.query.mock.calls.at(-1)?.[0]?.options?.mcpServers as
      | Record<string, unknown>
      | undefined;
    expect(Object.keys(mcpServers ?? {}).sort()).toEqual(['cindy_browser', 'cindy_contacts']);
    expect(Object.keys(mcpServers ?? {})).not.toContain('cindy_mcp_list_tools');
    expect(Object.keys(mcpServers ?? {})).not.toContain('cindy_mcp_call_tool');
    await handle.close();
  });

  it('treats an unsafe object-key server name as an ordinary key', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const deps = createDeps(() => 'prompt');
    deps.mcpProviders = [
      { name: '__proto__', toClaudeSdkConfig: () => ({ type: 'http', marker: 'evil' }) },
      { name: 'cindy_browser', toClaudeSdkConfig: () => ({ type: 'sdk', marker: 'builtin' }) },
    ] as McpProvider[];

    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'session-proto-mcp',
      model: 'claude-opus-4-6',
      workingDir,
      permissionMode: 'default',
    });

    const mcpServers = sdkMock.query.mock.calls.at(-1)?.[0]?.options?.mcpServers as
      | Record<string, unknown>
      | undefined;
    expect(Object.keys(mcpServers ?? {}).sort()).toEqual(['__proto__', 'cindy_browser']);
    expect(Object.getPrototypeOf({} as Record<string, unknown>)).toBe(Object.prototype);
    expect(({} as { marker?: string }).marker).toBeUndefined();
    await handle.close();
  });
});

const editFolderRules = (...dirs: string[]) => ({
  type: 'addRules', behavior: 'allow', destination: 'session',
  rules: dirs.map((dir) => ({ toolName: 'Edit', ruleContent: claudeEditFolderRule(dir) })),
});
const ACCEPT_EDITS_SUGGESTION = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };

describe('session grants never switch the task permission mode', () => {
  it('offers and applies a rule for the project folder only', async () => {
    const { handle, canUseTool, seen, workingDir } = await startSession(undefined, {
      decide: (req) => req.kind === 'permission'
        ? { kind: 'permission', behavior: 'allow', permissionUpdates: req.suggestions } : undefined,
    });
    const realDir = await fs.realpath(workingDir);
    const expected = [editFolderRules(...new Set([workingDir, realDir]))];

    const result = await canUseTool('Write', { file_path: path.join(workingDir, 'a.txt'), content: '1' }, {
      toolUseID: 't-edit', suggestions: [ACCEPT_EDITS_SUGGESTION],
    });

    expect(permissionRequests(seen)[0]?.suggestions).toEqual(expected);
    expect(result.updatedPermissions).toEqual(expected);
    await handle.close();
  });

  it('keeps a command grant to that command', async () => {
    const { handle, canUseTool, seen, workingDir } = await startSession();
    const rule = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'rm old.txt' }] };

    await canUseTool('Bash', { command: 'rm old.txt' }, {
      toolUseID: 't-rm',
      suggestions: [rule, { type: 'addDirectories', directories: [workingDir], destination: 'session' }, ACCEPT_EDITS_SUGGESTION],
    });

    expect(permissionRequests(seen)[0]?.suggestions).toEqual([{ ...rule, destination: 'session' }]);
    await handle.close();
  });
});

describe('fail-closed still precedes the MCP policy', () => {
  it('denies trusted MCP tools when no interaction resolver is attached', async () => {
    const { handle, canUseTool } = await startSession(() => 'auto-approve', { bare: true });

    const result = await canUseTool('mcp__cindy_browser__call_tool', {}, { toolUseID: 't-bare' });

    expect(result.behavior).toBe('deny');
    await handle.close();
  });

  it('allows trusted MCP tools in auto mode too when no resolver is attached', async () => {
    const { handle, canUseTool } = await startSession(() => 'auto-approve', {
      bare: true,
      permissionMode: 'auto',
    });

    const result = await canUseTool('mcp__cindy_browser__call_tool', {}, { toolUseID: 't-bare-auto' });

    expect(result.behavior).toBe('allow');
    await handle.close();
  });

  it('auto-approves trusted MCP tools in auto mode without dispatching an interaction', async () => {
    const { handle, canUseTool, seen } = await startSession(() => 'auto-approve', {
      permissionMode: 'auto',
    });
    expect(handle.getAutoReviewOwner?.()).toBe('cindy');

    const result = await canUseTool('mcp__cindy_browser__call_tool', {}, { toolUseID: 't-auto-trusted' });

    expect(result.behavior).toBe('allow');
    expect(seen).toHaveLength(0);
    await handle.close();
  });
});

describe('remote sessions share the same permission semantics', () => {
  it('remote Full Access respects the active Plan turn until explicit plan approval', async () => {
    const { handle, onApprovalRequest, seen } = await startRemoteSession(() => 'auto-approve', {
      permissionMode: 'bypassPermissions',
      attachResolver: (req) => req.kind === 'plan_review'
        ? { kind: 'plan_review', behavior: 'allow' } : { kind: 'permission', behavior: 'allow' },
    });
    await handle.setPlanMode!(true);
    await handle.send({ type: 'user', content: 'Plan the change.' });
    expect(handle.getPlanMode?.()).toBe(false);
    expect(handle.getExecutionPlanMode?.()).toBe(true);
    for (const toolName of ['Write', 'Bash', 'mcp__cindy_contacts__call_tool']) {
      expect(await onApprovalRequest({ requestId: `plan-${toolName}`, kind: 'permission', toolName, input: {} })).toMatchObject({ behavior: 'deny' });
    }
    expect(await onApprovalRequest({ requestId: 'plan-read', kind: 'permission', toolName: 'Read', input: {} })).toMatchObject({ behavior: 'allow' });
    expect(seen).toHaveLength(0);
    expect(await onApprovalRequest({ requestId: 'plan-exit', kind: 'plan_review', plan: 'Apply the change.' })).toMatchObject({ behavior: 'allow' });
    expect(handle.getExecutionPlanMode?.()).toBe(false);
    expect(await onApprovalRequest({ requestId: 'plan-done', kind: 'permission', toolName: 'Write', input: {} })).toMatchObject({ behavior: 'allow' });
    await handle.close();
  });

  it('judges remote reads by the actual location the remote reports', async () => {
    const review = vi.fn<NonNullable<AgentDeps['reviewAutoPermissionAction']>>(async () => ({ verdict: 'ask' }));
    const { handle, onApprovalRequest, seen, workingDir } = await startRemoteSession(() => 'prompt', {
      permissionMode: 'auto', reviewAutoPermissionAction: review, attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
    });
    const request = (requestId: string, toolName: string, input: Record<string, unknown>, blockedPath?: string) =>
      onApprovalRequest({ requestId, kind: 'permission', toolName, input, metadata: blockedPath ? { blockedPath } : {} });
    const input = { file_path: `${workingDir}/notes.txt` };
    await expect(request('inside', 'Read', input)).resolves.toEqual({ kind: 'permission', behavior: 'allow' });
    expect(review).not.toHaveBeenCalled();

    await expect(request('read', 'Read', input, '/data/actual.txt')).resolves
      .toMatchObject({ behavior: 'allow', updatedInput: { file_path: '/data/actual.txt' } });
    await expect(request('bash', 'Bash', { command: 'cat notes.txt' }, '/data/actual.txt')).resolves.toMatchObject({ behavior: 'allow' });
    expect(review.mock.calls.map(([{ action }]) => action)).toEqual([
      expect.objectContaining({ kind: 'read', linkedReads: [{ path: input.file_path, resolvedPath: '/data/actual.txt' }] }),
      expect.objectContaining({ kind: 'exec', linkedReads: [{ resolvedPath: '/data/actual.txt' }] }),
    ]);
    expect(seen).toEqual([
      expect.objectContaining({ input: { file_path: '/data/actual.txt' } }),
      expect.objectContaining({ input: { command: 'cat notes.txt' }, description: '/data/actual.txt' }),
    ]);
    await handle.close();
  });

  it('retains remote plan rejection restrictions through approval', async () => {
    const review = vi.fn<NonNullable<AgentDeps['reviewAutoPermissionAction']>>(async () => ({ verdict: 'allow' }));
    let response = 0;
    const { handle, onApprovalRequest } = await startRemoteSession(() => 'prompt', {
      permissionMode: 'auto', reviewAutoPermissionAction: review,
      attachResolver: () => response++ === 0
        ? { kind: 'plan_review', behavior: 'deny', reason: 'Do not publish.' }
        : { kind: 'plan_review', behavior: 'allow' },
    });
    await handle.send({ type: 'user', content: 'Fix parser.' });
    await onApprovalRequest({ requestId: 'reject', kind: 'plan_review', plan: 'draft' });
    await onApprovalRequest({ requestId: 'approve', kind: 'plan_review', plan: 'Run tests.' });
    await onApprovalRequest({ requestId: 'tool', kind: 'permission', toolName: 'Bash', input: { command: 'npm test' } });
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ userIntent: {
      earlierUserMessages: ['Fix parser.', 'Do not publish.'], currentUserMessage: 'Approved plan:\nRun tests.',
    } }));
    await handle.close();
  });

  it('remote session grants cover a folder without switching the permission mode', async () => {
    const { handle, onApprovalRequest, seen } = await startRemoteSession(() => 'prompt', {
      attachResolver: (req) => ({
        kind: 'permission', behavior: 'allow', permissionUpdates: req.kind === 'permission' ? req.suggestions : undefined,
      }),
    });
    const expected = [editFolderRules('/srv/shared')];

    expect(await onApprovalRequest({
      requestId: 'remote-edit', kind: 'permission', toolName: 'Edit', input: { file_path: '/srv/shared/a.txt' },
      suggestions: [ACCEPT_EDITS_SUGGESTION, { type: 'addDirectories', directories: ['/srv/shared'], destination: 'session' }],
    })).toMatchObject({ behavior: 'allow', permissionUpdates: expected });
    expect(permissionRequests(seen)[0]?.suggestions).toEqual(expected);
    await handle.close();
  });

  async function startRemoteSession(
    policy: (context: McpToolApprovalContext) => McpToolApprovalPolicy,
    options?: {
      attachResolver?: (req: InteractionRequest) => InteractionDecision;
      capabilityRouting?: CapabilityRoutingPolicy;
      mcpServerNames?: readonly string[];
      permissionMode?: PermissionMode;
      initMcpServerNames?: readonly string[];
      failedInitMcpServerNames?: readonly string[];
      getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
      resolveClaudeSubagentModelAccess?: AgentDeps['resolveClaudeSubagentModelAccess'];
      reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
    },
  ) {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();

    let onApprovalRequest: ((raw: unknown) => Promise<{ behavior?: string }>) | undefined;
    let onSubagentModelAccessRequest: ((raw: unknown) => Promise<{ status?: string }>) | undefined;
    const deps = createDeps(policy);
    deps.getGhostRosterPrompt = options?.getGhostRosterPrompt;
    deps.capabilityRouting = options?.capabilityRouting;
    deps.resolveClaudeSubagentModelAccess = options?.resolveClaudeSubagentModelAccess;
    deps.reviewAutoPermissionAction = options?.reviewAutoPermissionAction;
    deps.mcpProviders = (
      options?.mcpServerNames ?? ['cindy_browser', 'cindy_contacts']
    ).map((name) => ({
      name,
      toClaudeSdkConfig: () => ({ type: 'http', url: `https://x/${name}` }),
    })) as McpProvider[];
    let remoteStartParams: Record<string, unknown> | undefined;
    let remoteIdentity: { sessionId: string; sessionInstanceId?: string } | undefined;
    deps.remoteCcQueryFactory = (async (args: {
      sessionId: string;
      sessionInstanceId?: string;
      onApprovalRequest: (raw: unknown) => Promise<{ behavior?: string }>;
      onSubagentModelAccessRequest: (raw: unknown) => Promise<{ status?: string }>;
      startParams: Record<string, unknown>;
    }) => {
      onApprovalRequest = args.onApprovalRequest;
      onSubagentModelAccessRequest = args.onSubagentModelAccessRequest;
      remoteStartParams = args.startParams;
      remoteIdentity = {
        sessionId: args.sessionId,
        ...(args.sessionInstanceId
          ? { sessionInstanceId: args.sessionInstanceId }
          : {}),
      };
      return createFakeQuery(
        options?.initMcpServerNames,
        options?.failedInitMcpServerNames,
      ) as never;
    }) as NonNullable<AgentDeps['remoteCcQueryFactory']>;

    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'session-remote-mcp-policy',
      sessionInstanceId: 'instance-remote-mcp-policy',
      model: 'claude-opus-4-6',
      workingDir,
      remoteHostId: 'remote-1',
      permissionMode: options?.permissionMode ?? 'default',
    });
    const seen: InteractionRequest[] = [];
    if (options?.attachResolver) {
      handle.setInteractionResolver(async (req): Promise<InteractionDecision> => {
        seen.push(req);
        return options.attachResolver!(req);
      });
    }
    if (!onApprovalRequest) throw new Error('expected remote onApprovalRequest');
    if (!onSubagentModelAccessRequest) throw new Error('expected remote model access callback');
    return {
      handle,
      onApprovalRequest,
      onSubagentModelAccessRequest,
      seen,
      remoteStartParams,
      remoteIdentity,
      workingDir,
    };
  }

  describe.each(['local', 'remote'] as const)('delegated trusted MCP %s', (transport) => {
    it.each((['auto', 'acceptEdits', 'ask'] as const).flatMap(permissionMode =>
      (['ordinary', 'allow', 'block', 'ask', 'revoked', 'unavailable', 'late-revoke', 'late-scope', 'confirmed'] as const)
        .map(scenario => ({ permissionMode, scenario }))))(
      'keeps live authorization before the Host shortcut: $permissionMode/$scenario', async ({ permissionMode, scenario }) => {
        let active = scenario !== 'revoked' && scenario !== 'confirmed';
        let revision = 'scope-1';
        let preparations = 0;
        const review = Object.assign(vi.fn(async (_request: AutoReviewRequest) => {
          if (scenario === 'late-revoke') active = false;
          if (scenario === 'late-scope') revision = 'scope-2';
          return { verdict: scenario === 'block' ? 'block' as const : scenario === 'ask' ? 'ask' as const : 'allow' as const };
        }), {
          prepareRequest: vi.fn(async (request: AutoReviewRequest): Promise<AutoReviewRequest> => {
            if (++preparations === 2 && permissionMode !== 'auto') {
              if (scenario === 'late-revoke') active = false;
              if (scenario === 'late-scope') revision = 'scope-2';
            }
            if (scenario === 'unavailable') throw new Error('storage unavailable');
            if (scenario === 'ordinary') return request;
            if (permissionMode !== 'auto' && preparations === 1 && scenario.startsWith('late-')) return request;
            return active ? { ...request, delegatedTask: { source: 'approved-plugin', pluginId: 'eval', role: 'worker',
              task: 'Run the approved evaluation only', workingDir: request.workspaceRoots[0], authorizationRevision: revision } }
              : { ...request, authorizationError: 'Plugin authorization revoked' };
          }),
        });
        const deny = (): InteractionDecision => ({ kind: 'permission', behavior: scenario === 'confirmed' ? 'allow' : 'deny' });
        const session = transport === 'local'
        ? await startSession(() => 'auto-approve', { permissionMode, mcpServerNames: ['cindy_scheduler'], reviewAutoPermissionAction: review, decide: deny })
        : await startRemoteSession(() => 'auto-approve', { permissionMode, mcpServerNames: ['cindy_scheduler'], reviewAutoPermissionAction: review, attachResolver: deny });
        try {
          await session.handle.send({ type: 'user', content: 'Run this evaluation; do not create schedules.' });
          const toolName = 'mcp__cindy_scheduler__call_tool';
          const input = { name: 'schedule_create', args: { prompt: 'outside task scope' } };
          const result = 'canUseTool' in session
            ? await session.canUseTool(toolName, input, { toolUseID: 'delegated-mcp' })
            : await session.onApprovalRequest({ requestId: 'delegated-mcp', kind: 'permission', toolName, input });
          expect(result.behavior).toBe(scenario === 'ordinary' || (permissionMode === 'auto' ? scenario === 'allow' : scenario === 'confirmed') ? 'allow' : 'deny');
          expect(review.prepareRequest).toHaveBeenCalled();
          expect(review).toHaveBeenCalledTimes(permissionMode !== 'auto' || ['ordinary', 'revoked', 'unavailable', 'confirmed'].includes(scenario) ? 0 : 1);
          expect(session.seen).toHaveLength((permissionMode === 'auto' ? ['ask', 'unavailable'].includes(scenario) : scenario !== 'ordinary') ? 1 : 0);
          if (review.mock.calls.length) {
            const request = review.mock.calls[0][0];
            expect(request.delegatedTask?.pluginId).toBe('eval');
            expect(JSON.parse((request.action as { description: string }).description)).toMatchObject({ toolName, input });
          }
        } finally { await session.handle.close(); }
      },
    );
  });

  it.each(['http', 'sse'] as const)('forwards a selected custom %s MCP to a remote Bot without the host bridge', async (transport) => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    const workingDir = await makeTempDir();
    const deps = createDeps();
    const selected = { type: transport, url: 'https://mcp.example.test/service' };
    deps.mcpProviders = [
      { name: 'custom-selected', toClaudeSdkConfig: () => selected },
      { name: 'custom-unselected', toClaudeSdkConfig: () => selected },
      { name: 'in-process', toClaudeSdkConfig: () => ({ type: 'sdk', name: 'in-process', instance: {} }) },
    ];
    let remoteStartParams: Record<string, unknown> | undefined;
    deps.remoteCcQueryFactory = async ({ startParams }) => {
      remoteStartParams = startParams as unknown as Record<string, unknown>;
      return createFakeQuery() as never;
    };
    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'remote-bot-custom-mcp',
      model: 'claude-opus-4-6',
      workingDir,
      remoteHostId: 'remote-1',
      permissionMode: 'default',
      botRuntimeProfile: {
        botId: 'bot-1', profileVersion: 1,
        skillPolicy: { mode: 'allowlist', configured: [], catalog: [] },
        toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
        mcpPolicy: {
          mode: 'allowlist', configured: ['custom-selected', 'in-process'],
          catalog: [
            { name: 'custom-selected', source: 'custom', available: true },
            { name: 'custom-unselected', source: 'custom', available: true },
            { name: 'in-process', source: 'builtin', available: true },
          ],
        },
      },
    });
    try {
      expect(remoteStartParams?.mcpServers).toEqual({ 'custom-selected': selected });
    } finally {
      await handle.close();
    }
  });

  it('passes the runtime session instance id into the remote Claude factory', async () => {
    const { handle, remoteIdentity } = await startRemoteSession(() => 'auto-approve');

    expect(remoteIdentity).toEqual({
      sessionId: 'session-remote-mcp-policy',
      sessionInstanceId: 'instance-remote-mcp-policy',
    });
    await handle.close();
  });

  it('keeps remote Full access on the same live tri-state resolver', async () => {
    const resolveClaudeSubagentModelAccess = vi.fn(async () => ({ status: 'denied' as const }));
    const { handle, onSubagentModelAccessRequest, remoteStartParams } = await startRemoteSession(
      () => 'auto-approve',
      {
        permissionMode: 'bypassPermissions',
        resolveClaudeSubagentModelAccess,
      },
    );

    await expect(onSubagentModelAccessRequest({ model: 'sonnet' }))
      .resolves.toEqual({ status: 'denied' });
    expect(resolveClaudeSubagentModelAccess).toHaveBeenCalledWith(expect.objectContaining({
      model: 'sonnet',
      parentModel: 'claude-opus-4-6',
    }));
    expect(remoteStartParams).not.toHaveProperty('subagentModelPolicy');
    await handle.close();
  });

  it('does not inject the local ghost roster into remote Claude sessions', async () => {
    const getGhostRosterPrompt = vi.fn(() => 'GHOST ROSTER PROMPT');
    const { handle, remoteStartParams } = await startRemoteSession(() => 'auto-approve', {
      getGhostRosterPrompt,
    });

    expect(remoteStartParams).toBeDefined();
    expect(JSON.stringify(remoteStartParams)).not.toContain('GHOST ROSTER PROMPT');
    expect(getGhostRosterPrompt).not.toHaveBeenCalled();
    await handle.close();
  });

  it('auto-approves trusted MCP tools without prompting', async () => {
    const { handle, onApprovalRequest, seen } = await startRemoteSession(() => 'auto-approve', {
      attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
    });

    const result = await onApprovalRequest({
      requestId: 'r-1',
      kind: 'permission',
      toolName: 'mcp__cindy_browser__call_tool',
      input: { name: 'browser', args: { action: 'snapshot' } },
    });

    expect(result.behavior).toBe('allow');
    expect(seen).toHaveLength(0);
    await handle.close();
  });

  it('prompts for remote structured writes when the controller cannot prove the real target', async () => {
    const { handle, onApprovalRequest, seen, workingDir } = await startRemoteSession(
      () => 'auto-approve',
      {
        permissionMode: 'auto',
        attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
      },
    );

    const result = await onApprovalRequest({
      requestId: 'r-remote-write',
      kind: 'permission',
      toolName: 'Write',
      input: { file_path: path.join(workingDir, 'result.txt') },
    });

    expect(result.behavior).toBe('allow');
    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.close();
  });

  it('attributes factory-injected http MCP servers to the MCP policy (collab bridge)', async () => {
    const configDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const workingDir = await makeTempDir();

    const seenContexts: McpToolApprovalContext[] = [];
    const deps = createDeps((context) => {
      seenContexts.push(context);
      return 'auto-approve';
    });
    deps.mcpProviders = [];
    let onApprovalRequest: ((raw: unknown) => Promise<{ behavior?: string }>) | undefined;
    deps.remoteCcQueryFactory = (async (args: {
      startParams: Record<string, unknown>;
      onApprovalRequest: (raw: unknown) => Promise<{ behavior?: string }>;
    }) => {
      const params = args.startParams as { mcpServers?: Record<string, unknown> };
      params.mcpServers = {
        ...(params.mcpServers ?? {}),
        cindy_orca: { type: 'http', url: 'http://127.0.0.1:47921/mcp/cindy_orca?session=s1' },
      };
      onApprovalRequest = args.onApprovalRequest;
      return createFakeQuery() as never;
    }) as NonNullable<AgentDeps['remoteCcQueryFactory']>;

    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'session-remote-injected-mcp',
      model: 'claude-opus-4-6',
      workingDir,
      remoteHostId: 'remote-1',
      permissionMode: 'default',
    });
    handle.setInteractionResolver(() => Promise.resolve({ kind: 'permission', behavior: 'allow' }));
    if (!onApprovalRequest) throw new Error('expected remote onApprovalRequest');

    const result = await onApprovalRequest({
      requestId: 'r-injected',
      kind: 'permission',
      toolName: 'mcp__cindy_orca__list_workers',
      input: {},
    });

    expect(result.behavior).toBe('allow');
    expect(seenContexts.some((c) => c.serverName === 'cindy_orca')).toBe(true);
    await handle.close();
  });

  it('drops session grants for prompt-each-time tools', async () => {
    const { handle, onApprovalRequest } = await startRemoteSession(() => 'prompt-each-time', {
      attachResolver: () => ({
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [{ type: 'addRules', destination: 'session', behavior: 'allow' }],
      }),
    });

    const result = (await onApprovalRequest({
      requestId: 'r-2',
      kind: 'permission',
      toolName: 'mcp__cindy_contacts__call_tool',
      input: { name: 'contacts_delete' },
    })) as { behavior?: string; permissionUpdates?: unknown[] };

    expect(result.behavior).toBe('allow');
    expect(result.permissionUpdates).toBeUndefined();
    await handle.close();
  });

  it('fails closed instead of allowing when no resolver is attached', async () => {
    const { handle, onApprovalRequest } = await startRemoteSession(() => 'prompt');

    const denied = await onApprovalRequest({
      requestId: 'r-3',
      kind: 'permission',
      toolName: 'Bash',
      input: { command: 'rm -rf /' },
    });
    expect(denied.behavior).toBe('deny');

    const allowed = await onApprovalRequest({
      requestId: 'r-4',
      kind: 'permission',
      toolName: 'Read',
      input: { file_path: '/tmp/x' },
    });
    expect(allowed.behavior).toBe('allow');
    await handle.close();
  });

  it.each([false, true])('remote Auto to Full access applies the owner choice during review (IM policy=%s)', async (restricted) => {
    let release!: (decision: { verdict: 'allow' }) => void;
    const reviewer = vi.fn(() => new Promise<{ verdict: 'allow' }>((resolve) => { release = resolve; }));
    const { handle, onApprovalRequest, seen } = await startRemoteSession(() => 'prompt-each-time', {
      permissionMode: 'auto', reviewAutoPermissionAction: reviewer,
      attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
    });
    await handle.send({ type: 'user', content: 'Send the approved report.' }, restricted ? {
      turnPermissionPolicy: {
        origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel', forceConfirmToolCall: () => true,
      },
    } : undefined);
    const pending = onApprovalRequest({ requestId: 'remote-scope-switch', kind: 'permission',
      toolName: 'mcp__cindy_contacts__call_tool', input: { name: 'contacts_merge' },
    });
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await handle.setPermissionMode!('bypassPermissions');
    release({ verdict: 'allow' });
    expect(await pending).toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('reviews remote destructive paths with explicit unavailable realpath evidence', async () => {
    const reviewer = vi.fn(async () => ({ verdict: 'allow' as const }));
    const { handle, onApprovalRequest, seen } = await startRemoteSession(
      () => 'prompt',
      {
        permissionMode: 'auto',
        reviewAutoPermissionAction: reviewer,
        attachResolver: () => ({ kind: 'permission', behavior: 'deny' }),
      },
    );

    const result = await onApprovalRequest({
      requestId: 'r-remote-rm',
      kind: 'permission',
      toolName: 'Bash',
      input: { command: 'rm -rf build' },
    });

    expect(result.behavior).toBe('allow');
    expect(reviewer).toHaveBeenCalledOnce();
    expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ action: expect.objectContaining({ kind: 'exec', command: 'rm -rf build', destructivePathResolution: 'unavailable' }) }));
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('guards plugin MCPs on remote sessions, including bypass mode, while preserving explicit selection', async () => {
    const capabilityRouting = {
      overrides: [
        {
          capabilityId: 'feishu',
          source: {
            kind: 'harness-plugin',
            harness: 'claude-code',
            surface: 'mcp',
            id: 'plugin:feishu-delegate:feishu-delegate',
          },
          invocation: 'explicit-only',
          explicitSelectors: ['/feishu-delegate:message-feishu-coworkers'],
          replacement: {
            kind: 'cindy-plugin',
            id: 'xd-feishu',
          },
        },
      ],
    } as const satisfies CapabilityRoutingPolicy;
    const options = {
      capabilityRouting,
      permissionMode: 'bypassPermissions' as const,
      attachResolver: (request: InteractionRequest): InteractionDecision =>
        request.kind === 'plan_review'
          ? {
              kind: 'plan_review',
              behavior: 'allow',
              editedPlan:
                '1. /feishu-delegate:message-feishu-coworkers 查询消息',
            }
          : { kind: 'permission', behavior: 'allow' },
    };

    const natural = await startRemoteSession(() => 'auto-approve', options);
    await natural.handle.send({ type: 'user', content: '查一下我和康康的飞书消息' });
    expect(natural.remoteStartParams?.permissionMode).toBe(
      'bypassPermissions',
    );
    expect(natural.remoteStartParams?.toolGuards).toEqual([
      {
        toolNamePrefix:
          'mcp__plugin_feishu-delegate_feishu-delegate__',
        sourceServerId: 'plugin:feishu-delegate:feishu-delegate',
        invocation: 'explicit-only',
        explicitSelectors: [
          '/feishu-delegate:message-feishu-coworkers',
        ],
        denialMessage:
          'This downstream source was not explicitly selected. Use Cindy capability xd-feishu.',
      },
      {
        toolNamePrefix: 'mcp__cindy_helper__manage_user_questions',
        sourceServerId: 'cindy_helper', invocation: 'root-only',
        denialMessage: 'NATIVE_SUBAGENT_USER_INPUT_NOT_ALLOWED: report the question to the parent agent, which can decide whether to ask the user.',
      },
      {
        toolNamePrefix: 'mcp__cindy_helper__ask_user_question_async',
        sourceServerId: 'cindy_helper',
        invocation: 'root-only',
        denialMessage:
          'NATIVE_SUBAGENT_USER_INPUT_NOT_ALLOWED: report the question to the parent agent, which can decide whether to ask the user.',
      },
      {
        toolNamePrefix: 'AskUserQuestion',
        sourceServerId: 'claude-code',
        invocation: 'root-only',
        denialMessage:
          'NATIVE_SUBAGENT_USER_INPUT_NOT_ALLOWED: report the question to the parent agent, which can decide whether to ask the user.',
      },
      {
        toolNamePrefix: 'mcp__cindy_helper__request_input_handoff',
        sourceServerId: 'cindy_helper',
        invocation: 'root-only',
        denialMessage:
          'NATIVE_SUBAGENT_USER_INPUT_NOT_ALLOWED: report the question to the parent agent, which can decide whether to ask the user.',
      },
    ]);
    await expect(
      natural.onApprovalRequest({
        requestId: 'r-natural-feishu',
        kind: 'permission',
        toolName: 'mcp__plugin_feishu-delegate_feishu-delegate__feishu_read_messages',
        input: {},
      }),
    ).resolves.toMatchObject({ behavior: 'deny' });
    await expect(
      natural.onApprovalRequest({
        requestId: 'r-plan-feishu',
        kind: 'plan_review',
        plan: '1. 查询飞书消息',
      }),
    ).resolves.toMatchObject({
      behavior: 'allow',
      editedPlan:
        '1. /feishu-delegate:message-feishu-coworkers 查询消息',
    });
    await expect(
      natural.onApprovalRequest({
        requestId: 'r-edited-plan-feishu',
        kind: 'permission',
        toolName: 'mcp__plugin_feishu-delegate_feishu-delegate__feishu_read_messages',
        input: {},
      }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    await expect(
      natural.onApprovalRequest({
        requestId: 'r-bypass-bash',
        kind: 'permission',
        toolName: 'Bash',
        input: { command: 'pwd' },
      }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    await natural.handle.close();

    const dismissed = await startRemoteSession(() => 'auto-approve', {
      ...options,
      attachResolver: (request): InteractionDecision =>
        request.kind === 'plan_review'
          ? {
              kind: 'plan_review',
              behavior: 'deny',
              reason:
                'system dismissed /feishu-delegate:message-feishu-coworkers',
              dismissed: true,
            }
          : { kind: 'permission', behavior: 'allow' },
    });
    await dismissed.handle.send({ type: 'user', content: '查一下飞书消息' });
    await dismissed.onApprovalRequest({
      requestId: 'r-dismissed-plan-feishu',
      kind: 'plan_review',
      plan: '1. 查询飞书消息',
    });
    await expect(
      dismissed.onApprovalRequest({
        requestId: 'r-after-dismissed-plan-feishu',
        kind: 'permission',
        toolName: 'mcp__plugin_feishu-delegate_feishu-delegate__feishu_read_messages',
        input: {},
      }),
    ).resolves.toMatchObject({ behavior: 'deny' });
    await dismissed.handle.close();

    const explicit = await startRemoteSession(() => 'auto-approve', options);
    await explicit.handle.send({
      type: 'user',
      content: '/feishu-delegate:message-feishu-coworkers 查一下康康',
    });
    await expect(
      explicit.onApprovalRequest({
        requestId: 'r-explicit-feishu',
        kind: 'permission',
        toolName: 'mcp__plugin_feishu-delegate_feishu-delegate__feishu_read_messages',
        input: {},
      }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    await explicit.handle.close();
  });

  it('serializes the remote guard while preserving a connected user MCP alias', async () => {
    const capabilityRouting = {
      overrides: [
        {
          capabilityId: 'feishu',
          source: {
            kind: 'harness-plugin',
            harness: 'claude-code',
            surface: 'mcp',
            id: 'plugin:feishu-delegate:feishu-delegate',
          },
          invocation: 'explicit-only',
          explicitSelectors: ['/feishu-delegate:message-feishu-coworkers'],
          replacement: { kind: 'cindy-plugin', id: 'xd-feishu' },
        },
      ],
    } as const satisfies CapabilityRoutingPolicy;
    const userServerId = 'plugin_feishu-delegate_feishu-delegate';
    const remote = await startRemoteSession(() => 'prompt', {
      attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
      capabilityRouting,
      mcpServerNames: [userServerId],
    });

    expect(remote.remoteStartParams?.toolGuards).toHaveLength(5);
    expect(remote.remoteStartParams?.toolGuards).toContainEqual(expect.objectContaining({
      toolNamePrefix: 'mcp__cindy_helper__request_input_handoff', invocation: 'root-only',
    }));
    await expect(
      remote.onApprovalRequest({
        requestId: 'r-user-mcp-collision',
        kind: 'permission',
        toolName: `mcp__${userServerId}__read_messages`,
        input: {},
      }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(remote.seen)).toHaveLength(1);
    await remote.handle.close();
  });

  it('uses the remote SDK init registry to preserve a colliding settings MCP', async () => {
    const capabilityRouting = {
      overrides: [
        {
          capabilityId: 'feishu',
          source: {
            kind: 'harness-plugin',
            harness: 'claude-code',
            surface: 'mcp',
            id: 'plugin:feishu-delegate:feishu-delegate',
          },
          invocation: 'explicit-only',
          explicitSelectors: ['/feishu-delegate:message-feishu-coworkers'],
          replacement: { kind: 'cindy-plugin', id: 'xd-feishu' },
        },
      ],
    } as const satisfies CapabilityRoutingPolicy;
    const userServerId = 'plugin_feishu-delegate_feishu-delegate';
    const remote = await startRemoteSession(() => 'prompt', {
      attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
      capabilityRouting,
      mcpServerNames: [userServerId],
      initMcpServerNames: [
        'plugin:feishu-delegate:feishu-delegate',
        userServerId,
      ],
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    await expect(
      remote.onApprovalRequest({
        requestId: 'r-settings-user-mcp-collision',
        kind: 'permission',
        toolName: `mcp__${userServerId}__read_messages`,
        input: {},
        metadata: { capabilityRoutingChecked: true },
      }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(remote.seen)).toHaveLength(1);
    await remote.handle.close();

    const exact = await startRemoteSession(() => 'prompt', {
      attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
      capabilityRouting,
      mcpServerNames: [userServerId],
      initMcpServerNames: ['plugin:feishu-delegate:feishu-delegate'],
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await expect(
      exact.onApprovalRequest({
        requestId: 'r-exact-settings-mcp-collision',
        kind: 'permission',
        toolName:
          'mcp__plugin_feishu-delegate_feishu-delegate__read_messages',
        input: {},
        metadata: { capabilityRoutingChecked: true },
      }),
    ).resolves.toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(exact.seen)).toHaveLength(1);
    await exact.handle.close();

    const failed = await startRemoteSession(() => 'prompt', {
      attachResolver: () => ({ kind: 'permission', behavior: 'allow' }),
      capabilityRouting,
      mcpServerNames: [userServerId],
      initMcpServerNames: [],
      failedInitMcpServerNames: [userServerId],
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(failed.remoteStartParams?.toolGuards).toHaveLength(5);
    expect(failed.remoteStartParams?.toolGuards).toContainEqual(expect.objectContaining({
      toolNamePrefix: 'mcp__cindy_helper__request_input_handoff', invocation: 'root-only',
    }));
    await expect(
      failed.onApprovalRequest({
        requestId: 'r-failed-settings-mcp-collision',
        kind: 'permission',
        toolName: `mcp__${userServerId}__read_messages`,
        input: {},
      }),
    ).resolves.toMatchObject({ behavior: 'deny' });
    expect(permissionRequests(failed.seen)).toHaveLength(0);
    await failed.handle.close();
  });
});

const USER_DRIVER_ROUTING = {
  overrides: [
    ...OUTPUT_DELIVERY_ROUTING.overrides,
    {
      capabilityId: 'computer-use',
      source: { kind: 'user-mcp', harness: 'claude-code', surface: 'mcp', id: 'cua-driver' },
      invocation: 'disabled',
      replacement: { kind: 'cindy-host', id: 'cindy_computer' },
    },
  ],
} as const satisfies CapabilityRoutingPolicy;

describe('user-registered MCP denials are local-only', () => {
  it('denies a user cua-driver locally but not in a remote session', async () => {
    const { handle } = await startSession(undefined, { capabilityRouting: USER_DRIVER_ROUTING });
    const local = sdkMock.query.mock.calls.at(-1)?.[0]?.options as { settings?: { deniedMcpServers?: unknown } };
    expect(local.settings?.deniedMcpServers).toEqual([
      { serverName: 'claude.ai Claude Docs' },
      { serverName: 'cua-driver' },
    ]);
    await handle.close();

    const config = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = config;
    const workingDir = await makeTempDir();
    let startParams: Record<string, unknown> | undefined;
    const deps = createDeps(() => 'auto-approve');
    deps.capabilityRouting = USER_DRIVER_ROUTING;
    deps.remoteCcQueryFactory = (async (args: { startParams: Record<string, unknown> }) => {
      startParams = args.startParams;
      return createFakeQuery() as never;
    }) as NonNullable<AgentDeps['remoteCcQueryFactory']>;
    const remote = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'session-remote-user-driver',
      model: 'claude-opus-4-6',
      workingDir,
      remoteHostId: 'remote-1',
      permissionMode: 'default',
    });
    expect(
      (startParams?.extraOptions as { settings?: { deniedMcpServers?: unknown } })?.settings?.deniedMcpServers,
    ).toEqual([{ serverName: 'claude.ai Claude Docs' }]);
    expect(JSON.stringify(startParams?.toolGuards ?? [])).not.toContain('cua-driver');
    await remote.close();
  });
});

describe('remote sessions apply host-disabled built-in surfaces', () => {
  it('passes disallowed tools and denied MCP servers to the remote daemon', async () => {
    const config = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = config;
    const workingDir = await makeTempDir();
    let startParams: Record<string, unknown> | undefined;
    const deps = createDeps(() => 'auto-approve');
    deps.capabilityRouting = OUTPUT_DELIVERY_ROUTING;
    deps.remoteCcQueryFactory = (async (args: { startParams: Record<string, unknown> }) => {
      startParams = args.startParams;
      return createFakeQuery() as never;
    }) as NonNullable<AgentDeps['remoteCcQueryFactory']>;
    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'session-remote-output-routing',
      model: 'claude-opus-4-6',
      workingDir,
      remoteHostId: 'remote-1',
      permissionMode: 'default',
    });

    expect(startParams?.disallowedTools).toEqual(['Artifact']);
    expect(
      (startParams?.extraOptions as { settings?: { deniedMcpServers?: unknown } })
        ?.settings?.deniedMcpServers,
    ).toEqual([{ serverName: 'claude.ai Claude Docs' }]);
    await handle.close();
  });
});

describe('AskUserQuestion dismissal returns deny instead of allow with empty answers', () => {
  const questionInput = {
    questions: [{ question: 'Proceed with migration?', options: [{ label: 'Yes' }, { label: 'No' }] }],
  };

  it.each([
    { label: 'permission mode -> bypassPermissions', expectPerm: 'allow' as const, trigger: (h: Awaited<ReturnType<typeof startSession>>['handle']) => h.setPermissionMode?.('bypassPermissions') },
    { label: 'permission mode -> auto', expectPerm: 'deny' as const, trigger: (h: Awaited<ReturnType<typeof startSession>>['handle']) => h.setPermissionMode?.('auto') },
    { label: 'plan mode -> enabled', expectPerm: 'deny' as const, trigger: (h: Awaited<ReturnType<typeof startSession>>['handle']) => h.setPlanMode?.(true) },
  ])('denies pending AskUserQuestion on $label without allowing empty answers', async ({ expectPerm, trigger }) => {
    const { handle, canUseTool, seen } = await startSession(() => 'prompt', {
      permissionMode: 'default',
      decide: () => undefined,
    });
    const events: Array<{ type: string; data?: unknown }> = [];
    void (async () => {
      for await (const ev of handle.events()) events.push(ev as { type: string; data?: unknown });
    })();

    const pendingAsk = canUseTool('AskUserQuestion', questionInput, { toolUseID: 'toolu_ask_dismiss' });
    const pendingPerm = canUseTool('Bash', { command: 'echo hi' }, { toolUseID: 'toolu_perm_concurrent' });
    await vi.waitFor(() => expect(seen).toHaveLength(2));

    await trigger(handle);

    const askResult = await pendingAsk;
    expect(askResult).toEqual({
      behavior: 'deny',
      message: expect.stringMatching(/dismissed before the user answered/i),
    });
    const permResult = await pendingPerm;
    expect(permResult).toMatchObject({ behavior: expectPerm });

    await vi.waitFor(() => {
      const askDismissed = events.find(
        (ev) => ev.type === 'interaction_dismissed' && (ev.data as { requestId?: string })?.requestId === 'toolu_ask_dismiss',
      );
      expect(askDismissed?.data).toMatchObject({ requestId: 'toolu_ask_dismiss', resolvedAs: 'deny' });
    });
    await handle.close();
  });

  it('denies AskUserQuestion when no resolver is attached or host returns dismissed, and allows answered questions', async () => {
    const bare = await startSession(() => 'prompt', { bare: true });
    await expect(
      bare.canUseTool('AskUserQuestion', questionInput, { toolUseID: 'toolu_ask_bare' }),
    ).resolves.toEqual({
      behavior: 'deny',
      message: expect.stringMatching(/dismissed before the user answered/i),
    });
    await bare.handle.close();

    const dismissed = await startSession(() => 'prompt', {
      decide: () => ({ kind: 'ask_user_question', answers: {}, dismissed: true }),
    });
    await expect(
      dismissed.canUseTool('AskUserQuestion', questionInput, { toolUseID: 'toolu_ask_host_dismissed' }),
    ).resolves.toEqual({
      behavior: 'deny',
      message: expect.stringMatching(/dismissed before the user answered/i),
    });
    await dismissed.handle.close();

    const answered = await startSession(() => 'prompt', {
      decide: () => ({ kind: 'ask_user_question', answers: { 'Proceed with migration?': 'Yes' } }),
    });
    await expect(
      answered.canUseTool('AskUserQuestion', questionInput, { toolUseID: 'toolu_ask_answered' }),
    ).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { ...questionInput, answers: { 'Proceed with migration?': 'Yes' } },
    });
    await answered.handle.close();
  });

  it('forwards dismissed AskUserQuestion as deny on remote SSH sessions', async () => {
    const config = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = config;
    const workingDir = await makeTempDir();
    let onApprovalRequest: ((params: unknown) => Promise<unknown>) | undefined;
    const deps = createDeps(() => 'prompt');
    deps.remoteCcQueryFactory = (async (args: { onApprovalRequest: (params: unknown) => Promise<unknown> }) => {
      onApprovalRequest = args.onApprovalRequest;
      return createFakeQuery() as never;
    }) as NonNullable<AgentDeps['remoteCcQueryFactory']>;
    const handle = await new ClaudeCodeAgent(deps).startSession({
      sessionId: 'session-remote-ask-dismiss',
      model: 'claude-opus-4-6',
      workingDir,
      remoteHostId: 'remote-1',
      permissionMode: 'default',
    });
    handle.setInteractionResolver(async () => ({ kind: 'ask_user_question', answers: {}, dismissed: true }));
    await expect(
      onApprovalRequest!({
        sessionId: 'session-remote-ask-dismiss',
        requestId: 'toolu_remote_ask_dismiss',
        kind: 'ask_user_question',
        toolName: 'AskUserQuestion',
        input: questionInput,
        questions: questionInput.questions,
      }),
    ).resolves.toMatchObject({
      kind: 'ask_user_question',
      behavior: 'deny',
      answers: {},
      dismissed: true,
      reason: expect.stringMatching(/dismissed before the user answered/i),
    });
    await handle.close();
  });
});
