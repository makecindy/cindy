import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { unattendedCodec } from '../unattended/vault.ts';
import { desktopKeyCodec } from './desktop-key.ts';
import { createNativeCredentialCodec } from './native-codec.mjs';

import { deriveLinuxOsCryptKey, decryptOsCryptPayload, encryptOsCryptPayload } from './oscrypt.mjs';
import { readLinuxKeyringSecret } from './linux-keyring.mjs';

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
      const key = await (options.keyPromise
        ?? readLinuxKeyringSecret(options.keyringApplication).then(deriveLinuxOsCryptKey)
      ).catch(() => { throw new SafeStorageUnavailableError('Unlock the system keyring before connecting Cindy Host.'); });
      codec = { encrypt: value => encryptOsCryptPayload(value, key), decrypt: value => decryptOsCryptPayload(value, key) };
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
    let ciphertext;
    try {
      ciphertext = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        evictRecord(recordKey);
        return { status: 'absent' };
      }
      return { status: 'io-error', error };
    }
    const fileRevision = readFileRevision(file);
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

  function writeCiphertextAtomically(recordKey, encrypted, assertCommit) {
    const file = recordPath(recordKey);
    assertCommit?.();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${randomUUID()}`;
    let previousDiskCiphertext = null;
    try {
      fs.writeFileSync(temporary, encrypted, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      assertCommit?.();
      if (decryptCache.size > 0) previousDiskCiphertext = readExistingCiphertext(file);
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    evictRecord(recordKey, previousDiskCiphertext);
    setBounded(keyCiphertexts, recordKey, encrypted);
  }

  return {
    relayRecord: (owner, id, guard, expectedRoot) => captureRelayRecord(options.userDataDir, owner, id, codec, guard, expectedRoot),
    encrypt: value => codec.encrypt(value),
    decrypt: value => decryptCached(value),
    observeSnapshot(recordKey, changed) {
      const file = recordPath(recordKey);
      fs.watchFile(file, { persistent: false, interval: 5000 }, changed);
      return () => fs.unwatchFile(file, changed);
    },
    async readSnapshot(recordKey) {
      let ciphertext;
      try {
        ciphertext = await fs.promises.readFile(recordPath(recordKey), 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
      }
      return codec.decryptSnapshot ? await codec.decryptSnapshot(ciphertext) : codec.decrypt(ciphertext);
    },
    revision(recordKey) {
      return readFileRevision(recordPath(recordKey));
    },
    read(recordKey) {
      const result = readDetailed(recordKey);
      if (result.status === 'absent') return null;
      if (result.status === 'ok') return result.value;
      throw result.error;
    },
    write(recordKey, value, assertCommit) {
      recordPath(recordKey);
      writeCiphertextAtomically(recordKey, codec.encrypt(value), assertCommit);
    },
    remove(recordKey, assertCommit) {
      const file = recordPath(recordKey);
      assertCommit?.();
      const previousDiskCiphertext = decryptCache.size > 0 ? readExistingCiphertext(file) : null;
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      evictRecord(recordKey, previousDiskCiphertext);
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
    writeRawBackup(recordKey, rawCiphertext) {
      recordPath(recordKey);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const backupPath = path.join(
        dir,
        `${recordKey}.enc.unreadable-${backupTimestamp()}-${randomUUID().slice(0, 8)}${UNREADABLE_BACKUP_SUFFIX}`,
      );
      fs.writeFileSync(backupPath, rawCiphertext, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return backupPath;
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
