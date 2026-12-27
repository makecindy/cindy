import { createHash } from 'node:crypto';
import { COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION } from '@cindy/device-link';
import { inferBotTemplatePresetId } from '../../shared/botTemplatePreset.js';
import type { CompanionCloudActionResult } from '../../shared/companionCloud.js';
import type { CompanionHistoryAttachment, CompanionMaterializeHost, CompanionWriteFence } from './materialize.js';
import type { CompanionMediaUpload, CompanionMirrorAttachment } from './mirror.js';
import { readAllRoomMessages, readRoomPage } from './room.js';
import { companionSkillFileFetch, parseCompanionSkillFiles } from './skillFiles.js';
import { isTransientAttachmentFailure, type CompanionApi, type CompanionLog } from './types.js';
import { readCompanionRows, readCompanionValue, type CompanionStore } from './store.js';
import {
  COMPANION_AUTOMATION_PREFIX, COMPANION_MEMORY_PREFIX, COMPANION_PROFILE_KEY, COMPANION_PROJECT_RULES_KEY, COMPANION_ROUTINE_PREFIX,
  COMPANION_SESSION_CLEAR_KEY, COMPANION_SKILL_FILES_PREFIX, COMPANION_SKILL_PREFIX, COMPANION_WORKBENCH_KEY,
  parseCompanionSessionClear,
} from './uploader.js';

const OWN_MEMORY_REVIEW_ID = 'teammate-memory-review';

export interface CompanionMergeActor {
  id: string; externalId: string; name: string; homeDeviceId?: string | null;
  label?: string;
}

export interface CompanionMergeSummary {
  merged: number;
  messages: number;
  memories: number;
  skills: number;
  renamed: string[];
}

type SourceSyncResult = Extract<CompanionCloudActionResult, { ok: false }>
  | { ok: true; sync: 'local' | 'flushed' | 'cloud-snapshot' };

export async function flushCompanionMergeSource(input: {
  homeDeviceId?: string | null;
  selfDeviceId?: string;
  flushLocal(): Promise<CompanionCloudActionResult>;
  remote?: {
    version(deviceId: string): Promise<number>;
    flush(deviceId: string): Promise<CompanionCloudActionResult>;
    failure(error: unknown): CompanionCloudActionResult;
  };
  assertCurrent?(): void;
}): Promise<SourceSyncResult> {
  const { homeDeviceId: home, remote } = input;
  if (!home) return { ok: true, sync: 'cloud-snapshot' };
  if (home === input.selfDeviceId) {
    const result = await input.flushLocal();
    return result.ok ? { ok: true, sync: 'local' } : result;
  }
  if (!remote) return { ok: true, sync: 'cloud-snapshot' };
  const version = await remote.version(home).catch(() => 0);
  input.assertCurrent?.();
  if (version < COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION) return { ok: true, sync: 'cloud-snapshot' };
  try {
    const result = await remote.flush(home);
    return result.ok ? { ok: true, sync: 'flushed' } : result;
  } catch (error) {
    const result = remote.failure(error);
    return result.ok ? { ok: false, code: 'FAILED' } : result;
  }
}

type PrefRow = { key: string; value: unknown; revision: number };

export function isCindyCompanion(externalId: string, profile: unknown): boolean {
  if (externalId === 'cindy-default') return true;
  const value = profile && typeof profile === 'object' ? profile as { templateId?: unknown; soul?: unknown } : {};
  if (value.templateId === 'cindy') return true;
  return typeof value.soul === 'string' && inferBotTemplatePresetId(value.soul) === 'cindy';
}

const BATCH = 50;
const BATCH_BYTES = 200_000;
const text = (value: unknown) => typeof value === 'string' ? value : undefined;
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export function renamedEntry(name: string, suffix: string, attempt = 1): string {
  const dot = name.lastIndexOf('.');
  const safe = (suffix.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'merged')
    + (attempt > 1 ? `-${attempt}` : '');
  return dot > 0 ? `${name.slice(0, dot)}-${safe}${name.slice(dot)}` : `${name}-${safe}`;
}

