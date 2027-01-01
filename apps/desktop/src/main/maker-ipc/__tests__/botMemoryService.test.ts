import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_MEMORY_CONFIG,
  loadMemoryContext,
  MakerMemoryManager,
  MemoryError,
  MemoryStorage,
  type Logger,
  type MakerMemoryStore,
  type SearchHit,
} from '@cindy/maker-core';

import { BOT_MEMORY_CHANGED } from '../../../shared/botMemory';
import { importFailureCode } from '../../bot-import/types.js';
import { botMemoryEntryResourceId, createBotRemoteMemoryEditor } from '../../localDb/ipc/botRemoteMemory.js';
import { createBotRemoteSettingsResource } from '../../localDb/ipc/botRemoteSettingsResource.js';
import { botMemoryDescriptionFromBody, createBotMemoryService } from '../botMemoryService';
import { createMakerMemoryEntriesService } from '../makerMemoryEntriesService';

const dateOf = (version: string) => version.replace(/(\.\d{3})\d+/, '$1');

let dir = '';
let storage: MemoryStorage;
let hits: SearchHit[];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bot-memory-svc-'));
  storage = new MemoryStorage(dir, DEFAULT_MEMORY_CONFIG);
  hits = [];
  await storage.write({
    type: 'feedback',
    name: 'verify-before-claiming',
    title: '说结论前核实',
    description: '先核实再陈述事实',
    body: '回复前主动核实事实。\n\n- 没有核实的内容标注待验证；\n- 已有证据可以复用。',
  });
  await storage.write({
    type: 'digest',
    name: 'pi-compaction-1',
    title: 'internal digest',
    description: 'dropped context',
    body: 'summary',
  });
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function setup(options: { bot?: { canonicalSessionId: string | null; scopeKey?: string } | null } = {}) {
  const store = {
    list: () => storage.list(),
    readCoreMemory: () => storage.readCoreMemory(),
    read: (filename: string) => storage.read(filename),
    write: (opts: Parameters<MemoryStorage['write']>[0]) => storage.write(opts),
    update: (...args: Parameters<MemoryStorage['update']>) => storage.update(...args),
    delete: (...args: Parameters<MemoryStorage['delete']>) => storage.delete(...args),
    search: vi.fn(async () => hits),
  } as unknown as MakerMemoryStore;
  const timers: Array<() => void> = [];
  const requestRefresh = vi.fn(async () => true);
  const getStore = vi.fn(async (_scopeKey: string) => store);
  const service = createBotMemoryService({
    getStore,
    readBot: async () => (options.bot === undefined ? { canonicalSessionId: 'session-1' } : options.bot),
    requestRefresh,
    setTimer: (callback) => {
      timers.push(callback);
      return timers.length;
    },
    clearTimer: (handle) => {
      timers[(handle as number) - 1] = () => {};
    },
  });
  const flushTimers = () => timers.splice(0).forEach((run) => run());
  return { service, store, requestRefresh, flushTimers, getStore };
}

