import type { BotAuthorizationInputGuard } from './botAuthorizationService.js';

export interface GroupTaskReturnTarget {
  roomId: string;
  botId: string;
  requesterId: string | null;
}

export function captureGroupTaskReturn(ports: {
  current(): boolean;
  selfId(): string;
  target(taskId: string, openerTaskId: string): GroupTaskReturnTarget | null;
  canPostAsBot(actorId: string, botId: string): boolean;
  members(roomId: string): Promise<Array<{ id: string; kind: string; state: string; ownerActorId?: string | null }>>;
}, taskId: string, openerTaskId: string, botId: string): BotAuthorizationInputGuard | null {
  const card = ports.current() ? ports.target(taskId, openerTaskId) : null;
  if (!card || !ports.selfId() || !ports.canPostAsBot(card.botId, botId)) return null;
  const owner = ports.selfId();
  const assertCurrent = () => {
    const fresh = ports.current() && ports.target(taskId, openerTaskId);
    if (!fresh || ports.selfId() !== owner || fresh.roomId !== card.roomId || fresh.botId !== card.botId
      || fresh.requesterId !== card.requesterId || !ports.canPostAsBot(card.botId, botId))
      throw new Error('GROUP_TASK_RETURN_UNAVAILABLE');
  };
  return {
    assertCurrent,
    async validate() {
      assertCurrent();
      const members = await ports.members(card.roomId);
      assertCurrent();
      if (!members.some(m => m.id === owner && m.kind === 'human' && m.state === 'joined')
        || !members.some(m => m.id === card.botId && m.kind === 'bot' && m.state === 'joined' && m.ownerActorId === owner)
        || card.requesterId !== null && !members.some(m => m.id === card.requesterId && m.state === 'joined'))
        throw new Error('GROUP_TASK_RETURN_UNAVAILABLE');
    },
  };
}
