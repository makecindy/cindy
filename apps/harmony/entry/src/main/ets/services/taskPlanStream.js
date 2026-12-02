import { applyCodexPlanSnapshotOnDone, isAgentPlanToolName } from './protocol.generated';
import { taskPage } from './taskModel';

// Host push and history may deliver the same plan in either order. Overlay only
// the open task's unconfirmed updates; pagination and offline cache keep Host rows.
export class TaskPlanStream {
  constructor() { this.pending = new Map(); }

  update(payload, task) {
    const { event, persistId } = payload;
    const data = event.data;
    const key = data?.toolUseId;
    if (!task || !key || !isAgentPlanToolName(data.toolName) || !data.input ||
        event.__deviceLinkTruncated || data.__deviceLinkTruncated) return false;
    const previous = this.pending.get(key);
    const id = persistId || previous?.row.clientId || key;
    const [row] = taskPage([{ id, clientId: id, sessionId: task, role: 'tool_use', content: data,
      toolUseId: key, agentMeta: event.agentMeta, parentToolUseId: event.parentToolUseId,
      createdAt: previous?.row.createdAt || new Date().toISOString() }], task);
    this.pending.set(key, { row, anchored: previous?.anchored, canAppend: !!persistId || previous?.canAppend });
    return true;
  }

  finish(event, rows) {
    const data = event.data;
    const turn = data?.raw;
    if (event.type !== 'done' || event.source !== 'codex' || !turn?.id) return false;
    const key = 'plan:' + turn.id;
    const pending = this.pending.get(key);
    const row = pending?.row || rows.find(item => item.planSource?.toolUseId === key);
    if (!row) return false;
    const result = applyCodexPlanSnapshotOnDone([row.planSource], data.plan, turn.id, turn.status, undefined, data.cancelled);
    if (result.changed) this.pending.set(key, { ...pending, row: { ...row, planSource: result.messages[0] },
      anchored: pending?.anchored ?? true });
    return result.changed;
  }

  remove(clientIds) {
    for (const [key, update] of this.pending) {
      if (clientIds.has(update.row.clientId)) this.pending.delete(key);
    }
  }

  project(rows, running) {
    if (!this.pending.size) return rows;
    const projected = rows.map(row => {
      const update = row.role === 'tool_use' && this.pending.get(row.toolKey);
      if (!update) return row;
      update.anchored = true;
      const saved = row.planSource;
      const live = update.row.planSource;
      const canRetireEcho = saved && (saved.toolName !== 'update_plan' || !running) &&
        !live.terminalPlanSnapshot && live.turnCompleted !== false;
      if (saved?.terminalPlanSnapshot || saved?.turnCompleted === false ||
          (canRetireEcho && JSON.stringify(saved.toolInput) === JSON.stringify(live.toolInput))) {
        this.pending.delete(row.toolKey);
        return row;
      }
      return { ...row, planSource: { ...live, clientId: row.clientId || row.id, createdAt: row.createdAt,
        parentToolUseId: saved?.parentToolUseId ?? live.parentToolUseId, agentMeta: saved?.agentMeta ?? live.agentMeta } };
    });
    for (const update of this.pending.values()) {
      // Without a persisted identity, wait for the Host to supply the position.
      if (!update.anchored && update.canAppend) projected.push(update.row);
    }
    return projected;
  }
}
