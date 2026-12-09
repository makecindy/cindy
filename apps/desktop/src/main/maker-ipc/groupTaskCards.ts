import { createHash } from 'node:crypto';
import { BOT_GROUP_RENDERED_BROADCAST_LABELS, hasLeadingBotGroupMention, prependBotGroupMention } from '@cindy/maker-shared/botGroupMentions';
import {
  botGroupLiveTaskReplyLine, buildBotGroupLiveTaskCard, buildBotGroupQuoteCard, isBotGroupNoReplyText, readBotGroupLiveTaskCard,
  type BotGroupLiveTaskCardLabels, type BotGroupLiveTaskState, type BotGroupLiveTaskView, type BotGroupQuoteView,
} from '../../shared/botGroupChat.js';
import type { BotGroupLaneTerminal } from './botGroupChatService.js';
import { chatErrorDiagnostic } from './chatServerErrors.js';
import type { chatServerTaskCards, ChatLiveTaskCardRecord } from './chatServerWorkspaces.js';
import type { GroupTaskReturnTarget } from './groupTaskReturn.js';

export interface GroupTaskCardsDeps {
  current: () => boolean;
  store: () => ReturnType<typeof chatServerTaskCards>;
  deviceId: () => string | null | undefined;
  post: (roomId: string, actorId: string, body: { operationId: string; content: unknown[]; mentions: string[]; threadRootId?: string }) =>
    Promise<{ id?: string; revision?: number } | undefined>;
  competingMentionLabels: (roomId: string, requesterId: string) => Promise<readonly string[]>;
  edit: (roomId: string, messageId: string, actorId: string, body: { operationId: string; expectedRevision: number; content: unknown[] }) =>
    Promise<{ revision?: number } | undefined>;
  readMessage?: (roomId: string, messageId: string) => Promise<{ content: unknown[]; revision?: number; deleted?: boolean } | undefined>;
  refusal: (error: unknown) => { final: boolean; retryAt?: number; gone: boolean };
  readTask?: (taskId: string) => Promise<{ title: string; state?: BotGroupLiveTaskState; prUrl?: string } | null>;
  inputSender: (sessionId: string, inputClientId: string) => Promise<string | null>;
  storedReply: (sessionId: string, messageClientId: string) => Promise<string | null>;
  labels: () => BotGroupLiveTaskCardLabels;
  changed: (roomId: string) => void;
  log?: { warn: (message: string, meta?: Record<string, unknown>) => void };
}

const FOLLOW_MS = 7 * 24 * 60 * 60_000;
const STARTING_MS = 120_000;
const RESTING_SYNC_MS = 60_000;
const RESTING_SLACK_MS = 1_000;
const POST_ATTEMPTS = 8;
const TURNS_KEPT = 20;
const MESSAGE_CHARS = 16_000;

