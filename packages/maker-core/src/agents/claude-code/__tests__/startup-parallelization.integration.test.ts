import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const managedPluginsSpy = vi.hoisted(() => ({
  stagingDirs: [] as string[],
  disposals: [] as Promise<void>[],
}));

vi.mock('../managed-skill-plugins.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../managed-skill-plugins.js')>();
  return {
    ...actual,
    prepareManagedSkillPlugins: async (
      ...args: Parameters<typeof actual.prepareManagedSkillPlugins>
    ) => {
      const prepared = await actual.prepareManagedSkillPlugins(...args);
      if (prepared.stagingDir) managedPluginsSpy.stagingDirs.push(prepared.stagingDir);
      const originalDispose = prepared.dispose;
      return {
        ...prepared,
        dispose: () => {
          const pending = originalDispose();
          managedPluginsSpy.disposals.push(pending);
          return pending;
        },
      };
    },
  };
});

import { ClaudeCodeAgent } from '../index.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { MakerMemoryManager } from '../../../memory/manager.js';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../../../../../..', import.meta.url));
const suffix = process.platform === 'win32' ? '.exe' : '';
const claudeBinary =
  process.env.CINDY_TEST_CLAUDE_BINARY ||
  path.join(repoRoot, 'apps', 'claude-code-bin', `${process.platform}-${process.arch}`, `claude${suffix}`);

