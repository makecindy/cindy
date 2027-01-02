import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  MemoryError,
  USER_MEMORY_SCOPE_KEY,
  type MakerMemoryManager,
  type MakerMemoryStore,
  type MemoryRecord,
} from '@cindy/maker-core';

import { BOT_MEMORY_TYPES, type BotMemoryType } from '../../shared/botMemory.js';
import type {
  CindyMemoryChange,
  CindyMemoryChangeEntry,
  CindyMemoryChangeKind,
  CindyMemoryChangeStatus,
  CindyMemoryTidyFailure,
  CindyMemoryTidyOutcome,
  CindyMemoryTidyResult,
  CindyMemoryTidyStatus,
  CindyMemoryUndoOutcome,
  CindyMemoryUndoResult,
} from '../../shared/cindyMemoryTidy.js';
import { cadenceIntervalMs, TIDY_ERROR_RETRY_BACKOFF_MS, type MemoryTidyCadence } from './globalMemoryTidy.js';
import { describeScope } from './makerMemoryEntriesService.js';
import {
  buildDraftPrompt,
  buildScanPrompt,
  parseDraftReply,
  parseScanReply,
  type ChangeGroup,
  type PromptEntry,
} from './cindyMemoryTidyPromptCore.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const CINDY_MEMORY_CHANGE_LIMIT = 8;
export const CINDY_MEMORY_MIN_ENTRIES = 5;
export const CINDY_MEMORY_RECORD_MS = 30 * DAY_MS;
const RECORD_LIMIT = 100;
const LEFT_ALONE_LIMIT = 200;
const ENTRY_LIMIT = 600;
const SCAN_GROUP_LIMIT = 16;
const DRAFT_CONCURRENCY = 4;
const SCAN_TIMEOUT_MS = 180_000;
const DRAFT_TIMEOUT_MS = 120_000;

const STATE_SEGMENTS = ['user-memory', 'memory-tidy-record.json'] as const;
const SETTINGS_FILE = 'cindy-memory-tidy-settings.json';

interface SavedEntry {
  scopeKey: string;
  scopeName: string | null;
  filename: string;
  type: BotMemoryType;
  title: string;
  description: string;
  body: string;
  updatedAt: string;
  bodyLength?: number;
}

interface SavedResult {
  scopeKey: string;
  scopeName: string | null;
  type: BotMemoryType;
  name: string;
  title: string;
  description: string;
  body: string;
}

interface SavedChange {
  id: string;
  kind: CindyMemoryChangeKind;
  status: CindyMemoryChangeStatus;
  reason: string;
  at: number;
  sources: SavedEntry[];
  result: SavedResult | null;
  targetFilename?: string;
}

interface SavedState {
  version: 1;
  lastRunAt: number;
  lastErrorAt: number;
  failure: CindyMemoryTidyFailure | null;
  fingerprint: string;
  leftAlone: string[];
  changes: SavedChange[];
}

export type MemoryTextReply = { ok: true; text: string } | { ok: false; reason: CindyMemoryTidyFailure };

export interface CindyMemoryTidyDeps {
  readOwnerRoot(): string | null;
  assertCurrent(ownerRoot: string): void;
  getManager(): Pick<MakerMemoryManager, 'listScopes' | 'isEnabled' | 'getStore'> | null;
  requestText(prompt: string, opts: { timeoutMs: number }): Promise<MemoryTextReply>;
  now?: () => number;
  log?: { warn(msg: string, meta?: Record<string, unknown>): void };
}

const emptyState = (): SavedState => ({
  version: 1, lastRunAt: 0, lastErrorAt: 0, failure: null, fingerprint: '', leftAlone: [], changes: [],
});

