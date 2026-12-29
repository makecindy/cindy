import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { publishSharingVault, readSharingVault, sharingVaultFiles, type SharingVaultCodec } from '../agentNetSharingVaultCore.js';

const codec: SharingVaultCodec = {
  encrypt: text => Buffer.from(text).toString('base64'),
  decrypt: text => Buffer.from(text, 'base64').toString(),
};
let profile: string;
beforeEach(() => { profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shared-task-vault-'))); });
afterEach(() => { fs.rmSync(profile, { recursive: true, force: true }); });
const name = (owner: string, v = 2) => path.join(profile, owner, 'agent-net', 'sharing-v' + v + '.enc');

it('round trips both formats in separate profiles and retains previously published bytes on revocation', () => {
  for (const v of [2, 3] as const) {
    const file = name('A', v);
    const doc = readSharingVault(profile, file, v, codec);
    expect(fs.existsSync(file)).toBe(false);
    publishSharingVault(profile, file, doc, codec, () => {});
    const before = fs.readFileSync(file);
    const entries = fs.readdirSync(path.dirname(file));
    expect(before.toString()).not.toContain(doc.seed);
    expect(readSharingVault(profile, file, v, codec)).toEqual(doc);
    expect(readSharingVault(profile, name('B', v), v, codec).seed).not.toBe(doc.seed);
    expect(() => sharingVaultFiles.publish(profile, file, 'replacement', () => {
      if (fs.readdirSync(path.dirname(file)).some(entry => entry.endsWith('.tmp') && fs.readFileSync(path.join(path.dirname(file),entry)).length)) {
        throw Error('lease revoked');
      }
    })).toThrow('lease revoked');
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readdirSync(path.dirname(file))).toEqual(entries);
  }
});
it('refuses malformed ciphertext and preserves an existing hard-linked target', () => {
  const file = name('A');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'unreadable');
  expect(() => readSharingVault(profile, file, 2, codec)).toThrow('UNREADABLE');
  const sentinel = path.join(profile, 'sentinel');
  fs.linkSync(file, sentinel);
  expect(() => sharingVaultFiles.publish(profile, file, 'new', () => {})).toThrow();
  expect(fs.readFileSync(sentinel, 'utf8')).toBe('unreadable');
});
it('keeps the original directory pinned and detects replacement before publication', () => {
  const dir = path.dirname(name('A'));
  fs.mkdirSync(dir, { recursive: true });
  let attempted = false;
  expect(() => sharingVaultFiles.publish(profile, name('A'), 'cipher', () => {
    if (!attempted && fs.readdirSync(dir).length) {
      attempted = true;
      fs.renameSync(dir, dir + '-old');
      fs.mkdirSync(dir);
    }
  })).toThrow();
  expect(attempted).toBe(true);
  expect(fs.existsSync(name('A'))).toBe(false);
});
it('reads and publishes no-owner fallback vaults rooted under physical os.tmpdir()', () => {
  const physicalTmp = fs.realpathSync.native(path.resolve(os.tmpdir()));
  const fallbackRoot = path.join(physicalTmp, 'cindy-no-session', String(process.pid), 'vault-core-test-' + process.hrtime.bigint().toString());
  const file = path.join(fallbackRoot, 'self-hosted-relay', 'agent-net', 'sharing-v2.enc');
  try {
    const doc = readSharingVault(physicalTmp, file, 2, codec);
    expect(fs.existsSync(file)).toBe(false);
    publishSharingVault(physicalTmp, file, doc, codec, () => {});
    expect(readSharingVault(physicalTmp, file, 2, codec)).toEqual(doc);
    expect(() => readSharingVault(profile, file, 2, codec)).toThrow('AGENT_NET_SHARING_VAULT_UNAVAILABLE');
  } finally {
    fs.rmSync(fallbackRoot, { recursive: true, force: true });
  }
});

