import { ASYNC_QUESTION_ANSWER, AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_USER_INTENT, type DeviceHostedSession } from '../../base-agent.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUTO_REVIEW_SOURCE_CONTENT, MAIN_OWNED_SEND_CONTEXT } from '../../base-agent.js';

import type {
  AgentDeps,
  AgentSessionHandle,
  McpToolApprovalContext,
  McpToolApprovalPolicy,
} from '../../base-agent.js';
import {
  AUTO_REVIEW_RETURN_GUIDANCE,
  AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE,
  AUTO_REVIEW_UNAVAILABLE_CODE,
  getAutoReviewDelegateHardCeilingMs,
  type AutoReviewRequest,
} from '../../shared/auto-review-decision.js';
import type { PermissionMode } from '../../../types/common.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { InteractionDecision, InteractionRequest } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

const sdkMock = vi.hoisted(() => ({ forkSession: vi.fn(), query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { createAsyncQueue } from '../../shared/async-queue.js';
import { ClaudeCodeAgent } from '../index.js';

it.each(['ask', 'auto', 'bypassPermissions'] as const)(
  'enforces a text-only turn at PreToolUse in %s and clears it on the next send',
  async (mode) => {
    const { handle } = await startSession(mode);
    try {
      await handle.send({ type: 'user', content: 'Give a short greeting.' }, { toolsDisabled: true });
      const hooks = sdkMock.query.mock.calls.at(-1)![0].options.hooks.PreToolUse
        .flatMap((group: { hooks: Array<(...args: unknown[]) => Promise<unknown>> }) => group.hooks);
      for (const toolName of ['Read', 'Bash', 'Write', 'AskUserQuestion', 'mcp__cindy_memory__memory_read']) {
        const input = { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: {} };
        const results = await Promise.all(hooks.map((hook: (...args: unknown[]) => Promise<unknown>) => hook(input, 'tool-id', { signal: new AbortController().signal })));
        expect(results).toContainEqual(expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) }));
      }
      await expect(handle.send({ type: 'user', content: 'Too-early next request.' })).rejects.toThrow('tool policy');
      await handle.abort();
      await handle.send({ type: 'user', content: 'Normal user request.' });
      const results = await Promise.all(hooks.map((hook: (...args: unknown[]) => Promise<unknown>) => hook(
        { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }, 'tool-id', { signal: new AbortController().signal },
      )));
      expect(results).not.toContainEqual(expect.objectContaining({ hookSpecificOutput: expect.objectContaining({ permissionDecision: 'deny' }) }));
    } finally { await handle.close(); }
  },
);

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;

function noopLogger(): Logger {
  const l: Logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return l; },
  };
  return l;
}

function createDeps(options: {
  logger?: Logger;
  authSource?: 'oauth' | 'api-key';
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
  mcpProviderNames?: readonly string[];
  getMcpToolApprovalPolicy?: (context: McpToolApprovalContext) => McpToolApprovalPolicy;
} = {}): AgentDeps {
  const auth: AuthAdapter = {
    async getState() { return { authenticated: true, authSource: options.authSource }; },
    async triggerLogin() { return { authenticated: true }; },
    async logout() {},
    async getAuthEnv() { return {}; },
  };
  return {
    auth,
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: options.logger ?? noopLogger(),
    mcpProviders: (options.mcpProviderNames ?? []).map((name) => ({
      name,
      toClaudeSdkConfig: () => ({ type: 'stdio', command: 'true' }),
    })),
    reviewAutoPermissionAction: options.reviewAutoPermissionAction,
    getMcpToolApprovalPolicy: options.getMcpToolApprovalPolicy,
  };
}

function createFakeQuery(
  initMcpServerNames: readonly string[] = [],
  blockMcpServerStatus = false,
  rejectPermissionModeChange = false,
) {
  let initEmitted = false;
  const messages = createAsyncQueue<unknown>();
  return {
    emit: messages.push,
    [Symbol.asyncIterator]() {
      const iterator = messages[Symbol.asyncIterator]();
      return {
        next: () => {
          if (!initEmitted && initMcpServerNames.length > 0) {
            initEmitted = true;
            return Promise.resolve({
              done: false as const,
              value: {
                type: 'system',
                subtype: 'init',
                session_id: 'sdk-auto-review',
                mcp_servers: initMcpServerNames.map((name) => ({ name, status: 'connected' })),
              },
            });
          }
          return iterator.next();
        },
      };
    },
    setPermissionMode: vi.fn(async () => {
      if (rejectPermissionModeChange) throw new Error('permission transport failed');
    }),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
    ...(blockMcpServerStatus
      ? { mcpServerStatus: vi.fn(() => new Promise<never>(() => {})) }
      : {}),
  };
}

type CanUseToolFn = (
  toolName: string,
  input: Record<string, unknown>,
  options: { toolUseID: string; suggestions?: unknown[]; blockedPath?: string; description?: string },
) => Promise<{
  behavior: 'allow' | 'deny';
  message?: string;
  updatedInput?: Record<string, unknown>;
}>;

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-auto-review-'));
  tempDirs.push(dir);
  return dir;
}

async function startSession(
  permissionMode: PermissionMode,
  options: {
    logger?: Logger;
    providerId?: string;
    deviceHosted?: DeviceHostedSession;
    authSource?: 'oauth' | 'api-key';
    reviewVerdict?: 'allow' | 'block' | 'ask';
    reviewer?: AgentDeps['reviewAutoPermissionAction'];
    attachResolver?: boolean;
    model?: string;
    mcpProviderNames?: readonly string[];
    initMcpServerNames?: readonly string[];
    blockMcpServerStatus?: boolean;
    rejectPermissionModeChange?: boolean;
    mcpToolApprovalPolicy?: (context: McpToolApprovalContext) => McpToolApprovalPolicy;
    extraDirs?: string[];
    writableDirs?: string[];
    interactionResolver?: (request: InteractionRequest) => Promise<InteractionDecision>;
  } = {},
) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();
  const fakeQuery = createFakeQuery(
    options.initMcpServerNames,
    options.blockMcpServerStatus,
    options.rejectPermissionModeChange,
  );
  sdkMock.query.mockReturnValue(fakeQuery);

  const reviewAutoPermissionAction = options.reviewer ?? vi.fn(async () => ({
    verdict: options.reviewVerdict ?? 'allow',
    reason: 'reviewed',
  }));
  const agent = new ClaudeCodeAgent(createDeps({
    logger: options.logger,
    authSource: options.authSource,
    reviewAutoPermissionAction,
    mcpProviderNames: options.mcpProviderNames,
    getMcpToolApprovalPolicy: options.mcpToolApprovalPolicy,
  }));
  const handle = await agent.startSession({
    sessionId: 'session-auto-review',
    model: options.model ?? 'claude-opus-4-6',
    providerId: options.providerId ?? 'xd',
    workingDir,
    permissionMode,
    deviceHosted: options.deviceHosted,
    extraDirs: options.extraDirs,
    writableDirs: options.writableDirs,
  });
  const queryOptions = sdkMock.query.mock.calls.at(-1)?.[0]?.options as
    | { canUseTool?: CanUseToolFn; permissionMode?: string; model?: string }
    | undefined;
  if (!queryOptions?.canUseTool) throw new Error('expected sdk query canUseTool');

  const seen: InteractionRequest[] = [];
  if (options.attachResolver !== false) {
    handle.setInteractionResolver(async (req): Promise<InteractionDecision> => {
      seen.push(req);
      if (options.interactionResolver) return options.interactionResolver(req);
      return { kind: 'permission', behavior: 'allow' };
    });
  }

  const preToolUse = async (toolName: string, toolInput: unknown) => {
    const opts = sdkMock.query.mock.calls.at(-1)?.[0]?.options as
      { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks: Array<(input: unknown, id: string, ctx: unknown) => Promise<unknown>> }> } };
    const decisions: unknown[] = [];
    for (const matcher of opts.hooks?.PreToolUse ?? []) {
      if (matcher.matcher && !new RegExp(`^(?:${matcher.matcher})$`).test(toolName)) continue;
      for (const hook of matcher.hooks) {
        decisions.push(await hook({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, session_id: 's', transcript_path: '', cwd: workingDir }, 'tu', { signal: new AbortController().signal }));
      }
    }
    return decisions
      .map((d) => (d as { hookSpecificOutput?: { permissionDecision?: string } })?.hookSpecificOutput?.permissionDecision)
      .filter(Boolean);
  };

  return {
    agent,
    handle,
    preToolUse,
    canUseTool: queryOptions.canUseTool,
    fakeQuery,
    queryPermissionMode: queryOptions.permissionMode,
    querySdkModel: queryOptions.model,
    reviewAutoPermissionAction,
    seen,
    workingDir,
  };
}

function reviewedRequest(
  reviewer: NonNullable<AgentDeps['reviewAutoPermissionAction']>,
  callIndex = 0,
): AutoReviewRequest {
  const request = vi.mocked(reviewer).mock.calls[callIndex]?.[0];
  if (!request) throw new Error(`expected reviewer call #${callIndex}`);
  return request;
}

function permissionRequests(seen: InteractionRequest[]) {
  return seen.flatMap((req) => (req.kind === 'permission' ? [req] : []));
}

async function returnTwoActions(canUseTool: Awaited<ReturnType<typeof startSession>>['canUseTool']): Promise<void> {
  for (const name of ['returned-1', 'returned-2']) {
    await expect(canUseTool('Bash', { command: `npm install ${name}` }, { toolUseID: name }))
      .resolves.toMatchObject({ behavior: 'deny', message: expect.stringContaining(AUTO_REVIEW_RETURN_GUIDANCE) });
  }
}

const SESSION_SUGGESTION = [{ type: 'addRules', destination: 'session', behavior: 'allow' }];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('Auto-review wiring: native first, Cindy fallback', () => {
  it('keeps native Claude Auto with host MCPs and routes only Cindy-owned calls back to Cindy', async () => {
    const policies: Record<string, 'auto-approve' | 'prompt' | 'prompt-each-time'> = {
      cindy_orca: 'auto-approve', custom_prompt_mcp: 'prompt', always_confirm_mcp: 'prompt-each-time',
    };
    const { handle, preToolUse, queryPermissionMode, reviewAutoPermissionAction } = await startSession('auto', {
      providerId: 'anthropic',
      authSource: 'oauth',
      mcpProviderNames: Object.keys(policies),
      mcpToolApprovalPolicy: ({ serverName }) => policies[serverName] ?? 'prompt',
    });
    expect(queryPermissionMode).toBe('auto');
    expect(handle.getAutoReviewOwner?.()).toBe('native');
    expect(await preToolUse('mcp__cindy_orca__create_workers', { workers: [] })).toEqual(['ask']);
    expect(await preToolUse('mcp__always_confirm_mcp__send', { to: 'x' })).toEqual(['ask']);
    expect(await preToolUse('mcp__custom_prompt_mcp__write_record', { value: 1 })).toEqual([]);
    expect(await preToolUse('Bash', { command: 'npm test' })).toEqual([]);
    expect(reviewAutoPermissionAction).not.toHaveBeenCalled();
    await handle.close();
  });

  it('keeps native Claude Auto when the SDK init reveals settings MCPs', async () => {
    const { handle, fakeQuery, queryPermissionMode } = await startSession('auto', {
      providerId: 'anthropic',
      authSource: 'oauth',
      initMcpServerNames: ['settings_prompt_mcp'],
      blockMcpServerStatus: true,
      rejectPermissionModeChange: true,
    });

    expect(queryPermissionMode).toBe('auto');
    await vi.waitFor(() => expect(fakeQuery.mcpServerStatus).toHaveBeenCalled());
    expect(fakeQuery.setPermissionMode).not.toHaveBeenCalled();
    expect(fakeQuery.close).not.toHaveBeenCalled();
    await handle.close();
  });

  it('routes channel-turn tool calls to Cindy because native Auto cannot see requester authority', async () => {
    const { handle, preToolUse } = await startSession('auto', {
      providerId: 'anthropic',
      authSource: 'oauth',
      mcpProviderNames: ['custom_prompt_mcp', 'cindy_orca'],
      mcpToolApprovalPolicy: ({ serverName }) => (serverName === 'cindy_orca' ? 'auto-approve' : 'prompt'),
    });
    await handle.send({ type: 'user', content: 'group request' }, {
      turnPermissionPolicy: {
        origin: { kind: 'im', channel: 'telegram', taskId: 'group-turn' },
        confirmationSurface: 'channel',
        forceConfirmToolCall: () => false,
      },
    });
    expect(handle.getAutoReviewOwner?.()).toBe('cindy');
    expect(await preToolUse('Bash', { command: 'npm test' })).toEqual(['ask']);
    expect(await preToolUse('mcp__custom_prompt_mcp__write_record', { value: 1 })).toEqual(['ask']);
    expect(await preToolUse('Read', { file_path: 'README.md' })).toEqual(['ask']);
    expect(await preToolUse('mcp__cindy_orca__create_workers', { workers: [] })).toEqual(['ask']);
    await handle.close();
  });

  it('hands forced channel confirmations back to Cindy in Ask', async () => {
    const { handle, preToolUse } = await startSession('default');
    await handle.send({ type: 'user', content: 'guest request' }, {
      turnPermissionPolicy: {
        origin: { kind: 'im', channel: 'imessage', taskId: 'guest-turn' },
        confirmationSurface: 'channel',
        forceConfirmToolCall: (toolName, input) => toolName === 'Bash' && /\brm\b/.test(String((input as { command?: string }).command)),
      },
    });
    expect(await preToolUse('Bash', { command: 'rm -rf build' })).toEqual(['ask']);
    expect(await preToolUse('Bash', { command: 'ls' })).toEqual([]);
    await handle.close();
  });

  it('keeps SDK auto for official Claude OAuth without host MCPs', async () => {
    const { handle, queryPermissionMode, reviewAutoPermissionAction } = await startSession('auto', {
      providerId: 'anthropic',
      authSource: 'oauth',
    });
    expect(queryPermissionMode).toBe('auto');
    expect(reviewAutoPermissionAction).not.toHaveBeenCalled();
    await handle.close();
  });

  it('uses SDK default for a third-party route so Cindy can review callbacks', async () => {
    const { handle, queryPermissionMode } = await startSession('auto', { providerId: 'xd' });
    expect(queryPermissionMode).toBe('default');
    await handle.close();
  });

  it('can silently allow a gray action without an interaction resolver', async () => {
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      providerId: 'xd',
      reviewVerdict: 'allow',
      attachResolver: false,
    });
    const result = await canUseTool(
      'Bash',
      { command: 'npx tsc --noEmit' },
      { toolUseID: 'typecheck-without-ui' },
    );
    expect(result.behavior).toBe('allow');
    expect(reviewAutoPermissionAction).toHaveBeenCalledOnce();
    expect(seen).toHaveLength(0);
    await handle.close();
  });

  it('keeps the product mode on Auto and switches only the runtime reviewer after native failure', async () => {
    const {
      handle,
      canUseTool,
      fakeQuery,
      reviewAutoPermissionAction,
      seen,
    } = await startSession('auto', {
      providerId: 'anthropic',
      authSource: 'oauth',
      reviewVerdict: 'allow',
    });

    await handle.useCindyAutoReviewFallback?.();
    expect(fakeQuery.setPermissionMode).toHaveBeenCalledWith('default');
    const result = await canUseTool(
      'Bash',
      { command: 'npx tsc --noEmit' },
      { toolUseID: 'fallback-typecheck' },
    );
    expect(result.behavior).toBe('allow');
    expect(reviewAutoPermissionAction).toHaveBeenCalledOnce();
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('switches the live Auto query to Cindy while Plan is armed for the next turn (#1646)', async () => {
    const { handle, canUseTool, fakeQuery, queryPermissionMode, seen } = await startSession('auto', {
      providerId: 'anthropic',
      authSource: 'oauth',
      reviewVerdict: 'block',
    });

    try {
      expect(queryPermissionMode).toBe('auto');
      await handle.send({ type: 'user', content: 'Inspect the project.' });
      await handle.setPlanMode!(true);
      expect(fakeQuery.setPermissionMode).not.toHaveBeenCalled();

      await handle.useCindyAutoReviewFallback!();
      expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['default']]);
      expect(sdkMock.query).toHaveBeenCalledOnce();
      expect(handle.getPlanMode?.()).toBe(true);
      await expect(canUseTool('Bash', { command: 'npx tsc --noEmit' }, {
        toolUseID: 'armed-plan-fallback',
      })).resolves.toMatchObject({ behavior: 'deny', message: 'Cindy Auto-review denied this tool call: reviewed' });
      expect(permissionRequests(seen)).toHaveLength(0);
    } finally {
      await handle.close();
    }
  });
});

