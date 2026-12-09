import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccountPreferences } from '../../account-preferences/accountPreferencesCore.js';
import { createProviderSync } from '../providerSyncCore.js';
import {
  createProviderSyncFileStorage,
  createProviderUseRecordFileStorage,
  providerSyncFileName,
  providerUseRecordFileName,
} from '../providerSyncStorage.js';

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

function open(session: { account: string | null }, assertWritable?: () => void) {
  return createProviderSyncFileStorage({
    account: () => session.account,
    filePath: () => fileOf(session.account),
    log: { info: () => undefined, warn: () => undefined },
    ...(assertWritable ? { assertWritable } : {}),
  });
}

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
      await expect(storage.load('alice')).rejects.toThrow('unavailable');
      await expect(storage.update('alice', overwrite)).rejects.toThrow('unreadable');
    } finally {
      denied.mockRestore();
    }
    expect(overwrite).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(waiting);
    const storage = open(session);
    await expect(storage.load('alice')).resolves.toMatchObject({ queue: [{ id: 'made-offline' }] });
    await storage.update('alice', (current) => ({ ...(current as object), queue: [{ id: 'made-offline' }, { id: 'next' }] }));
    await expect(open(session).load('alice')).resolves.toMatchObject({ queue: [{ id: 'made-offline' }, { id: 'next' }] });

    const damaged = '{ "queue": [{ "id": "made-offline" }';
    fs.writeFileSync(file, damaged);
    await expect(open(session).load('alice')).rejects.toThrow('unavailable');
    await expect(open(session).update('alice', overwrite)).rejects.toThrow('unreadable');
    expect(overwrite).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf-8')).toBe(damaged);
    fs.rmSync(file);
    await expect(open(session).load('alice')).resolves.toEqual(EMPTY);

    fs.writeFileSync(file, JSON.stringify({ v: 'x', rows: [], queue: 'none' }));
    await expect(open(session).load('alice')).resolves.toEqual(EMPTY);
  });

  it('hands over the file as it is, and leaves it untouched when the change is abandoned', async () => {
    const session = { account: 'alice' };
    const newer = { v: 2, rows: { later: { shape: true } }, queue: [{ id: 'theirs', intent: { type: 'future' } }] };
    fs.mkdirSync(path.dirname(fileOf('alice')), { recursive: true });
    fs.writeFileSync(fileOf('alice'), JSON.stringify({ ...newer, extra: 'kept' }));
    const before = fs.readFileSync(fileOf('alice'), 'utf-8');
    await expect(open(session).update('alice', (current) => {
      expect(current).toEqual(newer);
      throw new Error('not mine to rewrite');
    })).rejects.toThrow('not mine to rewrite');
    expect(fs.readFileSync(fileOf('alice'), 'utf-8')).toBe(before);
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

  it('keeps what this computer recorded in a file of its own, by the same rules', async () => {
    const session: { account: string | null } = { account: 'alice' };
    const recordOf = (account: string) => path.join(dir, account, 'provider-sync', providerUseRecordFileName('https://chat.example'));
    const record = () => createProviderUseRecordFileStorage({
      account: () => session.account,
      filePath: () => recordOf(session.account ?? 'nobody'),
      log: { info: () => undefined, warn: () => undefined },
    });
    expect(providerUseRecordFileName('https://chat.example/')).toBe(`record-${providerSyncFileName('https://chat.example')}`);
    expect(recordOf('alice')).not.toBe(fileOf('alice'));

    const none = { v: 1, devices: {} };
    await expect(record().load('alice')).resolves.toEqual(none);
    await record().update('alice', (current) => {
      expect(current).toEqual(none);
      return { v: 1, devices: { 'studio-1': { entries: { 'builtin:anthropic': { key: 'anthropic' } } } } };
    });
    await record().update('alice', (current) => {
      const stored = current as { devices: Record<string, unknown> };
      return { v: 1, devices: { ...stored.devices, 'host-2': { entries: {} } } };
    });
    const kept = { v: 1, devices: { 'studio-1': { entries: { 'builtin:anthropic': { key: 'anthropic' } } }, 'host-2': { entries: {} } } };
    await expect(record().load('alice')).resolves.toEqual(kept);
    await expect(open(session).load('alice')).resolves.toEqual(EMPTY);

    const storage = record();
    session.account = 'bob';
    await expect(storage.load('alice')).rejects.toThrow('account changed');
    await expect(storage.update('alice', () => none)).rejects.toThrow('account changed');
    await expect(storage.load('bob')).resolves.toEqual(none);
    session.account = 'alice';

    const overwrite = vi.fn(() => none);
    const denied = denyReading(recordOf('alice'));
    try {
      await expect(record().load('alice')).rejects.toThrow('unavailable');
      await expect(record().update('alice', overwrite)).rejects.toThrow('unreadable');
    } finally {
      denied.mockRestore();
    }
    expect(overwrite).not.toHaveBeenCalled();
    await expect(record().load('alice')).resolves.toEqual(kept);
  });

  it('still has the changes that were waiting once a file it could not read can be read again', async () => {
    const session = { account: 'alice' };
    const file = fileOf('alice');
    const cindy = () => createProviderSync({
      preferences: createAccountPreferences({
        request: async () => { throw new TypeError('fetch failed'); },
        operationPrefix: 'providers',
      }),
      storage: open(session),
      account: () => session.account,
      deviceId: () => 'laptop-1',
      appVersion: () => '1.0.0',
      now: () => Date.now(),
      log: { info: () => undefined, warn: () => undefined },
    });
    const add = (entryKey: string) => ({ type: 'entry.add', entryKey, entry: { kind: 'api', name: entryKey } }) as const;

    const first = cindy();
    first.start();
    await expect(first.submit(add('made-offline'))).resolves.toEqual({ status: 'queued' });
    first.stop();
    const kept = fs.readFileSync(file, 'utf-8');

    const denied = denyReading(file);
    try {
      const second = cindy();
      second.start();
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
