/**
 * Issue 11637: 宿主识别行首 `/name` 是否是本会话可派发的命令,靠会话暴露的命令名。
 * 清单来自 SDK 的 supportedCommands()(CLI init 时的 slash_commands),包括
 * `disable-model-invocation: true` 的 Skill —— 模型看不到它,但用户手打 `/name` 能派发。
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';

const sdkMock = vi.hoisted(() => ({ query: vi.fn(), forkSession: vi.fn() }));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: sdkMock.query,
  forkSession: sdkMock.forkSession,
}));

import { ClaudeCodeAgent, readSdkSessionCommands } from '../index.js';

const tempDirs: string[] = [];
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;

function createLogger(): Logger {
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
  return { auth, runtimeConfig: {}, binaryPath: process.execPath, logger: createLogger() };
}

/** 消息流永远挂起:本用例只读命令清单,不起 turn。 */
function createFakeQuery(supportedCommands?: () => Promise<unknown>) {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
    },
    ...(supportedCommands ? { supportedCommands } : {}),
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function startSession(query: ReturnType<typeof createFakeQuery>) {
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-session-commands-'));
  const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-session-commands-'));
  tempDirs.push(configDir, workingDir);
  process.env.CLAUDE_CONFIG_DIR = configDir;
  sdkMock.query.mockReturnValue(query);
  const handle = await new ClaudeCodeAgent(createDeps()).startSession({
    sessionId: 'session-commands',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
  });
  return handle;
}

afterEach(async () => {
  sdkMock.query.mockReset();
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Claude session command names', () => {
  it('lists the names the native session dispatches, including model-hidden skills', async () => {
    const supportedCommands = vi.fn(async () => [
      { name: 'subtask-fork', description: 'user-only skill', argumentHint: '<task>' },
      { name: 'compact', description: 'Compact', argumentHint: '' },
      { description: 'missing name' },
    ]);
    const handle = await startSession(createFakeQuery(supportedCommands));
    await expect(handle.readSessionCommandNames?.()).resolves.toEqual(['subtask-fork', 'compact']);
    await handle.close();
  });

  it('reports nothing when the native session cannot list its commands', async () => {
    const handle = await startSession(createFakeQuery());
    await expect(handle.readSessionCommandNames?.()).resolves.toBeUndefined();
    await handle.close();
  });

  it('reports nothing when reading the list fails', async () => {
    const handle = await startSession(createFakeQuery(async () => {
      throw new Error('CLI exited');
    }));
    await expect(handle.readSessionCommandNames?.()).resolves.toBeUndefined();
    await handle.close();
  });

  it('accepts control objects without a command list', async () => {
    await expect(readSdkSessionCommands({})).resolves.toBeUndefined();
    await expect(readSdkSessionCommands(null)).resolves.toBeUndefined();
  });
});
