import type { MessageSourceGroup } from '@cindy/maker-shared/message-source';
import {
  adaptCloudGroupToExecutionSubject,
  evaluateCapabilityPolicy,
} from '@cindy/maker-shared/execution-policy';

export type GroupToolOperation = 'read-self' | 'owner-action';
export interface GroupToolAuthority {
  botId: string;
  sourceGroup?: MessageSourceGroup;
  mode: 'owner' | 'chat' | 'tools';
  validate(): Promise<void>;
  isCurrent(): boolean;
  onDenied?(error: GroupToolDenial): Promise<void>;
  onTaskCreated?(task: GroupTaskCreated): void;
}
export interface GroupTaskCreated {
  taskId: string;
  deviceId: string | null;
  title: string;
  silent?: boolean;
  resumed?: boolean;
}
export class GroupToolDenial extends Error {
  readonly code: string;
  constructor(message: string, readonly temporary = false) {
    super(message);
    this.code = temporary ? 'GROUP_AUTHORIZATION_UNAVAILABLE' : 'GROUP_AUTHORIZATION_REQUIRED';
  }
}

export function createGroupToolAuthorityRegistry(deny: (temporary?: boolean) => GroupToolDenial) {
  type Entry = { authority: GroupToolAuthority; clientId?: string };
  const authorities = new Map<string, Entry[]>();

  function removeEntry(sessionId: string, target: Entry) {
    const list = authorities.get(sessionId);
    if (!list) return;
    const next = list.filter(entry => entry !== target);
    if (next.length) authorities.set(sessionId, next);
    else authorities.delete(sessionId);
  }

  function findEntry(sessionId: string, clientId?: string, botId?: string): Entry | undefined {
    const list = authorities.get(sessionId);
    if (!list?.length) return undefined;
    const matches = (entry: Entry) => (botId === undefined || entry.authority.botId === botId);
    if (clientId !== undefined) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i]!;
        if (entry.clientId === clientId && matches(entry)) return entry;
      }
      return undefined;
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i]!;
      if (matches(entry) && entry.authority.isCurrent()) return entry;
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const entry = list[i]!;
      if (matches(entry)) return entry;
    }
    return undefined;
  }

  function hasEntry(sessionId: string, target: Entry): boolean {
    return authorities.get(sessionId)?.includes(target) === true;
  }

  function registerGroupToolAuthority(sessionId: string, authority: GroupToolAuthority, clientId?: string): () => void {
    const entry: Entry = { authority, ...(clientId !== undefined ? { clientId } : {}) };
    const prev = authorities.get(sessionId) ?? [];
    const next = prev.filter(item => item.clientId !== clientId && item.authority.isCurrent());
    next.push(entry);
    authorities.set(sessionId, next);
    return () => { removeEntry(sessionId, entry); };
  }

  async function authorizeGroupTool(sessionId: string, botId: string, operation: GroupToolOperation, clientId?: string) {
    const entry = findEntry(sessionId, clientId, botId);
    const authority = entry?.authority;
    const denied = (temporary = false) => {
      const error = deny(temporary);
      if (entry && authority && hasEntry(sessionId, entry) && authority.botId === botId && authority.isCurrent()) {
        void Promise.resolve().then(() => authority.onDenied?.(error)).catch(() => undefined);
      }
      return error;
    };
    const assertCurrent = () => {
      if (!entry || !authority || !hasEntry(sessionId, entry) || authority.botId !== botId
        || !authority.isCurrent()) throw deny();
      const subject = adaptCloudGroupToExecutionSubject({
        mode: authority.mode,
        sessionId,
        botId: authority.botId,
      });
      if (authority.mode === 'chat') throw deny();
      if (operation === 'owner-action' && !evaluateCapabilityPolicy(subject, 'taskActions').allowed) {
        throw deny();
      }
    };
    const refresh = async () => {
      assertCurrent();
      try { await authority!.validate(); } catch (error) {
        const revoked = error instanceof GroupToolDenial && !error.temporary;
        if (revoked && entry && hasEntry(sessionId, entry)) { denied(); removeEntry(sessionId, entry); }
        assertCurrent();
        throw denied(!revoked);
      }
      assertCurrent();
    };
    await refresh();
    return { assertCurrent, mode: authority!.mode, sourceGroup: authority!.sourceGroup, refresh };
  }

  function reportGroupTaskCreated(sessionId: string, task: GroupTaskCreated, clientId?: string): void {
    const authority = findEntry(sessionId, clientId)?.authority;
    if (authority?.isCurrent() && authority.mode !== 'chat') authority.onTaskCreated?.(task);
  }

  function captureGroupTaskReportToken(sessionId: string, clientId?: string): {
    isCurrent(): boolean;
    report(task: GroupTaskCreated): void;
  } | null {
    const entry = findEntry(sessionId, clientId);
    const authority = entry?.authority;
    if (!entry || !authority || !authority.isCurrent() || authority.mode === 'chat') return null;
    const isCurrent = () => hasEntry(sessionId, entry) && authority.isCurrent() && authority.mode !== 'chat';
    return {
      isCurrent,
      report(task: GroupTaskCreated) {
        if (isCurrent()) authority.onTaskCreated?.(task);
      },
    };
  }

  function readGroupToolSource(sessionId: string, clientId?: string): MessageSourceGroup | undefined {
    const authority = findEntry(sessionId, clientId)?.authority;
    return authority?.isCurrent() && authority.mode === 'owner' ? authority.sourceGroup : undefined;
  }

  return {
    registerGroupToolAuthority,
    authorizeGroupTool,
    reportGroupTaskCreated,
    captureGroupTaskReportToken,
    readGroupToolSource,
  };
}