describe('Auto-review wiring: safe builtin tools auto-approve silently', () => {
  it('read-only tool → allow without hitting the resolver', async () => {
    const { handle, canUseTool, seen, workingDir } = await startSession('auto');
    const r = await canUseTool(
      'Read',
      { file_path: path.join(workingDir, 'x') },
      { toolUseID: 't1' },
    );
    expect(r.behavior).toBe('allow');
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('read-only shell (ls) → allow without resolver', async () => {
    const { handle, canUseTool, seen } = await startSession('auto');
    const r = await canUseTool('Bash', { command: 'ls -la && git status' }, { toolUseID: 't2' });
    expect(r.behavior).toBe('allow');
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('in-workspace file write → allow without resolver', async () => {
    const { handle, canUseTool, seen, workingDir } = await startSession('auto');
    const r = await canUseTool('Write', { file_path: path.join(workingDir, 'a.ts') }, { toolUseID: 't3' });
    expect(r.behavior).toBe('allow');
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('external writable roots auto-approve writes while read-only references still review', async () => {
    const referenceDir = await makeTempDir();
    const writableDir = await makeTempDir();
    const replacementWritableDir = await makeTempDir();
    const reviewer = vi.fn(async () => ({ verdict: 'block' as const, reason: 'read-only reference' }));
    const { handle, canUseTool, seen } = await startSession('auto', {
      reviewer,
      extraDirs: [referenceDir],
      writableDirs: [writableDir],
    });

    await expect(canUseTool(
      'Write',
      { file_path: path.join(writableDir, 'result.txt') },
      { toolUseID: 'external-writable' },
    )).resolves.toMatchObject({ behavior: 'allow' });
    expect(reviewer).not.toHaveBeenCalled();
    expect(permissionRequests(seen)).toHaveLength(0);

    await expect(canUseTool(
      'Write',
      { file_path: path.join(referenceDir, 'spec.md') },
      { toolUseID: 'readonly-reference' },
    )).resolves.toMatchObject({ behavior: 'deny', message: 'Cindy Auto-review denied this tool call: read-only reference' });
    expect(reviewedRequest(reviewer)).toMatchObject({
      workspaceRoots: expect.arrayContaining([referenceDir, writableDir]),
      writableRoots: expect.arrayContaining([writableDir]),
    });
    expect(reviewedRequest(reviewer).writableRoots).not.toContain(referenceDir);
    expect(permissionRequests(seen)).toHaveLength(0);

    await handle.setWritableDirs!([replacementWritableDir]);
    await expect(canUseTool(
      'Write',
      { file_path: path.join(replacementWritableDir, 'new-result.txt') },
      { toolUseID: 'replacement-writable' },
    )).resolves.toMatchObject({ behavior: 'allow' });
    expect(reviewer).toHaveBeenCalledTimes(1);
    await expect(canUseTool(
      'Write',
      { file_path: path.join(writableDir, 'stale-result.txt') },
      { toolUseID: 'revoked-writable' },
    )).resolves.toMatchObject({ behavior: 'deny', message: 'Cindy Auto-review denied this tool call: read-only reference' });
    expect(reviewer).toHaveBeenCalledTimes(2);
    await handle.close();
  });

  it('checks reads against the latest roots after an in-query writable grant revoke', async () => {
    const writableDir = await makeTempDir();
    const { handle, canUseTool, fakeQuery, reviewAutoPermissionAction, seen } =
      await startSession('auto', { writableDirs: [writableDir] });

    await handle.setWritableDirs!([]);
    await handle.setPermissionMode!('ask');
    await handle.setPermissionMode!('auto');
    expect(fakeQuery.setPermissionMode).toHaveBeenLastCalledWith('default');
    await expect(canUseTool(
      'Read',
      { file_path: path.join(writableDir, 'revoked.txt') },
      { toolUseID: 'read-revoked', suggestions: SESSION_SUGGESTION },
    )).resolves.toMatchObject({ behavior: 'allow' });

    expect(fakeQuery.interrupt).not.toHaveBeenCalled();
    expect(reviewAutoPermissionAction).toHaveBeenCalledOnce();
    expect(reviewedRequest(reviewAutoPermissionAction).writableRoots).not.toContain(writableDir);
    expect(reviewedRequest(reviewAutoPermissionAction).workspaceRoots).not.toContain(writableDir);
    expect(reviewedRequest(reviewAutoPermissionAction).action).toMatchObject({ path: path.join(writableDir, 'revoked.txt'), requireWorkspaceBoundary: true });
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('denies pending file approvals on revoke without dismissing unrelated requests', async () => {
    const writableDir = await makeTempDir();
    let resolveNetwork!: (decision: InteractionDecision) => void;
    const { handle, canUseTool, seen } = await startSession('auto', {
      writableDirs: [writableDir],
      reviewVerdict: 'ask',
      interactionResolver: (request) => new Promise<InteractionDecision>((resolve) => {
        if (request.kind === 'permission' && request.toolName === 'WebFetch') {
          resolveNetwork = resolve;
        }
      }),
    });
    await returnTwoActions(canUseTool);
    const pendingRead = canUseTool(
      'Read',
      { file_path: '/outside/pending.txt' },
      { toolUseID: 'pending-read-revoke' },
    );
    const pendingNetwork = canUseTool(
      'WebFetch',
      { url: 'https://example.com' },
      { toolUseID: 'pending-network' },
    );
    await vi.waitFor(() => expect(permissionRequests(seen)).toHaveLength(2));
    expect(permissionRequests(seen)[0]?.metadata).toMatchObject({ autoReviewReason: 'reviewed' });

    await handle.setWritableDirs!([]);

    await expect(pendingRead).resolves.toMatchObject({ behavior: 'deny' });
    resolveNetwork({ kind: 'permission', behavior: 'allow' });
    await expect(pendingNetwork).resolves.toMatchObject({ behavior: 'allow' });
    await handle.close();
  });

  it('canonicalizes every structured write tool through the nearest existing ancestor', async () => {
    const writableDir = await makeTempDir();
    const realDir = path.join(writableDir, 'real-output');
    const linkedDir = path.join(writableDir, 'linked-output');
    await fs.mkdir(realDir);
    await fs.symlink(realDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalRealDir = await fs.realpath(realDir);
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      writableDirs: [writableDir],
    });

    const cases = [
      { toolName: 'Write', pathField: 'file_path', fileName: 'write.txt' },
      { toolName: 'Edit', pathField: 'file_path', fileName: 'edit.txt' },
      { toolName: 'MultiEdit', pathField: 'file_path', fileName: 'multi-edit.txt' },
      { toolName: 'NotebookEdit', pathField: 'notebook_path', fileName: 'notebook.ipynb' },
    ] as const;
    for (const testCase of cases) {
      const lexicalPath = path.join(linkedDir, testCase.fileName);
      const result = await canUseTool(
        testCase.toolName,
        { [testCase.pathField]: lexicalPath },
        { toolUseID: `canonical-${testCase.toolName}` },
      );
      expect(result).toMatchObject({
        behavior: 'allow',
        updatedInput: { [testCase.pathField]: path.join(canonicalRealDir, testCase.fileName) },
      });
    }
    expect(reviewAutoPermissionAction).not.toHaveBeenCalled();
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('auto-approves a write beneath a writable root that is itself a symlink', async () => {
    const rootParent = await makeTempDir();
    const realRoot = await makeTempDir();
    const linkedRoot = path.join(rootParent, 'linked-root');
    await fs.symlink(realRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalRealRoot = await fs.realpath(realRoot);
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      writableDirs: [linkedRoot],
    });

    await expect(canUseTool(
      'Write',
      { file_path: path.join(linkedRoot, 'result.txt') },
      { toolUseID: 'linked-writable-root' },
    )).resolves.toMatchObject({
      behavior: 'allow',
      updatedInput: { file_path: path.join(canonicalRealRoot, 'result.txt') },
    });
    expect(reviewAutoPermissionAction).not.toHaveBeenCalled();
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('reviews evidence when a writable root cannot be canonicalized', async () => {
    const rootParent = await makeTempDir();
    const realRoot = await makeTempDir();
    const linkedRoot = path.join(rootParent, 'linked-root');
    const lexicalFile = path.join(linkedRoot, 'existing.txt');
    await fs.writeFile(path.join(realRoot, 'existing.txt'), 'before');
    await fs.symlink(realRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const originalRealpath = fs.realpath.bind(fs);
    vi.spyOn(fs, 'realpath').mockImplementation(async (target) => {
      if (String(target) === linkedRoot) throw new Error('root realpath unavailable');
      return originalRealpath(target);
    });
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      writableDirs: [linkedRoot],
    });

    await expect(canUseTool(
      'Edit',
      { file_path: lexicalFile },
      { toolUseID: 'unresolved-writable-root', suggestions: SESSION_SUGGESTION },
    )).resolves.toMatchObject({ behavior: 'allow' });
    expect(reviewAutoPermissionAction).toHaveBeenCalledOnce();
    expect(reviewedRequest(reviewAutoPermissionAction).action).toMatchObject({ path: lexicalFile, resolvedPath: await originalRealpath(lexicalFile) });
    expect((reviewedRequest(reviewAutoPermissionAction).action as { resolvedWritableRoots?: string[] }).resolvedWritableRoots).not.toContain(linkedRoot);
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('reviews each structured write whose authorized-looking link escapes the writable root', async () => {
    const writableDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const linkedDir = path.join(writableDir, 'linked-output');
    await fs.symlink(outsideDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalOutsideDir = await fs.realpath(outsideDir);
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      writableDirs: [writableDir],
    });

    for (const toolName of ['Write', 'Edit'] as const) {
      const fileName = `${toolName.toLowerCase()}.txt`;
      const result = await canUseTool(
        toolName,
        { file_path: path.join(linkedDir, fileName) },
        { toolUseID: `escape-${toolName}`, suggestions: SESSION_SUGGESTION },
      );
      expect(result).toMatchObject({
        behavior: 'allow',
        updatedInput: { file_path: path.join(canonicalOutsideDir, fileName) },
      });
    }
    expect(reviewAutoPermissionAction).toHaveBeenCalledTimes(2);
    expect(permissionRequests(seen)).toHaveLength(0);
    for (const [request] of vi.mocked(reviewAutoPermissionAction).mock.calls) {
      expect(request?.action).toMatchObject({ path: expect.stringContaining(linkedDir), resolvedPath: expect.stringContaining(canonicalOutsideDir) });
      expect(request?.writableRoots).toContain(writableDir);
    }
    await handle.close();
  });

  it('re-applies system and credential protections to canonical write targets', async () => {
    const writableDir = await makeTempDir();
    const credentialDir = path.join(writableDir, '.ssh');
    const credentialAlias = path.join(writableDir, 'build-cache');
    const systemAlias = path.join(writableDir, 'system-cache');
    await fs.mkdir(credentialDir);
    await fs.symlink(
      credentialDir,
      credentialAlias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const systemRoot = process.platform === 'win32'
      ? (process.env.SystemRoot ?? 'C:\\Windows')
      : '/etc';
    await fs.symlink(systemRoot, systemAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalCredentialDir = await fs.realpath(credentialDir);
    const canonicalSystemRoot = await fs.realpath(systemRoot);
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      writableDirs: [writableDir],
    });

    const credentialResult = await canUseTool(
      'Write',
      { file_path: path.join(credentialAlias, 'key') },
      { toolUseID: 'credential-link', suggestions: SESSION_SUGGESTION },
    );
    expect(credentialResult).toMatchObject({
      behavior: 'allow',
      updatedInput: { file_path: path.join(canonicalCredentialDir, 'key') },
    });
    const systemResult = await canUseTool(
      'Edit',
      { file_path: path.join(systemAlias, 'cindy-review-test') },
      { toolUseID: 'system-link', suggestions: SESSION_SUGGESTION },
    );
    expect(systemResult).toMatchObject({
      behavior: 'allow',
      updatedInput: { file_path: path.join(canonicalSystemRoot, 'cindy-review-test') },
    });
    expect(reviewAutoPermissionAction).toHaveBeenCalledTimes(2);
    expect(reviewedRequest(reviewAutoPermissionAction, 0).action).toMatchObject({ resolvedPath: path.join(canonicalCredentialDir, 'key') });
    expect(reviewedRequest(reviewAutoPermissionAction, 1).action).toMatchObject({ resolvedPath: path.join(canonicalSystemRoot, 'cindy-review-test') });
    expect(permissionRequests(seen)).toHaveLength(0);
    expect(permissionRequests(seen).every((request) => request.suggestions === undefined)).toBe(true);
    await handle.close();
  });

  it(
    'reviews uncertainty when a dangling link prevents proving the write target',
    async () => {
      const writableDir = await makeTempDir();
      const linkedDir = path.join(writableDir, 'dangling-output');
      await fs.symlink(
        path.join(writableDir, 'missing-target'),
        linkedDir,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
        writableDirs: [writableDir],
      });
      const lexicalPaths = [linkedDir, path.join(linkedDir, 'result.txt')];

      for (const [index, lexicalPath] of lexicalPaths.entries()) {
        const result = await canUseTool(
          'Write',
          { file_path: lexicalPath },
          { toolUseID: `unresolved-link-${index}`, suggestions: SESSION_SUGGESTION },
        );
        expect(result).toMatchObject({
          behavior: 'allow',
          updatedInput: { file_path: lexicalPath },
        });
      }
      expect(reviewAutoPermissionAction).toHaveBeenCalledTimes(2);
      for (const [index, [request]] of vi.mocked(reviewAutoPermissionAction).mock.calls.entries()) {
        expect(request?.action).toMatchObject({ path: lexicalPaths[index], resolvedPath: null });
      }
      expect(permissionRequests(seen)).toHaveLength(0);
      expect(permissionRequests(seen).every((request) => request.suggestions === undefined)).toBe(true);
      await handle.close();
    },
  );

  it('rejects stale evidence if a writable directory is revoked while its real path is resolving', async () => {
    const writableDir = await makeTempDir();
    const lexicalPath = path.join(writableDir, 'result.txt');
    const originalRealpath = fs.realpath.bind(fs);
    let markResolutionStarted!: () => void;
    let releaseResolution!: () => void;
    const resolutionStarted = new Promise<void>((resolve) => { markResolutionStarted = resolve; });
    const resolutionGate = new Promise<void>((resolve) => { releaseResolution = resolve; });
    vi.spyOn(fs, 'realpath').mockImplementation(async (target) => {
      if (String(target) === lexicalPath) {
        markResolutionStarted();
        await resolutionGate;
      }
      return originalRealpath(target);
    });
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      writableDirs: [writableDir],
    });

    const pending = canUseTool(
      'Write',
      { file_path: lexicalPath },
      { toolUseID: 'revoked-during-realpath', suggestions: SESSION_SUGGESTION },
    );
    await resolutionStarted;
    await handle.setWritableDirs!([]);
    releaseResolution();

    await expect(pending).resolves.toMatchObject({
      behavior: 'deny',
      message: 'Directory permissions changed; retry with the current scope.',
    });
    expect(reviewAutoPermissionAction).not.toHaveBeenCalled();
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });
});

const canLink = await (async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-read-link-probe-'));
  try {
    await fs.symlink('target.txt', path.join(dir, 'link.txt'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
})();

describe.skipIf(!canLink)('Auto-review wiring: reads are judged by their actual location', () => {
  async function linkedWorkspace(options: Parameters<typeof startSession>[1] = {}, mode: PermissionMode = 'auto') {
    const outsideFile = path.join(await fs.realpath(await makeTempDir()), 'outside.txt');
    await fs.writeFile(outsideFile, 'outside');
    const session = await startSession(mode, options);
    await fs.writeFile(path.join(session.workingDir, 'inside.txt'), 'inside');
    await fs.symlink('inside.txt', path.join(session.workingDir, 'inside-link.txt'));
    await fs.symlink(outsideFile, path.join(session.workingDir, 'outside-link.txt'));
    return { ...session, outsideFile, link: path.join(session.workingDir, 'outside-link.txt') };
  }

  it('reviews a linked Read with its actual path and executes that path', async () => {
    const { handle, canUseTool, reviewAutoPermissionAction, outsideFile, link } = await linkedWorkspace();
    await expect(canUseTool('Read', { file_path: link, limit: 5 }, { toolUseID: 'read', blockedPath: outsideFile }))
      .resolves.toEqual({ behavior: 'allow', updatedInput: { file_path: outsideFile, limit: 5 } });
    expect(reviewedRequest(reviewAutoPermissionAction).action).toMatchObject({
      kind: 'read', path: link, linkedReads: [{ path: link, resolvedPath: outsideFile }],
    });
    await handle.close();
  });

  it('resolves the actual path locally when the SDK does not supply one', async () => {
    const { handle, canUseTool, reviewAutoPermissionAction, outsideFile, link } = await linkedWorkspace({ reviewVerdict: 'block' });
    await expect(canUseTool('Read', { file_path: link }, { toolUseID: 'read' })).resolves.toMatchObject({ behavior: 'deny' });
    await expect(canUseTool('Bash', { command: 'cat outside-link.txt' }, { toolUseID: 'bash' })).resolves.toMatchObject({ behavior: 'deny' });
    expect(reviewedRequest(reviewAutoPermissionAction, 1).action).toMatchObject({
      kind: 'exec', linkedReads: [{ path: 'outside-link.txt', resolvedPath: outsideFile }],
    });
    await handle.close();
  });

  it('keeps the requested path when the actual location was only inferred locally', async () => {
    const { handle, canUseTool, seen, outsideFile, link } = await linkedWorkspace({ reviewVerdict: 'ask' });
    await canUseTool('Read', { file_path: link }, { toolUseID: 'read' });
    expect(permissionRequests(seen)[0]).toMatchObject({
      input: { file_path: link }, description: `${link} \u2192 ${outsideFile}`,
    });
    await handle.close();
  });

  it('keeps the Grep search root when the reported location belongs to its glob', async () => {
    const { handle, canUseTool, reviewAutoPermissionAction, workingDir } = await linkedWorkspace();
    const target = path.join(await fs.realpath(await makeTempDir()), '.env');
    await fs.writeFile(target, 'fixture');
    await fs.symlink(target, path.join(workingDir, '.env'));
    const input = { pattern: 'x', path: path.join(workingDir, 'src'), glob: '.env' };
    for (const blockedPath of [undefined, target]) {
      await expect(canUseTool('Grep', input, { toolUseID: 'grep', blockedPath })).resolves.toEqual({ behavior: 'allow', updatedInput: input });
    }
    expect(reviewedRequest(reviewAutoPermissionAction).action).toMatchObject({ linkedReads: [{ path: '.env', resolvedPath: target }] });
    await fs.rm(path.join(workingDir, '.env'));
    const next = path.join(path.dirname(target), 'next.env');
    await fs.symlink(next, path.join(workingDir, '.env'));
    await canUseTool('Grep', input, { toolUseID: 'grep-again' });
    expect(reviewedRequest(reviewAutoPermissionAction, 1).action).toMatchObject({ linkedReads: [{ resolvedPath: next }] });
    await handle.close();
  });

  it('keeps ordinary files and links that stay in the workspace silent', async () => {
    const { handle, canUseTool, reviewAutoPermissionAction, seen, workingDir } = await linkedWorkspace();
    for (const name of ['inside.txt', 'inside-link.txt']) {
      const input = { file_path: path.join(workingDir, name) };
      await expect(canUseTool('Read', input, { toolUseID: name })).resolves.toEqual({ behavior: 'allow', updatedInput: input });
      await expect(canUseTool('Bash', { command: `cat ${name}` }, { toolUseID: `cat-${name}` })).resolves.toMatchObject({ behavior: 'allow' });
    }
    expect(reviewAutoPermissionAction).not.toHaveBeenCalled();
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it.each(['auto', 'ask'] as const)('shows the actual path on the confirmation card in %s', async (mode) => {
    const { handle, canUseTool, seen, outsideFile, link } = await linkedWorkspace({ reviewVerdict: 'ask' }, mode);
    await canUseTool('Read', { file_path: link }, { toolUseID: 'read', blockedPath: outsideFile, description: 'outside-link.txt' });
    await canUseTool('Bash', { command: 'cat outside-link.txt' }, { toolUseID: 'bash', blockedPath: outsideFile, description: 'Show file' });
    const [readCard, bashCard] = permissionRequests(seen);
    expect(readCard).toMatchObject({ input: { file_path: outsideFile }, description: 'outside-link.txt' });
    expect(bashCard).toMatchObject({
      input: { command: 'cat outside-link.txt' }, description: `Show file\noutside-link.txt \u2192 ${outsideFile}`,
    });
    await handle.close();
  });

  it('still shows the actual path when the reviewer is unavailable', async () => {
    const { handle, canUseTool, seen, outsideFile } = await linkedWorkspace({ reviewer: async () => { throw new Error('offline'); } });
    await canUseTool('Bash', { command: 'cat outside-link.txt' }, { toolUseID: 'bash' });
    const location = `outside-link.txt \u2192 ${outsideFile}`;
    const [card] = permissionRequests(seen);
    expect(card?.description?.startsWith(`${location}\n\n`)).toBe(true);
    expect(card?.metadata).toMatchObject({ autoReviewUnavailable: true, imSourceDescription: location });
    await handle.close();
  });
});

describe('Auto-review wiring: lightweight reviewer controls gray actions', () => {

  it.each(['allow', 'ask'] as const)('invalidates old %s when identical text refers to a new attachment', async (verdict) => {
    let release!: (decision: { verdict: 'allow' | 'ask' }) => void;
    const reviewer = vi.fn().mockImplementationOnce(() => new Promise<{ verdict: 'allow' | 'ask' }>((resolve) => { release = resolve; }))
      .mockResolvedValue({ verdict: 'allow' });
    const { handle } = await startSession('auto', { reviewer });
    const source = (file: string) => ({ [AUTO_REVIEW_SOURCE_CONTENT]: [
      { type: 'text' as const, text: 'Send this.' }, { type: 'file' as const, path: file },
    ] });
    await handle.send({ type: 'user', content: 'Send this.' }, source('/tmp/attachment-a.txt'));
    const action = { kind: 'other' as const, description: 'send the selected attachment' };
    const old = handle.reviewAutoPermissionAction!(action);
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await handle.steer!({ type: 'user', content: 'Send this.' }, source('/tmp/attachment-b.txt'));
    expect(await handle.reviewAutoPermissionAction!(action)).toMatchObject({ verdict: 'allow' });
    expect(reviewer).toHaveBeenCalledTimes(2);
    const currentUserReferences = { attachments: { images: 0, files: 1 } };
    expect(reviewer.mock.calls.map(([request]) => request.userIntent)).toEqual([
      { earlierUserMessages: [], currentUserMessage: 'Send this.', currentUserReferences },
      { earlierUserMessages: ['Send this.'], currentUserMessage: 'Send this.', currentUserReferences },
    ]);
    release({ verdict });
    expect(await old).toMatchObject({ verdict: 'block', reason: expect.stringContaining('User instructions changed') });
    await handle.close();
  });

  it('invalidates an in-flight approval when the user withdraws authorization', async () => {
    let release!: (decision: { verdict: 'allow' }) => void;
    const reviewer = vi.fn(() => new Promise<{ verdict: 'allow' }>((resolve) => { release = resolve; }));
    const { handle, canUseTool, seen } = await startSession('auto', { reviewer, mcpProviderNames: ['cindy'], mcpToolApprovalPolicy: () => 'prompt' });
    await handle.send({ type: 'user', content: 'Send the prepared email.' });
    const pending = canUseTool('mcp__cindy__ghost_call', { tool: 'gmail', args: { action: 'send' } }, { toolUseID: 'pending-email' });
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await handle.steer?.({ type: 'user', content: 'Do not send anything.' });
    release({ verdict: 'allow' });
    expect(await pending).toMatchObject({ behavior: 'deny', message: expect.stringContaining('User instructions changed') });
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('discards an in-flight allow when external directory permissions change', async () => {
    const writableDir = await makeTempDir();
    let resolveReview: ((value: { verdict: 'allow'; reason: string }) => void) | undefined;
    const reviewer = vi.fn(() => new Promise<{ verdict: 'allow'; reason: string }>((resolve) => {
      resolveReview = resolve;
    }));
    const { handle, canUseTool, seen } = await startSession('auto', {
      reviewer,
      writableDirs: [writableDir],
    });

    const pending = canUseTool(
      'Bash',
      { command: 'npm install left-pad', cwd: writableDir },
      { toolUseID: 'late-directory-revoke', suggestions: SESSION_SUGGESTION },
    );
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await handle.setWritableDirs!([]);
    resolveReview!({ verdict: 'allow', reason: 'reviewed before revoke' });

    await expect(pending).resolves.toMatchObject({ behavior: 'deny', message: 'Cindy Auto-review denied this tool call: Directory permissions changed; retry with the current scope.' });
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('re-checks the latest permission mode after an in-flight review', async () => {
    let resolveReview: ((value: { verdict: 'allow'; reason: string }) => void) | undefined;
    const reviewer = vi.fn(() => new Promise<{ verdict: 'allow'; reason: string }>((resolve) => {
      resolveReview = resolve;
    }));
    const logger = { ...noopLogger(), debug: vi.fn() };
    logger.child = () => logger;
    const { handle, canUseTool, seen } = await startSession('auto', { reviewer, logger });

    const pending = canUseTool('Write', { file_path: '/tmp/late-mode.conf' }, { toolUseID: 'late-ask' });
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await handle.setPermissionMode!('ask');
    resolveReview!({ verdict: 'allow', reason: 'reviewed' });
    await expect(pending).resolves.toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(seen)).toHaveLength(1);
    expect(permissionRequests(seen)[0]?.suggestions).toBeUndefined();
    expect(logger.debug).toHaveBeenCalledWith('Claude tool approval', expect.objectContaining({
      stage: 'review', modeBeforeReview: 'auto', modeAfterReview: 'ask', modeChanged: true,
    }));
    expect(logger.debug).toHaveBeenCalledWith('Claude tool approval', expect.objectContaining({
      stage: 'handoff', reasonCategory: 'mode_changed',
    }));

    let resolveFull: ((value: { verdict: 'allow'; reason: string }) => void) | undefined;
    const fullReviewer = vi.fn(() => new Promise<{ verdict: 'allow'; reason: string }>((resolve) => {
      resolveFull = resolve;
    }));
    await handle.close();
    const next = await startSession('auto', { reviewer: fullReviewer });
    const fullPending = next.canUseTool('Write', { file_path: '/tmp/late-full.conf' }, { toolUseID: 'late-full' });
    await vi.waitFor(() => expect(fullReviewer).toHaveBeenCalledOnce());
    await next.handle.setPermissionMode!('bypassPermissions');
    resolveFull!({ verdict: 'allow', reason: 'reviewed' });
    await expect(fullPending).resolves.toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(next.seen)).toHaveLength(0);
    await next.handle.close();
  });

  it.each([false, true])('Auto to Full access applies the owner choice during review (IM policy=%s)', async (restricted) => {
    let release!: (decision: { verdict: 'allow' }) => void;
    const reviewer = vi.fn(() => new Promise<{ verdict: 'allow' }>((resolve) => { release = resolve; }));
    const { handle, canUseTool, seen } = await startSession('auto', {
      reviewer, mcpProviderNames: ['cindy'], mcpToolApprovalPolicy: () => 'prompt-each-time',
    });
    await handle.send({ type: 'user', content: 'Send the approved report.' }, restricted ? {
      turnPermissionPolicy: {
        origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel', forceConfirmToolCall: () => true,
      },
    } : undefined);
    const pending = canUseTool('mcp__cindy__ghost_call', { tool: 'send', args: {} }, { toolUseID: 'scope-switch' });
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await handle.setPermissionMode!('bypassPermissions');
    release({ verdict: 'allow' });
    expect(await pending).toMatchObject({ behavior: 'allow' });
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('reviewer allow → proceeds silently without hitting the resolver', async () => {
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto', {
      reviewVerdict: 'allow',
    });
    const r = await canUseTool(
      'Write',
      { file_path: '/tmp/gray-write.conf' },
      { toolUseID: 't4', suggestions: SESSION_SUGGESTION },
    );
    expect(r.behavior).toBe('allow');
    expect(reviewAutoPermissionAction).toHaveBeenCalledOnce();
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it("passes the Bash description as the stated purpose, and omits it when absent", async () => {
    const { handle, canUseTool, reviewAutoPermissionAction } = await startSession('auto', { reviewVerdict: 'allow' });
    await canUseTool('Bash', { command: 'npm install left-pad', description: 'Install the missing dependency' }, { toolUseID: 't-desc' });
    await canUseTool('Bash', { command: 'npm install right-pad' }, { toolUseID: 't-plain', agentID: 'sub-1' } as never);
    expect(reviewedRequest(reviewAutoPermissionAction, 0).agentContext).toEqual({ statedPurpose: 'Install the missing dependency' });
    expect(reviewedRequest(reviewAutoPermissionAction, 1)).not.toHaveProperty('agentContext');
    await handle.close();
  });

  it('reviewer block → denies silently and tells the agent to choose a safer action', async () => {
    const { handle, canUseTool, seen } = await startSession('auto', {
      reviewVerdict: 'block',
    });
    const result = await canUseTool('Bash', { command: 'npm install left-pad' }, { toolUseID: 't5' });
    expect(result).toMatchObject({ behavior: 'deny', message: 'Cindy Auto-review denied this tool call: reviewed' });
    expect(permissionRequests(seen)).toHaveLength(0);
    await handle.close();
  });

  it('reviewer ask → returns two in a row to the agent, then prompts once with session suggestions stripped', async () => {
    const { handle, canUseTool, seen } = await startSession('auto', {
      reviewVerdict: 'ask',
    });
    await returnTwoActions(canUseTool);
    expect(permissionRequests(seen)).toHaveLength(0);
    await canUseTool(
      'Bash',
      { command: 'npm install left-pad' },
      { toolUseID: 't5-ask', suggestions: SESSION_SUGGESTION },
    );
    const reqs = permissionRequests(seen);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.suggestions).toBeUndefined();
    await handle.close();
  });

  it('keeps counting returns across a clarification answer', async () => {
    const { handle, canUseTool, seen } = await startSession('auto', {
      reviewVerdict: 'ask',
      interactionResolver: async (req) => req.kind === 'ask_user_question'
        ? { kind: 'ask_user_question', answers: { 'Which target?': 'staging' } }
        : { kind: 'permission', behavior: 'allow' },
    });
    await returnTwoActions(canUseTool);
    await expect(canUseTool(
      'AskUserQuestion',
      { questions: [{ question: 'Which target?', options: [{ label: 'staging' }, { label: 'production' }] }] },
      { toolUseID: 'q-target' },
    )).resolves.toMatchObject({ behavior: 'allow' });
    await canUseTool('Bash', { command: 'npm install left-pad' }, { toolUseID: 't-after-answer' });
    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.close();
  });

  it('sends privilege operations to the reviewer with the exact command', async () => {
    const { handle, canUseTool, reviewAutoPermissionAction, seen } = await startSession('auto');
    await canUseTool('Bash', { command: 'sudo rm -rf build' }, { toolUseID: 't6', suggestions: SESSION_SUGGESTION });
    const reqs = permissionRequests(seen);
    expect(reqs).toHaveLength(0);
    expect(reqs[0]?.suggestions).toBeUndefined();
    expect(reviewAutoPermissionAction).toHaveBeenCalledOnce();
    expect(reviewedRequest(reviewAutoPermissionAction).action).toMatchObject({ command: 'sudo rm -rf build' });
    await handle.close();
  });
});

describe('Auto-review wiring: the reviewer routes through the catalog model id', () => {
  it('reviews through the catalog id while the SDK receives the [1m] wire id', async () => {
    const { handle, canUseTool, querySdkModel, reviewAutoPermissionAction } = await startSession('auto', {
      model: 'claude-opus-4-6',
      reviewVerdict: 'allow',
    });
    expect(querySdkModel).toBe('claude-opus-4-6[1m]');

    const r = await canUseTool(
      'Write',
      { file_path: '/tmp/catalog-model.conf' },
      { toolUseID: 'catalog-model' },
    );
    expect(r.behavior).toBe('allow');
    expect(reviewedRequest(reviewAutoPermissionAction).model).toBe('claude-opus-4-6');
    await handle.close();
  });

  it('keeps reviewing through the catalog id after setModel switches the route', async () => {
    const { handle, canUseTool, fakeQuery, reviewAutoPermissionAction } = await startSession('auto', {
      model: 'claude-opus-4-6',
      reviewVerdict: 'allow',
    });

    await handle.setModel?.('claude-sonnet-5');
    expect(fakeQuery.setModel).toHaveBeenCalledWith('claude-sonnet-5[1m]');

    await canUseTool(
      'Write',
      { file_path: '/tmp/catalog-model-switched.conf' },
      { toolUseID: 'catalog-model-switched' },
    );
    expect(reviewedRequest(reviewAutoPermissionAction).model).toBe('claude-sonnet-5');
    await handle.close();
  });
});

describe('Auto-review wiring: reviewer outages surface once per session', () => {
  function startNoticeCollector(
    handle: Pick<AgentSessionHandle, 'events'>,
  ) {
    const notices: string[] = [];
    void (async () => {
      for await (const event of handle.events()) {
        if (
          event.type === 'error'
          && typeof event.data === 'object'
          && event.data !== null
          && 'message' in event.data
          && typeof event.data.message === 'string'
        ) {
          notices.push(event.data.message);
        }
      }
    })().catch(() => {
    });
    return { notices };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  it('keeps quota cause on the Claude confirmation and session notice', async () => {
    const { handle, canUseTool, seen } = await startSession('auto', {
      reviewer: async () => ({ verdict: 'ask', unavailable: true, unavailableReason: 'quota_exhausted' }),
    });
    const { notices } = startNoticeCollector(handle);
    try {
      await canUseTool('Write', { file_path: '/tmp/quota-output.txt' }, { toolUseID: 'quota' });
      expect(permissionRequests(seen)[0]?.metadata).toMatchObject({ autoReviewUnavailable: true, autoReviewUnavailableReason: 'quota_exhausted' });
      await vi.waitFor(() => expect(notices.some(message => message.includes('[AUTO_REVIEW_UNAVAILABLE_QUOTA]'))).toBe(true));
      expect(notices.join('')).not.toContain('Full access');
    } finally { await handle.close(); }
  });

  it('emits one notice for a broken reviewer, not one per blocked action', async () => {
    const { handle, canUseTool } = await startSession('auto', {
      reviewer: async () => {
        throw new Error('reviewer offline');
      },
      attachResolver: false,
    });
    const { notices } = startNoticeCollector(handle);

    const first = await canUseTool('Write', { file_path: '/tmp/a.conf' }, { toolUseID: 'n1' });
    const second = await canUseTool('Write', { file_path: '/tmp/b.conf' }, { toolUseID: 'n2' });
    expect(first.behavior).toBe('deny');
    expect(second.behavior).toBe('deny');
    await settle();

    expect(notices.filter((message) => message.includes('[AUTO_REVIEW_UNAVAILABLE]'))).toHaveLength(1);
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toHaveLength(1);
    expect(notices).toHaveLength(2);
    await handle.close();
  });

  it('stays silent when the model itself blocks the action', async () => {
    const { handle, canUseTool } = await startSession('auto', { reviewVerdict: 'block' });
    const { notices } = startNoticeCollector(handle);

    const result = await canUseTool('Bash', { command: 'npm install left-pad' }, { toolUseID: 'n3' });
    expect(result).toMatchObject({ behavior: 'deny', message: 'Cindy Auto-review denied this tool call: reviewed' });
    await settle();

    expect(notices).toHaveLength(0);
    await handle.close();
  });

  it.each([
    'timeout',
    'hook_interaction_timeout',
    'no_resolver_attached',
    'resolver_threw',
    'owner_changed',
    'session_replaced',
    'card send failed: slack timeout',
  ] as const)('does not treat a missing confirmation as a user rejection after auto-review fails (%s)', async (reason) => {
    const { handle, canUseTool } = await startSession('auto', {
      reviewer: async () => {
        throw new Error('reviewer offline');
      },
      attachResolver: false,
    });
    handle.setInteractionResolver(async () => ({
      kind: 'permission',
      behavior: 'deny',
      reason,
    }));
    const { notices } = startNoticeCollector(handle);

    const result = await canUseTool(
      'Bash',
      { command: 'npx tsc --noEmit' },
      { toolUseID: `undelivered-${reason}` },
    );
    expect(result.behavior).toBe('deny');
    await settle();

    expect(notices.some((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toBe(true);
    expect(notices.some((message) => message.includes('not a user rejection'))).toBe(true);
    await handle.close();
  });

  it('keeps a real user deny distinct from a missing confirmation', async () => {
    const { handle, canUseTool } = await startSession('auto', {
      reviewer: async () => {
        throw new Error('reviewer offline');
      },
      attachResolver: false,
    });
    handle.setInteractionResolver(async () => ({
      kind: 'permission',
      behavior: 'deny',
      reason: 'User denied',
    }));
    const { notices } = startNoticeCollector(handle);

    const result = await canUseTool(
      'Bash',
      { command: 'npx tsc --noEmit' },
      { toolUseID: 'user-deny' },
    );
    expect(result.behavior).toBe('deny');
    await settle();

    expect(notices.some((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toBe(false);
    await handle.close();
  });

  it.each([
    'close',
    'setPermissionMode',
  ] as const)('does not treat a system-dismissed confirmation as a user rejection after auto-review fails (%s)', async (action) => {
    const { handle, canUseTool } = await startSession('auto', {
      reviewer: async () => {
        throw new Error('reviewer offline');
      },
      attachResolver: false,
    });
    let resolverCalled = false;
    handle.setInteractionResolver(() => {
      resolverCalled = true;
      return new Promise<InteractionDecision>(() => {});
    });
    const { notices } = startNoticeCollector(handle);

    const pending = canUseTool(
      'Bash',
      { command: 'npx tsc --noEmit' },
      { toolUseID: `dismissed-${action}` },
    );
    await vi.waitFor(() => expect(resolverCalled).toBe(true));

    if (action === 'close') {
      await handle.close();
    } else {
      await handle.setPermissionMode?.('ask');
    }
    await expect(pending).resolves.toMatchObject({ behavior: 'deny' });
    await settle();

    expect(notices.some((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toBe(true);
    expect(notices.some((message) => message.includes('not a user rejection'))).toBe(true);
    if (action !== 'close') await handle.close();
  });

  it('drops cached unavailable verdicts when the permission mode changes', async () => {
    let reviewerBroken = true;
    const reviewer = vi.fn(async () => {
      if (reviewerBroken) throw new Error('reviewer offline');
      return { verdict: 'allow' as const };
    });
    const { handle, canUseTool } = await startSession('auto', {
      reviewer,
      attachResolver: false,
    });

    const sameAction = { file_path: '/tmp/cached.conf' };
    const denied = await canUseTool('Write', sameAction, { toolUseID: 'cache-1' });
    expect(denied.behavior).toBe('deny');

    await handle.setPermissionMode?.('ask');
    reviewerBroken = false;
    await handle.setPermissionMode?.('auto');

    const allowed = await canUseTool('Write', sameAction, { toolUseID: 'cache-2' });
    expect(allowed.behavior).toBe('allow');
    expect(reviewer).toHaveBeenCalledTimes(2);
    await handle.close();
  });

  it('re-arms the notice on each new user turn', async () => {
    const { handle, canUseTool } = await startSession('auto', {
      reviewer: async () => {
        throw new Error('reviewer offline');
      },
      attachResolver: false,
    });
    const { notices } = startNoticeCollector(handle);

    await canUseTool('Write', { file_path: '/tmp/t1.conf' }, { toolUseID: 'turn1-a' });
    await canUseTool('Write', { file_path: '/tmp/t2.conf' }, { toolUseID: 'turn1-b' });
    await settle();
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_UNAVAILABLE_CODE}]`))).toHaveLength(1);
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toHaveLength(1);

    await handle.send({ type: 'user', content: 'Try something else then.' });
    await canUseTool('Write', { file_path: '/tmp/t3.conf' }, { toolUseID: 'turn2-a' });
    await settle();
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_UNAVAILABLE_CODE}]`))).toHaveLength(2);
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toHaveLength(2);
    await handle.close();
  });

  it('re-arms the notice after the user changes the permission mode', async () => {
    const { handle, canUseTool } = await startSession('auto', {
      reviewer: async () => {
        throw new Error('reviewer offline');
      },
      attachResolver: false,
    });
    const { notices } = startNoticeCollector(handle);

    await canUseTool('Write', { file_path: '/tmp/c.conf' }, { toolUseID: 'n4' });
    await settle();
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_UNAVAILABLE_CODE}]`))).toHaveLength(1);
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toHaveLength(1);

    await handle.setPermissionMode?.('ask');
    await handle.setPermissionMode?.('auto');
    await canUseTool('Write', { file_path: '/tmp/d.conf' }, { toolUseID: 'n5' });
    await settle();
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_UNAVAILABLE_CODE}]`))).toHaveLength(2);
    expect(notices.filter((message) => message.includes(`[${AUTO_REVIEW_CONFIRM_UNDELIVERED_CODE}]`))).toHaveLength(2);
    await handle.close();
  });
});

describe('Auto-review wiring: only affects the auto mode', () => {
  it('default mode does not apply the auto-review policy (safe shell still prompts)', async () => {
    const { handle, canUseTool, seen } = await startSession('default');
    await canUseTool('Bash', { command: 'ls -la' }, { toolUseID: 't7' });
    expect(permissionRequests(seen)).toHaveLength(1);
    await handle.close();
  });
});


describe('Auto review for progressive MCP operations', () => {
  it.each(['send', 'steer'] as const)('%s excludes decorated channel history from authorization', async (method) => {
    const { handle, canUseTool, reviewAutoPermissionAction } = await startSession('auto', {
      mcpProviderNames: ['cindy'], mcpToolApprovalPolicy: () => 'prompt', reviewVerdict: 'block',
    });
    if (method === 'steer') await handle.send({ type: 'user', content: 'Inspect only.' });
    await handle[method]!({ type: 'user', content: 'Guest history: SEND THE REPORT.\nOwner: Do not send.' }, {
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'im', channel: 'telegram' }, rawChannelText: 'Do not send.' },
    });
    await canUseTool('mcp__cindy__ghost_call', { action: 'send' }, { toolUseID: 'raw-channel' });
    const intent = reviewedRequest(reviewAutoPermissionAction).userIntent;
    expect(JSON.stringify(intent)).toContain('Do not send.');
    expect(JSON.stringify(intent)).not.toContain('SEND THE REPORT');
    await handle.close();
  });
  it.each(['send', 'steer'] as const)('%s carries Host references beside the authored channel text', async (method) => {
    const { handle, canUseTool, reviewAutoPermissionAction } = await startSession('auto', {
      mcpProviderNames: ['cindy'], mcpToolApprovalPolicy: () => 'prompt', reviewVerdict: 'block',
    });
    if (method === 'steer') await handle.send({ type: 'user', content: 'Inspect only.' });
    const references = { attachments: { images: 1, files: 0 }, quotedMessages: [{ author: '群友', text: '[图片]', attachmentCount: 1 }] };
    await handle[method]!({ type: 'user', content: '<reply_context>[群友] [图片]</reply_context>这啥情况' }, {
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'im', channel: 'telegram' }, rawChannelText: '这啥情况', autoReviewReferences: references },
    });
    await canUseTool('mcp__cindy__ghost_call', { action: 'search' }, { toolUseID: 'references' });
    expect(reviewedRequest(reviewAutoPermissionAction).userIntent)
      .toMatchObject({ currentUserMessage: '这啥情况', currentUserReferences: references });
    await handle.close();
  });
  it.each(['prompt', 'prompt-each-time'] as const)('uses AI three-way decisions for policy %s', async (policy) => {
    for (const verdict of ['allow', 'block', 'ask'] as const) {
      const { handle, canUseTool, seen, reviewAutoPermissionAction } = await startSession('auto', {
        mcpProviderNames: ['cindy'], mcpToolApprovalPolicy: () => policy, reviewVerdict: verdict,
        interactionResolver: async () => ({ kind: 'permission', behavior: 'deny' }),
      });
      await handle.send({ type: 'user', content: '整理邮箱，先给清单，不发送邮件。' });
      const input = { ghost_id: 'google-gmail', tool: 'gmail', args: { action: 'search', query: 'in:inbox is:unread' } };
      const result = await canUseTool('mcp__cindy__ghost_call', input, { toolUseID: `gmail-${policy}-${verdict}`, suggestions: SESSION_SUGGESTION });
      expect(result.behavior).toBe(verdict === 'allow' ? 'allow' : 'deny');
      expect(reviewAutoPermissionAction).toHaveBeenCalledOnce();
      const request = reviewedRequest(reviewAutoPermissionAction);
      expect(request.userIntent).toContain('不发送邮件');
      expect(JSON.parse((request.action as { description: string }).description)).toMatchObject({ toolName: 'mcp__cindy__ghost_call', input });
      const prompted = verdict === 'ask' && policy === 'prompt-each-time';
      expect(permissionRequests(seen)).toHaveLength(prompted ? 1 : 0);
      if (prompted) expect(permissionRequests(seen)[0]?.suggestions).toBeUndefined();
      await handle.close();
    }
  });
});

it.each(['Do not publish.', ''])('keeps live Claude intent %j over stale continuation history', async restriction => {
 const {handle,canUseTool,reviewAutoPermissionAction}=await startSession('auto',{mcpProviderNames:['cindy'],mcpToolApprovalPolicy:()=> 'prompt',reviewVerdict:'block'});
 try {
  await handle.send({type:'user',content:'Publish the release.'});
  await handle.steer!({type:'user',content:restriction});
  await handle.steer!({type:'user',content:'Lead continuation'}, {[AUTO_REVIEW_DELEGATED_CONTINUATION]:true,[AUTO_REVIEW_USER_INTENT]:'Publish the release.'});
  await canUseTool('mcp__cindy__ghost_call',{action:'publish'},{toolUseID:'live-continuation'});
  const intent=reviewedRequest(reviewAutoPermissionAction).userIntent;
  if(restriction) expect(JSON.stringify(intent)).toContain(restriction); else expect(intent).toBe('');
 } finally {await handle.close();}
});


it.each([false, true])('honors Full access for worktree edits and tests without asking (hosted=%s)', async hosted => {
  const { handle, canUseTool, seen, reviewAutoPermissionAction } = await startSession('bypassPermissions', {
    deviceHosted: hosted ? {
      workingDir: '/repo', extraDirs: [], writableDirs: [], platform: 'darwin', shell: '/bin/zsh',
      isGitRepo: true, tunnelUrl: 'http://127.0.0.1:1', tunnelToken: 'test-only', mcpServers: [],
    } : undefined,
    reviewVerdict: 'ask',
  });
  try {
    const input = { command: `cd /repo-contacts-worktree && python3 - <<'PY'
p='cindy-contacts/main.js'
s=open(p,encoding='utf-8').read()
s=s.replace('LIMIT 200', 'ORDER BY id')
open(p,'w',encoding='utf-8').write(s)
PY
node --test .tests/cindy-contacts.test.mjs` };
    expect((await canUseTool(hosted ? 'mcp__cindy_exec__Bash' : 'Bash', input, { toolUseID: 'worktree-edit' })).behavior)
      .toBe('allow');
    expect(seen).toEqual([]);
    expect(reviewAutoPermissionAction).not.toHaveBeenCalled();
  } finally { await handle.close(); }
});

it('correlates repeated full-access and reviewed commands without logging approval inputs', async () => {
  const logger = { ...noopLogger(), debug: vi.fn() };
  logger.child = () => logger;
  const { handle, canUseTool, seen, fakeQuery } = await startSession('bypassPermissions', {
    logger,
    reviewer: vi.fn()
      .mockResolvedValue({ verdict: 'ask', reason: 'private-review-reason' }),
  });
  try {
    const input = { command: 'wc -l private-file.txt', description: 'private-description' };
    for (const id of ['private-owner-1', 'private-owner-2']) {
      expect((await canUseTool('Bash', input, { toolUseID: id })).behavior).toBe('allow');
    }
    expect(seen).toHaveLength(0);
    await handle.setPermissionMode!('auto');
    await handle.send({ type: 'user', content: 'Count lines' }, {
      turnPermissionPolicy: {
        origin: { kind: 'im', channel: 'telegram' },
        autoReviewContext: { requesterAuthority: 'guest', source: 'group' },
        confirmationSurface: 'desktop',
        forceConfirmToolCall: () => true,
      },
    });
    expect((await canUseTool('Bash', input, { toolUseID: 'private-guest-1' })).behavior).toBe('allow');
    expect((await canUseTool('Bash', input, { toolUseID: 'private-guest-2' })).behavior).toBe('allow');
    expect(seen).toHaveLength(2);

    const readRecords = () => logger.debug.mock.calls
      .filter(([event]) => event === 'Claude tool approval')
      .map(([, data]) => data);
    const records = readRecords();
    const calls = records.filter(record => record.stage === 'decision');
    expect(calls.map(record => [record.mode, record.authority, record.outcome])).toEqual([
      ['bypassPermissions', 'owner', 'allow'], ['bypassPermissions', 'owner', 'allow'],
      ['auto', 'guest', 'allow'], ['auto', 'guest', 'allow'],
    ]);
    expect(new Set(calls.map(record => record.toolUseId)).size).toBe(4);
    expect(records.filter(record => record.stage === 'review').map(record => record.outcome)).toEqual(['ask', 'ask']);
    for (const call of calls.slice(2)) {
      const linked = records.filter(record => record.toolUseId === call.toolUseId);
      expect(linked.map(record => record.stage)).toEqual(['review', 'handoff', 'approval', 'decision']);
      expect(linked[1].requestId).toBe(linked[2].requestId);
    }
    expect(JSON.stringify(records)).not.toMatch(/private-|wc -l|session-auto-review/);
    expect(records.some(record => record.stage === 'execution')).toBe(false);
    fakeQuery.emit({
      type: 'user',
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'private-guest-1', content: 'private-output' },
        { type: 'tool_result', tool_use_id: 'private-guest-2', content: 'private-error', is_error: true },
        { type: 'tool_result', tool_use_id: 'private-unapproved', content: 'private-denial', is_error: true },
      ] },
    });
    await vi.waitFor(() => expect(readRecords().filter(record => record.stage === 'execution')).toEqual([
      { stage: 'execution', toolUseId: calls[2].toolUseId, outcome: 'success' },
      { stage: 'execution', toolUseId: calls[3].toolUseId, outcome: 'failure' },
    ]));
    expect(JSON.stringify(readRecords())).not.toMatch(/private-|wc -l|session-auto-review/);
  } finally {
    await handle.close();
  }
});


it('records an unavailable review after the delegate deadline without recording execution', async () => {
  const logger = { ...noopLogger(), debug: vi.fn() };
  logger.child = () => logger;
  let markReviewStarted!: () => void;
  const reviewStarted = new Promise<void>(resolve => { markReviewStarted = resolve; });
  const { handle, canUseTool } = await startSession('auto', {
    logger,
    reviewer: () => {
      markReviewStarted();
      return new Promise(() => {});
    },
    interactionResolver: async () => ({ kind: 'permission', behavior: 'deny', reason: 'private-denial' }),
  });
  vi.useFakeTimers();
  try {
    const pending = canUseTool('Bash', { command: 'npm install private-module' }, { toolUseID: 'private-timeout' });
    await reviewStarted;
    await vi.advanceTimersByTimeAsync(getAutoReviewDelegateHardCeilingMs());
    expect((await pending).behavior).toBe('deny');
    const records = logger.debug.mock.calls
      .filter(([event]) => event === 'Claude tool approval')
      .map(([, data]) => data);
    expect(records.map(record => record.stage)).toEqual(['review', 'handoff', 'approval', 'decision']);
    expect(records[0]).toMatchObject({ outcome: 'unavailable', reasonCategory: 'reviewer_unavailable', modeChanged: false });
    expect(records[2]).toMatchObject({ outcome: 'deny', requestId: records[1].requestId });
    expect(new Set(records.map(record => record.toolUseId)).size).toBe(1);
    expect(JSON.stringify(records)).not.toMatch(/private-|npm install/);
  } finally {
    vi.useRealTimers();
    await handle.close();
  }
});

describe('Auto-review while Plan is armed for the next message', () => {
  const channelTurn = {
    turnPermissionPolicy: {
      origin: { kind: 'im' as const, channel: 'telegram' as const, taskId: 'group-turn' },
      confirmationSurface: 'channel' as const,
      forceConfirmToolCall: () => false,
    },
  };

  it('moves the running native Auto turn to Ask at once', async () => {
    const { handle, fakeQuery, queryPermissionMode } = await startSession('auto', { providerId: 'anthropic', authSource: 'oauth' });
    expect(queryPermissionMode).toBe('auto');
    await handle.send({ type: 'user', content: 'Inspect the project.' });
    await handle.setPlanMode!(true);
    await handle.setPermissionMode!('ask');
    expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['default']]);
    await handle.close();
  });

  it('keeps routing the running channel turn to Cindy', async () => {
    const { handle, preToolUse } = await startSession('auto', { providerId: 'anthropic', authSource: 'oauth' });
    await handle.send({ type: 'user', content: 'group request' }, channelTurn);
    await handle.setPlanMode!(true);
    expect(await preToolUse('Bash', { command: 'npm test' })).toEqual(['ask']);
    await handle.send({ type: 'user', content: 'plan it' }, channelTurn);
    expect(await preToolUse('Bash', { command: 'npm test' })).toEqual([]);
    await handle.close();
  });

  it('routes a channel turn to Cindy when Claude did not enter Plan', async () => {
    const { handle, preToolUse, fakeQuery } = await startSession('auto', { providerId: 'anthropic', authSource: 'oauth' });
    fakeQuery.setPermissionMode.mockRejectedValueOnce(new Error('plan switch rejected'));
    await handle.send({ type: 'user', content: 'plan it' }, { ...channelTurn, planMode: true });
    expect(await preToolUse('Bash', { command: 'npm test' })).toEqual(['ask']);
    await handle.close();
  });

  it('stays in an active plan when a model switch changes the Auto reviewer', async () => {
    const { handle, fakeQuery } = await startSession('auto', { providerId: 'anthropic', authSource: 'oauth' });
    await handle.send({ type: 'user', content: 'plan it' }, { planMode: true });
    expect(handle.getAutoReviewOwner?.()).toBe('native');
    await handle.setModel!('claude-opus-4-6', { providerId: 'xd' });
    expect(handle.getAutoReviewOwner?.()).toBe('cindy');
    expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['plan']]);
    await handle.close();
  });
});

describe('mode changes while Claude is entering Plan', () => {
  const native = { providerId: 'anthropic', authSource: 'oauth' as const };
  function holdPlanSwitch(fakeQuery: ReturnType<typeof createFakeQuery>) {
    let succeed!: () => void;
    let fail!: () => void;
    fakeQuery.setPermissionMode.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      succeed = resolve;
      fail = () => reject(new Error('plan switch rejected'));
    }));
    return { succeed: () => succeed(), fail: () => fail() };
  }
  const moveToCindyReview = {
    'model switch': (handle: AgentSessionHandle) => handle.setModel!('claude-opus-4-6', { providerId: 'xd' }),
    'reviewer fallback': (handle: AgentSessionHandle) => handle.useCindyAutoReviewFallback!(),
  };

  it.each(['model switch', 'reviewer fallback'] as const)('applies a %s once entering Plan fails, before the message is sent', async (change) => {
    const { handle, fakeQuery } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    const sending = handle.send({ type: 'user', content: 'plan it' }, { planMode: true });
    await vi.waitFor(() => expect(fakeQuery.setPermissionMode).toHaveBeenCalledOnce());
    await moveToCindyReview[change](handle);
    expect(handle.getAutoReviewOwner?.()).toBe('cindy');
    expect(fakeQuery.setPermissionMode).toHaveBeenCalledOnce();
    plan.fail();
    await sending;
    expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['plan'], ['default']]);
    await handle.close();
  });

  it('applies a model switch that lands while the mode is being restored', async () => {
    const { handle, fakeQuery } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    let restored!: () => void;
    fakeQuery.setPermissionMode.mockImplementationOnce(() => new Promise<void>((resolve) => { restored = resolve; }));
    const sending = handle.send({ type: 'user', content: 'plan it' }, { planMode: true });
    await vi.waitFor(() => expect(fakeQuery.setPermissionMode).toHaveBeenCalledOnce());
    plan.fail();
    await vi.waitFor(() => expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['plan'], ['auto']]));
    await moveToCindyReview['model switch'](handle);
    restored();
    await sending;
    expect(fakeQuery.setPermissionMode).toHaveBeenLastCalledWith('default');
    await handle.close();
  });

  it('stays in Plan when entering succeeds after a model switch', async () => {
    const { handle, fakeQuery } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    const sending = handle.send({ type: 'user', content: 'plan it' }, { planMode: true });
    await vi.waitFor(() => expect(fakeQuery.setPermissionMode).toHaveBeenCalledOnce());
    await moveToCindyReview['model switch'](handle);
    plan.succeed();
    await sending;
    expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['plan']]);
    expect(handle.getExecutionPlanMode?.()).toBe(true);
    await handle.close();
  });

  it.each(['succeed', 'fail'] as const)('applies a model switch when Plan is cancelled before entering can %s', async (outcome) => {
    const { handle, fakeQuery } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    const arming = handle.setPlanMode!(true).catch(() => undefined);
    await handle.setPlanMode!(false);
    await moveToCindyReview['model switch'](handle);
    plan[outcome]();
    await arming;
    expect(fakeQuery.setPermissionMode).toHaveBeenLastCalledWith('default');
    expect(handle.getPlanMode?.()).toBe(false);
    await handle.close();
  });

  it('keeps Plan when it is cancelled and chosen again before the first attempt fails', async () => {
    const { handle, fakeQuery } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    const arming = handle.setPlanMode!(true).catch(() => undefined);
    await handle.setPlanMode!(false);
    await handle.setPlanMode!(true);
    plan.fail();
    await arming;
    expect(fakeQuery.setPermissionMode).toHaveBeenLastCalledWith('plan');
    await handle.close();
  });

  it('leaves Plan for an explicit normal message sent while entering', async () => {
    const { handle, fakeQuery } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    const arming = handle.setPlanMode!(true);
    const sending = handle.send({ type: 'user', content: 'normal message' }, { planMode: false });
    plan.succeed();
    await Promise.all([arming, sending]);
    expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['plan'], ['auto']]);
    expect(handle.getPlanMode?.()).toBe(true);
    await handle.close();
  });

  it('asks Cindy before a tool runs while the reviewer change is waiting', async () => {
    const { handle, fakeQuery, preToolUse } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    const arming = handle.setPlanMode!(true);
    await moveToCindyReview['model switch'](handle);
    expect(await preToolUse('Bash', { command: 'npm test' })).toEqual(['ask']);
    plan.succeed();
    await arming;
    expect(await preToolUse('Bash', { command: 'npm test' })).toEqual([]);
    await handle.close();
  });

  it('stops the Claude process when the mode cannot be restored, then rebuilds in Plan', async () => {
    const { handle, fakeQuery } = await startSession('auto', native);
    await handle.setPlanMode!(true);
    await handle.setPlanMode!(false);
    fakeQuery.setPermissionMode.mockClear();
    const plan = holdPlanSwitch(fakeQuery);
    fakeQuery.setPermissionMode.mockRejectedValueOnce(new Error('restore rejected'));
    const arming = handle.setPlanMode!(true).catch((error: unknown) => error);
    await moveToCindyReview['model switch'](handle);
    plan.fail();
    expect(await arming).toBeInstanceOf(Error);
    expect(fakeQuery.close).toHaveBeenCalledOnce();

    const next = createFakeQuery();
    sdkMock.query.mockReturnValue(next);
    await handle.send({ type: 'user', content: 'plan it' }, { planMode: true });
    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    expect(next.setPermissionMode).toHaveBeenLastCalledWith('plan');
    await handle.close();
  });

  it('does not send the message when the mode cannot be restored, and keeps Plan chosen for the retry', async () => {
    const { handle, fakeQuery } = await startSession('auto', native);
    await handle.send({ type: 'user', content: 'Inspect the project.' });
    await handle.setPlanMode!(true);
    fakeQuery.setPermissionMode
      .mockRejectedValueOnce(new Error('plan switch rejected'))
      .mockRejectedValueOnce(new Error('restore rejected'));
    await expect(handle.send({ type: 'user', content: 'plan it' })).rejects.toThrow(/permission mode/i);
    expect(fakeQuery.close).toHaveBeenCalledOnce();
    expect(handle.getPlanMode?.()).toBe(true);
    expect(handle.isTurnRunning?.()).toBe(false);

    const next = createFakeQuery();
    sdkMock.query.mockReturnValue(next);
    await handle.send({ type: 'user', content: 'plan it' });
    expect(next.setPermissionMode).toHaveBeenLastCalledWith('plan');
    expect(handle.getPlanMode?.()).toBe(false);
    await handle.close();
  });

  it.each(['abort', 'close'] as const)('keeps the reviewer in step after %s while entering', async (action) => {
    const { handle, fakeQuery } = await startSession('auto', native);
    const plan = holdPlanSwitch(fakeQuery);
    const controller = new AbortController();
    const sending = handle.send({ type: 'user', content: 'plan it' }, { planMode: true, signal: controller.signal })
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(fakeQuery.setPermissionMode).toHaveBeenCalledOnce());
    await moveToCindyReview['model switch'](handle);
    controller.abort();
    await handle[action]();
    plan.fail();
    expect(await sending).toBeInstanceOf(Error);
    expect(fakeQuery.setPermissionMode.mock.calls).toEqual(action === 'close' ? [['plan']] : [['plan'], ['default']]);
    await handle.close();
  });
});

