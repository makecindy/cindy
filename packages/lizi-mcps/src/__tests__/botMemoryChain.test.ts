import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import DatabaseCtor from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({
  testTimeout: process.platform === 'win32' ? 30_000 : 5_000,
  hookTimeout: process.platform === 'win32' ? 30_000 : 10_000,
});

import {
  MakerMemoryManager,
  buildBotMemoryScopeKey,
  buildMemoryScopeKey,
  memoryScopeDirName,
  parseBotMemoryScopeKey,
  type Logger,
  type MemoryRecord,
} from '@cindy/maker-core';

import { createCindyMemoryMcpServer } from '../cindy_memoryMcpServer.js';
import { createLiziMcpProviders } from '../providers.js';
import type { LiziMcpSessionContext } from '../types.js';

const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

const BOT_ID = 'bot-release-helper';
const OTHER_BOT_ID = 'bot-note-taker';
const PROJECT_DIR = path.join(path.sep, 'repo', 'cindy');

const LEARNED_SLUG_PREFIX = 'learned-';

let root: string;
let manager: MakerMemoryManager;
let databases: DatabaseCtor.Database[];

let ownerAvailable = true;
let memoryEnabled = true;

function createManager(independentBots = false): MakerMemoryManager {
  return new MakerMemoryManager({
    basePath: root,
    resolveBasePath: () => (ownerAvailable ? root : null),
    ownerScopeKey: () => (ownerAvailable ? 'local:owner-a:1' : 'local:none:1'),
    reloadEnabled: () => memoryEnabled,
    initialEnabled: memoryEnabled,
    ...(independentBots ? {
      isIndependentScope: (scopeKey: string) => parseBotMemoryScopeKey(scopeKey) !== null,
      resolveStorageDir: (scopeKey: string) => {
        const botId = parseBotMemoryScopeKey(scopeKey);
        return botId ? path.join(root, 'bots', botId, 'memories') : null;
      },
    } : {}),
    sqliteFactory: (filePath) => {
      const database = new DatabaseCtor(filePath);
      databases.push(database);
      return database;
    },
    agents: {},
    logger: noopLogger,
  });
}

beforeEach(async () => {
  ownerAvailable = true;
  memoryEnabled = true;
  databases = [];
  root = await mkdtemp(path.join(tmpdir(), 'bot-memory-chain-'));
  manager = createManager();
});

afterEach(async () => {
  manager.dispose();
  for (const database of databases) expect(database.open).toBe(false);
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error;
  }
});

