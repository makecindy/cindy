import type { TaskMoveLeft } from '@cindy/device-link';
import type { SkippedEntry } from './portableEntries.js';

export interface RepositoryFacts {
  url?: string;
  branch?: string;
  commit?: string;
  folder?: string;
  unpushed?: number;
}

export interface ProjectLeft {
  folder: string;
  files?: 'rebuildable' | 'all';
  rebuildable?: { total: number; folders: string[] };
  repository?: RepositoryFacts;
}

export interface QueuedMessage {
  text: string;
  files?: number;
  member?: string;
}

export interface LeftBehind {
  projects?: ProjectLeft[];
  skipped?: { total: number; entries: SkippedEntry[] };
  images?: number;
  queued?: { messages: QueuedMessage[]; unlisted?: number };
}

export const MAX_LISTED_FOLDERS = 20;
export const MAX_LISTED_ENTRIES = 20;
export const MAX_LISTED_PROJECTS = 32;
const MAX_QUEUED_MESSAGES = 50;
const MAX_QUEUED_TEXT = 20_000;
const MAX_QUEUED_TOTAL = 200_000;

export function queuedForMove(messages: readonly QueuedMessage[], unreadable = 0): LeftBehind['queued'] {
  const kept: QueuedMessage[] = [];
  let room = MAX_QUEUED_TOTAL;
  for (const message of messages) {
    if (kept.length === MAX_QUEUED_MESSAGES || message.text.length > Math.min(room, MAX_QUEUED_TEXT)) continue;
    room -= message.text.length;
    kept.push(message);
  }
  const unlisted = messages.length - kept.length + unreadable;
  return kept.length || unlisted ? { messages: kept, ...(unlisted ? { unlisted } : {}) } : undefined;
}

export function leftBehindSummary(left: LeftBehind | undefined): TaskMoveLeft | undefined {
  if (!left) return undefined;
  const projects = left.projects ?? [];
  const summary: TaskMoveLeft = {
    ...(projects.some((project) => project.files === 'all')
      ? { files: 'all' as const }
      : projects.some((project) => project.files === 'rebuildable')
        ? { files: 'rebuildable' as const }
        : {}),
    ...(projects.some((project) => project.repository) ? { history: true as const } : {}),
    ...(left.skipped?.total ? { entries: left.skipped.total } : {}),
    ...(left.images ? { images: left.images } : {}),
    ...(left.queued?.unlisted ? { queued: left.queued.unlisted } : {}),
  };
  return Object.keys(summary).length ? summary : undefined;
}

export function readLeftBehind(value: unknown): LeftBehind | undefined {
  const invalid = (): never => {
    throw new Error('MIGRATION_INVALID_MANIFEST');
  };
  if (value === undefined) return undefined;
  const object = (raw: unknown): Record<string, unknown> =>
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : invalid();
  const text = (raw: unknown, max: number): string =>
    typeof raw === 'string' && raw.length > 0 && raw.length <= max && !raw.includes('\0') ? raw : invalid();
  const count = (raw: unknown): number =>
    Number.isSafeInteger(raw) && (raw as number) >= 0 ? (raw as number) : invalid();
  const list = (raw: unknown, max: number): unknown[] =>
    Array.isArray(raw) && raw.length <= max ? raw : invalid();
  const optional = <T>(raw: unknown, read: (value: unknown) => T): T | undefined =>
    raw === undefined ? undefined : read(raw);

  const left = object(value);
  const projects = optional(left.projects, (raw) =>
    list(raw, MAX_LISTED_PROJECTS).map((entry): ProjectLeft => {
      const project = object(entry);
      if (project.files !== undefined && project.files !== 'rebuildable' && project.files !== 'all') invalid();
      const rebuildable = optional(project.rebuildable, (inner) => {
        const folders = object(inner);
        return {
          total: count(folders.total),
          folders: list(folders.folders, MAX_LISTED_FOLDERS).map((folder) => text(folder, 4096)),
        };
      });
      const repository = optional(project.repository, (inner) => {
        const facts = object(inner);
        const url = optional(facts.url, (v) => text(v, 2048));
        const branch = optional(facts.branch, (v) => text(v, 1024));
        const commit = optional(facts.commit, (v) =>
          /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(String(v)) ? String(v) : invalid());
        const folder = optional(facts.folder, (v) => text(v, 4096));
        const unpushed = optional(facts.unpushed, count);
        return {
          ...(url ? { url } : {}),
          ...(branch ? { branch } : {}),
          ...(commit ? { commit } : {}),
          ...(folder ? { folder } : {}),
          ...(unpushed ? { unpushed } : {}),
        };
      });
      return {
        folder: text(project.folder, 4096),
        ...(project.files ? { files: project.files as ProjectLeft['files'] } : {}),
        ...(rebuildable ? { rebuildable } : {}),
        ...(repository ? { repository } : {}),
      };
    }));
  const skipped = optional(left.skipped, (raw) => {
    const entries = object(raw);
    return {
      total: count(entries.total),
      entries: list(entries.entries, MAX_LISTED_ENTRIES).map((entry) => {
        const item = object(entry);
        return { path: text(item.path, 4096), code: text(item.code, 64) as SkippedEntry['code'] };
      }),
    };
  });
  const images = optional(left.images, count);
  const queued = optional(left.queued, (raw) => {
    const queue = object(raw);
    const unlisted = optional(queue.unlisted, count);
    return {
      messages: list(queue.messages, MAX_QUEUED_MESSAGES).map((entry): QueuedMessage => {
        const message = object(entry);
        const files = optional(message.files, count);
        const member = optional(message.member, (v) => text(v, 1024));
        return {
          text: text(message.text, MAX_QUEUED_TEXT),
          ...(files ? { files } : {}),
          ...(member ? { member } : {}),
        };
      }),
      ...(unlisted ? { unlisted } : {}),
    };
  });
  return {
    ...(projects?.length ? { projects } : {}),
    ...(skipped ? { skipped } : {}),
    ...(images ? { images } : {}),
    ...(queued ? { queued } : {}),
  };
}
