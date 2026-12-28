import { createHash } from 'node:crypto';

export const GITLAB_PERMISSION_DENIED = 'GITLAB_PERMISSION_DENIED';

const MAX_DENIED_MRS = 200;
const MAX_DENIED_WAIT_MS = 30 * 60_000;

interface GitlabMrDenial {
  readonly credential: string;
  readonly waitMs: number;
  readonly until: number;
}

const credentialDigest = (token: string) => createHash('sha256').update(token).digest('hex');

export class GitlabMrDenials {
  private readonly entries = new Map<string, GitlabMrDenial>();

  current(key: string): GitlabMrDenial | undefined {
    return this.entries.get(key);
  }

  isWaiting(key: string, token: string, now: number): boolean {
    const entry = this.entries.get(key);
    return entry !== undefined && entry.until > now && entry.credential === credentialDigest(token);
  }

  record(
    key: string,
    token: string,
    now: number,
    baseWaitMs: number,
    previous: GitlabMrDenial | undefined,
  ): void {
    if (this.entries.get(key) !== previous) return;
    const credential = credentialDigest(token);
    const waitMs = Math.min(
      MAX_DENIED_WAIT_MS,
      previous?.credential === credential ? previous.waitMs * 2 : baseWaitMs,
    );
    this.entries.delete(key);
    if (this.entries.size >= MAX_DENIED_MRS) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    this.entries.set(key, { credential, waitMs, until: now + waitMs });
  }

  forget(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
