import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { InteractionDecision, InteractionRequest } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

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
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return logger; },
  };
  return logger;
}

function createDeps(): AgentDeps {
  const auth: AuthAdapter = {
    async getState() { return { authenticated: true }; },
    async triggerLogin() { return { authenticated: true }; },
    async logout() {},
    async getAuthEnv() { return {}; },
  };
  return { auth, runtimeConfig: {}, binaryPath: process.execPath, logger: createNoopLogger() };
}

function createFakeQuery() {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
    },
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

type CanUseToolFn = (
  toolName: string,
  input: Record<string, unknown>,
  options: { toolUseID: string; suggestions?: unknown[] },
) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[]; message?: string }>;

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-grant-'));
  tempDirs.push(dir);
  return dir;
}

async function startSession() {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();
  const fakeQuery = createFakeQuery();
  sdkMock.query.mockReturnValue(fakeQuery);
  const agent = new ClaudeCodeAgent(createDeps());
  const handle = await agent.startSession({
    sessionId: 'session-grant',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'default',
  });
  const queryOptions = sdkMock.query.mock.calls.at(-1)?.[0]?.options as { canUseTool?: CanUseToolFn } | undefined;
  if (!queryOptions?.canUseTool) throw new Error('expected sdk query canUseTool');
  return { handle, workingDir, canUseTool: queryOptions.canUseTool };
}

function folderSuggestions(folder: string) {
  const ruleContent = claudeEditFolderRule(folder);
  if (!ruleContent) throw new Error(`no rule for ${folder}`);
  return [{
    type: 'addRules',
    behavior: 'allow',
    destination: 'session',
    rules: [{ toolName: 'Edit', ruleContent }],
  }];
}

afterEach(async () => {
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('ClaudeCodeAgent session folder grant', () => {
  it('keeps asking after a one-off allow', async () => {
    const { handle, workingDir, canUseTool } = await startSession();
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request): Promise<InteractionDecision> => {
      asked.push(request);
      return { kind: 'permission', behavior: 'allow' };
    });
    await canUseTool('Write', { file_path: path.join(workingDir, 'a.txt'), content: 'a' }, { toolUseID: 't-1' });
    await canUseTool('Write', { file_path: path.join(workingDir, 'b.txt'), content: 'b' }, { toolUseID: 't-2' });
    expect(asked).toHaveLength(2);
    await handle.close();
  });

  it('does not ask again for later writes inside the granted folder except on Windows', async () => {
    const windows = process.platform === 'win32';
    const { handle, workingDir, canUseTool } = await startSession();
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request): Promise<InteractionDecision> => {
      asked.push(request);
      const suggestions = request.kind === 'permission' ? request.suggestions : undefined;
      return suggestions
        ? { kind: 'permission', behavior: 'allow', permissionUpdates: suggestions } as InteractionDecision
        : { kind: 'permission', behavior: 'allow' };
    });
    const first = await canUseTool(
      'Write',
      { file_path: path.join(workingDir, 'shared-one.txt'), content: 'first' },
      { toolUseID: 't-1', suggestions: folderSuggestions(workingDir) },
    );
    expect(first.behavior).toBe('allow');
    expect(first.updatedPermissions).toEqual(folderSuggestions(workingDir));
    for (const [index, name] of ['shared-two.txt', 'shared-three.txt'].entries()) {
      const next = await canUseTool(
        'Write',
        { file_path: path.join(workingDir, name), content: name },
        { toolUseID: `t-${index + 2}`, suggestions: folderSuggestions(workingDir) },
      );
      expect(next.behavior, name).toBe('allow');
      if (windows) expect(next.updatedPermissions, name).toEqual(folderSuggestions(workingDir));
      else expect(next.updatedPermissions, name).toBeUndefined();
    }
    expect(asked).toHaveLength(windows ? 3 : 1);
    await handle.close();
  });

  it('still asks for a sibling folder', async () => {
    const { handle, workingDir, canUseTool } = await startSession();
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request): Promise<InteractionDecision> => {
      asked.push(request);
      const suggestions = request.kind === 'permission' ? request.suggestions : undefined;
      return suggestions
        ? { kind: 'permission', behavior: 'allow', permissionUpdates: suggestions } as InteractionDecision
        : { kind: 'permission', behavior: 'allow' };
    });
    await canUseTool(
      'Write',
      { file_path: path.join(workingDir, 'shared-one.txt'), content: 'first' },
      { toolUseID: 't-1', suggestions: folderSuggestions(workingDir) },
    );
    const sibling = path.join(path.dirname(workingDir), `${path.basename(workingDir)}-sibling`);
    const result = await canUseTool(
      'Write',
      { file_path: path.join(sibling, 'other.txt'), content: 'other' },
      { toolUseID: 't-2', suggestions: folderSuggestions(sibling) },
    );
    expect(result.behavior).toBe('allow');
    expect(asked).toHaveLength(2);
    await handle.close();
  });

  it('ignores grants for folders outside the file-edit scope', async () => {
    const { handle, workingDir, canUseTool } = await startSession();
    const asked: InteractionRequest[] = [];
    handle.setInteractionResolver(async (request): Promise<InteractionDecision> => {
      asked.push(request);
      return {
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [{
          type: 'addRules',
          behavior: 'allow',
          destination: 'session',
          rules: [{ toolName: 'Bash', ruleContent: 'npm test' }],
        }],
      } as InteractionDecision;
    });
    await canUseTool('Write', { file_path: path.join(workingDir, 'a.txt') }, { toolUseID: 't-1' });
    await canUseTool('Write', { file_path: path.join(workingDir, 'b.txt') }, { toolUseID: 't-2' });
    expect(asked).toHaveLength(2);
    await handle.close();
  });
});
