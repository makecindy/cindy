import { createHash } from 'node:crypto';
import { LEGACY_REVIEW_CONFIG_ID, isUntouchedBundledMemoryReview } from '../maker-ipc/botMemoryTidyMigration.js';
import type { LocalBotSkillFile } from '../maker-ipc/botSkillFiles.js';
import type { CompanionCloudState } from './state.js';
import { chatRejection, errorCode, type CompanionApi, type CompanionLog } from './types.js';
import { STORE_KEY_MAX_LENGTH, readCompanionRestoreSnapshot, readPreference, readPreferences, storedValueHash, type CompanionStore } from './store.js';

export const COMPANION_PROFILE_KEY = 'companion.profile.v1';
export const COMPANION_MEMORY_PREFIX = 'companion.memory.v1:';
export const COMPANION_SKILL_PREFIX = 'companion.skill.v1:';
export const COMPANION_SKILL_FILES_PREFIX = 'companion.skill-files.v1:';
export const COMPANION_TODO_PREFIX = 'companion.todo.v1:';
export const COMPANION_ROUTINE_PREFIX = 'companion.routine.v1:';
export const COMPANION_WORKBENCH_KEY = 'companion.workbench.v1';
export const COMPANION_CAPABILITIES_KEY = 'companion.capabilities.v1';
export const COMPANION_PROJECT_RULES_KEY = 'companion.project-rules.v1';
export const COMPANION_AUTOMATION_PREFIX = 'companion.automation.v1:';
export const COMPANION_PROJECT_CARRYOVER_KEY = 'companion.project-carryover.v1';
export const COMPANION_SESSION_CLEAR_KEY = 'companion.session-clear.v1';
const OWNED_PREFIXES = [COMPANION_PROFILE_KEY, COMPANION_MEMORY_PREFIX, COMPANION_SKILL_PREFIX, COMPANION_SKILL_FILES_PREFIX,
  COMPANION_TODO_PREFIX, COMPANION_ROUTINE_PREFIX, COMPANION_WORKBENCH_KEY, COMPANION_CAPABILITIES_KEY,
  COMPANION_PROJECT_RULES_KEY, COMPANION_AUTOMATION_PREFIX, COMPANION_PROJECT_CARRYOVER_KEY, COMPANION_SESSION_CLEAR_KEY];

export function parseCompanionSessionClear(value: unknown): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const clearedAtMs = (value as { clearedAtMs?: unknown }).clearedAtMs;
  return typeof clearedAtMs === 'number' && Number.isSafeInteger(clearedAtMs) && clearedAtMs > 0 && Number.isFinite(new Date(clearedAtMs).getTime())
    ? clearedAtMs
    : null;
}
const MAX_KEY_LENGTH = 160;
export const COMPANION_VALUE_MAX_BYTES = 60 * 1024;
export const COMPANION_VALUE_TOO_LARGE = 'COMPANION_VALUE_TOO_LARGE';
const STORE_REFUSALS = new Set(['MEDIA_STORAGE_UNAVAILABLE', 'VALUE_TOO_LARGE', 'COMPANION_STORE_QUOTA', 'UNSUPPORTED_TYPE']);

export interface CompanionPreferenceValue {
  key: string;
  value: unknown;
  unread?: boolean;
  customReview?: boolean;
  localFiles?: LocalBotSkillFile[];
}
export const COMPANION_READ_INCOMPLETE = 'COMPANION_READ_INCOMPLETE';

const PROFILE_FIELDS = ['name', 'description', 'soul', 'systemPrompt', 'user'] as const;
export type CompanionProfileSnapshot = Record<(typeof PROFILE_FIELDS)[number], string>;

