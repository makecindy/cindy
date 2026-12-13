import { toWorkdirRel } from './workdirPath';
import { normalizeWorkingDirForStorage } from './workingDir';

export interface ChatFileStatResult {
  verdict: 'file' | 'directory' | 'nonfile' | 'forbidden' | 'unknown';
  workdirMissingUntil?: number;
}

export function chatWorkdirKey(
  origin: { kind: 'device'; deviceId: string; ssh?: unknown } | { kind: 'ssh' },
  workdir: string,
  absPath: string,
): string | null {
  if (origin?.kind !== 'device' || origin.ssh || !origin.deviceId || !toWorkdirRel(workdir, absPath)) {
    return null;
  }
  return JSON.stringify([origin.deviceId, normalizeWorkingDirForStorage(workdir)]);
}

const MAX_MISSING_WORKDIRS = 128;

export class MissingChatWorkdirs {
  private readonly deadlines = new Map<string, number>();

  get(key: string | null): ChatFileStatResult | undefined {
    if (!key) return;
    const until = this.deadlines.get(key);
    if (until === undefined) return;
    if (until > Date.now()) return { verdict: 'nonfile', workdirMissingUntil: until };
    this.deadlines.delete(key);
  }

  remember(key: string, until: number): void {
    if (until <= Date.now()) return;
    this.deadlines.delete(key);
    if (this.deadlines.size >= MAX_MISSING_WORKDIRS) {
      const oldest = this.deadlines.keys().next().value;
      if (oldest !== undefined) this.deadlines.delete(oldest);
    }
    this.deadlines.set(key, until);
  }

  clear(): void {
    this.deadlines.clear();
  }
}
