import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { MakerMemoryManager, type Logger } from '@cindy/maker-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBotMemoryService } from '../botMemoryService.js';
import { createBotMemoryCommands } from '../botMemoryCommandsCore.js';
import { botProfileDir } from '../botProfileFolder.js';
import { provisionDecoupledWorkspace } from '../../workspace-migration/service.js';

const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
let root: string;
let manager: MakerMemoryManager;
let owner: string;
let hold: number;
const refresh = vi.fn(async () => {});
let timers: Array<() => void>;
const name = 'user_note.md';
const file = () => path.join(root, 'A', 'memory', name);
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-commands-'));
  owner = 'A'; hold = 1; timers = []; refresh.mockClear();
  for (const id of ['A', 'B']) await fs.mkdir(path.join(root, id));
  manager = new MakerMemoryManager({ basePath: path.join(root, 'A'), agents: {}, logger, initialEnabled: true,
    ownerScopeKey: () => owner, sqliteFactory: f => new Database(f), resolveStorageDir: () => path.join(root, owner, 'memory') });
  const store = await manager.getStore('bot:x');
  await store.write({ type: 'user', name: 'note', title: 'Note', description: 'Original', body: 'Original' });
});
afterEach(async () => { vi.restoreAllMocks(); manager.dispose(); await fs.rm(root, { recursive: true, force: true }); });
function commands() {
  const service = createBotMemoryService({ readBot: async () => ({ canonicalSessionId: 's' }), getStore: key => manager.getStore(key),
    requestRefresh: refresh, setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer() {} });
  return createBotMemoryCommands(service, () => {
    const captured = owner, generation = hold;
    return { userDataDir: path.join(root, captured), assertCurrent: () => {
      if (owner !== captured) throw new Error('owner changed');
    }, assertWriteAllowed: () => { if (generation !== hold) throw new Error('lease revoked'); } };
  });
}
it.each(['update','delete'] as const)('rechecks the lease inside the real %s store operation', async operation => {
  const api = commands();
  const original = await fs.readFile(file(), 'utf8');
  const expectedUpdatedAt = (await api.read('x', name)).updatedAt;
  const store = await manager.getStore('bot:x');
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  if (operation === 'update') {
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs,'writeFile').mockImplementation(async (...args) => {
      await write(...args);
      if (String(args[0]).includes(name + '.')) { entered.resolve(); await resume.promise; }
    });
  } else {
    const originalDelete = store.delete.bind(store);
    vi.spyOn(store,'delete').mockImplementation(async (...args) => {
      const read = fs.readFile.bind(fs);
      vi.spyOn(fs,'readFile').mockImplementationOnce(async (...args) => {
        const bytes = await read(...args); entered.resolve(); await resume.promise; return bytes;
      });
      return originalDelete(...args);
    });
  }
  const pending = api[operation]({ botId: 'x', filename: name, expectedUpdatedAt, title: 'New', body: 'New' });
  await entered.promise;
  hold++;
  resume.resolve();
  await expect(pending).rejects.toThrow();
  expect(await fs.readFile(file(), 'utf8')).toBe(original);
  expect(await fs.readdir(path.join(root, 'B'))).toEqual([]);
  expect(timers).toHaveLength(0);
});
it('checks the original lease before refresh and preserves an unrelated background writer', async () => {
  const api = commands();
  const input = { botId: 'x', filename: name, expectedUpdatedAt: (await api.read('x', name)).updatedAt, title: 'New', body: 'New' };
  const saved = await api.update(input);
  expect(saved.body).toBe('New');
  expect(timers).toHaveLength(1);
  hold++;
  timers.shift()!();
  expect(refresh).not.toHaveBeenCalled();
  await api.delete({ ...input, expectedUpdatedAt: saved.updatedAt });
  timers.shift()!();
  expect(refresh).toHaveBeenCalledExactlyOnceWith('s');
  await expect(fs.stat(file())).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses a linked memory shard without changing the external file', async () => {
  const api = commands();
  const expectedUpdatedAt = (await api.read('x', name)).updatedAt;
  const outside = path.join(root, 'B', 'sentinel');
  await fs.rename(file(), outside); await fs.symlink(outside, file());
  const before = await fs.readFile(outside);
  await expect(api.delete({ botId: 'x', filename: name, expectedUpdatedAt })).rejects.toThrow();
  expect(await fs.readFile(outside)).toEqual(before);
});
it('serializes simultaneous updates of the same expected version', async () => {
  const api = commands();
  const input = { botId: 'x', filename: name, expectedUpdatedAt: (await api.read('x', name)).updatedAt, title: 'Note' };
  const results = await Promise.allSettled(['one','two'].map(body => api.update({ ...input, body })));
  expect(results.map(r => r.status).sort()).toEqual(['fulfilled','rejected']);
  expect(['one','two']).toContain((await api.read('x', name)).body);
});

