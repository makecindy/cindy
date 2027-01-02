import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';
import { hasCommittedOwner, isOwnerBoundaryPending, ownerScopedPath } from '../ownerContext.js';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';

export const RETENTION_TOKEN_SECRET_FILE = 'model-request-retention-key.v1.json';
const RETENTION_TOKEN_SECRET_HEX_RE = /^[0-9a-f]{64}$/;
const ERRNO_CODE_RE = /^[A-Z0-9_]{1,32}$/;
const RETENTION_TOKEN_SECRET_MAX_BYTES = 4096n;
const MAX_CACHED_OWNER_SECRETS = 16;
const MAX_THROTTLED_DIAGNOSTICS = 64;
const DIAGNOSTIC_THROTTLE_MS = 60_000;
const LOCK_RETRY_ATTEMPTS = 40;
const LOCK_RETRY_DELAY_MS = 25;
const STALE_LOCK_MS = 30_000n;
const SESSION_RETENTION_SECRET_DOMAIN = 'model-request-retention-v1\0';
const PROCESS_FALLBACK_SECRET = randomBytes(32);

const log = createLogger('retention-token-secret');

export type RetentionTokenSecretFailureStage = 'read' | 'lock' | 'write' | 'repair';

export type RetentionTokenSecretFailureCode =
  | 'unsafe-target'
  | 'read-failed'
  | 'lock-unavailable'
  | 'write-failed'
  | 'repair-failed'
  | 'invalid-generated-key';

export interface RetentionTokenSecretDiagnostic {
  stage: RetentionTokenSecretFailureStage;
  code: RetentionTokenSecretFailureCode;
  errnoCode?: string;
}

type SecretReadResult =
  | { status: 'ok'; secret: Buffer }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'unsafe'; errnoCode?: string }
  | { status: 'read-error'; errnoCode?: string };

type SecretLoadOutcome =
  | { ok: true; secret: Buffer }
  | { ok: false; diagnostic: RetentionTokenSecretDiagnostic };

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
  onFallback?: (diagnostic: RetentionTokenSecretDiagnostic) => void;
  now?: () => number;
  readFileSync?: (fd: number, encoding: 'utf8') => string;
  linkSync?: (existingPath: string, newPath: string) => void;
  beforeLockedMutation?: () => void;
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

function sanitizeErrnoCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && ERRNO_CODE_RE.test(code) ? code : undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function rmSyncQuiet(target: string): void {
  try {
    fs.rmSync(target, { force: true, maxRetries: 3, retryDelay: 20 });
  } catch {
  }
}

function sameFileIdentity(target: string, identity: fs.BigIntStats): boolean {
  try {
    const current = fs.lstatSync(target, { bigint: true });
    return current.dev === identity.dev && current.ino === identity.ino;
  } catch {
    return false;
  }
}

