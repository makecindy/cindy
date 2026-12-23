export const HOST_REACTION_REVISION_MESSAGE_LIMIT = 500;

let sequence = 0;

export function createHostReactionRevisions(scope: (self: string) => string) {
  let key: string | undefined;
  let runtime = ++sequence;
  const rooms = new Map<string, { room: number; messages: Record<string, number> }>();
  const restart = () => {
    runtime = ++sequence;
    rooms.clear();
  };
  const reset = (room: string) => { rooms.set(room, { room: ++sequence, messages: {} }); };
  return {
    read(self: string, room: string) {
      const next = scope(self);
      if (next !== key) {
        key = next;
        restart();
      }
      const value = rooms.get(room);
      return { reactionRevision: value?.room ?? runtime, reactionRevisions: { ...value?.messages } };
    },
    receive(self: string, room: string, changes: ReadonlyArray<{ type: string; entityId?: unknown }>) {
      if (scope(self) !== key) return;
      for (const change of changes) {
        if (change.type !== 'reaction.changed' || typeof change.entityId !== 'string') continue;
        const value = rooms.get(room) ?? { room: runtime, messages: {} };
        if (!(change.entityId in value.messages) && Object.keys(value.messages).length >= HOST_REACTION_REVISION_MESSAGE_LIMIT) {
          reset(room);
          continue;
        }
        value.messages[change.entityId] = (value.messages[change.entityId] ?? 0) + 1;
        rooms.set(room, value);
      }
    },
    reset,
    restart,
  };
}
