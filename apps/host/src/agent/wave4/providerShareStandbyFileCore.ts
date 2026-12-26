import { createHash } from 'node:crypto';

export const PROVIDER_SHARE_STANDBY_FILE_NOTES = {
  format: '沿用桌面旧文件：根为对象，字段下是 键 → 行 的对象；未知的顶层字段原样保留。缺文件算空；空文件、非法 JSON、根或字段形状不对、超限、读盘报错一律「读不出」，既不当空名单，也不覆盖原文件。',
  version: '版本是「该行内容的哈希」加「本进程对该行成功替换的次数」，不是文件哈希，所以不同键的并发写不会互相判陈旧，外部改动会被哈希发现，内容不变的替换也会换版本（调用方要求版本必须前进）。条件替换在串行队列里重读整文件，再核该行版本，才写。',
  writer: '本模块只保证进程内串行与读后核对。同一物理文件全程只有一个写者由写权租约保证（B2），beforeWrite 就是写前最后一次核对。',
} as const;

export type StandbyFileErrorCode = 'UNREADABLE' | 'CONFLICT' | 'FULL';

export class StandbyFileError extends Error {
  constructor(readonly code: StandbyFileErrorCode, detail?: string) {
    super(detail ? `Standby file ${code.toLowerCase()}: ${detail}` : `Standby file ${code.toLowerCase()}`);
    this.name = 'StandbyFileError';
  }
}

export interface StandbyFileIo {
  stamp(): string | null;
  read(maxBytes: number): Uint8Array | null;
  write(bytes: Uint8Array, beforePublish: () => void): Promise<void>;
}

export type StandbyFileView<Row> =
  | { status: 'ready'; rows: Readonly<Record<string, Row>>; size: number; version(key: string): string }
  | { status: 'unreadable'; reason: string };

export interface StandbyFileStore<Row> {
  view(): StandbyFileView<Row>;
  ready(): Extract<StandbyFileView<Row>, { status: 'ready' }>;
  replaceRow(key: string, expected: string, next: Row | null, beforeWrite: () => void): Promise<string>;
  replaceRows(changes: readonly StandbyRowChange<Row>[], beforeWrite: () => void): Promise<void>;
}

export interface StandbyRowChange<Row> { key: string; expected: string; next: Row | null }

export interface StandbyFileOptions<Row> {
  io: StandbyFileIo;
  field: string;
  validRow(row: unknown, key: string): row is Row;
  maxBytes: number;
  maxRows: number;
}

export function standbyRowVersion(key: string, row: unknown): string {
  return createHash('sha256').update(JSON.stringify([key, row ?? null])).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function createStandbyFileStore<Row>(options: StandbyFileOptions<Row>): StandbyFileStore<Row> {
  const { io, field, validRow, maxBytes, maxRows } = options;
  let cache: { stamp: string | null; view: StandbyFileView<Row> } | null = null;
  const touches = new Map<string, number>();
  const versionOf = (key: string, row: unknown) => `${standbyRowVersion(key, row)}.${touches.get(key) ?? 0}`;
  let tail: Promise<unknown> = Promise.resolve();

  function parse(bytes: Uint8Array | null): { root: Record<string, unknown>; view: StandbyFileView<Row> } {
    const unreadable = (reason: string) => ({ root: {}, view: { status: 'unreadable', reason } as const });
    const rows = (value: Record<string, unknown>) => ({
      status: 'ready' as const, rows: value as Record<string, Row>, size: Object.keys(value).length,
      version: (key: string) => versionOf(key, Object.hasOwn(value, key) ? value[key] : undefined),
    });
    if (bytes === null) return { root: {}, view: rows({}) };
    if (bytes.length > maxBytes) return unreadable('too-large');
    let root: unknown;
    try { root = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch { return unreadable('malformed'); }
    if (!isRecord(root) || !isRecord(root[field])) return unreadable('shape');
    const value = root[field] as Record<string, unknown>;
    const keys = Object.keys(value);
    if (keys.length > maxRows) return unreadable('too-many-rows');
    if (keys.some(key => !validRow(value[key], key))) return unreadable('row');
    return { root, view: rows(value) };
  }

  function load() {
    try {
      const bytes = io.read(maxBytes);
      return { bytes, ...parse(bytes) };
    } catch {
      return { bytes: null, root: {}, view: { status: 'unreadable', reason: 'io' } as StandbyFileView<Row> };
    }
  }

  function view(): StandbyFileView<Row> {
    let stamp: string | null;
    try { stamp = io.stamp(); } catch { cache = null; return { status: 'unreadable', reason: 'io' }; }
    if (cache && cache.stamp === stamp) return cache.view;
    const loaded = load();
    cache = loaded.view.status === 'unreadable' && loaded.view.reason === 'io' ? null : { stamp, view: loaded.view };
    return loaded.view;
  }

  function ready() {
    const current = view();
    if (current.status !== 'ready') throw new StandbyFileError('UNREADABLE', current.reason);
    return current;
  }

  async function replace(changes: readonly StandbyRowChange<Row>[], beforeWrite: () => void) {
    beforeWrite();
    if (new Set(changes.map(change => change.key)).size !== changes.length || changes.some(change => change.key === '__proto__')) {
      throw new StandbyFileError('UNREADABLE', 'key');
    }
    cache = null;
    const loaded = load();
    if (loaded.view.status !== 'ready') throw new StandbyFileError('UNREADABLE', loaded.view.reason);
    const current = loaded.view;
    if (changes.some(change => current.version(change.key) !== change.expected)) throw new StandbyFileError('CONFLICT');
    const rows = { ...current.rows };
    for (const { key, next } of changes) {
      if (next === null) delete rows[key];
      else {
        if (!validRow(next, key)) throw new StandbyFileError('UNREADABLE', 'row');
        rows[key] = next;
      }
    }
    if (Object.keys(rows).length > maxRows && Object.keys(rows).length > current.size) throw new StandbyFileError('FULL');
    const bytes = Buffer.from(JSON.stringify({ ...loaded.root, [field]: rows }));
    if (bytes.length > maxBytes) throw new StandbyFileError('FULL', 'bytes');
    const unchanged = !!loaded.bytes && Buffer.compare(Buffer.from(loaded.bytes), bytes) === 0;
    if (!unchanged) await io.write(bytes, beforeWrite);
    cache = null;
    const after = load();
    if (after.view.status !== 'ready' || changes.some(change => after.view.status === 'ready' &&
      standbyRowVersion(change.key, Object.hasOwn(after.view.rows, change.key) ? after.view.rows[change.key] : undefined) !==
        standbyRowVersion(change.key, change.next))) {
      throw new StandbyFileError('CONFLICT', 'readback');
    }
    for (const { key } of changes) touches.set(key, (touches.get(key) ?? 0) + 1);
  }

  function queued(changes: readonly StandbyRowChange<Row>[], beforeWrite: () => void) {
    const run = tail.then(() => replace(changes, beforeWrite));
    tail = run.catch(() => undefined);
    return run;
  }

  return {
    view,
    ready,
    async replaceRow(key, expected, next, beforeWrite) {
      await queued([{ key, expected, next }], beforeWrite);
      return versionOf(key, next);
    },
    replaceRows: queued,
  };
}