const isEntryType = (type: string): type is BotMemoryType => (BOT_MEMORY_TYPES as readonly string[]).includes(type);

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function writeJson(file: string, value: unknown, assertWritable: () => void): Promise<void> {
  assertWritable();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    assertWritable();
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    assertWritable();
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

async function readState(ownerRoot: string): Promise<SavedState> {
  const raw = await readJson(path.join(ownerRoot, ...STATE_SEGMENTS)) as Partial<SavedState> | null;
  if (!raw || raw.version !== 1 || !Array.isArray(raw.changes)) return emptyState();
  return { ...emptyState(), ...raw, changes: raw.changes };
}

function toSavedEntry(scopeKey: string, scopeName: string | null, record: MemoryRecord): SavedEntry | null {
  const { type, title, description, updatedAt, bodyLength } = record.frontmatter;
  if (!isEntryType(type)) return null;
  return {
    scopeKey, scopeName, filename: record.filename, type, title, description, body: record.body, updatedAt,
    ...(bodyLength === undefined ? {} : { bodyLength }),
  };
}

const sameContent = (
  record: MemoryRecord | null,
  entry: Pick<SavedEntry, 'type' | 'title' | 'description' | 'body'>,
): boolean => record !== null && record.frontmatter.type === entry.type && record.frontmatter.title === entry.title
  && record.frontmatter.description === entry.description && record.body.trim() === entry.body.trim();

function rawShard(entry: SavedEntry): string {
  return [
    '---',
    `title: ${JSON.stringify(entry.title)}`,
    `description: ${JSON.stringify(entry.description)}`,
    `type: ${entry.type}`,
    `updatedAt: ${JSON.stringify(entry.updatedAt)}`,
    ...(entry.bodyLength === undefined ? [] : [`bodyLength: ${entry.bodyLength}`]),
    '---',
    entry.body,
    '',
  ].join('\n');
}

async function readOrNull(store: MakerMemoryStore, filename: string): Promise<MemoryRecord | null> {
  return store.read(filename).catch((error: unknown) => {
    if (error instanceof MemoryError && error.code === 'not-found') return null;
    throw error;
  });
}

const entryKey = (entry: Pick<SavedEntry, 'scopeKey' | 'filename'>) => `${entry.scopeKey}\0${entry.filename}`;

const groupKey = (entries: readonly SavedEntry[]): string => createHash('sha256')
  .update(JSON.stringify(entries.map((entry) => [entryKey(entry), entry.updatedAt]).sort()))
  .digest('hex');

function isSafeChange(kind: CindyMemoryChangeKind, sources: readonly SavedEntry[], result: SavedResult | null): boolean {
  const scopes = new Set(sources.map((source) => source.scopeKey));
  if (kind === 'outdated') {
    return result === null && sources.every((source) => source.type === 'project' || source.type === 'reference');
  }
  if (!result) return false;
  if (kind === 'misplaced') {
    return sources.length === 1 && !scopes.has(result.scopeKey) && result.body.trim() === sources[0]!.body.trim();
  }
  if (kind === 'duplicate' && scopes.has(USER_MEMORY_SCOPE_KEY)) return result.scopeKey === USER_MEMORY_SCOPE_KEY;
  return scopes.size === 1 && scopes.has(result.scopeKey);
}

function toView(item: SavedChange): CindyMemoryChange {
  const entry = ({ scopeName, type, title, body }: CindyMemoryChangeEntry): CindyMemoryChangeEntry => ({ scopeName, type, title, body });
  return {
    id: item.id, kind: item.kind, status: item.status, reason: item.reason, at: item.at,
    before: item.sources.map(entry), after: item.result ? entry(item.result) : null,
  };
}

export function createCindyMemoryTidy(deps: CindyMemoryTidyDeps) {
  const now = deps.now ?? (() => Date.now());
  let running = false;
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.catch(() => undefined).then(run);
    queue = next.catch(() => undefined);
    return next;
  }

  function current(): { ownerRoot: string; assertCurrent(): void } {
    const ownerRoot = deps.readOwnerRoot();
    if (!ownerRoot) throw new Error('Account not ready');
    const assertCurrent = () => deps.assertCurrent(ownerRoot);
    assertCurrent();
    return { ownerRoot, assertCurrent };
  }

  function manager() {
    const ready = deps.getManager();
    if (!ready) throw new Error('Memory not ready');
    return ready;
  }

  const isRecent = (item: SavedChange) => item.at > now() - CINDY_MEMORY_RECORD_MS;

  const openStore = (scopeKey: string) => manager().getStore(scopeKey, { skipDisabledCheck: true });

  function saveState(ownerRoot: string, state: SavedState, assertCurrent: () => void): Promise<void> {
    state.changes = state.changes
      .filter((item) => isRecent(item) || item.status === 'undone')
      .sort((a, b) => b.at - a.at)
      .slice(0, RECORD_LIMIT);
    return writeJson(path.join(ownerRoot, ...STATE_SEGMENTS), state, assertCurrent);
  }

  async function readEnabled(ownerRoot: string): Promise<boolean> {
    return (await readJson(path.join(ownerRoot, SETTINGS_FILE)) as { enabled?: unknown } | null)?.enabled !== false;
  }

  async function isUnchanged(item: SavedChange): Promise<boolean> {
    for (const source of item.sources) {
      const store = await manager().getStore(source.scopeKey, { skipDisabledCheck: true, createIfMissing: false });
      const record = store && await readOrNull(store, source.filename);
      if (!sameContent(record, source) || record?.frontmatter.updatedAt !== source.updatedAt) return false;
    }
    return true;
  }

  async function getStatus(): Promise<CindyMemoryTidyStatus> {
    const { ownerRoot, assertCurrent } = current();
    const [enabled, state] = await Promise.all([readEnabled(ownerRoot), readState(ownerRoot)]);
    assertCurrent();
    return {
      enabled, running,
      lastRunAt: state.lastRunAt || null,
      failure: state.failure,
      changes: state.changes.filter(isRecent).map(toView),
    };
  }

  async function setEnabled(enabled: boolean): Promise<CindyMemoryTidyStatus> {
    const { ownerRoot, assertCurrent } = current();
    await serialized(() => writeJson(path.join(ownerRoot, SETTINGS_FILE), { enabled }, assertCurrent));
    return getStatus();
  }

  async function collect(assertCurrent: () => void): Promise<SavedEntry[]> {
    const scopes = (await manager().listScopes()).filter((scope) => scope.count > 0).map(describeScope);
    const entries: SavedEntry[] = [];
    for (const scope of scopes) {
      const scopeName = scope.kind === 'user' ? null : (scope.name ?? scope.scopeKey);
      for (const record of await (await openStore(scope.scopeKey)).list()) {
        const entry = toSavedEntry(scope.scopeKey, scopeName, record);
        if (entry) entries.push(entry);
      }
      assertCurrent();
    }
    return entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async function findChanges(
    entries: readonly SavedEntry[],
    skip: ReadonlySet<string>,
    assertCurrent: () => void,
  ): Promise<{ ok: true; items: SavedChange[]; leftAlone: string[] } | { ok: false; reason: CindyMemoryTidyFailure }> {
    const scopeRefs = new Map<string, string>([[USER_MEMORY_SCOPE_KEY, 'about_you']]);
    const byRef = new Map<string, SavedEntry>();
    const promptEntries: PromptEntry[] = entries.slice(0, ENTRY_LIMIT).map((entry, index) => {
      const scope = scopeRefs.get(entry.scopeKey) ?? `P${scopeRefs.size}`;
      scopeRefs.set(entry.scopeKey, scope);
      const ref = `M${index + 1}`;
      byRef.set(ref, entry);
      return {
        ref, scope, scopeName: entry.scopeName ?? 'About you', type: entry.type, title: entry.title,
        description: entry.description, body: entry.body, updatedAt: entry.updatedAt,
      };
    });
    if (promptEntries.length === 0) return { ok: true, items: [], leftAlone: [] };

    const scan = await deps.requestText(buildScanPrompt({ entries: promptEntries, limit: SCAN_GROUP_LIMIT }), { timeoutMs: SCAN_TIMEOUT_MS });
    assertCurrent();
    if (!scan.ok) return scan;
    const found = parseScanReply(scan.text, new Set(byRef.keys()), SCAN_GROUP_LIMIT);
    if (!found) return { ok: false, reason: 'failed' };
    const keyOf = (group: ChangeGroup) => groupKey(group.refs.map((ref) => byRef.get(ref)!));
    const groups = found.filter((group) => !skip.has(keyOf(group)));

    const scopeByRef = new Map([...scopeRefs].map(([scopeKey, ref]) => [ref, scopeKey]));
    const items: SavedChange[] = [];
    const leftAlone: string[] = [];
    let lastFailure: CindyMemoryTidyFailure | null = null;
    const draftOne = async (group: ChangeGroup): Promise<SavedChange | null> => {
      const groupEntries = promptEntries.filter((entry) => group.refs.includes(entry.ref));
      const scopes = new Map([
        ['about_you', 'About you'],
        ...(group.kind === 'misplaced' ? promptEntries : groupEntries).map((entry) => [entry.scope, entry.scopeName] as const),
      ]);
      const reply = await deps.requestText(buildDraftPrompt({ kind: group.kind, entries: groupEntries, scopes }), { timeoutMs: DRAFT_TIMEOUT_MS });
      assertCurrent();
      const draft = reply.ok ? parseDraftReply(reply.text, group, new Set(scopes.keys())) : null;
      if (!draft) {
        lastFailure = reply.ok ? 'failed' : reply.reason;
        return null;
      }
      if (draft === 'keep') {
        leftAlone.push(keyOf(group));
        return null;
      }
      const sources = draft.refs.map((ref) => byRef.get(ref)!);
      const resultScope = draft.result ? scopeByRef.get(draft.result.scope)! : null;
      const moved = group.kind === 'misplaced' && sources.length === 1 && resultScope !== USER_MEMORY_SCOPE_KEY ? sources[0]! : null;
      const result: SavedResult | null = draft.result && resultScope
        ? {
            ...draft.result,
            ...(moved ? { type: moved.type, title: moved.title, description: moved.description, body: moved.body.trim() } : {}),
            scopeKey: resultScope,
            scopeName: resultScope === USER_MEMORY_SCOPE_KEY ? null : scopes.get(draft.result.scope)!,
          }
        : null;
      if (!isSafeChange(group.kind, sources, result)) {
        leftAlone.push(keyOf(group));
        return null;
      }
      return { id: randomUUID(), kind: group.kind, status: 'applying', reason: draft.reason, at: now(), sources, result };
    };
    for (let index = 0; index < groups.length && items.length < CINDY_MEMORY_CHANGE_LIMIT; index += DRAFT_CONCURRENCY) {
      const drafts = await Promise.all(groups.slice(index, index + DRAFT_CONCURRENCY).map(draftOne));
      items.push(...drafts.filter((item) => item !== null).slice(0, CINDY_MEMORY_CHANGE_LIMIT - items.length));
    }
    return items.length === 0 && lastFailure ? { ok: false, reason: lastFailure } : { ok: true, items, leftAlone };
  }

  async function finishInterrupted(ownerRoot: string, assertCurrent: () => void): Promise<void> {
    await serialized(async () => {
      const state = await readState(ownerRoot);
      const interrupted = state.changes.filter((item) => item.status === 'applying');
      const restored = new Set<SavedChange>();
      for (const item of interrupted) if (await restore(item)) restored.add(item);
      if (restored.size === 0) return;
      state.changes = state.changes.filter((item) => !restored.has(item));
      await saveState(ownerRoot, state, assertCurrent);
    });
  }

  async function run(opts: { cadence?: MemoryTidyCadence } = {}): Promise<CindyMemoryTidyResult> {
    const finish = async (outcome: CindyMemoryTidyOutcome, changed = 0): Promise<CindyMemoryTidyResult> =>
      ({ outcome, changed, status: await getStatus() });
    if (running) return finish('skipped');
    const { ownerRoot, assertCurrent } = current();
    const scheduled = opts.cadence !== undefined;
    running = true;
    let outcome: CindyMemoryTidyOutcome = 'skipped';
    let changed = 0;
    try {
      if (scheduled && !deps.getManager()) return await finish('skipped');
      await finishInterrupted(ownerRoot, assertCurrent);
      const startedAt = now();
      const before = await readState(ownerRoot);
      if (scheduled) {
        const due = before.lastRunAt + cadenceIntervalMs(opts.cadence!) <= startedAt
          && before.lastErrorAt + TIDY_ERROR_RETRY_BACKOFF_MS <= startedAt;
        if (!due) return await finish('skipped');
      }
      if (!(await readEnabled(ownerRoot)) || !manager().isEnabled()) return await finish('skipped');
      const all = await collect(assertCurrent);
      const undone: SavedChange[] = [];
      for (const item of before.changes) if (item.status === 'undone' && await isUnchanged(item)) undone.push(item);
      const offLimits = new Set(undone.flatMap((item) => item.sources.map(entryKey)));
      const entries = all.filter((entry) => !offLimits.has(entryKey(entry)));
      const fingerprint = groupKey(entries);
      const nothingNew = scheduled && (entries.length < CINDY_MEMORY_MIN_ENTRIES || fingerprint === before.fingerprint);
      const reply = nothingNew
        ? { ok: true as const, items: [], leftAlone: [] }
        : await findChanges(entries, new Set(before.leftAlone), assertCurrent);
      await serialized(async () => {
        const state = await readState(ownerRoot);
        state.changes = state.changes.filter((item) => isRecent(item) || undone.some(({ id }) => id === item.id));
        const save = () => saveState(ownerRoot, state, assertCurrent);
        if (reply.ok) {
          for (const item of reply.items) if (await applyChange(item, state, save, assertCurrent)) changed += 1;
          state.lastRunAt = now();
          state.lastErrorAt = 0;
          state.failure = null;
          state.fingerprint = fingerprint;
          state.leftAlone = [...new Set([...reply.leftAlone, ...state.leftAlone])].slice(0, LEFT_ALONE_LIMIT);
          outcome = changed > 0 ? 'updated' : 'none';
        } else {
          state.lastErrorAt = now();
          state.failure = reply.reason;
          outcome = 'failed';
        }
        await save();
      });
    } finally {
      running = false;
    }
    return finish(outcome, changed);
  }

  async function chooseTarget(item: SavedChange, result: SavedResult): Promise<string> {
    const inPlace = item.sources.find((source) => source.scopeKey === result.scopeKey && source.type === result.type);
    if (inPlace) return inPlace.filename;
    const store = await openStore(result.scopeKey);
    const slug = [result.name, item.sources[0]?.filename.replace(/^[a-z]+_/, '').replace(/\.md$/, '')]
      .map((name) => (name ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, ''))
      .find((name) => name.length > 0) ?? 'memory';
    for (let index = 1; ; index += 1) {
      const filename = `${result.type}_${index === 1 ? slug : `${slug}-${index}`}.md`;
      if (!await readOrNull(store, filename)) return filename;
    }
  }

  const isTarget = (item: SavedChange, source: SavedEntry) =>
    source.scopeKey === item.result?.scopeKey && source.filename === item.targetFilename;

  async function restore(item: SavedChange): Promise<boolean> {
    const missing: SavedEntry[] = [];
    for (const source of item.sources) {
      if (isTarget(item, source)) continue;
      const record = await readOrNull(await openStore(source.scopeKey), source.filename);
      if (!record) missing.push(source);
      else if (!sameContent(record, source)) return false;
    }
    const { result, targetFilename } = item;
    const original = item.sources.find((source) => isTarget(item, source));
    const target = result && targetFilename ? { store: await openStore(result.scopeKey), filename: targetFilename } : null;
    const written = target ? await readOrNull(target.store, target.filename) : null;
    const revert = result !== null && sameContent(written, result) && !(original && sameContent(written, original));
    if (written && !revert && !(original && sameContent(written, original))) return false;
    if (!written && original) missing.push(original);

    for (const source of missing) await (await openStore(source.scopeKey)).writeRaw(source.filename, rawShard(source));
    if (target && revert) {
      if (original) await target.store.writeRaw(target.filename, rawShard(original));
      else await target.store.delete(target.filename, written!.frontmatter.updatedAt);
    }
    return true;
  }

  async function apply(item: SavedChange): Promise<void> {
    const { result } = item;
    if (result) {
      const store = await openStore(result.scopeKey);
      const original = item.sources.find((source) => isTarget(item, source));
      const { title, description, body, type } = result;
      if (original) await store.update(original.filename, original.updatedAt, { title, description, body });
      else await store.write({ type, name: item.targetFilename!, title, description, body, mode: 'create' });
    }
    for (const source of item.sources) {
      if (!isTarget(item, source)) await (await openStore(source.scopeKey)).delete(source.filename, source.updatedAt);
    }
  }

  async function applyChange(item: SavedChange, state: SavedState, save: () => Promise<void>, assertCurrent: () => void): Promise<boolean> {
    if (!await isUnchanged(item)) return false;
    if (item.result) item.targetFilename = await chooseTarget(item, item.result);
    state.changes.unshift(item);
    await save();
    try {
      await apply(item);
      item.status = 'done';
    } catch (error) {
      assertCurrent();
      deps.log?.warn('memory tidying failed, putting the originals back', { code: error instanceof MemoryError ? error.code : 'unknown' });
      if (await restore(item).catch(() => false)) state.changes = state.changes.filter((other) => other !== item);
    }
    await save();
    return item.status === 'done';
  }

  async function undo(id: string): Promise<CindyMemoryUndoResult> {
    const { ownerRoot, assertCurrent } = current();
    const outcome = await serialized(async (): Promise<CindyMemoryUndoOutcome> => {
      const state = await readState(ownerRoot);
      const item = state.changes.find((candidate) => candidate.id === id);
      if (!item || item.status === 'undone' || !isRecent(item)) return 'not-found';
      if (!await restore(item)) return 'changed';
      item.status = 'undone';
      await saveState(ownerRoot, state, assertCurrent);
      return 'done';
    });
    return { outcome, status: await getStatus() };
  }

  return { getStatus, setEnabled, run, undo };
}

export type CindyMemoryTidy = ReturnType<typeof createCindyMemoryTidy>;
