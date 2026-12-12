import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chatMigrationReceipts } from '../chatMigrationReceipts.js';
import { inspectImportedGroup, type GroupHistorySources } from '../chatGroupHandoff.js';

const profile = vi.hoisted(() => ({ path: '' }));
vi.mock('../../appSessionState.js', () => ({ ownerScopedUserDataPath: (...parts: string[]) => path.join(profile.path, ...parts) }));
beforeEach(() => { profile.path = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-group-history-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(profile.path, { recursive: true, force: true }); });

function fixture() {
  const source = randomUUID(), room = randomUUID(), other = randomUUID();
  let generation = 1;
  const current = () => generation === 1;
  const receipts = chatMigrationReceipts('http://127.0.0.1', 'alice', current);
  const value = { version: 2, roomId: room, sequence: 12 } as const;
  receipts.save(source, value);
  const dir = path.join(profile.path, 'chat-upgrades');
  const file = path.join(dir, fs.readdirSync(dir)[0]!, source + '.json');
  const progress = 'desktop:' + source + ':00000000000000000012';
  const ports = {
    current, receipts, source: vi.fn(async () => ({ sequence: 12, plans: [] })),
    snapshot: vi.fn(async (id: string) => id === source ? null : { id, joined: true, archived: false }),
    cursor: vi.fn(async (id: string) => id === room ? progress : null),
    plans: vi.fn(async () => []), planMessage: vi.fn(async () => null), actorId: () => undefined,
  } satisfies GroupHistorySources;
  return { source, room, other, receipts, value, file, progress, ports, invalidate: () => generation++ };
}

it('distinguishes the original, backup, missing and failed receipts without repairing either file', () => {
  const f = fixture();
  const saved = fs.readFileSync(f.file);
  expect(f.receipts.inspect(f.source)).toEqual({ source: 'primary', value: f.value });
  fs.renameSync(f.file, f.file + '.bak');
  expect(f.receipts.inspect(f.source)).toEqual({ source: 'backup', value: f.value });
  expect(fs.existsSync(f.file)).toBe(false);
  expect(fs.readFileSync(f.file + '.bak')).toEqual(saved);
  fs.writeFileSync(f.file, '{');
  expect(f.receipts.inspect(f.source)).toEqual({ source: 'failed', path: f.file });
  expect(fs.readFileSync(f.file, 'utf8')).toBe('{');
  fs.unlinkSync(f.file);
  const read = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('read failed'), { code: 'EIO' });
  });
  try { expect(f.receipts.inspect(f.source)).toEqual({ source: 'failed', path: f.file }); }
  finally { read.mockRestore(); }
  expect(fs.readFileSync(f.file + '.bak')).toEqual(saved);
  fs.unlinkSync(f.file + '.bak');
  expect(f.receipts.inspect(f.source)).toEqual({ source: 'missing' });
});

function snapshotTree(dir: string): Map<string, Buffer | null> {
  const files = new Map<string, Buffer | null>();
  function visit(relative: string) {
    for (const entry of fs.readdirSync(path.join(dir, relative), { withFileTypes: true })) {
      const key = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        files.set(key, null);
        visit(key);
      } else {
        files.set(key, fs.readFileSync(path.join(dir, key)));
      }
    }
  }
  visit('');
  return files;
}

it.each(['delete', 'set-members'])('refuses %s for the other visible room with zero writes across the profile', async action => {
  const f = fixture();
  const rooms = path.join(profile.path, 'rooms');
  fs.mkdirSync(rooms);
  const store = (id: string) => path.join(rooms, id + '.json');
  const initial = { members: ['alice', 'mimi'], archived: false, revision: 7, cursor: f.progress };
  for (const id of [f.room, f.other]) {
    fs.writeFileSync(store(id), JSON.stringify({ ...initial, cursor: id === f.room ? f.progress : null }));
  }
  const read = (id: string): typeof initial => JSON.parse(fs.readFileSync(store(id), 'utf8'));
  f.ports.cursor.mockImplementation(async id => read(id).cursor);
  f.ports.snapshot.mockImplementation(async id => {
    if (!fs.existsSync(store(id))) return null;
    const room = read(id);
    return { id, archived: room.archived, joined: room.members.includes('alice') };
  });
  const attempt = async () => {
    const result = await inspectImportedGroup(f.source, f.ports);
    if (result.status !== 'matched') return;
    const state = read(result.roomId);
    if (action === 'delete') state.archived = true;
    else state.members = ['alice'];
    state.revision++;
    fs.writeFileSync(store(result.roomId), JSON.stringify(state));
  };
  f.receipts.save(f.source, { ...f.value, roomId: f.other });
  fs.renameSync(f.file, f.file + '.bak');
  const backup = snapshotTree(profile.path);
  await attempt();
  expect(snapshotTree(profile.path)).toEqual(backup);
  expect(f.ports.snapshot).not.toHaveBeenCalled();
  fs.renameSync(f.file + '.bak', f.file);
  const primary = snapshotTree(profile.path);
  await attempt();
  expect(f.ports.snapshot).toHaveBeenCalledWith(f.other);
  expect(snapshotTree(profile.path)).toEqual(primary);
  f.receipts.save(f.source, f.value);
  const expected = snapshotTree(profile.path);
  const changed = { ...initial, revision: 8, ...(action === 'delete' ? { archived: true } : { members: ['alice'] }) };
  expected.set(path.relative(profile.path, store(f.room)), Buffer.from(JSON.stringify(changed)));
  await attempt();
  expect(read(f.room)).toEqual(changed);
  expect(snapshotTree(profile.path)).toEqual(expected);
});

it('rejects unfinished import parts, old receipts, growing history and changing account generations', async () => {
  const f = fixture();
  const inspect = () => inspectImportedGroup(f.source, f.ports);
  f.ports.snapshot.mockResolvedValueOnce({ id: f.source, joined: true, archived: false });
  expect((await inspect()).status).toBe('unverified');
  f.ports.cursor.mockResolvedValueOnce(f.progress + ':000002');
  expect((await inspect()).status).toBe('unverified');
  f.ports.cursor.mockResolvedValueOnce(f.progress + ':000002:done');
  expect((await inspect()).status).toBe('matched');
  f.receipts.save(f.source, { sequence: 12, roomId: f.room });
  expect((await inspect()).status).toBe('unverified');
  f.receipts.save(f.source, f.value);
  f.ports.source.mockResolvedValueOnce({ sequence: 12, plans: [] }).mockResolvedValueOnce({ sequence: 13, plans: [] });
  expect((await inspect()).status).toBe('unverified');
  f.ports.cursor.mockImplementationOnce(async () => { f.invalidate(); return f.progress; });
  expect((await inspect()).status).toBe('unverified');
});

it('keeps files with the same group ID isolated by account, endpoint and actor', async () => {
  const f = fixture();
  for (const [endpoint, actor] of [['http://other.test', 'alice'], ['http://127.0.0.1', 'bob']] as const) {
    expect(chatMigrationReceipts(endpoint, actor, () => true).inspect(f.source).source).toBe('missing');
  }
  const owner = profile.path;
  profile.path = path.join(owner, 'another-owner');
  try {
    expect(chatMigrationReceipts('http://127.0.0.1', 'alice', () => true).inspect(f.source).source).toBe('missing');
    expect(fs.existsSync(profile.path)).toBe(false);
  } finally { profile.path = owner; }
});