const RENAME_ATTEMPTS = 50;

async function mergeTarget(name: string, suffix: string, content: string, read: (name: string) => Promise<string | null>): Promise<string | null> {
  const slot = await mergeSlot(name, suffix, content, read);
  return slot.present ? null : slot.name;
}

async function mergeSlot(name: string, suffix: string, content: string, read: (name: string) => Promise<string | null>): Promise<{ name: string; present: boolean }> {
  const current = await read(name);
  if (current === null) return { name, present: false };
  if (current === content) return { name, present: true };
  for (let attempt = 1; attempt <= RENAME_ATTEMPTS; attempt += 1) {
    const target = renamedEntry(name, suffix, attempt);
    const existing = await read(target);
    if (existing === content) return { name: target, present: true };
    if (existing === null) return { name: target, present: false };
  }
  throw new Error('MERGE_NAME_EXHAUSTED');
}

function mergedEntryHash(keepBotId: string, sourceActorId: string, id: string): string {
  return createHash('sha256').update(`${keepBotId}\n${sourceActorId}\n${id}`).digest('hex').slice(0, 40);
}
export function mergedRoutineId(keepBotId: string, sourceActorId: string, routineId: string): string {
  return `m${mergedEntryHash(keepBotId, sourceActorId, routineId)}`;
}
export function mergedAutomationId(keepBotId: string, sourceActorId: string, configId: string): string {
  return `merged-${mergedEntryHash(keepBotId, sourceActorId, configId)}`;
}

