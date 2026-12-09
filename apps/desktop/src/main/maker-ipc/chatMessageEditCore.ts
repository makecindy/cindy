import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BOT_GROUP_EDIT_TEXT_MAX_CHARS, botGroupStopRunEpoch, buildEditedBotGroupContent, type ChatServerApi } from '@cindy/maker-shared/botGroupChat';
import type { ChatHistory } from '@cindy/maker-shared/chat-history';
import type { Execution } from './chatExecutionCore.js';
import { chatId as id, chatOperationId, displayText, type ChatRequest, type Message } from './chatServerGroupCore.js';
import { ChatResponseError, chatRetryDeadline, missingGroupCode, retryableResponse } from './chatServerErrors.js';

type ManualContinue = (groupId: unknown, onSending?: (messageId: string, revision?: number) => void) => Promise<{ ok: true }>;

export function createChatMessageEdits(ports: {
  current(): boolean;
  self(): string;
  resolveRoomId(groupId: string): string | Promise<string>;
  validateRoom(room: string): Promise<unknown>;
  api: ChatRequest;
  postContinue(route: string, body: { operationId: string }, check: () => void): Promise<unknown>;
  changed(room: string): void;
  checkRoomLeases(room: string): void;
  hasSourcePlanning(room: string, sourceId: string): boolean;
  planningContinueFor(room: string, sourceId: string): Promise<void> | undefined;
  retirePlanning(room: string, sourceId: string): void;
  ensureRegistered?(): Promise<void>;
  history?(): ChatHistory | undefined;
  needsHistoryRefresh?(room: string): boolean;
  invalidateMessage?(room: string, messageId: string, threadRootId: string | null | undefined, deleted: boolean): void;
}) {
  const { api, current, changed, resolveRoomId, validateRoom, retirePlanning } = ports;
  const pendingEditReruns = new Map<string, {
    room: string;
    messageId: string;
    clientId: string;
    targetRevision: number;
    continueOpId: string;
    phase: 'patching' | 'waiting_stop' | 'continuing';
    patchInFlight?: boolean;
    inFlightPatch?: Promise<void>;
    expectedText?: string;
    knownExecutionIds: Set<string>;
    manualContinueCount: number;
    createdAt: number;
  }>();
  const inFlightEditContinues = new Map<Promise<void>, { room: string; messageId: string; revision: number }>();
  const editContinuesFor = (room: string, messageId?: string, throughRevision = Infinity) =>
    Array.from(inFlightEditContinues)
      .filter(([, source]) => source.room === room && (messageId === undefined || source.messageId === messageId)
        && source.revision <= throughRevision)
      .map(([done]) => done);
  const inFlightEditPatches = new Map<string, Map<Promise<void>, string>>();
  type ManualContinueSource = { messageId: string; revision?: number };
  const inFlightManualContinues = new Map<string, Set<Promise<ManualContinueSource | undefined>>>();
  const handledEditRerunRevisions = new Map<string, number>();
  const markEditRerunHandled = (key: string, revision: number) => {
    if (revision > (handledEditRerunRevisions.get(key) ?? 0)) handledEditRerunRevisions.set(key, revision);
  };
  const latestObservedEditRevisions = new Map<string, number>();
  let stopGeneration = 0;
  const roomEditStopGenerations = new Map<string, number>();
  const messageEditStopGenerations = new Map<string, number>();
  const pendingEditStops = new Map<string, {
    revision: number;
    appliesToSource: Promise<boolean>;
    preContinueExecutionIds?: ReadonlySet<string>;
    executionIds?: Set<string>;
    createdAt: number;
  }>();
  const messageEditKey = (roomId: string, messageId: string) => `${roomId}:${messageId}`;
  const retirePendingEditReruns = (
    roomId: string,
    messageId: string,
    minRevision = Number.POSITIVE_INFINITY,
    winningKey?: string,
    observedContent?: Message['content'],
  ) => {
    for (const [key, entry] of pendingEditReruns) {
      if (entry.room !== roomId || entry.messageId !== messageId) continue;
      if (entry.targetRevision < minRevision || (winningKey !== undefined && entry.targetRevision === minRevision && key !== winningKey)) {
        pendingEditReruns.delete(key);
        continue;
      }
      if (
        observedContent
        && entry.targetRevision === minRevision
        && entry.phase === 'patching'
        && entry.patchInFlight !== true
        && entry.expectedText !== undefined
      ) {
        const check = buildEditedBotGroupContent(observedContent, entry.expectedText);
        if (!check.ok || !check.unchanged) pendingEditReruns.delete(key);
      }
    }
  };
  const cancelRoomPendingEditReruns = (roomId: string) => {
    roomEditStopGenerations.set(roomId, ++stopGeneration);
    for (const [key, entry] of pendingEditReruns) {
      if (entry.room === roomId) pendingEditReruns.delete(key);
    }
  };
  const cancelMessagePendingEditReruns = (roomId: string, messageId: string) => {
    const key = messageEditKey(roomId, messageId);
    messageEditStopGenerations.set(key, ++stopGeneration);
    retirePendingEditReruns(roomId, messageId);
  };
  const observeEditRevision = (
    roomId: string,
    messageId: string,
    revision: unknown,
    winningKey?: string,
    observedContent?: Message['content'],
  ) => {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) return;
    const key = messageEditKey(roomId, messageId);
    const prev = latestObservedEditRevisions.get(key) ?? 0;
    if (revision > prev) latestObservedEditRevisions.set(key, revision);
    retirePendingEditReruns(roomId, messageId, revision, winningKey, observedContent);
  };

  function onManualContinue(roomId: string, sourceMessageId: string, revision?: number) {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) return;
    markEditRerunHandled(messageEditKey(roomId, sourceMessageId), revision);
    for (const [pendingKey, entry] of pendingEditReruns) {
      if (
        entry.room === roomId
        && entry.messageId === sourceMessageId
        && entry.patchInFlight !== true
        && entry.targetRevision <= revision
      ) {
        pendingEditReruns.delete(pendingKey);
      }
    }
  }
  async function beforeStop(roomId: unknown, scopeInput?: unknown) {
    if (scopeInput !== 'all') {
      const parsed = id.safeParse(roomId);
      if (parsed.success) {
        let room: string;
        try {
          room = await resolveRoomId(parsed.data);
          await validateRoom(room);
        } catch { return; }
        const inFlight = editContinuesFor(room);
        cancelRoomPendingEditReruns(room);
        if (inFlight.length > 0) await Promise.all(inFlight);
      }
    }
  }

  async function continueRound(groupId: unknown, run: ManualContinue, authorized?: Promise<void>) {
    const parsed = id.safeParse(groupId);
    if (!parsed.success) return run(groupId);
    const roomId = resolveRoomId(parsed.data);
    const resolvedRoom = typeof roomId === 'string' ? roomId : await roomId;
    const stopGenAtStart = roomEditStopGenerations.get(resolvedRoom) ?? 0;
    let manualSource: ManualContinueSource | undefined;
    const done = Promise.withResolvers<ManualContinueSource | undefined>();
    const roomSet = inFlightManualContinues.get(resolvedRoom) ?? new Set<Promise<ManualContinueSource | undefined>>();
    roomSet.add(done.promise);
    inFlightManualContinues.set(resolvedRoom, roomSet);
    try {
      if (authorized) await authorized;
      await validateRoom(resolvedRoom);
      while (current()) {
        const waits = [
          ...Array.from(inFlightEditPatches.get(resolvedRoom)?.keys() ?? []),
          ...editContinuesFor(resolvedRoom),
        ];
        if (waits.length === 0) break;
        await Promise.all(waits);
      }
      if ((roomEditStopGenerations.get(resolvedRoom) ?? 0) !== stopGenAtStart) return { ok: true as const };
      return await run(groupId, (messageId, revision) => { manualSource = { messageId, revision }; });
    } finally {
      if (manualSource) {
        for (const entry of pendingEditReruns.values()) {
          if (entry.room === resolvedRoom && entry.messageId === manualSource.messageId
            && (manualSource.revision === undefined || entry.targetRevision === manualSource.revision)) {
            entry.manualContinueCount++;
          }
        }
      }
      roomSet.delete(done.promise);
      if (roomSet.size === 0) inFlightManualContinues.delete(resolvedRoom);
      done.resolve(manualSource);
    }
  }

  async function editMessage(input: unknown): ReturnType<NonNullable<ChatServerApi['editMessage']>> {
    try {
      const i = z.object({
        groupId: id,
        messageId: id,
        text: z.string().max(BOT_GROUP_EDIT_TEXT_MAX_CHARS),
        expectedRevision: z.number().int().positive(),
        clientId: chatOperationId,
        rerunIfActive: z.boolean().optional(),
      }).strict().parse(input);
      const stopGenerationAtStart = stopGeneration;
      const roomId = resolveRoomId(i.groupId);
      const room = typeof roomId === 'string' ? roomId : await roomId;
      const rerunKey = `${room}:${i.messageId}:${i.clientId}`;
      const msgKey = messageEditKey(room, i.messageId);
      const stopRerunsThrough = (revision: number) => {
        markEditRerunHandled(msgKey, revision);
        retirePendingEditReruns(room, i.messageId, revision + 1);
      };
      const matchesExecution = (e: Execution) => e.source_message_id === i.messageId && !e.plan_id;
      const inFlightContinuations = (revision: number): Promise<boolean>[] => {
        const pending = Array.from(inFlightManualContinues.get(room) ?? [], done => done.then(source =>
          source?.messageId === i.messageId && (source.revision === undefined || source.revision === revision)));
        const planner = ports.planningContinueFor(room, i.messageId);
        if (planner) pending.push(planner.then(() => true, () => true));
        for (const done of editContinuesFor(room, i.messageId, revision)) pending.push(done.then(() => true));
        return pending;
      };
      const pendingRerunBaseline = (revision: number) => {
        for (const entry of pendingEditReruns.values()) {
          if (entry.room === room && entry.messageId === i.messageId && entry.targetRevision === revision
            && entry.expectedText?.trim() === i.text.trim()) {
            return entry.knownExecutionIds;
          }
        }
      };
      const baselineAtStopRequest = i.rerunIfActive === false ? pendingRerunBaseline(i.expectedRevision + 1) : undefined;
      const atStopRequest = i.rerunIfActive === false ? inFlightContinuations(i.expectedRevision + 1) : [];
      const stoppedSinceCheck = () => (roomEditStopGenerations.get(room) ?? 0) > stopGenerationAtStart
        || (messageEditStopGenerations.get(msgKey) ?? 0) > stopGenerationAtStart;
      await validateRoom(room);
      if (!ports.self()) await ports.ensureRegistered?.();
      const now = Date.now();
      for (const [key, entry] of pendingEditReruns) {
        if (now - entry.createdAt > 5 * 60_000) pendingEditReruns.delete(key);
      }
      for (const [key, stop] of pendingEditStops) {
        if (now - stop.createdAt > 5 * 60_000) pendingEditStops.delete(key);
      }
      const runPendingEditRerun = async (
        continueOpId: string,
        targetRev: number,
        checkedManualContinueCount?: number,
      ) => {
        const isRerunSuperseded = () => {
          if (stoppedSinceCheck()) return true;
          if ((latestObservedEditRevisions.get(msgKey) ?? 0) > targetRev) return true;
          if ((handledEditRerunRevisions.get(msgKey) ?? 0) >= targetRev) return true;
          const entry = pendingEditReruns.get(rerunKey);
          if (!entry || entry.continueOpId !== continueOpId || entry.targetRevision !== targetRev) return true;
          const cached = ports.history?.()?.cachedMessages<Message>(room).find(m => m.id === i.messageId);
          if (cached && (cached.deleted || (typeof cached.revision === 'number' && cached.revision > targetRev))) {
            return true;
          }
          return false;
        };
        const editRerunSuperseded = new Error('EDIT_RERUN_SUPERSEDED');
        const deadline = Date.now() + 12_000;
        const delays = [150, 250, 400, 500];
        let attempt = 0;
        let rerun: 'restarted' | 'stop_timeout' | 'blocked_by_plan' | 'failed' | 'skipped' = 'stop_timeout';
        while (current()) {
          while (current()) {
            const waits = [
              ...Array.from(pendingEditReruns.values())
                .filter(entry =>
                  entry.room === room
                  && entry.messageId === i.messageId
                  && entry.targetRevision > targetRev
                  && entry.inFlightPatch
                )
                .map(entry => entry.inFlightPatch!),
              ...(inFlightManualContinues.get(room) ? Array.from(inFlightManualContinues.get(room)!) : []),
            ];
            if (waits.length === 0) break;
            await Promise.all(waits);
          }
          if (isRerunSuperseded()) {
            rerun = 'skipped';
            break;
          }
          if (attempt > 0 && Date.now() >= deadline) break;
          const activeEntry = pendingEditReruns.get(rerunKey)!;
          let continueDone: ReturnType<typeof Promise.withResolvers<void>> | undefined;
          let waitMs = 0;
          let done = false;
          try {
            const manualContinueCount = activeEntry.manualContinueCount;
            if (checkedManualContinueCount !== manualContinueCount) {
              const executions = await api<Execution[]>(`/conversations/${room}/executions`);
              if (executions.some(e => matchesExecution(e) && !activeEntry.knownExecutionIds.has(e.id))) {
                rerun = 'skipped';
                break;
              }
              checkedManualContinueCount = manualContinueCount;
              continue;
            }
            continueDone = Promise.withResolvers<void>();
            inFlightEditContinues.set(continueDone.promise, { room, messageId: i.messageId, revision: targetRev });
            activeEntry.phase = 'continuing';
            await ports.postContinue(`/conversations/${room}/messages/${i.messageId}/continue`, { operationId: continueOpId }, () => {
              if (isRerunSuperseded()) throw editRerunSuperseded;
            });
            if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
            rerun = 'restarted';
            changed(room);
            done = true;
          } catch (continueError) {
            if (continueError === editRerunSuperseded) {
              if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
              rerun = 'skipped';
              done = true;
            } else if (continueError instanceof ChatResponseError && continueError.message === 'PLAN_OPEN') {
              if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
              rerun = 'blocked_by_plan';
              done = true;
            } else {
              const waitingStop = continueError instanceof ChatResponseError && continueError.message === 'DISCUSSION_ACTIVE';
              const transient = !(continueError instanceof ChatResponseError) || retryableResponse(continueError);
              if (continueDone && (waitingStop || transient) && pendingEditReruns.get(rerunKey) === activeEntry) {
                activeEntry.phase = 'waiting_stop';
              }
              if (!waitingStop && !transient) {
                if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
                rerun = 'failed';
                done = true;
              } else {
                const currentTime = Date.now();
                const remaining = deadline - currentTime;
                const serverRetryAt = chatRetryDeadline(continueError);
                if (remaining <= 0 || serverRetryAt > deadline) {
                  if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
                  rerun = 'stop_timeout';
                  done = true;
                } else {
                  if (waitingStop) ports.checkRoomLeases(room);
                  const serverWaitMs = serverRetryAt > currentTime ? serverRetryAt - currentTime : 0;
                  waitMs = Math.max(Math.min(delays[Math.min(attempt, delays.length - 1)]!, remaining), serverWaitMs);
                  attempt += 1;
                }
              }
            }
          } finally {
            if (continueDone) {
              inFlightEditContinues.delete(continueDone.promise);
              continueDone.resolve();
            }
          }
          if (done) break;
          checkedManualContinueCount = undefined;
          await new Promise(resolve => setTimeout(resolve, waitMs));
        }
        if (!current() && rerun !== 'restarted') rerun = 'skipped';
        return rerun;
      };
      const mergeEditCache = async (
        seq: string,
        content: Message['content'],
        revision: number,
        deleted = false,
      ) => {
        const cached = ports.history?.()?.cachedMessages<Message>(room).find(m => m.id === i.messageId);
        if (!deleted && cached && (cached.deleted || (typeof cached.revision === 'number' && cached.revision >= revision))) {
          return;
        }
        const patch: Pick<Message, 'id' | 'seq' | 'content' | 'revision'> & { deleted?: boolean } = {
          id: i.messageId,
          seq,
          content,
          revision,
          ...(deleted ? { deleted: true } : {}),
        };
        await ports.history?.()?.mergeMessage(room, patch).catch(() => undefined);
      };
      const source = await api<Message>(`/conversations/${room}/messages/${i.messageId}`);
      const sourceRevision = typeof source.revision === 'number' && Number.isSafeInteger(source.revision) && source.revision > 0
        ? source.revision : 1;
      if (source.deleted) {
        retirePendingEditReruns(room, i.messageId);
        await mergeEditCache(source.seq, source.content, sourceRevision, true);
        ports.invalidateMessage?.(room, i.messageId, source.threadRootId, true);
        changed(room);
        return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
      }
      if (source.origin === 'system') return { ok: false, errorCode: 'SYSTEM_MESSAGE_READ_ONLY' };
      if (source.authorId !== ports.self()) return { ok: false, errorCode: 'AUTHOR_REQUIRED' };
      const currentRevision = sourceRevision;
      observeEditRevision(room, i.messageId, currentRevision, undefined, source.content);
      const built = buildEditedBotGroupContent(source.content, i.text);
      if (currentRevision !== i.expectedRevision) {
        await mergeEditCache(source.seq, source.content, currentRevision, false);
        ports.invalidateMessage?.(room, i.messageId, source.threadRootId, false);
        changed(room);
        if (currentRevision > i.expectedRevision && built.ok && built.unchanged) {
          if (i.rerunIfActive === false) {
            if (currentRevision === i.expectedRevision + 1 && latestObservedEditRevisions.get(msgKey) === currentRevision) {
              const continuations = atStopRequest.concat(inFlightContinuations(currentRevision));
              const preContinueExecutionIds = baselineAtStopRequest ?? pendingRerunBaseline(currentRevision);
              if ((continuations.length || preContinueExecutionIds) && !pendingEditStops.has(rerunKey)) {
                pendingEditStops.set(rerunKey, { revision: currentRevision, createdAt: now, preContinueExecutionIds,
                  appliesToSource: Promise.all(continuations).then(matches => preContinueExecutionIds !== undefined || matches.some(Boolean)),
                });
              }
              retirePlanning(room, i.messageId);
              stopRerunsThrough(currentRevision);
              const stop = pendingEditStops.get(rerunKey);
              if (stop?.revision === currentRevision && await stop.appliesToSource) {
                const executions = await api<Execution[]>(`/conversations/${room}/executions`);
                const active = executions.filter(e => matchesExecution(e) && !stop.preContinueExecutionIds?.has(e.id)
                  && ['queued', 'running', 'needs_input'].includes(e.status));
                stop.executionIds ??= new Set(active.map(e => e.id));
                for (const e of active) {
                  if (!stop.executionIds.has(e.id) || latestObservedEditRevisions.get(msgKey) !== currentRevision) continue;
                  const epoch = botGroupStopRunEpoch(e);
                  const query = epoch === undefined ? '' : `?runEpoch=${epoch}`;
                  await api(`/conversations/${room}/executions/${e.id}/control${query}`, 'POST', {
                    operationId: randomUUID(), action: 'stop',
                  });
                  stop.executionIds.delete(e.id);
                }
                ports.checkRoomLeases(room);
                changed(room);
              }
              if (pendingEditStops.get(rerunKey) === stop) pendingEditStops.delete(rerunKey);
            }
            return { ok: true, revision: currentRevision, unchanged: true };
          }
          const pending = pendingEditReruns.get(rerunKey);
          if (pending?.targetRevision === currentRevision) {
            retirePlanning(room, i.messageId);
            while (current() && !stoppedSinceCheck() && pendingEditReruns.get(rerunKey) === pending) {
              const inFlight = inFlightContinuations(currentRevision);
              if (inFlight.length) {
                await Promise.all(inFlight);
                continue;
              }
              const manualContinueCount = pending.manualContinueCount;
              const executions = await api<Execution[]>(`/conversations/${room}/executions`);
              if (inFlightContinuations(currentRevision).length) continue;
              if (!current() || stoppedSinceCheck() || pendingEditReruns.get(rerunKey) !== pending
                || (handledEditRerunRevisions.get(msgKey) ?? 0) >= currentRevision
                || executions.some(e => matchesExecution(e) && !pending.knownExecutionIds.has(e.id))) break;
              pending.phase = 'waiting_stop';
              ports.checkRoomLeases(room);
              const rerun = await runPendingEditRerun(pending.continueOpId, currentRevision, manualContinueCount);
              if (pendingEditReruns.get(rerunKey) === pending) pendingEditReruns.delete(rerunKey);
              return { ok: true, revision: currentRevision, unchanged: true, rerun };
            }
            if (pendingEditReruns.get(rerunKey) === pending) pendingEditReruns.delete(rerunKey);
          }
          return { ok: true, revision: currentRevision, unchanged: true };
        }
        return {
          ok: false,
          errorCode: 'REVISION_CONFLICT',
          latestRevision: currentRevision,
          latestText: displayText(source),
        };
      }
      if (!built.ok) return { ok: false, errorCode: built.errorCode };
      if (built.unchanged) return { ok: true, revision: currentRevision, unchanged: true };
      let shouldRerun = false;
      let knownExecutionIds = new Set<string>();
      while (current()) {
        const inFlight = inFlightContinuations(currentRevision);
        if (inFlight.length) {
          await Promise.all(inFlight);
          continue;
        }
        if (i.rerunIfActive === false || stoppedSinceCheck()) break;
        const executions = (await api<Execution[]>(`/conversations/${room}/executions`)).filter(matchesExecution);
        if (inFlightContinuations(currentRevision).length) continue;
        if (stoppedSinceCheck()) break;
        knownExecutionIds = new Set(executions.map(e => e.id));
        shouldRerun = ports.hasSourcePlanning(room, i.messageId)
          || executions.some(e => ['queued', 'running'].includes(e.status));
        for (const [key, entry] of pendingEditReruns) {
          if (entry.room !== room || entry.messageId !== i.messageId || entry.targetRevision !== currentRevision
            || entry.phase === 'continuing') continue;
          if ((handledEditRerunRevisions.get(msgKey) ?? 0) < currentRevision
            && !executions.some(e => !entry.knownExecutionIds.has(e.id))) {
            shouldRerun = true;
          } else {
            pendingEditReruns.delete(key);
          }
        }
        break;
      }
      if (!current()) throw new Error('OWNER_CHANGED');
      const targetRevision = currentRevision + 1;
      const existingPending = pendingEditReruns.get(rerunKey);
      const continueOpId = shouldRerun
        ? (existingPending && existingPending.targetRevision === targetRevision
            ? existingPending.continueOpId
            : randomUUID())
        : undefined;
      let releasePatch: (() => void) | undefined;
      const patchDone = new Promise<void>(resolve => { releasePatch = resolve; });
      const roomPatches = inFlightEditPatches.get(room) ?? new Map<Promise<void>, string>();
      roomPatches.set(patchDone, i.messageId);
      inFlightEditPatches.set(room, roomPatches);
      if (i.rerunIfActive === false) stopRerunsThrough(currentRevision);
      if (continueOpId) {
        pendingEditReruns.set(rerunKey, {
          room,
          messageId: i.messageId,
          clientId: i.clientId,
          targetRevision,
          continueOpId,
          phase: 'patching',
          patchInFlight: true,
          inFlightPatch: patchDone,
          expectedText: i.text,
          knownExecutionIds,
          manualContinueCount: 0,
          createdAt: Date.now(),
        });
      } else {
        pendingEditReruns.delete(rerunKey);
      }
      const settlePatchFlight = () => {
        const activePatches = inFlightEditPatches.get(room);
        activePatches?.delete(patchDone);
        if (activePatches && activePatches.size === 0) inFlightEditPatches.delete(room);
        const entry = pendingEditReruns.get(rerunKey);
        if (entry && entry.inFlightPatch === patchDone) {
          entry.patchInFlight = false;
          entry.inFlightPatch = undefined;
        }
        releasePatch?.();
        releasePatch = undefined;
      };
      try {
        const patched = z.object({ id, revision: z.number().int().positive() }).parse(
          await api(`/conversations/${room}/messages/${i.messageId}`, 'PATCH', {
            operationId: i.clientId,
            expectedRevision: i.expectedRevision,
            content: built.content,
          }),
        );
        const alreadySuperseded = (latestObservedEditRevisions.get(msgKey) ?? 0) > patched.revision;
        observeEditRevision(room, i.messageId, patched.revision, continueOpId ? rerunKey : '');
        if (i.rerunIfActive === false) markEditRerunHandled(msgKey, patched.revision);
        retirePlanning(room, i.messageId);
        settlePatchFlight();
        if (!alreadySuperseded) {
          await mergeEditCache(source.seq, built.content, patched.revision, false);
        }
        if (ports.needsHistoryRefresh?.(room)) ports.history?.()?.invalidate(room);
        ports.invalidateMessage?.(room, i.messageId, source.threadRootId, false);
        ports.checkRoomLeases(room);
        changed(room);
        if (!continueOpId) return { ok: true, revision: patched.revision };
        if (alreadySuperseded || stoppedSinceCheck()) {
          if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
          return { ok: true, revision: patched.revision, rerun: 'skipped' };
        }
        while (current() && inFlightManualContinues.get(room)?.size) {
          await Promise.all(Array.from(inFlightManualContinues.get(room)!));
        }
        if ((handledEditRerunRevisions.get(msgKey) ?? 0) >= patched.revision) {
          if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
          return { ok: true, revision: patched.revision, rerun: 'skipped' };
        }
        const pendingEntry = pendingEditReruns.get(rerunKey);
        if (pendingEntry && pendingEntry.continueOpId === continueOpId) {
          pendingEntry.targetRevision = patched.revision;
          pendingEntry.phase = 'waiting_stop';
        }
        const rerun = await runPendingEditRerun(continueOpId, patched.revision);
        if (pendingEditReruns.get(rerunKey)?.continueOpId === continueOpId) pendingEditReruns.delete(rerunKey);
        return { ok: true, revision: patched.revision, rerun };
      } catch (error) {
        if (error instanceof ChatResponseError && error.message === 'REVISION_CONFLICT') {
          pendingEditReruns.delete(rerunKey);
          settlePatchFlight();
          const fresh = await api<Message>(`/conversations/${room}/messages/${i.messageId}`).catch(() => undefined);
          if (fresh) {
            const freshRevision = typeof fresh.revision === 'number' && Number.isSafeInteger(fresh.revision) && fresh.revision > 0 ? fresh.revision : 1;
            if (fresh.deleted) retirePendingEditReruns(room, i.messageId);
            else observeEditRevision(room, i.messageId, freshRevision, undefined, fresh.content);
            await mergeEditCache(fresh.seq, fresh.content, freshRevision, fresh.deleted);
            ports.invalidateMessage?.(room, i.messageId, fresh.threadRootId, fresh.deleted);
            changed(room);
            if (fresh.deleted) return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
            return {
              ok: false,
              errorCode: 'REVISION_CONFLICT',
              latestRevision: freshRevision,
              latestText: displayText(fresh),
            };
          }
          ports.history?.()?.invalidate(room);
          changed(room);
          return { ok: false, errorCode: 'REVISION_CONFLICT' };
        }
        if (error instanceof ChatResponseError && error.message === 'MESSAGE_DELETED') {
          retirePendingEditReruns(room, i.messageId);
          settlePatchFlight();
          ports.invalidateMessage?.(room, i.messageId, source.threadRootId, true);
          ports.history?.()?.invalidate(room);
          changed(room);
          return { ok: false, errorCode: 'MESSAGE_DELETED', latestDeleted: true };
        }
        if (error instanceof ChatResponseError && !retryableResponse(error)) {
          pendingEditReruns.delete(rerunKey);
        }
        settlePatchFlight();
        throw error;
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: error instanceof z.ZodError
          ? 'INVALID_INPUT'
          : error instanceof Error ? missingGroupCode(error.message) : 'REQUEST_FAILED',
      };
    }
  }

  return {
    editMessage, beforeStop, continueRound, onManualContinue, cancelMessagePendingEditReruns,
    observeMessageChange(room: string, messageId: string, deleted: boolean, data?: unknown) {
      retirePlanning(room, messageId);
      if (deleted) return retirePendingEditReruns(room, messageId);
      const update = data as { revision?: unknown; message?: { revision?: unknown; content?: Message['content'] } } | undefined;
      observeEditRevision(room, messageId, update?.revision ?? update?.message?.revision, undefined,
        Array.isArray(update?.message?.content) ? update.message.content : undefined);
    },
    pendingMessageEdits: (room: string, sourceId: string) => Array.from(inFlightEditPatches.get(room) ?? [])
      .filter(([, messageId]) => messageId === sourceId).map(([done]) => done),
    dispose() {
      pendingEditReruns.clear();
      pendingEditStops.clear();
      inFlightEditContinues.clear();
      inFlightEditPatches.clear();
      inFlightManualContinues.clear();
      handledEditRerunRevisions.clear();
      latestObservedEditRevisions.clear();
      roomEditStopGenerations.clear();
      messageEditStopGenerations.clear();
    },
  };
}
