import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../localDb/schema.js';
import { createBlobStore } from '../../cindy-media/blobStore.js';
import { createMediaIngest } from '../../cindy-media/ingestCore.js';
import { createMediaRefCompensationJournal } from '../../cindy-media/refCompensationJournal.js';
import { createIntegrationCache } from '../../cindy-media/integrationCacheCore.js';
import { captureAvatarMedia, createAvatarCacheHost } from '../avatarCacheHostCore.js';

const buffer = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0]);

async function openMediaCache(writer: Database.Database, storageProfile: () => string, journalProfile: string) {
  writer.exec(fs.readFileSync(path.resolve(__dirname, '../../../../drizzle/0070_woozy_harpoon.sql'), 'utf8'));
  const { default: mediaLabels } = await import('../../../../drizzle/scripts/0071_bright_ultron') as {
    default: { run(db: Database.Database): void };
  };
  mediaLabels.run(writer);
  const db = drizzle(writer, { schema });
  const store = createBlobStore({ getUserDataDir: storageProfile });
  const journal = createMediaRefCompensationJournal({ getUserDataDir: () => journalProfile,
    activeOwnerScopeKey: () => 'owner', getActiveAppSession: () => ({ dataOwnerId: 'owner' }), isAppSessionBoundaryPending: () => false });
  const ingest = createMediaIngest({ blobStore: store, withMediaRefCompensation: journal.withMediaRefCompensation });
  return { db, store, cache: createIntegrationCache({ blobStore: store, ingestMedia: ingest.ingestMedia }) };
}

it('checks directory, ticket and owner before publishing and checks delivery separately from hold', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-writer-')));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const file = path.join(root, 'owner.db');
  const writer = new Database(file);
  const observer = new Database(file);
  try {
    let storageProfile = profile;
    const { db, store, cache } = await openMediaCache(writer, () => storageProfile, profile);
    const num = (key: string) => (observer.prepare('SELECT count(*) n FROM media_refs WHERE ref_id=?').get(key) as { n: number }).n;
    let held = false, authorized = true, leased = true, owner = 'owner', grant = true;
    let duringCheck = () => {};
    let afterDownload = () => {};
    const abort = new AbortController();
    const scope = { profile, key: 'owner:1', db, assertDeliveryCurrent() {
      duringCheck();
      abort.signal.throwIfAborted();
      if (!authorized || !leased || owner !== 'owner') throw Error('retired');
    }, assertWritable() { if (held) throw Error('held'); } };
    const ticket = { key: 'original-device-ticket', assertCurrent() { if (!grant) throw Error('ticket retired'); } };
    const download = async () => { afterDownload(); return { buffer }; };
    const ports = { cache, getBlobsRoot: store.getBlobsRoot, resolveSafe: store.resolveSafe, fetchPublic: download, fetchFromDevice: download };
    const media = captureAvatarMedia(ports, scope, 'device', ticket);
    const run = createAvatarCacheHost({ ...ports, capture: () => scope });
    const avatar = 'https://avatar.example.test/one.png';
    const request = { avatar, deviceId: 'device', fetch: true };
    expect(await run.resolve({ ...request, fetch: false }, ticket)).toBeNull();
    expect(fs.existsSync(path.join(profile, 'cindy-media'))).toBe(false);
    afterDownload = () => { grant = false; };
    await expect(run.resolve(request, ticket)).rejects.toThrow('ticket retired');
    grant = true;
    afterDownload = () => { owner = 'other'; };
    await expect(run.resolve(request, ticket)).rejects.toThrow('retired');
    owner = 'owner';
    afterDownload = () => { leased = false; };
    await expect(run.resolve(request, ticket)).rejects.toThrow('retired');
    leased = true;
    afterDownload = () => { storageProfile = path.join(root, 'other-storage'); };
    await expect(run.resolve(request, ticket)).rejects.toThrow('AVATAR_DIRECTORY_CHANGED');
    expect(fs.existsSync(storageProfile)).toBe(false);
    storageProfile = profile;
    afterDownload = () => { fs.renameSync(profile, profile + '-original'); fs.mkdirSync(profile); };
    await expect(run.resolve(request, ticket)).rejects.toThrow();
    expect(fs.readdirSync(profile)).toEqual([]);
    fs.rmdirSync(profile);
    fs.renameSync(profile + '-original', profile);
    expect(num('companion-avatar:' + avatar)).toBe(0);
    expect(fs.existsSync(path.join(profile, 'cindy-media'))).toBe(false);
    afterDownload = () => {};
    await expect(media.fetchFromDevice('other', 'blob', () => {})).rejects.toThrow('AVATAR_DEVICE_CHANGED');
    const key = 'companion-avatar:' + avatar;
    duringCheck = () => { if (num(key)) held = true; };
    const url = await run.resolve(request, ticket);
    expect(url).toMatch(/^cindy-media:\/\/blobs\//);
    expect(held).toBe(true);
    expect(num(key)).toBe(1);
    observer.prepare('UPDATE media_blobs SET last_access_at=1').run();
    expect(await run.resolve({ ...request, fetch: false }, ticket)).toBe(url);
    expect(observer.prepare('SELECT last_access_at FROM media_blobs').get()).toEqual({ last_access_at: 1 });
    for (const [name, retire] of [
      ['account', () => { owner = 'other'; }], ['lease', () => { leased = false; }],
      ['document', () => { authorized = false; }], ['abort', () => abort.abort()],
    ] as const) {
      owner = 'owner'; leased = true; authorized = true; held = false;
      duringCheck = () => { if (num(name)) retire(); };
      await expect(media.put(name, buffer, 'image/png', () => {})).rejects.toThrow();
      expect(num(name)).toBe(1);
    }
  } finally {
    observer.close(); writer.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});

it('serves avatars from a linked profile directory and rejects a retargeted link', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-linked-')));
  const target = path.join(root, 'profile-target');
  const other = path.join(root, 'profile-other');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(target);
  fs.mkdirSync(other);
  fs.symlinkSync(target, profile, process.platform === 'win32' ? 'junction' : 'dir');
  const writer = new Database(path.join(root, 'owner.db'));
  try {
    const { db, store, cache } = await openMediaCache(writer, () => profile, profile);
    let afterDownload = () => {};
    const download = async () => { afterDownload(); return { buffer }; };
    const scope = { profile, key: 'owner:1', db, assertDeliveryCurrent() {}, assertWritable() {} };
    const run = createAvatarCacheHost({ cache, getBlobsRoot: store.getBlobsRoot, resolveSafe: store.resolveSafe,
      fetchPublic: download, fetchFromDevice: download, capture: () => scope });
    const request = { avatar: 'https://avatar.example.test/linked.png', deviceId: null, fetch: true };
    const url = await run.resolve(request);
    expect(url).toMatch(/^cindy-media:\/\/blobs\//);
    expect(fs.existsSync(path.join(target, 'cindy-media', 'blobs'))).toBe(true);
    expect(await run.resolve({ ...request, fetch: false })).toBe(url);
    afterDownload = () => { fs.rmSync(profile); fs.symlinkSync(other, profile, process.platform === 'win32' ? 'junction' : 'dir'); };
    await expect(run.resolve({ ...request, avatar: 'https://avatar.example.test/retarget.png' })).rejects.toThrow('AVATAR_DIRECTORY_CHANGED');
    expect(fs.readdirSync(other)).toEqual([]);
  } finally {
    writer.close(); fs.rmSync(root, { recursive: true, force: true });
  }
});
