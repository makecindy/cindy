import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { resolveApprovedUserDataRoot } from '../utils/approvedUserDataRoot.js';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory.js';
import {
  COMPOSER_DRAFT_MAX_ATTACHMENTS,
  COMPOSER_DRAFT_MAX_ENTRIES,
  COMPOSER_DRAFT_MAX_TEXT_BYTES,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_TOMBSTONE_MAX_ENTRIES,
  COMPOSER_DRAFT_TTL_MS,
  isValidComposerDraftBlobUrl,
  isValidComposerDraftRemoteRef,
  isValidComposerDraftSessionKey,
  parseComposerDraftMutation,
  parseComposerDraftRecord,
  utf16ByteLength,
  type ComposerDraftAttachment,
  type ComposerDraftAttachmentInput,
  type ComposerDraftBrowserComment,
  type ComposerDraftChangedEvent,
  type ComposerDraftClearReason,
  type ComposerDraftGetResult,
  type ComposerDraftListResult,
  type ComposerDraftMutateResult,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import { throwIpcError } from '../utils/ipcValidate.js';

export type ComposerDraftCaller = 'local' | 'remote';

export interface ComposerDraftMutationContext {
  caller: ComposerDraftCaller;
  sourceDeviceId?: string;
}

export interface MaterializeDraftAttachmentParams {
  sessionKey: string;
  attachment: ComposerDraftAttachmentInput;
  caller: ComposerDraftCaller;
  sourceDeviceId?: string;
  assertScopeCurrent: () => void;
}

export interface MaterializedDraftAttachmentResult {
  mediaUrl?: string;
  stagedPath?: string;
  mimeType?: string;
  size?: number;
  ext?: string;
  name?: string;
  originalName?: string;
}

export interface ComposerDraftStoreDeps {
  resolveOwnerScope: () => string;
  resolveFilePath: () => string;
  resolveProfileRoot: () => string;
  hasDataOwner?: () => boolean;
  isBoundaryPending?: () => boolean;
  withMediaLock?: <T>(work: (beforePublish: () => void) => Promise<T>) => Promise<T>;
  assertMediaAvailable?: (url: string) => void;
  now?: () => number;
  materializeAttachment?: (
    params: MaterializeDraftAttachmentParams,
  ) => Promise<MaterializedDraftAttachmentResult>;
  cleanupMaterializedAttachment?: (
    attachment: ComposerDraftAttachment,
  ) => Promise<void> | void;
  isLocalStagedPathAllowed?: (stagedPath: string) => boolean;
  onChanged?: (event: ComposerDraftChangedEvent, ownerScope: string) => void;
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

type TextCursor = Pick<ComposerDraftRecord, 'revision' | 'updatedAt'> & {
  sourceKey?: string;
  clientUpdatedAt?: number;
};

interface PersistedDraft extends ComposerDraftRecord {
  textCursor?: TextCursor;
}

interface PersistedDraftFile {
  version: 1;
  nextRevision: number;
  drafts: Record<string, PersistedDraft>;
  clearedAt: Record<string, number>;
  clearedRevision: Record<string, number>;
  localClearRequestedAt: Record<string, number>;
  clearedTextCursor: Record<string, TextCursor>;
}

function emptyFile(): PersistedDraftFile {
  return {
    version: 1,
    nextRevision: 1,
    drafts: {},
    clearedAt: {},
    clearedRevision: {},
    localClearRequestedAt: {},
    clearedTextCursor: {},
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseTextCursor(value: unknown, maxRevision: number, text: string): TextCursor | undefined {
  if (!isPlainObject(value)) return undefined;
  const { revision, updatedAt } = value;
  if (
    typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 && revision <= maxRevision &&
    typeof updatedAt === 'number' && Number.isSafeInteger(updatedAt) && updatedAt >= 0 &&
    (revision > 0 || (updatedAt === 0 && text === ''))
  ) {
    const { sourceKey, clientUpdatedAt } = value;
    if (revision > 0 && typeof sourceKey === 'string' && sourceKey &&
        typeof clientUpdatedAt === 'number' && Number.isSafeInteger(clientUpdatedAt) && clientUpdatedAt >= 0) {
      return { revision, updatedAt, sourceKey, clientUpdatedAt };
    }
    return { revision, updatedAt };
  }
  return undefined;
}

function normalizePersistedFile(raw: unknown, nowMs: number): {
  state: PersistedDraftFile;
  dirty: boolean;
  evictedAttachments: ComposerDraftAttachment[];
} {
  if (!isPlainObject(raw) || !Number.isInteger(raw.version)) {
    throwIpcError('INTERNAL', 'Invalid composer drafts file');
  }
  if (raw.version !== 1) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Unsupported composer drafts file version');
  }
  if (!isPlainObject(raw.drafts) || (raw.clearedAt !== undefined && !isPlainObject(raw.clearedAt))
    || (raw.clearedRevision !== undefined && !isPlainObject(raw.clearedRevision))) {
    throwIpcError('INTERNAL', 'Invalid composer drafts file');
  }
  let dirty = false;
  let maxSeenRevision = 0;
  const evictedAttachments: ComposerDraftAttachment[] = [];
  const rawDrafts = isPlainObject(raw.drafts) ? raw.drafts : {};
  const liveEntries: Array<[string, PersistedDraft]> = [];
  for (const [key, value] of Object.entries(rawDrafts)) {
    const parsed = parseComposerDraftRecord(value);
    if (!parsed || parsed.sessionKey !== key) {
      dirty = true;
      continue;
    }
    if (nowMs - parsed.updatedAt > COMPOSER_DRAFT_TTL_MS) {
      evictedAttachments.push(...parsed.attachments);
      dirty = true;
      continue;
    }
    if (parsed.text.trim().length === 0 && parsed.attachments.length === 0 && !parsed.browserComments?.length) {
      dirty = true;
      continue;
    }
    if (parsed.revision > maxSeenRevision) maxSeenRevision = parsed.revision;
    const cursor = isPlainObject(value) ? value.textCursor : undefined;
    const draft: PersistedDraft = parsed;
    const textCursor = parseTextCursor(cursor, parsed.revision, parsed.text);
    if (textCursor) draft.textCursor = textCursor;
    liveEntries.push([key, draft]);
  }
  liveEntries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  if (liveEntries.length > COMPOSER_DRAFT_MAX_ENTRIES) {
    for (const [, evicted] of liveEntries.slice(COMPOSER_DRAFT_MAX_ENTRIES)) {
      evictedAttachments.push(...evicted.attachments);
    }
    liveEntries.length = COMPOSER_DRAFT_MAX_ENTRIES;
    dirty = true;
  }
  const drafts: Record<string, PersistedDraft> = {};
  for (const [key, record] of liveEntries) drafts[key] = record;

  const rawCleared = isPlainObject(raw.clearedAt) ? raw.clearedAt : {};
  const clearedEntries: Array<[string, number]> = [];
  for (const [key, ts] of Object.entries(rawCleared)) {
    if (!isValidComposerDraftSessionKey(key) || typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) {
      dirty = true;
      continue;
    }
    if (nowMs - ts > COMPOSER_DRAFT_TTL_MS) {
      dirty = true;
      continue;
    }
    clearedEntries.push([key, Math.floor(ts)]);
  }
  clearedEntries.sort((a, b) => b[1] - a[1]);
  if (clearedEntries.length > COMPOSER_DRAFT_TOMBSTONE_MAX_ENTRIES) {
    clearedEntries.length = COMPOSER_DRAFT_TOMBSTONE_MAX_ENTRIES;
    dirty = true;
  }
  const clearedAt: Record<string, number> = {};
  for (const [key, ts] of clearedEntries) clearedAt[key] = ts;

  const rawClearedRev = isPlainObject(raw.clearedRevision) ? raw.clearedRevision : {};
  const clearedRevision: Record<string, number> = {};
  for (const [key, rev] of Object.entries(rawClearedRev)) {
    if (
      key in clearedAt &&
      typeof rev === 'number' &&
      Number.isFinite(rev) &&
      rev >= 0
    ) {
      const normalized = Math.floor(rev);
      clearedRevision[key] = normalized;
      if (normalized > maxSeenRevision) maxSeenRevision = normalized;
    } else if (key in rawClearedRev) {
      dirty = true;
    }
  }

  const rawNextRev =
    typeof raw.nextRevision === 'number' && Number.isFinite(raw.nextRevision) && raw.nextRevision >= 1
      ? Math.floor(raw.nextRevision)
      : 1;
  const nextRevision = Math.max(rawNextRev, maxSeenRevision + 1);
  if (nextRevision !== rawNextRev) dirty = true;

  const localClearRequestedAt: Record<string, number> = {};
  if (isPlainObject(raw.localClearRequestedAt)) {
    for (const [key] of clearedEntries) {
      const at = raw.localClearRequestedAt[key];
      if (typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 && at <= clearedAt[key]) {
        localClearRequestedAt[key] = at;
      }
    }
  }
  const clearedTextCursor: Record<string, TextCursor> = {};
  if (isPlainObject(raw.clearedTextCursor)) {
    for (const [key] of clearedEntries) {
      if (clearedRevision[key] !== undefined || drafts[key]) continue;
      const cursor = parseTextCursor(raw.clearedTextCursor[key], nextRevision - 1, '');
      if (cursor) clearedTextCursor[key] = cursor;
    }
  }

  return {
    state: {
      version: 1,
      nextRevision,
      drafts,
      clearedAt,
      clearedRevision,
      localClearRequestedAt,
      clearedTextCursor,
    },
    dirty,
    evictedAttachments,
  };
}

export function composerDraftMediaUrls(raw: unknown): Set<string> {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.drafts)) throw Error('Unreadable composer drafts');
  const urls = new Set<string>();
  for (const [key, value] of Object.entries(raw.drafts)) {
    const draft = parseComposerDraftRecord(value);
    if (!draft || draft.sessionKey !== key || !isPlainObject(value) || !Array.isArray(value.attachments)
      || draft.attachments.length !== value.attachments.length) throw Error('Unreadable composer draft');
    if (value.browserComments !== undefined && (!Array.isArray(value.browserComments)
      || (draft.browserComments?.length ?? 0) !== value.browserComments.length)) {
      throw Error('Unreadable composer draft');
    }
    for (const attachment of draft.attachments) if (attachment.mediaUrl) urls.add(attachment.mediaUrl);
    for (const comment of draft.browserComments ?? []) {
      if (comment.screenshot.mediaUrl) urls.add(comment.screenshot.mediaUrl);
    }
  }
  return urls;
}

interface ProtectedDraftEntry {
  sessionKey: string;
  updatedAt: number;
}

function composerDraftProtectedEntries(raw: unknown): ProtectedDraftEntry[] {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.drafts)) throw Error('Unreadable composer drafts');
  const entries: ProtectedDraftEntry[] = [];
  for (const [key, value] of Object.entries(raw.drafts)) {
    const draft = parseComposerDraftRecord(value);
    if (!draft || draft.sessionKey !== key || !isPlainObject(value) || !Array.isArray(value.attachments)
      || draft.attachments.length !== value.attachments.length) throw Error('Unreadable composer draft');
    if (value.browserComments !== undefined && (!Array.isArray(value.browserComments)
      || (draft.browserComments?.length ?? 0) !== value.browserComments.length)) {
      throw Error('Unreadable composer draft');
    }
    if (draft.sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY) continue;
    if (draft.text.trim().length === 0 && draft.attachments.length === 0 && !draft.browserComments?.length) continue;
    entries.push({ sessionKey: draft.sessionKey, updatedAt: draft.updatedAt });
  }
  return entries;
}

