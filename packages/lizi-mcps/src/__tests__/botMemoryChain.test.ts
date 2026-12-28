import { existsSync, promises as fs } from 'node:fs';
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
  USER_MEMORY_SCOPE_KEY,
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
const PROJECT_DIR = path.resolve(path.sep, 'repo', 'cindy');

const LEARNED_SLUG_PREFIX = 'learned-';

let root: string;
let manager: MakerMemoryManager;
let databases: DatabaseCtor.Database[];

let ownerAvailable = true;
let memoryEnabled = true;

function createManager(botHome = false, projectDir?: string): MakerMemoryManager {
  return new MakerMemoryManager({
    basePath: root,
    resolveBasePath: () => (ownerAvailable ? root : null),
    ownerScopeKey: () => (ownerAvailable ? 'local:owner-a:1' : 'local:none:1'),
    reloadEnabled: () => memoryEnabled,
    initialEnabled: memoryEnabled,
    isIndependentScope: (scopeKey: string) => parseBotMemoryScopeKey(scopeKey) !== null,
    ...(projectDir ? {
      resolveStorageDir: (scope: string) => scope === projectDir ? path.join(projectDir, '.cindy', 'memory') : null,
    } : {}),
    ...(botHome ? {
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
    expect(existsSync(path.join(root, 'user-memory'))).toBe(false);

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

  it('回归:ctx 丢了 memoryScopeKey 就会写进 Cindy 自己的记忆(这正是修好的那条缝)', async () => {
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
    const userStore = await manager.getStore(USER_MEMORY_SCOPE_KEY);
    expect((await userStore.list()).map((r) => r.slug)).toEqual(['stray']);
    const projectStore = await manager.getStore(buildMemoryScopeKey(PROJECT_DIR));
    expect(await projectStore.list()).toEqual([]);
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

it.each(['edit', 'unlink', 'add', 'writeRaw', 'first search'] as const)(
  'memory_search keeps both scopes readable during read-only native sync after %s', async (operation) => {
    const workdir = path.join(root, 'project');
    manager.dispose();
    manager = createManager(false, workdir);
    const directory = manager.getProjectMemoryDirectory(workdir)!;
    const store = await manager.getStore(workdir);
    const project = databases[0]!;
    const one = { type: 'feedback' as const, name: 'one', title: 'One', description: 'One', body: 'apple' };
    await store.write(one);
    const two = await store.write({ ...one, name: 'two', body: 'banana' });
    await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).write({ ...one, name: 'other' });
    const session = await connectBotSession({ agentKind: 'codex', workingDir: workdir, memoryScopeKey: workdir });
    const search = async (query: string) => parseEnvelope(await session.client.callTool({
      name: 'call_tool', arguments: { name: 'memory_search', args: { query } },
    }));
    try {
      const both = { ok: true, data: { count: 2, hits: expect.arrayContaining([
        expect.objectContaining({ scope: 'project', filename: 'feedback_one.md' }),
        expect.objectContaining({ scope: 'user', filename: 'feedback_other.md' }),
      ]) } };
      if (operation !== 'first search') expect(await search('apple')).toMatchObject(both);
      project.pragma('query_only = ON');
      const file = path.join(directory, two.filename);
      if (operation === 'edit') await fs.writeFile(file, 'replacement');
      if (operation === 'unlink') await fs.unlink(file);
      if (operation === 'add') await fs.writeFile(path.join(directory, 'notes.md'), 'replacement');
      if (operation === 'writeRaw') await store.writeRaw('MEMORY.md', 'Project notes');
      expect(await search('apple')).toMatchObject(both);
      const count = operation === 'edit' || operation === 'unlink' ? 0 : 1;
      expect(await search('banana')).toMatchObject({ ok: true, data: { count } });
      project.pragma('query_only = OFF');
      if (operation === 'edit' || operation === 'add') {
        const filename = operation === 'add' ? 'notes.md' : two.filename;
        expect(await search('replacement')).toMatchObject({ ok: true, data: { hits: [{ scope: 'project', filename }] } });
      }
      expect(await search('banana')).toMatchObject({ ok: true, data: { count } });
      expect(await search('apple')).toMatchObject(both);
    } finally {
      await session.cleanup();
    }
  },
);

describe('Cindy 记忆工具:账号级与项目两份之间的路由', () => {
  let session: Awaited<ReturnType<typeof connectBotSession>>;

  beforeEach(async () => {
    session = await connectBotSession({ agentKind: 'codex', sessionId: 'project-task' });
  });
  afterEach(async () => {
    await session.cleanup();
  });

  async function call(name: string, args: Record<string, unknown>): Promise<Envelope> {
    return parseEnvelope(
      await session.client.callTool({ name: 'call_tool', arguments: { name, args } }),
    );
  }
  const data = (envelope: Envelope) => (envelope as { data: Record<string, unknown> }).data;
  const entry = (type: string, name: string, extra: Record<string, unknown> = {}) => ({
    type, name, title: `title ${name}`, description: `about ${name}`, body: `body of ${name}`, ...extra,
  });
  async function stored(): Promise<{ user: string[]; project: string[] }> {
    const filenames = async (scopeKey: string) =>
      (await (await manager.getStore(scopeKey)).list()).map((r) => r.filename);
    return {
      user: await filenames(USER_MEMORY_SCOPE_KEY),
      project: await filenames(buildMemoryScopeKey(PROJECT_DIR)),
    };
  }

  it('写:user 类默认进账号级,其余默认进项目,显式 scope 优先;list / search 标出每条在哪一份', async () => {
    expect(data(await call('memory_write', entry('user', 'nickname')))).toMatchObject({ scope: 'user' });
    expect(data(await call('memory_write', entry('feedback', 'repo-style')))).toMatchObject({ scope: 'project' });
    expect(data(await call('memory_write', entry('feedback', 'everywhere-style', { scope: 'user' }))))
      .toMatchObject({ scope: 'user' });

    expect(await stored()).toEqual({
      user: ['feedback_everywhere-style.md', 'user_nickname.md'],
      project: ['feedback_repo-style.md'],
    });

    const listed = data(await call('memory_list', {})) as unknown as Array<{ scope: string; filename: string }>;
    expect(listed.map((r) => `${r.scope}:${r.filename}`).sort()).toEqual([
      'project:feedback_repo-style.md',
      'user:feedback_everywhere-style.md',
      'user:user_nickname.md',
    ]);
    const { hits } = data(await call('memory_search', { query: 'style' })) as unknown as {
      hits: Array<{ scope: string; filename: string }>;
    };
    expect(hits.map((h) => `${h.scope}:${h.filename}`).sort()).toEqual([
      'project:feedback_repo-style.md',
      'user:feedback_everywhere-style.md',
    ]);
  });

  it.each([
    ['user', 'project', USER_MEMORY_SCOPE_KEY],
    ['project', 'user', buildBotMemoryScopeKey(BOT_ID)],
  ] as const)('protects %s-only memory when %s is explicitly selected', async (available, unavailable, key) => {
    await session.cleanup();
    session = await connectBotSession({ agentKind: 'codex', sessionId: 'single-scope', memoryScopeKey: key });
    const existing = entry('feedback', 'keep');
    expect(data(await call('memory_write', existing))).toMatchObject({ scope: available });
    const filename = 'feedback_keep.md';
    const store = await manager.getStore(key);
    const before = await store.read(filename);
    for (const [name, args] of [
      ['memory_write', entry('feedback', 'new')],
      ['memory_write', { ...existing, mode: 'update', body: 'changed' }],
      ['memory_write', { ...existing, mode: 'append', body: 'changed' }],
      ['memory_delete', { filename }],
      ['memory_consolidate', { sources: [filename], target: entry('feedback', 'new') }],
    ] as const) {
      expect(await call(name, { ...args, scope: unavailable })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
      expect(await store.read(filename)).toEqual(before);
      expect((await store.list()).map(item => item.filename)).toEqual([filename]);
    }
    expect(data(await call('memory_consolidate', { sources: [filename], target: entry('feedback', 'new') })))
      .toMatchObject({ scope: available, deletedSources: [filename] });
  });

  it.each(['user', 'project'])('preflights every source before merging into %s', async (scope) => {
    for (const side of ['user', 'project']) {
      await call('memory_write', entry('feedback', 'shared', { scope: side, body: side }));
    }
    await call('memory_write', entry('feedback', 'unique', { scope }));
    await call('memory_write', entry('feedback', 'target', { scope }));
    const stores = await Promise.all([manager.getStore(USER_MEMORY_SCOPE_KEY), manager.getStore(PROJECT_DIR)]);
    const snapshot = () => Promise.all(stores.map(async store => Promise.all(
      (await store.list()).map(row => store.read(row.filename)),
    )));
    const before = await snapshot();
    expect(await call('memory_consolidate', {
      scope, sources: ['feedback_unique.md', 'feedback_shared.md'], target: entry('feedback', 'target', { body: 'changed' }),
    })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    expect(await snapshot()).toEqual(before);
    expect(await call('memory_consolidate', {
      scope, sources: ['feedback_unique.md', 'feedback_missing.md'], target: entry('feedback', 'target'),
    })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
  });

  it('updates and consolidates indexed filenames and aliases in their existing scope', async () => {
    await call('memory_write', entry('feedback', 'style', { scope: 'user' }));
    for (const name of ['style', 'feedback_style', 'feedback_style.md']) {
      expect(data(await call('memory_write', entry('feedback', name, { mode: 'update', body: name }))))
        .toMatchObject({ filename: 'feedback_style.md', scope: 'user' });
    }
    await call('memory_write', entry('feedback', 'source'));
    expect(data(await call('memory_consolidate', {
      sources: ['feedback_source.md'], target: entry('feedback', 'feedback_style.md'),
    }))).toMatchObject({ filename: 'feedback_style.md', scope: 'user' });
    expect(await stored()).toEqual({ user: ['feedback_style.md'], project: [] });
  });

  it('新建时带回这份记忆里最近 24 小时保存的其它条目; 更新、另一份记忆、更早的条目不带', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-16T00:00:00.000Z'));
      await call('memory_write', entry('feedback', 'old-rule'));
      vi.setSystemTime(new Date('2026-11-18T00:41:00.000Z'));
      await call('memory_write', entry('feedback', 'report-tmpdir'));
      await call('memory_write', entry('feedback', 'everywhere', { scope: 'user' }));

      vi.setSystemTime(new Date('2026-11-18T04:01:00.000Z'));
      const created = data(await call('memory_write', entry('feedback', 'report-locale')));
      expect(created.savedRecently).toEqual([{ filename: 'feedback_report-tmpdir.md', title: 'title report-tmpdir' }]);

      const updated = data(await call('memory_write', entry('feedback', 'report-locale', { mode: 'update' })));
      expect(updated).not.toHaveProperty('savedRecently');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('传 project 操作另一个项目的记忆', () => {
    const OTHER = buildMemoryScopeKey(path.resolve(path.sep, 'repo', 'other'));
    const seedOther = async () => {
      const other = await manager.getStore(OTHER);
      await other.write(entry('feedback', 'reply-in-chinese', { body: 'other project copy' }) as never);
      await other.write(entry('project', 'only-here') as never);
    };
    const otherFiles = async () => (await (await manager.getStore(OTHER)).list()).map((r) => r.filename);

    it('memory_scopes keeps the listed spelling and marks only the current Windows project alias', async () => {
      const listed = PROJECT_DIR.toUpperCase();
      await seedOther();
      await (await manager.getStore(listed)).write({
        type: 'feedback', name: 'repo-style', title: 'Style', description: 'Style', body: 'Current project',
      });
      const scopes = data(await call('memory_scopes', {}));
      expect(scopes).toHaveLength(3);
      expect(scopes).toEqual(expect.arrayContaining([
        { kind: 'user', project: null, count: 0, current: false },
        { kind: 'project', project: listed, count: 1, current: process.platform === 'win32' },
        { kind: 'project', project: OTHER, count: 2, current: false },
      ]));
      expect(await call('memory_read', { project: PROJECT_DIR, filename: 'feedback_repo-style.md' }))
        .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    });

    it('memory_scopes 列出「关于你」和每个有记忆的项目, 只给位置和条数', async () => {
      await seedOther();
      await call('memory_write', entry('feedback', 'repo-style'));
      expect(data(await call('memory_scopes', {}))).toEqual([
        { kind: 'user', project: null, count: 0, current: false },
        { kind: 'project', project: buildMemoryScopeKey(PROJECT_DIR), count: 1, current: true },
        { kind: 'project', project: OTHER, count: 2, current: false },
      ]);
    });

    it('列出、读取、把一条通用偏好并进「关于你」、删除, 都落在指定的那个项目上', async () => {
      await seedOther();
      await call('memory_write', entry('feedback', 'repo-style'));

      const listed = data(await call('memory_list', { project: OTHER })) as unknown as Array<{ scope: string; filename: string }>;
      expect(listed.map((r) => `${r.scope}:${r.filename}`)).toEqual([
        'project:feedback_reply-in-chinese.md', 'project:project_only-here.md',
      ]);
      expect(data(await call('memory_read', { filename: 'project_only-here.md', project: OTHER })))
        .toMatchObject({ scope: 'project', body: expect.stringContaining('body of only-here') });

      expect(data(await call('memory_consolidate', {
        sources: ['feedback_reply-in-chinese.md'], target: entry('feedback', 'reply-in-chinese'), scope: 'user', project: OTHER,
      }))).toMatchObject({ scope: 'user', filename: 'feedback_reply-in-chinese.md' });
      expect(await otherFiles()).toEqual(['project_only-here.md']);

      expect(data(await call('memory_delete', { filename: 'project_only-here.md', project: OTHER })))
        .toEqual({ deleted: 'project_only-here.md', scope: 'project' });
      expect(await otherFiles()).toEqual([]);
      expect(await stored()).toEqual({ user: ['feedback_reply-in-chinese.md'], project: ['feedback_repo-style.md'] });
    });

    it('不是账号下有记忆的项目: 拒绝, 不为任意路径打开存储', async () => {
      await seedOther();
      const stray = buildMemoryScopeKey(path.resolve(path.sep, 'somewhere', 'else'));
      expect(await call('memory_list', { project: stray })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
      expect(await call('memory_write', { ...entry('feedback', 'planted'), project: stray }))
        .toMatchObject({ ok: false, code: 'NOT_FOUND' });
      expect(existsSync(path.join(root, 'maker-memory', memoryScopeDirName(stray)))).toBe(false);
      expect(await call('memory_list', { project: buildBotMemoryScopeKey(BOT_ID) }))
        .toMatchObject({ ok: false, code: 'NOT_FOUND' });
    });

    it('伙伴任务: 看不到用户有哪些项目, 也换不到别的项目', async () => {
      await seedOther();
      const bot = await connectBotSession({
        agentKind: 'claude-code', sessionId: 'bot-session', memoryScopeKey: buildBotMemoryScopeKey(BOT_ID),
      });
      try {
        for (const [name, args] of [['memory_scopes', {}], ['memory_list', { project: OTHER }]] as const) {
          expect(parseEnvelope(await bot.client.callTool({ name: 'call_tool', arguments: { name, args } })), name)
            .toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
        }
      } finally {
        await bot.cleanup();
      }
    });
  });

  it('读 / 删不传 scope:两份都找,跟着文件所在的那一份走', async () => {
    await call('memory_write', entry('user', 'nickname'));
    await call('memory_write', entry('feedback', 'repo-style'));

    expect(data(await call('memory_read', { filename: 'user_nickname.md' })))
      .toMatchObject({ scope: 'user', body: expect.stringContaining('body of nickname') });
    expect(data(await call('memory_read', { filename: 'feedback_repo-style.md' })))
      .toMatchObject({ scope: 'project', body: expect.stringContaining('body of repo-style') });

    expect(data(await call('memory_delete', { filename: 'user_nickname.md' })))
      .toEqual({ deleted: 'user_nickname.md', scope: 'user' });
    expect(await stored()).toEqual({ user: [], project: ['feedback_repo-style.md'] });
  });

  it('两份里有同名文件:不传 scope 报 INVALID_PARAMS 且什么都不动,指明 scope 后照常', async () => {
    await call('memory_write', entry('feedback', 'style', { body: 'project copy' }));
    await call('memory_write', entry('feedback', 'style', { body: 'user copy', scope: 'user' }));

    for (const tool of ['memory_read', 'memory_delete']) {
      expect(await call(tool, { filename: 'feedback_style.md' }), tool)
        .toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    }
    expect(await stored()).toEqual({ user: ['feedback_style.md'], project: ['feedback_style.md'] });

    expect(data(await call('memory_read', { filename: 'feedback_style.md', scope: 'user' })))
      .toMatchObject({ scope: 'user', body: expect.stringContaining('user copy') });
  });

  it('合并:来源在另一份记忆里时,合并成功后从那一份删掉', async () => {
    await call('memory_write', entry('feedback', 'concise-here'));
    await call('memory_write', entry('feedback', 'concise-everywhere', { scope: 'user' }));

    const merged = await call('memory_consolidate', {
      sources: ['feedback_concise-here.md', 'feedback_concise-everywhere.md'],
      target: entry('user', 'concise'),
    });
    expect(data(merged)).toMatchObject({ scope: 'user', filename: 'user_concise.md' });
    expect([...(data(merged).deletedSources as string[])].sort()).toEqual([
      'feedback_concise-everywhere.md', 'feedback_concise-here.md',
    ]);
    expect(await stored()).toEqual({ user: ['user_concise.md'], project: [] });
  });

  it('合并时只报告实际删除的来源，保留删除失败的来源并继续清理', async () => {
    await call('memory_write', entry('user', 'alpha'));
    await call('memory_write', entry('user', 'beta'));
    const unlink = fs.unlink.bind(fs);
    const fault = vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
      if (path.basename(String(file)) === 'user_alpha.md') throw new Error('private path');
      await unlink(file);
    });
    try {
      const merged = await call('memory_consolidate', {
        sources: ['user_alpha.md', 'user_alpha.md', 'user_beta.md'], target: entry('user', 'gamma'),
      });
      expect(merged).toEqual({ ok: true, data: {
        ok: true, scope: 'user', filename: 'user_gamma.md',
        deletedSources: ['user_beta.md'], retainedSources: ['user_alpha.md'],
      } });
      expect(fault.mock.calls.filter(([file]) => path.basename(String(file)) === 'user_alpha.md')).toHaveLength(1);
    } finally {
      fault.mockRestore();
    }
    expect(data(await call('memory_read', { filename: 'user_alpha.md' }))).toMatchObject({ body: 'body of alpha' });
    expect(await stored()).toEqual({ user: ['user_alpha.md', 'user_gamma.md'], project: [] });
    const index = await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).getIndex();
    expect(index).toContain('user_alpha.md');
    expect(index).not.toContain('user_beta.md');
    expect(index).toContain('user_gamma.md');
    expect(data(await call('memory_search', { query: 'alpha' })).hits).toMatchObject([{ filename: 'user_alpha.md' }]);
    expect(data(await call('memory_search', { query: 'beta' })).hits).toEqual([]);
  });

  it('合并目标落盘后首次索引替换失败，保留来源且新任务和搜索能看到目标，重试可完成清理', async () => {
    await call('memory_write', entry('user', 'alpha'));
    const args = { sources: ['user_alpha.md'], target: entry('user', 'gamma') };
    const rename = fs.rename.bind(fs);
    const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.basename(String(to)) === 'MEMORY.md') throw new Error('index unavailable');
      await rename(from, to);
    });
    try {
      expect(await call('memory_consolidate', args)).toMatchObject({ ok: false });
    } finally {
      fault.mockRestore();
    }
    expect(await stored()).toEqual({ user: ['user_alpha.md', 'user_gamma.md'], project: [] });
    const index = await manager.getPromptIndex(PROJECT_DIR);
    expect(index).toContain('user_alpha.md');
    expect.soft(index).toContain('user_gamma.md');
    expect.soft(data(await call('memory_search', { query: 'gamma' })).hits).toMatchObject([{ filename: 'user_gamma.md' }]);

    expect(data(await call('memory_consolidate', args))).toMatchObject({ deletedSources: ['user_alpha.md'] });
    expect(await stored()).toEqual({ user: ['user_gamma.md'], project: [] });
    expect(await manager.getPromptIndex(PROJECT_DIR)).not.toContain('user_alpha.md');
    expect(data(await call('memory_search', { query: 'alpha' })).hits).toEqual([]);
  });

  it('来源已删除后索引写入失败，删除回执、索引和搜索仍与文件一致', async () => {
    await call('memory_write', entry('user', 'alpha'));
    await call('memory_write', entry('user', 'beta'));
    const rename = fs.rename.bind(fs);
    let failed = false;
    const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!failed && path.basename(String(to)) === 'MEMORY.md' && !existsSync(path.join(path.dirname(String(to)), 'user_beta.md'))) {
        failed = true;
        throw new Error('private index error');
      }
      await rename(from, to);
    });
    try {
      const merged = await call('memory_consolidate', {
        sources: ['user_alpha.md', 'user_beta.md'], target: entry('user', 'gamma'),
      });
      expect(failed).toBe(true);
      expect(merged).toEqual({ ok: true, data: {
        ok: true, scope: 'user', filename: 'user_gamma.md', deletedSources: ['user_alpha.md', 'user_beta.md'],
      } });
    } finally {
      fault.mockRestore();
    }
    expect(await stored()).toEqual({ user: ['user_gamma.md'], project: [] });
    const index = await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).getIndex();
    expect(index).not.toContain('user_beta.md');
    expect(index).toContain('user_gamma.md');
    expect(data(await call('memory_search', { query: 'body' })).hits).toMatchObject([{ filename: 'user_gamma.md' }]);
  });

  it('跨范围合并:另一份里的来源在读取后被并发修改时,保留新版来源而不删除', async () => {
    await call('memory_write', entry('feedback', 'concise-here', { body: 'old project note' }));
    await call('memory_write', entry('feedback', 'concise-everywhere', { scope: 'user', body: 'old user note' }));

    const userStore = await manager.getStore(USER_MEMORY_SCOPE_KEY);
    const projectStore = await manager.getStore(buildMemoryScopeKey(PROJECT_DIR));
    const origConsolidate = userStore.consolidate.bind(userStore);
    const spy = vi.spyOn(userStore, 'consolidate').mockImplementationOnce(async (opts) => {
      await projectStore.write({
        ...entry('feedback', 'concise-here', { body: 'newer concurrent project note' }),
        type: 'feedback',
        mode: 'update',
      });
      return origConsolidate(opts);
    });

    try {
      const merged = await call('memory_consolidate', {
        sources: ['feedback_concise-here.md', 'feedback_concise-everywhere.md'],
        target: entry('user', 'concise', { body: 'merged old content' }),
      });
      expect(data(merged)).toMatchObject({
        scope: 'user',
        filename: 'user_concise.md',
        deletedSources: ['feedback_concise-everywhere.md'],
        retainedSources: ['feedback_concise-here.md'],
      });
      expect(await stored()).toEqual({ user: ['user_concise.md'], project: ['feedback_concise-here.md'] });
      expect(data(await call('memory_read', { filename: 'feedback_concise-here.md', scope: 'project' })))
        .toMatchObject({ body: expect.stringContaining('newer concurrent project note') });
    } finally {
      spy.mockRestore();
    }
  });

  it('跨范围来源已删除后另一份的索引写入失败，合并仍如实返回并保持索引与搜索一致', async () => {
    await call('memory_write', entry('feedback', 'concise-here', { body: 'project note' }));
    const projectDir = path.join(root, 'maker-memory', memoryScopeDirName(buildMemoryScopeKey(PROJECT_DIR)));
    const rename = fs.rename.bind(fs);
    let failed = false;
    const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!failed && path.resolve(path.dirname(String(to))) === path.resolve(projectDir)
        && path.basename(String(to)) === 'MEMORY.md'
        && !existsSync(path.join(projectDir, 'feedback_concise-here.md'))) {
        failed = true;
        throw new Error('private index error');
      }
      await rename(from, to);
    });
    try {
      const merged = await call('memory_consolidate', {
        sources: ['feedback_concise-here.md'],
        target: entry('user', 'concise', { body: 'merged project note' }),
      });
      expect(failed).toBe(true);
      expect(merged).toEqual({ ok: true, data: {
        ok: true, scope: 'user', filename: 'user_concise.md', deletedSources: ['feedback_concise-here.md'],
      } });
    } finally {
      fault.mockRestore();
    }
    expect(await stored()).toEqual({ user: ['user_concise.md'], project: [] });
    const projectStore = await manager.getStore(buildMemoryScopeKey(PROJECT_DIR));
    expect(await projectStore.getIndex()).not.toContain('feedback_concise-here.md');
    expect(await projectStore.search('project note')).toEqual([]);
    expect(data(await call('memory_search', { query: 'project note', scope: 'project' })).hits).toEqual([]);
    expect(data(await call('memory_search', { query: 'merged project note' })).hits)
      .toMatchObject([{ scope: 'user', filename: 'user_concise.md' }]);
  });

  it('跨范围来源删除失败时保留来源并在 retainedSources 中报告', async () => {
    await call('memory_write', entry('feedback', 'concise-here', { body: 'old project note' }));
    const unlink = fs.unlink.bind(fs);
    const fault = vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
      if (path.basename(String(file)) === 'feedback_concise-here.md') throw new Error('private path');
      await unlink(file);
    });
    try {
      const merged = await call('memory_consolidate', {
        sources: ['feedback_concise-here.md'],
        target: entry('user', 'concise', { body: 'merged' }),
      });
      expect(merged).toEqual({ ok: true, data: {
        ok: true, scope: 'user', filename: 'user_concise.md',
        deletedSources: [], retainedSources: ['feedback_concise-here.md'],
      } });
    } finally {
      fault.mockRestore();
    }
    expect(await stored()).toEqual({ user: ['user_concise.md'], project: ['feedback_concise-here.md'] });
    expect(data(await call('memory_read', { filename: 'feedback_concise-here.md' })))
      .toMatchObject({ scope: 'project', body: 'old project note' });
    expect(data(await call('memory_search', { query: 'old project note', scope: 'project' })).hits)
      .toMatchObject([{ filename: 'feedback_concise-here.md' }]);
  });

  it('合并到来源自身时同时保留两份记忆里的并发修改，跳过已消失的来源', async () => {
    for (const name of ['target', 'changed', 'gone', 'remove']) await call('memory_write', entry('user', name));
    await call('memory_write', entry('project', 'other'));
    const user = await manager.getStore(USER_MEMORY_SCOPE_KEY);
    const project = await manager.getStore(buildMemoryScopeKey(PROJECT_DIR));
    const consolidate = user.consolidate.bind(user);
    const race = vi.spyOn(user, 'consolidate').mockImplementationOnce(async (opts) => {
      await user.write({ ...entry('user', 'changed'), type: 'user', mode: 'update', body: 'new user version' });
      await project.write({ ...entry('project', 'other'), type: 'project', mode: 'update', body: 'new project version' });
      await user.delete('user_gone.md');
      return consolidate(opts);
    });
    try {
      const merged = await call('memory_consolidate', {
        sources: ['user_target.md', 'user_changed.md', 'user_gone.md', 'user_remove.md', 'project_other.md'],
        target: entry('user', 'target', { body: 'merged' }),
      });
      expect(data(merged)).toMatchObject({
        filename: 'user_target.md', deletedSources: ['user_remove.md'],
        retainedSources: ['user_changed.md', 'project_other.md'],
      });
      expect(await stored()).toEqual({ user: ['user_changed.md', 'user_target.md'], project: ['project_other.md'] });
      expect((await user.read('user_target.md')).body).toBe('merged');
      expect((await user.read('user_changed.md')).body).toBe('new user version');
      expect((await project.read('project_other.md')).body).toBe('new project version');
    } finally {
      race.mockRestore();
    }
  });

  it('合并来源包含目标的简名时，允许首次创建和原地更新', async () => {
    for (const name of ['alpha', 'beta']) {
      await call('memory_write', entry('user', name));
      const merged = await call('memory_consolidate', {
        sources: ['target', `user_${name}.md`], target: entry('user', 'target', { body: name }),
      });
      expect(data(merged)).toEqual({
        ok: true, scope: 'user', filename: 'user_target.md', deletedSources: [`user_${name}.md`],
      });
      expect((await (await manager.getStore(USER_MEMORY_SCOPE_KEY)).read('user_target.md')).body).toBe(name);
    }
  });

  it.each(['create', 'update'] as const)('合并目标也是来源且被并发 %s 时，拒绝覆盖且不清理其余来源', async (mode) => {
    if (mode === 'update') await call('memory_write', entry('user', 'target'));
    await call('memory_write', entry('user', 'source'));
    const user = await manager.getStore(USER_MEMORY_SCOPE_KEY);
    const consolidate = user.consolidate.bind(user);
    const race = vi.spyOn(user, 'consolidate').mockImplementationOnce(async (opts) => {
      await user.write({ ...entry('user', 'target'), type: 'user', mode, body: 'concurrent edit' });
      return consolidate(opts);
    });
    try {
      expect(await call('memory_consolidate', {
        sources: ['user_target.md', 'user_source.md'], target: entry('user', 'target', { body: 'merged' }),
      })).toMatchObject({ ok: false, message: expect.stringContaining(mode === 'create' ? 'already-exists' : 'version-conflict') });
      expect((await user.read('user_target.md')).body).toBe('concurrent edit');
      expect((await user.read('user_source.md')).body).toBe('body of source');
    } finally {
      race.mockRestore();
    }
  });

  it('合并的目标在两份里都有同名文件:不传 scope 报 INVALID_PARAMS 且什么都不动,指明 scope 后照常', async () => {
    await call('memory_write', entry('feedback', 'style', { body: 'project copy' }));
    await call('memory_write', entry('feedback', 'style', { body: 'user copy', scope: 'user' }));
    await call('memory_write', entry('feedback', 'extra', { body: 'extra' }));

    const args = { sources: ['feedback_extra.md'], target: entry('feedback', 'style', { body: 'merged' }) };
    expect(await call('memory_consolidate', args)).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    expect(await stored()).toEqual({ user: ['feedback_style.md'], project: ['feedback_extra.md', 'feedback_style.md'] });
    expect(data(await call('memory_read', { filename: 'feedback_style.md', scope: 'user' })))
      .toMatchObject({ body: expect.stringContaining('user copy') });

    expect(data(await call('memory_consolidate', { ...args, scope: 'project' })))
      .toMatchObject({ scope: 'project', filename: 'feedback_style.md' });
    expect(await stored()).toEqual({ user: ['feedback_style.md'], project: ['feedback_style.md'] });
  });

  it('memory_read 支持无歧义 _/- 分隔符容错, 同会话未变更去重且支持 force:true 与修改后自动失效', async () => {
    await call('memory_write', entry('feedback', 'response-style', { scope: 'user', body: 'first version' }));

    const first = data(await call('memory_read', { filename: 'feedback_response_style.md' }));
    expect(first).toMatchObject({
      filename: 'feedback_response-style.md',
      scope: 'user',
      body: 'first version',
    });

    const second = data(await call('memory_read', { filename: 'feedback_response-style.md' }));
    expect(second).toMatchObject({
      unchanged: true,
      filename: 'feedback_response-style.md',
      scope: 'user',
    });
    expect(second.body).toBeUndefined();

    const forced = data(await call('memory_read', { filename: 'feedback_response-style.md', force: true }));
    expect(forced).toMatchObject({
      filename: 'feedback_response-style.md',
      body: 'first version',
    });
    expect(forced.unchanged).toBeUndefined();

    await call('memory_write', entry('feedback', 'response-style', {
      scope: 'user', mode: 'update', body: 'second version',
    }));
    const updated = data(await call('memory_read', { filename: 'feedback_response-style.md' }));
    expect(updated).toMatchObject({
      filename: 'feedback_response-style.md',
      body: 'second version',
    });
    expect(updated.unchanged).toBeUndefined();

    const otherSession = await connectBotSession({ agentKind: 'codex', sessionId: 'other-project-task' });
    try {
      const otherRead = data(parseEnvelope(await otherSession.client.callTool({
        name: 'call_tool',
        arguments: { name: 'memory_read', args: { filename: 'feedback_response-style.md' } },
      })));
      expect(otherRead).toMatchObject({ filename: 'feedback_response-style.md', body: 'second version' });
      expect(otherRead.unchanged).toBeUndefined();
    } finally {
      await otherSession.cleanup();
    }
  });

  it('memory_search 支持按 scope (user / project) 精确过滤', async () => {
    await call('memory_write', entry('feedback', 'repo-alpha', { body: 'shared-keyword in project' }));
    await call('memory_write', entry('feedback', 'user-alpha', { scope: 'user', body: 'shared-keyword in user' }));

    const userOnly = data(await call('memory_search', { query: 'shared-keyword', scope: 'user' })) as unknown as {
      hits: Array<{ scope: string; filename: string }>;
    };
    expect(userOnly.hits.map((h) => `${h.scope}:${h.filename}`)).toEqual(['user:feedback_user-alpha.md']);

    const projectOnly = data(await call('memory_search', { query: 'shared-keyword', scope: 'project' })) as unknown as {
      hits: Array<{ scope: string; filename: string }>;
    };
    expect(projectOnly.hits.map((h) => `${h.scope}:${h.filename}`)).toEqual(['project:feedback_repo-alpha.md']);
  });

  it('memory_search keeps both scopes readable while project FTS is read-only and retries on recovery', async () => {
    expect(await call('memory_write', entry('feedback', 'one', { body: 'apple' }))).toMatchObject({ ok: true });
    expect(databases).toHaveLength(1);
    const project = databases[0]!;
    expect(await call('memory_write', entry('user', 'other', { body: 'apple' }))).toMatchObject({ ok: true });
    project.pragma('query_only = ON');
    expect(await call('memory_write', entry('feedback', 'two', { body: 'banana' }))).toMatchObject({ ok: true });
    expect(await call('memory_search', { query: 'apple' })).toMatchObject({
      ok: true,
      data: {
        count: 2,
        hits: expect.arrayContaining([
          expect.objectContaining({ scope: 'project', filename: 'feedback_one.md' }),
          expect.objectContaining({ scope: 'user', filename: 'user_other.md' }),
        ]),
      },
    });
    project.pragma('query_only = OFF');
    expect(data(await call('memory_search', { query: 'banana' })).hits)
      .toMatchObject([{ scope: 'project', filename: 'feedback_two.md' }]);
  });

  it('memory_search preserves the store ranking with and without a scope filter', async () => {
    await call('memory_write', entry('feedback', 'full', { body: '登录' + '填充内容'.repeat(400) + '缓存' }));
    await call('memory_write', entry('feedback', 'partial', { title: '登录速查', body: '登录项' }));
    await call('memory_write', entry('feedback', 'phrase', { scope: 'user', body: '登录 缓存' }));

    const query = '登录 缓存';
    const scoped = data(await call('memory_search', { query, scope: 'project', limit: 2 })) as unknown as {
      hits: Array<{ filename: string; score: number }>;
    };
    expect(scoped.hits.map((hit) => hit.filename)).toEqual(['feedback_full.md', 'feedback_partial.md']);
    expect(scoped.hits[0]!.score).toBeGreaterThan(scoped.hits[1]!.score);
    expect(data(await call('memory_search', { query, limit: 2 }))).toMatchObject({
      hits: [{ filename: 'feedback_phrase.md' }, { filename: 'feedback_full.md' }],
    });
  });

  it('冷项目上只读工具与写 user 记忆都不会建空项目目录, 非法文件名仍报 INVALID_PARAMS', async () => {
    const projectDirPath = path.join(root, 'maker-memory', memoryScopeDirName(buildMemoryScopeKey(PROJECT_DIR)));

    expect(data(await call('memory_list', {}))).toEqual([]);
    expect(data(await call('memory_search', { query: 'nothing' }))).toEqual({ hits: [], count: 0 });
    expect(await call('memory_read', { filename: 'project_missing.md' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await call('memory_read', { filename: '../secret.md' })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    expect(await call('memory_read', { filename: 'badname' })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
    expect(await call('memory_delete', { filename: 'project_missing.md' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(data(await call('memory_scopes', {}))).toEqual([{ kind: 'user', project: null, count: 0, current: false }]);
    expect(data(await call('memory_write', entry('user', 'only-account')))).toMatchObject({ scope: 'user' });

    expect(existsSync(projectDirPath)).toBe(false);
  });

  it('Orca Worker 会话对长期记忆只读 (读/搜正常, 写/删/合并均拒), Orca Lead 照常可写', async () => {
    await call('memory_write', entry('user', 'tone', { body: 'keep concise' }));
    await call('memory_write', entry('project', 'rule', { body: 'use vitest' }));

    const worker = await connectBotSession({
      agentKind: 'codex',
      sessionId: 'orca-worker-1',
      vendorOptions: { orcaRole: 'worker' },
    });
    const workerCall = async (name: string, args: Record<string, unknown>) =>
      parseEnvelope(await worker.client.callTool({ name: 'call_tool', arguments: { name, args } }));
    try {
      expect((data(await workerCall('memory_list', {})) as unknown as unknown[]).length).toBe(2);
      expect(data(await workerCall('memory_read', { filename: 'user_tone.md' }))).toMatchObject({ body: 'keep concise' });
      expect((data(await workerCall('memory_search', { query: 'vitest' })) as { count: number }).count).toBe(1);

      expect(await workerCall('memory_write', entry('project', 'worker-temp'))).toMatchObject({
        ok: false, code: 'INVALID_PARAMS', message: expect.stringContaining('Orca worker'),
      });
      expect(await workerCall('memory_write', entry('user', 'worker-user'))).toMatchObject({
        ok: false, code: 'INVALID_PARAMS',
      });
      expect(await workerCall('memory_delete', { filename: 'project_rule.md' })).toMatchObject({
        ok: false, code: 'INVALID_PARAMS',
      });
      expect(await workerCall('memory_consolidate', {
        sources: ['project_rule.md'], target: entry('project', 'merged'),
      })).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
      expect(await stored()).toEqual({ user: ['user_tone.md'], project: ['project_rule.md'] });
    } finally {
      await worker.cleanup();
    }

    const lead = await connectBotSession({
      agentKind: 'codex',
      sessionId: 'orca-lead-1',
      vendorOptions: { orcaRole: 'lead' },
    });
    try {
      const leadWrite = parseEnvelope(await lead.client.callTool({
        name: 'call_tool',
        arguments: { name: 'memory_write', args: entry('project', 'lead-decision') },
      }));
      expect(leadWrite.ok).toBe(true);
    } finally {
      await lead.cleanup();
    }
  });
});
