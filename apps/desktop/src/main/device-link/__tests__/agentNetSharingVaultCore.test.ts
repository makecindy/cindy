import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { configureUserDataDir } from '../../userDataPath.js';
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
it('reads and publishes vaults when the configured userData root is a symlink while still rejecting symlinked children', () => {
  if (process.platform === 'win32') return;
  const physical = path.join(profile, 'external-userdata');
  const linkedRoot = path.join(profile, 'linked-userdata');
  const outside = path.join(profile, 'outside');
  fs.mkdirSync(physical, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(physical, linkedRoot);
  configureUserDataDir(linkedRoot);
  const file = path.join(linkedRoot, 'A', 'agent-net', 'sharing-v2.enc');
  const doc = readSharingVault(linkedRoot, file, 2, codec);
  publishSharingVault(linkedRoot, file, doc, codec, () => {});
  expect(readSharingVault(linkedRoot, file, 2, codec)).toEqual(doc);
  fs.symlinkSync(outside, path.join(physical, 'escaped'));
  expect(() => readSharingVault(linkedRoot, path.join(linkedRoot, 'escaped', 'agent-net', 'sharing-v2.enc'), 2, codec)).toThrow();
});