describe('bot memory service', () => {
  it('lists curated memories only, with a plain-text preview', async () => {
    const { service } = setup();
    const entries = await service.list('bot-1');
    expect(entries).toEqual([
      expect.objectContaining({
        filename: 'feedback_verify-before-claiming.md',
        type: 'feedback',
        title: '说结论前核实',
        preview: '回复前主动核实事实。 没有核实的内容标注待验证； 已有证据可以复用。',
      }),
    ]);
  });

  it('reads a project-mode teammate\'s memory from its project', async () => {
    const { service, getStore } = setup({ bot: { canonicalSessionId: 'session-1', scopeKey: '/bots/bot-1/workspace' } });
    await service.list('bot-1');
    expect(getStore).toHaveBeenCalledWith('/bots/bot-1/workspace');
    const classic = setup();
    await classic.service.list('bot-1');
    expect(classic.getStore).toHaveBeenCalledWith('bot:bot-1');
  });

  it('shows saved V2 core-only memory that is loaded in a new session, without displaying the V1 derived index or an empty core', async () => {
    const v2Workspace = path.join(dir, 'v2', 'workspace');
    const emptyWorkspace = path.join(dir, 'empty', 'workspace');
    const v2Dir = path.join(v2Workspace, '.cindy', 'memory');
    const emptyDir = path.join(emptyWorkspace, '.cindy', 'memory');
    await fs.mkdir(v2Dir, { recursive: true });
    const core = '# Core memory\n- Synthetic preference: reply with violet-pineapple.';
    await fs.writeFile(path.join(v2Dir, 'MEMORY.md'), core);
    const logger: Logger = {
      trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger,
    };
    for (const emptyCore of [null, '   \n', '_(empty — no memories saved yet for this workdir)_']) {
      if (emptyCore !== null) await fs.writeFile(path.join(emptyDir, 'MEMORY.md'), emptyCore);
      const manager = new MakerMemoryManager({
        basePath: dir,
        sqliteFactory: file => new Database(file),
        agents: {},
        logger,
        initialEnabled: true,
        resolveStorageDir: scope => scope === 'bot:classic' ? dir : scope === v2Workspace ? v2Dir : scope === emptyWorkspace ? emptyDir : null,
      });
      try {
        const service = createBotMemoryService({
          readBot: async botId => ({
            canonicalSessionId: null,
            ...(botId === 'classic' ? {} : { scopeKey: botId === 'v2' ? v2Workspace : emptyWorkspace }),
          }),
          getStore: scope => manager.getStore(scope),
          requestRefresh: vi.fn(),
        });
        expect((await loadMemoryContext({ scopeKey: v2Workspace, manager })).index).toContain(core);
        const local = { includeCoreMemory: true };
        expect((await service.list('classic', undefined, local)).map(record => record.filename)).toEqual(['feedback_verify-before-claiming.md']);
        expect(await service.list('empty', undefined, local)).toEqual([]);
        expect(await service.list('v2')).toEqual([]);
        expect(await service.list('v2', undefined, local)).toEqual([expect.objectContaining({
          filename: 'MEMORY.md', title: 'Core memory', preview: 'Core memory Synthetic preference: reply with violet-pineapple.',
        })]);
        expect(await service.read('v2', 'MEMORY.md')).toMatchObject({ body: core });
        expect(await service.list('v2', 'violet-pineapple', local)).toEqual([]);
        const bind = vi.fn();
        const remote = createBotRemoteMemoryEditor({ owner: () => 'fixture', assertOwner: () => {}, memory: service }, bind);
        const request = { botId: 'v2', botName: 'Fixture', primitives: ['form'] };
        const context = { controllerDeviceId: 'fixture-phone' };
        expect((await remote(context, request)).blocks).toEqual([]);
        const entry = botMemoryEntryResourceId('v2', 'MEMORY.md').split('/').at(-1);
        await expect(remote(context, { ...request, entry })).rejects.toThrow('Memory not found');
        expect(bind).not.toHaveBeenCalled();
        expect(await service.list('empty', undefined, local)).toEqual([]);
        expect(await fs.readFile(path.join(v2Dir, 'MEMORY.md'), 'utf8')).toBe(core);
      } finally {
        manager.dispose();
      }
    }
  });

  it.each([undefined, '/project'])('searches through the store and skips internal or vanished hits (scope %s)', async (scopeKey) => {
    const { service, store } = setup({ bot: { canonicalSessionId: null, scopeKey } });
    const coreRead = vi.spyOn(store, 'readCoreMemory');
    hits = [
      { filename: 'digest_pi-compaction-1.md', type: 'digest', title: '', snippet: '', score: 0 },
      { filename: 'user_missing.md', type: 'user', title: '', snippet: '', score: 0 },
      { filename: 'feedback_verify-before-claiming.md', type: 'feedback', title: '', snippet: '', score: 0 },
    ];
    const entries = await service.list('bot-1', ' 核实 ', { includeCoreMemory: true });
    expect(store.search).toHaveBeenCalledWith('核实', { limit: 50, excludeTypes: ['digest'] });
    expect(coreRead).not.toHaveBeenCalled();
    expect(entries.map((entry) => entry.filename)).toEqual(['feedback_verify-before-claiming.md']);
  });

  it('keeps readable V2 topic memories available if the core file cannot be read, without suppressing scope errors', async () => {
    const v2Storage = new MemoryStorage(dir, DEFAULT_MEMORY_CONFIG, undefined, true);
    await fs.writeFile(path.join(dir, 'MEMORY.md'), '# Core\n- private fixture');
    const readFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
      if (args[0] === path.join(dir, 'MEMORY.md')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return readFile(...args);
    });
    const { service, store } = setup({ bot: { canonicalSessionId: null, scopeKey: '/project' } });
    const coreRead = vi.spyOn(store, 'readCoreMemory').mockImplementation(() => v2Storage.readCoreMemory());
    try {
      expect((await service.list('bot-1')).map(item => item.filename)).toEqual(['feedback_verify-before-claiming.md']);
      expect(coreRead).not.toHaveBeenCalled();
      expect((await service.list('bot-1', undefined, { includeCoreMemory: true })).map(item => item.filename)).toEqual(['feedback_verify-before-claiming.md']);
      hits = [{ filename: 'feedback_verify-before-claiming.md', type: 'feedback', title: '', snippet: '', score: 0 }];
      expect((await service.list('bot-1', '核实')).map(item => item.filename)).toEqual(['feedback_verify-before-claiming.md']);
      coreRead.mockRejectedValueOnce(new MemoryError('not-ready', 'owner changed'));
      await expect(service.list('bot-1', undefined, { includeCoreMemory: true })).rejects.toThrow('[PRECONDITION_FAILED]');
    } finally {
      spy.mockRestore();
      coreRead.mockRestore();
    }
  });

  it('rejects unknown teammates and internal memories', async () => {
    await expect(setup({ bot: null }).service.list('bot-x')).rejects.toThrow('[NOT_FOUND]');
    await expect(setup().service.read('bot-1', 'digest_pi-compaction-1.md')).rejects.toThrow('[INVALID_PARAMS]');
    await expect(setup().service.read('bot-1', '../MEMORY.md')).rejects.toThrow('[INVALID_PARAMS]');
  });

  it('updates title and body, refreshing the summary from the new first sentence', async () => {
    const { service, requestRefresh, flushTimers } = setup();
    const current = await service.read('bot-1', 'feedback_verify-before-claiming.md');
    const saved = await service.update({
      botId: 'bot-1',
      filename: current.filename,
      title: '  先核实再说  ',
      body: '区分已实现、已验证与已合并。其余照旧。',
      expectedUpdatedAt: current.updatedAt,
    });
    expect(saved).toMatchObject({ title: '先核实再说', body: '区分已实现、已验证与已合并。其余照旧。' });
    const record = await storage.read(current.filename);
    expect(record.frontmatter.description).toBe('区分已实现、已验证与已合并。');
    expect(await storage.getIndex()).toContain('先核实再说');
    expect(requestRefresh).not.toHaveBeenCalled();
    flushTimers();
    expect(requestRefresh).toHaveBeenCalledWith('session-1');
  });

  it('keeps the existing summary when only the title changes', async () => {
    const { service } = setup();
    const current = await service.read('bot-1', 'feedback_verify-before-claiming.md');
    await service.update({ ...current, botId: 'bot-1', title: '新标题', expectedUpdatedAt: current.updatedAt });
    expect((await storage.read(current.filename)).frontmatter.description).toBe('先核实再陈述事实');
  });

  it('refuses to overwrite or delete a memory the teammate changed meanwhile', async () => {
    const { service, requestRefresh, flushTimers } = setup();
    const opened = await service.read('bot-1', 'feedback_verify-before-claiming.md');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await storage.write({
      type: 'feedback',
      name: 'verify-before-claiming',
      title: '伙伴改过',
      description: '伙伴改过',
      body: '伙伴改过的正文',
      mode: 'update',
    });
    const conflict = `[PRECONDITION_FAILED] ${BOT_MEMORY_CHANGED}`;
    await expect(
      service.update({ botId: 'bot-1', filename: opened.filename, title: 'mine', body: 'mine', expectedUpdatedAt: opened.updatedAt }),
    ).rejects.toThrow(conflict);
    await expect(
      service.delete({ botId: 'bot-1', filename: opened.filename, expectedUpdatedAt: opened.updatedAt }),
    ).rejects.toThrow(conflict);
    expect((await storage.read(opened.filename)).body).toBe('伙伴改过的正文');
    flushTimers();
    expect(requestRefresh).not.toHaveBeenCalled();
  });

  it('edits legacy double-prefix memories without renaming or changing another shard', async () => {
    const original = 'feedback_verify-before-claiming.md';
    const legacy = 'feedback_feedback_verify-before-claiming.md';
    await fs.copyFile(path.join(dir, original), path.join(dir, legacy));
    const { service } = setup();
    const current = await service.read('bot-1', legacy);
    await service.update({ ...current, botId: 'bot-1', title: 'Legacy edit', expectedUpdatedAt: current.updatedAt });
    expect((await storage.read(legacy)).frontmatter.title).toBe('Legacy edit');
    expect((await storage.read(original)).frontmatter.title).toBe('说结论前核实');
    expect(await storage.getIndex()).toContain(`[${legacy}] Legacy edit`);
  });

  it('does not open a store after the initiating account changes during the profile read', async () => {
    const getStore = vi.fn();
    const service = createBotMemoryService({
      getStore,
      readBot: async () => ({ canonicalSessionId: 'old', assertCurrent: () => { throw new Error('account changed'); } }),
      requestRefresh: vi.fn(),
    });
    await expect(service.list('bot-1')).rejects.toThrow('account changed');
    expect(getStore).not.toHaveBeenCalled();
  });

  it('validates title and body limits before writing', async () => {
    const { service } = setup();
    const current = await service.read('bot-1', 'feedback_verify-before-claiming.md');
    const base = { botId: 'bot-1', filename: current.filename, expectedUpdatedAt: current.updatedAt };
    await expect(service.update({ ...base, title: ' ', body: 'x' })).rejects.toThrow('[INVALID_PARAMS]');
    await expect(service.update({ ...base, title: 'x'.repeat(101), body: 'x' })).rejects.toThrow('[INVALID_PARAMS]');
    await expect(service.update({ ...base, title: 'x', body: '字'.repeat(3000) })).rejects.toThrow('[INVALID_PARAMS]');
    expect((await storage.read(current.filename)).body).toBe(current.body);
  });

  it('deletes after the version check and coalesces the runtime refresh', async () => {
    const { service, requestRefresh, flushTimers } = setup();
    const current = await service.read('bot-1', 'feedback_verify-before-claiming.md');
    await service.update({ ...current, botId: 'bot-1', title: '改一次', expectedUpdatedAt: current.updatedAt });
    const updated = await service.read('bot-1', current.filename);
    await service.delete({ botId: 'bot-1', filename: current.filename, expectedUpdatedAt: updated.updatedAt });
    await expect(storage.read(current.filename)).rejects.toThrow();
    expect(await service.list('bot-1')).toEqual([]);
    flushTimers();
    expect(requestRefresh).toHaveBeenCalledTimes(1);
  });

  it('skips the runtime refresh for teammates without a main task', async () => {
    const { service, requestRefresh, flushTimers } = setup({ bot: { canonicalSessionId: null } });
    const current = await service.read('bot-1', 'feedback_verify-before-claiming.md');
    await service.delete({ botId: 'bot-1', filename: current.filename, expectedUpdatedAt: current.updatedAt });
    flushTimers();
    expect(requestRefresh).not.toHaveBeenCalled();
  });
});

