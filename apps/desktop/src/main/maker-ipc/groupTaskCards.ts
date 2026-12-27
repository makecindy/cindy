import { createHash } from 'node:crypto';
import { BOT_GROUP_RENDERED_BROADCAST_LABELS, hasLeadingBotGroupMention, prependBotGroupMention } from '@cindy/maker-shared/botGroupMentions';
import {
  botGroupLiveTaskReplyLine, buildBotGroupLiveTaskCard, buildBotGroupQuoteCard, isBotGroupNoReplyText, readBotGroupLiveTaskCard,
  type BotGroupLiveTaskCardLabels, type BotGroupLiveTaskState, type BotGroupLiveTaskView, type BotGroupQuoteView,
} from '../../shared/botGroupChat.js';
import type { BotGroupLaneTerminal } from './botGroupChatService.js';
import { chatErrorDiagnostic } from './chatServerErrors.js';
import type { chatServerTaskCards, ChatLiveTaskCardRecord, ChatPendingTaskCardRecord } from './chatServerWorkspaces.js';
import type { GroupTaskReturnTarget } from './groupTaskReturn.js';

export interface GroupTaskCardsDeps {
  current: () => boolean;
  store: () => Omit<ReturnType<typeof chatServerTaskCards>, 'removeRoom'> & { removeRoom?: (roomId: string) => void };
  deviceId: () => string | null | undefined;
  post: (roomId: string, actorId: string, body: { operationId: string; content: unknown[]; mentions: string[]; threadRootId?: string }) =>
    Promise<{ id?: string; revision?: number } | undefined>;
  competingMentionLabels: (roomId: string, requesterId: string) => Promise<readonly string[]>;
  resolveTeammateMentions: (roomId: string, speakerId: string, text: string) => Promise<readonly string[]>;
  edit: (roomId: string, messageId: string, actorId: string, body: { operationId: string; expectedRevision: number; content: unknown[] }) =>
    Promise<{ revision?: number } | undefined>;
  readMessage?: (roomId: string, messageId: string) => Promise<{ content: unknown[]; revision?: number; deleted?: boolean; authorId?: string; threadRootId?: string | null } | undefined>;
  refusal: (error: unknown) => { final: boolean; retryAt?: number; gone: boolean; mentionsRefused?: boolean };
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
const MENTION_RESOLVE_ATTEMPTS = 3;
const TURNS_KEPT = 20;
const MESSAGE_CHARS = 16_000;

export function createGroupTaskCards(deps: GroupTaskCardsDeps) {
  const mine = (card: ChatLiveTaskCardRecord) => !(card.deviceId && deps.deviceId() && card.deviceId !== deps.deviceId());
  const cardBlock = (view: BotGroupLiveTaskView) => buildBotGroupLiveTaskCard(view, deps.labels());
  const warn = (message: string) => (error: unknown) => deps.log?.warn(message, { error: error instanceof Error ? error.message : String(error) });
  const messageIdOf = (key: string, card: ChatLiveTaskCardRecord) => card.messageId ?? key;
  const resultMentionOf = (card: ChatLiveTaskCardRecord) =>
    card.resultMentionOp === undefined ? card.answers?.[0] : card.resultMentionOp;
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

  const isRecent = (record: { createdAt: number }) => Date.now() - record.createdAt <= FOLLOW_MS;
  type PendingExecution = Pick<NonNullable<ChatPendingTaskCardRecord['reply']>, 'executionId' | 'epoch'>;
  const pendingKey = (taskId: string, openerTaskId: string, execution?: PendingExecution) =>
    JSON.stringify([taskId, openerTaskId, execution?.executionId, execution?.epoch]);
  function pendingCards() {
    return Object.fromEntries(Object.entries(deps.store().readPendingCards()).filter(([, card]) => isRecent(card)).map(([key, card]) => {
      const taskId = card.taskId ?? card.reply?.taskId ?? key;
      return [pendingKey(taskId, card.openerTaskId, card.reply), { ...card, taskId }] as const;
    }));
  }

  function trackPending(taskId: string, openerTaskId: string, deviceId: string | null, target: GroupTaskReturnTarget | null,
    reply?: ChatPendingTaskCardRecord['reply'], options?: { allowsTaskReturn?: boolean }) {
    if (!deps.current()) return;
    try {
      const pending = pendingCards();
      const key = pendingKey(taskId, openerTaskId, reply);
      if (pending[key]) return;
      pending[key] = { taskId, openerTaskId, deviceId, target, createdAt: Date.now(), ...(reply ? { reply } : {}),
        ...(options?.allowsTaskReturn === false ? { allowsTaskReturn: false } : {}), turns: [], answers: [] };
      deps.store().savePendingCards(pending);
    } catch (error) {
      deps.log?.warn('Pending group task card could not be saved', chatErrorDiagnostic(error));
    }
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

  function discardPending(key: string) {
    const pending = pendingCards();
    if (!pending[key]) return;
    delete pending[key];
    deps.store().savePendingCards(pending);
  }

  async function attach(params: {
    messageId: string;
    revision: number;
    roomId: string;
    botId: string;
    threadRootId: string | null;
    openerTaskId: string;
    execution?: PendingExecution;
    requesterId: string | null;
    quote?: BotGroupQuoteView;
    tasks: readonly BotGroupLiveTaskView[];
  }) {
    if (!deps.current() || !params.tasks.length) return;
    const cards = deps.store().read();
    const now = Date.now();
    const pending = pendingCards();
    const pendingByTask = new Map<string, { key: string; entry: ChatPendingTaskCardRecord }>();
    let added = false;
    for (const view of params.tasks) {
      const key = embeddedKey(params.messageId, view.taskId);
      const pendingId = pendingKey(view.taskId, params.openerTaskId, params.execution);
      const entry = pending[pendingId];
      if (entry) pendingByTask.set(view.taskId, { key: pendingId, entry });
      if (cards[key]) continue;
      cards[key] = {
        ...view,
        messageId: params.messageId,
        embedded: true,
        allowsTaskReturn: entry ? entry.allowsTaskReturn !== false && !!entry.target : false,
        ...(entry?.target && entry.allowsTaskReturn === false ? { returnAuthorized: true } : {}),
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
    }
    if (added) {
      deps.store().save(cards);
      deps.changed(params.roomId);
    }
    for (const [taskId, { key, entry }] of pendingByTask) {
      const keys = [embeddedKey(params.messageId, taskId)];
      for (const [terminal, fromThread] of entry.turns) await deliverTurn(keys, terminal, fromThread);
      for (const terminal of entry.answers) await deliverAnswer(keys, terminal);
      if (!deps.current()) return;
      discardPending(key);
    }
    if (pendingByTask.size) void sync(true);
  }

  async function replyOf(terminal: BotGroupLaneTerminal) {
    if (terminal.outcome === 'error') return deps.labels().states.failed;
    let text = terminal.resultText;
    if (terminal.outcome === 'done' && !text.trim() && terminal.resultMessageClientId)
      text = (await deps.storedReply(terminal.sessionId, terminal.resultMessageClientId).catch(() => null)) ?? '';
    return isBotGroupNoReplyText(text) ? '' : text.trim().slice(0, MESSAGE_CHARS);
  }
  const turnOf = (terminal: BotGroupLaneTerminal) => [terminal.activeInputClientId, terminal.resultMessageClientId].filter(Boolean).join(':');
  const opOf = (kind: 'task-reply' | 'task-result', scopeKey: string, turn: string) =>
    `${kind}:${scopeKey}:${createHash('sha256').update(turn).digest('hex').slice(0, 32)}`.slice(0, 160);

  function bufferPending(taskId: string, openerTaskId: string | null, change: (card: ChatPendingTaskCardRecord) => void) {
    try {
      const pending = pendingCards();
      const matching = Object.values(pending).filter(card => card.taskId === taskId
        && (openerTaskId === null || card.openerTaskId === openerTaskId));
      for (const card of matching) change(card);
      if (matching.length) deps.store().savePendingCards(pending);
    } catch (error) {
      deps.log?.warn('Pending group task result could not be saved', chatErrorDiagnostic(error));
    }
  }

  async function deliverTurn(keys: string[], terminal: BotGroupLaneTerminal, fromThread: boolean) {
    const text = await replyOf(terminal);
    const inputId = terminal.activeInputClientId;
    const sender = !fromThread && text && inputId
      ? await Promise.resolve().then(() => deps.inputSender(terminal.sessionId, inputId)).catch(() => null) : null;
    const line = botGroupLiveTaskReplyLine(text);
    const turn = turnOf(terminal);
    for (const key of keys) update(key, card => {
      if (turn && card.turns?.includes(turn)) return card;
      const next: ChatLiveTaskCardRecord = { ...card, lastLine: line || undefined };
      if (!turn) return next;
      next.turns = [...(card.turns ?? []), turn].slice(-TURNS_KEPT);
      const returnAuthorizedResume = card.allowsTaskReturn === false && card.returnAuthorized === true;
      if (!fromThread && text && (!returnAuthorizedResume || sender === card.openerTaskId)) {
        const op = opOf('task-reply', key, turn);
        if (sender && sender === card.openerTaskId && card.allowsTaskReturn && !resultMentionOf(card))
          next.resultMentionOp = op;
        next.outbox = [...(card.outbox ?? []), { op, kind: 'reply', text, resolveMentions: true }];
      }
      return next;
    });
  }

  async function noteTurn(terminal: BotGroupLaneTerminal, fromThread: boolean) {
    if (!deps.current() || !terminal.sessionId) return;
    await noteAnswer(terminal).catch(error => deps.log?.warn('Group task answer could not be noted', chatErrorDiagnostic(error)));
    if (!deps.current()) return;
    const cards = Object.entries(deps.store().read()).filter(([, card]) => card.taskId === terminal.sessionId && mine(card));
    bufferPending(terminal.sessionId, null, waiting => {
      waiting.turns.push([{ ...terminal, resultText: terminal.resultText.slice(0, MESSAGE_CHARS) }, fromThread]);
      waiting.turns = waiting.turns.slice(-TURNS_KEPT);
    });
    if (!cards.length) return;
    await deliverTurn(cards.map(([key]) => key), terminal, fromThread);
    void sync(true);
  }

  async function deliverAnswer(keys: string[], terminal: BotGroupLaneTerminal) {
    const text = await replyOf(terminal);
    if (!text) return;
    const turn = turnOf(terminal);
    for (const key of keys) update(key, card => {
      if (card.allowsTaskReturn === false && card.returnAuthorized !== true) return card;
      const op = opOf('task-result', key, turn);
      return card.outbox?.some(item => item.op === op) || card.answers?.includes(op) ? card
        : { ...card, resultMentionOp: card.embedded ? resultMentionOf(card) ?? op : undefined,
          answers: [...(card.answers ?? []), op].slice(-TURNS_KEPT),
          outbox: [...(card.outbox ?? []), { op, kind: 'result', text, deduplicateRequester: true, resolveMentions: true }] };
    });
  }

  async function noteAnswer(terminal: BotGroupLaneTerminal) {
    if (!terminal.activeInputClientId) return;
    const forOpener = () => Object.entries(deps.store().read()).filter(([, card]) => card.openerTaskId === terminal.sessionId && mine(card));
    if (!forOpener().length && !Object.values(pendingCards()).some(card => card.openerTaskId === terminal.sessionId)) return;
    const sender = await deps.inputSender(terminal.sessionId, terminal.activeInputClientId).catch(() => null);
    if (!sender || !deps.current()) return;
    const answered = forOpener().filter(([, card]) => card.taskId === sender);
    bufferPending(sender, terminal.sessionId, waiting => {
      waiting.answers.push({ ...terminal, resultText: terminal.resultText.slice(0, MESSAGE_CHARS) });
      waiting.answers = waiting.answers.slice(-TURNS_KEPT);
    });
    if (!answered.length) return;
    await deliverAnswer(answered.map(([key]) => key), terminal);
    void sync(true);
  }

  async function postOutbox(key: string) {
    for (;;) {
      const card = deps.store().read()[key];
      const item = card?.outbox?.[0];
      if (!deps.current() || !card || !item || Date.now() < (item.retryAt ?? 0)) return;
      const messageId = messageIdOf(key, card);
      const drop = (fresh: ChatLiveTaskCardRecord, refused = false) => {
        const outbox = fresh.outbox?.filter(other => other.op !== item.op);
        if (refused && fresh.embedded && resultMentionOf(fresh) === item.op)
          return { ...fresh, outbox, resultMentionOp: outbox?.find(other => other.kind === 'result')?.op ?? null };
        return { ...fresh, outbox };
      };
      const result = item.kind === 'result';
      const names = !!card.requesterId && (card.resultMentionOp ? item.op === card.resultMentionOp : result);
      let threadRootId = result ? card.threadRootId : card.threadRootId ?? messageId;
      let text = item.postText ?? item.text;
      if (names && result && !card.embedded && card.requesterName && item.postText === undefined) {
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
      const requesterMentionsOf = (targetCard: ChatLiveTaskCardRecord) => {
        const targetNames = !!targetCard.requesterId
          && (targetCard.resultMentionOp ? item.op === targetCard.resultMentionOp : result);
        return targetNames && targetCard.requesterId ? [targetCard.requesterId] : [];
      };
      const freezeMentions = (frozen: string[]) => update(key, fresh => ({
        ...fresh,
        outbox: fresh.outbox?.map(other => other.op === item.op ? { ...other, postMentions: frozen } : other),
      }));
      try {
        let activeCard = card;
        let mentions = item.postMentions;
        if (mentions === undefined) {
          const needsResolve = item.resolveMentions === true && item.text.includes('@');
          let teammateMentions: string[] = [];
          if (needsResolve) {
            try {
              teammateMentions = (await deps.resolveTeammateMentions(card.roomId, card.botId, item.text))
                .filter(target => target !== card.botId);
            } catch (resolveError) {
              const resolveRefusal = deps.refusal(resolveError);
              const resolveAttempts = (item.attempts ?? 0) + 1;
              if (!resolveRefusal.final && resolveAttempts < MENTION_RESOLVE_ATTEMPTS) {
                update(key, fresh => ({
                  ...fresh,
                  outbox: fresh.outbox?.map(other => other.op !== item.op ? other
                    : { ...other, attempts: resolveAttempts, retryAt: Math.max(Date.now() + 15_000 * 2 ** (resolveAttempts - 1), resolveRefusal.retryAt ?? 0) }),
                }));
                return;
              }
              deps.log?.warn('Group task mentions could not be resolved', { phase: 'task mentions', ...chatErrorDiagnostic(resolveError) });
            }
            const freshCard = deps.store().read()[key];
            if (!deps.current() || freshCard?.outbox?.[0]?.op !== item.op) return;
            activeCard = freshCard;
          }
          mentions = [...new Set([...requesterMentionsOf(activeCard), ...teammateMentions])];
          if (needsResolve) freezeMentions(mentions);
        }
        const fallbackMentions = requesterMentionsOf(activeCard);
        if ((fallbackMentions.length > 0 || result || mentions.length > 0) && card.embedded && deps.readMessage) {
          const live = await deps.readMessage(card.roomId, messageId);
          if (!deps.current() || deps.store().read()[key]?.outbox?.[0]?.op !== item.op) return;
          if (!live || live.deleted || live.authorId !== card.botId
            || !live.content.some(block => readBotGroupLiveTaskCard(block)?.taskId === card.taskId)) {
            update(key, () => null);
            return;
          }
          threadRootId = result ? live.threadRootId ?? null : live.threadRootId ?? messageId;
        }
        const buildPostBody = (targetMentions: string[]) => ({
          operationId: item.op, mentions: targetMentions,
          ...(threadRootId ? { threadRootId } : {}),
          content: [...(result && card.quote ? [buildBotGroupQuoteCard(card.quote)] : []),
            { type: 'text', text }],
        });
        try {
          await deps.post(card.roomId, card.botId, buildPostBody(mentions));
        } catch (postError) {
          if (!deps.refusal(postError).mentionsRefused
            || !mentions.some(target => !fallbackMentions.includes(target))) throw postError;
          deps.log?.warn('Group task message mentions refused', { phase: 'task mentions', ...chatErrorDiagnostic(postError) });
          if (!deps.current() || deps.store().read()[key]?.outbox?.[0]?.op !== item.op) return;
          mentions = fallbackMentions;
          freezeMentions(mentions);
          await deps.post(card.roomId, card.botId, buildPostBody(mentions));
        }
        update(key, drop);
        deps.changed(card.roomId);
      } catch (error) {
        const refusal = deps.refusal(error);
        const attempts = (item.attempts ?? 0) + 1;
        const giveUp = attempts >= POST_ATTEMPTS || refusal.final;
        if (giveUp) warn('Group task message could not be posted')(error);
        update(key, fresh => giveUp ? drop(fresh, refusal.final) : { ...fresh, outbox: fresh.outbox?.map(other => other.op !== item.op ? other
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
    const pending = Object.values(pendingCards()).find(card =>
      card.taskId === taskId && card.openerTaskId === openerTaskId && card.target && local(card.deviceId));
    if (pending?.target) return pending.target;
    const store = deps.store();
    const card = Object.values(store.read()).find(card => card.taskId === taskId && card.openerTaskId === openerTaskId
      && local(card.deviceId) && isRecent(card) && (card.allowsTaskReturn === true || card.returnAuthorized === true || !card.embedded));
    if (card) return card;
    try {
      const opener = store.readPrivateOpeners()[taskId];
      return opener?.openerTaskId === openerTaskId && isRecent(opener) && local(opener.deviceId) ? opener.target : null;
    } catch (error) {
      deps.log?.warn('Private group task return could not be read', chatErrorDiagnostic(error));
      return null;
    }
  }

  function hasTaskReturnAuthorization(taskId: string): boolean {
    if (Object.values(pendingCards()).some(card => card.taskId === taskId && card.target)) return true;
    if (Object.values(deps.store().read()).some(card => card.taskId === taskId && isRecent(card)
      && (card.allowsTaskReturn === true || card.returnAuthorized === true || !card.embedded))) return true;
    try {
      return Object.entries(deps.store().readPrivateOpeners()).some(([id, opener]) => id === taskId && isRecent(opener));
    } catch {
      return false;
    }
  }

  return {
    attach, pendingCards, trackPending, trackPrivateOpener, cardBlock, noteTurn, sync, update,
    hasFollowedCards(): boolean {
      return deps.current() && (Object.values(deps.store().read()).some(card => mine(card) && isRecent(card))
        || Object.values(pendingCards()).some(card => card.reply));
    },
    hasTaskReturnAuthorization,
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
