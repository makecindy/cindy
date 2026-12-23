import { createHash } from 'node:crypto';
import { BOT_GROUP_RENDERED_BROADCAST_LABELS, hasLeadingBotGroupMention, prependBotGroupMention } from '@cindy/maker-shared/botGroupMentions';
import {
  botGroupLiveTaskReplyLine, buildBotGroupLiveTaskCard, buildBotGroupQuoteCard, isBotGroupNoReplyText, readBotGroupLiveTaskCard,
  type BotGroupLiveTaskCardLabels, type BotGroupLiveTaskState, type BotGroupLiveTaskView, type BotGroupQuoteView,
} from '../../shared/botGroupChat.js';
import type { BotGroupLaneTerminal, GroupTaskStatusSnapshot } from './botGroupChatService.js';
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
  edit: (roomId: string, messageId: string, actorId: string, body: { operationId: string; expectedRevision: number; content: unknown[] }) =>
    Promise<{ revision?: number } | undefined>;
  readMessage?: (roomId: string, messageId: string) => Promise<{ content: unknown[]; revision?: number; deleted?: boolean; authorId?: string; threadRootId?: string | null } | undefined>;
  refusal: (error: unknown) => { final: boolean; retryAt?: number; gone: boolean };
  readTask?: (taskId: string, options?: { deviceId?: string | null }) => Promise<GroupTaskStatusSnapshot | null | undefined>;
  readRemoteTasks?: (deviceId: string, taskIds: readonly string[]) => Promise<ReadonlyMap<string, GroupTaskStatusSnapshot | null | undefined>>;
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
  const mineLocal = (card: Pick<ChatLiveTaskCardRecord, 'deviceId'>) =>
    !(card.deviceId && deps.deviceId() && card.deviceId !== deps.deviceId());
  const isCompact = (card: Pick<ChatLiveTaskCardRecord, 'statusOnly' | 'presentation'>) =>
    card.statusOnly === true || card.presentation === 'compact';
  const canSyncRemote = () => Boolean(deps.readRemoteTasks);
  const isRemoteActive = (card: ChatLiveTaskCardRecord) =>
    card.state === 'running' || card.state === 'waiting' || card.editRetryAt !== undefined || card.retireOnIdle === true;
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
    reply?: ChatPendingTaskCardRecord['reply']) {
    if (!deps.current()) return;
    try {
      const pending = pendingCards();
      const key = pendingKey(taskId, openerTaskId, reply);
      const existing = pending[key];
      if (existing) {
        const upgrading = existing.reply?.statusOnly === true && reply && reply.statusOnly !== true;
        if (!upgrading) return;
        pending[key] = { ...existing, deviceId, target: target ?? existing.target, reply };
        deps.store().savePendingCards(pending);
        return;
      }
      pending[key] = { taskId, openerTaskId, deviceId, target, createdAt: Date.now(), ...(reply ? { reply } : {}), turns: [], answers: [] };
      deps.store().savePendingCards(pending);
    } catch (error) {
      deps.log?.warn('Pending group task card could not be saved', chatErrorDiagnostic(error));
    }
  }

  function discardPendingByExecution(executionId: string, epoch: number, onlyStatusOnly = false) {
    if (!deps.current()) return;
    try {
      const pending = pendingCards();
      let changed = false;
      for (const [key, card] of Object.entries(pending)) {
        if (card.reply?.executionId !== executionId || card.reply.epoch !== epoch) continue;
        if (onlyStatusOnly && card.reply.statusOnly !== true) continue;
        delete pending[key];
        changed = true;
      }
      if (changed) deps.store().savePendingCards(pending);
    } catch (error) {
      deps.log?.warn('Pending group task card could not be cleared', chatErrorDiagnostic(error));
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
    const newlyAttachedCompact: Array<{ key: string; taskId: string }> = [];
    for (const view of params.tasks) {
      const key = embeddedKey(params.messageId, view.taskId);
      const pendingId = pendingKey(view.taskId, params.openerTaskId, params.execution);
      const entry = pending[pendingId];
      if (entry) pendingByTask.set(view.taskId, { key: pendingId, entry });
      if (cards[key]) continue;
      const compact = view.presentation === 'compact';
      cards[key] = {
        ...view,
        ...(compact ? { requesterName: '', presentation: 'compact' as const, statusOnly: true, prUrl: undefined, summary: undefined } : {}),
        messageId: params.messageId,
        embedded: true,
        allowsTaskReturn: compact ? false : !!entry?.target,
        roomId: params.roomId,
        botId: params.botId,
        threadRootId: params.threadRootId,
        requesterId: compact ? null : params.requesterId,
        openerTaskId: params.openerTaskId,
        ...(!compact && params.quote ? { quote: params.quote } : {}),
        revision: params.revision,
        createdAt: now,
      };
      if (compact) newlyAttachedCompact.push({ key, taskId: view.taskId });
      added = true;
    }
    for (const attached of newlyAttachedCompact) {
      for (const [otherKey, other] of Object.entries(cards)) {
        if (otherKey === attached.key || !isCompact(other)
          || other.roomId !== params.roomId || other.taskId !== attached.taskId) continue;
        if (other.state === 'idle' || other.state === 'failed') {
          delete cards[otherKey];
          added = true;
        } else if (other.retireOnIdle !== true) {
          cards[otherKey] = { ...other, retireOnIdle: true };
          added = true;
        }
      }
    }
    if (added) {
      deps.store().save(cards);
      deps.changed(params.roomId);
    }
    let needsSync = false;
    for (const [taskId, { key, entry }] of pendingByTask) {
      const cardKey = embeddedKey(params.messageId, taskId);
      const stored = deps.store().read()[cardKey];
      if (stored && !isCompact(stored)) {
        const keys = [cardKey];
        for (const [terminal, fromThread] of entry.turns) {
          if (terminal.silent === true) recordTurnOnly(keys, terminal);
          else await deliverTurn(keys, terminal, fromThread);
        }
        for (const terminal of entry.answers) {
          if (terminal.silent !== true) await deliverAnswer(keys, terminal);
        }
      } else if (stored && entry.turns.length) {
        for (const [terminal] of entry.turns) recordTurnOnly([cardKey], terminal);
      }
      if (!deps.current()) return;
      discardPending(key);
      needsSync = true;
    }
    if (needsSync || newlyAttachedCompact.length) void sync(true);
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

  function recordTurnOnly(keys: string[], terminal: BotGroupLaneTerminal) {
    const turn = turnOf(terminal);
    if (!turn) return;
    for (const key of keys) update(key, card => {
      if (card.turns?.includes(turn)) return card;
      return { ...card, turns: [...(card.turns ?? []), turn].slice(-TURNS_KEPT) };
    });
  }

  async function deliverTurn(keys: string[], terminal: BotGroupLaneTerminal, fromThread: boolean) {
    const text = await replyOf(terminal);
    const inputId = terminal.activeInputClientId;
    const sender = !fromThread && text && inputId
      ? await Promise.resolve().then(() => deps.inputSender(terminal.sessionId, inputId)).catch(() => null) : null;
    const line = botGroupLiveTaskReplyLine(text);
    const turn = turnOf(terminal);
    for (const key of keys) update(key, card => {
      if (isCompact(card)) {
        if (!turn || card.turns?.includes(turn)) return card;
        return { ...card, turns: [...(card.turns ?? []), turn].slice(-TURNS_KEPT) };
      }
      if (turn && card.turns?.includes(turn)) return card;
      const next: ChatLiveTaskCardRecord = { ...card, lastLine: line || undefined };
      if (!turn) return next;
      next.turns = [...(card.turns ?? []), turn].slice(-TURNS_KEPT);
      if (!fromThread && text) {
        const op = opOf('task-reply', key, turn);
        if (sender && sender === card.openerTaskId && card.allowsTaskReturn && !resultMentionOf(card))
          next.resultMentionOp = op;
        next.outbox = [...(card.outbox ?? []), { op, kind: 'reply', text }];
      }
      return next;
    });
  }

  async function noteTurn(terminal: BotGroupLaneTerminal, fromThread: boolean) {
    if (!deps.current() || !terminal.sessionId) return;
    if (terminal.silent !== true) {
      await noteAnswer(terminal).catch(error => deps.log?.warn('Group task answer could not be noted', chatErrorDiagnostic(error)));
    }
    if (!deps.current()) return;
    const cards = Object.entries(deps.store().read()).filter(([, card]) => card.taskId === terminal.sessionId && mineLocal(card));
    bufferPending(terminal.sessionId, null, waiting => {
      waiting.turns.push([{ ...terminal, resultText: terminal.silent === true ? '' : terminal.resultText.slice(0, MESSAGE_CHARS) }, fromThread]);
      waiting.turns = waiting.turns.slice(-TURNS_KEPT);
    });
    if (!cards.length) return;
    if (terminal.silent === true) {
      recordTurnOnly(cards.map(([key]) => key), terminal);
      void sync(true);
      return;
    }
    const fullKeys = cards.filter(([, card]) => !isCompact(card)).map(([key]) => key);
    const compactKeys = cards.filter(([, card]) => isCompact(card)).map(([key]) => key);
    if (compactKeys.length) recordTurnOnly(compactKeys, terminal);
    if (fullKeys.length) await deliverTurn(fullKeys, terminal, fromThread);
    void sync(true);
  }

  async function deliverAnswer(keys: string[], terminal: BotGroupLaneTerminal) {
    if (terminal.silent === true) return;
    const text = await replyOf(terminal);
    if (!text) return;
    const turn = turnOf(terminal);
    for (const key of keys) update(key, card => {
      if (isCompact(card) || card.allowsTaskReturn === false) return card;
      const op = opOf('task-result', key, turn);
      return card.outbox?.some(item => item.op === op) || card.answers?.includes(op) ? card
        : { ...card, resultMentionOp: card.embedded ? resultMentionOf(card) ?? op : undefined,
          answers: [...(card.answers ?? []), op].slice(-TURNS_KEPT),
          outbox: [...(card.outbox ?? []), { op, kind: 'result', text, deduplicateRequester: true }] };
    });
  }

  async function noteAnswer(terminal: BotGroupLaneTerminal) {
    if (!terminal.activeInputClientId || terminal.silent === true) return;
    const forOpener = () => Object.entries(deps.store().read())
      .filter(([, card]) => !isCompact(card) && card.openerTaskId === terminal.sessionId && mineLocal(card));
    if (!forOpener().length && !Object.values(pendingCards()).some(card => card.openerTaskId === terminal.sessionId && card.reply?.statusOnly !== true)) return;
    const sender = await deps.inputSender(terminal.sessionId, terminal.activeInputClientId).catch(() => null);
    if (!sender || !deps.current()) return;
    const answered = forOpener().filter(([, card]) => card.taskId === sender);
    bufferPending(sender, terminal.sessionId, waiting => {
      if (waiting.reply?.statusOnly === true) return;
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
      try {
        if ((names || result) && card.embedded && deps.readMessage) {
          const live = await deps.readMessage(card.roomId, messageId);
          if (!deps.current() || deps.store().read()[key]?.outbox?.[0]?.op !== item.op) return;
          if (!live || live.deleted || live.authorId !== card.botId
            || !live.content.some(block => readBotGroupLiveTaskCard(block)?.taskId === card.taskId)) {
            update(key, () => null);
            return;
          }
          threadRootId = result ? live.threadRootId ?? null : live.threadRootId ?? messageId;
        }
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
        update(key, fresh => giveUp ? drop(fresh, refusal.final) : { ...fresh, outbox: fresh.outbox?.map(other => other.op !== item.op ? other
          : { ...other, attempts, retryAt: Math.max(Date.now() + 15_000 * 2 ** (attempts - 1), refusal.retryAt ?? 0) }) });
        if (!giveUp) return;
      }
    }
  }

  let syncPromise: Promise<void> | null = null;
  let syncAgain = false;
  let restingSyncedAt = 0;
  const pokedRemoteTaskIds = new Set<string>();
  const followed = (card: ChatLiveTaskCardRecord) => card.state === 'running' || card.state === 'waiting'
    || !!card.outbox?.length || card.editRetryAt !== undefined || card.retireOnIdle === true;
  const restingDue = () => Date.now() - restingSyncedAt >= RESTING_SYNC_MS - RESTING_SLACK_MS;

  function resolveTaskState(latest: ChatLiveTaskCardRecord, task: GroupTaskStatusSnapshot): BotGroupLiveTaskState {
    if (task.state) return task.state;
    if (task.activeOrQueued) return 'running';
    if (task.archived || (latest.turns?.length ?? 0) > 0 || latest.state !== 'running'
      || Date.now() - latest.createdAt > STARTING_MS) return 'idle';
    return latest.state;
  }

  async function syncPass(soon: boolean) {
    if (!deps.current() || (!deps.readTask && !deps.readRemoteTasks)) return;
    const resting = restingDue();
    if (resting) restingSyncedAt = Date.now();
    const allLocal = soon || resting;
    const pokedRemote = new Set(pokedRemoteTaskIds);
    pokedRemoteTaskIds.clear();
    const snapshot = deps.store().read();
    const localDue: Array<[string, ChatLiveTaskCardRecord]> = [];
    const remoteDue: Array<[string, ChatLiveTaskCardRecord]> = [];
    for (const [key, card] of Object.entries(snapshot)) {
      if (!deps.current()) return;
      if (!isRecent(card)) { update(key, () => null); continue; }
      if (mineLocal(card)) {
        if (!allLocal && !followed(card)) continue;
        localDue.push([key, card]);
      } else if (canSyncRemote() && card.deviceId && (isRemoteActive(card) || pokedRemote.has(card.taskId))) {
        remoteDue.push([key, card]);
      }
    }

    for (const [key, card] of localDue) {
      if (isCompact(card) || !card.outbox?.length) continue;
      if (!deps.current()) return;
      await postOutbox(key);
    }

    const localResults = new Map<string, GroupTaskStatusSnapshot | null | undefined>();
    if (deps.readTask) {
      for (const taskId of new Set(localDue.map(([, card]) => card.taskId))) {
        if (!deps.current()) return;
        const result = await deps.readTask(taskId).catch(() => undefined);
        localResults.set(taskId, result);
      }
    }

    const remoteResults = new Map<string, GroupTaskStatusSnapshot | null | undefined>();
    if (deps.readRemoteTasks && remoteDue.length) {
      if (!deps.current()) return;
      const byDevice = new Map<string, Set<string>>();
      for (const [, card] of remoteDue) {
        if (!card.deviceId) continue;
        const ids = byDevice.get(card.deviceId) ?? new Set<string>();
        ids.add(card.taskId);
        byDevice.set(card.deviceId, ids);
      }
      await Promise.allSettled([...byDevice.entries()].map(async ([deviceId, ids]) => {
        const result = await deps.readRemoteTasks!(deviceId, [...ids]).catch(() => undefined);
        if (!result) return;
        for (const taskId of ids) {
          if (result.has(taskId)) remoteResults.set(`${deviceId}\n${taskId}`, result.get(taskId));
        }
      }));
    }

    type PendingEdit = {
      key: string;
      latest: ChatLiveTaskCardRecord;
      next: BotGroupLiveTaskView;
      retireAfterEdit?: boolean;
    };
    const editsByMessage = new Map<string, PendingEdit[]>();
    for (const [key, card] of [...localDue, ...remoteDue]) {
      const isLocal = mineLocal(card);
      const task = isLocal
        ? localResults.get(card.taskId)
        : card.deviceId ? remoteResults.get(`${card.deviceId}\n${card.taskId}`) : undefined;
      if (task === undefined) continue;
      if (!deps.current()) return;
      if (task === null) { update(key, () => null); continue; }
      const latest = deps.store().read()[key];
      if (!latest) continue;
      const compact = isCompact(latest);
      const resolvedState = resolveTaskState(latest, task);
      if (latest.retireOnIdle === true) {
        if (resolvedState === 'running' || resolvedState === 'waiting') continue;
        if (latest.state === resolvedState) {
          update(key, () => null);
          continue;
        }
      }
      const prUrl = compact ? undefined : task.prUrl ?? latest.prUrl;
      const next: BotGroupLiveTaskView = compact
        ? {
            taskId: latest.taskId,
            deviceId: latest.deviceId,
            title: task.title || latest.title,
            state: resolvedState,
            requesterName: '',
            botName: latest.botName,
            presentation: 'compact',
          }
        : {
            taskId: latest.taskId,
            deviceId: latest.deviceId,
            title: task.title || latest.title,
            state: resolvedState,
            requesterName: latest.requesterName,
            botName: latest.botName,
            ...(prUrl ? { prUrl } : {}),
            ...((resolvedState === 'idle' || resolvedState === 'failed') && latest.lastLine ? { summary: latest.lastLine } : {}),
          };
      if (next.title === latest.title && next.state === latest.state
        && next.prUrl === latest.prUrl && next.summary === latest.summary) continue;
      if (Date.now() < (latest.editRetryAt ?? 0)) continue;
      const messageId = messageIdOf(key, latest);
      const list = editsByMessage.get(messageId) ?? [];
      list.push({ key, latest, next, ...(latest.retireOnIdle === true ? { retireAfterEdit: true } : {}) });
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
        const updatedMap = new Map(group.map(item => [item.key, item]));
        for (const [siblingKey] of siblings) {
          update(siblingKey, fresh => {
            const changedItem = updatedMap.get(siblingKey);
            if (changedItem?.retireAfterEdit) return null;
            return changedItem
              ? { ...fresh, title: changedItem.next.title, state: changedItem.next.state, prUrl: changedItem.next.prUrl,
                summary: changedItem.next.summary, revision: nextRevision, editRetryAt: undefined }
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

  async function sync(soon = false, remoteTaskId?: string) {
    if (remoteTaskId) pokedRemoteTaskIds.add(remoteTaskId);
    if (syncPromise) {
      if (soon || remoteTaskId || restingDue()) syncAgain = true;
      return syncPromise;
    }
    syncPromise = (async () => {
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
        syncPromise = null;
      }
    })();
    return syncPromise;
  }

  function taskReturnTarget(taskId: string, openerTaskId: string): GroupTaskReturnTarget | null {
    if (!deps.current()) return null;
    const local = (deviceId: string | null) => deviceId === null || deviceId === deps.deviceId();
    const pending = Object.values(pendingCards()).find(card =>
      card.taskId === taskId && card.openerTaskId === openerTaskId && card.target && local(card.deviceId));
    if (pending?.target) return pending.target;
    const store = deps.store();
    const card = Object.values(store.read()).find(card => card.taskId === taskId && card.openerTaskId === openerTaskId
      && !isCompact(card) && local(card.deviceId) && isRecent(card) && (card.allowsTaskReturn === true || !card.embedded));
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
    attach, pendingCards, trackPending, discardPendingByExecution, trackPrivateOpener, cardBlock, noteTurn, sync, update,
    tracksTask(taskId: string): boolean {
      return deps.current() && Object.values(deps.store().read()).some(card =>
        card.taskId === taskId && mineLocal(card) && isRecent(card));
    },
    hasFollowedCards(): boolean {
      return deps.current() && (Object.values(deps.store().read()).some(card =>
        isRecent(card) && (mineLocal(card) || (canSyncRemote() && isRemoteActive(card))))
        || Object.values(pendingCards()).some(card => card.reply));
    },
    hasRecentCard(roomId: string, taskId: string): boolean {
      return deps.current() && Object.values(deps.store().read()).some(card =>
        !isCompact(card) && card.roomId === roomId && card.taskId === taskId && isRecent(card));
    },
    isTaskCardOpener(taskId: string, openerTaskId: string): boolean {
      return taskReturnTarget(taskId, openerTaskId) !== null;
    },
    taskReturnTarget,
    ofThread(roomId: string, rootId: string): ChatLiveTaskCardRecord | null {
      const matches = Object.entries(deps.store().read())
        .filter(([key, card]) => !isCompact(card) && messageIdOf(key, card) === rootId && card.roomId === roomId);
      const only = matches.length === 1 ? matches[0]?.[1] : undefined;
      return only && mineLocal(only) ? only : null;
    },
  };
}