describe('Cindy memory entries service', () => {
  const PROJECT = path.join(os.tmpdir(), 'cindy-memory-project');
  const FILE = 'feedback_verify-before-claiming.md';

  function setupEntries(options: { owner?: () => void; taskScopeKey?: string | null } = {}) {
    const store = {
      list: () => storage.list(),
      read: (filename: string) => storage.read(filename),
      update: (...args: Parameters<MemoryStorage['update']>) => storage.update(...args),
      delete: (...args: Parameters<MemoryStorage['delete']>) => storage.delete(...args),
      search: vi.fn(async () => hits),
    } as unknown as MakerMemoryStore;
    const getStore = vi.fn<(scopeKey: string, opts?: { skipDisabledCheck?: boolean }) => Promise<MakerMemoryStore>>(
      async () => store,
    );
    const listScopes = vi.fn(async () => [
      { scopeKey: 'user:account', kind: 'user' as const, count: 0 },
      { scopeKey: PROJECT, kind: 'project' as const, count: 1 },
      { scopeKey: 'ssh:build%20box:/srv/app', kind: 'project' as const, count: 2 },
    ]);
    const service = createMakerMemoryEntriesService({
      getManager: () => ({ listScopes, getStore }),
      resolveTaskScopeKey: async () => options.taskScopeKey ?? null,
      captureOwner: () => ({ assertCurrent: options.owner ?? (() => {}) }),
    });
    return { service, getStore };
  }

  it('lists the account scope first, then projects with a folder name, path and SSH host', async () => {
    expect(await setupEntries().service.scopes()).toEqual({
      scopes: [
        { scopeKey: 'user:account', kind: 'user', count: 0 },
        { scopeKey: PROJECT, kind: 'project', count: 1, name: 'cindy-memory-project', path: PROJECT },
        { scopeKey: 'ssh:build%20box:/srv/app', kind: 'project', count: 2, name: 'app', path: '/srv/app', host: 'build box' },
      ],
      taskScopeKey: null,
    });
  });

  it('points a task at its project only when that project is one of the listed scopes', async () => {
    const task = { workingDir: path.join(PROJECT, 'packages', 'app') };
    expect((await setupEntries({ taskScopeKey: PROJECT }).service.scopes(task)).taskScopeKey).toBe(PROJECT);
    const unlisted = path.join(os.tmpdir(), 'no-memories-yet');
    expect((await setupEntries({ taskScopeKey: unlisted }).service.scopes(task)).taskScopeKey).toBeNull();
    await expect(setupEntries().service.scopes({ workingDir: 'relative/dir' })).rejects.toThrow('[INVALID_PARAMS]');
  });

  it('uses the listed project key for a Windows task alias without accepting the alias for direct reads', async () => {
    const alias = PROJECT.toUpperCase().split(path.sep).join('/');
    const { service, getStore } = setupEntries({ taskScopeKey: alias });
    const { taskScopeKey } = await service.scopes({ workingDir: alias });
    expect(taskScopeKey).toBe(process.platform === 'win32' ? PROJECT : null);
    await expect(service.read(alias, FILE)).rejects.toThrow('[NOT_FOUND]');
    expect(getStore).not.toHaveBeenCalled();
    if (process.platform === 'win32') {
      expect((await service.read(taskScopeKey, FILE)).filename).toBe(FILE);
      expect(getStore).toHaveBeenCalledWith(PROJECT, { skipDisabledCheck: true });
    }
  });

  it('reads, edits and deletes a memory of a listed scope even while memory is switched off', async () => {
    const { service, getStore } = setupEntries();
    expect((await service.list(PROJECT)).map((entry) => entry.filename)).toEqual([FILE]);
    const opened = await service.read(PROJECT, FILE);
    const saved = await service.update({
      scopeKey: PROJECT,
      filename: FILE,
      title: '先核实再说',
      body: '区分已实现与已验证。其余照旧。',
      expectedUpdatedAt: opened.updatedAt,
    });
    expect(saved).toMatchObject({ title: '先核实再说', body: '区分已实现与已验证。其余照旧。' });
    expect((await storage.read(FILE)).frontmatter.description).toBe('区分已实现与已验证。');
    await service.delete({ scopeKey: PROJECT, filename: FILE, expectedUpdatedAt: saved.updatedAt });
    await expect(storage.read(FILE)).rejects.toThrow();
    expect(getStore.mock.calls.every(([key, opts]) => key === PROJECT && opts?.skipDisabledCheck === true)).toBe(true);
  });

  it('never opens a store for a scope key that is not listed', async () => {
    const { service, getStore } = setupEntries();
    const stray = path.join(os.tmpdir(), 'somewhere-else');
    const version = (await storage.read(FILE)).frontmatter.updatedAt;
    await expect(service.list(stray)).rejects.toThrow('[NOT_FOUND]');
    await expect(service.read(stray, FILE)).rejects.toThrow('[NOT_FOUND]');
    await expect(
      service.update({ scopeKey: stray, filename: FILE, title: 't', body: 'b', expectedUpdatedAt: version }),
    ).rejects.toThrow('[NOT_FOUND]');
    await expect(
      service.delete({ scopeKey: stray, filename: FILE, expectedUpdatedAt: version }),
    ).rejects.toThrow('[NOT_FOUND]');
    await expect(service.list(undefined)).rejects.toThrow('[INVALID_PARAMS]');
    expect(getStore).not.toHaveBeenCalled();
    expect((await storage.read(FILE)).frontmatter.title).toBe('说结论前核实');
  });

  it('refuses to overwrite or delete a memory a task changed after it was opened', async () => {
    const { service } = setupEntries();
    const opened = await service.read(PROJECT, FILE);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await storage.write({
      type: 'feedback',
      name: 'verify-before-claiming',
      title: '任务改过',
      description: '任务改过',
      body: '任务改过的正文',
      mode: 'update',
    });
    const conflict = `[PRECONDITION_FAILED] ${BOT_MEMORY_CHANGED}`;
    await expect(
      service.update({ scopeKey: PROJECT, filename: FILE, title: 'mine', body: 'mine', expectedUpdatedAt: opened.updatedAt }),
    ).rejects.toThrow(conflict);
    await expect(
      service.delete({ scopeKey: PROJECT, filename: FILE, expectedUpdatedAt: opened.updatedAt }),
    ).rejects.toThrow(conflict);
    expect((await storage.read(FILE)).body).toBe('任务改过的正文');
  });

  describe.each(['teammate page', 'memory page'] as const)('%s and files edited directly', (page) => {
    const open = () => {
      const bot = setup().service;
      const entries = setupEntries().service;
      return page === 'teammate page'
        ? {
            read: () => bot.read('bot-1', FILE),
            save: (input: { title: string; body: string; expectedUpdatedAt: string }) => bot.update({ botId: 'bot-1', filename: FILE, ...input }),
            remove: (expectedUpdatedAt: string) => bot.delete({ botId: 'bot-1', filename: FILE, expectedUpdatedAt }),
          }
        : {
            read: () => entries.read(PROJECT, FILE),
            save: (input: { title: string; body: string; expectedUpdatedAt: string }) => entries.update({ scopeKey: PROJECT, filename: FILE, ...input }),
            remove: (expectedUpdatedAt: string) => entries.delete({ scopeKey: PROJECT, filename: FILE, expectedUpdatedAt }),
          };
    };
    const rewrite = async (change: (raw: string) => string) => {
      const file = path.join(dir, FILE);
      await fs.writeFile(file, change(await fs.readFile(file, 'utf8')));
    };

    it.each([
      ['body', (raw: string) => raw.replace('回复前主动核实事实。', '伙伴直接改的正文。')],
      ['title', (raw: string) => raw.replace('说结论前核实', '伙伴直接改的标题')],
    ])('keeps a changed %s when its date was left alone, then saves from a fresh read', async (_what, change) => {
      const { read, save, remove } = open();
      const opened = await read();
      await rewrite(change);
      const onDisk = await fs.readFile(path.join(dir, FILE), 'utf8');
      const mine = { title: 'mine', body: 'mine' };
      await expect(save({ ...mine, expectedUpdatedAt: opened.updatedAt })).rejects.toThrow(BOT_MEMORY_CHANGED);
      await expect(remove(opened.updatedAt)).rejects.toThrow(BOT_MEMORY_CHANGED);
      expect(await fs.readFile(path.join(dir, FILE), 'utf8')).toBe(onDisk);

      const latest = await read();
      expect(dateOf(latest.updatedAt)).toBe(dateOf(opened.updatedAt));
      const saved = await save({ ...mine, expectedUpdatedAt: latest.updatedAt });
      await remove(saved.updatedAt);
      await expect(read()).rejects.toThrow('[NOT_FOUND]');
    });

    const date = /updatedAt: .*\n/;
    it.each([
      ['CRLF line endings', (raw: string) => raw, (raw: string) => raw.replace(/\n/g, '\r\n')],
      ['an unquoted date', (raw: string) => raw, (raw: string) => raw.replace(date, 'updatedAt: 2026-12-01T10:00:00.000Z\n')],
      ['another way to write the date', (raw: string) => raw.replace(date, 'updatedAt: "2026-12-01T10:00:00.000Z"\n'),
        (raw: string) => raw.replace(date, 'updatedAt: "2026-12-01T18:00:00+08:00"\n')],
      ['no date and a newer file time', (raw: string) => raw.replace(date, ''), (raw: string) => raw],
      ['an unreadable date', (raw: string) => raw.replace(date, 'updatedAt: yesterday\n'), (raw: string) => raw],
    ])('saves a file whose content is unchanged: %s', async (_what, before, after) => {
      await rewrite(before);
      const { read, save } = open();
      const opened = await read();
      await rewrite(after);
      await fs.utimes(path.join(dir, FILE), new Date(), new Date(Date.now() + 5000));
      expect(await save({ title: 'mine', body: 'mine', expectedUpdatedAt: opened.updatedAt })).toMatchObject({ body: 'mine' });
    });
  });

  const fileTime = '2026-11-30T09:00:00.000Z';
  const unquoted = '2026-12-01T10:00:00.000Z';
  it.each([
    ['no date', '', fileTime],
    ['an unreadable date', 'updatedAt: yesterday\n', fileTime],
    ['an unquoted date', `updatedAt: ${unquoted}\n`, unquoted],
  ])('saves and deletes from another device when the file has %s', async (_what, line, shown) => {
    const file = path.join(dir, FILE);
    const deps = { owner: () => 'fixture', assertOwner: () => {} };
    const settings = createBotRemoteSettingsResource(deps as unknown as Parameters<typeof createBotRemoteSettingsResource>[0]);
    const editor = createBotRemoteMemoryEditor({ ...deps, memory: setup().service }, settings.bindResource);
    const context = { controllerDeviceId: 'phone' };
    const submit = async (action: number, input: Record<string, unknown>) => {
      await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/updatedAt: .*\n/, line));
      await fs.utimes(file, new Date(fileTime), new Date(fileTime));
      const resource = await editor(context, { botId: 'bot-1', botName: 'Fixture', primitives: ['form'], entry: FILE.slice(0, -3) });
      expect(resource.display).toMatchObject({ timestamp: Date.parse(shown) });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await settings.invoke(context, {
        client: { protocolVersion: 1, primitives: ['form'] }, collectionId: resource.ref.collectionId,
        resourceRef: resource.ref, actionId: resource.actions![action].id, input,
      });
    };
    await submit(0, { body: 'mine' });
    expect((await storage.read(FILE)).body).toBe('mine');
    await submit(1, {});
    await expect(storage.read(FILE)).rejects.toThrow();
  });

  it('still accepts the plain date sent by a page opened before the update', async () => {
    const { service } = setupEntries();
    const { updatedAt } = (await storage.read(FILE)).frontmatter;
    await service.delete({ scopeKey: PROJECT, filename: FILE, expectedUpdatedAt: updatedAt });
    await expect(storage.read(FILE)).rejects.toThrow();
  });

  it('does not open a store or hand back memories once the account has changed', async () => {
    let switched = false;
    const { service, getStore } = setupEntries({
      owner: () => {
        if (switched) throw new Error('account changed');
      },
    });
    switched = true;
    await expect(service.list(PROJECT)).rejects.toThrow('account changed');
    await expect(service.scopes()).rejects.toThrow('account changed');
    expect(getStore).not.toHaveBeenCalled();
  });
});