export async function mergeCompanionsInto(input: {
  api: CompanionApi;
  store?: CompanionStore;
  host: Pick<CompanionMaterializeHost, 'readMemory' | 'restoreMemory' | 'readSkill' | 'saveSkill' | 'readSkillFiles' | 'applySkillFiles' | 'applyRoutines' | 'applyWorkbench' | 'applyAutomations' | 'mergeProjectRules'>;
  keep: CompanionMergeActor;
  from: CompanionMergeActor[];
  humanActorId: string;
  roomOf: (actor: CompanionMergeActor) => Promise<string>;
  media?: { upload: CompanionMediaUpload; download: (roomId: string, mediaId: string) => Promise<CompanionHistoryAttachment> };
  importHistory: () => Promise<void>;
  beforeRetire?: (summary: Readonly<CompanionMergeSummary>) => Promise<void>;
  retireSource?: (source: CompanionMergeActor) => Promise<void>;
  fence: CompanionWriteFence;
  log?: CompanionLog;
}): Promise<CompanionMergeSummary> {
  const { api, host, keep, fence } = input;
  const summary: CompanionMergeSummary = { merged: 0, messages: 0, memories: 0, skills: 0, renamed: [] };
  const keepRoom = await input.roomOf(keep);
  const seen = new Map<string, string>();
  for (const source of input.from) {
    fence.assertCurrent();
    seen.set(source.id, await cloudMark(api, source, input.roomOf, input.store));
    const prefs = (await readCompanionRows(api, input.store, source.id)).filter(row => row.value !== null);
    const sourceClearedAt = parseCompanionSessionClear(
      prefs.find(row => row.key === COMPANION_SESSION_CLEAR_KEY)?.value,
    );
    const suffix = source.label || (source.name && source.name !== keep.name ? source.name : source.externalId.slice(-8));

    for (const row of prefs.filter(candidate => candidate.key.startsWith(COMPANION_MEMORY_PREFIX))) {
      const filename = row.key.slice(COMPANION_MEMORY_PREFIX.length);
      const content = text(record(row.value)?.content);
      if (content === undefined) continue;
      const target = await mergeTarget(filename, suffix, content, name => host.readMemory(keep.externalId, name));
      if (target === null) continue;
      if (target !== filename) summary.renamed.push(target);
      fence.assertCurrent();
      await host.restoreMemory(keep.externalId, target, content, fence);
      summary.memories += 1;
    }

    for (const row of prefs.filter(candidate => candidate.key.startsWith(COMPANION_SKILL_PREFIX))) {
      const slug = row.key.slice(COMPANION_SKILL_PREFIX.length);
      const content = text(record(row.value)?.content);
      if (content === undefined) continue;
      const list = parseCompanionSkillFiles(prefs.find(candidate => candidate.key === `${COMPANION_SKILL_FILES_PREFIX}${slug}`)?.value);
      const slot = await mergeSlot(slug, suffix, content, async name => {
        const current = await host.readSkill(keep.externalId, name);
        if (current !== content || !list || !host.readSkillFiles) return current;
        const local = await host.readSkillFiles(keep.externalId, name);
        const clash = list.files.some(file => local.some(other => (other.path === file.path && (other.sha256 !== file.sha256 || !other.executable !== !file.executable))
          || other.path.startsWith(`${file.path}/`) || file.path.startsWith(`${other.path}/`)));
        return clash ? `${current}\0different files` : current;
      });
      if (!slot.present) {
        if (slot.name !== slug) summary.renamed.push(slot.name);
        fence.assertCurrent();
        await host.saveSkill(keep.externalId, slot.name, content, record(row.value)?.enabled !== false, fence);
        summary.skills += 1;
      }
      if (list && host.applySkillFiles && input.media) {
        const fetch = companionSkillFileFetch(await input.roomOf(source), list.files, input.media.download, input.log);
        const missing = await host.applySkillFiles(keep.externalId, slot.name, list.files, fetch, { removeOthers: false }, fence);
        if (missing.length) input.log?.warn('Companion skill files not merged', { count: missing.length });
      }
    }

    const routines = prefs.filter(row => row.key.startsWith(COMPANION_ROUTINE_PREFIX)).map(row => row.value).flatMap(value => {
      const routine = record(value);
      return routine && typeof routine.id === 'string' ? [{ ...routine, id: mergedRoutineId(keep.externalId, source.id, routine.id) }] : [];
    });
    if (routines.length && host.applyRoutines) await host.applyRoutines(keep.externalId, routines, [], fence);
    const automations = prefs.filter(row => row.key.startsWith(COMPANION_AUTOMATION_PREFIX)).flatMap(row => {
      const value = record(row.value);
      const config = record(value?.config);
      const id = row.key.slice(COMPANION_AUTOMATION_PREFIX.length);
      if (!value || !config || config.id !== id || id === OWN_MEMORY_REVIEW_ID) return [];
      const mergedId = mergedAutomationId(keep.externalId, source.id, id);
      return [{ id: mergedId, value: { ...value, config: { ...config, id: mergedId } } }];
    });
    const rules = text(record(prefs.find(row => row.key === COMPANION_PROJECT_RULES_KEY)?.value)?.content);
    if ((automations.length && !host.applyAutomations) || (rules?.trim() && !host.mergeProjectRules)) {
      throw new Error('COMPANION_MERGE_UNSUPPORTED');
    }
    if (automations.length) await host.applyAutomations!(keep.externalId, automations, fence);
    if (rules?.trim()) await host.mergeProjectRules!(keep.externalId, suffix, rules, fence);
    const workbench = prefs.find(row => row.key === COMPANION_WORKBENCH_KEY);
    if (workbench && host.applyWorkbench) await host.applyWorkbench(keep.externalId, workbench.value, fence);

    summary.messages += await mergeConversation({ ...input, source, keepRoom, clearedAt: sourceClearedAt });
  }
  await input.importHistory();
  await input.beforeRetire?.(summary);
  for (const source of input.from) {
    fence.assertCurrent();
    if (await cloudMark(api, source, input.roomOf, input.store) !== seen.get(source.id)) throw new Error('COMPANION_STILL_CHANGING');
  }
  for (const source of input.from) {
    fence.assertCurrent();
    if (input.retireSource) await input.retireSource(source);
    else await api(`/actors/${source.id}`, 'PATCH', { disabled: true });
    summary.merged += 1;
  }
  return summary;
}