it('reads and publishes vaults when the configured userData root or its ancestor is a startup-approved link while rejecting linked children and post-startup swaps', () => {
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const previousUserDataDir = getUserDataDir();
  try {
    const physical = path.join(profile, 'external-userdata');
    const linkedRoot = path.join(profile, 'linked-userdata');
    const outside = path.join(profile, 'outside');
    fs.mkdirSync(physical, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(physical, linkedRoot, dirLinkType);
    configureUserDataDir(linkedRoot);
    const file = path.join(linkedRoot, 'A', 'agent-net', 'sharing-v2.enc');
    const doc = readSharingVault(linkedRoot, file, 2, codec);
    publishSharingVault(linkedRoot, file, doc, codec, () => {});
    expect(readSharingVault(linkedRoot, file, 2, codec)).toEqual(doc);
    fs.symlinkSync(outside, path.join(physical, 'escaped'), dirLinkType);
    expect(() => readSharingVault(linkedRoot, path.join(linkedRoot, 'escaped', 'agent-net', 'sharing-v2.enc'), 2, codec)).toThrow();

    const replacementDir = path.join(profile, 'replacement-ordinary-dir');
    fs.mkdirSync(replacementDir, { recursive: true });
    fs.unlinkSync(linkedRoot);
    fs.renameSync(replacementDir, linkedRoot);
    configureUserDataDir(linkedRoot);
    expect(() => publishSharingVault(linkedRoot, file, doc, codec, () => {})).toThrow();
    expect(() => readSharingVault(linkedRoot, file, 2, codec)).toThrow();
    expect(fs.existsSync(file)).toBe(false);

    const physicalRoaming = path.join(profile, 'physical-roaming');
    const alternateRoaming = path.join(profile, 'alternate-roaming');
    const linkedRoaming = path.join(profile, 'Roaming');
    const ancestorUserData = path.join(linkedRoaming, 'Cindy');
    fs.mkdirSync(path.join(physicalRoaming, 'Cindy'), { recursive: true });
    fs.mkdirSync(path.join(alternateRoaming, 'Cindy'), { recursive: true });
    fs.symlinkSync(physicalRoaming, linkedRoaming, dirLinkType);
    configureUserDataDir(ancestorUserData);
    const ancestorFile = path.join(ancestorUserData, 'A', 'agent-net', 'sharing-v2.enc');
    const ancestorDoc = readSharingVault(ancestorUserData, ancestorFile, 2, codec);
    publishSharingVault(ancestorUserData, ancestorFile, ancestorDoc, codec, () => {});
    expect(readSharingVault(ancestorUserData, ancestorFile, 2, codec)).toEqual(ancestorDoc);

    fs.unlinkSync(linkedRoaming);
    fs.symlinkSync(alternateRoaming, linkedRoaming, dirLinkType);
    configureUserDataDir(ancestorUserData);
    expect(() => publishSharingVault(ancestorUserData, ancestorFile, ancestorDoc, codec, () => {})).toThrow();
    expect(() => readSharingVault(ancestorUserData, ancestorFile, 2, codec)).toThrow();
    expect(fs.existsSync(path.join(alternateRoaming, 'Cindy', 'A', 'agent-net', 'sharing-v2.enc'))).toBe(false);

    const normalRoot = path.join(profile, 'normal-userdata');
    fs.mkdirSync(normalRoot, { recursive: true });
    configureUserDataDir(normalRoot);
    const normalFile = path.join(normalRoot, 'A', 'agent-net', 'sharing-v2.enc');
    const normalDoc = readSharingVault(normalRoot, normalFile, 2, codec);
    publishSharingVault(normalRoot, normalFile, normalDoc, codec, () => {});
    fs.rmSync(normalRoot, { recursive: true, force: true });
    fs.symlinkSync(outside, normalRoot, dirLinkType);
    configureUserDataDir(normalRoot);
    expect(() => publishSharingVault(normalRoot, normalFile, normalDoc, codec, () => {})).toThrow();
    expect(() => readSharingVault(normalRoot, normalFile, 2, codec)).toThrow();
    expect(fs.existsSync(path.join(outside, 'A', 'agent-net', 'sharing-v2.enc'))).toBe(false);
  } finally {
    configureUserDataDir(previousUserDataDir);
  }
});

it('allows concurrent sibling renames in userData root while pinning a nested sharing vault parent', () => {
  const file = name('A', 2);
  const doc = readSharingVault(profile, file, 2, codec);
  const siblingA = path.join(profile, 'concurrent-a.tmp');
  const siblingB = path.join(profile, 'concurrent-b.txt');
  fs.writeFileSync(siblingA, 'ok');
  let renamedInRoot = false;
  publishSharingVault(profile, file, doc, codec, () => {
    if (!renamedInRoot && fs.existsSync(siblingA)) {
      fs.renameSync(siblingA, siblingB);
      renamedInRoot = true;
    }
  });
  expect(renamedInRoot).toBe(true);
  expect(fs.readFileSync(siblingB, 'utf8')).toBe('ok');
  expect(readSharingVault(profile, file, 2, codec)).toEqual(doc);
});
