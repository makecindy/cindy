import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renameSyncWithRetry } from '../../../desktop/src/main/utils/atomicWriteFile.ts';
import { unattendedCodec } from '../unattended/vault.ts';
import { desktopKeyCodec } from './desktop-key.ts';
import { createNativeCredentialCodec } from './native-codec.mjs';

import { LinuxCredentialError } from './linux-desktop-codec.ts';
import { linuxKeyCodec, openLinuxCodec } from './linux-codec.ts';

const MAX_DECRYPT_CACHE_ENTRIES = 256;
const CREDENTIAL_PROBE_PLAINTEXT = 'cindy-host-credential-round-trip-probe-v1';
const UNREADABLE_BACKUP_SUFFIX = '.bak';

function backupTimestamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

export class SafeStorageUnavailableError extends Error {
  code = 'CREDENTIAL_STORE_UNAVAILABLE';

  constructor(message) {
    super(message);
    this.name = 'SafeStorageUnavailableError';
  }
}

async function captureRelayRecord(root, owner, relayId, codec, assertCurrent, expectedRoot) {
  assertCurrent();
  if (expectedRoot !== root) throw new SafeStorageUnavailableError('Original relay credential writer unavailable');
  if (typeof owner !== 'string' || !owner || typeof relayId !== 'string' ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(relayId)) throw new Error('Invalid relay identity');
  const [{ ownerScopedPath }, { pinDirectory, replacePinnedSibling }] = await Promise.all([
    import('../../../desktop/src/main/dataOwnerPath.js'),
    import('../../../desktop/src/main/utils/pinnedDirectory.js'),
  ]);
  assertCurrent();
  const file = ownerScopedPath(root, owner, 'device-link-relay', 'secrets', relayId + '.enc');
  const parent = path.dirname(file);
  const unavailable = () => { throw new SafeStorageUnavailableError('Original relay credential writer unavailable'); };
  assertCurrent();
  const directory = fs.lstatSync(parent, { bigint: true });
  const same = (a, b) => a?.ino !== 0n && a?.ino === b.ino && a?.dev === b.dev;

  function readExisting(name) {
    const before = fs.lstatSync(name, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 1_048_576n) unavailable();
    const fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!same(opened, before) || opened.ctimeNs !== before.ctimeNs) unavailable();
      const bytes = fs.readFileSync(fd, 'utf8');
      const after = fs.lstatSync(name, { bigint: true });
      if (!same(opened, after) || after.ctimeNs !== opened.ctimeNs) unavailable();
      return bytes;
    } finally { fs.closeSync(fd); }
  }

  function inDirectory(operation) {
    assertCurrent();
    const pin = pinDirectory(root, parent);
    try {
      if (!same(pin.stat, directory)) unavailable();
      return operation(path.join(pin.path, path.basename(file)));
    } finally { pin.close(); }
  }

  function decode(bytes) {
    try {
      const plain = codec.decrypt(bytes);
      const value = JSON.parse(plain);
      if (typeof value?.seed !== 'string' || !value.seed || typeof value.credential !== 'string' ||
          (!value.credential && !value.agentNet)) unavailable();
      return plain;
    } catch { return unavailable(); }
  }

  let expected = inDirectory(readExisting);
  let plaintext = decode(expected);
  assertCurrent();
  function verify(name) {
    assertCurrent();
    const live = fs.lstatSync(parent, { bigint: true });
    if (!same(live, directory) || readExisting(name) !== expected) unavailable();
  }
  return {
    path: file,
    read() {
      inDirectory(verify);
      return plaintext;
    },
    write(next) {
      return inDirectory(name => {
        verify(name);
        const previous = JSON.parse(decode(expected));
        const replacement = JSON.parse(next);
        if (previous.seed !== replacement?.seed || typeof replacement.credential !== 'string') unavailable();
        const encrypted = codec.encrypt(next);
        if (!encrypted || encrypted === next || decode(encrypted) !== next) unavailable();
        verify(name);
        const tmp = name + '.tmp-' + randomUUID();
        const fd = fs.openSync(tmp, 'wx', 0o600);
        const stat = fs.fstatSync(fd, { bigint: true });
        try {
          try { fs.writeFileSync(fd, encrypted, 'utf8'); } finally { fs.closeSync(fd); }
          verify(name);
          if (!same(fs.lstatSync(tmp, { bigint: true }), stat)) unavailable();
          replacePinnedSibling(tmp, name, stat.ino, true);
          expected = encrypted;
          plaintext = next;
        } finally {
          if (same(fs.lstatSync(tmp, { bigint: true, throwIfNoEntry: false }), stat)) fs.unlinkSync(tmp);
        }
      });
    },
    remove() {
      inDirectory(name => {
        decode(expected);
        verify(name);
        fs.unlinkSync(name);
      });
    },
  };
}