function pruneInPlace(state: PersistedDraftFile, nowMs: number): {
  dirty: boolean;
  evictedAttachments: ComposerDraftAttachment[];
} {
  let dirty = false;
  const evictedAttachments: ComposerDraftAttachment[] = [];
  const entries = Object.entries(state.drafts);
  const live: Array<[string, PersistedDraft]> = [];
  for (const [key, draft] of entries) {
    if (nowMs - draft.updatedAt > COMPOSER_DRAFT_TTL_MS) {
      evictedAttachments.push(...draft.attachments);
      dirty = true;
      continue;
    }
    live.push([key, draft]);
  }
  if (live.length > COMPOSER_DRAFT_MAX_ENTRIES) {
    live.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [, evicted] of live.slice(COMPOSER_DRAFT_MAX_ENTRIES)) {
      evictedAttachments.push(...evicted.attachments);
    }
    live.length = COMPOSER_DRAFT_MAX_ENTRIES;
    dirty = true;
  }
  if (dirty) {
    const nextDrafts: Record<string, PersistedDraft> = {};
    for (const [key, draft] of live) nextDrafts[key] = draft;
    state.drafts = nextDrafts;
  }

  const clearedEntries = Object.entries(state.clearedAt).filter(
    ([, ts]) => nowMs - ts <= COMPOSER_DRAFT_TTL_MS,
  );
  if (
    clearedEntries.length !== Object.keys(state.clearedAt).length ||
    clearedEntries.length > COMPOSER_DRAFT_TOMBSTONE_MAX_ENTRIES
  ) {
    clearedEntries.sort((a, b) => b[1] - a[1]);
    if (clearedEntries.length > COMPOSER_DRAFT_TOMBSTONE_MAX_ENTRIES) {
      clearedEntries.length = COMPOSER_DRAFT_TOMBSTONE_MAX_ENTRIES;
    }
    const nextCleared: Record<string, number> = {};
    const nextClearedRev: Record<string, number> = {};
    for (const [key, ts] of clearedEntries) {
      nextCleared[key] = ts;
      if (state.clearedRevision[key] !== undefined) {
        nextClearedRev[key] = state.clearedRevision[key];
      }
    }
    for (const key of Object.keys(state.clearedTextCursor)) {
      if (nextCleared[key] === undefined) delete state.clearedTextCursor[key];
    }
    for (const key of Object.keys(state.localClearRequestedAt)) {
      if (nextCleared[key] === undefined) delete state.localClearRequestedAt[key];
    }
    state.clearedAt = nextCleared;
    state.clearedRevision = nextClearedRev;
    dirty = true;
  }
  return { dirty, evictedAttachments };
}

function cloneAttachment(att: ComposerDraftAttachment): ComposerDraftAttachment {
  return {
    ...att,
    ...(att.annotationStrokes ? { annotationStrokes: structuredClone(att.annotationStrokes) } : {}),
    ...(att.annotationImageSize ? { annotationImageSize: { ...att.annotationImageSize } } : {}),
  };
}

function cloneRecord({ textCursor: _textCursor, ...record }: PersistedDraft): ComposerDraftRecord {
  return {
    ...record,
    ...(record.richDoc ? { richDoc: structuredClone(record.richDoc) } : {}),
    attachments: record.attachments.map(cloneAttachment),
    ...(record.browserComments?.length
      ? { browserComments: structuredClone(record.browserComments) }
      : {}),
  };
}

interface DraftScope {
  scope: string;
  profileRoot: string;
  filePath: string;
  directoryIdentity: string;
  beforePublish?: () => void;
  checkAdmission?: () => void;
}

function directoryIdentity(filePath: string): string {
  try {
    let existing = path.dirname(filePath);
    const missing: string[] = [];
    while (!fs.lstatSync(existing, { bigint: true, throwIfNoEntry: false })) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      missing.unshift(path.basename(existing));
      existing = parent;
    }
    let dir = fs.realpathSync.native(existing);
    const chain = [missing.join(path.sep), dir];
    while (true) {
      const stat = fs.statSync(dir, { bigint: true });
      if (!stat.isDirectory() || !stat.ino) break;
      chain.push(`${stat.dev}:${stat.ino}`);
      const parent = path.dirname(dir);
      if (parent === dir) return JSON.stringify(chain);
      dir = parent;
    }
  } catch {}
  throwIpcError('INTERNAL', 'Cannot identify composer drafts directory');
}

function isDirectoryMissing(identity: string): boolean {
  return (JSON.parse(identity) as string[])[0] !== '';
}

function assertOwnerPath(file: string, root: string): void {
  const relative = path.relative(root, file);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throwIpcError('PRECONDITION_FAILED', 'Draft path is outside the profile');
  }
  const resolution = resolveApprovedUserDataRoot(root);
  if (resolution.status === 'invalidated' || resolution.status === 'missing') {
    throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
  }
  const childSegments = relative.split(path.sep).slice(0, -1);
  let directory = resolution.status === 'approved' ? resolution.physicalPath : root;
  const segments = resolution.status === 'approved' ? childSegments : ['', ...childSegments];
  try {
    for (const segment of segments) {
      directory = path.join(directory, segment);
      const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (!stat) break;
      if (!stat.isDirectory()) throw Error();
    }
  } catch {
    throwIpcError('INTERNAL', 'Cannot identify composer drafts directory');
  }
}

function assertDirectoryCurrent(target: DraftScope): void {
  assertOwnerPath(target.filePath, target.profileRoot);
  if (directoryIdentity(target.filePath) !== target.directoryIdentity) {
    throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
  }
}

interface DraftRead {
  state: PersistedDraftFile;
  file: Pick<fs.BigIntStats, 'dev' | 'ino'> | null;
}

async function readDraftFile(target: DraftScope, nowMs: number) {
  const { filePath } = target;
  const parent = path.dirname(filePath);
  let raw: unknown;
  let file: NonNullable<DraftRead['file']>;
  try {
    let handle: fsPromises.FileHandle;
    try {
      handle = await fsPromises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      let names: string[];
      try {
        names = await fsPromises.readdir(parent);
      } catch (dirErr) {
        if ((dirErr as NodeJS.ErrnoException).code !== 'ENOENT') throw dirErr;
        if (fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false })) throw dirErr;
        return { state: emptyFile(), file: null, dirty: false, evictedAttachments: [] };
      }
      if (names.includes(path.basename(filePath))) throw err;
      return { state: emptyFile(), file: null, dirty: false, evictedAttachments: [] };
    }
    try {
      const opened = fs.fstatSync(handle.fd, { bigint: true });
      assertDirectoryCurrent(target);
      const entry = fs.lstatSync(filePath, { bigint: true });
      if (!entry.isFile() || opened.nlink !== 1n || !opened.ino || entry.ino !== opened.ino || entry.dev !== opened.dev) {
        throwIpcError('PRECONDITION_FAILED', 'Invalid composer drafts file');
      }
      file = opened;
      raw = JSON.parse(await fsPromises.readFile(handle, 'utf8'));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'PRECONDITION_FAILED') throw error;
    throwIpcError('INTERNAL', 'Cannot read composer drafts file');
  }
  return { ...normalizePersistedFile(raw, nowMs), file };
}

function hasSharedDraftContent(draft: PersistedDraft): boolean {
  return draft.text.trim().length > 0 || draft.attachments.length > 0;
}

function textClearedAt(state: PersistedDraftFile, sessionKey: string): number | undefined {
  return state.clearedTextCursor[sessionKey]?.updatedAt ?? state.clearedAt[sessionKey];
}

function draftTextClearedAt(
  state: PersistedDraftFile,
  sessionKey: string,
  draft: PersistedDraft | null,
): number | undefined {
  return (
    textClearedAt(state, sessionKey) ??
    (draft && draft.text.trim().length === 0 && draft.textCursor && draft.textCursor.revision > 0
      ? draft.textCursor.updatedAt
      : undefined)
  );
}

