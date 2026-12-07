/**
 * The file provider sync keeps on this computer. Production entry: the storage's own load/update,
 * against real temporary files (the write goes through the shared cross-process lock); the last
 * case runs the sync core on top of it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { createProviderSync } from '../providerSyncCore.js';
import { createProviderSyncFileStorage, providerSyncFileName } from '../providerSyncStorage.js';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-sync-storage-test-'));
let dir = fixtureRoot;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(fixtureRoot, 'case-'));
});
afterAll(async () => {
  await fs.promises.rm(fixtureRoot, { recursive: true, force: true });
});

const EMPTY = { v: 1, rows: {}, queue: [] };
const fileOf = (account: string | null) => path.join(dir, account ?? 'nobody', 'provider-sync', providerSyncFileName('https://chat.example'));

/** One process on this computer; `session.account` is who is signed in there right now. */
function open(session: { account: string | null }, assertWritable?: () => void) {
  return createProviderSyncFileStorage({
    account: () => session.account,
    filePath: () => fileOf(session.account),
    log: { info: () => undefined, warn: () => undefined },
    ...(assertWritable ? { assertWritable } : {}),
  });
}

/** The file is still there but cannot be read (its permissions changed, the disk reports an error). */
function denyReading(file: string) {
  const read = fs.readFileSync as (...args: unknown[]) => unknown;
  return vi.spyOn(fs, 'readFileSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
    if (target === file) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    return read(target, ...rest);
  }) as never);
}