describe('botMemoryDescriptionFromBody', () => {
  it('takes the first sentence as a single line', () => {
    expect(botMemoryDescriptionFromBody('- 第一条。\n- 第二条。')).toBe('第一条。');
    expect(botMemoryDescriptionFromBody('Verify first! Then answer.')).toBe('Verify first!');
    expect(botMemoryDescriptionFromBody('没有句号的一段\n换行')).toBe('没有句号的一段 换行');
    expect(Array.from(botMemoryDescriptionFromBody('长'.repeat(500)))).toHaveLength(200);
  });
});

it('imports long original memory into the real index without losing Unicode, and retries once', async () => {
  const { service } = setup();
  const original = '记得我的偏好🙂。'.repeat(900);
  await service.importDocument('bot-1', 'source-memory', '原有记忆', original);
  await service.importDocument('bot-1', 'source-memory', '原有记忆', original);
  const entries = (await service.list('bot-1')).filter(row => row.filename.startsWith('reference_import_source-memory_')).sort((a, b) => a.filename.localeCompare(b.filename));
  expect(entries.length).toBeGreaterThan(1);
  const restored = await Promise.all(entries.map(row => storage.read(row.filename)));
  expect(restored.map(row => row.body).join('')).toBe(original);
  expect(await fs.readFile(path.join(dir, 'MEMORY.md'), 'utf8')).toContain(entries[0]!.filename);
});

