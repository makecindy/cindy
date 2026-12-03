import type { MessageSourceGroup } from '@cindy/maker-shared/message-source';

/** A group link identifies a lane, not an authorization. Only its live Chat Server
 * execution may supply authority; persisted route keys cannot recreate a grant. */
export type GroupToolOperation = 'read-self' | 'owner-action';
export interface GroupToolAuthority {
  botId: string;
  sourceGroup?: MessageSourceGroup;
  mode: 'owner' | 'chat' | 'tools';
  validate(): Promise<void>;
  isCurrent(): boolean;
  onDenied?(error: GroupToolDenial): Promise<void>;
  /** This execution opened an ordinary task (`send_to_session` create); the group shows its card. */
  onTaskCreated?(task: GroupTaskCreated): void;
}
/** `deviceId` is the computer running the task; null for this computer. */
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
        // Reporting must not grant the operation or replace its original denial.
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
      // A transport failure denies this attempt, without permanently revoking a live lease.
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

  /** A group lane opened a task while its execution is live: hand it to that execution's card. */
  function reportGroupTaskCreated(sessionId: string, task: GroupTaskCreated): void {
    const authority = authorities.get(sessionId);
    if (authority?.isCurrent() && authority.mode !== 'chat') authority.onTaskCreated?.(task);
  }

  /** Active owner-scoped group source for a live group turn (`@Cindy` or Bot group lane). */
  function readGroupToolSource(sessionId: string): MessageSourceGroup | undefined {
    const authority = authorities.get(sessionId);
    return authority?.isCurrent() && authority.mode === 'owner' ? authority.sourceGroup : undefined;
  }

  return { registerGroupToolAuthority, authorizeGroupTool, reportGroupTaskCreated, readGroupToolSource };
}
