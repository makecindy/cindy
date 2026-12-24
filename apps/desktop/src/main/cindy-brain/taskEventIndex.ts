import { encodeCursor } from '@cindy/mcps/history-cursor';
import { GHOST_COMPOSER_STATE_TOPIC, type GhostComposerState } from '@cindy/plugin-protocol';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import {
  declaredGhostTaskEventTopics, ghostTaskEventApproved,
  type GhostTaskEventTopic, type GhostTaskEventData, type GhostNativeRecoveryData, type InstalledGhost,
} from '../../shared/ghost.js';
import type { TaskChangeEvent } from '../localDb/taskEvents.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import type { GhostSubscriptionGateway } from './subscriptionGateway.js';
import { isSharedGuestTurnEvent } from '../maker-host/sharedGuestTurnRegistry.js';
import { isToolExecutionEvent, projectToolExecutionEvent } from './toolExecutionEvents.js';

const log = createLogger('ghost-task-events');

export class GhostTaskEventIndex {
  private owner: DataOwnerPushStamp | undefined;
  private readonly topics = new Map<GhostTaskEventTopic, InstalledGhost[]>();

  wantsToolEvent(type: string): boolean { return this.topics.has('tool-execution') && isToolExecutionEvent(type); }

  publishTool(
    sessionId: string,
    event: {
      type: string;
      data?: unknown;
      source?: string;
      sessionInstanceId?: string;
      sessionTurnGeneration?: number;
    },
    owner: DataOwnerPushStamp,
    gateway: () => GhostSubscriptionGateway,
    sharedGuest = false,
  ): void {
    const ghosts = this.topics.get('tool-execution');
    if (!ghosts?.length || !this.owner || owner.dataOwnerId !== this.owner.dataOwnerId
      || owner.ownerGeneration !== this.owner.ownerGeneration || !isToolExecutionEvent(event.type)) return;
    const isSharedGuest = sharedGuest || isSharedGuestTurnEvent(sessionId, event);
    gateway().publishIndexed(
      ghosts,
      'tool-execution',
      'did-tool-execution',
      projectToolExecutionEvent(sessionId, event),
      isSharedGuest,
    );
  }

  wantsNativeRecovery(): boolean { return this.topics.has('native-recovery'); }

  wantsComposerSnapshot(owner: DataOwnerPushStamp): boolean {
    return this.topics.has(GHOST_COMPOSER_STATE_TOPIC) && this.owner?.dataOwnerId === owner.dataOwnerId &&
      this.owner.ownerGeneration === owner.ownerGeneration;
  }

  publishComposerSnapshot(data: GhostComposerState, owner: DataOwnerPushStamp, stillCurrent: () => boolean,
    gateway: () => GhostSubscriptionGateway): void {
    const ghosts = this.topics.get(GHOST_COMPOSER_STATE_TOPIC);
    if (!ghosts?.length || !this.wantsComposerSnapshot(owner)) return;
    gateway().publishComposerSnapshot(ghosts, data, stillCurrent);
  }

  publishNativeRecovery(data: GhostNativeRecoveryData, owner: DataOwnerPushStamp,
    gateway: () => GhostSubscriptionGateway): void {
    const ghosts = this.topics.get('native-recovery');
    if (!ghosts?.length || !this.owner || owner.dataOwnerId !== this.owner.dataOwnerId
      || owner.ownerGeneration !== this.owner.ownerGeneration) return;
    gateway().publishIndexed(ghosts, 'native-recovery', 'did-native-recovery', data);
  }

  subscribedKinds(): TaskChangeEvent['kind'][] {
    return [...(this.topics.has('message') ? ['message' as const] : []),
      ...(this.topics.has('task-state') ? ['state' as const] : [])];
  }

  replace(ghosts: InstalledGhost[], owner?: DataOwnerPushStamp): void {
    this.topics.clear();
    this.owner = owner;
    for (const ghost of ghosts) {
      if (!ghost.enabled) continue;
      for (const topic of declaredGhostTaskEventTopics(ghost.manifest)) {
        if (!ghostTaskEventApproved(ghost, topic)) continue;
        const entries = this.topics.get(topic) ?? [];
        entries.push(ghost);
        this.topics.set(topic, entries);
      }
    }
  }

