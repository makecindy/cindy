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
  private readonly entries = new Map<string, ChatFileStatResult>();

  peek(origin: Parameters<typeof chatWorkdirKey>[0], workdir: string, absPath: string) {
    if (!this.entries.size) return;
    return this.get(chatWorkdirKey(origin, workdir, absPath))?.verdict;
  }

  get(key: string | null): ChatFileStatResult | undefined {
    if (!key) return;
    const result = this.entries.get(key);
    if (!result) return;
    if (result.workdirMissingUntil && result.workdirMissingUntil > Date.now()) return result;
    this.entries.delete(key);
  }

  remember(key: string, result: ChatFileStatResult): void {
    if (!result.workdirMissingUntil || result.workdirMissingUntil <= Date.now()) return;
    this.entries.delete(key);
    if (this.entries.size >= MAX_MISSING_WORKDIRS) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, result);
  }

  clear(): void {
    this.entries.clear();
  }
}
