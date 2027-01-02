import type { BackgroundCommandReportRequest, BackgroundCommandServiceDeps } from './background-commands.js';

export interface ReportDelivery {
  ready(sessionId: string): Promise<boolean>;
  busy(sessionId: string): boolean;
  onIdle(observer: (sessionId: string) => void): () => void;
}

type Result = Awaited<ReturnType<BackgroundCommandServiceDeps['enqueueReport']>>;
type Entry = {
  request: BackgroundCommandReportRequest;
  resolve(result: Result): void;
  reject(error: unknown): void;
};
type Group = { entries: Set<Entry>; timer?: NodeJS.Timeout; sending: boolean };

function combine(entries: Entry[], check: () => void): BackgroundCommandReportRequest {
  const requests = entries.map(entry => entry.request);
  const [first, ...others] = requests;
  const assertDispatchCurrent = () => {
    check();
    for (const request of requests) request.assertDispatchCurrent?.();
  };
  if (!others.length) return { ...first, assertDispatchCurrent };
  return {
    ...first,
    mergedDeliveryClientIds: others.map(request => request.origin.scheduleId),
    text: requests.map(request => request.text).join('\n'),
    persistedContent: `后台命令 · ${requests.length} 项\n` + requests.map(request => request.persistedContent).join('\n'),
    assertDispatchCurrent,
    onAcceptedCommit: async () => {
      await Promise.all(requests.map(request => request.onAcceptedCommit?.()));
    },
    onSnapshotPersisted: () => requests.forEach(request => request.onSnapshotPersisted?.()),
    onDiscarded: () => requests.forEach(request => request.onDiscarded?.()),
  };
}

export function createBackgroundReportQueue(delivery: ReportDelivery, enqueue: BackgroundCommandServiceDeps['enqueueReport']) {
  const groups = new Map<string, Group>();
  let closed = false;
  const changed = new Error('Background report group changed before admission');

  function schedule(sessionId: string, group: Group, delay: number) {
    if (closed || group.sending) return;
    clearTimeout(group.timer);
    if (!group.entries.size) {
      groups.delete(sessionId);
      return;
    }
    group.timer = setTimeout(() => void drain(sessionId, group), delay);
    group.timer.unref?.();
  }

  async function drain(sessionId: string, group: Group) {
    group.sending = true;
    let delay = 25;
    let entries = [...group.entries];
    try {
      if (!await delivery.ready(sessionId) || delivery.busy(sessionId)) {
        delay = 2_000;
        return;
      }
      entries = [...group.entries];
      if (!entries.length || closed) return;
      const result = await enqueue(combine(entries, () => {
        if (closed || delivery.busy(sessionId) || entries.some(entry => !group.entries.has(entry))) throw changed;
      }));
      for (const entry of entries) {
        if (result && 'duplicate' in result && entry !== entries[0]) continue;
        group.entries.delete(entry);
        entry.resolve(result);
      }
    } catch (error) {
      if (error === changed) return;
      for (const entry of entries) {
        group.entries.delete(entry);
        entry.reject(error);
      }
    } finally {
      group.sending = false;
      schedule(sessionId, group, delay);
    }
  }

  const unsubscribe = delivery.onIdle(sessionId => {
    const group = groups.get(sessionId);
    if (group) schedule(sessionId, group, 25);
  });
  return {
    retain(request: BackgroundCommandReportRequest): Promise<Result> {
      if (closed) return Promise.resolve({ retry: true });
      const { sessionId } = request;
      const group: Group = groups.get(sessionId) ?? { entries: new Set(), sending: false };
      groups.set(sessionId, group);
      return new Promise((resolve, reject) => {
        group.entries.add({ request, resolve, reject });
        if (group.entries.size === 1) schedule(sessionId, group, 25);
      });
    },
    consume(sessionId: string, clientId: string) {
      const group = groups.get(sessionId);
      if (!group) return;
      for (const entry of group.entries) {
        if (entry.request.clientId !== clientId) continue;
        group.entries.delete(entry);
        entry.resolve({ clientId });
      }
      if (!group.entries.size) schedule(sessionId, group, 0);
    },
    close() {
      closed = true;
      unsubscribe();
      for (const group of groups.values()) {
        clearTimeout(group.timer);
        for (const entry of group.entries) entry.resolve({ retry: true });
        group.entries.clear();
      }
      groups.clear();
    },
  };
}
