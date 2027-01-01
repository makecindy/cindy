import { randomUUID } from 'node:crypto';

export const MESSAGE_METADATA_REFRESH = Symbol('message metadata refresh');

export function isOwnerScopedHostEvent(event) {
  return (event.type === 'input_projection' || event.type === 'message_created' || event.type === 'error'
    || event.type === 'schedule_event'
    || (event.type === 'plugin_push' && event.channel === 'personalization:changed'))
    && Object.hasOwn(event, 'ownerStamp');
}

export function createEventHub() {
  const subscribers = new Set();
  const nativeProgress = new Set();
  const runtime = randomUUID();
  const MAX_HISTORY = 1000;
  let currentSeq = 0;
  const history = [];

  return {
    clear() { history.length = 0; },
    subscribe(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    subscribeNativeProgress(listener) {
      nativeProgress.add(listener);
      return () => nativeProgress.delete(listener);
    },
    publishNativeProgress(event) {
      for (const listener of nativeProgress) {
        try { listener(event); } catch { }
      }
    },
    publish(rawEvent) {
      if (!rawEvent || typeof rawEvent !== 'object') return null;
      currentSeq += 1;
      const event = { ...rawEvent, seq: currentSeq };
      history.push(event);
      if (history.length > MAX_HISTORY) {
        history.shift();
      }
      for (const listener of subscribers) {
        try {
          listener(event);
        } catch {
        }
      }
      return event;
    },
    getEventsSince(sinceSeq) {
      const seq = Number(sinceSeq);
      if (!Number.isFinite(seq)) return [];
      return history.filter((e) => e.seq > seq);
    },
    replay(cursor) {
      const raw = cursor.since;
      const seq = typeof raw === 'string' && /^(0|[1-9]\d*)$/.test(raw) ? Number(raw) : NaN;
      const first = history[0]?.seq ?? currentSeq + 1;
      const reason = raw == null ? 'initial'
        : cursor.runtime !== runtime ? 'restarted'
          : !Number.isSafeInteger(seq) || seq > currentSeq ? 'invalid-cursor'
            : seq < first - 1 ? 'history-lost' : null;
      return { runtime, seq: currentSeq, reason, events: reason ? [] : history.filter(e => e.seq > seq) };
    },
    currentSeq() {
      return currentSeq;
    },
    size() {
      return subscribers.size;
    },
  };
}
