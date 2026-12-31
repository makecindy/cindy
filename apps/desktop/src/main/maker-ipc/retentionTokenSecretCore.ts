import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasCommittedOwner, isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';

export const RETENTION_TOKEN_SECRET_FILE = 'model-request-retention-key.v1.json';
const RETENTION_TOKEN_SECRET_HEX_RE = /^[0-9a-f]{64}$/;
const RETENTION_TOKEN_SECRET_MAX_BYTES = 4096;
const MAX_CACHED_OWNER_SECRETS = 16;
const SESSION_RETENTION_SECRET_DOMAIN = 'model-request-retention-v1\0';
const PROCESS_FALLBACK_SECRET = randomBytes(32);

type SecretReadResult =
  | { status: 'ok'; secret: Buffer }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'unsafe' };

export interface PersistentRetentionTokenSecretStore {
  resolveMasterSecret(): Buffer;
  deriveSessionSecret(sessionId: string): Buffer;
  deriveSessionSecretHex(sessionId: string): string | undefined;
  resetCache(): void;
}

export interface PersistentRetentionTokenSecretStoreDeps {
  resolveFilePath?: () => string | null;
  fallbackSecret?: Buffer;
  generateSecret?: () => Buffer;
}

export function deriveSessionRetentionTokenSecret(
  masterSecret: Buffer | string,
  sessionId: string,
): Buffer {
  return createHmac('sha256', masterSecret)
    .update(SESSION_RETENTION_SECRET_DOMAIN)
    .update(sessionId)
    .digest();
}

function defaultRetentionTokenSecretFilePath(): string | null {
  try {
    if (!hasCommittedOwner() || isOwnerBoundaryPending()) return null;
    return ownerScopedPath(RETENTION_TOKEN_SECRET_FILE);
  } catch {
    return null;
  }
}

function rmSyncQuiet(target: string): void {
  try {
    fs.rmSync(target, { force: true, maxRetries: 3, retryDelay: 20 });
  } catch {
  }
}

function readSecretFile(filePath: string): SecretReadResult {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unsafe' };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { status: 'unsafe' };
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'unsafe' };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile() || fst.size > RETENTION_TOKEN_SECRET_MAX_BYTES) return { status: 'invalid' };
    const raw = fs.readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown; key?: unknown };
    if (
      !parsed
      || typeof parsed !== 'object'
      || parsed.version !== 1
      || typeof parsed.key !== 'string'
      || !RETENTION_TOKEN_SECRET_HEX_RE.test(parsed.key)
    ) {
      return { status: 'invalid' };
    }
    return { status: 'ok', secret: Buffer.from(parsed.key, 'hex') };
  } catch {
    return { status: 'invalid' };
  } finally {
    fs.closeSync(fd);
  }
}

function formatSecretDocument(secret: Buffer): string {
  return JSON.stringify({ version: 1, key: secret.toString('hex') }) + '\n';
}

function writeNewSecretFile(filePath: string, secret: Buffer): Buffer | null {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  const content = formatSecretDocument(secret);
  let temp: string;
  try {
    temp = stageExclusiveFileSync(filePath, content, 0o600);
  } catch {
    return null;
  }
  try {
    try {
      fs.linkSync(temp, filePath);
      return secret;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        const reread = readSecretFile(filePath);
        return reread.status === 'ok' ? reread.secret : null;
      }
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EXDEV') {
        return null;
      }
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
        | (fs.constants.O_NOFOLLOW ?? 0);
      try {
        const fd = fs.openSync(filePath, flags, 0o600);
        try {
          fs.writeFileSync(fd, content, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        return secret;
      } catch (openError) {
        if ((openError as NodeJS.ErrnoException)?.code === 'EEXIST') {
          const reread = readSecretFile(filePath);
          return reread.status === 'ok' ? reread.secret : null;
        }
        return null;
      }
    }
  } finally {
    rmSyncQuiet(temp);
  }
}

function repairInvalidSecretFile(filePath: string, secret: Buffer): Buffer | null {
  const assertRegularFile = () => {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error('Refusing to overwrite non-regular retention secret target');
    }
  };
  let temp: string;
  try {
    assertRegularFile();
    temp = stageExclusiveFileSync(filePath, formatSecretDocument(secret), 0o600);
  } catch {
    return null;
  }
  try {
    renameSyncWithRetry(temp, filePath, true, assertRegularFile);
    const reread = readSecretFile(filePath);
    return reread.status === 'ok' ? reread.secret : null;
  } catch {
    return null;
  } finally {
    rmSyncQuiet(temp);
  }
}

function loadOrCreateSecret(filePath: string, generateSecret: () => Buffer): Buffer | null {
  const existing = readSecretFile(filePath);
  if (existing.status === 'ok') return existing.secret;
  if (existing.status === 'unsafe') return null;
  const candidate = generateSecret();
  if (candidate.length !== 32) return null;
  if (existing.status === 'missing') return writeNewSecretFile(filePath, candidate);
  return repairInvalidSecretFile(filePath, candidate);
}

export function createPersistentRetentionTokenSecretStore(
  deps: PersistentRetentionTokenSecretStoreDeps = {},
): PersistentRetentionTokenSecretStore {
  const resolveFilePath = deps.resolveFilePath ?? defaultRetentionTokenSecretFilePath;
  const fallbackSecret = deps.fallbackSecret ?? PROCESS_FALLBACK_SECRET;
  const generateSecret = deps.generateSecret ?? (() => randomBytes(32));
  const cache = new Map<string, Buffer>();

  const resolveMasterSecret = (): Buffer => {
    const filePath = resolveFilePath();
    if (!filePath) return fallbackSecret;
    const cached = cache.get(filePath);
    if (cached) {
      cache.delete(filePath);
      cache.set(filePath, cached);
      return cached;
    }
    const loaded = loadOrCreateSecret(filePath, generateSecret);
    if (!loaded) return fallbackSecret;
    cache.set(filePath, loaded);
    if (cache.size > MAX_CACHED_OWNER_SECRETS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return loaded;
  };

  const deriveSessionSecret = (sessionId: string): Buffer =>
    deriveSessionRetentionTokenSecret(resolveMasterSecret(), sessionId);

  const deriveSessionSecretHex = (sessionId: string): string | undefined =>
    sessionId ? deriveSessionSecret(sessionId).toString('hex') : undefined;

  return {
    resolveMasterSecret,
    deriveSessionSecret,
    deriveSessionSecretHex,
    resetCache() {
      cache.clear();
    },
  };
}

const sharedStore = createPersistentRetentionTokenSecretStore();

export function resolvePersistedRetentionTokenSecret(): Buffer {
  return sharedStore.resolveMasterSecret();
}

export function derivePersistedSessionRetentionTokenSecretHex(sessionId: string): string | undefined {
  return sharedStore.deriveSessionSecretHex(sessionId);
}

export function resetRetentionTokenSecretCacheForTests(): void {
  sharedStore.resetCache();
}
