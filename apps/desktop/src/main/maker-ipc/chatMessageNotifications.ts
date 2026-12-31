import { chatGroupNotificationMode } from '@cindy/maker-shared/botGroupChat';
import { isUnreadGroupMentionForSelf } from '@cindy/maker-shared/teammate-status';

export interface ChatMessageNotification {
  groupId: string;
  groupName: string;
  messageId: string;
  threadRootId?: string;
  conversationKind?: 'direct' | 'group';
  threadName?: string;
  senderName: string;
  avatar: string;
  preview: string;
}

export interface ChatNotificationMessage {
  id: string; seq: string; authorId: string; deleted: boolean; origin?: string;
  threadRootId: string | null; mentions?: string[];
}

export interface ChatAttentionSnapshot<M extends ChatNotificationMessage> {
  room: { name: string; default_notification_scope?: 'all' | 'mentions'; kind?: string; archived?: boolean; dissolved_at?: string | null };
  messages: M[];
  mentionReadIds?: readonly string[];
  reads?: Array<{ thread_key: string; read_seq: string; muted?: boolean; following?: boolean; notification_scope?: 'all' | 'mentions' | null }>;
}

export function isChatMessageAttention<M extends ChatNotificationMessage>(snapshot: ChatAttentionSnapshot<M>, message: M, selfId: string): boolean {
  const main = snapshot.reads?.find(read => read.thread_key === 'main');
  if (!snapshot.reads || snapshot.room.archived || snapshot.room.dissolved_at || main?.muted
    || message.deleted || message.origin === 'system' || message.origin === 'import' || message.authorId === selfId) return false;
  const mentioned = isUnreadGroupMentionForSelf(message, selfId, snapshot.mentionReadIds);
  if (snapshot.room.kind !== 'direct' && chatGroupNotificationMode(snapshot.room, main) === 'mentions' && !mentioned) return false;
  const read = snapshot.reads.find(read => read.thread_key === (message.threadRootId ?? 'main'));
  if (read?.muted || BigInt(message.seq) <= BigInt(read?.read_seq ?? '0')) return false;
  return !message.threadRootId || read?.following === true || mentioned;
}

export function selectChatAttentionMessage<M extends ChatNotificationMessage>(snapshot: ChatAttentionSnapshot<M>, selfId: string): M | null {
  let selected: M | null = null;
  let selectedMentioned = false;
  for (const message of snapshot.messages) {
    if (!isChatMessageAttention(snapshot, message, selfId)) continue;
    const mention = isUnreadGroupMentionForSelf(message, selfId, snapshot.mentionReadIds);
    if (!selected || (mention && !selectedMentioned) || (mention === selectedMentioned && BigInt(message.seq) > BigInt(selected.seq))) {
      selected = message;
      selectedMentioned = mention;
    }
  }
  return selected;
}

export function createChatMessageNotifications<M extends ChatNotificationMessage, S extends ChatAttentionSnapshot<M> = ChatAttentionSnapshot<M>>(deps: {
  current: () => boolean;
  selfId: () => string;
  message?: (groupId: string, messageId: string) => Promise<M>;
  cachedSnapshot?: (groupId: string) => S | undefined;
  snapshot: (groupId: string) => Promise<S>;
  present: (groupId: string, message: M, snapshot: S) => Promise<Omit<ChatMessageNotification, 'groupId' | 'groupName' | 'messageId' | 'threadRootId'>>;
  notify: (notification: ChatMessageNotification, current: () => boolean) => void;
  shouldAlert?: (message: M, snapshot: S, groupId: string) => boolean | 'undecided';
  revision?: (groupId: string) => unknown;
}) {
  const pending = new Map<string, Set<string>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const handled = new Set<string>();
  const retries = new Map<string, number>();
  let disposed = false;
  const current = () => !disposed && deps.current();
  const remember = (id: string) => {
    handled.add(id);
    retries.delete(id);
    if (handled.size > 1000) handled.delete(handled.values().next().value!);
  };
  const alerts = (snapshot: S, message: M, groupId: string) => isChatMessageAttention(snapshot, message, deps.selfId())
    && (deps.shouldAlert?.(message, snapshot, groupId) ?? true);
  async function flush(groupId: string) {
    timers.delete(groupId);
    const ids = pending.get(groupId);
    pending.delete(groupId);
    if (!ids || !current() || [...ids].every(id => handled.has(id))) return;
    try {
      const revision = deps.revision?.(groupId);
      const stillCurrent = () => current() && deps.revision?.(groupId) === revision;
      const cached = deps.cachedSnapshot?.(groupId);
      if (cached?.reads) {
        const waiting = [...ids].filter(id => !handled.has(id));
        const quiet = waiting.every(id => {
          const message = cached.messages.find(item => item.id === id);
          return message !== undefined && !alerts(cached, message, groupId);
        });
        if (quiet) { waiting.forEach(remember); return; }
      }
      const snapshot = await deps.snapshot(groupId);
      if (!stillCurrent()) throw new Error('CHAT_NOTIFICATION_CHANGED');
      if (!current() || !snapshot.reads || snapshot.room.archived || snapshot.room.dissolved_at) return;
      if (snapshot.reads.find(read => read.thread_key === 'main')?.muted) return;
      let undecided = false;
      for (const id of ids) {
        if (handled.has(id)) continue;
        const message = snapshot.messages.find(message => message.id === id) ?? await deps.message?.(groupId, id);
        if (!current()) return;
        if (!message) continue;
        const alert = alerts(snapshot, message, groupId);
        if (alert === 'undecided') { undecided = true; continue; }
        if (!alert) { remember(id); continue; }
        const presentation = await deps.present(groupId, message, snapshot);
        if (!current()) return;
        if (!stillCurrent()) throw new Error('CHAT_NOTIFICATION_CHANGED');
        if (handled.has(id)) continue;
        deps.notify({ ...presentation, groupId, groupName: snapshot.room.name, messageId: message.id,
          ...(message.threadRootId ? { threadRootId: message.threadRootId } : {}) }, stillCurrent);
        remember(id);
      }
      if (undecided) throw new Error('CHAT_NOTIFICATION_UNDECIDED');
    } catch {
      if (!current()) return;
      const remaining = pending.get(groupId) ?? new Set<string>();
      for (const id of ids) {
        if (handled.has(id)) continue;
        const attempt = (retries.get(id) ?? 0) + 1;
        if (attempt > 3) { remember(id); continue; }
        retries.set(id, attempt);
        if (remaining.size < 100) remaining.add(id);
      }
      if (remaining.size && (pending.has(groupId) || pending.size < 100)) {
        pending.set(groupId, remaining);
        if (!timers.has(groupId)) timers.set(groupId, setTimeout(() => { void flush(groupId); }, 3000));
      }
    }
  }
  return {
    enqueue(groupId: string, messageId: string) {
      if (!current() || handled.has(messageId)) return;
      const ids = pending.get(groupId) ?? new Set<string>();
      if (ids.size >= 100 || (!pending.has(groupId) && pending.size >= 100)) return;
      ids.add(messageId); pending.set(groupId, ids);
      if (!timers.has(groupId)) timers.set(groupId, setTimeout(() => { void flush(groupId); }, 1200));
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear(); pending.clear(); handled.clear(); retries.clear();
    },
  };
}