/**
 * @typedef {object} CredentialStore
 * @property {(owner: string, relayId: string, assertCurrent: () => void, expectedRoot: string) => ReturnType<typeof captureRelayRecord>} relayRecord
 * @property {(value: string) => string} encrypt
 * @property {(value: string) => string} decrypt
 * @property {(key: string) => string | null} read
 * @property {(key: string, changed: () => void) => () => void} observeSnapshot
 * @property {(key: string) => Promise<string | null>} readSnapshot
 * @property {(key: string) => string | null} revision
 * @property {(key: string, value: string, assertCommit?: () => void) => void} write
 * @property {(key: string, assertCommit?: () => void) => void} remove
 * @property {() => { ok: boolean }} probe
 * @property {(key: string) => { status: 'ok', value: string, rawCiphertext?: string } | { status: 'absent' } | { status: 'io-error', error: unknown } | { status: 'decrypt-failed', ciphertext: string, error: unknown }} readDetailed
 * @property {(active: boolean) => void} setSigningInAgain
 * @property {(key: string, rawCiphertext: string) => string} writeRawBackup
 * @property {(backupPath: string) => void} removeRawBackup
 * @property {(key: string, keepPath?: string | null) => void} pruneRawBackups
 * @property {(key: string, rawCiphertext: string, assertCommit?: () => void) => void} restoreRawCiphertext
 */

/**
 * Resolve the OS key once, then expose the same synchronous semantics the
 * Desktop credential helpers use.
 *
 * @param {{userDataDir: string, keyringApplication?: string, keyPromise?: Promise<Buffer>,
 *   codec?: {encrypt(value: string): string, decrypt(value: string): string,
 *     decryptSnapshot?(value: string): Promise<string>} }} options
 * @returns {Promise<CredentialStore>}
 */
