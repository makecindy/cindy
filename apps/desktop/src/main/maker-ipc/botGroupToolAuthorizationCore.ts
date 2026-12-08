import type { MessageSourceGroup } from '@cindy/maker-shared/message-source';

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
export interface GroupTaskCreated { taskId: string; deviceId: string | null; title: string }
export class GroupToolDenial extends Error {
  readonly code: string;
  constructor(message: string, readonly temporary = false) {
    super(message);
    this.code = temporary ? 'GROUP_AUTHORIZATION_UNAVAILABLE' : 'GROUP_AUTHORIZATION_REQUIRED';
  }
}

export function createGroupToolAuthorityRegistry(deny: (temporary?: boolean) => GroupToolDenial) {
  const authorities = new Map<string, GroupToolAuthority>();

  function registerGroupToolAuthority(sessionId: string, authority: GroupToolAuthority): () => void {
    authorities.set(sessionId, authority);
    return () => { if (authorities.get(sessionId) === authority) authorities.delete(sessionId); };
  }

  async function authorizeGroupTool(sessionId: string, botId: string, operation: GroupToolOperation) {
    const authority = authorities.get(sessionId);
    const denied = (temporary = false) => {
      const error = deny(temporary);
      if (authority && authorities.get(sessionId) === authority && authority.botId === botId && authority.isCurrent()) {
        void Promise.resolve().then(() => authority.onDenied?.(error)).catch(() => undefined);
      }
      return error;
    };
    const assertCurrent = () => {
      if (!authority || authorities.get(sessionId) !== authority || authority.botId !== botId
        || !authority.isCurrent() || authority.mode === 'chat'
        || (operation === 'owner-action' && authority.mode !== 'owner')) throw deny();
    };
    assertCurrent();
    try { await authority!.validate(); } catch (error) {
      const revoked = error instanceof GroupToolDenial && !error.temporary;
      if (revoked && authorities.get(sessionId) === authority) { denied(); authorities.delete(sessionId); }
      assertCurrent();
      throw denied(!revoked);
    }
    assertCurrent();
    return { assertCurrent, mode: authority!.mode, sourceGroup: authority!.sourceGroup, refresh: async (): Promise<void> => {
      assertCurrent();
      await authorizeGroupTool(sessionId, botId, operation);
      assertCurrent();
    } };
  }

  function reportGroupTaskCreated(sessionId: string, task: GroupTaskCreated): void {
    const authority = authorities.get(sessionId);
    if (authority?.isCurrent() && authority.mode !== 'chat') authority.onTaskCreated?.(task);
  }

  function readGroupToolSource(sessionId: string): MessageSourceGroup | undefined {
    const authority = authorities.get(sessionId);
    return authority?.isCurrent() && authority.mode === 'owner' ? authority.sourceGroup : undefined;
  }

  return { registerGroupToolAuthority, authorizeGroupTool, reportGroupTaskCreated, readGroupToolSource };
}
