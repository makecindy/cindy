import { botGroupRuntimeFailureCode } from './botGroupRuntimeFailure.js';
import { BOT_GROUP_ASSISTANT_NAME } from '../../shared/botGroupChat.js';
import { formatGroupTaskName, type GroupTaskTopic } from './groupTaskNaming.js';
import type { GroupRepository } from '../../shared/botGroupChat.js';
import type { ChatAssistantSessionRecord } from './chatServerWorkspaces.js';
import type { GroupProjectFolders, GroupProjectRoom } from './groupProjectFolder.js';

export interface GroupAssistantTask {
  sessionId: string;
  sessionChanged?: boolean;
  topicName?: { initialTitle?: string; topic: GroupTaskTopic };
  delivered: Record<string, string>;
  modelFallback?: { name?: string };
}

export class GroupAssistantTaskStartError extends Error {
  readonly unsupportedEffort: boolean;

  constructor(failure: { code: string; message: string }) {
    super(botGroupRuntimeFailureCode(failure));
    this.unsupportedEffort = failure.code === 'LANE_UNAVAILABLE'
      && /^(?:\[INVALID_PARAMS\] )?effort "(?:minimal|low|medium|high|xhigh|max|ultra|persistent)" not supported by model "[^\r\n]+"[.:] valid: /.test(failure.message);
  }
}

const MAX_PREVIOUS_ASSISTANT_SESSION_IDS = 50;

function taskKey(roomId: string, threadRootId?: string): string {
  return threadRootId ? `${roomId}:thread:${threadRootId}` : roomId;
}

export function createGroupAssistantTasks(deps: {
  current: () => boolean;
  store: () => {
    read(): Record<string, ChatAssistantSessionRecord>;
    save(value: Record<string, ChatAssistantSessionRecord>): void;
    remove?(roomId: string): string[];
  };
  folders: Pick<GroupProjectFolders, 'forWork' | 'registered'>;
  groupChannel: () => string;
  ensureSession?: (input: { sessionId?: string; title: string; projectDir: string | null }) =>
    Promise<{ ok: true; sessionId: string; created?: boolean; modelFallback?: GroupAssistantTask['modelFallback'] } | { ok: false; errorCode: string; message: string }>;
}) {
  const lookups = new Map<string, Promise<GroupAssistantTask>>();

  async function find(room: GroupProjectRoom & { name: string }, isCurrent: () => boolean, threadRootId?: string, request?: GroupRepository | null, subject?: string): Promise<GroupAssistantTask> {
    if (!deps.ensureSession) throw new Error('MEMBER_UNAVAILABLE');
    const key = taskKey(room.id, threadRootId);
    const saved = deps.store().read()[key];
    const folder = await deps.folders.forWork(room, { botId: 'cindy-default', request,
      isCurrent: () => deps.current() && isCurrent() });
    if (folder.continueConversation && saved?.resolved && saved.projectDir
      && await deps.folders.registered(saved.projectDir)) folder.dir = saved.projectDir;
    if (!isCurrent() || !deps.current()) throw new Error('OWNER_CHANGED');
    const name = formatGroupTaskName(room.name, BOT_GROUP_ASSISTANT_NAME, deps.groupChannel(), subject ?? '');
    const ensured = await deps.ensureSession({ ...(saved?.projectDir === folder.dir ? { sessionId: saved.sessionId } : {}),
      title: name.title, projectDir: folder.dir });
    if (!ensured.ok) throw new GroupAssistantTaskStartError({ code: ensured.errorCode, message: ensured.message });
    if (!deps.current()) throw new Error('OWNER_CHANGED');
    const all = deps.store().read();
    const existing = all[key];
    const sessionChanged = existing?.sessionId !== ensured.sessionId;
    let record: ChatAssistantSessionRecord;
    if (!sessionChanged && existing) {
      record = existing;
    } else {
      const previousSessionIds = [
        ...(existing?.sessionId ? [existing.sessionId] : []),
        ...(existing?.previousSessionIds ?? []),
      ].filter((id, index, list) => id !== ensured.sessionId && list.indexOf(id) === index)
        .slice(0, MAX_PREVIOUS_ASSISTANT_SESSION_IDS);
      record = {
        sessionId: ensured.sessionId,
        resolved: true,
        projectDir: folder.dir,
        ...(previousSessionIds.length ? { previousSessionIds } : {}),
      };
    }
    all[key] = record;
    deps.store().save(all);
    return { sessionId: record.sessionId, delivered: record.deliveredSeq ?? {},
      ...(sessionChanged ? { sessionChanged: true } : {}),
      ...(ensured.created && ensured.modelFallback ? { modelFallback: ensured.modelFallback } : {}),
      ...(name.topic ? { topicName: { initialTitle: ensured.created ? name.title : undefined, topic: name.topic } } : {}) };
  }

  return {
    forRequest(room: GroupProjectRoom & { name: string }, isCurrent: () => boolean, threadRootId?: string, request?: GroupRepository | null, subject?: string): Promise<GroupAssistantTask> {
      const key = taskKey(room.id, threadRootId);
      const lookup = (lookups.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => find(room, isCurrent, threadRootId, request, subject));
      lookups.set(key, lookup);
      void lookup.catch(() => undefined).finally(() => { if (lookups.get(key) === lookup) lookups.delete(key); });
      return lookup;
    },
    noteDelivered(roomId: string, sessionId: string, scope: string, seq: string) {
      if (!deps.current()) return;
      const all = deps.store().read();
      const key = taskKey(roomId, scope === 'main' ? undefined : scope);
      const record = all[key];
      if (record?.sessionId !== sessionId) return;
      const delivered = { ...record.deliveredSeq };
      if (delivered[scope] !== undefined && BigInt(delivered[scope]!) >= BigInt(seq)) return;
      delivered[scope] = seq;
      all[key] = { ...record, deliveredSeq: delivered };
      deps.store().save(all);
    },
  };
}

export function formatGroupRequest(parts: { words: string; note?: string; heading: string; background: string[] }): string {
  return [parts.words, ...(parts.note ? [parts.note] : []),
    ...(parts.background.length ? [`${parts.heading}\n${parts.background.join('\n')}`] : [])].join('\n\n');
}