it('round-trips emoji summaries, source frontmatter, blank lines and all parts through real storage', async () => {
  const { service } = setup();
  const original = '---\ntitle: Source title\n---\n' + '🙂'.repeat(110) + '\n\n' + ('段落 abc 🙂 '.repeat(1500)) + '\n  ';
  await service.importDocument('bot-1', 'complete-source', '🙂'.repeat(90), original);
  await service.importDocument('bot-1', 'complete-source', '🙂'.repeat(90), original);
  const records = (await storage.list()).filter(record => record.filename.startsWith('reference_import_complete-source_'))
    .sort((a, b) => Number(a.filename.match(/_(\d+)\.md$/)![1]) - Number(b.filename.match(/_(\d+)\.md$/)![1]));
  expect(records.length).toBeGreaterThan(2);
  expect(records.map(record => record.body).join('')).toBe(original);
  for (const record of records) expect(record.frontmatter.description.length).toBeLessThanOrEqual(200);
});

it('reports a partial document write and retries missing chunks without duplicating or replacing saved content', async () => {
  const { service } = setup();
  const original = '  ' + 'x'.repeat(18000) + '\n\nlast paragraph 🙂';
  const write = storage.write.bind(storage);
  let fail = true;
  vi.spyOn(storage, 'write').mockImplementation(async opts => {
    if (fail && opts.name.endsWith('_1')) throw Object.assign(new Error('private filesystem detail'), { code: 'ENOSPC' });
    return write(opts);
  });
  await expect(service.importDocument('bot-1', 'retry-document', 'retry', original)).rejects.toMatchObject({ code: 'ENOSPC', importProgress: { saved: 1, total: 3 } });
  const first = await storage.read('reference_import_retry-document_0.md');
  fail = false;
  await service.importDocument('bot-1', 'retry-document', 'retry', original);
  const parts = await Promise.all([0, 1, 2].map(index => storage.read(`reference_import_retry-document_${index}.md`)));
  expect(parts.map(part => part.body).join('')).toBe(original);
  expect(parts[0].frontmatter.updatedAt).toBe(first.frontmatter.updatedAt);
  await fs.appendFile(path.join(dir, first.filename), '\nUser added this later.');
  expect((await storage.read(first.filename)).body).toContain('User added this later.');
  await expect(service.importDocument('bot-1', 'retry-document', 'retry', original)).rejects.toThrow('PRECONDITION_FAILED');
});

