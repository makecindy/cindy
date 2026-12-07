/**
 * Host key verification (TOFU) for remote SSH connections.
 *
 * ssh2 accepts ANY host key when no `hostVerifier` is configured — unlike
 * OpenSSH, which prompts / refuses on an unknown or changed key. That default
 * leaves every connect open to a man-in-the-middle who can present their own
 * host key, then capture forwarded credentials and inject commands. This
 * module supplies the missing check: trust-on-first-use, persisted per host,
 * with a hard reject when a previously-trusted key changes.
 *
 * The store is maker-owned (a small JSON file under userData) rather than the
 * user's real ~/.ssh/known_hosts: we never mutate their OpenSSH state, and we
 * avoid the fragility of parsing the OpenSSH known_hosts format (hashed hosts,
 * bracketed non-22 ports, per-key-type entries).
 */

import { createHash, randomUUID } from 'node:crypto';
import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Persistence for trusted host-key fingerprints, keyed by a caller-chosen
 * string (we use `hostname:port`). Injected into RemoteHost so the package
 * stays decoupled from Electron / userData paths (design rule 2).
 */
export interface HostKeyStore {
  /** Actual backing file, when file-based; used in connection repair guidance. */
  readonly filePath?: string;
  /** Trusted fingerprint for `key`, or null when the host is unknown. */
  get(key: string): Promise<string | null>;
  /**
   * Record the trusted fingerprint for `key`. `shouldCommit` is checked inside
   * the serialized write slot so a cancelled SSH attempt cannot persist after
   * it has become stale while waiting for another host-key write.
   */
  set(key: string, fingerprint: string, shouldCommit?: () => boolean): Promise<void>;
  /**
   * Discard any in-memory cache so the next `get` or `set` re-reads from
   * the backing store. For in-memory stores this is a no-op.
   *
   * Called by RemoteHost before each connection attempt so that a user who
   * manually repairs the known-hosts file (e.g. removes a stale entry after a
   * legitimate server re-key) sees the update on reconnect without restarting
   * the app.
   */
  reload(): void;
}

/**
 * SHA256 fingerprint of a raw SSH host public key, in the same
 * `SHA256:<base64-no-pad>` form printed by `ssh-keygen -lf`.
 */
export function hostKeyFingerprint(hostKey: Buffer): string {
  const b64 = createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '');
  return `SHA256:${b64}`;
}

/**
 * Stable store key for a host — `hostKeyAlias` when pinned in Cindy's managed
 * SSH config (so identity survives address changes), otherwise `hostname:port`.
 */
export function hostKeyId(hostname: string, port: number, hostKeyAlias?: string): string {
  return hostKeyAlias || `${hostname}:${port}`;
}

export type HostKeyDecision = 'trust-new' | 'match' | 'mismatch';

/**
 * Pure TOFU decision, split out so the policy is unit-testable without ssh2:
 *   - no stored fingerprint  → trust-new  (first use; caller persists)
 *   - stored === presented   → match      (accept)
 *   - stored !== presented   → mismatch   (reject — possible MITM / re-keyed host)
 */
export function decideHostKey(stored: string | null, presented: string): HostKeyDecision {
  if (stored === null) return 'trust-new';
  return stored === presented ? 'match' : 'mismatch';
}

export type HostKeyFileLock = <T>(
  options: { label: string; beforeAttempt(): void },
  task: (status: { held: boolean }) => Promise<T>,
) => Promise<T>;

export class HostKeyConflictError extends Error {
  readonly code = 'SSH_HOST_KEY_CONFLICT';

  constructor() {
    super('Host key details changed. Reconnect and review the current fingerprints.');
  }
}