it('does not leak a suspended request guard into another writer on the same store', async () => {
  const store = await manager.getStore('bot:x');
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let current = true;
  const pending = MakerMemoryManager.withRequestAdmission(() => {
    if (!current) throw new Error('request cancelled');
  }, async () => {
    entered.resolve();
    await resume.promise;
    return store.delete(name);
  });
  await entered.promise;
  current = false;
  try {
    await store.write({ type: 'user', name: 'other', title: 'Independent', description: 'Independent', body: 'Kept' });
  } finally { resume.resolve(); }
  await expect(pending).rejects.toThrow('request cancelled');
  expect((await store.read('user_other.md')).body).toBe('Kept');
  expect((await store.read(name)).body).toBe('Original');
});

it('withholds a late read from the next account', async () => {
  const store = await manager.getStore('bot:x');
  const read = store.read.bind(store);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  vi.spyOn(store,'read').mockImplementationOnce(async (...args) => {
    const record = await read(...args); entered.resolve(); await resume.promise; return record;
  });
  const pending = commands().read('x',name);
  await entered.promise; owner = 'B'; resume.resolve();
  await expect(pending).rejects.toThrow('owner changed');
  expect(await fs.readdir(path.join(root,'B'))).toEqual([]);
});

it('blocks a cold store before creating account files when the original request expires', async () => {
  const original = manager.getStore.bind(manager);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const directory = path.join(root, 'B','cold');
  const cold = new MakerMemoryManager({ basePath: path.join(root,'B'), agents: {}, logger, initialEnabled: true,
    sqliteFactory: f => new Database(f), resolveStorageDir: () => directory });
  let allowed = true;
  try {
    const pending = MakerMemoryManager.withRequestAdmission(() => { if (!allowed) throw Error('expired'); }, async () => {
      entered.resolve(); await resume.promise; return cold.getStore('bot:cold');
    });
    await entered.promise; allowed = false; resume.resolve();
    await expect(pending).rejects.toThrow('expired');
    expect(await fs.readdir(path.join(root,'B'))).toEqual([]);
    expect((await original('bot:x')).config).toBeDefined();
  } finally { cold.dispose(); }
});

it('rejects an update suspended across an account change without touching either account', async () => {
  const api = commands();
  const baseline = await fs.readFile(file());
  const expectedUpdatedAt = (await api.read('x',name)).updatedAt;
  const store = await manager.getStore('bot:x');
  const update = store.update.bind(store);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  vi.spyOn(store,'update').mockImplementationOnce(async (...args) => {
    entered.resolve(); await resume.promise; return update(...args);
  });
  const pending = api.update({ botId: 'x', filename: name, expectedUpdatedAt, title: 'New', body: 'New' });
  await entered.promise; owner = 'B'; resume.resolve();
  await expect(pending).rejects.toThrow();
  expect(await fs.readFile(file())).toEqual(baseline);
  expect(await fs.readdir(path.join(root,'B'))).toEqual([]);
  expect(timers).toHaveLength(0);
});

it('rejects a real store outside the captured userDataDir before reading or updating its shard', async () => {
  const outside = file();
  const original = await fs.readFile(outside);
  const service = createBotMemoryService({ readBot: async () => ({ canonicalSessionId: 's' }),
    getStore: key => manager.getStore(key), requestRefresh: refresh });
  const userDataDir = path.join(root, 'owners', 'B');
  await fs.mkdir(userDataDir, { recursive: true });
  const api = createBotMemoryCommands(service, () => ({ userDataDir, assertCurrent() {} }));
  await expect(api.read('x',name)).rejects.toThrow('outside the active account');
  await expect(api.delete({ botId: 'x', filename: name, expectedUpdatedAt: 'version' })).rejects.toThrow('outside the active account');
  expect(await fs.readFile(outside)).toEqual(original);
  expect(refresh).not.toHaveBeenCalled();
});

it('returns the committed memory version after a new hold and skips the pending refresh', async () => {
  const api = commands();
  const record = await api.read('x', name);
  const store = await manager.getStore('bot:x');
  const update = store.update.bind(store);
  vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
    const result = await update(...args);
    hold++;
    return result;
  });
  const saved = await api.update({ botId: 'x', filename: name, expectedUpdatedAt: record.updatedAt, title: 'Saved', body: 'Committed' });
  expect(saved).toMatchObject({ title: 'Saved', body: 'Committed' });
  expect((await api.read('x', name)).updatedAt).toBe(saved.updatedAt);
  expect(timers).toHaveLength(0);
  expect(refresh).not.toHaveBeenCalled();
});