it.each(['leading', 'trailing', 'same-length', 'blank-only', 'editor'] as const)('keeps a %s whitespace edit during partial-import retry', async edit => {
  const { service } = setup();
  const { BOT_MEMORY_BODY_MAX_BYTES } = await import('../../../shared/botMemory.js');
  const firstBody = edit === 'blank-only' ? ' '.repeat(BOT_MEMORY_BODY_MAX_BYTES) : '  ' + 'x'.repeat(BOT_MEMORY_BODY_MAX_BYTES - 2);
  const original = firstBody + '\nLast paragraph';
  const write = storage.write.bind(storage);
  const failure = vi.spyOn(storage, 'write').mockImplementation(async opts => {
    if (opts.name.endsWith('_1')) throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
    return write(opts);
  });
  await expect(service.importDocument('bot-1', 'spaces', 'source', original)).rejects.toMatchObject({ code: 'ENOSPC', importProgress: { saved: 1, total: 2 } });
  failure.mockRestore();
  const filename = 'reference_import_spaces_0.md';
  const file = path.join(dir, filename);
  const first = await storage.read(filename);
  expect(first.body).toBe(firstBody);
  const edited = edit === 'trailing' ? firstBody + '\n\t' : edit === 'same-length' ? '\t ' + firstBody.slice(2) : firstBody.slice(1);
  if (edit === 'editor') await storage.update(filename, first.frontmatter.updatedAt, { title: 'source', description: 'source', body: edited });
  else await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(firstBody, edited));
  const changedFile = await fs.readFile(file, 'utf8');
  const error = await service.importDocument('bot-1', 'spaces', 'source', original).then(() => null, error => error);
  expect(error).toMatchObject({ code: 'version-conflict', importProgress: { saved: 0, total: 2 } });
  expect(importFailureCode(error)).toBe('MEMORY_CHANGED');
  expect(await fs.readFile(file, 'utf8')).toBe(changedFile);
  await expect(storage.read('reference_import_spaces_1.md')).rejects.toMatchObject({ code: 'not-found' });
});

it('retries legacy imported shards using their original trimmed-body semantics', async () => {
  const { service } = setup();
  await storage.write({ type: 'reference', name: 'import_legacy_0', title: 'legacy', description: 'legacy', body: 'original' });
  const file = path.join(dir, 'reference_import_legacy_0.md');
  const before = await fs.readFile(file, 'utf8');
  expect((await storage.read('reference_import_legacy_0.md')).frontmatter.bodyLength).toBeUndefined();
  await service.importDocument('bot-1', 'legacy', 'legacy', '  original\n\n');
  expect(await fs.readFile(file, 'utf8')).toBe(before);
  await expect(service.importDocument('bot-1', 'legacy', 'legacy', 'different')).rejects.toMatchObject({ code: 'version-conflict' });
});