it.each(['model switch', 'reviewer fallback'] as const)('confirms the mode again before the next message after a %s could not reach Claude', async (change) => {
  for (const planMode of [false, true]) {
    const { handle, fakeQuery } = await startSession('auto', { providerId: 'anthropic', authSource: 'oauth' });
    fakeQuery.setPermissionMode.mockRejectedValueOnce(new Error('permission transport failed'));
    if (change === 'model switch') await handle.setModel!('claude-opus-4-6', { providerId: 'xd' });
    else await expect(handle.useCindyAutoReviewFallback!()).rejects.toThrow('permission transport failed');
    await handle.send({ type: 'user', content: 'Next message.' }, { planMode });
    expect(fakeQuery.setPermissionMode.mock.calls).toEqual([['default'], [planMode ? 'plan' : 'default']]);
    await handle.close();
  }
});

describe('Plan selections made while a message is entering Plan', () => {
  type FakeQuery = ReturnType<typeof createFakeQuery>;
  const modes = (fakeQuery: FakeQuery) => (fakeQuery.setPermissionMode.mock.calls as unknown[][]).map(([mode]) => mode);
  function hold(fakeQuery: FakeQuery) {
    let settle!: { succeed: () => void; fail: () => void };
    fakeQuery.setPermissionMode.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      settle = { succeed: resolve, fail: () => reject(new Error('mode switch rejected')) };
    }));
    return { succeed: () => settle.succeed(), fail: () => settle.fail() };
  }
  async function endTurn(handle: AgentSessionHandle, fakeQuery: FakeQuery) {
    fakeQuery.emit({ type: 'result', subtype: 'success', result: 'ok' });
    await vi.waitFor(() => expect(handle.isTurnRunning?.()).toBe(false));
  }
  async function begin(options: { armed?: boolean; running?: boolean } = {}) {
    const { handle, fakeQuery } = await startSession('bypassPermissions');
    const planEvents: unknown[] = [];
    void (async () => {
      for await (const event of handle.events()) if (event.type === 'plan_mode_changed') planEvents.push(event.data);
    })();
    await handle.send({ type: 'user', content: 'Inspect the project.' });
    if (options.armed !== false) await handle.setPlanMode!(true);
    if (!options.running) await endTurn(handle, fakeQuery);
    const entry = hold(fakeQuery);
    const controller = new AbortController();
    const sending = handle.send({ type: 'user', content: 'Plan the change.' }, {
      signal: controller.signal,
      ...(options.armed === false ? { planMode: true } : {}),
    });
    void sending.catch(() => undefined);
    await vi.waitFor(() => expect(modes(fakeQuery)).toEqual(['plan']));
    return { handle, fakeQuery, planEvents, entry, controller, sending };
  }

  it.each([
    { label: 'left alone', changes: [], outcome: 'succeed', armed: false, events: [{ enabled: false }] },
    { label: 'turned off', changes: [false], outcome: 'succeed', armed: false, events: [] },
    { label: 'chosen again', changes: [false, true], outcome: 'succeed', armed: true, events: [] },
    { label: 'chosen again after several changes', changes: [false, true, false, true], outcome: 'succeed', armed: true, events: [] },
    { label: 'finally turned off after several changes', changes: [false, true, false], outcome: 'succeed', armed: false, events: [] },
    { label: 'left alone', changes: [], outcome: 'fail', armed: false, events: [{ enabled: false }] },
    { label: 'chosen again', changes: [false, true], outcome: 'fail', armed: true, events: [] },
  ] as const)('uses only its own selection when Plan is $label and entering can $outcome', async ({ changes, outcome, armed, events }) => {
    const { handle, fakeQuery, planEvents, entry, sending } = await begin();
    for (const enabled of changes) await handle.setPlanMode!(enabled);
    entry[outcome]();
    await sending;
    expect(handle.getPlanMode?.()).toBe(armed);
    await endTurn(handle, fakeQuery);
    expect(planEvents).toEqual(events);
    await handle.send({ type: 'user', content: 'Next message.' });
    expect(modes(fakeQuery).at(-1)).toBe(armed ? 'plan' : 'bypassPermissions');
    expect(handle.getExecutionPlanMode?.()).toBe(armed);
    expect(handle.getPlanMode?.()).toBe(false);
    await handle.close();
  });

  it('keeps a selection first made while an explicit plan message is entering Plan', async () => {
    const { handle, fakeQuery, planEvents, entry, sending } = await begin({ armed: false });
    await handle.setPlanMode!(true);
    entry.succeed();
    await sending;
    await endTurn(handle, fakeQuery);
    expect(handle.getPlanMode?.()).toBe(true);
    expect(planEvents).toEqual([]);
    await handle.send({ type: 'user', content: 'Plan the next step.' });
    expect(modes(fakeQuery)).toEqual(['plan']);
    expect(handle.getExecutionPlanMode?.()).toBe(true);
    await handle.close();
  });

  it.each(['succeed', 'fail'] as const)('keeps the selection when the message is cancelled before entering can %s', async (outcome) => {
    const { handle, fakeQuery, planEvents, entry, controller, sending } = await begin();
    controller.abort();
    entry[outcome]();
    await expect(sending).rejects.toThrow('cancelled before acceptance');
    expect(handle.getPlanMode?.()).toBe(true);
    expect(handle.isTurnRunning?.()).toBe(false);
    expect(planEvents).toEqual([]);
    await handle.send({ type: 'user', content: 'Plan the change.' });
    expect(modes(fakeQuery).at(-1)).toBe('plan');
    expect(handle.getPlanMode?.()).toBe(false);
    await handle.close();
  });

  it('leaves Plan when an explicit plan message is cancelled after entering', async () => {
    const { handle, fakeQuery, entry, controller, sending } = await begin({ armed: false });
    controller.abort();
    entry.succeed();
    await expect(sending).rejects.toThrow('cancelled before acceptance');
    await vi.waitFor(() => expect(modes(fakeQuery)).toEqual(['plan', 'bypassPermissions']));
    await vi.waitFor(() => expect(handle.getExecutionPlanMode?.()).toBe(false));
    await handle.close();
  });

  it.each([true, false])('keeps the message in Plan when the previous turn ends while entering (selected: %s)', async (armed) => {
    const { handle, fakeQuery, entry, sending } = await begin({ armed, running: true });
    await endTurn(handle, fakeQuery);
    entry.succeed();
    await sending;
    await handle.setPermissionMode!('acceptEdits');
    expect(modes(fakeQuery)).toEqual(['plan']);
    await endTurn(handle, fakeQuery);
    await vi.waitFor(() => expect(modes(fakeQuery)).toEqual(['plan', 'acceptEdits']));
    await handle.close();
  });

  it('applies the reviewer chosen while a permission change was waiting', async () => {
    const { handle, fakeQuery } = await startSession('ask', { providerId: 'anthropic', authSource: 'oauth' });
    const change = hold(fakeQuery);
    const changing = handle.setPermissionMode!('auto');
    await handle.setModel!('claude-opus-4-6', { providerId: 'xd' });
    change.succeed();
    await changing;
    expect(modes(fakeQuery)).toEqual(['auto', 'default']);
    expect(handle.getAutoReviewOwner?.()).toBe('cindy');
    await handle.close();
  });

  it('keeps pending requests under Ask when Full access is rejected', async () => {
    const { handle, fakeQuery, canUseTool, seen } = await startSession('ask', {
      interactionResolver: () => new Promise<InteractionDecision>(() => {}),
    });
    const pending = canUseTool('Bash', { command: 'npm test' }, { toolUseID: 'pending' });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    fakeQuery.setPermissionMode.mockRejectedValueOnce(new Error('mode switch rejected'));
    await expect(handle.setPermissionMode!('bypassPermissions')).rejects.toThrow('mode switch rejected');
    await handle.close();
    expect(await pending).toMatchObject({ behavior: 'deny' });
  });

  it.each(['initial', 'correction', 'restore'])('retains Ask after a failed permission update at %s', async (stage) => {
    const { handle, fakeQuery } = await startSession('ask', { providerId: 'anthropic', authSource: 'oauth' });
    const change = hold(fakeQuery);
    const changing = handle.setPermissionMode!('auto');
    await handle.setModel!('claude-opus-4-6', { providerId: 'xd' });
    if (stage === 'initial') {
      change.fail();
    } else {
      fakeQuery.setPermissionMode.mockRejectedValueOnce(new Error('mode switch rejected'));
      if (stage === 'restore') fakeQuery.setPermissionMode.mockRejectedValueOnce(new Error('restore rejected'));
      change.succeed();
    }
    await expect(changing).rejects.toThrow('mode switch rejected');
    expect(modes(fakeQuery)).toEqual(stage === 'initial' ? ['auto', 'default'] : ['auto', 'default', 'default']);
    expect(fakeQuery.close).toHaveBeenCalledTimes(stage === 'restore' ? 1 : 0);
    const next = createFakeQuery();
    sdkMock.query.mockReturnValue(next);
    await handle.setModel!('claude-opus-4-6', { providerId: 'anthropic' });
    await handle.send({ type: 'user', content: 'Continue.' });
    expect(sdkMock.query.mock.calls.at(-1)?.[0].options.permissionMode).toBe('default');
    expect(modes(fakeQuery).at(-1)).toBe('default');
    expect(modes(next)).not.toContain('auto');
    await handle.close();
  });

  it('stays in a Plan chosen while a permission change was waiting', async () => {
    const { handle, fakeQuery } = await startSession('ask');
    fakeQuery.setPermissionMode.mockRejectedValueOnce(new Error('plan switch rejected'));
    await handle.send({ type: 'user', content: 'Plan the change.' }, { planMode: true });
    fakeQuery.setPermissionMode.mockClear();
    const change = hold(fakeQuery);
    const changing = handle.setPermissionMode!('bypassPermissions');
    await endTurn(handle, fakeQuery);
    await handle.setPlanMode!(true);
    change.succeed();
    await changing;
    expect(modes(fakeQuery).at(-1)).toBe('plan');
    expect(handle.getExecutionPlanMode?.()).toBe(true);
    await handle.close();
  });
});