it('refreshes after the request ends while the account and lease stay unchanged', async () => {
  let open = true;
  const service = createBotMemoryService({ readBot: async () => ({ canonicalSessionId: 's' }), getStore: key => manager.getStore(key),
    requestRefresh: refresh, setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer() {} });
  const api = createBotMemoryCommands(service, () => {
    const generation = hold;
    return { userDataDir: path.join(root, 'A'), assertCurrent: () => { if (!open) throw new Error('request finished'); },
      assertRetained: () => { if (generation !== hold) throw new Error('lease revoked'); } };
  });
  const record = await api.read('x', name);
  const saved = await api.update({ botId: 'x', filename: name, expectedUpdatedAt: record.updatedAt, title: 'New', body: 'New' });
  open = false;
  timers.shift()!();
  expect(refresh).toHaveBeenCalledExactlyOnceWith('s');
  open = true;
  await api.delete({ botId: 'x', filename: name, expectedUpdatedAt: saved.updatedAt });
  open = false;
  hold++;
  timers.shift()!();
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('lists and reads a relocated profile and withholds a read if the profile is redirected before delivery', async () => {
  const data = path.join(root, 'data');
  const profile = path.join(root, 'profile');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.mkdir(data);
  await fs.symlink(data, profile, linkType);
  const userDataDir = path.join(profile, 'owners', 'A');
  await fs.mkdir(userDataDir, { recursive: true });
  const relocated = new MakerMemoryManager({ basePath: userDataDir, agents: {}, logger, initialEnabled: true,
    sqliteFactory: f => new Database(f), resolveStorageDir: () => path.join(userDataDir, 'memory') });
  try {
    const store = await relocated.getStore('bot:x');
    await store.write({ type: 'user', name: 'note', title: 'Note', description: 'Original', body: 'Original' });
    const service = createBotMemoryService({ readBot: async () => ({ canonicalSessionId: 's' }),
      getStore: key => relocated.getStore(key), requestRefresh: refresh });
    const api = createBotMemoryCommands(service, () => ({ userDataDir, assertCurrent() {} }));
    expect((await api.list('x')).map(row => row.filename)).toContain(name);
    expect((await api.read('x', name)).body).toBe('Original');
    const read = store.read.bind(store);
    vi.spyOn(store, 'read').mockImplementationOnce(async (...args) => {
      const record = await read(...args);
      await fs.rename(profile, path.join(root, 'previous'));
      await fs.symlink(path.join(root, 'B'), profile, linkType);
      return record;
    });
    await expect(api.read('x', name)).rejects.toThrow('Resource root changed');
    expect(await fs.readdir(path.join(root, 'B'))).toEqual([]);
  } finally { relocated.dispose(); }
});

it('keeps memory inside a moved companion workspace usable and refuses an unverified workspace link', async () => {
  const userDataDir = path.join(root, 'A');
  await fs.mkdir(botProfileDir(userDataDir, 'x'), { recursive: true });
  const drive = path.join(root, 'drive');
  await fs.mkdir(drive);
  const workspace = await provisionDecoupledWorkspace(userDataDir, 'x', drive);
  expect((await fs.lstat(workspace)).isSymbolicLink()).toBe(true);
  const moved = new MakerMemoryManager({ basePath: userDataDir, agents: {}, logger, initialEnabled: true,
    sqliteFactory: f => new Database(f), resolveStorageDir: () => path.join(workspace, 'memory') });
  try {
    const store = await moved.getStore('bot:x');
    await store.write({ type: 'user', name: 'note', title: 'Note', description: 'Original', body: 'Original' });
    const service = createBotMemoryService({ readBot: async () => ({ canonicalSessionId: 's' }), getStore: key => moved.getStore(key),
      requestRefresh: refresh, setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer() {} });
    const api = createBotMemoryCommands(service, () => ({ userDataDir, assertCurrent() {} }));
    expect((await api.list('x')).map(row => row.filename)).toContain(name);
    const record = await api.read('x', name);
    await api.update({ botId: 'x', filename: name, expectedUpdatedAt: record.updatedAt, title: 'Moved', body: 'Kept' });
    const physical = await fs.realpath(workspace);
    expect(await fs.readFile(path.join(physical, 'memory', name), 'utf8')).toContain('Kept');
    const copy = path.join(root, 'copy');
    await fs.cp(physical, copy, { recursive: true });
    await fs.unlink(workspace);
    await fs.symlink(copy, workspace, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(api.read('x', name)).rejects.toThrow('workspace is unavailable');
    expect(await fs.readFile(path.join(copy, 'memory', name), 'utf8')).toContain('Kept');
  } finally { moved.dispose(); }
});