describe('cloud companion restore', () => {
  it('restores a raw memory file exactly through the store and removes tombstones', async () => {
    const { service, requestRefresh, flushTimers } = setup();
    const raw = await fs.readFile(path.join(dir, 'feedback_verify-before-claiming.md'), 'utf8');
    await service.restoreRaw('bot-1', 'user_tea.md', raw.replace('feedback', 'user'));
    const restored = await storage.read('user_tea.md');
    expect(restored.frontmatter).toMatchObject({ title: '说结论前核实', description: '先核实再陈述事实', type: 'user' });
    expect(restored.body).toBe((await storage.read('feedback_verify-before-claiming.md')).body);
    expect(await storage.getIndex()).toContain('user_tea.md');
    await service.restoreRaw('bot-1', 'user_tea.md', '---\ntitle: Tea\n---\nlikes green tea');
    expect((await storage.read('user_tea.md')).body).toBe('likes green tea');
    await service.removeRaw('bot-1', 'user_tea.md');
    await service.removeRaw('bot-1', 'user_tea.md');
    await expect(storage.read('user_tea.md')).rejects.toMatchObject({ code: 'not-found' });
    flushTimers();
    expect(requestRefresh).toHaveBeenCalledWith('session-1');
  });

  it('restores and tombstones internal digests without exposing curated editing', async () => {
    const { service, requestRefresh, flushTimers } = setup();
    const filename = 'digest_pi-compaction-1.md';
    const raw = await fs.readFile(path.join(dir, filename), 'utf8');
    await storage.delete(filename);
    await service.restoreRaw('bot-1', filename, raw);
    await service.restoreRaw('bot-1', filename, raw);
    expect((await storage.read(filename)).body).toBe('summary');
    expect(await storage.getIndex()).not.toContain(filename);
    expect((await service.list('bot-1')).map(entry => entry.filename)).not.toContain(filename);
    const updatedAt = (await storage.read(filename)).frontmatter.updatedAt;
    await expect(service.update({ botId: 'bot-1', filename, title: 'edit', body: 'edit', expectedUpdatedAt: updatedAt }))
      .rejects.toThrow('[INVALID_PARAMS]');
    await expect(service.delete({ botId: 'bot-1', filename, expectedUpdatedAt: updatedAt })).rejects.toThrow('[INVALID_PARAMS]');
    await service.removeRaw('bot-1', filename);
    await service.removeRaw('bot-1', filename);
    await expect(storage.read(filename)).rejects.toMatchObject({ code: 'not-found' });
    flushTimers();
    expect(requestRefresh).toHaveBeenCalledTimes(1);
  });

  it('restores a legacy double-prefixed shard on an empty destination', async () => {
    const { service } = setup();
    await service.restoreRaw('bot-1', 'project_project-legacy-note.md', '---\ntitle: Legacy\n---\nold body');
    expect((await storage.read('project_project-legacy-note.md')).body).toBe('old body');
  });

  it('restores a legacy name even when a single-prefixed alias exists', async () => {
    const { service } = setup();
    await storage.write({ type: 'project', name: 'legacy-note', title: 'Local', description: 'd', body: 'local body' });

    await service.restoreRaw('bot-1', 'project_project-legacy-note.md', '---\ntitle: Legacy\n---\nold body');

    expect((await storage.read('project_project-legacy-note.md')).body).toBe('old body');
    expect((await storage.read('project_legacy-note.md')).body).toBe('local body');
  });

  it.each(['../digest_x.md', 'digest_../x.md', 'digest_..\\x.md', 'unknown_x.md', 'digest_.md',
    'digest_' + 'x'.repeat(65) + '.md', 'digest_x.md\n', 'digest_x\n.md', 'MEMORY.md'])('rejects unsafe cloud filename %s before opening storage', async filename => {
    const { service, getStore } = setup();
    await expect(service.restoreRaw('bot-1', filename, 'body')).rejects.toThrow('[INVALID_PARAMS]');
    await expect(service.removeRaw('bot-1', filename)).rejects.toThrow('[INVALID_PARAMS]');
    expect(getStore).not.toHaveBeenCalled();
  });

  it('supports V2 freeform topic files and MEMORY.md, refreshing runtime only on MEMORY.md edits', async () => {
    const v2Dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-memory-v2-'));
    try {
      const v2Storage = new MemoryStorage(v2Dir, DEFAULT_MEMORY_CONFIG, undefined, true);
      const v2Store = {
        list: () => v2Storage.list(),
        readCoreMemory: () => v2Storage.readCoreMemory(),
        read: (filename: string) => v2Storage.read(filename),
        search: vi.fn(async () => []),
        write: (input: Parameters<MemoryStorage['write']>[0]) => v2Storage.write(input),
        writeRaw: (filename: string, raw: string) => v2Storage.writeRaw(filename, raw),
        update: (...args: Parameters<MemoryStorage['update']>) => v2Storage.update(...args),
        delete: (...args: Parameters<MemoryStorage['delete']>) => v2Storage.delete(...args),
      } as unknown as MakerMemoryStore;
      const requestRefresh = vi.fn(async () => true);
      const timers: Array<() => void> = [];
      const service = createBotMemoryService({
        readBot: async () => ({ scopeKey: 'proj:v2-bot', canonicalSessionId: 'session-v2' }),
        getStore: async () => v2Store,
        requestRefresh,
        setTimer: (callback) => { timers.push(callback); return timers.length; },
        clearTimer: (handle) => { timers[(handle as number) - 1] = () => {}; },
      });

      const bigBody = `# Release Checklist\n\n${'Step details.\n'.repeat(800)}`;
      await service.restoreRaw('bot-v2', 'release-checklist.md', bigBody);
      await service.restoreRaw('bot-v2', 'MEMORY.md', '# Core\n- Always double check tags\n');

      const topic = await service.read('bot-v2', 'release-checklist.md');
      expect(topic.title).toBe('Release Checklist');
      await service.update({
        botId: 'bot-v2',
        filename: 'release-checklist.md',
        title: 'Release Checklist',
        body: `${bigBody}\nAdded step`,
        expectedUpdatedAt: topic.updatedAt,
      });
      timers.splice(0).forEach((fn) => fn());
      expect(requestRefresh).toHaveBeenCalledTimes(1);

      const core = await service.read('bot-v2', 'MEMORY.md');
      await service.update({
        botId: 'bot-v2',
        filename: 'MEMORY.md',
        title: 'Core',
        body: '# Core\n- Always double check tags\n- Keep answers concise\n',
        expectedUpdatedAt: core.updatedAt,
      });
      timers.splice(0).forEach((fn) => fn());
      expect(requestRefresh).toHaveBeenCalledTimes(2);
      expect(await fs.readFile(path.join(v2Dir, 'MEMORY.md'), 'utf8')).toContain('Keep answers concise');
      const updatedCore = await service.read('bot-v2', 'MEMORY.md');
      const renamed = await service.update({
        botId: 'bot-v2',
        filename: 'MEMORY.md',
        title: 'Release rules',
        body: updatedCore.body,
        expectedUpdatedAt: updatedCore.updatedAt,
      });
      expect(renamed).toMatchObject({
        title: 'Release rules',
        body: '# Release rules\n- Always double check tags\n- Keep answers concise',
      });
      expect(await fs.readFile(path.join(v2Dir, 'MEMORY.md'), 'utf8')).toBe(`${renamed.body}\n`);
      expect(await service.read('bot-v2', 'MEMORY.md')).toEqual(renamed);
      const newerBody = await service.update({ ...renamed, botId: 'bot-v2', expectedUpdatedAt: renamed.updatedAt, body: '# Core\n- New rule' });
      expect(newerBody).toMatchObject({ title: 'Release rules', body: '# Release rules\n- New rule' });

      await v2Storage.writeRaw('MEMORY.md', '- Unheaded native memory\n');
      const unheaded = await service.read('bot-v2', 'MEMORY.md');
      const edited = await service.update({ ...unheaded, botId: 'bot-v2', expectedUpdatedAt: unheaded.updatedAt, body: '- Edited without a heading' });
      expect(edited.body).toBe('- Edited without a heading');
      const named = await service.update({ ...edited, botId: 'bot-v2', expectedUpdatedAt: edited.updatedAt, title: 'New heading' });
      expect(named.body).toBe('# New heading\n\n- Edited without a heading');

      const corePath = path.join(v2Dir, 'MEMORY.md');
      await v2Storage.writeRaw('MEMORY.md', '---\ntitle: Existing title\nupdatedAt: "2099-01-01T00:00:00.000Z"\ncustom: keep me\n---\n- Native note\n');
      const metadata = await service.read('bot-v2', 'MEMORY.md');
      expect(dateOf(metadata.updatedAt)).toBe(new Date((await fs.stat(corePath)).mtimeMs).toISOString());
      const originalRaw = await fs.readFile(corePath, 'utf8');
      const readFile = fs.readFile.bind(fs);
      let coreReads = 0;
      const failMetadataRead = vi.spyOn(fs, 'readFile').mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
        if (args[0] === corePath && ++coreReads === 2) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return readFile(...args);
      });
      try {
        await expect(v2Storage.update('MEMORY.md', metadata.updatedAt, { title: 'Unsafe overwrite', description: 'Unsafe', body: '- New note' })).rejects.toThrow('permission denied');
      } finally {
        failMetadataRead.mockRestore();
      }
      expect(await fs.readFile(corePath, 'utf8')).toBe(originalRaw);
      const renamedMetadata = await service.update({ ...metadata, botId: 'bot-v2', expectedUpdatedAt: metadata.updatedAt, title: 'Updated title' });
      expect(renamedMetadata).toMatchObject({ title: 'Updated title', body: '- Native note' });
      const savedRaw = await fs.readFile(corePath, 'utf8');
      expect(savedRaw).toContain('custom: keep me');
      expect(savedRaw).toContain('2099-01-01T00:00:00.000Z');
      const externalRaw = savedRaw.replace('- Native note', '- Updated by buddy');
      await fs.writeFile(corePath, externalRaw);
      const externalMtime = new Date(Date.parse(renamedMetadata.updatedAt) + 5000);
      await fs.utimes(corePath, externalMtime, externalMtime);
      const diskVersion = new Date((await fs.stat(corePath)).mtimeMs).toISOString();
      expect(diskVersion).not.toBe(renamedMetadata.updatedAt);
      const external = await service.read('bot-v2', 'MEMORY.md');
      expect(external.body).toBe('- Updated by buddy');
      expect(dateOf(external.updatedAt)).toBe(diskVersion);
      expect(await service.list('bot-v2', undefined, { includeCoreMemory: true })).toContainEqual(expect.objectContaining({ filename: 'MEMORY.md', updatedAt: diskVersion }));
      await expect(service.update({ ...renamedMetadata, botId: 'bot-v2', expectedUpdatedAt: renamedMetadata.updatedAt, body: '- Stale editor' })).rejects.toThrow(BOT_MEMORY_CHANGED);
      await expect(service.delete({ botId: 'bot-v2', filename: 'MEMORY.md', expectedUpdatedAt: renamedMetadata.updatedAt })).rejects.toThrow(BOT_MEMORY_CHANGED);
      await expect(v2Storage.update('MEMORY.md', renamedMetadata.updatedAt, { title: 'Stale editor', description: 'Stale', body: '- Stale editor' })).rejects.toMatchObject({ code: 'version-conflict' });
      await expect(v2Storage.delete('MEMORY.md', renamedMetadata.updatedAt)).rejects.toMatchObject({ code: 'version-conflict' });
      expect(await fs.readFile(corePath, 'utf8')).toBe(externalRaw);
    } finally {
      await fs.rm(v2Dir, { recursive: true, force: true });
    }
  });

  it('restores V2 project_*.md shards verbatim over local files with incomplete or missing frontmatter', async () => {
    const v2Dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-memory-v2-restore-'));
    try {
      const v2Storage = new MemoryStorage(v2Dir, DEFAULT_MEMORY_CONFIG, undefined, true);
      const v2Store = {
        list: () => v2Storage.list(),
        readCoreMemory: () => v2Storage.readCoreMemory(),
        read: (filename: string) => v2Storage.read(filename),
        search: vi.fn(async () => []),
        write: (input: Parameters<MemoryStorage['write']>[0]) => v2Storage.write(input),
        writeRaw: (filename: string, raw: string) => v2Storage.writeRaw(filename, raw),
        update: (...args: Parameters<MemoryStorage['update']>) => v2Storage.update(...args),
        delete: (...args: Parameters<MemoryStorage['delete']>) => v2Storage.delete(...args),
      } as unknown as MakerMemoryStore;
      const service = createBotMemoryService({
        readBot: async () => ({ scopeKey: 'proj:v2-bot', canonicalSessionId: 'session-v2' }),
        getStore: async () => v2Store,
        requestRefresh: vi.fn(async () => true),
      });

      await fs.writeFile(path.join(v2Dir, 'project_roadmap.md'), '---\ntitle: Local draft\n---\nlocal body\n', 'utf8');
      await fs.writeFile(path.join(v2Dir, 'project_plain.md'), '# Plain local\nno frontmatter\n', 'utf8');

      const cloudFull = '---\ntitle: Roadmap\ndescription: Q4 plan\ntype: project\nupdatedAt: "2026-12-24T00:00:00.000Z"\n---\nSynced from computer A\n';
      const cloudPartial = '---\ntitle: Historical\n---\nMissing description and type\n';
      const cloudMalformedYaml = '---\ntitle: a: b: c\n---\nMalformed yaml body\n';
      const cloudFrontmatterOnly = '---\ntitle: Meta only\ndescription: Kept metadata\n---\n';

      await service.restoreRaw('bot-v2', 'project_roadmap.md', cloudFull);
      await service.restoreRaw('bot-v2', 'project_plain.md', cloudPartial);
      await service.restoreRaw('bot-v2', 'project_malformed.md', cloudMalformedYaml);
      await service.restoreRaw('bot-v2', 'project_meta_only.md', cloudFrontmatterOnly);

      expect(await fs.readFile(path.join(v2Dir, 'project_roadmap.md'), 'utf8')).toBe(cloudFull);
      expect(await fs.readFile(path.join(v2Dir, 'project_plain.md'), 'utf8')).toBe(cloudPartial);
      expect(await fs.readFile(path.join(v2Dir, 'project_malformed.md'), 'utf8')).toBe(cloudMalformedYaml);
      expect(await fs.readFile(path.join(v2Dir, 'project_meta_only.md'), 'utf8')).toBe(cloudFrontmatterOnly);
      expect(await service.read('bot-v2', 'project_roadmap.md')).toMatchObject({ title: 'Roadmap', body: 'Synced from computer A' });
      expect(await service.read('bot-v2', 'project_plain.md')).toMatchObject({ title: 'Historical', body: 'Missing description and type' });
      expect((await service.read('bot-v2', 'project_malformed.md')).body).toContain('Malformed yaml body');
    } finally {
      await fs.rm(v2Dir, { recursive: true, force: true });
    }
  });

  it('restores V1 shards over corrupt local frontmatter and tolerates malformed YAML, multiline descriptions, and frontmatter-only snapshots', async () => {
    const { service } = setup();
    await fs.writeFile(path.join(dir, 'project_roadmap.md'), '---\ntitle: Incomplete local\n---\nold local\n', 'utf8');
    await fs.writeFile(path.join(dir, 'project_broken_local.md'), '---\ntitle: bad: yaml: here\n---\nold broken\n', 'utf8');

    const validCloud = '---\ntitle: Roadmap\ndescription: Valid cloud\ntype: project\nupdatedAt: "2026-12-24T00:00:00.000Z"\n---\nCloud body\n';
    await service.restoreRaw('bot-1', 'project_roadmap.md', validCloud);
    await service.restoreRaw('bot-1', 'project_broken_local.md', validCloud);
    expect((await storage.read('project_roadmap.md')).body).toBe('Cloud body');
    expect((await storage.read('project_broken_local.md')).body).toBe('Cloud body');

    await service.restoreRaw('bot-1', 'project_bad_yaml.md', '---\ntitle: a: b: c\n---\nRecovered body');
    expect((await storage.read('project_bad_yaml.md')).body).toContain('Recovered body');

    await service.restoreRaw('bot-1', 'project_multiline_desc.md', '---\ntitle: Multi\ndescription: |\n  line one\n  line two\ntype: project\n---\nBody text');
    const multiline = await storage.read('project_multiline_desc.md');
    expect(multiline.frontmatter.description).toBe('line one line two');
    expect(multiline.body).toBe('Body text');

    await service.restoreRaw('bot-1', 'project_meta_only.md', '---\ntitle: Meta Only\ndescription: Preserved\n---\n');
    const metaOnly = await storage.read('project_meta_only.md');
    expect(metaOnly.frontmatter.title).toBe('Meta Only');
    expect(metaOnly.body).toContain('title: Meta Only');
  });
});