function readSecretFile(
  filePath: string,
  readFd: (fd: number, encoding: 'utf8') => string,
): SecretReadResult {
  let lst: fs.BigIntStats;
  try {
    lst = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    const errnoCode = sanitizeErrnoCode(error);
    if (errnoCode === 'ENOENT') return { status: 'missing' };
    return { status: 'read-error', errnoCode };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { status: 'unsafe' };
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (error) {
    const errnoCode = sanitizeErrnoCode(error);
    if (errnoCode === 'ENOENT') return { status: 'missing' };
    if (errnoCode === 'ELOOP') return { status: 'unsafe', errnoCode };
    return { status: 'read-error', errnoCode };
  }
  try {
    let fst: fs.BigIntStats;
    try {
      fst = fs.fstatSync(fd, { bigint: true });
    } catch (error) {
      return { status: 'read-error', errnoCode: sanitizeErrnoCode(error) };
    }
    if (!fst.isFile()) return { status: 'unsafe' };
    if (fst.size > RETENTION_TOKEN_SECRET_MAX_BYTES) return { status: 'invalid' };
    let raw: string;
    try {
      raw = readFd(fd, 'utf8');
    } catch (error) {
      return { status: 'read-error', errnoCode: sanitizeErrnoCode(error) };
    }
    try {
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
    }
  } finally {
    fs.closeSync(fd);
  }
}

function formatSecretDocument(secret: Buffer): string {
  return JSON.stringify({ version: 1, key: secret.toString('hex') }) + '\n';
}

function stageSecretTempFile(filePath: string, content: string): string {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(temporary, flags, 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return temporary;
  } catch (error) {
    rmSyncQuiet(temporary);
    throw error;
  }
}

function withSecretFileLock(
  filePath: string,
  now: () => number,
  task: () => SecretLoadOutcome,
): SecretLoadOutcome {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  } catch (error) {
    return {
      ok: false,
      diagnostic: { stage: 'write', code: 'write-failed', errnoCode: sanitizeErrnoCode(error) },
    };
  }
  const lockPath = `${filePath}.lock`;
  const lockFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    | (fs.constants.O_NOFOLLOW ?? 0);
  let lockIdentity: fs.BigIntStats | null = null;
  for (let attempt = 0; attempt < LOCK_RETRY_ATTEMPTS; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, lockFlags, 0o600);
      try {
        lockIdentity = fs.fstatSync(fd, { bigint: true });
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      const errnoCode = sanitizeErrnoCode(error);
      if (errnoCode === 'ELOOP') {
        return { ok: false, diagnostic: { stage: 'lock', code: 'unsafe-target', errnoCode } };
      }
      if (errnoCode !== 'EEXIST') {
        return { ok: false, diagnostic: { stage: 'lock', code: 'lock-unavailable', errnoCode } };
      }
      try {
        const existingLock = fs.lstatSync(lockPath, { bigint: true });
        if (existingLock.isSymbolicLink() || !existingLock.isFile()) {
          return { ok: false, diagnostic: { stage: 'lock', code: 'unsafe-target' } };
        }
        if (BigInt(now()) - existingLock.mtimeMs > STALE_LOCK_MS) {
          if (sameFileIdentity(lockPath, existingLock)) rmSyncQuiet(lockPath);
          continue;
        }
      } catch (statError) {
        if (sanitizeErrnoCode(statError) === 'ENOENT') continue;
      }
      if (attempt + 1 < LOCK_RETRY_ATTEMPTS) sleepSync(LOCK_RETRY_DELAY_MS);
    }
  }
  if (!lockIdentity) {
    return { ok: false, diagnostic: { stage: 'lock', code: 'lock-unavailable', errnoCode: 'EEXIST' } };
  }
  try {
    return task();
  } finally {
    if (sameFileIdentity(lockPath, lockIdentity)) rmSyncQuiet(lockPath);
  }
}

function publishMissingSecretLocked(
  filePath: string,
  secret: Buffer,
  readFd: (fd: number, encoding: 'utf8') => string,
  linkFn: (existingPath: string, newPath: string) => void,
): SecretLoadOutcome {
  let temp: string;
  try {
    temp = stageSecretTempFile(filePath, formatSecretDocument(secret));
  } catch (error) {
    return {
      ok: false,
      diagnostic: { stage: 'write', code: 'write-failed', errnoCode: sanitizeErrnoCode(error) },
    };
  }
  try {
    try {
      linkFn(temp, filePath);
      return { ok: true, secret };
    } catch (error) {
      const errnoCode = sanitizeErrnoCode(error);
      if (errnoCode === 'EEXIST') {
        const reread = readSecretFile(filePath, readFd);
        if (reread.status === 'ok') return { ok: true, secret: reread.secret };
        return { ok: false, diagnostic: { stage: 'write', code: 'write-failed', errnoCode } };
      }
      if (errnoCode !== 'EPERM' && errnoCode !== 'ENOTSUP' && errnoCode !== 'ENOSYS' && errnoCode !== 'EXDEV') {
        return { ok: false, diagnostic: { stage: 'write', code: 'write-failed', errnoCode } };
      }
      try {
        renameSyncWithRetry(temp, filePath, true, () => {
          const check = readSecretFile(filePath, readFd);
          if (check.status !== 'missing') throw Object.assign(new Error('target appeared'), { code: 'EEXIST' });
        });
        const reread = readSecretFile(filePath, readFd);
        if (reread.status === 'ok') return { ok: true, secret: reread.secret };
        return { ok: false, diagnostic: { stage: 'write', code: 'write-failed' } };
      } catch (renameError) {
        const renameErrno = sanitizeErrnoCode(renameError);
        if (renameErrno === 'EEXIST') {
          const reread = readSecretFile(filePath, readFd);
          if (reread.status === 'ok') return { ok: true, secret: reread.secret };
        }
        return { ok: false, diagnostic: { stage: 'write', code: 'write-failed', errnoCode: renameErrno } };
      }
    }
  } finally {
    rmSyncQuiet(temp);
  }
}

