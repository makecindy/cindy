import { LOG_RETENTION_DAYS } from '../../shared/logRetention';

export interface PendingMarker {
  v: 1;
  token: string;
  kind: 'crash' | 'native-crash';
  crashAtMs: number;
  appVersion: string;
  pid: number;
  createdAt: string;
}

export interface ClaimedMarker {
  marker: PendingMarker;
  claimPath: string;
  originalPath: string;
}

export interface MarkerFs {
  mkdirSync(dir: string): void;
  readdirSync(dir: string): string[];
  readFileSync(file: string): string;
  writeFileSync(file: string, data: string): void;
  renameSync(from: string, to: string): void;
  unlinkSync(file: string): void;
  statMtimeMs(file: string): number;
}

export interface MarkerStoreDeps {
  dir: string;
  fs: MarkerFs;
  now(): number;
  pid: number;
  appVersion: string;
  randomToken(): string;
  joinPath(...parts: string[]): string;
  warn(message: string, err?: unknown): void;
}

const PENDING_PREFIX = 'pending-';
const PENDING_SUFFIX = '.json';
const CLAIM_MARK = '.claim.';

const STALE_CLAIM_MS = 60 * 60 * 1000;

function isPendingName(name: string): boolean {
  return name.startsWith(PENDING_PREFIX) && name.endsWith(PENDING_SUFFIX);
}

function isClaimName(name: string): boolean {
  return name.startsWith(PENDING_PREFIX) && name.includes(CLAIM_MARK);
}

function isAnyMarkerName(name: string): boolean {
  return isPendingName(name) || isClaimName(name);
}

function originalNameOfClaim(claimName: string): string {
  const at = claimName.indexOf(CLAIM_MARK);
  return at < 0 ? claimName : claimName.slice(0, at);
}

export class PendingMarkerStore {
  private readonly deps: MarkerStoreDeps;
  private readonly runToken: string;

  constructor(deps: MarkerStoreDeps) {
    this.deps = deps;
    this.runToken = deps.randomToken();
  }

  write(kind: PendingMarker['kind'], crashAtMs: number): PendingMarker | null {
    const marker: PendingMarker = {
      v: 1,
      token: this.deps.randomToken(),
      kind,
      crashAtMs,
      appVersion: this.deps.appVersion,
      pid: this.deps.pid,
      createdAt: new Date(this.deps.now()).toISOString(),
    };
    try {
      this.deps.fs.mkdirSync(this.deps.dir);
      this.deps.fs.writeFileSync(this.pathOf(marker), JSON.stringify(marker));
      return marker;
    } catch (err) {
      this.deps.warn('failed to write pending log-upload marker', err);
      return null;
    }
  }

  private pathOf(marker: PendingMarker): string {
    return this.deps.joinPath(
      this.deps.dir,
      `${PENDING_PREFIX}${marker.crashAtMs}-${marker.token}${PENDING_SUFFIX}`,
    );
  }

  countPending(): number {
    try {
      return this.deps.fs.readdirSync(this.deps.dir).filter((name) => isPendingName(name) && !isClaimName(name)).length;
    } catch {
      return 0;
    }
  }

  claimAll(): ClaimedMarker[] {
    let names: string[];
    try {
      names = this.deps.fs.readdirSync(this.deps.dir);
    } catch {
      return [];
    }
    this.recoverStaleClaims(names);

    let fresh: string[];
    try {
      fresh = this.deps.fs.readdirSync(this.deps.dir);
    } catch {
      return [];
    }

    const claimed: ClaimedMarker[] = [];
    const retentionCutoff = this.deps.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const name of fresh) {
      if (!isPendingName(name) || isClaimName(name)) continue;
      const originalPath = this.deps.joinPath(this.deps.dir, name);
      const claimPath = `${originalPath}${CLAIM_MARK}${this.deps.pid}.${this.runToken}`;
      try {
        this.deps.fs.renameSync(originalPath, claimPath);
      } catch {
        continue;
      }
      const marker = this.readMarker(claimPath);
      if (!marker) {
        this.remove(claimPath);
        continue;
      }
      if (marker.crashAtMs < retentionCutoff) {
        this.remove(claimPath);
        continue;
      }
      claimed.push({ marker, claimPath, originalPath });
    }
    return claimed;
  }

  private recoverStaleClaims(names: readonly string[]): void {
    const cutoff = this.deps.now() - STALE_CLAIM_MS;
    for (const name of names) {
      if (!isClaimName(name)) continue;
      const claimPath = this.deps.joinPath(this.deps.dir, name);
      let mtime: number;
      try {
        mtime = this.deps.fs.statMtimeMs(claimPath);
      } catch {
        continue;
      }
      if (mtime > cutoff) continue;
      const originalPath = this.deps.joinPath(this.deps.dir, originalNameOfClaim(name));
      try {
        this.deps.fs.renameSync(claimPath, originalPath);
      } catch (err) {
        this.deps.warn(`failed to recover stale log-upload claim ${name}`, err);
      }
    }
  }

  private readMarker(file: string): PendingMarker | null {
    try {
      const raw: unknown = JSON.parse(this.deps.fs.readFileSync(file));
      if (!raw || typeof raw !== 'object') return null;
      const r = raw as Record<string, unknown>;
      if (typeof r.token !== 'string' || !r.token) return null;
      if (r.kind !== 'crash' && r.kind !== 'native-crash') return null;
      if (typeof r.crashAtMs !== 'number' || !Number.isFinite(r.crashAtMs)) return null;
      return {
        v: 1,
        token: r.token,
        kind: r.kind,
        crashAtMs: r.crashAtMs,
        appVersion: typeof r.appVersion === 'string' ? r.appVersion : '',
        pid: typeof r.pid === 'number' ? r.pid : 0,
        createdAt: typeof r.createdAt === 'string' ? r.createdAt : '',
      };
    } catch {
      return null;
    }
  }

  resolveClaimed(claim: ClaimedMarker): void {
    this.remove(claim.claimPath);
  }

  releaseClaimed(claim: ClaimedMarker): void {
    try {
      this.deps.fs.renameSync(claim.claimPath, claim.originalPath);
    } catch (err) {
      this.deps.warn('failed to release log-upload claim (will be recovered later)', err);
    }
  }

  clearAll(): number {
    let names: string[];
    try {
      names = this.deps.fs.readdirSync(this.deps.dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      if (!isAnyMarkerName(name)) continue;
      if (this.remove(this.deps.joinPath(this.deps.dir, name))) removed += 1;
    }
    return removed;
  }

  private remove(file: string): boolean {
    try {
      this.deps.fs.unlinkSync(file);
      return true;
    } catch {
      return false;
    }
  }
}

export const __testing = {
  PENDING_PREFIX,
  CLAIM_MARK,
  STALE_CLAIM_MS,
  originalNameOfClaim,
  isAnyMarkerName,
};