/** File-backed trust store. Reads may cache, but every writer reopens the JSON under the same file lock. */
export class FileHostKeyStore implements HostKeyStore {
  private cache: Record<string, string> | null = null;
  private readGeneration = 0;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    readonly filePath: string,
    private readonly withLock: HostKeyFileLock,
    private readonly captureWriteAdmission?: () => () => void,
  ) {}

  get(key: string): Promise<string | null> {
    return this.enqueue(async () => {
      const generation = this.readGeneration;
      const map = this.cache ?? await this.readFile();
      if (generation === this.readGeneration) this.cache = map;
      return this.fingerprint(map, key);
    });
  }

  reload(): void {
    this.readGeneration += 1;
    this.cache = null;
  }

  /** Portable setup reads one committed view and does not change the connection cache. */
  readSnapshot(): Promise<ReadonlyMap<string, string>> {
    return this.enqueue(async () => new Map(Object.entries(await this.readFile())));
  }

  async set(key: string, fingerprint: string, shouldCommit?: () => boolean): Promise<void> {
    await this.commit(key, null, fingerprint, shouldCommit);
  }

  /**
   * For an independently verified or explicitly approved fingerprint. The
   * observed value allows rotation without overwriting a concurrent pin.
   */
  async pin(key: string, fingerprint: string, expected: string | null, isCurrent?: () => boolean): Promise<boolean> {
    return this.commit(key, expected, fingerprint, isCurrent);
  }

  /** Replace only the fingerprint the user reviewed; never reset trust to first-use. */
  async replace(key: string, expected: string, fingerprint: string, isCurrent: () => boolean): Promise<void> {
    await this.commit(key, expected, fingerprint, () => {
      if (!isCurrent()) throw new HostKeyConflictError();
      return true;
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.writeChain.then(task);
    this.writeChain = result.then(() => undefined, () => undefined);
    return result;
  }

  private async commit(
    key: string,
    expected: string | null,
    fingerprint: string,
    isCurrent?: () => boolean,
  ): Promise<boolean> {
    const admission = this.captureWriteAdmission?.();
    const assertWritable = () => admission?.();
    return this.enqueue(async () => {
      assertWritable();
      if (isCurrent?.() === false) return false;
      return this.withLock({ label: 'ssh-known-hosts', beforeAttempt: assertWritable }, async (lock) => {
        if (!lock.held) throw new Error('SSH host key store lock unavailable');
        assertWritable();
        const map = await this.readFile().catch((error) => {
          this.reload();
          throw error;
        });
        assertWritable();
        if (isCurrent?.() === false) return false;
        this.cache = map;
        const current = this.fingerprint(map, key);
        if (current === fingerprint) return false;
        if (current !== expected) throw new HostKeyConflictError();

        const next = { ...map, [key]: fingerprint };
        const temporary = `${this.filePath}.${randomUUID()}.tmp`;
        const directory = path.dirname(this.filePath);
        fsSync.mkdirSync(path.dirname(directory), { recursive: true });
        let createdDirectory = false;
        try {
          fsSync.mkdirSync(directory);
          createdDirectory = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        let committed = false;
        try {
          const fd = fsSync.openSync(temporary, 'wx', 0o600);
          try {
            try {
              fsSync.writeFileSync(fd, JSON.stringify(next, null, 2));
              fsSync.fsyncSync(fd);
            } finally {
              fsSync.closeSync(fd);
            }
            // No asynchronous work between the last admission check and publication.
            assertWritable();
            if (isCurrent?.() === false) return false;
            fsSync.renameSync(temporary, this.filePath);
            committed = true;
            this.cache = next;
            return true;
          } finally {
            if (!committed) {
              try { fsSync.rmSync(temporary, { force: true }); } catch { /* Best-effort cleanup. */ }
            }
          }
        } finally {
          if (!committed && createdDirectory) {
            try { fsSync.rmdirSync(directory); } catch { /* Keep a directory another caller populated. */ }
          }
        }
      });
    });
  }

  private fingerprint(map: Record<string, string>, key: string): string | null {
    return Object.hasOwn(map, key) ? map[key]! : null;
  }

  private async readFile(): Promise<Record<string, string>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypeError('known-hosts file is not a JSON object');
    }
    const record = parsed as Record<string, unknown>;
    for (const [host, value] of Object.entries(record)) {
      if (typeof value !== 'string') {
        throw new TypeError(`known-hosts entry for "${host}" has a non-string value`);
      }
    }
    return record as Record<string, string>;
  }
}