export function isCompanionProfileSnapshot(value: unknown): value is CompanionProfileSnapshot {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && PROFILE_FIELDS.every(field => typeof (value as Record<string, unknown>)[field] === 'string');
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const TOMBSTONE_HASH = sha256('null');
export const valueHash = (value: unknown) => sha256(canonicalJson(value));
export const COMPANION_UPLOAD_WRITES_PER_CYCLE = 30;

export class CompanionLostHomeError extends Error {
  constructor() { super('NOT_HOME'); }
}

export function createCompanionUploader(deps: {
  api: CompanionApi;
  state: CompanionCloudState;
  readValues: (botId: string, actorId: string, assertCurrent: () => void) => Promise<CompanionPreferenceValue[]>;
  canUpload?: (botId: string, actorId: string) => boolean;
  settle?: () => Promise<void> | undefined;
  confirmHome?: (botId: string, actorId: string) => Promise<boolean>;
  onLostHome?: () => void;
  log?: CompanionLog;
  maxValueBytes?: number;
  store?: CompanionStore;
}) {
  const maxBytes = deps.maxValueBytes ?? COMPANION_VALUE_MAX_BYTES;
  const owned = (key: string) => OWNED_PREFIXES.some(prefix => key === prefix || (prefix.endsWith(':') && key.startsWith(prefix)));
  type Row = { key: string; value: unknown; revision: number };
  type UploadGuard = () => Promise<void>;
  const readRows = (actorId: string): Promise<Row[]> => readPreferences(deps.api, actorId);
  const refused = new Map<string, string>();
  const generations = new Map<string, number>();

  function requestFor(guard: UploadGuard): CompanionApi {
    return async <T>(route: string, method?: string, data?: unknown, actorId?: string): Promise<T> => {
      await guard();
      const result = await deps.api<T>(route, method, data, actorId);
      await guard();
      return result;
    };
  }

  async function write(actorId: string, key: string, value: unknown, json: string, expectedRevision: number, guard: UploadGuard) {
    await guard();
    const operationId = `cpref:${sha256(`${key}\n${expectedRevision}\n${json}`).slice(0, 48)}`;
    const result = await deps.api<{ revision?: number }>('/preferences', 'POST', { operationId, key, expectedRevision, value }, actorId);
    await guard();
    return typeof result?.revision === 'number' ? result.revision : expectedRevision + 1;
  }

  async function seed(botId: string, actorId: string, guard: UploadGuard) {
    await guard();
    const rows = await readRows(actorId);
    await guard();
    deps.state.update(botId, actorId, entry => {
      for (const row of rows) {
        if (!owned(row.key) || typeof row.revision !== 'number') continue;
        const known = entry.prefs[row.key];
        if (row.key === COMPANION_SESSION_CLEAR_KEY) {
          const serverClearedAt = parseCompanionSessionClear(row.value);
          const serverHash = valueHash(row.value);
          entry.prefs[row.key] = {
            hash: serverHash,
            revision: row.revision,
            ...(known?.local && known.hash === serverHash ? { local: true } : {}),
            ...(serverClearedAt !== null ? { clearedAtMs: serverClearedAt } : {}),
          };
        } else {
          entry.prefs[row.key] = known?.local
            ? { ...known, revision: row.revision }
            : { hash: valueHash(row.value), revision: row.revision };
        }
      }
      entry.prefsSeeded = true;
    });
  }

  type AcceptedPreference = { revision: number; hash: string; local: boolean; clearedAtMs?: number; wrote: boolean };

  async function resolveConflict(botId: string, actorId: string, key: string, value: unknown, json: string, hash: string, fallbackRevision: number, guard: UploadGuard): Promise<AcceptedPreference> {
    await guard();
    if (deps.confirmHome && !(await deps.confirmHome(botId, actorId))) {
      deps.onLostHome?.();
      throw new CompanionLostHomeError();
    }
    await guard();
    const server = (await readRows(actorId)).find(row => row.key === key);
    await guard();
    if (server) {
      const serverHash = valueHash(server.value);
      const serverClearedAt = key === COMPANION_SESSION_CLEAR_KEY ? parseCompanionSessionClear(server.value) : null;
      if (serverHash === hash) {
        return {
          revision: server.revision,
          hash,
          local: true,
          ...(serverClearedAt !== null ? { clearedAtMs: serverClearedAt } : {}),
          wrote: false,
        };
      }
      if (key === COMPANION_SESSION_CLEAR_KEY) {
        const localClearedAt = parseCompanionSessionClear(value);
        if (serverClearedAt !== null && (localClearedAt === null || serverClearedAt >= localClearedAt)) {
          return { revision: server.revision, hash: serverHash, local: false, clearedAtMs: serverClearedAt, wrote: false };
        }
      }
    }
    const revision = await write(actorId, key, value, json, server?.revision ?? fallbackRevision, guard);
    const localClearedAt = key === COMPANION_SESSION_CLEAR_KEY ? parseCompanionSessionClear(value) : null;
    return {
      revision,
      hash,
      local: true,
      ...(localClearedAt !== null ? { clearedAtMs: localClearedAt } : {}),
      wrote: true,
    };
  }

  async function writePreference(botId: string, actorId: string, key: string, value: unknown, json: string, hash: string, guard: UploadGuard): Promise<boolean> {
    const prior = deps.state.bot(botId)?.prefs[key];
    let expectedRevision = prior?.revision ?? 0;
    if (key === COMPANION_SESSION_CLEAR_KEY && prior && !prior.local && prior.clearedAtMs === undefined && prior.hash !== TOMBSTONE_HASH) {
      const server = await readPreference(requestFor(guard), actorId, key);
      if (server) {
        const serverClearedAt = parseCompanionSessionClear(server.value);
        const localClearedAt = parseCompanionSessionClear(value);
        if (serverClearedAt !== null && (localClearedAt === null || serverClearedAt >= localClearedAt)) {
          await guard();
          deps.state.update(botId, actorId, entry => {
            entry.prefs[key] = { hash: valueHash(server.value), revision: server.revision, clearedAtMs: serverClearedAt };
          });
          return false;
        }
        expectedRevision = server.revision;
      }
    }
    let accepted: AcceptedPreference;
    try {
      const revision = await write(actorId, key, value, json, expectedRevision, guard);
      const localClearedAt = key === COMPANION_SESSION_CLEAR_KEY ? parseCompanionSessionClear(value) : null;
      accepted = {
        revision,
        hash,
        local: true,
        ...(localClearedAt !== null ? { clearedAtMs: localClearedAt } : {}),
        wrote: true,
      };
    } catch (error) {
      await guard();
      const conflict = chatRejection(error, 409, 'REVISION_CONFLICT');
      if (!conflict || typeof conflict.revision !== 'number') throw error;
      accepted = await resolveConflict(botId, actorId, key, value, json, hash, conflict.revision, guard);
    }
    await guard();
    deps.state.update(botId, actorId, entry => {
      entry.prefs[key] = {
        hash: accepted.hash,
        revision: accepted.revision,
        ...(accepted.local ? { local: true } : {}),
        ...(accepted.clearedAtMs !== undefined ? { clearedAtMs: accepted.clearedAtMs } : {}),
      };
    });
    return accepted.wrote;
  }

  async function seedStore(botId: string, actorId: string, store: CompanionStore, guard: UploadGuard) {
    await guard();
    const server = await store.revisions(actorId);
    const superseded = new Set<string>();
    const kept = new Map<string, number>();
    const before = deps.state.bot(botId);
    for (const [key, row] of server) {
      const pref = before?.prefs[key];
      if (!owned(key) || row.hash === TOMBSTONE_HASH || before?.stored?.[key]?.local || !pref?.local) continue;
      let current = await store.entry(actorId, key) as { prefRevision?: number; blob?: unknown } | undefined;
      if (current?.blob) current = await store.valueOf(actorId, key);
      if (!current) continue;
      if (current.prefRevision === undefined) continue;
      if (pref.revision > current.prefRevision) superseded.add(key);
      else kept.set(key, current.prefRevision);
    }
    await guard();
    deps.state.update(botId, actorId, entry => {
      const stored = entry.stored ?? {};
      for (const [key, row] of server) {
        if (!owned(key)) continue;
        const known = stored[key];
        stored[key] = known?.local ? { ...known, revision: row.revision }
          : { hash: row.hash, revision: row.revision, ...(superseded.has(key) ? { local: true } : {}),
            ...(kept.has(key) ? { prefRevision: kept.get(key) } : {}) };
      }
      entry.stored = stored;
      entry.storeSeeded = true;
    });
  }

  async function resolveStoreConflict(botId: string, actorId: string, store: CompanionStore, key: string, value: unknown, hash: string, guard: UploadGuard) {
    await guard();
    if (deps.confirmHome && !(await deps.confirmHome(botId, actorId))) {
      deps.onLostHome?.();
      throw new CompanionLostHomeError();
    }
    await guard();
    const prefRevision = deps.state.bot(botId)?.prefs[key]?.revision ?? 0;
    const server = await store.entry(actorId, key);
    await guard();
    const same = !server.deleted && (server.blob ? server.hash === store.blobHash(value, prefRevision)
      : valueHash(server.value) === hash && ((server as { prefRevision?: number }).prefRevision ?? 0) >= prefRevision);
    if (same || (server.deleted && value === null)) return server.revision;
    const serverPrefRevision = (server as { prefRevision?: number }).prefRevision;
    if (value === null && !server.deleted && (server.blob || (serverPrefRevision !== undefined && serverPrefRevision >= prefRevision))) {
      deps.state.update(botId, actorId, entry => { entry.stored = { ...entry.stored, [key]: { hash: server.hash, revision: server.revision, ...(serverPrefRevision !== undefined ? { prefRevision: serverPrefRevision } : {}) } }; });
      return null;
    }
    const revision = await store.write(actorId, key, value, server.revision, prefRevision, requestFor(guard));
    await guard();
    return revision;
  }

  async function syncBot(botId: string, actorId: string, budget = Number.POSITIVE_INFINITY,
    options: { requireAll?: boolean; preferencesOnly?: boolean; validateValues?: (values: CompanionPreferenceValue[]) => void } = {}): Promise<number> {
    const generation = generations.get(botId) ?? 0;
    const assertCurrent = () => {
      if ((generations.get(botId) ?? 0) !== generation || deps.canUpload?.(botId, actorId) === false) {
        throw new Error('COMPANION_CHANGED');
      }
    };
    const guard: UploadGuard = async () => {
      const waiting = deps.settle?.();
      if (waiting) await waiting;
      assertCurrent();
    };
    await guard();
    const localValues = await deps.readValues(botId, actorId, assertCurrent);
    await guard();
    const entry = deps.state.bot(botId);
    const blocked = new Set(entry?.actorId === actorId ? entry.restoreBlockedKeys : undefined);
    const reviewKey = COMPANION_AUTOMATION_PREFIX + LEGACY_REVIEW_CONFIG_ID;
    const customReview = blocked.has(reviewKey) ? localValues.find(row => row.key === reviewKey && row.customReview) : undefined;
    const reason = entry?.automationRestoreIssues?.[reviewKey];
    const reviewSource = customReview && (reason === 'retired-review' || reason === 'configuration')
      ? await readCompanionRestoreSnapshot(deps.api, deps.store, actorId, reviewKey, options.requireAll === true) : undefined;
    await guard();
    let reviewPending = reviewSource !== undefined;
    const sourceConfig = (reviewSource?.source?.value as { config?: { id: string } } | null)?.config;
    const alreadyUploaded = customReview && reviewSource?.source
      && valueHash(reviewSource.source.value) === valueHash(customReview.value);
    if (alreadyUploaded || (sourceConfig && isUntouchedBundledMemoryReview(sourceConfig, null, { botId }))) {
      blocked.delete(reviewKey);
    }
    const read = localValues.filter(value => !blocked.has(value.key));
    const unread = read.filter(entry => entry.unread).map(entry => entry.key);
    if (unread.length && options.requireAll) throw new Error(COMPANION_READ_INCOMPLETE);
    const values = read.filter(entry => !entry.unread);
    options.validateValues?.(values);
    if (deps.state.bot(botId)?.actorId !== actorId || !deps.state.bot(botId)?.prefsSeeded) await seed(botId, actorId, guard);
    await guard();
    const desired = new Map<string, unknown>();
    for (const { key, value } of values) desired.set(key, value);
    if (options.requireAll) deps.store?.retryNow();
    let store = deps.store?.active() ? deps.store : undefined;
    const storeOnly = Object.entries(deps.state.bot(botId)?.stored ?? {}).find(([, entry]) => entry.local && entry.hash !== TOMBSTONE_HASH);
    if (options.requireAll && store && storeOnly) {
      try { await store.entry(actorId, storeOnly[0]); } catch (error) {
        if (store.active()) throw error;
        store = undefined;
      }
    }
    if (store && !deps.state.bot(botId)?.storeSeeded) {
      try { await seedStore(botId, actorId, store, guard); } catch (error) {
        if (store.active()) throw error;
        store = undefined;
      }
    }
    await guard();
    const known = deps.state.bot(botId);
    for (const [key, entry] of Object.entries(known?.prefs ?? {})) {
      if (key === COMPANION_SESSION_CLEAR_KEY || blocked.has(key) || unread.some(prefix => key.startsWith(prefix))) continue;
      if (!desired.has(key) && entry.local && entry.hash !== TOMBSTONE_HASH) desired.set(key, null);
    }
    for (const [key, entry] of Object.entries(known?.stored ?? {})) {
      if (key === COMPANION_SESSION_CLEAR_KEY || blocked.has(key) || unread.some(prefix => key.startsWith(prefix))) continue;
      if (!desired.has(key) && entry.local && (entry.hash !== TOMBSTONE_HASH || known?.prefs[key]?.hash !== TOMBSTONE_HASH)) desired.set(key, null);
    }
    let writes = 0;
    let skipped = 0;
    for (const [key, value] of desired) {
      await guard();
      const json = canonicalJson(value);
      const inPreferences = key.length <= MAX_KEY_LENGTH && Buffer.byteLength(json) <= maxBytes;
      const hash = sha256(json);
      const storeUsable = !!store?.active() && key.length <= STORE_KEY_MAX_LENGTH && refused.get(`${actorId}\n${key}`) !== hash;
      const inStore = storeUsable && (inPreferences || !options.preferencesOnly);
      if (!inPreferences && !inStore) {
        deps.log?.warn('Companion value too large to upload; skipped', { actorId, keyKind: key.split(':')[0], bytes: Buffer.byteLength(json) });
        skipped += 1;
        continue;
      }
      async function writeStoreValue(target: CompanionStore, raw: unknown, revision: number, prefRevision: number) {
        try {
          await guard();
          const accepted = await target.write(actorId, key, raw, revision, prefRevision, requestFor(guard));
          await guard();
          return accepted;
        } catch (error) {
          await guard();
          if (target.active() && !STORE_REFUSALS.has(errorCode(error))) throw error;
          if (!inPreferences) {
            if (target.active()) refused.set(`${actorId}\n${key}`, hash);
            deps.log?.warn('Companion value too large to upload; skipped', {
              actorId, keyKind: key.split(':')[0], bytes: Buffer.byteLength(json), code: errorCode(error),
            });
            skipped++;
          }
          return undefined;
        }
      }
      if (key === reviewKey && reviewSource) {
        const live = await readCompanionRestoreSnapshot(deps.api, deps.store, actorId, key, options.requireAll === true);
        await guard();
        if (live.prefRevision !== reviewSource.prefRevision || live.storeRevision !== reviewSource.storeRevision) continue;
        let saved = live.source;
        if (!alreadyUploaded) {
          if (writes >= budget) break;
          if (inPreferences) {
            await write(actorId, key, value, json, reviewSource.prefRevision, guard);
          } else {
            if (await writeStoreValue(store!, value, reviewSource.storeRevision, reviewSource.prefRevision) === undefined) continue;
          }
          writes++;
          saved = (await readCompanionRestoreSnapshot(deps.api, deps.store, actorId, key, options.requireAll === true)).source;
        }
        await guard();
        if (saved && valueHash(saved.value) === hash) {
          deps.state.update(botId, actorId, state => {
            if (saved.fromStore) {
              state.stored = { ...state.stored, [key]: { local: true, revision: saved.revision,
                prefRevision: saved.prefRevision, hash: storedValueHash(value, saved.prefRevision ?? 0) } };
              delete state.prefs[key];
            } else {
              state.prefs[key] = { local: true, revision: saved.revision, hash };
              delete state.stored?.[key];
            }
            state.restoreBlockedKeys = state.restoreBlockedKeys?.filter(blockedKey => blockedKey !== key);
            delete state.automationRestoreIssues?.[key];
          });
          reviewPending = false;
        }
        continue;
      }
      if (inPreferences) {
        const prior = deps.state.bot(botId)?.prefs[key];
        const storedHere = deps.state.bot(botId)?.stored?.[key];
        const storeDeletionPending = value === null && !!storedHere?.local;
        const storeCopyAhead = !!prior && !!storedHere?.local && storedHere.hash !== TOMBSTONE_HASH
          && storedHere.prefRevision !== undefined && prior.revision <= storedHere.prefRevision;
        const localClearedAt = key === COMPANION_SESSION_CLEAR_KEY ? parseCompanionSessionClear(value) : null;
        const clearCoveredByServer = key === COMPANION_SESSION_CLEAR_KEY
          && localClearedAt !== null && prior?.clearedAtMs !== undefined && prior.clearedAtMs >= localClearedAt;
        if (clearCoveredByServer || (prior ? prior.hash === hash && !storeCopyAhead : value === null && !storeDeletionPending)) {
          if (prior && !prior.local && value !== null && (!clearCoveredByServer || prior.hash === hash)) {
            deps.state.update(botId, actorId, entry => { entry.prefs[key] = { ...prior, local: true }; });
          }
        } else {
          if (writes >= budget) break;
          if (await writePreference(botId, actorId, key, value, json, hash, guard)) writes += 1;
        }
      }
      await guard();
      if (!inStore || !store?.active()) continue;
      const priorStored = deps.state.bot(botId)?.stored?.[key];
      const prefHere = deps.state.bot(botId)?.prefs[key];
      let prefRevision = prefHere?.local ? prefHere.revision : priorStored?.prefRevision ?? prefHere?.revision ?? 0;
      const storeValue = inPreferences ? null : value;
      let storeHash = inPreferences ? TOMBSTONE_HASH : storedValueHash(value, prefRevision);
      if (priorStored ? priorStored.hash === storeHash || (storeValue === null && !priorStored.local) : storeValue === null) {
        if (priorStored && !priorStored.local && storeValue !== null) deps.state.update(botId, actorId, entry => { entry.stored = { ...entry.stored, [key]: { ...priorStored, local: true } }; });
        continue;
      }
      if (writes >= budget) break;
      if (storeValue !== null) {
        const current = await readPreference(deps.api, actorId, key);
        await guard();
        if (current && current.revision > prefRevision) {
          prefRevision = current.revision;
          storeHash = storedValueHash(value, prefRevision);
          deps.state.update(botId, actorId, entry => {
            const known = entry.prefs[key];
            entry.prefs[key] = known ? { ...known, revision: current.revision } : { hash: valueHash(current.value), revision: current.revision };
          });
        }
      }
      let revision: number;
      try {
        const accepted = await writeStoreValue(store, storeValue, priorStored?.revision ?? 0, prefRevision);
        if (accepted === undefined) continue;
        writes++;
        revision = accepted;
      } catch (error) {
        await guard();
        const conflict = chatRejection(error, 409, 'REVISION_CONFLICT');
        if (!conflict) throw error;
        const resolved = await resolveStoreConflict(botId, actorId, store, key, storeValue, inPreferences ? TOMBSTONE_HASH : hash, guard);
        writes++;
        if (resolved === null) continue;
        revision = resolved;
      }
      await guard();
      deps.state.update(botId, actorId, entry => { entry.stored = { ...entry.stored, [key]: { hash: storeHash, revision, local: true, ...(storeValue !== null ? { prefRevision } : {}) } }; });
    }
    if (options.requireAll && options.preferencesOnly && store?.active()) {
      for (const [key, entry] of Object.entries(deps.state.bot(botId)?.stored ?? {})) {
        const overtaken = entry.prefRevision !== undefined && (deps.state.bot(botId)?.prefs[key]?.revision ?? 0) > entry.prefRevision;
        if (!entry.local && !overtaken && entry.hash !== TOMBSTONE_HASH && owned(key) && !unread.some(prefix => key.startsWith(prefix))) skipped += 1;
      }
    }
    if (skipped > 0 && options.requireAll) throw new Error(COMPANION_VALUE_TOO_LARGE);
    if (reviewPending && options.requireAll) throw new Error('COMPANION_STILL_CHANGING');
    return writes;
  }

  return {
    invalidate(botId: string) { generations.set(botId, (generations.get(botId) ?? 0) + 1); },
    syncBot,
    async syncAll(bots: Array<{ botId: string; actorId: string }>, limit = COMPANION_UPLOAD_WRITES_PER_CYCLE): Promise<boolean> {
      let remaining = limit;
      for (const { botId, actorId } of bots) {
        if (remaining <= 0) return true;
        try { remaining -= await syncBot(botId, actorId, remaining); }
        catch (error) { deps.log?.warn('Companion upload will retry', { actorId, code: errorCode(error) }); }
      }
      return remaining <= 0;
    },
  };
}
