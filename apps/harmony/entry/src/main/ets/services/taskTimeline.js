import { historyAfter, HistoryViewController, historyViewLeaves, isHistoryViewUnavailable } from './protocol.generated';
import { taskPage } from './taskModel';

// Keep the Host cursor separate from source message ids. Source ranges remain folded
// until the user opens them. The same controller owns paging and detail revisions on Android.
export class TaskTimeline {
  constructor(workspace, version, task) {
    this.version = version;
    this.task = task;
    this.workspace = workspace;
    this.viewer = { ...workspace.historyOrigin, accountId: workspace.session?.id, remoteDeviceId: workspace.state.device };
    const call = (channel, args) => workspace.invoke(channel, args, version);
    const { client } = workspace;
    const host = workspace.state.device;
    const owner = workspace.session?.id;
    const interest = refs => {
      if (refs.length || !this.disposed) return call('local-db:messages:view-intent', [task, refs]);
      // The navigation generation has changed. Release only this old subscription,
      // never a replacement for the same host and task or a different account.
      const guard = () => {
        if (workspace.session?.id !== owner || workspace.client !== client ||
            (workspace.timeline && workspace.timeline !== this && workspace.timeline.task === task && workspace.state.device === host)) {
          throw new Error('VIEW_REPLACED');
        }
      };
      return workspace.requestHost(client, host, 'local-db:messages:view-intent', [task, []], guard);
    };
    this.view = new HistoryViewController({
      refreshOnResume: false,
      page: before => call('local-db:messages:view', [task, { before, lazyDetails: true, workLines: true }]),
      details: (ref, after) => call('local-db:messages:work-details', [task, ref, { after }]),
      expanded: interest,
    });
    this.normalized = new WeakMap();
    this.unsubscribe = this.view.subscribe(() => this.publish());
  }

  normalize(rows) {
    let values = this.normalized.get(rows);
    if (!values) {
      values = taskPage([...rows].reverse(), this.task, this.viewer);
      this.normalized.set(rows, values);
    }
    return values;
  }

  publish() {
    const ws = this.workspace;
    if (ws.timeline !== this || ws.version !== this.version) return;
    const snapshot = this.view.getSnapshot();
    const source = ws.taskRow;
    if (snapshot === this.lastSnapshot) return;
    this.lastSnapshot = snapshot;
    const snap = historyAfter(snapshot, source?.source === 'side-chat' || source?.sideChatPromoted ? Date.parse(source.createdAt) : undefined);
    if (!snap.ready || (snap.items === this.items && snap.details === this.details && snap.expanded === this.expanded)) return;
    this.expanded = snap.expanded;
    this.items = snap.items;
    this.details = snap.details;
    const leaves = historyViewLeaves(snap.items);
    const explicit = new Set(leaves.flatMap(i => i.type === 'messages' ? i.messages.flatMap(m => m.clientId ? [m.id, m.clientId] : [m.id]) : []));
    const messages = [];
    for (const item of leaves) {
      if (item.type === 'messages') messages.push(...this.normalize(item.messages));
      const ref = item.type === 'work' ? item.summary : item.deferred;
      if (!ref) continue;
      const detail = snap.details.get(ref.key);
      let rows;
      if (detail && snap.expanded.has(ref.key)) {
        const matches = (row, id) => row.id === id || id === 'history-live:' + row.clientId;
        const first = detail.messages.findIndex(row => matches(row, ref.firstMessageId));
        const last = detail.messages.findIndex(row => matches(row, ref.lastMessageId));
        if (first >= 0) {
          const body = this.normalize(detail.messages).filter(row => !explicit.has(row.id) && !explicit.has(row.clientId));
          const ids = new Set(detail.messages.slice(first, last < first ? undefined : last + 1).map(row => row.id));
          rows = body.filter(row => ids.has(row.id));
        }
      }
      messages.push({ id: 'host-range:' + ref.key, role: 'thinking', title: ref.key, rangeKey: ref.key,
        createdAt: new Date(ref.startedAtMs).toISOString(), thinkingMs: Math.max(0, ref.endedAtMs - ref.startedAtMs),
        ...(ref.parentToolUseId ? {parentTool:ref.parentToolUseId,agentRange:true,agentModel:ref.model} : {}),
        rangeLines: ref.lines, rangeLiveIds: ref.liveMessageIds, rangeRows: rows, rangeReady: detail?.complete === true && detail.revision === ref.revision, rangeError: !!detail?.error });
    }
    ws.show({ messages, hasOlder: snap.hasMore });
    Promise.resolve().then(() => this.syncExpanded());
  }

  syncExpanded() {
    const ws = this.workspace;
    if (ws.timeline !== this || ws.version !== this.version) return;
    const desired = new Set((ws.visibleMessages || []).flatMap(row => row.expanded ? row.rangeKeys || [] : []));
    const current = this.view.getSnapshot().expanded;
    for (const key of current) if (!desired.has(key)) this.view.setExpanded(key, false);
    for (const key of desired) if (!current.has(key)) this.view.setExpanded(key, true);
  }

  async read(older, reset) {
    await this.view.refresh(older, reset);
    const snap = this.view.getSnapshot();
    if (isHistoryViewUnavailable(snap.error)) return false;
    if (snap.error) throw snap.error;
    return true;
  }

  dispose() {
    this.disposed = true;
    this.unsubscribe();
    this.view.setActive(false);
  }
}