function repairInvalidSecretLocked(
  filePath: string,
  secret: Buffer,
  readFd: (fd: number, encoding: 'utf8') => string,
): SecretLoadOutcome {
  const assertRegularFile = () => {
    const lst = fs.lstatSync(filePath, { bigint: true });
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw Object.assign(new Error('unsafe retention secret target'), { code: 'ELOOP' });
    }
  };
  let temp: string;
  try {
    assertRegularFile();
    temp = stageSecretTempFile(filePath, formatSecretDocument(secret));
  } catch (error) {
    const errnoCode = sanitizeErrnoCode(error);
    return {
      ok: false,
      diagnostic: {
        stage: 'repair',
        code: errnoCode === 'ELOOP' ? 'unsafe-target' : 'repair-failed',
        errnoCode,
      },
    };
  }
  try {
    renameSyncWithRetry(temp, filePath, true, assertRegularFile);
    const reread = readSecretFile(filePath, readFd);
    if (reread.status === 'ok') return { ok: true, secret: reread.secret };
    return { ok: false, diagnostic: { stage: 'repair', code: 'repair-failed' } };
  } catch (error) {
    const errnoCode = sanitizeErrnoCode(error);
    return {
      ok: false,
      diagnostic: {
        stage: 'repair',
        code: errnoCode === 'ELOOP' ? 'unsafe-target' : 'repair-failed',
        errnoCode,
      },
    };
  } finally {
    rmSyncQuiet(temp);
  }
}

function loadOrCreateSecret(
  filePath: string,
  generateSecret: () => Buffer,
  now: () => number,
  readFd: (fd: number, encoding: 'utf8') => string,
  linkFn: (existingPath: string, newPath: string) => void,
  beforeLockedMutation?: () => void,
): SecretLoadOutcome {
  const existing = readSecretFile(filePath, readFd);
  if (existing.status === 'ok') return { ok: true, secret: existing.secret };
  if (existing.status === 'unsafe') {
    return {
      ok: false,
      diagnostic: { stage: 'read', code: 'unsafe-target', errnoCode: existing.errnoCode },
    };
  }
  if (existing.status === 'read-error') {
    return {
      ok: false,
      diagnostic: { stage: 'read', code: 'read-failed', errnoCode: existing.errnoCode },
    };
  }
  beforeLockedMutation?.();
  return withSecretFileLock(filePath, now, () => {
    const locked = readSecretFile(filePath, readFd);
    if (locked.status === 'ok') return { ok: true, secret: locked.secret };
    if (locked.status === 'unsafe') {
      return {
        ok: false,
        diagnostic: { stage: 'read', code: 'unsafe-target', errnoCode: locked.errnoCode },
      };
    }
    if (locked.status === 'read-error') {
      return {
        ok: false,
        diagnostic: { stage: 'read', code: 'read-failed', errnoCode: locked.errnoCode },
      };
    }
    const candidate = generateSecret();
    if (candidate.length !== 32) {
      return { ok: false, diagnostic: { stage: 'write', code: 'invalid-generated-key' } };
    }
    if (locked.status === 'missing') {
      return publishMissingSecretLocked(filePath, candidate, readFd, linkFn);
    }
    return repairInvalidSecretLocked(filePath, candidate, readFd);
  });
}

function createThrottledDefaultFallbackReporter(now: () => number): (diagnostic: RetentionTokenSecretDiagnostic) => void {
  const recent = new Map<string, number>();
  return (diagnostic) => {
    const key = `${diagnostic.stage}:${diagnostic.code}:${diagnostic.errnoCode ?? ''}`;
    const current = now();
    const last = recent.get(key);
    if (last !== undefined && current - last < DIAGNOSTIC_THROTTLE_MS) return;
    recent.delete(key);
    if (recent.size >= MAX_THROTTLED_DIAGNOSTICS) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
    recent.set(key, current);
    log.warn('model-request retention secret fallback', diagnostic);
  };
}

export function createPersistentRetentionTokenSecretStore(
  deps: PersistentRetentionTokenSecretStoreDeps = {},
): PersistentRetentionTokenSecretStore {
  const resolveFilePath = deps.resolveFilePath ?? defaultRetentionTokenSecretFilePath;
  const fallbackSecret = deps.fallbackSecret ?? PROCESS_FALLBACK_SECRET;
  const generateSecret = deps.generateSecret ?? (() => randomBytes(32));
  const now = deps.now ?? Date.now;
  const readFd = deps.readFileSync ?? ((fd, encoding) => fs.readFileSync(fd, encoding));
  const linkFn = deps.linkSync ?? fs.linkSync;
  const onFallback = deps.onFallback ?? createThrottledDefaultFallbackReporter(now);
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
    const outcome = loadOrCreateSecret(
      filePath,
      generateSecret,
      now,
      readFd,
      linkFn,
      deps.beforeLockedMutation,
    );
    if (!outcome.ok) {
      onFallback(outcome.diagnostic);
      return fallbackSecret;
    }
    cache.set(filePath, outcome.secret);
    if (cache.size > MAX_CACHED_OWNER_SECRETS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return outcome.secret;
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