export function createGroupTaskCards(deps: GroupTaskCardsDeps) {
  const mine = (card: ChatLiveTaskCardRecord) => !(card.deviceId && deps.deviceId() && card.deviceId !== deps.deviceId());
  const cardBlock = (view: BotGroupLiveTaskView) => buildBotGroupLiveTaskCard(view, deps.labels());
  const warn = (message: string) => (error: unknown) => deps.log?.warn(message, { error: error instanceof Error ? error.message : String(error) });
  const messageIdOf = (key: string, card: ChatLiveTaskCardRecord) => card.messageId ?? key;
  const embeddedKey = (messageId: string, taskId: string) => `${messageId}:${taskId}`;

  function resolveKey(cards: Record<string, ChatLiveTaskCardRecord>, keyOrMessageId: string): string | null {
    if (cards[keyOrMessageId]) return keyOrMessageId;
    const matches = Object.entries(cards).filter(([key, card]) => messageIdOf(key, card) === keyOrMessageId);
    return matches.length === 1 ? matches[0]![0] : null;
  }

  function update(keyOrMessageId: string, change: (card: ChatLiveTaskCardRecord) => ChatLiveTaskCardRecord | null) {
    if (!deps.current()) return;
    const cards = deps.store().read();
    const key = resolveKey(cards, keyOrMessageId);
    if (!key) return;
    const card = cards[key];
    if (!card) return;
    const next = change(card);
    if (next) cards[key] = next; else delete cards[key];
    deps.store().save(cards);
  }

  type PendingCard = { openerTaskId: string; deviceId: string | null; target: GroupTaskReturnTarget | null;
    turns: Array<[BotGroupLaneTerminal, boolean]>; answers: BotGroupLaneTerminal[] };
  const posting = new Map<string, PendingCard>();
  const isRecent = (record: { createdAt: number }) => Date.now() - record.createdAt <= FOLLOW_MS;

  function trackPending(taskId: string, openerTaskId: string, deviceId: string | null, target: GroupTaskReturnTarget | null) {
    if (!deps.current() || posting.has(taskId)) return;
    posting.set(taskId, { openerTaskId, deviceId, target, turns: [], answers: [] });
  }

  function trackPrivateOpener(taskId: string, openerTaskId: string, deviceId: string | null, target: GroupTaskReturnTarget) {
    if (!deps.current()) return;
    try {
      const store = deps.store();
      const openers = Object.fromEntries(Object.entries(store.readPrivateOpeners()).filter(([, ref]) => isRecent(ref)));
      openers[taskId] = { openerTaskId, deviceId, target, createdAt: Date.now() };
      store.savePrivateOpeners(openers);
    } catch (error) {
      deps.log?.warn('Private group task return could not be saved', chatErrorDiagnostic(error));
    }
  }

  function discardPending(taskId: string, openerTaskId: string) {
    if (posting.get(taskId)?.openerTaskId === openerTaskId) posting.delete(taskId);
  }

  async function attach(params: {
    messageId: string;
    revision: number;
    roomId: string;
    botId: string;
    threadRootId: string | null;
    openerTaskId: string;
    requesterId: string | null;
    quote?: BotGroupQuoteView;
    tasks: readonly BotGroupLiveTaskView[];
  }) {
    if (!deps.current() || !params.tasks.length) return;
    const cards = deps.store().read();
    const now = Date.now();
    const pendingByTask = new Map<string, PendingCard>();
    let added = false;
    for (const view of params.tasks) {
      const key = embeddedKey(params.messageId, view.taskId);
      if (cards[key]) continue;
      const pending = posting.get(view.taskId);
      const ownsPending = pending?.openerTaskId === params.openerTaskId;
      cards[key] = {
        ...view,
        messageId: params.messageId,
        embedded: true,
        allowsTaskReturn: ownsPending && pending.target !== null,
        roomId: params.roomId,
        botId: params.botId,
        threadRootId: params.threadRootId,
        requesterId: params.requesterId,
        openerTaskId: params.openerTaskId,
        ...(params.quote ? { quote: params.quote } : {}),
        revision: params.revision,
        createdAt: now,
      };
      added = true;
      if (ownsPending) pendingByTask.set(view.taskId, pending);
    }
    if (!added) return;
    deps.store().save(cards);
    for (const taskId of pendingByTask.keys()) discardPending(taskId, params.openerTaskId);
    deps.changed(params.roomId);
    if (pendingByTask.size) {
      for (const pending of pendingByTask.values()) {
        for (const [terminal, fromThread] of pending.turns) {
          await noteTurn(terminal, fromThread, true).catch(warn('Group task card turn could not be noted'));
        }
        for (const terminal of pending.answers) {
          await noteAnswer(terminal).catch(warn('Group task answer could not be noted'));
        }
      }
      void sync(true);
    }
  }

  async function post(card: {
    executionId: string; roomId: string; botId: string; threadRootId: string | null;
    taskId: string; openerTaskId: string; deviceId: string | null; title: string; requesterName: string; botName: string;
    quote: Promise<BotGroupQuoteView | undefined>; requesterId: string | null;
  }) {
    if (!deps.current()) return;
    const view: BotGroupLiveTaskView = { taskId: card.taskId, deviceId: card.deviceId ?? deps.deviceId() ?? null, title: card.title,
      state: 'running', requesterName: card.requesterName, botName: card.botName };
    const pending: PendingCard = { openerTaskId: card.openerTaskId, deviceId: view.deviceId,
      target: { roomId: card.roomId, botId: card.botId, requesterId: card.requesterId }, turns: [], answers: [] };
    posting.set(card.taskId, pending);
    let saved = false;
    try {
      const quote = await card.quote.catch(() => undefined);
      const body = { operationId: `task-card:${card.executionId}:${card.taskId}`.slice(0, 160),
        content: [cardBlock(view)], mentions: [], ...(card.threadRootId ? { threadRootId: card.threadRootId } : {}) };
      let posted: { id?: string; revision?: number } | undefined;
      for (let attempt = 1; ; attempt++) {
        try { posted = await deps.post(card.roomId, card.botId, body); break; } catch (error) {
          const refusal = deps.refusal(error);
          if (refusal.final || attempt >= POST_ATTEMPTS || !deps.current()) throw error;
          const wait = Math.max(15_000 * 2 ** (attempt - 1), (refusal.retryAt ?? 0) - Date.now());
          await new Promise(resolve => setTimeout(resolve, wait));
          if (!deps.current()) return;
        }
      }
      if (!deps.current() || typeof posted?.id !== 'string') return;
      const cards = deps.store().read();
      cards[posted.id] = { ...view, roomId: card.roomId, botId: card.botId, threadRootId: card.threadRootId, requesterId: card.requesterId,
        openerTaskId: card.openerTaskId, ...(quote ? { quote } : {}), revision: posted.revision ?? 1, createdAt: Date.now() };
      deps.store().save(cards);
      saved = true;
      deps.changed(card.roomId);
    } catch (error) {
      warn('Group task card could not be posted')(error);
    } finally {
      for (const [terminal, fromThread] of pending.turns) await noteTurn(terminal, fromThread, true).catch(warn('Group task card turn could not be noted'));
      if (posting.get(card.taskId) === pending) posting.delete(card.taskId);
      if (saved) for (const terminal of pending.answers) await noteAnswer(terminal).catch(warn('Group task answer could not be noted'));
    }
  }

  async function replyOf(terminal: BotGroupLaneTerminal) {
    let text = terminal.resultText;
    if (terminal.outcome === 'done' && !text.trim() && terminal.resultMessageClientId)
      text = (await deps.storedReply(terminal.sessionId, terminal.resultMessageClientId).catch(() => null)) ?? '';
    return isBotGroupNoReplyText(text) ? '' : text.trim().slice(0, MESSAGE_CHARS);
  }
  const turnOf = (terminal: BotGroupLaneTerminal) => [terminal.activeInputClientId, terminal.resultMessageClientId].filter(Boolean).join(':');
  const opOf = (kind: 'task-reply' | 'task-result', scopeKey: string, turn: string) =>
    `${kind}:${scopeKey}:${createHash('sha256').update(turn).digest('hex').slice(0, 32)}`.slice(0, 160);

  async function noteTurn(terminal: BotGroupLaneTerminal, fromThread: boolean, replay = false) {
    if (!deps.current() || !terminal.sessionId) return;
    if (!replay) await noteAnswer(terminal);
    const waiting = replay ? undefined : posting.get(terminal.sessionId);
    if (waiting) { waiting.turns.push([{ ...terminal }, fromThread]); return; }
    const cards = Object.entries(deps.store().read()).filter(([, card]) => card.taskId === terminal.sessionId && mine(card));
    if (!cards.length) return;
    const text = await replyOf(terminal);
    const line = botGroupLiveTaskReplyLine(text);
    const turn = turnOf(terminal);
    for (const [key] of cards) update(key, card => {
      if (turn && card.turns?.includes(turn)) return card;
      const next: ChatLiveTaskCardRecord = { ...card, lastLine: line || undefined };
      if (!turn) return next;
      next.turns = [...(card.turns ?? []), turn].slice(-TURNS_KEPT);
      if (!fromThread && text) next.outbox = [...(card.outbox ?? []), { op: opOf('task-reply', key, turn), kind: 'reply', text }];
      return next;
    });
    void sync(true);
  }

  async function noteAnswer(terminal: BotGroupLaneTerminal) {
    const turn = turnOf(terminal);
    if (!turn || !terminal.activeInputClientId) return;
    const forOpener = () => Object.entries(deps.store().read()).filter(([, card]) => card.openerTaskId === terminal.sessionId && mine(card));
    const cards = forOpener();
    const hasPending = [...posting.values()].some(card => card.openerTaskId === terminal.sessionId);
    if (!cards.length && !hasPending) return;
    const sender = await deps.inputSender(terminal.sessionId, terminal.activeInputClientId).catch(() => null);
    if (!sender || !deps.current()) return;
    const answered = (hasPending ? forOpener() : cards).filter(([, card]) => card.taskId === sender);
    if (!answered.length) {
      const pending = posting.get(sender);
      if (pending?.openerTaskId === terminal.sessionId) pending.answers.push({ ...terminal });
      return;
    }
    const text = await replyOf(terminal);
    if (!text) return;
    for (const [key] of answered) update(key, card => {
      const op = opOf('task-result', key, turn);
      return card.outbox?.some(item => item.op === op) || card.answers?.includes(op) ? card
        : { ...card, answers: [...(card.answers ?? []), op].slice(-TURNS_KEPT),
          outbox: [...(card.outbox ?? []), { op, kind: 'result', text, deduplicateRequester: true }] };
    });
    void sync(true);
  }

  async function postOutbox(key: string) {
    for (;;) {
      const card = deps.store().read()[key];
      const item = card?.outbox?.[0];
      if (!deps.current() || !card || !item || Date.now() < (item.retryAt ?? 0)) return;
      const messageId = messageIdOf(key, card);
      const drop = (fresh: ChatLiveTaskCardRecord) => ({ ...fresh, outbox: fresh.outbox?.filter(other => other.op !== item.op) });
      const result = item.kind === 'result';
      const names = result && !!card.requesterId;
      const threadRootId = result ? card.threadRootId : card.threadRootId ?? messageId;
      let text = item.postText ?? item.text;
      if (names && card.requesterName && item.postText === undefined) {
        if (!item.deduplicateRequester) {
          text = `@${card.requesterName} ${item.text}`;
        } else {
          const needsRoster = item.text.trim().length > card.requesterName.trim().length + 1
            && hasLeadingBotGroupMention(item.text, card.requesterName);
          const labels = needsRoster ? [
            ...BOT_GROUP_RENDERED_BROADCAST_LABELS,
            ...await deps.competingMentionLabels(card.roomId, card.requesterId!).catch(() => []),
          ] : [];
          text = prependBotGroupMention(item.text, card.requesterName, labels);
          if (!deps.current() || deps.store().read()[key]?.outbox?.[0]?.op !== item.op) return;
          update(key, fresh => ({ ...fresh, outbox: fresh.outbox?.map(other => other.op === item.op ? { ...other, postText: text } : other) }));
        }
      }
      try {
        await deps.post(card.roomId, card.botId, {
          operationId: item.op, mentions: names ? [card.requesterId!] : [],
          ...(threadRootId ? { threadRootId } : {}),
          content: [...(result && card.quote ? [buildBotGroupQuoteCard(card.quote)] : []),
            { type: 'text', text }],
        });
        update(key, drop);
        deps.changed(card.roomId);
      } catch (error) {
        const refusal = deps.refusal(error);
        const attempts = (item.attempts ?? 0) + 1;
        const giveUp = attempts >= POST_ATTEMPTS || refusal.final;
        if (giveUp) warn('Group task message could not be posted')(error);
        update(key, fresh => giveUp ? drop(fresh) : { ...fresh, outbox: fresh.outbox?.map(other => other.op !== item.op ? other
          : { ...other, attempts, retryAt: Math.max(Date.now() + 15_000 * 2 ** (attempts - 1), refusal.retryAt ?? 0) }) });
        if (!giveUp) return;
      }
    }
  }

  let syncing = false;
  let syncAgain = false;
  let restingSyncedAt = 0;
  const followed = (card: ChatLiveTaskCardRecord) => card.state === 'running' || card.state === 'waiting'
    || !!card.outbox?.length || card.editRetryAt !== undefined;
  const restingDue = () => Date.now() - restingSyncedAt >= RESTING_SYNC_MS - RESTING_SLACK_MS;

  async function syncPass(soon: boolean) {
    if (!deps.current() || !deps.readTask) return;
    const resting = restingDue();
    if (resting) restingSyncedAt = Date.now();
    const all = soon || resting;
    type PendingEdit = {
      key: string;
      latest: ChatLiveTaskCardRecord;
      next: BotGroupLiveTaskView;
    };
    const editsByMessage = new Map<string, PendingEdit[]>();
    for (const [key, card] of Object.entries(deps.store().read())) {
      if (!deps.current()) return;
      if (!isRecent(card)) { update(key, () => null); continue; }
      if (!mine(card) || !all && !followed(card)) continue;
      await postOutbox(key);
      const task = await deps.readTask(card.taskId).catch(() => undefined);
      if (task === undefined) continue;
      if (task === null) { update(key, () => null); continue; }
      const latest = deps.store().read()[key];
      if (!latest) continue;
      const state = task.state ?? (latest.state === 'running' && Date.now() - latest.createdAt > STARTING_MS ? 'idle' : latest.state);
      const prUrl = task.prUrl ?? latest.prUrl;
      const next: BotGroupLiveTaskView = { taskId: latest.taskId, deviceId: latest.deviceId, title: task.title || latest.title, state,
        requesterName: latest.requesterName, botName: latest.botName, ...(prUrl ? { prUrl } : {}),
        ...((state === 'idle' || state === 'failed') && latest.lastLine ? { summary: latest.lastLine } : {}) };
      if (next.title === latest.title && next.state === latest.state && next.prUrl === latest.prUrl && next.summary === latest.summary) continue;
      if (Date.now() < (latest.editRetryAt ?? 0)) continue;
      const messageId = messageIdOf(key, latest);
      const list = editsByMessage.get(messageId) ?? [];
      list.push({ key, latest, next });
      editsByMessage.set(messageId, list);
    }

    for (const [messageId, group] of editsByMessage) {
      if (!deps.current() || !group.length) return;
      const allCards = deps.store().read();
      const siblings = Object.entries(allCards).filter(([key, card]) => messageIdOf(key, card) === messageId);
      const lead = group[0]!.latest;
      const isEmbedded = group.some(item => item.latest.embedded === true) || siblings.length > 1;
      let expectedRevision = Math.max(...siblings.map(([, card]) => card.revision), lead.revision);
      let nextContent: unknown[];
      if (isEmbedded) {
        if (!deps.readMessage) {
          for (const item of group) update(item.key, fresh => ({ ...fresh, editRetryAt: Date.now() + 15_000 }));
          continue;
        }
        const live = await deps.readMessage(lead.roomId, messageId).catch(() => undefined);
        if (!deps.current()) return;
        if (live?.deleted) {
          for (const [siblingKey] of siblings) update(siblingKey, () => null);
          continue;
        }
        if (!live || !Array.isArray(live.content)) {
          for (const item of group) update(item.key, fresh => ({ ...fresh, editRetryAt: Date.now() + 15_000 }));
          continue;
        }
        const updatesByTaskId = new Map(group.map(item => [item.next.taskId, item.next]));
        let replaced = false;
        nextContent = live.content.map(block => {
          const parsed = readBotGroupLiveTaskCard(block);
          const updated = parsed ? updatesByTaskId.get(parsed.taskId) : undefined;
          if (!updated) return block;
          replaced = true;
          return cardBlock(updated);
        });
        if (!replaced) {
          for (const [siblingKey] of siblings) update(siblingKey, () => null);
          continue;
        }
        if (typeof live.revision === 'number' && Number.isInteger(live.revision) && live.revision > 0) {
          expectedRevision = live.revision;
        }
      } else {
        nextContent = [cardBlock(group[0]!.next)];
      }
      try {
        const edited = await deps.edit(lead.roomId, messageId, lead.botId,
          { operationId: `task-card:${messageId}:${expectedRevision}`, expectedRevision, content: nextContent });
        const nextRevision = edited?.revision ?? expectedRevision + 1;
        const updatedMap = new Map(group.map(item => [item.key, item.next]));
        for (const [siblingKey] of siblings) {
          update(siblingKey, fresh => {
            const changedView = updatedMap.get(siblingKey);
            return changedView
              ? { ...fresh, title: changedView.title, state: changedView.state, prUrl: changedView.prUrl,
                summary: changedView.summary, revision: nextRevision, editRetryAt: undefined }
              : { ...fresh, revision: nextRevision };
          });
        }
        deps.changed(lead.roomId);
      } catch (error) {
        const refusal = deps.refusal(error);
        if (refusal.gone) {
          for (const [siblingKey] of siblings) update(siblingKey, () => null);
        } else {
          const retryAt = Math.max(Date.now() + 15_000, refusal.retryAt ?? 0);
          for (const item of group) update(item.key, fresh => ({ ...fresh, editRetryAt: retryAt }));
        }
      }
    }
  }

  async function sync(soon = false) {
    if (syncing) { if (soon || restingDue()) syncAgain = true; return; }
    syncing = true;
    try {
      do {
        syncAgain = false;
        try {
          await syncPass(soon);
        } catch (error) {
          deps.log?.warn('Group task cards could not be refreshed', { phase: 'task cards', ...chatErrorDiagnostic(error) });
        }
        soon = true;
      } while (syncAgain);
    } finally {
      syncing = false;
    }
  }

  function taskReturnTarget(taskId: string, openerTaskId: string): GroupTaskReturnTarget | null {
    if (!deps.current()) return null;
    const local = (deviceId: string | null) => deviceId === null || deviceId === deps.deviceId();
    const pending = posting.get(taskId);
    if (pending?.openerTaskId === openerTaskId && pending.target && local(pending.deviceId)) return pending.target;
    const store = deps.store();
    const card = Object.values(store.read()).find(card => card.taskId === taskId && card.openerTaskId === openerTaskId
      && local(card.deviceId) && isRecent(card) && (card.allowsTaskReturn === true || !card.embedded));
    if (card) return card;
    try {
      const opener = store.readPrivateOpeners()[taskId];
      return opener?.openerTaskId === openerTaskId && isRecent(opener) && local(opener.deviceId) ? opener.target : null;
    } catch (error) {
      deps.log?.warn('Private group task return could not be read', chatErrorDiagnostic(error));
      return null;
    }
  }

  return {
    post, attach, trackPending, trackPrivateOpener, discardPending, cardBlock, noteTurn, sync, update,
    hasFollowedCards(): boolean {
      return deps.current() && Object.values(deps.store().read()).some(card => mine(card) && isRecent(card));
    },
    hasRecentCard(roomId: string, taskId: string): boolean {
      return deps.current() && Object.values(deps.store().read()).some(card =>
        card.roomId === roomId && card.taskId === taskId && isRecent(card));
    },
    isTaskCardOpener(taskId: string, openerTaskId: string): boolean {
      return taskReturnTarget(taskId, openerTaskId) !== null;
    },
    taskReturnTarget,
    ofThread(roomId: string, rootId: string): ChatLiveTaskCardRecord | null {
      const matches = Object.entries(deps.store().read())
        .filter(([key, card]) => messageIdOf(key, card) === rootId && card.roomId === roomId);
      const only = matches.length === 1 ? matches[0]?.[1] : undefined;
      return only && mine(only) ? only : null;
    },
  };
}