const tempRoots: string[] = [];
const liveHandles: Awaited<ReturnType<ClaudeCodeAgent['startSession']>>[] = [];
const liveServers: Server[] = [];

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

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function startFakeAnthropicServer() {
  let msgCount = 0;
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      if (req.url?.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 12 }));
        return;
      }
      bodies.push(body);
      msgCount += 1;
      const events = [
        {
          type: 'message_start',
          message: {
            id: `msg_${msgCount}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [],
            stop_reason: null,
            usage: { input_tokens: 12, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: `REAL_BINARY_OK_${msgCount}` },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  liveServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { port, bodies };
}

type SessionHandle = Awaited<ReturnType<ClaudeCodeAgent['startSession']>>;
type SessionEvent = SessionHandle['events'] extends () => AsyncIterable<infer E> ? E : never;

async function runTurn(
  handle: SessionHandle,
  iterator: AsyncIterator<SessionEvent>,
  prompt: string,
): Promise<{ text: string; sdkSessionId?: string }> {
  await handle.send({ type: 'user', content: prompt });
  let text = '';
  let sdkSessionId: string | undefined;
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    const event = next.value;
    if (event.type === 'session_id') {
      if (typeof event.data === 'string' && event.data) sdkSessionId = event.data;
    } else if (event.type === 'text') {
      const data = event.data as { text?: string; content?: string };
      text += String(data.text ?? data.content ?? '');
    } else if (event.type === 'done') {
      break;
    } else if (event.type === 'error') {
      throw new Error(`Unexpected Claude binary error: ${JSON.stringify(event.data)}`);
    }
  }
  return { text, sdkSessionId };
}

afterEach(async () => {
  await Promise.all(liveHandles.splice(0).map((handle) => handle.close().catch(() => {})));
  await Promise.allSettled(managedPluginsSpy.disposals.splice(0));
  managedPluginsSpy.stagingDirs.length = 0;
  await Promise.all(
    liveServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

describe.skipIf(!existsSync(claudeBinary))(
  'ClaudeCodeAgent real binary parallel startup end-to-end',
  () => {
    it(
      'boots real Claude binary with parallel startup, resumes real transcript, and refreshes managed skills on extraDirs rebuild',
      { timeout: 60_000 },
      async () => {
        const { port, bodies } = await startFakeAnthropicServer();
        const workdir = await makeTempDir('cindy-real-bin-repo-');
        const configDir = await makeTempDir('cindy-real-bin-cfg-');
        const extraDir = await makeTempDir('cindy-real-bin-extra-');

        await execFileAsync('git', ['init'], { cwd: workdir });
        await fs.mkdir(path.join(workdir, '.claude', 'agents'), { recursive: true });
        await fs.writeFile(
          path.join(workdir, '.claude', 'agents', 'reviewer.md'),
          '---\nname: reviewer\ndescription: Review code\nmodel: claude-sonnet-4-6\n---\nBody',
        );
        const disabledSkillDir = path.join(workdir, '.claude', 'skills', 'muted-skill');
        await fs.mkdir(disabledSkillDir, { recursive: true });
        await fs.writeFile(
          path.join(disabledSkillDir, 'SKILL.md'),
          '---\nname: muted-skill\ndescription: Muted\n---\nBody',
        );
        const managedSkillDir = path.join(configDir, 'managed', 'learn');
        await fs.mkdir(managedSkillDir, { recursive: true });
        await fs.writeFile(
          path.join(managedSkillDir, 'SKILL.md'),
          '---\nname: learn\ndescription: Managed learn\n---\nBody',
        );

        let proxyReady = false;
        const resolveLocalEndpoint = vi.fn(async () => {
          proxyReady = true;
          return `http://127.0.0.1:${port}`;
        });
        let skillInstalled = true;
        const getManagedSkills = vi.fn(async () =>
          skillInstalled
            ? [
                {
                  kind: 'agent-skill' as const,
                  name: 'learn',
                  source: 'skill' as const,
                  path: path.join(managedSkillDir, 'SKILL.md'),
                  claudeCommandName: 'cindy:learn',
                },
              ]
            : [],
        );
        const makerMemory = {
          getPromptIndex: vi.fn(async () => '# Memory Index\n- REAL_BIN_MEMORY_CANARY'),
        } as unknown as MakerMemoryManager;

        const agent = new ClaudeCodeAgent({
          auth: {
            getState: vi.fn(async (options) =>
              options?.credentialMode === 'provider-oauth' && !proxyReady
                ? { authenticated: false, errorReason: 'proxy_not_ready' }
                : { authenticated: true, authSource: 'api-key' as const },
            ),
            triggerLogin: async () => ({ authenticated: true }),
            logout: async () => {},
            getAuthEnv: async () => ({
              ANTHROPIC_API_KEY: 'sk-real-binary-test',
              CLAUDE_CONFIG_DIR: configDir,
              HOME: configDir,
            }),
          },
          runtimeConfig: {
            endpoint: `http://127.0.0.1:${port}`,
            resolveLocalEndpoint,
            systemPrompt: 'REAL_BIN_HOST_PROMPT',
            answerDeliveryPrompt: 'REAL_BIN_DELIVERY',
            makerMemoryEnabled: true,
          },
          binaryPath: claudeBinary,
          logger: createNoopLogger(),
          makerMemory,
          getDisabledSkillPaths: async () => [disabledSkillDir],
          getManagedSkills,
        });

        managedPluginsSpy.stagingDirs.length = 0;

        const handle1 = await agent.startSession({
          sessionId: 'real-bin-cold-1',
          workingDir: workdir,
          providerId: 'fixture-proxy-provider',
          model: 'claude-sonnet-4-6',
          makerMemoryEnabled: true,
        });
        liveHandles.push(handle1);
        expect(resolveLocalEndpoint).toHaveBeenCalledTimes(1);
        expect(getManagedSkills).toHaveBeenCalledTimes(1);

        const iter1 = handle1.events()[Symbol.asyncIterator]();
        const turn1 = await runTurn(handle1, iter1, 'Say hello from cold start');
        expect(turn1.text).toContain('REAL_BINARY_OK_');
        expect(turn1.sdkSessionId).toBeTruthy();
        expect(bodies.some((b) => b.includes('REAL_BIN_MEMORY_CANARY'))).toBe(true);

        await handle1.close();
        liveHandles.pop();

        const handle2 = await agent.startSession({
          sessionId: 'real-bin-resume-2',
          workingDir: workdir,
          providerId: 'fixture-proxy-provider',
          model: 'claude-sonnet-4-6',
          resumeSessionId: turn1.sdkSessionId,
          makerMemoryEnabled: true,
        });
        liveHandles.push(handle2);
        expect(resolveLocalEndpoint).toHaveBeenCalledTimes(2);
        expect(getManagedSkills).toHaveBeenCalledTimes(2);

        const iter2 = handle2.events()[Symbol.asyncIterator]();
        const turn2 = await runTurn(handle2, iter2, 'Continue resumed session');
        expect(turn2.text).toContain('REAL_BINARY_OK_');

        skillInstalled = false;
        await handle2.setExtraDirs?.([extraDir], extraDir);
        const turn3 = await runTurn(handle2, iter2, 'Continue after extraDirs rebuild');
        expect(turn3.text).toContain('REAL_BINARY_OK_');
        expect(getManagedSkills).toHaveBeenCalledTimes(3);

        await handle2.close();
        liveHandles.pop();
        await Promise.all(managedPluginsSpy.disposals.splice(0));
        for (const dir of new Set(managedPluginsSpy.stagingDirs)) {
          await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      },
    );

    it(
      'starts 3 concurrent real Claude binary sessions in the same repo with zero race and clean teardown',
      { timeout: 60_000 },
      async () => {
        const { port } = await startFakeAnthropicServer();
        const workdir = await makeTempDir('cindy-real-bin-concurrent-repo-');
        const configDir = await makeTempDir('cindy-real-bin-concurrent-cfg-');

        await execFileAsync('git', ['init'], { cwd: workdir });
        const managedSkillDir = path.join(configDir, 'managed', 'learn');
        await fs.mkdir(managedSkillDir, { recursive: true });
        await fs.writeFile(
          path.join(managedSkillDir, 'SKILL.md'),
          '---\nname: learn\ndescription: Shared skill\n---\nBody',
        );

        const resolveLocalEndpoint = vi.fn(async () => `http://127.0.0.1:${port}`);
        const agent = new ClaudeCodeAgent({
          auth: {
            getState: async () => ({ authenticated: true, authSource: 'api-key' as const }),
            triggerLogin: async () => ({ authenticated: true }),
            logout: async () => {},
            getAuthEnv: async () => ({
              ANTHROPIC_API_KEY: 'sk-real-concurrent',
              CLAUDE_CONFIG_DIR: configDir,
              HOME: configDir,
            }),
          },
          runtimeConfig: {
            endpoint: `http://127.0.0.1:${port}`,
            resolveLocalEndpoint,
            makerMemoryEnabled: true,
          },
          binaryPath: claudeBinary,
          logger: createNoopLogger(),
          makerMemory: {
            getPromptIndex: async () => '# Memory Index\n- concurrent test',
          } as unknown as MakerMemoryManager,
          getManagedSkills: async () => [
            {
              kind: 'agent-skill' as const,
              name: 'learn',
              source: 'skill' as const,
              path: path.join(managedSkillDir, 'SKILL.md'),
              claudeCommandName: 'cindy:learn',
            },
          ],
        });

        managedPluginsSpy.stagingDirs.length = 0;
        const handles = await Promise.all(
          ['s1', 's2', 's3'].map((id) =>
            agent.startSession({
              sessionId: `real-concurrent-${id}`,
              workingDir: workdir,
              providerId: 'fixture-proxy-provider',
              model: 'claude-sonnet-4-6',
              makerMemoryEnabled: true,
            }),
          ),
        );
        liveHandles.push(...handles);

        expect(resolveLocalEndpoint).toHaveBeenCalledTimes(3);

        const results = await Promise.all(
          handles.map((handle, idx) =>
            runTurn(handle, handle.events()[Symbol.asyncIterator](), `Hello concurrent ${idx}`),
          ),
        );
        for (const result of results) {
          expect(result.text).toContain('REAL_BINARY_OK_');
        }

        await Promise.all(handles.map((handle) => handle.close()));
        liveHandles.length = 0;
        await Promise.all(managedPluginsSpy.disposals.splice(0));
        for (const dir of new Set(managedPluginsSpy.stagingDirs)) {
          await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      },
    );
  },
);
