import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createIconSlotCodec, iconDigest } from '../iconCacheSlotCore.js';
import { createIconCacheTransactions } from '../iconCacheTransactions.js';

const bytes = Buffer.from('89504e470d0a1a0a0102', 'hex');
const cacheKey = 'plugin-market-icon:full:' + iconDigest(bytes);
const secret = Buffer.alloc(32, 71);
const check = () => {};
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture(withWriter = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'market-icons-')));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const directory = path.join(profile, 'cache');
  fs.mkdirSync(directory, { mode: 0o700 });
  function open(owner = 'A', key = secret) {
    const store = createIconCacheTransactions({ profile, directory, owner, secret: key,
      writer: withWriter ? { runExclusive: async run => run() } : undefined });
    cleanup.push(() => store.close());
    return store;
  }
  return { root, profile, directory, open, store: open(), codec: createIconSlotCodec('A', secret) };
}

describe('authenticated icon envelope', () => {
  it('binds the owner, content and variant even when two partitions share key material', () => {
    const a = createIconSlotCodec('A', secret);
    const b = createIconSlotCodec('B', secret);
    const { slot, url } = a.seal(cacheKey, bytes);
    expect(a.open(cacheKey, slot)).toBe(url);
    expect(b.open(cacheKey, slot)).toBeNull();
    expect(a.open(cacheKey.replace('full', 'thumb'), slot)).toBeNull();
    for (const offset of [0, 15, slot.length - 33, slot.length - 1]) {
      const corrupt = Buffer.from(slot);
      corrupt[offset] ^= 1;
      expect(a.open(cacheKey, corrupt)).toBeNull();
    }
    expect(a.open(cacheKey, bytes)).toBeNull();
  });
  it('bounds and sniffs the payload and verifies the digest for full, independently of thumb', () => {
    const a = createIconSlotCodec('A', secret);
    const wrong = 'plugin-market-icon:full:' + '0'.repeat(64);
    expect(() => a.seal(wrong, bytes)).toThrow();
    expect(() => a.seal(wrong.replace('full', 'thumb'), Buffer.from('not an image'))).toThrow();
    expect(() => a.seal(wrong.replace('full', 'thumb'), Buffer.alloc(1024 * 1024 + 1))).toThrow();
    const thumb = wrong.replace('full', 'thumb');
    expect(a.open(thumb, a.seal(thumb, bytes).slot)).toMatch(/^data:image\/png;/);
    expect(() => createIconSlotCodec('A', Buffer.alloc(0))).toThrow();
  });
});

describe.runIf(process.platform !== 'win32')('private pinned directory transactions', () => {
  it('reopens offline and rejects copied, damaged and legacy slots without repairing them', async () => {
    const f = fixture();
    const url = await f.store.put(cacheKey, bytes, check);
    f.store.close();
    expect(f.open().get(cacheKey, check)).toBe(url);
    const a = path.join(f.directory, f.codec.name(cacheKey));
    const b = path.join(f.directory, createIconSlotCodec('B', secret).name(cacheKey));
    fs.copyFileSync(a, b);
    expect(f.open('B').get(cacheKey, check)).toBeNull();
    const raw = fs.readFileSync(a);
    raw[raw.length - 1] ^= 16;
    fs.writeFileSync(a, raw);
    expect(f.open().get(cacheKey, check)).toBeNull();
    expect(fs.readFileSync(a)).toEqual(raw);
    fs.writeFileSync(a, bytes);
    expect(f.open().get(cacheKey, check)).toBeNull();
  });
  it.each(['symlink', 'hardlink'])('rejects %s leaves on both get and replace', async kind => {
    const f = fixture();
    const external = path.join(f.root, 'external');
    fs.writeFileSync(external, 'sentinel');
    const leaf = path.join(f.directory, f.codec.name(cacheKey));
    if (kind === 'symlink') fs.symlinkSync(external, leaf); else fs.linkSync(external, leaf);
    expect(() => f.store.get(cacheKey, check)).toThrow();
    await expect(f.store.put(cacheKey, bytes, check)).rejects.toThrow();
    expect(fs.readFileSync(external, 'utf8')).toBe('sentinel');
    expect(fs.readdirSync(f.directory)).toEqual([f.codec.name(cacheKey)]);
  });
  it('rejects redirection and a real successor directory without reaching either tree', async () => {
    const f = fixture();
    const old = f.directory + '-old';
    const external = path.join(f.root, 'external');
    fs.mkdirSync(external);
    fs.renameSync(f.directory, old);
    fs.symlinkSync(external, f.directory, 'dir');
    await expect(f.store.put(cacheKey, bytes, check)).rejects.toThrow();
    fs.unlinkSync(f.directory);
    fs.mkdirSync(f.directory, { mode: 0o700 });
    await expect(f.store.put(cacheKey, bytes, check)).rejects.toThrow();
    expect(() => f.store.get(cacheKey, check)).toThrow();
    expect(fs.readdirSync(external)).toEqual([]);
    expect(fs.readdirSync(old)).toEqual([]);
  });
  it('requires an exclusive writer and checks admission before recording intent', async () => {
    const f = fixture(false);
    await expect(f.store.put(cacheKey, bytes, check)).rejects.toThrow('unavailable');
    await expect(f.store.recover(check)).rejects.toThrow('unavailable');
    const live = fixture();
    await expect(live.store.put(cacheKey, bytes, () => { throw Error('revoked'); })).rejects.toThrow('revoked');
    expect(fs.readdirSync(live.directory)).toEqual([]);
  });
  it.each(['intent', 'identified-empty', 'synced', 'replaced', 'published'])(
    'recovers only authenticated transaction residue after interruption at %s', async point => {
    const f = fixture();
    const target = path.join(f.directory, f.codec.name(cacheKey));
    const keep = path.join(f.directory, 'unrelated.tmp');
    fs.writeFileSync(keep, 'keep');
    function interrupt() {
      const entries = fs.readdirSync(f.directory);
      const temp = entries.find(name => name !== 'unrelated.tmp' && name.endsWith('.tmp'));
      const record = entries.find(name => name.endsWith('.journal'));
      if (!record) return;
      const journal = fs.readFileSync(path.join(f.directory, record), 'utf8');
      if (point === 'intent' && journal.length && !temp) throw Error('interrupted');
      if (point === 'identified-empty' && temp && journal.trim().split('\n').length === 2) throw Error('interrupted');
      if (point === 'published' && fs.existsSync(target)) throw Error('interrupted');
      if (temp && fs.statSync(path.join(f.directory, temp)).size > 0 && ['synced', 'replaced'].includes(point)) {
        if (point === 'replaced') {
          fs.renameSync(path.join(f.directory, temp), path.join(f.directory, 'moved'));
          fs.writeFileSync(path.join(f.directory, temp), 'successor');
        }
        throw Error('interrupted');
      }
    }
    await expect(f.store.put(cacheKey, bytes, interrupt)).rejects.toThrow('interrupted');
    f.store.close();
    const recovered = f.open();
    await recovered.recover(check);
    await recovered.recover(check);
    expect(fs.readFileSync(keep, 'utf8')).toBe('keep');
    const entries = fs.readdirSync(f.directory);
    if (point === 'identified-empty' || point === 'replaced') {
      const temp = entries.find(name => name !== 'unrelated.tmp' && name.endsWith('.tmp'))!;
      expect(fs.readFileSync(path.join(f.directory, temp), 'utf8')).toBe(point === 'replaced' ? 'successor' : '');
    } else {
      expect(entries.sort()).toEqual((point === 'published' ? [path.basename(target), 'unrelated.tmp'] : ['unrelated.tmp']).sort());
    }
    expect(Boolean(recovered.get(cacheKey, check))).toBe(point === 'published');
  });
});