async function connectBotSession(
  ctx: Partial<LiziMcpSessionContext> & { agentKind: LiziMcpSessionContext['agentKind'] },
  throughProvider = false,
) {
  const sessionContext: LiziMcpSessionContext = {
    workingDir: PROJECT_DIR,
    vendorOptions: {},
    ...ctx,
  } as LiziMcpSessionContext;
  const deps = {
    getManager: () => manager,
    workdir: sessionContext.workingDir,
    getSessionContext: () => sessionContext,
    logger: noopLogger,
  };
  let server: ReturnType<typeof createCindyMemoryMcpServer>;
  if (throughProvider) {
    const provider = createLiziMcpProviders({ memory: deps })
      .find((item) => item.name === 'cindy_memory')!;
    expect(provider.isEnabled?.(sessionContext)).toBe(true);
    expect(provider.isEnabled?.({ ...sessionContext, memoryScopeKey: undefined })).toBe(false);
    const registrationContext: LiziMcpSessionContext = ctx.agentKind === 'claude-code'
      ? sessionContext
      : { agentKind: ctx.agentKind, workingDir: '', getSessionContext: () => sessionContext };
    expect(provider.isEnabled?.(registrationContext)).toBe(true);
    const config = provider.toClaudeSdkConfig(registrationContext) as { instance: typeof server };
    server = config.instance;
  } else {
    server = createCindyMemoryMcpServer(deps);
  }
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'bot-memory-chain', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

type Envelope = { ok: true; data: unknown } | { ok: false; code: string; message: string };

function parseEnvelope(result: unknown): Envelope {
  const content = (result as { content: Array<{ type: string; text: string }> }).content;
  const first = content.find((block) => block.type === 'text');
  if (!first) throw new Error('tool result carried no text block');
  return JSON.parse(first.text) as Envelope;
}

async function modelWritesMemory(
  client: Client,
  args: { type: string; name: string; title: string; description: string; body: string },
): Promise<Envelope> {
  return parseEnvelope(
    await client.callTool({
      name: 'call_tool',
      arguments: { name: 'memory_write', args },
    }),
  );
}

async function readMemoryIndex(scopeKey: string): Promise<string> {
  return (await manager.getStore(scopeKey)).getIndex();
}

async function botMemoryList(botId: string): Promise<MemoryRecord[]> {
  const store = await manager.getStore(buildBotMemoryScopeKey(botId), { skipDisabledCheck: true });
  return store.list();
}

function partition(records: readonly MemoryRecord[]): {
  memories: MemoryRecord[];
  learned: MemoryRecord[];
} {
  const memories: MemoryRecord[] = [];
  const learned: MemoryRecord[] = [];
  for (const record of records) {
    if (record.frontmatter.type === 'digest') continue;
    if (record.slug.startsWith(LEARNED_SLUG_PREFIX)) learned.push(record);
    else memories.push(record);
  }
  return { memories, learned };
}

describe('Cindy Bot 记忆全链(形成 → 存 → 取 → 用 → 删)', () => {
  it.each(['claude-code', 'codex', 'pi'] as const)('keeps %s Bot registration and MCP reads/writes available with global memory off', async (agentKind) => {
    manager.dispose();
    memoryEnabled = false;
    manager = createManager(true);
    const botScope = buildBotMemoryScopeKey(BOT_ID);
    const bot = await connectBotSession({ agentKind, memoryScopeKey: botScope }, true);
    const project = await connectBotSession({ agentKind: 'codex' });
    const record = {
      type: 'user', name: 'independent', title: 'Independent',
      description: 'Bot-owned preference', body: 'Keep answers concise.',
    };
    try {
      expect(await modelWritesMemory(bot.client, record)).toMatchObject({ ok: true });
      const read = await bot.client.callTool({
        name: 'call_tool',
        arguments: { name: 'memory_read', args: { filename: 'user_independent.md' } },
      });
      expect(parseEnvelope(read)).toMatchObject({ ok: true, data: { body: record.body } });
      expect(await readMemoryIndex(botScope)).toContain('user_independent.md');
      expect(existsSync(path.join(root, 'bots', BOT_ID, 'memories', 'user_independent.md'))).toBe(true);
      expect(await modelWritesMemory(project.client, record)).toMatchObject({
        ok: false, code: 'MAKER_MEMORY_NOT_READY',
      });
      expect(existsSync(path.join(root, 'maker-memory'))).toBe(false);

      ownerAvailable = false;
      expect(await modelWritesMemory(bot.client, { ...record, name: 'signed-out' })).toMatchObject({
        ok: false, code: 'MAKER_MEMORY_NOT_READY',
      });
    } finally {
      await bot.cleanup();
      await project.cleanup();
    }
  });

  it('形成/存:模型的一次 memory_write 落进伙伴自己的记忆空间,不进项目记忆', async () => {
    const session = await connectBotSession({
      agentKind: 'claude-code',
      sessionId: 'session-1',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      const written = await modelWritesMemory(session.client, {
        type: 'user',
        name: 'chris-cadence',
        title: 'Chris 的节奏偏好',
        description: '周报只要三条,不要展开',
        body: 'Chris 说过:周报只要三条要点,不要展开叙述。',
      });
      expect(written.ok).toBe(true);
    } finally {
      await session.cleanup();
    }

    const botDir = path.join(root, 'maker-memory', memoryScopeDirName(buildBotMemoryScopeKey(BOT_ID)));
    const projectDir = path.join(root, 'maker-memory', memoryScopeDirName(buildMemoryScopeKey(PROJECT_DIR)));
    expect(existsSync(botDir)).toBe(true);
    expect(existsSync(projectDir)).toBe(false);
    expect(await readdir(botDir)).toEqual(expect.arrayContaining(['user_chris-cadence.md']));

    const projectStore = await manager.getStore(buildMemoryScopeKey(PROJECT_DIR));
    expect(await projectStore.list()).toEqual([]);
  });

  it('存:两个伙伴在同一个项目目录下互不串味', async () => {
    for (const [botId, slug] of [
      [BOT_ID, 'release-notes-shape'],
      [OTHER_BOT_ID, 'meeting-notes-shape'],
    ] as const) {
      const session = await connectBotSession({
        agentKind: 'pi',
        sessionId: `session-${botId}`,
        memoryScopeKey: buildBotMemoryScopeKey(botId),
      });
      try {
        expect(
          (
            await modelWritesMemory(session.client, {
              type: 'project',
              name: slug,
              title: slug,
              description: `${botId} 的做法`,
              body: `${botId} 记下的内容。`,
            })
          ).ok,
        ).toBe(true);
      } finally {
        await session.cleanup();
      }
    }

    expect((await botMemoryList(BOT_ID)).map((r) => r.slug)).toEqual(['release-notes-shape']);
    expect((await botMemoryList(OTHER_BOT_ID)).map((r) => r.slug)).toEqual(['meeting-notes-shape']);
  });

  it('取:下一次会话装配的索引里读得到上一次会话写的记忆', async () => {
    const first = await connectBotSession({
      agentKind: 'codex',
      sessionId: 'session-a',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      await modelWritesMemory(first.client, {
        type: 'feedback',
        name: 'no-emoji',
        title: '别用 emoji',
        description: 'Chris 明确说过不要 emoji',
        body: '**Why:** Chris 说过。\n**How to apply:** 所有回复都不加 emoji。',
      });
    } finally {
      await first.cleanup();
    }

    const index = await readMemoryIndex(buildBotMemoryScopeKey(BOT_ID));
    expect(index).toContain('别用 emoji');
    expect(index).toContain('Chris 明确说过不要 emoji');

    const second = await connectBotSession({
      agentKind: 'codex',
      sessionId: 'session-b',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      const searched = parseEnvelope(
        await second.client.callTool({
          name: 'call_tool',
          arguments: { name: 'memory_search', args: { query: 'emoji' } },
        }),
      );
      expect(searched.ok).toBe(true);
      expect(JSON.stringify((searched as { data: unknown }).data)).toContain('no-emoji');
    } finally {
      await second.cleanup();
    }
  });

  it('用:设置页两个列表读的就是引擎那份,learned- 前缀切分成立', async () => {
    const session = await connectBotSession({
      agentKind: 'claude-code',
      sessionId: 'session-c',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      await modelWritesMemory(session.client, {
        type: 'user',
        name: 'chris-cadence',
        title: 'Chris 的节奏偏好',
        description: '周报只要三条',
        body: '周报只要三条要点。',
      });
      await modelWritesMemory(session.client, {
        type: 'project',
        name: 'learned-weekly-report-shape',
        title: '周报的写法',
        description: '先结论后依据,三条封顶',
        body: '固定用「结论 / 依据 / 下一步」三段。',
      });
    } finally {
      await session.cleanup();
    }

    const records = await botMemoryList(BOT_ID);
    const { memories, learned } = partition(records);
    expect(memories.map((r) => r.frontmatter.title)).toEqual(['Chris 的节奏偏好']);
    expect(learned.map((r) => r.frontmatter.title)).toEqual(['周报的写法']);
    const index = await readMemoryIndex(buildBotMemoryScopeKey(BOT_ID));
    for (const record of records) expect(index).toContain(record.frontmatter.title);
  });

  it('删:单条删除后引擎真没了,下一次会话装配的索引也不再包含', async () => {
    const session = await connectBotSession({
      agentKind: 'claude-code',
      sessionId: 'session-d',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      await modelWritesMemory(session.client, {
        type: 'user',
        name: 'keep-me',
        title: '留着的',
        description: '留着',
        body: '留着。',
      });
      await modelWritesMemory(session.client, {
        type: 'user',
        name: 'delete-me',
        title: '要删的',
        description: '删掉',
        body: '删掉。',
      });
    } finally {
      await session.cleanup();
    }

    const before = await botMemoryList(BOT_ID);
    const target = before.find((record) => record.slug === 'delete-me');
    expect(target).toBeDefined();

    const store = await manager.getStore(buildBotMemoryScopeKey(BOT_ID), { skipDisabledCheck: true });
    await store.delete(target!.filename);

    expect((await botMemoryList(BOT_ID)).map((r) => r.slug)).toEqual(['keep-me']);
    const index = await readMemoryIndex(buildBotMemoryScopeKey(BOT_ID));
    expect(index).not.toContain('要删的');
    expect(index).toContain('留着的');

    const next = await connectBotSession({
      agentKind: 'claude-code',
      sessionId: 'session-e',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      const read = parseEnvelope(
        await next.client.callTool({
          name: 'call_tool',
          arguments: { name: 'memory_read', args: { filename: target!.filename } },
        }),
      );
      expect(read.ok).toBe(false);
      expect((read as { code: string }).code).toBe('NOT_FOUND');
    } finally {
      await next.cleanup();
    }
  });

  it('删:清空后伙伴记忆归零,且不碰另一个伙伴', async () => {
    for (const botId of [BOT_ID, OTHER_BOT_ID]) {
      const session = await connectBotSession({
        agentKind: 'pi',
        sessionId: `session-${botId}`,
        memoryScopeKey: buildBotMemoryScopeKey(botId),
      });
      try {
        await modelWritesMemory(session.client, {
          type: 'user',
          name: 'shared-slug',
          title: `${botId} 的一条`,
          description: '一条',
          body: '内容。',
        });
      } finally {
        await session.cleanup();
      }
    }

    await manager.resetWorkdir(buildBotMemoryScopeKey(BOT_ID));

    expect(await botMemoryList(BOT_ID)).toEqual([]);
    expect(await readMemoryIndex(buildBotMemoryScopeKey(BOT_ID))).not.toContain(`${BOT_ID} 的一条`);
    expect((await botMemoryList(OTHER_BOT_ID)).map((r) => r.slug)).toEqual(['shared-slug']);
  });

  it('回归:ctx 丢了 memoryScopeKey 就会写进项目记忆(这正是修好的那条缝)', async () => {
    const session = await connectBotSession({ agentKind: 'pi', sessionId: 'session-legacy' });
    try {
      await modelWritesMemory(session.client, {
        type: 'user',
        name: 'stray',
        title: '走丢的一条',
        description: '走丢',
        body: '走丢。',
      });
    } finally {
      await session.cleanup();
    }
    expect(await botMemoryList(BOT_ID)).toEqual([]);
    const projectStore = await manager.getStore(buildMemoryScopeKey(PROJECT_DIR));
    expect((await projectStore.list()).map((r) => r.slug)).toEqual(['stray']);
  });

  it('未登录:owner 未就绪时不静默落临时目录,而是明确报 MAKER_MEMORY_NOT_READY', async () => {
    ownerAvailable = false;
    const session = await connectBotSession({
      agentKind: 'claude-code',
      sessionId: 'session-signed-out',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      const written = await modelWritesMemory(session.client, {
        type: 'user',
        name: 'signed-out',
        title: '未登录',
        description: '未登录',
        body: '未登录。',
      });
      expect(written.ok).toBe(false);
      expect((written as { code: string }).code).toBe('MAKER_MEMORY_NOT_READY');
    } finally {
      await session.cleanup();
    }
    expect(existsSync(path.join(root, 'maker-memory'))).toBe(false);

    ownerAvailable = true;
    const back = await connectBotSession({
      agentKind: 'claude-code',
      sessionId: 'session-signed-in',
      memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
    });
    try {
      expect(
        (
          await modelWritesMemory(back.client, {
            type: 'user',
            name: 'signed-in',
            title: '登录后',
            description: '登录后',
            body: '登录后。',
          })
        ).ok,
      ).toBe(true);
    } finally {
      await back.cleanup();
    }
    expect((await botMemoryList(BOT_ID)).map((r) => r.slug)).toEqual(['signed-in']);
  });
});
