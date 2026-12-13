import { createHash } from 'node:crypto';
import { truncateGhostRosterBrief, type GhostRosterItem } from 'cindy-tools';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

const MAX_CACHE_BYTES = 256 * 1024;
const MAX_BRIEFS = 512;

export function isPluginRosterBrief(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    !/[<>\p{Cc}\p{Zl}\p{Zp}]/u.test(value) && Array.from(value).length <= 40;
}

interface RosterBriefDeps {
  filePath: string;
  isCurrent(): boolean;
  summarize(recall: string, signal: AbortSignal): Promise<string | undefined>;
  failed: Set<string>;
  warn(): void;
}

export class PluginRosterMetadata {
  readonly installedAt = new Map<string, number>();
  private readonly briefs = new Map<string, string>();
  private readonly queued = new Map<string, string>();
  private readonly controller = new AbortController();
  private readonly loaded: Promise<void>;
  private draining = false;

  constructor(private readonly deps: RosterBriefDeps) {
    this.loaded = this.load();
  }

  private isCurrent(): boolean {
    return !this.controller.signal.aborted && this.deps.isCurrent();
  }

  private async load(): Promise<void> {
    try {
      const bytes = await readBoundedFileNoFollow(this.deps.filePath, MAX_CACHE_BYTES);
      if (!bytes || !this.isCurrent()) return;
      const data = JSON.parse(bytes.toString('utf8'));
      for (const [id, at] of Object.entries(data?.installedAt ?? {})) {
        if (typeof at === 'number' && Number.isSafeInteger(at) && !this.installedAt.has(id))
          this.installedAt.set(id, at);
      }
      for (const [key, value] of Object.entries(data?.briefs ?? {}).slice(-MAX_BRIEFS)) {
        if (isPluginRosterBrief(value)) this.briefs.set(key, value);
      }
    } catch {
      if (this.isCurrent()) this.deps.warn();
    }
  }

  async noteInstallation(id: string, at: number): Promise<void> {
    this.installedAt.set(id, at);
    await this.loaded;
    this.save();
  }

  readBrief(item: GhostRosterItem): string | undefined {
    const recall = item.recall ?? '';
    if (!recall.trim()) return '';
    const hash = createHash('sha256').update(recall).digest('hex');
    const key = JSON.stringify([item.instanceKey ?? [item.id, item.namespace], hash]);
    const cached = this.briefs.get(key);
    if (cached !== undefined) return cached;
    if (this.deps.failed.has(key)) return truncateGhostRosterBrief(recall);
    this.queued.set(key, recall);
    if (!this.draining) {
      this.draining = true;
      setImmediate(() => { void this.drain(); });
    }
    return undefined;
  }

  private async drain(): Promise<void> {
    await this.loaded;
    for (const [key, recall] of this.queued) {
      if (!this.isCurrent()) break;
      if (!this.briefs.has(key) && !this.deps.failed.has(key)) {
        let brief: string | undefined;
        try { brief = await this.deps.summarize(recall, this.controller.signal); }
        catch { }
        if (!this.isCurrent()) break;
        if (isPluginRosterBrief(brief)) {
          this.briefs.set(key, brief.trim());
          if (this.briefs.size > MAX_BRIEFS) this.briefs.delete(this.briefs.keys().next().value!);
          this.save();
        } else this.deps.failed.add(key);
      }
      this.queued.delete(key);
    }
    this.draining = false;
  }

  private save(): void {
    if (!this.isCurrent()) return;
    try {
      atomicWriteFileSync(this.deps.filePath, JSON.stringify({
        installedAt: Object.fromEntries(this.installedAt),
        briefs: Object.fromEntries(this.briefs),
      }));
    } catch { this.deps.warn(); }
  }

  close(): void {
    this.controller.abort();
    this.queued.clear();
  }
}