export async function createCredentialStore(options) {
  const platform = options.platform ?? process.platform;
  let codec = options.codec ?? unattendedCodec(options.userDataDir) ?? desktopKeyCodec(options.userDataDir);
  if (!codec) {
    if (platform === 'linux') {
      codec = await (options.keyPromise?.then(linuxKeyCodec) ?? openLinuxCodec(options)).catch(error => {
        throw new SafeStorageUnavailableError(error instanceof LinuxCredentialError ? error.message
          : 'Unlock the system keyring before connecting Cindy Host.');
      });
    } else if (platform === 'darwin' || platform === 'win32') {
      codec = createNativeCredentialCodec(options);
    } else {
      throw new SafeStorageUnavailableError('Unsupported host operating system');
    }
  }
  const dir = path.join(options.userDataDir, 'safe-storage');
  const readCache = new Map();
  const decryptCache = new Map();
  const keyCiphertexts = new Map();

  function setBounded(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_DECRYPT_CACHE_ENTRIES) {
      map.delete(map.keys().next().value);
    }
  }

  function readExistingCiphertext(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  function evictRecord(recordKey, previousDiskCiphertext = null) {
    const cached = readCache.get(recordKey);
    if (cached) {
      readCache.delete(recordKey);
      decryptCache.delete(cached.ciphertext);
    }
    const previousCiphertext = keyCiphertexts.get(recordKey);
    if (previousCiphertext !== undefined) {
      keyCiphertexts.delete(recordKey);
      decryptCache.delete(previousCiphertext);
    }
    if (previousDiskCiphertext !== null) {
      decryptCache.delete(previousDiskCiphertext);
    }
  }

  function readFileRevision(file) {
    const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : null;
  }

  function decryptCached(ciphertext) {
    if (typeof ciphertext !== 'string') return codec.decrypt(ciphertext);
    if (decryptCache.has(ciphertext)) {
      const plaintext = decryptCache.get(ciphertext);
      setBounded(decryptCache, ciphertext, plaintext);
      return plaintext;
    }
    const plaintext = codec.decrypt(ciphertext);
    setBounded(decryptCache, ciphertext, plaintext);
    return plaintext;
  }

  function recordPath(key) {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error('invalid credential key');
    return path.join(dir, `${key}.enc`);
  }

  function readDetailed(recordKey) {
    const file = recordPath(recordKey);
    const backup = `${file}.bak`;
    let ciphertext;
    let target = file;
    let tag = 'p';
    try {
      ciphertext = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        return { status: 'io-error', error };
      }
      try {
        ciphertext = fs.readFileSync(backup, 'utf8');
        target = backup;
        tag = 'b';
      } catch (backupError) {
        if (backupError?.code === 'ENOENT') {
          evictRecord(recordKey);
          return { status: 'absent' };
        }
        return { status: 'io-error', error: backupError };
      }
    }
    const rawRevision = readFileRevision(target);
    const fileRevision = rawRevision === null ? null : `${tag}:${rawRevision}`;
    const cached = readCache.get(recordKey);
    if (cached && cached.ciphertext === ciphertext && cached.revision === fileRevision) {
      setBounded(readCache, recordKey, cached);
      setBounded(decryptCache, ciphertext, cached.plaintext);
      return { status: 'ok', value: cached.plaintext, rawCiphertext: ciphertext };
    }
    let plaintext;
    try {
      plaintext = cached ? codec.decrypt(ciphertext) : decryptCached(ciphertext);
    } catch (error) {
      if (error && typeof error === 'object' && error.transient === true) {
        return { status: 'io-error', error };
      }
      return { status: 'decrypt-failed', ciphertext, error };
    }
    if (cached && cached.ciphertext !== ciphertext) {
      decryptCache.delete(cached.ciphertext);
    }
    if (fileRevision !== null) {
      setBounded(readCache, recordKey, { revision: fileRevision, ciphertext, plaintext });
    }
    setBounded(keyCiphertexts, recordKey, ciphertext);
    setBounded(decryptCache, ciphertext, plaintext);
    return { status: 'ok', value: plaintext, rawCiphertext: ciphertext };
  }

  function backedUp(recordKey, ciphertext) {
    const prefix = `${recordKey}.enc.unreadable-`;
    return fs.readdirSync(dir).some(name => name.startsWith(prefix) && name.endsWith(UNREADABLE_BACKUP_SUFFIX) &&
      readExistingCiphertext(path.join(dir, name)) === ciphertext);
  }

  function keepUnreadable(recordKey, ciphertext) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const backupPath = path.join(
      dir,
      `${recordKey}.enc.unreadable-${backupTimestamp()}-${randomUUID().slice(0, 8)}${UNREADABLE_BACKUP_SUFFIX}`,
    );
    fs.writeFileSync(backupPath, ciphertext, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return backupPath;
  }

  let sameKey = !codec.keepsUnreadable;
  let signingInAgain = false;
  function assertSameKey() {
    if (sameKey || signingInAgain) return;
    let unreadable;
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const recordKey = /^([a-zA-Z0-9_-]+)\.enc(?:\.bak)?$/.exec(name)?.[1];
      if (!recordKey) continue;
      const record = readDetailed(recordKey);
      if (record.status === 'ok') {
        sameKey = true;
        return;
      }
      if (record.status === 'decrypt-failed' && backedUp(recordKey, record.ciphertext)) continue;
      unreadable ??= record.error;
    }
    if (unreadable) throw unreadable;
  }

  function prepareReplacement(recordKey) {
    if (!codec.keepsUnreadable) return;
    assertSameKey();
    const existing = readDetailed(recordKey);
    if (existing.status === 'io-error') throw existing.error;
    if (existing.status === 'decrypt-failed' && !backedUp(recordKey, existing.ciphertext)) {
      keepUnreadable(recordKey, existing.ciphertext);
    }
  }

  function writeCiphertextAtomically(recordKey, encrypted, assertCommit) {
    const file = recordPath(recordKey);
    const backup = `${file}.bak`;
    assertCommit?.();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const previousPrimary = decryptCache.size > 0 ? readExistingCiphertext(file) : null;
    const previousBackup = decryptCache.size > 0 ? readExistingCiphertext(backup) : null;
    const temp = `${file}.tmp-${randomUUID()}`;
    let replaced = false;
    try {
      fs.writeFileSync(temp, encrypted, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      assertCommit?.();
      const hadPrimary = fs.existsSync(file);
      if (hadPrimary && fs.existsSync(backup)) {
        fs.rmSync(backup, { force: true });
      }
      try {
        let initialAttempt = 0;
        renameSyncWithRetry(temp, file, false, () => {
          if (initialAttempt > 0) assertCommit?.();
          initialAttempt += 1;
        });
        replaced = true;
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if ((code !== 'EPERM' && code !== 'EEXIST') || !fs.existsSync(file)) throw error;
        if (fs.existsSync(backup)) {
          assertCommit?.();
          fs.rmSync(backup, { force: true });
        }
        renameSyncWithRetry(file, backup, false, assertCommit);
        try {
          renameSyncWithRetry(temp, file, code === 'EEXIST', assertCommit);
          replaced = true;
        } catch (swapError) {
          try { renameSyncWithRetry(backup, file, false); } catch {}
          throw swapError;
        }
      }
      if (fs.existsSync(backup)) {
        assertCommit?.();
        fs.rmSync(backup, { force: true });
      }
    } finally {
      fs.rmSync(temp, { force: true });
      if (replaced) {
        evictRecord(recordKey, previousPrimary);
        if (previousBackup !== null) decryptCache.delete(previousBackup);
        setBounded(keyCiphertexts, recordKey, encrypted);
      }
    }
  }

  return {
    relayRecord: (owner, id, guard, expectedRoot) => captureRelayRecord(options.userDataDir, owner, id, codec, guard, expectedRoot),
    encrypt(value) {
      assertSameKey();
      return codec.encrypt(value);
    },
    decrypt: value => decryptCached(value),
    observeSnapshot(recordKey, changed) {
      const file = recordPath(recordKey);
      const backup = `${file}.bak`;
      const onBackupChange = (curr, prev) => {
        if (
          curr.mtimeMs === prev.mtimeMs
          && curr.ctimeMs === prev.ctimeMs
          && curr.size === prev.size
          && curr.nlink === prev.nlink
        ) return;
        changed();
      };
      fs.watchFile(file, { persistent: false, interval: 5000 }, changed);
      fs.watchFile(backup, { persistent: false, interval: 5000 }, onBackupChange);
      return () => {
        fs.unwatchFile(file, changed);
        fs.unwatchFile(backup, onBackupChange);
      };
    },
    async readSnapshot(recordKey) {
      const file = recordPath(recordKey);
      const backup = `${file}.bak`;
      const decryptAsync = async (ciphertext) =>
        (codec.decryptSnapshot ? await codec.decryptSnapshot(ciphertext) : codec.decrypt(ciphertext));
      let ciphertext;
      try {
        ciphertext = await fs.promises.readFile(file, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        try {
          ciphertext = await fs.promises.readFile(backup, 'utf8');
        } catch (backupError) {
          if (backupError?.code === 'ENOENT') return null;
          throw backupError;
        }
      }
      return await decryptAsync(ciphertext);
    },
    revision(recordKey) {
      const file = recordPath(recordKey);
      const primary = readFileRevision(file);
      if (primary !== null) return primary;
      const backup = readFileRevision(`${file}.bak`);
      return backup === null ? null : `bak:${backup}`;
    },
    read(recordKey) {
      const result = readDetailed(recordKey);
      if (result.status === 'absent') return null;
      if (result.status === 'ok') return result.value;
      throw result.error;
    },
    write(recordKey, value, assertCommit) {
      recordPath(recordKey);
      prepareReplacement(recordKey);
      writeCiphertextAtomically(recordKey, codec.encrypt(value), assertCommit);
    },
    remove(recordKey, assertCommit) {
      const file = recordPath(recordKey);
      const backup = `${file}.bak`;
      assertCommit?.();
      const previousPrimary = decryptCache.size > 0 ? readExistingCiphertext(file) : null;
      const previousBackup = decryptCache.size > 0 ? readExistingCiphertext(backup) : null;
      for (const candidate of [backup, file]) {
        assertCommit?.();
        try {
          fs.unlinkSync(candidate);
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
      evictRecord(recordKey, previousPrimary);
      if (previousBackup !== null) decryptCache.delete(previousBackup);
    },
    probe() {
      try {
        const encrypted = codec.encrypt(CREDENTIAL_PROBE_PLAINTEXT);
        return typeof encrypted === 'string' && encrypted && encrypted !== CREDENTIAL_PROBE_PLAINTEXT
          && codec.decrypt(encrypted) === CREDENTIAL_PROBE_PLAINTEXT
          ? { ok: true }
          : { ok: false };
      } catch {
        return { ok: false };
      }
    },
    readDetailed,
    setSigningInAgain(active) {
      signingInAgain = active;
    },
    writeRawBackup(recordKey, rawCiphertext) {
      recordPath(recordKey);
      return keepUnreadable(recordKey, rawCiphertext);
    },
    removeRawBackup(backupPath) {
      if (typeof backupPath !== 'string' || path.dirname(backupPath) !== dir) return;
      const base = path.basename(backupPath);
      if (!base.includes('.enc.unreadable-') || !base.endsWith(UNREADABLE_BACKUP_SUFFIX)) return;
      fs.rmSync(backupPath, { force: true });
    },
    pruneRawBackups(recordKey, keepPath = null) {
      recordPath(recordKey);
      const prefix = `${recordKey}.enc.unreadable-`;
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw error;
      }
      for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith(UNREADABLE_BACKUP_SUFFIX)) continue;
        const full = path.join(dir, name);
        if (keepPath && full === keepPath) continue;
        try {
          fs.rmSync(full, { force: true });
        } catch {
        }
      }
    },
    restoreRawCiphertext(recordKey, rawCiphertext, assertCommit) {
      writeCiphertextAtomically(recordKey, rawCiphertext, assertCommit);
    },
  };
}

export const createPreparedLinuxCredentialStore = options => createCredentialStore({ ...options, platform: 'linux' });