describe('provider sync file storage', () => {
  it('starts empty, keeps what was written, and shows it to another process on the same computer', async () => {
    const session = { account: 'alice' };
    const desktop = open(session);
    const host = open(session);
    await expect(desktop.load('alice')).resolves.toEqual(EMPTY);
    await desktop.update('alice', (current) => {
      expect(current).toEqual(EMPTY);
      return { v: 1, rows: { 'providers.index.v1': { value: { v: 1 }, revision: 2 } }, queue: [{ id: 'from-desktop' }] };
    });
    // The other process builds on what is on disk now, not on what it read earlier.
    await host.update('alice', (current) => {
      const stored = current as { rows: object; queue: unknown[] };
      return { ...stored, queue: [...stored.queue, { id: 'from-host' }] };
    });
    const expected = {
      v: 1,
      rows: { 'providers.index.v1': { value: { v: 1 }, revision: 2 } },
      queue: [{ id: 'from-desktop' }, { id: 'from-host' }],
    };
    await expect(desktop.load('alice')).resolves.toEqual(expected);
    await expect(open(session).load('alice')).resolves.toEqual(expected);
  });

  it('refuses to read or write for an account that is no longer the one signed in', async () => {
    const session: { account: string | null } = { account: 'alice' };
    const storage = open(session);
    await storage.update('alice', () => ({ v: 1, rows: {}, queue: [{ id: 'alice-change' }] }));

    session.account = 'bob';
    await expect(storage.load('alice')).rejects.toThrow('account changed');
    await expect(storage.update('alice', () => ({ v: 1, rows: {}, queue: [{ id: 'late' }] }))).rejects.toThrow('account changed');
    expect(fs.existsSync(fileOf('bob'))).toBe(false);
    await expect(storage.load('bob')).resolves.toEqual(EMPTY);

    session.account = null;
    await expect(storage.load('alice')).rejects.toThrow('account changed');
    session.account = 'alice';
    await expect(storage.load('alice')).resolves.toMatchObject({ queue: [{ id: 'alice-change' }] });
  });

  it('keeps one file per chat server', () => {
    const cn = providerSyncFileName('https://chat.cn.example');
    expect(cn).toMatch(/^[0-9a-f]{16}\.json$/);
    expect(providerSyncFileName('https://chat.cn.example/')).toBe(cn);
    expect(providerSyncFileName('https://chat.global.example')).not.toBe(cn);
    expect(providerSyncFileName(null)).toBe('none.json');
    expect(providerSyncFileName('/')).toBe('none.json');
  });

  it('keeps a file it cannot read and does not write over it', async () => {
    const session = { account: 'alice' };
    const file = fileOf('alice');
    const waiting = JSON.stringify({ v: 1, rows: {}, queue: [{ id: 'made-offline' }] });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, waiting);
    const overwrite = vi.fn(() => ({ v: 1, rows: {}, queue: [] }));

    const denied = denyReading(file);
    try {
      const storage = open(session);
      // Not the same as having nothing: it says so, and it does not start a new file over this one.
      await expect(storage.load('alice')).rejects.toThrow('unavailable');
      await expect(storage.update('alice', overwrite)).rejects.toThrow('unreadable');
    } finally {
      denied.mockRestore();
    }
    expect(overwrite).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(waiting);
    // Readable again: what was waiting in it is still there, and writing works as before.
    const storage = open(session);
    await expect(storage.load('alice')).resolves.toMatchObject({ queue: [{ id: 'made-offline' }] });
    await storage.update('alice', (current) => ({ ...(current as object), queue: [{ id: 'made-offline' }, { id: 'next' }] }));
    await expect(open(session).load('alice')).resolves.toMatchObject({ queue: [{ id: 'made-offline' }, { id: 'next' }] });

    // A file whose content is damaged is treated the same way: left as it is until it is repaired or removed.
    const damaged = '{ "queue": [{ "id": "made-offline" }';
    fs.writeFileSync(file, damaged);
    await expect(open(session).load('alice')).rejects.toThrow('unavailable');
    await expect(open(session).update('alice', overwrite)).rejects.toThrow('unreadable');
    expect(overwrite).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(damaged);
    fs.rmSync(file);
    await expect(open(session).load('alice')).resolves.toEqual(EMPTY);

    // A file of the right kind with parts in another shape is read as empty rather than passed on.
    fs.writeFileSync(file, JSON.stringify({ v: 'x', rows: [], queue: 'none' }));
    await expect(open(session).load('alice')).resolves.toEqual(EMPTY);
  });

  it('hands over the file as it is, and leaves it untouched when the change is abandoned', async () => {
    const session = { account: 'alice' };
    // Written by a newer version: another format number, a queued change this version cannot read.
    const newer = { v: 2, rows: { later: { shape: true } }, queue: [{ id: 'theirs', intent: { type: 'future' } }] };
    fs.mkdirSync(path.dirname(fileOf('alice')), { recursive: true });
    fs.writeFileSync(fileOf('alice'), JSON.stringify({ ...newer, extra: 'kept' }));
    const before = fs.readFileSync(fileOf('alice'), 'utf-8');
    await expect(open(session).update('alice', (current) => {
      // The caller sees the format number and every queued change as they are, and decides.
      expect(current).toEqual(newer);
      throw new Error('not mine to rewrite');
    })).rejects.toThrow('not mine to rewrite');
    expect(fs.readFileSync(fileOf('alice'), 'utf-8')).toBe(before);
    // The lock is free again: the next write goes through.
    await open(session).update('alice', (current) => ({ ...(current as object), queue: [] }));
    expect(JSON.parse(fs.readFileSync(fileOf('alice'), 'utf-8'))).toEqual({ v: 2, rows: newer.rows, extra: 'kept' });
  });

  it('does not write while this process is not allowed to', async () => {
    const session = { account: 'alice' };
    let held = true;
    const storage = open(session, () => {
      if (held) throw new Error('profile is held');
    });
    await expect(storage.update('alice', () => ({ v: 1, rows: {}, queue: [{ id: 'x' }] }))).rejects.toThrow('profile is held');
    expect(fs.existsSync(fileOf('alice'))).toBe(false);
    await expect(storage.load('alice')).resolves.toEqual(EMPTY);
    held = false;
    await storage.update('alice', () => ({ v: 1, rows: {}, queue: [{ id: 'x' }] }));
    await expect(storage.load('alice')).resolves.toMatchObject({ queue: [{ id: 'x' }] });
  });

  it('still has the changes that were waiting once a file it could not read can be read again', async () => {
    const session = { account: 'alice' };
    const file = fileOf('alice');
    /** Cindy on this computer with no connection: nothing can be sent, so every change has to wait in the file. */
    const cindy = () => createProviderSync({
      preferences: createAccountPreferences({
        request: async () => { throw new TypeError('fetch failed'); },
        operationPrefix: 'providers',
      }),
      storage: open(session),
      account: () => session.account,
      deviceId: () => 'laptop-1',
      now: () => Date.now(),
      log: { info: () => undefined, warn: () => undefined },
    });
    const add = (entryKey: string) => ({ type: 'entry.add', entryKey, entry: { kind: 'api', name: entryKey } }) as const;

    const first = cindy();
    first.start();
    await expect(first.submit(add('made-offline'))).resolves.toEqual({ status: 'queued' });
    first.stop();
    const kept = fs.readFileSync(file, 'utf-8');

    // The next time Cindy starts, the file cannot be read.
    const denied = denyReading(file);
    try {
      const second = cindy();
      second.start();
      // Nothing can be kept on this computer meanwhile, and it says so rather than start a new file over the old one.
      await expect(second.submit(add('another'))).resolves.toEqual({ status: 'rejected', reason: 'storage-failed' });
      expect(second.snapshot().pending).toBe(0);
      second.stop();
    } finally {
      denied.mockRestore();
    }
    expect(fs.readFileSync(file, 'utf-8')).toBe(kept);

    const third = cindy();
    third.start();
    await third.sync();
    expect(third.snapshot().pending).toBe(1);
    expect(third.snapshot().index.order).toEqual(['made-offline']);
    third.stop();
  });
});