it.runIf(process.platform !== 'win32')('checks the pinned parent again between staging and replacement', async () => {
  const f = fixture();
  const archived = f.directory + '-moved';
  const outside = path.join(f.root, 'successor');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sentinel'), 'original');
  function redirect() {
    if (fs.existsSync(archived)) return;
    const staged = fs.readdirSync(f.directory).find(name => name.endsWith('.tmp'));
    if (!staged || fs.statSync(path.join(f.directory, staged)).size === 0) return;
    fs.renameSync(f.directory, archived);
    fs.symlinkSync(outside, f.directory, 'dir');
  }
  await expect(f.store.put(cacheKey, bytes, redirect)).rejects.toThrow();
  expect(fs.readdirSync(outside)).toEqual(['sentinel']);
  expect(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8')).toBe('original');
  expect(fs.readdirSync(archived).some(name => name.endsWith('.icon'))).toBe(false);
});

it.runIf(process.platform !== 'win32')('leaves an unsigned journal, hardlinked journal and unclaimed temporary file untouched', async () => {
  const f = fixture();
  const id = '01234567-89ab-4cde-8123-456789abcdef';
  const journal = path.join(f.directory, 'txn-' + id + '.journal');
  const candidate = path.join(f.directory, id + '.tmp');
  fs.writeFileSync(journal, JSON.stringify([[id, cacheKey, iconDigest(bytes)], '00'.repeat(32)]) + '\n');
  fs.writeFileSync(candidate, 'somebody else');
  await f.store.recover(check);
  expect(fs.readFileSync(candidate, 'utf8')).toBe('somebody else');
  expect(fs.existsSync(journal)).toBe(true);
  fs.linkSync(journal, path.join(f.root, 'another-link'));
  await f.store.recover(check);
  expect(fs.existsSync(journal)).toBe(true);
});

it.runIf(process.platform === 'win32')('requires the packaged directory reader and refuses persistent mutation on Windows', async () => {
  const f = fixture();
  await expect(f.store.put(cacheKey, bytes, check)).rejects.toThrow('writer unavailable');
  await expect(f.store.recover(check)).rejects.toThrow('writer unavailable');
  expect(fs.readdirSync(f.directory)).toEqual([]);
});

it.runIf(process.platform === 'win32')('refuses a junction into a different physical cache directory', () => {
  const f = fixture();
  const junction = path.join(f.root, 'redirect');
  fs.symlinkSync(f.directory, junction, 'junction');
  expect(() => createIconCacheTransactions({
    profile: f.root, directory: junction, owner: 'A', secret,
  })).toThrow();
  expect(fs.readdirSync(f.directory)).toEqual([]);
});