async function mergeConversation(input: {
  api: CompanionApi;
  keep: CompanionMergeActor;
  source: CompanionMergeActor;
  keepRoom: string;
  clearedAt: number | null;
  humanActorId: string;
  roomOf: (actor: CompanionMergeActor) => Promise<string>;
  media?: { upload: CompanionMediaUpload; download: (roomId: string, mediaId: string) => Promise<CompanionHistoryAttachment> };
  fence: CompanionWriteFence;
  log?: CompanionLog;
}): Promise<number> {
  const sourceRoom = await input.roomOf(input.source);
  const messages = await readAllRoomMessages(input.api, sourceRoom, input.source.id, { complete: true });
  const prepared: Array<{ sourceId: string; authorId: string; createdAt: string; content: Array<Record<string, unknown>> }> = [];
  for (const message of messages) {
    if (input.clearedAt !== null && message.createdAt <= input.clearedAt) continue;
    const authorId = message.role === 'assistant' ? input.keep.id : input.humanActorId;
    const sourceId = `merge:${input.source.id}:${message.id}`;
    const media: Array<{ type: string; mediaId?: string; caption?: string }> = [];
    const missing: string[] = [];
    for (const file of message.attachments ?? []) {
      try {
        if (!input.media) throw new Error('MEDIA_UNAVAILABLE');
        const local = await input.media.download(sourceRoom, file.mediaId);
        const attachment: CompanionMirrorAttachment = { id: file.mediaId, name: local.name, category: local.url ? 'image' : 'file',
          mimeType: local.mimeType, size: local.size, url: local.url, path: local.path };
        media.push(...await input.media.upload(input.keepRoom, sourceId, [attachment], authorId));
      } catch (error) {
        if (isTransientAttachmentFailure(error)) throw error;
        missing.push(file.name);
        input.log?.warn('Merged attachment kept as its name', { code: error instanceof Error ? error.message.slice(0, 80) : 'UNKNOWN' });
      }
      input.fence.assertCurrent();
    }
    const body = [message.text, ...missing.map(name => `[附件: ${name}]`)].filter(Boolean).join('\n');
    prepared.push({ sourceId, authorId, createdAt: new Date(message.createdAt).toISOString(),
      content: [...(body ? [{ type: 'text', text: body }] : []), ...media] });
  }
  let imported = 0;
  let start = 0;
  while (start < prepared.length) {
    let end = start; let bytes = 0;
    while (end < prepared.length && end - start < BATCH) {
      const size = Buffer.byteLength(JSON.stringify(prepared[end]));
      if (end > start && bytes + size > BATCH_BYTES) break;
      bytes += size; end += 1;
    }
    const batch = prepared.slice(start, end);
    input.fence.assertCurrent();
    await input.api(`/conversations/${input.keepRoom}/import`, 'POST', {
      operationId: `companion-merge:${createHash('sha256').update(JSON.stringify(batch)).digest('hex').slice(0, 48)}`, messages: batch });
    imported += batch.length;
    start = end;
  }
  return imported;
}

async function cloudMark(api: CompanionApi, actor: CompanionMergeActor, roomOf: (actor: CompanionMergeActor) => Promise<string>, store?: CompanionStore): Promise<string> {
  const rows = await api<PrefRow[]>('/preferences', 'GET', undefined, actor.id);
  const prefs = (Array.isArray(rows) ? rows : []).map(row => `${row.key}\u0000${row.revision}`).sort();
  if (store?.active()) {
    try {
      for (const [key, row] of await store.revisions(actor.id)) prefs.push(`store\u0000${key}\u0000${row.revision}`);
    } catch (error) { if (store.active()) throw error; }
    prefs.sort();
  }
  const page = await readRoomPage(api, await roomOf(actor));
  const seq = page.reduce((max, message) => (BigInt(message.seq) > max ? BigInt(message.seq) : max), 0n);
  return createHash('sha256').update(JSON.stringify([prefs, String(seq)])).digest('hex');
}

export async function readProfileSnapshot(api: CompanionApi, actorId: string, store?: CompanionStore): Promise<unknown> {
  return (await readCompanionValue(api, store, actorId, COMPANION_PROFILE_KEY))?.value ?? null;
}
