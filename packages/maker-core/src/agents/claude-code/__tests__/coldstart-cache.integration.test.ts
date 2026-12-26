import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { ClaudeCodeAgent } from '../index.js';
import { __activeManagedSkillProjectionCountForTests } from '../managed-skill-plugins.js';
import { __clearSubagentDefinitionsCacheForTests } from '../subagent-definitions.js';
import { __clearClaudeRuntimeSkillsCacheForTests } from '../customization-scanner.js';
import { __clearCanonicalGitRootCacheForTests } from '../workspace-settings-guard.js';
import type { Logger } from '../../../interfaces/logger.js';

const repoRoot = fileURLToPath(new URL('../../../../../..', import.meta.url));
const suffix = process.platform === 'win32' ? '.exe' : '';
const claudeBinary = path.join(
  repoRoot,
  'apps',
  'claude-code-bin',
  `${process.platform}-${process.arch}`,
  `claude${suffix}`,
);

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

async function startFakeAnthropicServer(): Promise<number> {
  let msgCount = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url?.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      msgCount += 1;
      const events = [
        {
          type: 'message_start',
          message: {
            id: `msg_${msgCount}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-4-6',
            content: [],
            stop_reason: null,
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK_SHARED_PROJECTION' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } },
        { type: 'message_stop' },
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    });
  });
  liveServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

async function runTurn(
  handle: Awaited<ReturnType<ClaudeCodeAgent['startSession']>>,
  iterator: AsyncIterator<Awaited<ReturnType<ClaudeCodeAgent['startSession']>>['events'] extends () => AsyncIterable<infer E> ? E : never>,
  prompt: string,
): Promise<string> {
  await handle.send({ type: 'user', content: prompt });
  let text = '';
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    const event = next.value;
    if (event.type === 'text') {
      const data = event.data as { text?: string; content?: string };
      text += String(data.text ?? data.content ?? '');
    } else if (event.type === 'done') {
      break;
    } else if (event.type === 'error') {
      throw new Error(`Unexpected session error: ${JSON.stringify(event.data)}`);
    }
  }
  return text;
}

afterEach(async () => {
  await Promise.all(liveHandles.splice(0).map((handle) => handle.close().catch(() => {})));
  await Promise.all(
    liveServers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
  __clearSubagentDefinitionsCacheForTests();
  __clearClaudeRuntimeSkillsCacheForTests();
  __clearCanonicalGitRootCacheForTests();
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe.skipIf(!existsSync(claudeBinary))('ClaudeCodeAgent real binary multi-session cold-start reuse', () => {
  it(
    'runs 3 concurrent real Claude sessions sharing one read-only managed skill projection and reclaims only on final close',
    { timeout: 60_000 },
    async () => {
      const port = await startFakeAnthropicServer();
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-real-cc-opt3-'));
      tempRoots.push(root);
      const repo = path.join(root, 'repo');
      const home = path.join(root, 'claude-home');
      const managedAlpha = path.join(root, 'managed', 'alpha');
      const managedBeta = path.join(root, 'managed', 'beta');
      await Promise.all([
        fs.mkdir(path.join(repo, '.git'), { recursive: true }),
        fs.mkdir(path.join(repo, '.claude', 'agents'), { recursive: true }),
        fs.mkdir(path.join(repo, '.claude', 'skills', 'muted'), { recursive: true }),
        fs.mkdir(home, { recursive: true }),
        fs.mkdir(managedAlpha, { recursive: true }),
        fs.mkdir(managedBeta, { recursive: true }),
      ]);
      await Promise.all([
        fs.writeFile(
          path.join(repo, '.claude', 'agents', 'reviewer.md'),
          '---\nname: reviewer\ndescription: Code review\nmodel: claude-opus-4-6\n---\nBody\n',
        ),
        fs.writeFile(
          path.join(repo, '.claude', 'skills', 'muted', 'SKILL.md'),
          '---\nname: muted\ndescription: Muted\n---\nBody\n',
        ),
        fs.writeFile(
          path.join(managedAlpha, 'SKILL.md'),
          '---\nname: alpha\ndescription: Alpha\n---\nBody\n',
        ),
        fs.writeFile(
          path.join(managedBeta, 'SKILL.md'),
          '---\nname: beta\ndescription: Beta\n---\nBody\n',
        ),
      ]);

      const beforeDirs = new Set(
        (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('cindy-claude-skills-')),
      );

      const makeAgent = () => new ClaudeCodeAgent({
        auth: {
          async getState() {
            return { authenticated: true };
          },
          async triggerLogin() {
            return { authenticated: true };
          },
          async logout() {},
          async getAuthEnv() {
            return {
              ANTHROPIC_API_KEY: 'fixture-only',
              ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
              CLAUDE_CONFIG_DIR: home,
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            };
          },
        },
        runtimeConfig: {
          endpoint: `http://127.0.0.1:${port}`,
          systemPrompt: 'Real binary multi-session test',
        },
        binaryPath: claudeBinary,
        logger: createNoopLogger(),
        getDisabledSkillPaths: () => [path.join(repo, '.claude', 'skills', 'muted')],
        getManagedSkills: async () => [
          {
            kind: 'agent-skill',
            name: 'alpha',
            source: 'skill',
            path: path.join(managedAlpha, 'SKILL.md'),
            enabled: true,
            claudeCommandName: 'cindy:alpha',
          },
          {
            kind: 'agent-skill',
            name: 'beta',
            source: 'skill',
            path: path.join(managedBeta, 'SKILL.md'),
            enabled: true,
            claudeCommandName: 'cindy-ext:beta',
          },
        ],
      });

      const [h1, h2, h3] = await Promise.all([
        makeAgent().startSession({
          sessionId: 'real-cc-1',
          model: 'claude-opus-4-6',
          workingDir: repo,
          permissionMode: 'acceptEdits',
        }),
        makeAgent().startSession({
          sessionId: 'real-cc-2',
          model: 'claude-opus-4-6',
          workingDir: repo,
          permissionMode: 'acceptEdits',
        }),
        makeAgent().startSession({
          sessionId: 'real-cc-3',
          model: 'claude-opus-4-6',
          workingDir: repo,
          permissionMode: 'acceptEdits',
        }),
      ]);
      liveHandles.push(h1, h2, h3);

      const createdDirs = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith('cindy-claude-skills-') && !beforeDirs.has(name),
      );
      expect(createdDirs).toHaveLength(1);
      expect(__activeManagedSkillProjectionCountForTests()).toBe(1);

      const sharedStaging = path.join(os.tmpdir(), createdDirs[0]!);
      expect((await fs.readdir(sharedStaging)).sort()).toEqual(['cindy', 'cindy-ext']);

      const iter1 = h1.events()[Symbol.asyncIterator]();
      const iter2 = h2.events()[Symbol.asyncIterator]();
      const iter3 = h3.events()[Symbol.asyncIterator]();

      const replies = await Promise.all([
        runTurn(h1, iter1, 'ping 1'),
        runTurn(h2, iter2, 'ping 2'),
        runTurn(h3, iter3, 'ping 3'),
      ]);
      for (const reply of replies) {
        expect(reply).toContain('OK_SHARED_PROJECTION');
      }

      await Promise.all([h1.close(), h2.close()]);
      await expect(fs.stat(sharedStaging)).resolves.toBeDefined();
      expect(__activeManagedSkillProjectionCountForTests()).toBe(1);

      const followUp = await runTurn(h3, iter3, 'ping 4 after peer close');
      expect(followUp).toContain('OK_SHARED_PROJECTION');

      await h3.close();
      await expect(
        new Promise<void>((resolve, reject) => {
          const deadline = Date.now() + 3_000;
          const poll = async () => {
            try {
              await fs.stat(sharedStaging);
              if (Date.now() > deadline) reject(new Error('shared staging dir not reclaimed'));
              else setTimeout(() => void poll(), 50);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') resolve();
              else reject(error);
            }
          };
          void poll();
        }),
      ).resolves.toBeUndefined();
      expect(__activeManagedSkillProjectionCountForTests()).toBe(0);
    },
  );
});