function projectList(
  state: PersistedDraftFile,
  mapRecord: (record: PersistedDraft) => ComposerDraftRecord = cloneRecord,
): ComposerDraftListResult {
  const clearedBySessionKey = { ...state.clearedAt };
  for (const key of Object.keys(state.clearedTextCursor)) {
    clearedBySessionKey[key] = textClearedAt(state, key)!;
  }
  return {
    drafts: Object.values(state.drafts).sort((a, b) => b.updatedAt - a.updatedAt).map(mapRecord),
    revision: Math.max(0, state.nextRevision - 1),
    clearedBySessionKey,
    ...(Object.keys(state.localClearRequestedAt).length
      ? { localClearRequestedAtBySessionKey: { ...state.localClearRequestedAt } }
      : {}),
  };
}

export function createComposerDraftStore(deps: ComposerDraftStoreDeps) {
  const now = deps.now ?? Date.now;
  let cached: (DraftScope & DraftRead) | null = null;
  let protectedDraftsCache: {
    scope: string;
    filePath: string;
    directoryIdentity: string;
    file: Pick<fs.BigIntStats, 'dev' | 'ino' | 'ctimeNs' | 'mtimeNs' | 'size'> | null;
    entries: readonly ProtectedDraftEntry[];
  } | null = null;
  let serialChain: Promise<unknown> = Promise.resolve();
  interface WriteCursor {
    revision: number;
    updatedAt: number;
    sourceKey: string;
    clientUpdatedAt?: number;
    cleared?: true;
  }

  const clearEpochByScopeSession = new Map<string, number>();
  const lastTextWriteByScopeSession = new Map<string, WriteCursor>();
  const lastBrowserCommentsWriteByScopeSession = new Map<string, WriteCursor>();
  const lastAnyWriteByScopeSession = new Map<string, WriteCursor>();

  function isMediaAvailable(url: string): boolean {
    if (!deps.assertMediaAvailable) return true;
    try {
      deps.assertMediaAvailable(url);
      return true;
    } catch {
      return false;
    }
  }

  function sanitizeBrowserCommentsMedia(
    comments: readonly ComposerDraftBrowserComment[],
  ): ComposerDraftBrowserComment[] {
    return comments.map((comment) => {
      const cloned = structuredClone(comment);
      if (cloned.screenshot.mediaUrl && !isMediaAvailable(cloned.screenshot.mediaUrl)) {
        delete cloned.screenshot.mediaUrl;
      }
      return cloned;
    });
  }

  function cloneRecordForRead(record: PersistedDraft): ComposerDraftRecord {
    const cloned = cloneRecord(record);
    if (cloned.browserComments?.length) {
      cloned.browserComments = sanitizeBrowserCommentsMedia(cloned.browserComments);
    }
    return cloned;
  }

  function clearEpochKey(scope: string, sessionKey: string): string {
    return `${scope}\u0000${sessionKey}`;
  }

  function bumpClearEpoch(
    scope: string,
    sessionKey: string,
    preserveBrowserComments = false,
  ): void {
    const key = clearEpochKey(scope, sessionKey);
    clearEpochByScopeSession.set(key, (clearEpochByScopeSession.get(key) ?? 0) + 1);
    lastTextWriteByScopeSession.delete(key);
    if (!preserveBrowserComments) {
      lastBrowserCommentsWriteByScopeSession.delete(key);
    }
    lastAnyWriteByScopeSession.delete(key);
  }

  function cursorFromRecord(record: ComposerDraftRecord): WriteCursor {
    return {
      revision: record.revision,
      updatedAt: record.updatedAt,
      sourceKey: record.sourceDeviceId ?? '__local__',
    };
  }

  function currentTextWriteCursor(
    scopeSessionKey: string,
    existing: PersistedDraft | null,
    cleared?: TextCursor,
  ): WriteCursor {
    const cachedCursor = lastTextWriteByScopeSession.get(scopeSessionKey);
    if (cachedCursor) return cachedCursor;
    if (existing && !existing.textCursor) return cursorFromRecord(existing);
    const cursor = existing?.textCursor ?? cleared;
    return cursor ? { ...cursor, sourceKey: cursor.sourceKey ?? '' } : { revision: 0, updatedAt: 0, sourceKey: '' };
  }

  function preserveTextWriteCursor(
    scopeSessionKey: string,
    existing: PersistedDraft | null,
    cleared?: TextCursor,
  ): TextCursor {
    const cursor = currentTextWriteCursor(scopeSessionKey, existing, cleared);
    lastTextWriteByScopeSession.set(scopeSessionKey, cursor);
    return cursor;
  }

  function preserveAnyWriteCursor(
    scopeSessionKey: string,
    existing: ComposerDraftRecord | null,
  ): void {
    if (lastAnyWriteByScopeSession.has(scopeSessionKey)) return;
    lastAnyWriteByScopeSession.set(
      scopeSessionKey,
      existing
        ? cursorFromRecord(existing)
        : { revision: 0, updatedAt: 0, sourceKey: '' },
    );
  }

  function recordWriteCursor(
    map: Map<string, WriteCursor>,
    scopeSessionKey: string,
    revision: number,
    updatedAt: number,
    sourceKey: string,
    clientUpdatedAt: number | undefined,
  ): WriteCursor {
    const prev = map.get(scopeSessionKey);
    const nextClientUpdatedAt =
      clientUpdatedAt === undefined
        ? undefined
        : prev?.sourceKey === sourceKey && prev.clientUpdatedAt !== undefined
          ? Math.max(prev.clientUpdatedAt, clientUpdatedAt)
          : clientUpdatedAt;
    const cursor = {
      revision,
      updatedAt,
      sourceKey,
      ...(nextClientUpdatedAt !== undefined ? { clientUpdatedAt: nextClientUpdatedAt } : {}),
    };
    map.set(scopeSessionKey, cursor);
    return cursor;
  }

  function isStaleAgainstCursor(
    cursor: WriteCursor,
    sourceKey: string,
    baseRevision: number | undefined,
    clientUpdatedAt: number | undefined,
    opUpdatedAt: number,
    rejectEqual = false,
  ): boolean {
    if (baseRevision === undefined || baseRevision >= cursor.revision) {
      return false;
    }
    if (
      cursor.sourceKey === sourceKey &&
      clientUpdatedAt !== undefined &&
      cursor.clientUpdatedAt !== undefined
    ) {
      return rejectEqual
        ? clientUpdatedAt <= cursor.clientUpdatedAt
        : clientUpdatedAt < cursor.clientUpdatedAt;
    }
    return rejectEqual
      ? opUpdatedAt <= cursor.updatedAt
      : opUpdatedAt < cursor.updatedAt;
  }

  async function cleanupSupersededMaterialized(
    attachment: ComposerDraftAttachment | undefined,
  ): Promise<void> {
    if (!attachment || attachment.stagedPathShared === true || !deps.cleanupMaterializedAttachment) return;
    try {
      await deps.cleanupMaterializedAttachment(attachment);
    } catch (err) {
      deps.log?.warn('failed to cleanup superseded materialized draft attachment', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function reclaimUnreferencedAttachments(
    target: DraftScope,
    state: PersistedDraftFile,
    candidates: readonly ComposerDraftAttachment[],
  ): Promise<void> {
    if (candidates.length === 0 || !deps.cleanupMaterializedAttachment || !isScopeCurrent(target)) {
      return;
    }
    const activeStagedPaths = new Set<string>();
    for (const draft of Object.values(state.drafts)) {
      for (const att of draft.attachments) {
        if (att.stagedPath) activeStagedPaths.add(att.stagedPath);
      }
    }
    const sharedStagedPaths = new Set<string>();
    for (const att of candidates) {
      if (att.stagedPath && att.stagedPathShared === true) {
        sharedStagedPaths.add(att.stagedPath);
      }
    }
    const seen = new Set<string>();
    for (const att of candidates) {
      if (!isScopeCurrent(target)) return;
      if (
        !att.stagedPath ||
        att.stagedPathShared === true ||
        sharedStagedPaths.has(att.stagedPath) ||
        activeStagedPaths.has(att.stagedPath) ||
        seen.has(att.stagedPath)
      ) {
        continue;
      }
      seen.add(att.stagedPath);
      await cleanupSupersededMaterialized(att);
    }
  }

  function currentScope(): DraftScope {
    if (deps.isBoundaryPending?.()) {
      throwIpcError('PRECONDITION_FAILED', 'Account boundary is changing');
    }
    return resolveDraftScope(deps.resolveOwnerScope());
  }

  function resolveDraftScope(scope: string): DraftScope {
    const filePath = deps.resolveFilePath();
    const profileRoot = path.resolve(deps.resolveProfileRoot());
    assertOwnerPath(filePath, profileRoot);
    return { scope, profileRoot, filePath, directoryIdentity: directoryIdentity(filePath) };
  }

  function isScopeCurrent(expected: DraftScope): boolean {
    try {
      assertScopeCurrent(expected);
      return true;
    } catch {
      return false;
    }
  }

  function assertBoundaryCurrent(target: DraftScope): void {
    target.checkAdmission?.();
    if (deps.isBoundaryPending?.() || deps.resolveOwnerScope() !== target.scope || deps.resolveFilePath() !== target.filePath) {
      throwIpcError('PRECONDITION_FAILED', 'Account boundary changed during draft operation');
    }
  }

  function assertScopeCurrent(target: DraftScope): void {
    assertBoundaryCurrent(target);
    assertDirectoryCurrent(target);
  }

  function adoptRead(target: DraftScope, read: DraftRead): PersistedDraftFile {
    assertScopeCurrent(target);
    let matches: boolean;
    try {
      if (read.file) {
        const current = fs.lstatSync(target.filePath, { bigint: true, throwIfNoEntry: false });
        matches = !!current?.isFile() && current.nlink === 1n && read.file.ino !== 0n && current.dev === read.file.dev && current.ino === read.file.ino;
      } else {
        matches = !fs.lstatSync(target.filePath, { bigint: true, throwIfNoEntry: false });
      }
    } catch {
      throwIpcError('INTERNAL', 'Cannot verify composer drafts file');
    }
    if (!matches) {
      if (read === cached) cached = null;
      throwIpcError('PRECONDITION_FAILED', 'Composer drafts file changed');
    }
    return read.state;
  }

  async function createDraftDirectory(target: DraftScope, read: DraftRead): Promise<void> {
    const [missing, ancestor, ...ancestorChain] = JSON.parse(target.directoryIdentity) as string[];
    let dir = ancestor;
    let chain = ancestorChain;
    for (const segment of missing.split(path.sep)) {
      const next = path.join(dir, segment);
      assertBoundaryCurrent(target);
      if (directoryIdentity(next) !== JSON.stringify(['', dir, ...chain])) {
        throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
      }
      const resolution = resolveApprovedUserDataRoot(target.profileRoot);
      if (resolution.status === 'invalidated' || resolution.status === 'missing') {
        throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
      }
      const root = resolution.status === 'approved' ? resolution.physicalPath : fs.realpathSync.native(target.profileRoot);
      const pinned = pinDirectory(root, dir);
      let stat: fs.BigIntStats;
      try {
        if (chain[0] !== `${pinned.stat.dev}:${pinned.stat.ino}`) throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
        const child = path.join(pinned.path, segment);
        try {
          await fsPromises.mkdir(child, { mode: 0o700 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory was created concurrently');
        }
        const created = fs.lstatSync(child, { bigint: true, throwIfNoEntry: false });
        if (!created) throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
        stat = created;
        if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077n) !== 0n)) {
          throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
        }
      } finally { pinned.close(); }
      dir = next;
      chain = [`${stat.dev}:${stat.ino}`, ...chain];
    }
    const identity = directoryIdentity(target.filePath);
    if (identity !== JSON.stringify(['', dir, ...chain])) {
      throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
    }
    target.directoryIdentity = identity;
    if (cached && read === cached) cached.directoryIdentity = identity;
    adoptRead(target, read);
  }

  async function atomicWriteJson(target: DraftScope, read: DraftRead): Promise<void> {
    try {
      await publishDraftFile(target, read);
    } catch (err) {
      if (read === cached) cached = null;
      throw err;
    }
  }

  async function publishDraftFile(target: DraftScope, read: DraftRead): Promise<void> {
    const state = adoptRead(target, read);
    if (isDirectoryMissing(target.directoryIdentity)) await createDraftDirectory(target, read);
    const pinned = pinDirectory(target.profileRoot, path.dirname(target.filePath));
    const destination = path.join(pinned.path, path.basename(target.filePath));
    const tmp = `${destination}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    function verifyTemp(opened: fs.BigIntStats): void {
      const entry = fs.lstatSync(tmp, { bigint: true });
      if (!entry.isFile() || entry.nlink !== 1n || !entry.ino || entry.ino !== opened.ino || entry.dev !== opened.dev) {
        throwIpcError('PRECONDITION_FAILED', 'Composer drafts temporary file changed');
      }
    }
    let created = false;
    try {
      if ((JSON.parse(target.directoryIdentity) as string[])[2] !== `${pinned.stat.dev}:${pinned.stat.ino}`) {
        throwIpcError('PRECONDITION_FAILED', 'Composer drafts directory changed');
      }
      adoptRead(target, read);
      const handle = await fsPromises.open(tmp, 'wx', 0o600);
      created = true;
      let file: fs.BigIntStats;
      try {
        adoptRead(target, read);
        file = fs.fstatSync(handle.fd, { bigint: true });
        verifyTemp(file);
        await handle.writeFile(JSON.stringify(state), 'utf8');
      } finally { await handle.close(); }
      verifyTemp(file);
      adoptRead(target, read);
      target.beforePublish?.();
      const publication = replacePinnedSibling(tmp, destination, file.ino, !!target.checkAdmission);
      if (publication) await publication;
      protectedDraftsCache = null;
      assertDirectoryCurrent(target);
      read.file = file;
    } catch (err) {
      protectedDraftsCache = null;
      if (created) await fsPromises.unlink(tmp).catch(() => undefined);
      throw err;
    } finally { pinned.close(); }
  }

  function cachedFor(target: DraftScope): (DraftScope & DraftRead) | null {
    if (!cached || cached.scope !== target.scope || cached.filePath !== target.filePath) return null;
    try {
      assertDirectoryCurrent(cached);
    } catch (err) {
      cached = null;
      throw err;
    }
    return cached;
  }

  async function loadLocked(target: DraftScope): Promise<DraftRead> {
    const current = cachedFor(target);
    if (current) {
      const entry = current;
      const state = adoptRead(target, entry);
      const pruned = pruneInPlace(state, now());
      if (pruned.dirty && isScopeCurrent(target)) {
        let persisted = true;
        await atomicWriteJson(target, entry).catch((err) => {
          persisted = false;
          deps.log?.warn('failed to persist pruned composer drafts', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
        if (persisted) {
          await reclaimUnreferencedAttachments(target, state, pruned.evictedAttachments);
        }
      }
      return entry;
    }
    const read = await readDraftFile(target, now());
    const state = adoptRead(target, read);
    const { scope, profileRoot, filePath, directoryIdentity } = target;
    const entry = { scope, profileRoot, filePath, directoryIdentity, state, file: read.file };
    cached = entry;
    const { dirty, evictedAttachments } = read;
    if (dirty) {
      let persisted = true;
      await atomicWriteJson(target, entry).catch((err) => {
        persisted = false;
        deps.log?.warn('failed to rewrite normalized composer drafts', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
      if (persisted) {
        await reclaimUnreferencedAttachments(target, state, evictedAttachments);
      }
    }
    return entry;
  }

  function runSerial<T>(fn: () => Promise<T>): Promise<T> {
    const next = serialChain.then(fn, fn);
    serialChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function writeSerial<T>(target: DraftScope, work: () => Promise<T>): Promise<T> {
    const lock = deps.withMediaLock;
    return runSerial(() => lock ? lock(beforePublish => {
      target.beforePublish = beforePublish;
      return work();
    }) : work());
  }

  async function get(rawSessionKey: unknown, readOnly = false): Promise<ComposerDraftGetResult> {
    if (!isValidComposerDraftSessionKey(rawSessionKey)) {
      throwIpcError('INVALID_PARAMS', 'invalid sessionKey');
    }
    const target = currentScope();
    const work = async () => {
      assertScopeCurrent(target);
      const read = readOnly ? await readDraftFile(target, now()) : await loadLocked(target);
      const state = adoptRead(target, read);
      const draft = state.drafts[rawSessionKey] ?? null;
      const clearedAt = draftTextClearedAt(state, rawSessionKey, draft);
      return {
        sessionKey: rawSessionKey,
        draft: draft ? cloneRecordForRead(draft) : null,
        revision: draft ? draft.revision : Math.max(0, state.nextRevision - 1),
        ...(clearedAt !== undefined ? { clearedAt } : {}),
      };
    };
    return readOnly ? work() : writeSerial(target, work);
  }

  async function list(): Promise<ComposerDraftListResult> {
    const target = currentScope();
    return writeSerial(target, async () => {
      assertScopeCurrent(target);
      const state = adoptRead(target, await loadLocked(target));
      return projectList(state, cloneRecordForRead);
    });
  }

  async function listSnapshot(): Promise<ComposerDraftListResult> {
    const target = currentScope();
    const state = adoptRead(target, await readDraftFile(target, now()));
    return projectList(state, cloneRecordForRead);
  }

  async function materializeIncomingAttachment(
    sessionKey: string,
    input: ComposerDraftAttachmentInput,
    context: ComposerDraftMutationContext,
    timestamp: number,
    assertCapturedScopeCurrent: () => void,
  ): Promise<ComposerDraftAttachment> {
    const sourceDeviceId = context.sourceDeviceId;
    if (input.remoteRef) {
      if (!isValidComposerDraftRemoteRef(input.remoteRef)) {
        throwIpcError('INVALID_PARAMS', 'invalid attachment remoteRef');
      }
      if (!deps.materializeAttachment) {
        throwIpcError(
          'UNSUPPORTED_CAPABILITY',
          'Draft remote attachment materialization is not supported on this host',
        );
      }
      const materialized = await deps.materializeAttachment({
        sessionKey,
        attachment: input,
        caller: context.caller,
        sourceDeviceId,
        assertScopeCurrent: assertCapturedScopeCurrent,
      });
      const mediaUrl = isValidComposerDraftBlobUrl(materialized.mediaUrl)
        ? materialized.mediaUrl
        : undefined;
      const stagedPath =
        typeof materialized.stagedPath === 'string' && materialized.stagedPath.trim().length > 0
          ? materialized.stagedPath.trim()
          : undefined;
      if (!mediaUrl && !stagedPath) {
        throwIpcError('INTERNAL', 'Failed to materialize draft attachment');
      }
      const annotationFields =
        input.category === 'image' && input.annotationStrokes?.length
          ? {
              annotationStrokes: structuredClone(input.annotationStrokes),
              ...(input.annotationImageSize ? { annotationImageSize: { ...input.annotationImageSize } } : {}),
            }
          : {};
      return {
        id: input.id,
        name: materialized.name ?? input.name,
        mimeType: materialized.mimeType ?? input.mimeType,
        size: materialized.size ?? input.size,
        ext: materialized.ext ?? input.ext,
        category: input.category,
        ...(mediaUrl ? { mediaUrl } : {}),
        ...(stagedPath ? { stagedPath } : {}),
        ...(materialized.originalName ?? input.originalName
          ? { originalName: materialized.originalName ?? input.originalName }
          : {}),
        ...annotationFields,
        addedAt: input.addedAt ?? timestamp,
        ...(sourceDeviceId ? { sourceDeviceId } : {}),
      };
    }

    if (context.caller === 'remote' && input.stagedPath) {
      throwIpcError('PERMISSION_DENIED', 'Remote callers cannot supply host stagedPath directly');
    }

    const mediaUrl = isValidComposerDraftBlobUrl(input.mediaUrl) ? input.mediaUrl : undefined;
    let stagedPath: string | undefined;
    if (input.stagedPath) {
      if (deps.isLocalStagedPathAllowed && !deps.isLocalStagedPathAllowed(input.stagedPath)) {
        throwIpcError('PERMISSION_DENIED', 'Invalid local stagedPath for draft attachment');
      }
      stagedPath = input.stagedPath;
    }
    if (!mediaUrl && !stagedPath) {
      throwIpcError('INVALID_PARAMS', 'Draft attachment requires valid mediaUrl, stagedPath, or remoteRef');
    }
    const annotationFields =
      input.category === 'image' && input.annotationStrokes?.length
        ? {
            annotationStrokes: structuredClone(input.annotationStrokes),
            ...(input.annotationImageSize ? { annotationImageSize: { ...input.annotationImageSize } } : {}),
          }
        : {};
    return {
      id: input.id,
      name: input.name,
      mimeType: input.mimeType,
      size: input.size,
      ext: input.ext,
      category: input.category,
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(stagedPath ? { stagedPath } : {}),
      ...(input.originalName ? { originalName: input.originalName } : {}),
      ...(input.cacheUrlShared ? { cacheUrlShared: true as const } : {}),
      ...(input.stagedPathShared ? { stagedPathShared: true as const } : {}),
      ...annotationFields,
      addedAt: input.addedAt ?? timestamp,
      ...(sourceDeviceId ? { sourceDeviceId } : {}),
    };
  }

  async function mutate(
    rawMutation: unknown,
    context: ComposerDraftMutationContext,
    checkAdmission?: () => void,
  ): Promise<ComposerDraftMutateResult> {
    const parsed = parseComposerDraftMutation(rawMutation);
    if (!parsed) {
      throwIpcError('INVALID_PARAMS', 'invalid composer draft mutation');
    }
    if (parsed.op === 'importLegacy' && context.caller !== 'local') {
      throwIpcError('PERMISSION_DENIED', 'importLegacy is only allowed locally');
    }
    if (parsed.op === 'setBrowserComments' && context.caller !== 'local') {
      throwIpcError('PERMISSION_DENIED', 'setBrowserComments is only allowed locally');
    }

    const target = currentScope();
    target.checkAdmission = checkAdmission;
    checkAdmission?.();
    const effectiveSourceDeviceId = parsed.sourceDeviceId ?? context.sourceDeviceId;
    const timestamp = now();
    const startClearEpoch =
      parsed.op === 'addAttachment'
        ? (clearEpochByScopeSession.get(clearEpochKey(target.scope, parsed.sessionKey)) ?? 0)
        : 0;

    let preMaterialized: ComposerDraftAttachment | undefined;
    if (parsed.op === 'addAttachment') {
      if (!cachedFor(target)) adoptRead(target, await readDraftFile(target, now()));
      preMaterialized = await materializeIncomingAttachment(
        parsed.sessionKey,
        parsed.attachment,
        { caller: context.caller, sourceDeviceId: effectiveSourceDeviceId },
        parsed.updatedAt ?? timestamp,
        () => assertScopeCurrent(target),
      );
      try {
        assertScopeCurrent(target);
      } catch (err) {
        if (parsed.op === 'addAttachment' && parsed.attachment.remoteRef) await cleanupSupersededMaterialized(preMaterialized);
        throw err;
      }
    }

    let emittedEvent: ComposerDraftChangedEvent | null = null;
    const result = await writeSerial(target, async (): Promise<ComposerDraftMutateResult> => {
      let read: DraftRead;
      let state: PersistedDraftFile;
      try {
        assertScopeCurrent(target);
        if (preMaterialized?.mediaUrl) deps.assertMediaAvailable?.(preMaterialized.mediaUrl);
        read = await loadLocked(target);
        state = adoptRead(target, read);
      } catch (err) {
        if (parsed.op === 'addAttachment' && parsed.attachment.remoteRef) await cleanupSupersededMaterialized(preMaterialized);
        throw err;
      }
      const currentNow = now();

      if (parsed.op === 'importLegacy') {
        let changed = false;
        for (const entry of parsed.entries) {
          if (currentNow - entry.updatedAt > COMPOSER_DRAFT_TTL_MS) continue;
          if (entry.text.trim().length === 0) continue;
          if (state.drafts[entry.sessionKey]) continue;
          const clearedTs = textClearedAt(state, entry.sessionKey);
          if (clearedTs !== undefined && clearedTs >= entry.updatedAt) continue;
          const revision = state.nextRevision++;
          state.drafts[entry.sessionKey] = {
            sessionKey: entry.sessionKey,
            text: entry.text,
            ...(entry.richDoc ? { richDoc: structuredClone(entry.richDoc), richDocText: entry.text } : {}),
            attachments: [],
            revision,
            updatedAt: entry.updatedAt,
            ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
          };
          if (state.clearedTextCursor[entry.sessionKey]) {
            delete state.clearedAt[entry.sessionKey];
            delete state.clearedTextCursor[entry.sessionKey];
            delete state.localClearRequestedAt[entry.sessionKey];
          }
          const scopeSessionKey = clearEpochKey(target.scope, entry.sessionKey);
          lastTextWriteByScopeSession.delete(scopeSessionKey);
          lastAnyWriteByScopeSession.delete(scopeSessionKey);
          changed = true;
        }
        if (changed) {
          const pruned = pruneInPlace(state, currentNow);
          await atomicWriteJson(target, read);
          await reclaimUnreferencedAttachments(target, state, pruned.evictedAttachments);
        }
        return {
          applied: changed,
          draft: null,
          revision: Math.max(0, state.nextRevision - 1),
        };
      }

      const sessionKey = parsed.sessionKey;
      const existing = state.drafts[sessionKey] ?? null;
      const existingHasSharedContent = existing !== null && hasSharedDraftContent(existing);
      const existingClearedAt = state.clearedAt[sessionKey];
      const existingTextClearedAt = textClearedAt(state, sessionKey);
      const existingClearedRevision = state.clearedRevision[sessionKey];
      const opUpdatedAt = parsed.updatedAt ?? currentNow;
      const sourceKey = effectiveSourceDeviceId ?? '__local__';
      const scopeSessionKey = clearEpochKey(target.scope, sessionKey);

      const storeNonTextEdit = (draft: PersistedDraft) => {
        state.drafts[sessionKey] = draft;
        const hasSharedContent = hasSharedDraftContent(draft);
        if (state.localClearRequestedAt[sessionKey] !== undefined) {
          if (existingTextClearedAt !== undefined) state.clearedAt[sessionKey] = existingTextClearedAt;
        } else if (hasSharedContent) {
          delete state.clearedAt[sessionKey];
        }
        delete state.clearedTextCursor[sessionKey];
        if (hasSharedContent) delete state.clearedRevision[sessionKey];
      };

      const removeLastNonTextContent = (draft: PersistedDraft) => {
        state.clearedTextCursor[sessionKey] = preserveTextWriteCursor(scopeSessionKey, draft);
        delete state.drafts[sessionKey];
        state.clearedAt[sessionKey] = Math.max(currentNow, (existingClearedAt ?? 0) + 1);
        delete state.clearedRevision[sessionKey];
      };

      const recordLocalClearRequest = () => {
        if (context.caller === 'local' && !effectiveSourceDeviceId && parsed.updatedAt !== undefined) {
          state.localClearRequestedAt[sessionKey] = parsed.updatedAt;
        } else {
          delete state.localClearRequestedAt[sessionKey];
        }
      };

      if (parsed.op === 'setText') {
        if (utf16ByteLength(parsed.text) > COMPOSER_DRAFT_MAX_TEXT_BYTES) {
          throwIpcError('INVALID_PARAMS', 'draft text exceeds size limit');
        }
        if (existingClearedRevision !== undefined) {
          const supersededByClear =
            parsed.baseRevision !== undefined
              ? parsed.baseRevision < existingClearedRevision
              : existingClearedAt !== undefined &&
                parsed.updatedAt !== undefined &&
                parsed.updatedAt <= existingClearedAt;
          if (supersededByClear) {
            return {
              applied: false,
              draft:
                context.caller === 'remote' && !existingHasSharedContent
                  ? null
                  : existing
                    ? cloneRecordForRead(existing)
                    : null,
              revision: existing?.revision ?? existingClearedRevision,
              ...(existingClearedAt !== undefined ? { clearedAt: existingClearedAt } : {}),
            };
          }
        }
        const clearedCursor = state.clearedTextCursor[sessionKey];
        const textCursor = existing || clearedCursor
          ? currentTextWriteCursor(scopeSessionKey, existing, clearedCursor)
          : undefined;
        const rejectEqualDeletion =
          (!existing || existing.text.trim().length === 0) &&
          parsed.text.trim().length > 0;
        if (
          textCursor &&
          isStaleAgainstCursor(
            textCursor,
            sourceKey,
            parsed.baseRevision,
            parsed.updatedAt,
            opUpdatedAt,
            rejectEqualDeletion,
          )
        ) {
          return {
            applied: false,
            draft:
              context.caller === 'remote' && !existingHasSharedContent
                ? null
                : existing
                  ? cloneRecordForRead(existing)
                  : null,
            revision: existing?.revision ?? Math.max(0, state.nextRevision - 1),
            ...(existingTextClearedAt !== undefined ? { clearedAt: existingTextClearedAt } : {}),
          };
        }
        if (!existingHasSharedContent && parsed.updatedAt !== undefined) {
          const lastTextWrite = textCursor ?? lastTextWriteByScopeSession.get(scopeSessionKey);
          if (
            lastTextWrite?.sourceKey === sourceKey &&
            lastTextWrite.clientUpdatedAt !== undefined &&
            parsed.updatedAt < lastTextWrite.clientUpdatedAt
          ) {
            return {
              applied: false,
              draft:
                context.caller === 'remote'
                  ? null
                  : existing
                    ? cloneRecordForRead(existing)
                    : null,
              revision: existing?.revision ?? Math.max(0, state.nextRevision - 1),
              ...(existingTextClearedAt !== undefined ? { clearedAt: existingTextClearedAt } : {}),
            };
          }
        }
        const trimmedEmpty = parsed.text.trim().length === 0;
        const attachments = existing ? existing.attachments : [];
        const browserComments = existing?.browserComments;
        if (trimmedEmpty && attachments.length === 0 && !browserComments?.length) {
          if (!existing) {
            return {
              applied: false,
              draft: null,
              revision: existingClearedRevision ?? Math.max(0, state.nextRevision - 1),
              ...(existingTextClearedAt !== undefined ? { clearedAt: existingTextClearedAt } : {}),
            };
          }
          const revision = state.nextRevision++;
          delete state.drafts[sessionKey];
          const deletionTimestamp = Math.max(currentNow, opUpdatedAt, (existingClearedAt ?? 0) + 1);
          state.clearedAt[sessionKey] = deletionTimestamp;
          delete state.clearedRevision[sessionKey];
          recordLocalClearRequest();
          state.clearedTextCursor[sessionKey] = recordWriteCursor(
            lastTextWriteByScopeSession,
            scopeSessionKey,
            revision,
            deletionTimestamp,
            sourceKey,
            parsed.updatedAt,
          );
          recordWriteCursor(
            lastAnyWriteByScopeSession,
            scopeSessionKey,
            revision,
            deletionTimestamp,
            sourceKey,
            parsed.updatedAt,
          );
          const pruned = pruneInPlace(state, currentNow);
          await atomicWriteJson(target, read);
          await reclaimUnreferencedAttachments(target, state, pruned.evictedAttachments);
          emittedEvent = {
            sessionKey,
            op: 'setText',
            draft: null,
            revision,
            updatedAt: deletionTimestamp,
            clearedAt: deletionTimestamp,
            ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
          };
          return {
            applied: true,
            draft: null,
            revision,
            clearedAt: deletionTimestamp,
          };
        }

        const sameText = existing !== null && existing.text === parsed.text;
        const incomingRichDoc = parsed.richDoc === undefined ? undefined : parsed.richDoc;
        let nextRichDoc = existing?.richDoc;
        let nextRichDocText = existing?.richDocText;
        if (incomingRichDoc !== undefined) {
          nextRichDoc = incomingRichDoc ? structuredClone(incomingRichDoc) : undefined;
          nextRichDocText = incomingRichDoc ? parsed.text : undefined;
        } else if (!sameText) {
          nextRichDoc = undefined;
          nextRichDocText = undefined;
        }

        const sameRichDoc =
          JSON.stringify(existing?.richDoc ?? null) === JSON.stringify(nextRichDoc ?? null);
        if (sameText && sameRichDoc) {
          return {
            applied: false,
            draft: cloneRecordForRead(existing),
            revision: existing.revision,
          };
        }

        const revision = state.nextRevision++;
        const nextRecord: PersistedDraft = {
          sessionKey,
          text: parsed.text,
          ...(nextRichDoc ? { richDoc: nextRichDoc, richDocText: nextRichDocText } : {}),
          attachments: attachments.map(cloneAttachment),
          ...(browserComments?.length ? { browserComments: structuredClone(browserComments) } : {}),
          revision,
          updatedAt: Math.max(currentNow, opUpdatedAt),
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        state.drafts[sessionKey] = nextRecord;
        delete state.clearedAt[sessionKey];
        delete state.clearedTextCursor[sessionKey];
        delete state.clearedRevision[sessionKey];
        delete state.localClearRequestedAt[sessionKey];
        nextRecord.textCursor = recordWriteCursor(
          lastTextWriteByScopeSession,
          scopeSessionKey,
          revision,
          nextRecord.updatedAt,
          sourceKey,
          parsed.updatedAt,
        );
        recordWriteCursor(
          lastAnyWriteByScopeSession,
          scopeSessionKey,
          revision,
          nextRecord.updatedAt,
          sourceKey,
          parsed.updatedAt,
        );
        const pruned = pruneInPlace(state, currentNow);
        await atomicWriteJson(target, read);
        await reclaimUnreferencedAttachments(target, state, pruned.evictedAttachments);
        const snapshot = cloneRecordForRead(nextRecord);
        emittedEvent = {
          sessionKey,
          op: 'setText',
          draft: snapshot,
          revision,
          updatedAt: nextRecord.updatedAt,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        return {
          applied: true,
          draft: snapshot,
          revision,
        };
      }

      if (parsed.op === 'addAttachment') {
        const attachment = preMaterialized!;
        const currentClearEpoch =
          clearEpochByScopeSession.get(clearEpochKey(target.scope, sessionKey)) ?? 0;
        const clearedWhileMaterializing = currentClearEpoch !== startClearEpoch;
        const supersededByTombstone =
          existingClearedRevision !== undefined &&
          (clearedWhileMaterializing ||
            (parsed.baseRevision !== undefined
              ? parsed.baseRevision < existingClearedRevision
              : existingClearedAt !== undefined &&
                parsed.updatedAt !== undefined &&
                parsed.updatedAt <= existingClearedAt));
        if (clearedWhileMaterializing || supersededByTombstone) {
          if (parsed.attachment.remoteRef) await cleanupSupersededMaterialized(attachment);
          return {
            applied: false,
            draft:
              context.caller === 'remote' && !existingHasSharedContent
                ? null
                : existing
                  ? cloneRecordForRead(existing)
                  : null,
            revision:
              existing?.revision ??
              existingClearedRevision ??
              Math.max(0, state.nextRevision - 1),
            ...(existingClearedAt !== undefined ? { clearedAt: existingClearedAt } : {}),
          };
        }
        const existingAttachments = existing ? existing.attachments : [];
        const existingIndex = existingAttachments.findIndex((item) => item.id === attachment.id);
        if (existingIndex < 0 && existingAttachments.length >= COMPOSER_DRAFT_MAX_ATTACHMENTS) {
          if (parsed.attachment.remoteRef) await cleanupSupersededMaterialized(attachment);
          throwIpcError('INVALID_PARAMS', 'draft attachment limit reached');
        }
        const replacedAttachments =
          existingIndex >= 0 ? [existingAttachments[existingIndex]] : [];
        const nextAttachments =
          existingIndex >= 0
            ? existingAttachments.map((item, idx) => (idx === existingIndex ? cloneAttachment(attachment) : cloneAttachment(item)))
            : [...existingAttachments.map(cloneAttachment), cloneAttachment(attachment)];
        const revision = state.nextRevision++;
        const nextUpdatedAt = Math.max(currentNow, opUpdatedAt, existing?.updatedAt ?? 0);
        const nextRecord: PersistedDraft = {
          sessionKey,
          textCursor: preserveTextWriteCursor(
            scopeSessionKey,
            existing,
            state.clearedTextCursor[sessionKey] ?? (existingClearedAt === undefined
              ? undefined
              : { revision: existingClearedRevision ?? revision, updatedAt: existingClearedAt }),
          ),
          text: existing?.text ?? '',
          ...(existing?.richDoc
            ? { richDoc: structuredClone(existing.richDoc), richDocText: existing.richDocText }
            : {}),
          attachments: nextAttachments,
          ...(existing?.browserComments?.length
            ? { browserComments: structuredClone(existing.browserComments) }
            : {}),
          revision,
          updatedAt: nextUpdatedAt,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        storeNonTextEdit(nextRecord);
        recordWriteCursor(
          lastAnyWriteByScopeSession,
          scopeSessionKey,
          revision,
          nextRecord.updatedAt,
          sourceKey,
          parsed.updatedAt,
        );
        const pruned = pruneInPlace(state, currentNow);
        await atomicWriteJson(target, read);
        await reclaimUnreferencedAttachments(target, state, [
          ...replacedAttachments,
          ...pruned.evictedAttachments,
        ]);
        const snapshot = cloneRecordForRead(nextRecord);
        emittedEvent = {
          sessionKey,
          op: 'addAttachment',
          draft: snapshot,
          revision,
          updatedAt: nextRecord.updatedAt,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        return {
          applied: true,
          draft: snapshot,
          revision,
          attachment: cloneAttachment(attachment),
        };
      }

      if (parsed.op === 'removeAttachment') {
        if (!existing) {
          return {
            applied: false,
            draft: null,
            revision: existingClearedRevision ?? Math.max(0, state.nextRevision - 1),
            ...(existingClearedAt !== undefined ? { clearedAt: existingClearedAt } : {}),
          };
        }
        const removedAttachments = existing.attachments.filter(
          (item) => item.id === parsed.attachmentId,
        );
        const nextAttachments = existing.attachments.filter((item) => item.id !== parsed.attachmentId);
        if (nextAttachments.length === existing.attachments.length) {
          return {
            applied: false,
            draft: cloneRecord(existing),
            revision: existing.revision,
          };
        }
        const revision = state.nextRevision++;
        if (existing.text.trim().length === 0 && nextAttachments.length === 0 && !existing.browserComments?.length) {
          removeLastNonTextContent(existing);
          recordWriteCursor(
            lastAnyWriteByScopeSession,
            scopeSessionKey,
            revision,
            state.clearedAt[sessionKey],
            sourceKey,
            parsed.updatedAt,
          );
          const pruned = pruneInPlace(state, currentNow);
          await atomicWriteJson(target, read);
          await reclaimUnreferencedAttachments(target, state, [
            ...removedAttachments,
            ...pruned.evictedAttachments,
          ]);
          emittedEvent = {
            sessionKey,
            op: 'removeAttachment',
            draft: null,
            revision,
            updatedAt: state.clearedAt[sessionKey],
            clearedAt: state.clearedAt[sessionKey],
            ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
          };
          return {
            applied: true,
            draft: null,
            revision,
            clearedAt: state.clearedAt[sessionKey],
          };
        }
        const nextRecord: PersistedDraft = {
          sessionKey,
          textCursor: preserveTextWriteCursor(scopeSessionKey, existing),
          text: existing.text,
          ...(existing.richDoc
            ? { richDoc: structuredClone(existing.richDoc), richDocText: existing.richDocText }
            : {}),
          attachments: nextAttachments.map(cloneAttachment),
          ...(existing.browserComments?.length
            ? { browserComments: structuredClone(existing.browserComments) }
            : {}),
          revision,
          updatedAt: Math.max(currentNow, opUpdatedAt),
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        state.drafts[sessionKey] = nextRecord;
        recordWriteCursor(
          lastAnyWriteByScopeSession,
          scopeSessionKey,
          revision,
          nextRecord.updatedAt,
          sourceKey,
          parsed.updatedAt,
        );
        const pruned = pruneInPlace(state, currentNow);
        await atomicWriteJson(target, read);
        await reclaimUnreferencedAttachments(target, state, [
          ...removedAttachments,
          ...pruned.evictedAttachments,
        ]);
        const snapshot = cloneRecordForRead(nextRecord);
        emittedEvent = {
          sessionKey,
          op: 'removeAttachment',
          draft: snapshot,
          revision,
          updatedAt: nextRecord.updatedAt,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        return {
          applied: true,
          draft: snapshot,
          revision,
        };
      }

      if (parsed.op === 'setBrowserComments') {
        const commentsCursor = lastBrowserCommentsWriteByScopeSession.get(scopeSessionKey);
        if (commentsCursor?.cleared) {
          const supersededByClear =
            parsed.baseRevision !== undefined
              ? parsed.baseRevision < commentsCursor.revision
              : parsed.updatedAt !== undefined && parsed.updatedAt <= commentsCursor.updatedAt;
          if (supersededByClear) {
            return {
              applied: false,
              draft: existing ? cloneRecordForRead(existing) : null,
              revision: existing?.revision ?? commentsCursor.revision,
              ...(!existing && existingClearedAt !== undefined ? { clearedAt: existingClearedAt } : {}),
            };
          }
        } else if (
          existing &&
          commentsCursor &&
          isStaleAgainstCursor(
            commentsCursor,
            sourceKey,
            parsed.baseRevision,
            parsed.updatedAt,
            opUpdatedAt,
          )
        ) {
          return {
            applied: false,
            draft: cloneRecordForRead(existing),
            revision: existing.revision,
          };
        }
        if (!existing && existingClearedRevision !== undefined) {
          const supersededByClear =
            parsed.baseRevision !== undefined
              ? parsed.baseRevision < existingClearedRevision
              : existingClearedAt !== undefined &&
                parsed.updatedAt !== undefined &&
                parsed.updatedAt <= existingClearedAt;
          if (supersededByClear) {
            return {
              applied: false,
              draft: null,
              revision: existingClearedRevision,
              ...(existingClearedAt !== undefined ? { clearedAt: existingClearedAt } : {}),
            };
          }
        }
        if (!existing && parsed.updatedAt !== undefined) {
          const lastCommentsWrite = lastBrowserCommentsWriteByScopeSession.get(scopeSessionKey);
          if (
            lastCommentsWrite?.sourceKey === sourceKey &&
            lastCommentsWrite.clientUpdatedAt !== undefined &&
            parsed.updatedAt < lastCommentsWrite.clientUpdatedAt
          ) {
            return {
              applied: false,
              draft: null,
              revision: Math.max(0, state.nextRevision - 1),
              ...(existingClearedAt !== undefined ? { clearedAt: existingClearedAt } : {}),
            };
          }
        }
        const nextComments = sanitizeBrowserCommentsMedia(parsed.browserComments);
        const existingAttachments = existing ? existing.attachments : [];
        const existingTextEmpty = !existing || existing.text.trim().length === 0;
        if (existingTextEmpty && existingAttachments.length === 0 && nextComments.length === 0) {
          if (!existing) {
            return {
              applied: false,
              draft: null,
              revision: existingClearedRevision ?? Math.max(0, state.nextRevision - 1),
              ...(existingClearedAt !== undefined ? { clearedAt: existingClearedAt } : {}),
            };
          }
          const revision = state.nextRevision++;
          removeLastNonTextContent(existing);
          recordWriteCursor(
            lastBrowserCommentsWriteByScopeSession,
            scopeSessionKey,
            revision,
            state.clearedAt[sessionKey],
            sourceKey,
            parsed.updatedAt,
          );
          recordWriteCursor(
            lastAnyWriteByScopeSession,
            scopeSessionKey,
            revision,
            state.clearedAt[sessionKey],
            sourceKey,
            parsed.updatedAt,
          );
          const pruned = pruneInPlace(state, currentNow);
          await atomicWriteJson(target, read);
          await reclaimUnreferencedAttachments(target, state, pruned.evictedAttachments);
          emittedEvent = {
            sessionKey,
            op: 'addAttachment',
            draft: null,
            revision,
            updatedAt: state.clearedAt[sessionKey],
            clearedAt: state.clearedAt[sessionKey],
            ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
          };
          return {
            applied: true,
            draft: null,
            revision,
            clearedAt: state.clearedAt[sessionKey],
          };
        }

        const existingComments = existing?.browserComments ?? [];
        if (existing && JSON.stringify(existingComments) === JSON.stringify(nextComments)) {
          return {
            applied: false,
            draft: cloneRecordForRead(existing),
            revision: existing.revision,
          };
        }

        const revision = state.nextRevision++;
        const nextUpdatedAt = Math.max(currentNow, opUpdatedAt, existing?.updatedAt ?? 0);
        const nextRecord: PersistedDraft = {
          sessionKey,
          textCursor: preserveTextWriteCursor(
            scopeSessionKey,
            existing,
            state.clearedTextCursor[sessionKey] ?? (existingClearedAt === undefined
              ? undefined
              : { revision: existingClearedRevision ?? revision, updatedAt: existingClearedAt }),
          ),
          text: existing?.text ?? '',
          ...(existing?.richDoc
            ? { richDoc: structuredClone(existing.richDoc), richDocText: existing.richDocText }
            : {}),
          attachments: existingAttachments.map(cloneAttachment),
          ...(nextComments.length > 0 ? { browserComments: nextComments } : {}),
          revision,
          updatedAt: nextUpdatedAt,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        preserveAnyWriteCursor(scopeSessionKey, existing);
        storeNonTextEdit(nextRecord);
        recordWriteCursor(
          lastBrowserCommentsWriteByScopeSession,
          scopeSessionKey,
          revision,
          nextRecord.updatedAt,
          sourceKey,
          parsed.updatedAt,
        );
        const pruned = pruneInPlace(state, currentNow);
        await atomicWriteJson(target, read);
        await reclaimUnreferencedAttachments(target, state, pruned.evictedAttachments);
        const snapshot = cloneRecordForRead(nextRecord);
        emittedEvent = {
          sessionKey,
          op: 'addAttachment',
          draft: snapshot,
          revision,
          updatedAt: nextRecord.updatedAt,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        return {
          applied: true,
          draft: snapshot,
          revision,
        };
      }

      const clearReason: ComposerDraftClearReason = parsed.reason ?? 'manual';
      const preserveBrowserComments =
        context.caller !== 'local' &&
        clearReason !== 'deleted' &&
        Boolean(existing?.browserComments?.length);
      if (clearReason !== 'deleted' && existing && (!preserveBrowserComments || existingHasSharedContent)) {
        const anyCursor =
          lastAnyWriteByScopeSession.get(scopeSessionKey) ?? cursorFromRecord(existing);
        if (
          isStaleAgainstCursor(
            anyCursor,
            sourceKey,
            parsed.baseRevision,
            parsed.updatedAt,
            opUpdatedAt,
          )
        ) {
          const textCleared =
            existing.text.trim().length === 0
              ? draftTextClearedAt(state, sessionKey, existing)
              : undefined;
          return {
            applied: false,
            draft: cloneRecordForRead(existing),
            revision: existing.revision,
            ...(textCleared !== undefined ? { clearedAt: textCleared } : {}),
          };
        }
      }
      const noSharedDraft = !existing || (preserveBrowserComments && !existingHasSharedContent);
      const existingEmptyClearedAt = noSharedDraft
        ? draftTextClearedAt(state, sessionKey, existing)
        : undefined;
      const existingEmptyRevision =
        existing?.revision ??
        existingClearedRevision ??
        Math.max(
          state.clearedTextCursor[sessionKey]?.revision ?? 0,
          lastAnyWriteByScopeSession.get(scopeSessionKey)?.revision ?? 0,
          Math.max(0, state.nextRevision - 1),
        );
      if (
        context.caller === 'remote' &&
        clearReason === 'manual' &&
        noSharedDraft &&
        existingEmptyClearedAt !== undefined &&
        parsed.baseRevision !== undefined &&
        parsed.baseRevision < existingEmptyRevision
      ) {
        return {
          applied: false,
          draft: null,
          revision: existingEmptyRevision,
          clearedAt: existingEmptyClearedAt,
        };
      }
      const removedAttachments =
        clearReason !== 'sent' && existing ? existing.attachments : [];
      const clearTimestamp = Math.max(currentNow, opUpdatedAt, (existingClearedAt ?? 0) + 1);
      const hadExisting = existing !== null;
      const revision = state.nextRevision++;
      recordLocalClearRequest();
      if (preserveBrowserComments && existing?.browserComments?.length) {
        const preservedRecord: PersistedDraft = {
          sessionKey,
          textCursor: { revision, updatedAt: clearTimestamp },
          text: '',
          attachments: [],
          browserComments: structuredClone(existing.browserComments),
          revision,
          updatedAt: clearTimestamp,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        state.drafts[sessionKey] = preservedRecord;
        state.clearedAt[sessionKey] = clearTimestamp;
        state.clearedRevision[sessionKey] = revision;
        delete state.clearedTextCursor[sessionKey];
        bumpClearEpoch(target.scope, sessionKey, true);
        const pruned = pruneInPlace(state, currentNow);
        await atomicWriteJson(target, read);
        await reclaimUnreferencedAttachments(target, state, [
          ...removedAttachments,
          ...pruned.evictedAttachments,
        ]);
        const snapshot = cloneRecordForRead(preservedRecord);
        emittedEvent = {
          sessionKey,
          op: 'clear',
          draft: snapshot,
          revision,
          updatedAt: clearTimestamp,
          clearedAt: clearTimestamp,
          ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
        };
        return {
          applied: existingHasSharedContent || clearReason !== 'manual',
          draft: null,
          revision,
          clearedAt: clearTimestamp,
        };
      }
      delete state.drafts[sessionKey];
      state.clearedAt[sessionKey] = clearTimestamp;
      state.clearedRevision[sessionKey] = revision;
      delete state.clearedTextCursor[sessionKey];
      bumpClearEpoch(target.scope, sessionKey);
      lastBrowserCommentsWriteByScopeSession.set(scopeSessionKey, {
        revision,
        updatedAt: clearTimestamp,
        sourceKey,
        ...(parsed.updatedAt !== undefined ? { clientUpdatedAt: parsed.updatedAt } : {}),
        cleared: true,
      });
      const pruned = pruneInPlace(state, currentNow);
      await atomicWriteJson(target, read);
      await reclaimUnreferencedAttachments(target, state, [
        ...removedAttachments,
        ...pruned.evictedAttachments,
      ]);
      emittedEvent = {
        sessionKey,
        op: 'clear',
        draft: null,
        revision,
        updatedAt: clearTimestamp,
        clearedAt: clearTimestamp,
        ...(effectiveSourceDeviceId ? { sourceDeviceId: effectiveSourceDeviceId } : {}),
      };
      return {
        applied: hadExisting || clearReason !== 'manual',
        draft: null,
        revision,
        clearedAt: clearTimestamp,
      };
    });

    assertDirectoryCurrent(target);
    if (emittedEvent && isScopeCurrent(target)) {
      deps.onChanged?.(emittedEvent, target.scope);
    }
    return result;
  }

  async function clearForLifecycle(
    sessionKey: string,
    reason: 'sent' | 'deleted',
    opts?: { baseRevision?: number; updatedAt?: number; sourceDeviceId?: string },
    checkAdmission?: () => void,
  ): Promise<ComposerDraftMutateResult | null> {
    if (!isValidComposerDraftSessionKey(sessionKey)) return null;
    return mutate(
      {
        op: 'clear',
        sessionKey,
        reason,
        ...(opts?.baseRevision !== undefined ? { baseRevision: opts.baseRevision } : {}),
        ...(opts?.updatedAt !== undefined ? { updatedAt: opts.updatedAt } : {}),
        ...(opts?.sourceDeviceId ? { sourceDeviceId: opts.sourceDeviceId } : {}),
      },
      { caller: 'local', sourceDeviceId: opts?.sourceDeviceId },
      checkAdmission,
    );
  }

  function resolveProtectionScope(): DraftScope | null {
    let scope: string;
    try {
      if (deps.isBoundaryPending?.() || deps.hasDataOwner?.() === false) return null;
      scope = deps.resolveOwnerScope();
    } catch {
      return null;
    }
    return resolveDraftScope(scope);
  }

  function getAllProtectedMediaUrlsSync({ requireOwner = false } = {}): string[] {
    const target = resolveProtectionScope();
    if (!target) {
      if (requireOwner) throwIpcError('PRECONDITION_FAILED', 'Draft media protection requires an active account');
      return [];
    }
    let descriptor: number;
    try {
      descriptor = fs.openSync(target.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        adoptRead(target, { state: emptyFile(), file: null });
        return [];
      }
      throw error;
    }
    let referenced: Set<string>;
    try {
      const file = fs.fstatSync(descriptor, { bigint: true });
      adoptRead(target, { state: emptyFile(), file });
      const raw = fs.readFileSync(descriptor, 'utf8');
      assertScopeCurrent(target);
      const current = fs.lstatSync(target.filePath, { bigint: true });
      if (!current.isFile() || current.nlink !== 1n || current.dev !== file.dev || current.ino !== file.ino ||
        current.ctimeNs !== file.ctimeNs || current.mtimeNs !== file.mtimeNs || current.size !== file.size) {
        throwIpcError('PRECONDITION_FAILED', 'Composer drafts file changed');
      }
      referenced = composerDraftMediaUrls(JSON.parse(raw));
    } finally { fs.closeSync(descriptor); }
    return [...referenced].filter(isValidComposerDraftBlobUrl);
  }

  function getProtectedDraftSessionKeysSync({ requireOwner = false } = {}): string[] {
    const target = resolveProtectionScope();
    if (!target) {
      if (requireOwner) throwIpcError('PRECONDITION_FAILED', 'Draft session protection requires an active account');
      return [];
    }
    const currentNow = now();
    const filterLive = (entries: readonly ProtectedDraftEntry[]) =>
      entries
        .filter((entry) => currentNow - entry.updatedAt <= COMPOSER_DRAFT_TTL_MS)
        .map((entry) => entry.sessionKey);

    if (
      protectedDraftsCache &&
      protectedDraftsCache.scope === target.scope &&
      protectedDraftsCache.filePath === target.filePath &&
      protectedDraftsCache.directoryIdentity === target.directoryIdentity
    ) {
      const currentStat = fs.lstatSync(target.filePath, { bigint: true, throwIfNoEntry: false });
      if (protectedDraftsCache.file === null && !currentStat) {
        return [];
      }
      if (
        protectedDraftsCache.file !== null &&
        currentStat &&
        currentStat.isFile() &&
        currentStat.nlink === 1n &&
        currentStat.dev === protectedDraftsCache.file.dev &&
        currentStat.ino === protectedDraftsCache.file.ino &&
        currentStat.ctimeNs === protectedDraftsCache.file.ctimeNs &&
        currentStat.mtimeNs === protectedDraftsCache.file.mtimeNs &&
        currentStat.size === protectedDraftsCache.file.size
      ) {
        return filterLive(protectedDraftsCache.entries);
      }
      protectedDraftsCache = null;
    }

    let descriptor: number;
    try {
      descriptor = fs.openSync(target.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        adoptRead(target, { state: emptyFile(), file: null });
        protectedDraftsCache = {
          scope: target.scope,
          filePath: target.filePath,
          directoryIdentity: target.directoryIdentity,
          file: null,
          entries: [],
        };
        return [];
      }
      protectedDraftsCache = null;
      throw error;
    }
    let entries: ProtectedDraftEntry[];
    let file: fs.BigIntStats;
    try {
      file = fs.fstatSync(descriptor, { bigint: true });
      adoptRead(target, { state: emptyFile(), file });
      const raw = fs.readFileSync(descriptor, 'utf8');
      assertScopeCurrent(target);
      const current = fs.lstatSync(target.filePath, { bigint: true });
      if (!current.isFile() || current.nlink !== 1n || current.dev !== file.dev || current.ino !== file.ino ||
        current.ctimeNs !== file.ctimeNs || current.mtimeNs !== file.mtimeNs || current.size !== file.size) {
        throwIpcError('PRECONDITION_FAILED', 'Composer drafts file changed');
      }
      entries = composerDraftProtectedEntries(JSON.parse(raw));
    } catch (error) {
      protectedDraftsCache = null;
      throw error;
    } finally { fs.closeSync(descriptor); }
    protectedDraftsCache = {
      scope: target.scope,
      filePath: target.filePath,
      directoryIdentity: target.directoryIdentity,
      file: {
        dev: file.dev,
        ino: file.ino,
        ctimeNs: file.ctimeNs,
        mtimeNs: file.mtimeNs,
        size: file.size,
      },
      entries,
    };
    return filterLive(entries);
  }

  function resetCache(): void {
    cached = null;
    protectedDraftsCache = null;
    clearEpochByScopeSession.clear();
    lastTextWriteByScopeSession.clear();
    lastBrowserCommentsWriteByScopeSession.clear();
    lastAnyWriteByScopeSession.clear();
  }

  return {
    get,
    list,
    listSnapshot,
    mutate,
    clearForLifecycle,
    getAllProtectedMediaUrlsSync,
    getProtectedDraftSessionKeysSync,
    resetCache,
  };
}

export type ComposerDraftStoreService = ReturnType<typeof createComposerDraftStore>;