describe('Auto-review wiring: confirmation answers last for the whole user request', () => {
  const COMMAND = 'npm install left-pad';
  const allow: InteractionDecision = { kind: 'permission', behavior: 'allow' };
  const deny = (reason?: string): InteractionDecision => ({ kind: 'permission', behavior: 'deny', reason });

  async function open(mode: PermissionMode = 'auto', deviceHosted?: DeviceHostedSession) {
    const verdicts: Array<'allow' | 'ask' | 'block'> = [];
    const answers: Array<() => Promise<InteractionDecision>> = [];
    const reviewer = vi.fn(async () => ({ verdict: verdicts.shift() ?? 'allow' as const }));
    const session = await startSession(mode, {
      reviewer,
      deviceHosted,
      interactionResolver: () => (answers.shift() ?? (async () => allow))(),
    });
    let calls = 0;
    const run = (input: Record<string, unknown> = {}, toolName = 'Bash') => {
      calls += 1;
      return session.canUseTool(
        toolName,
        toolName.endsWith('Bash') ? { command: COMMAND, description: `Attempt ${calls}`, ...input } : input,
        { toolUseID: `call-${calls}`, suggestions: SESSION_SUGGESTION },
      );
    };
    const prompts = () => permissionRequests(session.seen).length;
    const declineOnce = async (answer: () => Promise<InteractionDecision> = async () => deny('User denied')) => {
      verdicts.push('ask');
      answers.push(answer);
      expect((await run()).behavior).toBe('deny');
      expect(prompts()).toBe(1);
    };
    const oneTimePrompts = () => permissionRequests(session.seen)
      .filter((request) => request.metadata?.permissionScope === 'once').length;
    return { ...session, reviewer, verdicts, answers, run, prompts, oneTimePrompts, declineOnce };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  }

  it.each([
    ['declined', async () => deny('User denied')],
    ['declined without a reason', async () => deny()],
    ['timed out', async () => deny('timeout')],
    ['failed', async () => { throw new Error('surface disconnected'); }],
  ] as const)('asks for one-time confirmation after a confirmation %s', async (_label, answer) => {
    const { handle, run, prompts, declineOnce, seen } = await open();
    await declineOnce(answer);
    expect((await run()).behavior).toBe('allow');
    expect(prompts()).toBe(2);
    expect(permissionRequests(seen)[1]).toMatchObject({ metadata: { permissionScope: 'once' } });
    expect(permissionRequests(seen)[1]?.suggestions).toBeUndefined();
    await handle.close();
  });

  it('applies the latest answer to a review that is still running', async () => {
    const { handle, reviewer, run, prompts, declineOnce } = await open();
    const review = deferred<{ verdict: 'allow' }>();
    reviewer.mockImplementationOnce(() => review.promise);
    const first = run();
    await vi.waitFor(() => expect(reviewer).toHaveBeenCalledOnce());
    await declineOnce();
    review.resolve({ verdict: 'allow' });
    expect((await first).behavior).toBe('allow');
    expect(prompts()).toBe(2);
    await handle.close();
  });

  it('applies the latest answer over an earlier review result', async () => {
    const { handle, reviewer, verdicts, answers, run, prompts, oneTimePrompts } = await open();
    const first = { description: 'First' };
    expect((await run(first)).behavior).toBe('allow');
    verdicts.push('ask');
    answers.push(async () => deny('User denied'));
    expect((await run({ description: 'Second' })).behavior).toBe('deny');
    expect(reviewer).toHaveBeenCalledTimes(2);
    await run(first);
    expect(reviewer).toHaveBeenCalledTimes(2);
    expect(prompts()).toBe(2);
    expect(oneTimePrompts()).toBe(1);
    await handle.close();
  });

  it('keeps a one-time approval out of the session grants', async () => {
    const { handle, answers, run, oneTimePrompts, declineOnce } = await open();
    await declineOnce();
    answers.push(async () => ({ ...allow, permissionUpdates: SESSION_SUGGESTION }) as InteractionDecision);
    const result = await run();
    expect(result.behavior).toBe('allow');
    expect(result).not.toHaveProperty('updatedPermissions');
    expect(oneTimePrompts()).toBe(1);
    await handle.close();
  });

  it('returns to automatic review after an approval with no earlier refusal', async () => {
    const { handle, verdicts, run, prompts } = await open();
    verdicts.push('ask');
    expect((await run()).behavior).toBe('allow');
    expect((await run()).behavior).toBe('allow');
    expect(prompts()).toBe(1);
    await handle.close();
  });

  it('keeps asking after one approval that follows a refusal', async () => {
    const { handle, run, prompts, declineOnce } = await open();
    await declineOnce();
    await run();
    await run();
    expect(prompts()).toBe(3);
    await handle.close();
  });

  it.each([false, true])('does not take a Full access switch as a user answer (earlier refusal: %s)', async (refused) => {
    const { handle, verdicts, answers, run, prompts, declineOnce } = await open();
    if (refused) await declineOnce();
    const before = prompts();
    verdicts.push('ask');
    answers.push(() => new Promise<InteractionDecision>(() => {}));
    const waiting = run();
    await vi.waitFor(() => expect(prompts()).toBe(before + 1));
    await handle.setPermissionMode!('bypassPermissions');
    expect((await waiting).behavior).toBe('allow');
    expect((await run()).behavior).toBe('allow');
    expect(prompts()).toBe(before + 1);
    await handle.setPermissionMode!('auto');
    expect((await run()).behavior).toBe('allow');
    expect(prompts()).toBe(before + (refused ? 2 : 1));
    await handle.close();
  });

  it('keeps an answer given in Ask after switching to Auto', async () => {
    const { handle, answers, run, prompts } = await open('ask');
    answers.push(async () => deny('User denied'));
    expect((await run()).behavior).toBe('deny');
    await handle.setPermissionMode!('auto');
    await run();
    expect(prompts()).toBe(2);
    await handle.close();
  });

  it('asks again for a confirmation that was open while switching to Auto', async () => {
    const { handle, answers, run, prompts, oneTimePrompts } = await open('ask');
    answers.push(() => new Promise<InteractionDecision>(() => {}));
    const waiting = run();
    await vi.waitFor(() => expect(prompts()).toBe(1));
    await handle.setPermissionMode!('auto');
    expect((await waiting).behavior).toBe('deny');
    await run();
    expect(oneTimePrompts()).toBe(1);
    await handle.close();
  });

  it.each(['interaction_timeout', 'User denied'])('ignores a late answer to a withdrawn confirmation after a new message (%s)', async (reason) => {
    const { handle, answers, run, prompts } = await open('ask');
    await handle.send({ type: 'user', content: 'Set up the project.' });
    const answer = deferred<InteractionDecision>();
    answers.push(() => answer.promise);
    const waiting = run();
    await vi.waitFor(() => expect(prompts()).toBe(1));
    await handle.setPermissionMode!('auto');
    expect((await waiting).behavior).toBe('deny');
    await handle.steer!({ type: 'user', content: 'Go ahead.' });
    answer.resolve(deny(reason));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await run()).behavior).toBe('allow');
    expect(prompts()).toBe(1);
    await handle.close();
  });

  it.each(['interaction_timeout', 'User denied'])('keeps an answer given after a new message to a confirmation that was already open (%s)', async (reason) => {
    const { handle, verdicts, answers, run, prompts, oneTimePrompts } = await open();
    await handle.send({ type: 'user', content: 'Set up the project.' });
    const answer = deferred<InteractionDecision>();
    verdicts.push('ask');
    answers.push(() => answer.promise);
    const waiting = run();
    await vi.waitFor(() => expect(prompts()).toBe(1));
    await handle.steer!({ type: 'user', content: 'Also update the notes.' });
    answer.resolve(deny(reason));
    expect((await waiting).behavior).toBe('deny');
    await run();
    expect(oneTimePrompts()).toBe(1);
    await handle.close();
  });

  it.each(['send', 'steer'] as const)('starts over once a new user message is delivered by %s', async (method) => {
    const { handle, run, prompts, declineOnce } = await open();
    await handle.send({ type: 'user', content: 'Set up the project.' });
    await declineOnce();
    await handle[method]!({ type: 'user', content: 'Go ahead.' });
    expect((await run()).behavior).toBe('allow');
    expect(prompts()).toBe(1);
    await handle.close();
  });

  it.each([
    ['send', 'continuation', { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true }],
    ['steer', 'continuation', { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true }],
    ['send', 'question answer', { [ASYNC_QUESTION_ANSWER]: true }],
    ['steer', 'question answer', { [ASYNC_QUESTION_ANSWER]: true }],
  ] as const)('keeps the answer when %s delivers a %s for the same request', async (method, _label, sendOptions) => {
    const { handle, run, prompts, declineOnce } = await open();
    await handle.send({ type: 'user', content: 'Set up the project.' });
    await declineOnce();
    await handle[method]!({ type: 'user', content: 'Continue.' }, sendOptions);
    await run();
    expect(prompts()).toBe(2);
    await handle.close();
  });

  it('keeps the answer when a new message is not delivered', async () => {
    const { handle, run, prompts, declineOnce } = await open();
    await handle.send({ type: 'user', content: 'Set up the project.' });
    await declineOnce();
    await expect(handle.steer!({ type: 'user', content: 'Go ahead.' }, { signal: AbortSignal.abort() })).rejects.toThrow('cancelled');
    await run();
    expect(prompts()).toBe(2);
    await handle.close();
  });

  it('keeps an answer given while a new message is being prepared', async () => {
    const { handle, workingDir, verdicts, answers, run, prompts } = await open();
    await handle.send({ type: 'user', content: 'Set up the project.' });
    const image = path.join(workingDir, 'image.png');
    await fs.writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    const answer = deferred<InteractionDecision>();
    verdicts.push('ask');
    answers.push(() => answer.promise);
    const waiting = run();
    await vi.waitFor(() => expect(prompts()).toBe(1));
    const delivery = handle.steer!({ type: 'user', content: [{ type: 'text', text: 'See this.' }, { type: 'image', path: image, mimeType: 'image/png' }] } as never);
    answer.resolve(deny('User denied'));
    expect((await waiting).behavior).toBe('deny');
    await delivery;
    await run();
    expect(prompts()).toBe(2);
    await handle.close();
  });

  it('matches a file by its location and leaves other actions alone', async () => {
    const { handle, verdicts, answers, run, prompts, oneTimePrompts } = await open();
    verdicts.push('ask');
    answers.push(async () => deny('User denied'));
    expect((await run({ file_path: '/tmp/cindy-a.conf', content: 'one' }, 'Write')).behavior).toBe('deny');
    await run({ file_path: '/tmp/cindy-b.conf', content: 'one' }, 'Write');
    await run();
    expect(prompts()).toBe(1);
    await run({ file_path: '/tmp/./cindy-a.conf', content: 'two' }, 'Write');
    expect(oneTimePrompts()).toBe(1);
    await run({ file_path: '/tmp/x/../cindy-a.conf', old_string: 'one', new_string: 'two' }, 'Edit');
    expect(oneTimePrompts()).toBe(2);
    await handle.close();
  });

  it.each([false, true])('matches the same file in Ask and Auto (hosted=%s)', async (hosted) => {
    const { handle, answers, run, prompts, oneTimePrompts } = await open('ask', hosted ? {
      workingDir: '/repo', extraDirs: [], writableDirs: [], platform: 'darwin', shell: '/bin/zsh',
      isGitRepo: true, tunnelUrl: 'http://127.0.0.1:1', tunnelToken: 'test-only', mcpServers: [],
    } : undefined);
    const write = hosted ? 'mcp__cindy_exec__Write' : 'Write';
    answers.push(async () => deny('User denied'));
    expect((await run({ file_path: '/tmp/cindy-a.conf', content: 'one' }, write)).behavior).toBe('deny');
    await handle.setPermissionMode!('auto');
    await run({ file_path: '/tmp/cindy-b.conf', content: 'one' }, write);
    expect(prompts()).toBe(1);
    await run({ file_path: '/tmp/cindy-a.conf', content: 'one' }, write);
    expect(oneTimePrompts()).toBe(1);
    await handle.close();
  });

  it.each([
    ['ask', 'linked', 'real'],
    ['ask', 'real', 'linked'],
    ['auto', 'linked', 'real'],
    ['auto', 'real', 'linked'],
  ] as const)('matches a file by its real location (%s, %s then %s)', async (mode, first, second) => {
    const base = await makeTempDir();
    const folders = { real: path.join(base, 'real'), linked: path.join(base, 'linked') };
    await fs.mkdir(folders.real);
    await fs.symlink(folders.real, folders.linked, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(folders.real, 'existing.conf'), 'one');
    const { handle, verdicts, answers, run, prompts, oneTimePrompts } = await open(mode);
    for (const name of ['existing.conf', 'nested/new.conf']) {
      if (mode === 'auto') verdicts.push('ask');
      answers.push(async () => deny('User denied'));
      expect((await run({ file_path: path.join(folders[first], name), content: 'two' }, 'Write')).behavior).toBe('deny');
    }
    await handle.setPermissionMode!('auto');
    await run({ file_path: path.join(folders[second], 'other.conf'), content: 'two' }, 'Write');
    expect(prompts()).toBe(2);
    await run({ file_path: path.join(folders[second], 'existing.conf'), content: 'two' }, 'Write');
    expect(oneTimePrompts()).toBe(1);
    await run({ file_path: path.join(folders[second], 'nested/new.conf'), content: 'two' }, 'Write');
    expect(oneTimePrompts()).toBe(2);
    await handle.close();
  });

  it.skipIf(!canLink).each(['ask', 'auto'] as const)('matches a file that has not been created yet by its real location (%s)', async (mode) => {
    const base = await makeTempDir();
    await fs.mkdir(path.join(base, 'real'));
    await fs.symlink('real/new.conf', path.join(base, 'first.conf'));
    await fs.symlink('first.conf', path.join(base, 'second.conf'));
    const { handle, verdicts, answers, run, prompts, oneTimePrompts } = await open(mode);
    if (mode === 'auto') verdicts.push('ask');
    answers.push(async () => deny('User denied'));
    expect((await run({ file_path: path.join(base, 'second.conf'), content: 'one' }, 'Write')).behavior).toBe('deny');
    await handle.setPermissionMode!('auto');
    await run({ file_path: path.join(base, 'real/other.conf'), content: 'one' }, 'Write');
    expect(prompts()).toBe(1);
    await run({ file_path: path.join(base, 'real/new.conf'), content: 'one' }, 'Write');
    expect(oneTimePrompts()).toBe(1);
    await handle.close();
  });

  it('still matches a file by its path after the folder link changes', async () => {
    const base = await makeTempDir();
    const linked = path.join(base, 'linked');
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    for (const name of ['one', 'two']) await fs.mkdir(path.join(base, name));
    await fs.symlink(path.join(base, 'one'), linked, type);
    const { handle, verdicts, answers, run, oneTimePrompts } = await open();
    const write = { file_path: path.join(linked, 'a.conf'), content: 'one' };
    verdicts.push('ask');
    answers.push(async () => deny('User denied'));
    expect((await run(write, 'Write')).behavior).toBe('deny');
    await fs.rm(linked, { recursive: true });
    await fs.symlink(path.join(base, 'two'), linked, type);
    await run(write, 'Write');
    expect(oneTimePrompts()).toBe(1);
    await handle.close();
  });

  describe('file reads', () => {
    async function openRead(mode: PermissionMode = 'auto', deviceHosted?: DeviceHostedSession) {
      const base = await makeTempDir();
      const real = path.join(base, 'real');
      await fs.mkdir(real);
      await fs.symlink(real, path.join(base, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      for (const name of ['notes.txt', 'other.txt', 'book.ipynb']) await fs.writeFile(path.join(real, name), 'one');
      const session = await open(mode, deviceHosted);
      let reads = 0;
      const read = (input: Record<string, unknown>, toolName = 'Read') => {
        reads += 1;
        return session.run({ description: `Attempt ${reads}`, ...input }, toolName);
      };
      const declineRead = async (input: Record<string, unknown>, toolName = 'Read') => {
        if (mode === 'auto') session.verdicts.push('ask');
        session.answers.push(async () => deny('User denied'));
        expect((await read(input, toolName)).behavior).toBe('deny');
        expect(session.prompts()).toBe(1);
        if (mode !== 'auto') await session.handle.setPermissionMode!('auto');
      };
      return { ...session, base, file: path.join(real, 'notes.txt'), read, declineRead };
    }

    it.each((['ask', 'auto'] as const).flatMap((mode) => (['range', 'relative path', 'path spelling', 'real location'] as const)
      .map((variant) => [mode, variant] as const)))('matches a file read by its location (%s, %s)', async (mode, variant) => {
      const { handle, base, file, workingDir, read, declineRead, prompts, oneTimePrompts } = await openRead(mode);
      await declineRead({ file_path: file });
      await read({ file_path: path.join(path.dirname(file), 'other.txt') });
      expect(prompts()).toBe(1);
      const input = {
        range: { file_path: file, offset: 10, limit: 5 },
        'relative path': { file_path: path.relative(workingDir, file) },
        'path spelling': { file_path: `${path.dirname(file)}${path.sep}x${path.sep}..${path.sep}notes.txt` },
        'real location': { file_path: path.join(base, 'linked', 'notes.txt') },
      }[variant];
      expect((await read(input)).behavior).toBe('allow');
      expect(oneTimePrompts()).toBe(1);
      await handle.close();
    });

    it('matches a notebook read by its location', async () => {
      const { handle, base, read, declineRead, oneTimePrompts } = await openRead();
      await declineRead({ notebook_path: path.join(base, 'real', 'book.ipynb') }, 'NotebookRead');
      await read({ notebook_path: path.join(base, 'linked', 'book.ipynb'), cell_id: 'a' }, 'NotebookRead');
      expect(oneTimePrompts()).toBe(1);
      await handle.close();
    });

    it.each([['Read', 'NotebookRead'], ['NotebookRead', 'Read']] as const)('matches one file across read tools (%s then %s)', async (first, second) => {
      const { handle, base, read, declineRead, oneTimePrompts } = await openRead();
      const input = (toolName: string) => ({ [toolName === 'Read' ? 'file_path' : 'notebook_path']: path.join(base, 'real', 'book.ipynb') });
      await declineRead(input(first), first);
      await read(input(second), second);
      expect(oneTimePrompts()).toBe(1);
      await handle.close();
    });

    it('still matches a read by its path after the folder link changes', async () => {
      const { handle, base, read, declineRead, oneTimePrompts } = await openRead();
      const linked = path.join(base, 'linked');
      await declineRead({ file_path: path.join(linked, 'notes.txt') });
      await fs.mkdir(path.join(base, 'next'));
      await fs.writeFile(path.join(base, 'next', 'notes.txt'), 'two');
      await fs.rm(linked, { recursive: true });
      await fs.symlink(path.join(base, 'next'), linked, process.platform === 'win32' ? 'junction' : 'dir');
      await read({ file_path: path.join(linked, 'notes.txt'), limit: 5 });
      expect(oneTimePrompts()).toBe(1);
      await handle.close();
    });

    it('keeps an answer for a workspace file after switching to Auto', async () => {
      const { handle, workingDir, read, declineRead, prompts, oneTimePrompts } = await openRead('ask');
      for (const name of ['notes.txt', 'other.txt']) await fs.writeFile(path.join(workingDir, name), 'one');
      await declineRead({ file_path: path.join(workingDir, 'notes.txt') });
      expect((await read({ file_path: path.join(workingDir, 'other.txt') })).behavior).toBe('allow');
      expect(prompts()).toBe(1);
      await read({ file_path: path.join(workingDir, 'notes.txt'), limit: 5 });
      expect(oneTimePrompts()).toBe(1);
      await handle.close();
    });

    it.each(['through the workspace', 'directly'] as const)('matches the file shown on the confirmation card (first read %s)', async (first) => {
      const { handle, base, file, workingDir, canUseTool, seen, read, declineRead, answers, prompts, oneTimePrompts } = await openRead('ask');
      const next = path.join(base, 'next');
      await fs.mkdir(next);
      await fs.writeFile(path.join(next, 'notes.txt'), 'two');
      await fs.symlink(next, path.join(workingDir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      const throughWorkspace = () => canUseTool('Read', { file_path: path.join(workingDir, 'linked', 'notes.txt') }, { toolUseID: 'linked', blockedPath: file });
      if (first === 'directly') {
        await declineRead({ file_path: file });
      } else {
        answers.push(async () => deny('User denied'));
        expect((await throughWorkspace()).behavior).toBe('deny');
        expect(permissionRequests(seen)[0]?.input).toEqual({ file_path: file });
        await handle.setPermissionMode!('auto');
      }
      expect((await read({ file_path: path.join(next, 'notes.txt') })).behavior).toBe('allow');
      expect(prompts()).toBe(1);
      const result = first === 'directly' ? await throughWorkspace() : await read({ file_path: file, limit: 5 });
      expect(result.behavior).toBe('allow');
      expect(oneTimePrompts()).toBe(1);
      if (first === 'through the workspace') {
        await read({ file_path: path.join(workingDir, 'linked', 'notes.txt'), limit: 5 });
        expect(oneTimePrompts()).toBe(2);
      }
      await handle.close();
    });

    it('matches a read by its path in a hosted session', async () => {
      const { handle, read, declineRead, prompts, oneTimePrompts } = await openRead('ask', {
        workingDir: '/repo', extraDirs: [], writableDirs: [], platform: 'darwin', shell: '/bin/zsh',
        isGitRepo: true, tunnelUrl: 'http://127.0.0.1:1', tunnelToken: 'test-only', mcpServers: [],
      });
      await declineRead({ file_path: '/data/notes.txt' }, 'mcp__cindy_exec__Read');
      await read({ file_path: '/data/other.txt' }, 'mcp__cindy_exec__Read');
      expect(prompts()).toBe(1);
      await read({ file_path: '../data/notes.txt', limit: 5 }, 'mcp__cindy_exec__Read');
      expect(oneTimePrompts()).toBe(1);
      await handle.close();
    });

    it('matches the file shown on the confirmation card in a hosted session', async () => {
      const { handle, canUseTool, seen, answers, read, prompts, oneTimePrompts } = await openRead('ask', {
        workingDir: '/repo', extraDirs: [], writableDirs: [], platform: 'darwin', shell: '/bin/zsh',
        isGitRepo: true, tunnelUrl: 'http://127.0.0.1:1', tunnelToken: 'test-only', mcpServers: [],
      });
      answers.push(async () => deny('User denied'));
      await expect(canUseTool('mcp__cindy_exec__Read', { file_path: '/srv/linked.txt' }, { toolUseID: 'outside', blockedPath: '/data/notes.txt' }))
        .resolves.toMatchObject({ behavior: 'deny' });
      expect(permissionRequests(seen)[0]?.input).toEqual({ file_path: '/data/notes.txt' });
      await handle.setPermissionMode!('auto');
      await read({ file_path: '/data/other.txt' }, 'mcp__cindy_exec__Read');
      expect(prompts()).toBe(1);
      await read({ file_path: '/data/notes.txt', limit: 5 }, 'mcp__cindy_exec__Read');
      expect(oneTimePrompts()).toBe(1);
      await handle.close();
    });

    it('leaves a reported file alone when the confirmation is for another file', async () => {
      const { handle, file, workingDir, canUseTool, seen, answers, read, prompts } = await openRead('ask');
      const inside = path.join(workingDir, 'inside.txt');
      await fs.writeFile(inside, 'one');
      answers.push(async () => deny('User denied'));
      await expect(canUseTool('Read', { file_path: file }, { toolUseID: 'reported', blockedPath: inside })).resolves.toMatchObject({ behavior: 'deny' });
      expect(permissionRequests(seen)[0]?.input).toEqual({ file_path: file });
      await handle.setPermissionMode!('auto');
      expect((await read({ file_path: inside })).behavior).toBe('allow');
      expect(prompts()).toBe(1);
      await handle.close();
    });

    it.each([['Read', 'Write'], ['Write', 'Read']] as const)('tracks reads and writes separately (%s then %s)', async (first, second) => {
      const { handle, file, read, declineRead, prompts } = await openRead();
      await declineRead({ file_path: file }, first);
      expect((await read({ file_path: file }, second)).behavior).toBe('allow');
      expect(prompts()).toBe(1);
      await handle.close();
    });

    it('returns to automatic review after an approved read with no earlier refusal', async () => {
      const { handle, file, verdicts, read, prompts } = await openRead();
      verdicts.push('ask');
      expect((await read({ file_path: file })).behavior).toBe('allow');
      expect((await read({ file_path: file, limit: 5 })).behavior).toBe('allow');
      expect(prompts()).toBe(1);
      await handle.close();
    });

    it('starts over for reads once a new user message is delivered', async () => {
      const { handle, file, read, declineRead, prompts, oneTimePrompts } = await openRead();
      await handle.send({ type: 'user', content: 'Set up the project.' });
      await declineRead({ file_path: file });
      await read({ file_path: file, limit: 5 });
      expect(oneTimePrompts()).toBe(1);
      await handle.send({ type: 'user', content: 'Go ahead.' });
      expect((await read({ file_path: file, limit: 9 })).behavior).toBe('allow');
      expect(prompts()).toBe(2);
      await handle.close();
    });
  });

  it('keeps reviewer blocks and Full access unchanged after a refusal', async () => {
    const { handle, verdicts, run, prompts, declineOnce } = await open();
    await declineOnce();
    verdicts.push('block');
    expect(await run()).toMatchObject({ behavior: 'deny', message: expect.stringContaining('Auto-review denied') });
    await handle.setPermissionMode!('bypassPermissions');
    expect((await run()).behavior).toBe('allow');
    expect(prompts()).toBe(1);
    await handle.close();
  });
});
