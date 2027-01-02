import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import { sanitizeClaudeProjectKey } from '../claude-projects-fs.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

vi.mock('../../shared/image-resizer.js', () => ({
  getDefaultImageResizer: () => ({
    process: vi.fn(async (p: string) => p),
    validateBuffer: vi.fn(async () => true),
  }),
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalIdleTimeout = process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;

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
  return {
    auth,
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createLogger(),
  };
}

function createControlledStream() {
  const items: unknown[] = [];
  let waiter: { resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void } | null =
    null;
  let ended = false;
  const pump = (): void => {
    if (!waiter) return;
    if (items.length > 0) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: false, value: items.shift() });
      return;
    }
    if (ended) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: true, value: undefined });
    }
  };
  return {
    emit(msg: unknown): void {
      items.push(msg);
      pump();
    },
    end(): void {
      ended = true;
      pump();
    },
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve, reject) => {
            waiter = { resolve, reject };
            pump();
          }),
      };
    },
  };
}

function createFakeQuery(stream = createControlledStream()) {
  let closed = false;
  return {
    stream,
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    setPermissionMode: vi.fn(async () => {
      if (closed) throw new Error('ProcessTransport is not ready for writing');
    }),
    setModel: vi.fn(async () => {
      if (closed) throw new Error('ProcessTransport is not ready for writing');
    }),
    applyFlagSettings: vi.fn(async () => {
      if (closed) throw new Error('ProcessTransport is not ready for writing');
    }),
    interrupt: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    close: vi.fn(() => {
      closed = true;
    }),
    rewindFiles: vi.fn(async () => ({
      canRewind: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-extradirs-'));
  tempDirs.push(dir);
  return dir;
}

function createToolServer() {
  let closed = false;
  return {
    close: vi.fn(() => { closed = true; }),
    listTools: () => closed ? [] : ['ping'],
    callTool(name: string) {
      if (closed || name !== 'ping') throw new Error('tool unavailable');
      return 'pong';
    },
  };
}

async function startMcpSession(fingerprinted = true, writableDirs: string[] = []) {
  process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
  process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
  const create = vi.fn(() => ({ type: 'sdk', name: 'custom', instance: createToolServer() }));
  const queries: Array<{
    server: ReturnType<typeof createToolServer>;
    setMcpServers: ReturnType<typeof vi.fn>;
  }> = [];
  sdkMock.query.mockImplementation(({ options }) => {
    const server: ReturnType<typeof createToolServer> = options.mcpServers.custom.instance;
    const query = createFakeQuery();
    const close = query.close;
    query.close = vi.fn(() => {
      server.close();
      close();
    });
    const mounted = { ...query, server, setMcpServers: vi.fn() };
    queries.push(mounted);
    return mounted;
  });
  const provider = {
    name: 'custom',
    getConfigFingerprint: fingerprinted ? () => 'stable' : undefined,
    toClaudeSdkConfig: create,
  };
  const handle = await new ClaudeCodeAgent({ ...createDeps(), mcpProviders: [provider] }).startSession({
    sessionId: 'session-mcp-directories',
    model: 'claude-opus-4-6',
    workingDir: await makeTempDir(),
    writableDirs,
  });
  return { handle, queries, create, provider };
}

afterEach(async () => {
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalIdleTimeout === undefined) delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
  else process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = originalIdleTimeout;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Claude extraDirs mid-session rebuild', () => {
  it.each(['setExtraDirs', 'setWritableDirs'] as const)('keeps tools callable across a %s rebuild', async setter => {
    const dir = await makeTempDir();
    const adding = setter === 'setExtraDirs';
    const { handle, queries, create } = await startMcpSession(adding, adding ? [] : [dir]);
    try {
      await handle[setter]?.(adding ? [] : [dir]);
      await handle.send({ type: 'user', content: 'before' });
      expect(queries).toHaveLength(1);
      const first = queries[0].server;
      expect(first.listTools()).toEqual(['ping']);
      expect(first.callTool('ping')).toBe('pong');
      await handle[setter]?.(adding ? [dir] : []);
      await handle.send({ type: 'user', content: 'after' });
      expect(queries).toHaveLength(2);
      expect(first.listTools()).toEqual([]);
      const second = queries[1].server;
      expect(second.listTools()).toEqual(['ping']);
      expect(second.callTool('ping')).toBe('pong');
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
      expect(queries[1].setMcpServers).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(2);
    } finally {
      await handle.close();
    }
    expect(queries[1].server.listTools()).toEqual([]);
  });

  it('releases an unstarted SDK server and creates a fresh one on rebuild retry', async () => {
    const { handle, queries, create } = await startMcpSession();
    try {
      await handle.setExtraDirs?.([await makeTempDir()]);
      sdkMock.query.mockImplementationOnce(() => { throw new Error('query start failed'); });
      await expect(handle.send({ type: 'user', content: 'fail' })).rejects.toThrow('query start failed');
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.results[1].value.instance.close).toHaveBeenCalledOnce();
      await handle.send({ type: 'user', content: 'retry' });
      expect(queries[1].server.callTool('ping')).toBe('pong');
      expect(create).toHaveBeenCalledTimes(3);
    } finally {
      await handle.close();
    }
  });

  it('discards a late hot-mount result without retiring the rebuilt server', async () => {
    const { handle, queries, create, provider } = await startMcpSession();
    const pending = Promise.withResolvers<void>();
    try {
      provider.getConfigFingerprint = () => 'updated';
      queries[0].setMcpServers.mockReturnValueOnce(pending.promise);
      const sync = handle.syncMcpServers!();
      expect(queries[0].setMcpServers).toHaveBeenCalledOnce();
      const candidate = create.mock.results[1].value.instance;
      await handle.setExtraDirs?.([await makeTempDir()]);
      await handle.send({ type: 'user', content: 'rebuild' });
      pending.resolve();
      await expect(sync).resolves.toEqual({ status: 'unchanged' });
      expect(candidate.close).toHaveBeenCalledOnce();
      expect(queries[1].server.callTool('ping')).toBe('pong');
      await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
      expect(create).toHaveBeenCalledTimes(3);
    } finally {
      pending.resolve();
      await handle.close();
    }
  });

  it.each((['setExtraDirs', 'setWritableDirs'] as const).flatMap((setter) =>
    (['virtual', 'mixed', 'missing-root'] as const).map((scope) => ({ setter, scope })),
  ))('hosted $setter rebuild only exposes virtual directories: $scope', async ({ setter, scope }) => {
    const configDir = await makeTempDir();
    const mirrorRoot = path.join(await makeTempDir(), 'fs');
    const workingDir = path.join(mirrorRoot, 'workspace');
    const initialDir = path.join(mirrorRoot, 'additional', 'dir-0');
    const nextDir = path.join(mirrorRoot, 'additional', 'runtime-0');
    const outsideDir = `${mirrorRoot}-other`;
    await Promise.all([workingDir, initialDir, nextDir, outsideDir].map((dir) => fs.mkdir(dir, { recursive: true })));
    const foreignDirs = scope === 'virtual' ? [] : [outsideDir];
    const extraDirs = [initialDir, ...(setter === 'setExtraDirs' ? foreignDirs : [])];
    const writableDirs = setter === 'setWritableDirs' ? foreignDirs : [];
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
    const sdkSessionId = 'sdk-hosted-extradirs';
    const projectDir = path.join(configDir, 'projects', sanitizeClaudeProjectKey(await fs.realpath(workingDir)));
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, `${sdkSessionId}.jsonl`), '{"type":"summary"}\n', 'utf8');

    const firstQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(firstQuery);
    const handle = await new ClaudeCodeAgent(createDeps()).startSession({
      sessionId: 'session-hosted-extradirs',
      model: 'claude-opus-4-6',
      workingDir,
      resumeSessionId: sdkSessionId,
      extraDirs,
      writableDirs,
      deviceHosted: {
        workingDir,
        extraDirs,
        writableDirs,
        platform: process.platform,
        pathPlatform: process.platform,
        shell: 'bash',
        isGitRepo: false,
        tunnelUrl: 'http://127.0.0.1:4000/t/fixture/',
        tunnelToken: 'fixture',
        mcpServers: [],
        ...(scope === 'missing-root' ? {} : { mirrorRoot }),
      },
    });
    try {
      const initialOptions = sdkMock.query.mock.calls[0][0].options;
      expect.soft(initialOptions.additionalDirectories).toEqual(scope === 'missing-root' ? undefined : [initialDir]);
      expect(initialOptions.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep']));

      await handle[setter]?.([nextDir, ...foreignDirs]);
      expect(sdkMock.query).toHaveBeenCalledTimes(1);
      sdkMock.query.mockReturnValue(createFakeQuery());
      await handle.send({ type: 'user', content: 'inspect the attached directory' });

      expect(sdkMock.query).toHaveBeenCalledTimes(2);
      const rebuiltOptions = sdkMock.query.mock.calls[1][0].options;
      expect(rebuiltOptions.additionalDirectories).toEqual(scope === 'missing-root'
        ? undefined
        : setter === 'setWritableDirs' ? [initialDir, nextDir] : [nextDir]);
      expect(rebuiltOptions.resume).toBe(sdkSessionId);
      expect(rebuiltOptions.forkSession).toBe(true);
      expect(rebuiltOptions.resumeSessionAt).toBeUndefined();
      expect(rebuiltOptions).not.toHaveProperty('fresh');
      expect(rebuiltOptions.disallowedTools).toEqual(initialOptions.disallowedTools);
      expect(firstQuery.close).toHaveBeenCalled();
    } finally {
      await handle.close();
    }
  });

  it.each(['none', 'remove', 'disable', 'enable'] as const)('setExtraDirs rebuild preserves conversation and launch skill preferences: %s', async (change) => {
    const configDir = await makeTempDir();
    const workingDir = await makeTempDir();
    process.env.CLAUDE_CONFIG_DIR = configDir;
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
    const sdkSessionId = 'sdk-live-library';
    const normalized = await fs.realpath(workingDir);
    const projectDir = path.join(configDir, 'projects', sanitizeClaudeProjectKey(normalized));
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, `${sdkSessionId}.jsonl`), '{"type":"summary"}\n', 'utf8');

    const firstQuery = createFakeQuery();
    const closeFirstQuery = firstQuery.close;
    sdkMock.query.mockReturnValue(firstQuery);
    const deps = createDeps();
    const managedDir = path.join(configDir, 'managed', 'example--demo');
    let disabledPaths = change === 'enable' ? [managedDir] : [];
    deps.getDisabledSkillPaths = () => disabledPaths;
    if (change !== 'none') {
      await fs.mkdir(managedDir, { recursive: true });
      await fs.writeFile(path.join(managedDir, 'SKILL.md'), '---\nname: demo\ndescription: Fixture\n---\nBody');
      deps.getManagedSkills = vi.fn(async () => await fs.stat(managedDir).then(() => [{
        kind: 'agent-skill' as const, name: 'demo', source: 'skill' as const,
        path: path.join(managedDir, 'SKILL.md'), claudeCommandName: 'cindy-plugin-example:demo',
      }]).catch(() => []));
    }
    const agent = new ClaudeCodeAgent(deps);
    const handle = await agent.startSession({
      sessionId: 'session-library-extradirs',
      model: 'claude-opus-4-6',
      workingDir,
      resumeSessionId: sdkSessionId,
    });

    if (change === 'remove' || change === 'disable') {
      expect(sdkMock.query.mock.calls[0]?.[0].options.plugins).toHaveLength(1);
    } else {
      expect(sdkMock.query.mock.calls[0]?.[0].options.plugins).toBeUndefined();
    }
    if (change === 'remove') {
      await fs.rm(managedDir, { recursive: true });
    }
    if (change === 'disable') disabledPaths = [managedDir];
    if (change === 'enable') disabledPaths = [];
    const libraryRoot = '/Users/example/libraries/xd-mivo';
    await handle.setExtraDirs?.([libraryRoot], libraryRoot);

    const secondQuery = createFakeQuery();
    sdkMock.query.mockReturnValue(secondQuery);
    await handle.send({ type: 'user', content: 'read the canvas asset' });

    expect(sdkMock.query).toHaveBeenCalledTimes(2);
    const rebuildArgs = sdkMock.query.mock.calls[1]?.[0] as {
      options: Record<string, unknown>;
    };
    expect(rebuildArgs.options.forkSession).toBe(true);
    expect(rebuildArgs.options.resume).toBe(sdkSessionId);
    expect(rebuildArgs.options.additionalDirectories).toEqual([libraryRoot]);
    expect(rebuildArgs.options.resumeSessionAt).toBeUndefined();
    expect(rebuildArgs.options).not.toHaveProperty('fresh');
    expect(closeFirstQuery).toHaveBeenCalled();
    if (change !== 'none') {
      expect(deps.getManagedSkills).toHaveBeenCalledTimes(2);
    }
    if (change === 'disable') {
      expect(rebuildArgs.options.plugins).toHaveLength(1);
    } else {
      expect(rebuildArgs.options.plugins).toBeUndefined();
    }
    const wire = sdkMock.query.mock.calls[1][0].prompt as AsyncIterable<{ message: { content: unknown } }>;
    const next = await wire[Symbol.asyncIterator]().next();
    expect(JSON.stringify(next.value.message.content)).toContain('libraryRoot');
    expect(JSON.stringify(next.value.message.content)).toContain(libraryRoot);


    const source = (await fs.readFile(new URL('../index.ts', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
    expect(source).toContain('pendingRewindTo = durableSdkSessionId');
    expect(source).toContain('directoryGrantRebuild ? {} : { resumeSessionAt: resumeAt }');
    expect(source).toContain('extraDirsCopyFallbackEnabled = false');
    const sendStart = source.indexOf('async send(message: UserMessage');
    const rebuildCallStart = source.indexOf('q = await buildQuery({', sendStart);
    const rebuildCallEnd = source.indexOf('});', rebuildCallStart);
    expect(sendStart).toBeGreaterThan(-1);
    expect(rebuildCallStart).toBeGreaterThan(sendStart);
    expect(rebuildCallEnd).toBeGreaterThan(rebuildCallStart);
    const rebuildCall = source.slice(rebuildCallStart, rebuildCallEnd);
    expect(rebuildCall).toContain('directoryGrantRebuild ? {} : { resumeSessionAt: resumeAt }');
    expect(rebuildCall).toContain('forkSession: true');
    expect(rebuildCall).not.toContain('fresh:');
    const setExtraDirsStart = source.indexOf('async setExtraDirs(');
    const setExtraDirsEnd = source.indexOf('async setWritableDirs(', setExtraDirsStart);
    expect(setExtraDirsStart).toBeGreaterThan(-1);
    expect(setExtraDirsEnd).toBeGreaterThan(setExtraDirsStart);
    const setExtraDirsBody = source.slice(setExtraDirsStart, setExtraDirsEnd);
    expect(setExtraDirsBody).toContain('autoReviewDirectoryGeneration++;');
    expect(setExtraDirsBody).not.toContain('buildQuery(');

    await handle.close();
  });

  it.each(['initial-directory-grant', 'directory-grant', 'rewind', 'rewind-open-transport'] as const)(
    'creates fresh SDK MCP instances on %s query rebuild and still reuses unchanged instances during live syncMcpServers',
    async (trigger) => {
      const configDir = await makeTempDir();
      const workingDir = await makeTempDir();
      const extraDir = await makeTempDir();
      process.env.CLAUDE_CONFIG_DIR = configDir;
      process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
      const sdkSessionId = `sdk-mcp-rebuild-${trigger}`;
      if (trigger !== 'initial-directory-grant') {
        const projectDir = path.join(configDir, 'projects', sanitizeClaudeProjectKey(await fs.realpath(workingDir)));
        await fs.mkdir(projectDir, { recursive: true });
        await fs.writeFile(path.join(projectDir, `${sdkSessionId}.jsonl`), '{"type":"summary"}\n', 'utf8');
      }

      type FakeSdkInstance = { tag: string; closed: boolean; close: ReturnType<typeof vi.fn> };
      const makeInstance = (tag: string): FakeSdkInstance => {
        const inst: FakeSdkInstance = {
          tag,
          closed: false,
          close: vi.fn(() => {
            inst.closed = true;
          }),
        };
        return inst;
      };
      const customInstances: FakeSdkInstance[] = [];
      const builtinInstances: FakeSdkInstance[] = [];

      const createQueryWithMcpTeardown = (sdkClosesMcp: boolean) => {
        let attachedMcp: Record<string, { type?: string; instance?: FakeSdkInstance }> | undefined;
        const base = createFakeQuery();
        const setMcpServers = vi.fn(async () => ({ added: [], removed: [], errors: {} }));
        const mcpServerStatus = vi.fn(async () => []);
        const query = {
          ...base,
          setMcpServers,
          mcpServerStatus,
          close: vi.fn(() => {
            base.close();
            if (sdkClosesMcp && attachedMcp) {
              for (const server of Object.values(attachedMcp)) {
                if (server?.type === 'sdk') server.instance?.close();
              }
            }
          }),
        };
        return {
          query,
          setMcpServers,
          bindMcp(servers: Record<string, { type?: string; instance?: FakeSdkInstance }> | undefined) {
            attachedMcp = servers;
          },
        };
      };

      const first = createQueryWithMcpTeardown(trigger !== 'rewind-open-transport');
      const second = createQueryWithMcpTeardown(true);
      sdkMock.query
        .mockImplementationOnce((args: { options?: { mcpServers?: Record<string, { type?: string; instance?: FakeSdkInstance }> } }) => {
          first.bindMcp(args.options?.mcpServers);
          return first.query;
        })
        .mockImplementationOnce((args: { options?: { mcpServers?: Record<string, { type?: string; instance?: FakeSdkInstance }> } }) => {
          second.bindMcp(args.options?.mcpServers);
          return second.query;
        });

      const deps = createDeps();
      deps.mcpProviders = [
        {
          name: 'custom_http_app',
          getConfigFingerprint: () => 'custom-http-v1',
          toClaudeSdkConfig: () => {
            const instance = makeInstance(`custom-${customInstances.length + 1}`);
            customInstances.push(instance);
            return { type: 'sdk', name: 'custom_http_app', instance };
          },
        },
        {
          name: 'cindy_helper',
          toClaudeSdkConfig: () => {
            const instance = makeInstance(`helper-${builtinInstances.length + 1}`);
            builtinInstances.push(instance);
            return { type: 'sdk', name: 'cindy_helper', instance };
          },
        },
      ];

      const handle = await new ClaudeCodeAgent(deps).startSession({
        sessionId: `session-mcp-rebuild-${trigger}`,
        model: 'claude-opus-4-6',
        workingDir,
        ...(trigger === 'initial-directory-grant' ? {} : { resumeSessionId: sdkSessionId }),
      });
      try {
        expect(customInstances).toHaveLength(1);
        expect(builtinInstances).toHaveLength(1);
        const firstMcp = sdkMock.query.mock.calls[0][0].options.mcpServers as Record<string, { instance?: FakeSdkInstance }>;
        expect(firstMcp.custom_http_app?.instance).toBe(customInstances[0]);
        expect(firstMcp.cindy_helper?.instance).toBe(builtinInstances[0]);

        if (trigger === 'rewind' || trigger === 'rewind-open-transport') {
          await handle.commitRewindFiles?.('user-uuid-1', 'assistant-uuid-0');
        } else {
          await handle.setExtraDirs?.([extraDir]);
        }
        await handle.send({ type: 'user', content: 'list custom mcp tools' });

        expect(sdkMock.query).toHaveBeenCalledTimes(2);
        expect(customInstances[0]!.closed).toBe(true);
        expect(builtinInstances[0]!.closed).toBe(true);
        expect(customInstances).toHaveLength(2);
        expect(builtinInstances).toHaveLength(2);
        const secondMcp = sdkMock.query.mock.calls[1][0].options.mcpServers as Record<string, { instance?: FakeSdkInstance }>;
        expect(secondMcp.custom_http_app?.instance).toBe(customInstances[1]);
        expect(secondMcp.custom_http_app?.instance).not.toBe(customInstances[0]);
        expect(customInstances[1]!.closed).toBe(false);
        expect(secondMcp.cindy_helper?.instance).toBe(builtinInstances[1]);
        expect(secondMcp.cindy_helper?.instance).not.toBe(builtinInstances[0]);
        expect(builtinInstances[1]!.closed).toBe(false);

        await expect(handle.syncMcpServers!()).resolves.toEqual({ status: 'unchanged' });
        expect(second.setMcpServers).not.toHaveBeenCalled();
        expect(customInstances).toHaveLength(2);
        expect(builtinInstances).toHaveLength(2);
        expect(customInstances[1]!.closed).toBe(false);
      } finally {
        await handle.close();
      }
      expect(customInstances[1]!.closed).toBe(true);
      expect(builtinInstances[1]!.closed).toBe(true);
    },
  );
});