  publish(event: TaskChangeEvent, owner: DataOwnerPushStamp, gateway: () => GhostSubscriptionGateway,
    pendingRecipients?: InstalledGhost[], sharedGuest = false): void {
    if (!this.owner || owner.dataOwnerId !== this.owner.dataOwnerId || owner.ownerGeneration !== this.owner.ownerGeneration) return;
    const topic = event.kind === 'message' ? 'message' : 'task-state';
    const subscribed = this.topics.get(topic);
    if (!subscribed?.length) return;
    const ghosts = pendingRecipients ?? subscribed;
    const stateTurnGeneration = event.kind === 'state'
      && event.state.activity
      && typeof event.state.activity === 'object'
      && typeof (event.state.activity as { turnGeneration?: unknown }).turnGeneration === 'number'
      ? (event.state.activity as { turnGeneration: number }).turnGeneration
      : undefined;
    const stateSessionInstanceId = event.kind === 'state'
      ? (typeof event.sessionInstanceId === 'string' && event.sessionInstanceId.length > 0
        ? event.sessionInstanceId
        : (event.state.activity
          && typeof event.state.activity === 'object'
          && typeof (event.state.activity as { sessionInstanceId?: unknown }).sessionInstanceId === 'string'
          && (event.state.activity as { sessionInstanceId: string }).sessionInstanceId.length > 0
          ? (event.state.activity as { sessionInstanceId: string }).sessionInstanceId
          : undefined))
      : undefined;
    const isSharedGuest = sharedGuest
      || event.sharedGuest === true
      || isSharedGuestTurnEvent(
        event.sessionId,
        stateTurnGeneration !== undefined
          ? {
              ...(stateSessionInstanceId ? { sessionInstanceId: stateSessionInstanceId } : {}),
              sessionTurnGeneration: stateTurnGeneration,
            }
          : undefined,
      )
      || (event.kind === 'message' && Boolean((event.message.agentMeta as { sharedTaskAuthor?: unknown } | undefined)?.sharedTaskAuthor));
    let data: GhostTaskEventData;
    if (event.kind === 'message') {
      const msg = event.message;
      if (msg.role !== 'user' && msg.role !== 'assistant') return;
      if (msg.rowid === undefined) {
        const db = tryGetDbClient();
        if (!db) return;
        void db.queryOne<{ rowid: number }>(
          'SELECT rowid FROM messages WHERE id = ? AND session_id = ? AND rewind_at IS NULL', [msg.id, event.sessionId],
        ).then(row => {
          if (!row || !Number.isSafeInteger(row.rowid) || row.rowid < 1 || db !== tryGetDbClient()) return;
          this.publish({ ...event, message: { ...msg, rowid: row.rowid } }, owner, gateway, ghosts, isSharedGuest);
        }).catch(() => log.warn('committed message cursor lookup failed'));
        return;
      }
      data = { sessionId: event.sessionId, messageId: msg.id, role: msg.role,
        content: taskMessageContent(msg.content), createdAt: msg.createdAt,
        historyCursor: encodeCursor({ createdAt: Date.parse(msg.createdAt), id: msg.id, rowid: msg.rowid }) };
    } else {
      data = { sessionId: event.sessionId, state: taskState(event.state) };
    }
    gateway().publishIndexed(
      ghosts,
      topic,
      event.kind === 'message' ? 'did-message-created' : 'did-task-state-changed',
      data,
      isSharedGuest,
    );
  }
}

function taskState(raw: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of ['status', 'changedAtMs']) if (key in raw) result[key] = raw[key];
  if (raw.activity === null) result.activity = null;
  else if (raw.activity && typeof raw.activity === 'object') {
    const activity = raw.activity as Record<string, unknown>;
    result.activity = Object.fromEntries([
      'sessionId', 'phase', 'currentTurnActive', 'workingPhase', 'recordStatus', 'startedAtMs',
      'lastActivityAtMs', 'attention', 'turnGeneration', 'gracefulStopState', 'source', 'interactionKind',
    ].filter(key => key in activity).map(key => [key, activity[key]]));
  }
  return result;
}

function taskMessageContent(raw: unknown): unknown {
  let parsed = raw;
  if (typeof raw === 'string') { try { parsed = JSON.parse(raw); } catch { return raw; } }
  if (Array.isArray(parsed)) {
    const blockTypes = ['text', 'image', 'image_url', 'file', 'document', 'thinking', 'redacted_thinking'];
    if (!parsed.some(item => blockTypes.includes(item?.type))) return raw;
    return { text: parsed.filter(item => item?.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n') };
  }
  if (!parsed || typeof parsed !== 'object') return raw;
  const record = parsed as Record<string, unknown>;
  const attachments = [...(Array.isArray(record.images) ? record.images : []), ...(Array.isArray(record.files) ? record.files : [])];
  if (!attachments.length) return raw;
  return { ...(typeof record.text === 'string' ? { text: record.text } : {}),
    ...(attachments.length ? { attachments: attachments.map((value, attachment_index) => {
      const item = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      const name = String(item.originalName ?? item.name ?? 'attachment').split(/[\\/]/).pop();
      return { attachment_index, name, ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}) };
    }) } : {}) };
}
