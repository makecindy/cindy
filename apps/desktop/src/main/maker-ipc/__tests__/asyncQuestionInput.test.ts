import {
  persistAskUserQuestionAttachments,
  sanitizeAskUserDecisionForBroadcast,
  validateAskUserQuestionAttachments,
} from '../askUserQuestionAttachments';
import {
  channelQuestionAnswerOrigin,
  guestImQuestionOrigin,
  GuestQuestionOwner,
  questionDispatchGuard,
  hasChannelQuestionRoute,
  hasTelegramQuestionRoute,
  inheritTelegramQuestionRetry,
  ownerDirectImOrigin,
  telegramQuestionAnswerOrigin,
  telegramQuestionOrigin,
} from '../telegramQuestionReply';
import { queuedDeviceInputOrigin, stampTrustedDesktopQueuedOrigin } from '../queuedInputOrigin';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue';
import type { SendOrigin } from '@cindy/maker-core';
import { createAsyncQuestionInputDispatcher, submitIpcQuestionAnswer } from '../asyncQuestionInput';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { expect, it, vi } from 'vitest';
import {
  ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX,
  formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement,
  isAnsweredAsyncQuestionClientId,
} from '@cindy/maker-shared/interaction';

function harness(ownedInput?: (sessionId: string, clientId: string) => { live(): boolean; stop(): Promise<void> }, id = 'task', currentOrigin: SendOrigin | null = null) {
  let paused = false;
  const generation = 1;
  let held = false;
  let uncertain = false;
  const inputBoundary = new AbortController();
  const session = { id, getTurnGeneration: () => 3, getCurrentTurnOrigin: () => currentOrigin };
  const coordinator = {
    ownQuestionInput: ownedInput,
    ensureQueueRestored: vi.fn(async () => {}),
    isExecutionPaused: () => held,
    getProjection: () => ({ queuePaused: paused }),
    getGeneration: () => generation,
    getInputAbortSignal: () => inputBoundary.signal,
    isPausedForUncertainDelivery: () => uncertain,
    steerControlInput: vi.fn(async (_id: string, _item: unknown, _turn: { beforeMutation(): Promise<void> }) => 'not-attempted'),
    enqueue: vi.fn(), resume: vi.fn(),
  };
  const build = vi.fn(async (params: { message: string }) => ({ ...params, text: params.message }));
  const noteAsyncQuestionReplyClientId = vi.fn();
  const noteUserAnswer = vi.fn();
  const run = createAsyncQuestionInputDispatcher({
    maker: { getSessionMeta: async () => ({}), getSession: () => session } as never,
    inputCoordinator: coordinator as never, buildSessionControlInputItem: build as never,
    noteAsyncQuestionReplyClientId, noteUserAnswer,
  });
  return { session, coordinator, build, noteAsyncQuestionReplyClientId, noteUserAnswer, run: (text = 'Answer', origin?: SendOrigin, attachments?: unknown[]) => run(session as never, text, new AbortController().signal, 'q1', '> Q?\n\nAnswer', origin ?? null, attachments as never),
    pause: () => { paused = true; }, stop: () => { inputBoundary.abort(); paused = true; }, hold: () => { held = true; }, uncertainPause: () => { paused = true; uncertain = true; } };
}

it.each(['live', 'finished'])('retires only a live transferred answer (%s)', async state => {
  const stop = vi.fn(async () => {});
  const ownedInput = vi.fn(() => ({ live: () => state !== 'finished', stop }));
  const h = harness(ownedInput);
  const owner = new GuestQuestionOwner();
  const origin = guestImQuestionOrigin(undefined, owner);
  await h.run('answer', origin);
  expect(ownedInput).toHaveBeenCalledWith('task', h.coordinator.enqueue.mock.calls[0][1].clientId);
  await owner.retire();
  await owner.retire();
  expect(stop).toHaveBeenCalledTimes(state === 'finished' ? 0 : 1);
  await expect(h.run('late', origin)).rejects.toThrow('Question session changed');
  expect(h.coordinator.enqueue).toHaveBeenCalledOnce();
});

it.each(['steered', 'queued'])('does not replay or unpause a %s answer', async (outcome) => {
  const h = harness();
  h.coordinator.steerControlInput.mockImplementation(async () => { h.pause(); return outcome; });
  await h.run();
  expect(h.coordinator.steerControlInput).toHaveBeenCalledWith(
    'task', expect.objectContaining({ touchUserSend: true }), expect.anything(),
  );
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
  expect(h.coordinator.resume).not.toHaveBeenCalled();
  expect(h.noteAsyncQuestionReplyClientId).toHaveBeenCalledWith(
    'q1',
    expect.stringMatching(/^question-reply:answered:q1:/),
  );
  expect(h.noteUserAnswer).toHaveBeenCalledWith('task', expect.stringMatching(/^question-reply:answered:q1:/));
});

type AnswerSource = 'desktop window' | 'phone' | 'channel card' | 'shared-task guest';
const taskOrigins: Record<string, () => SendOrigin | null> = {
  'desktop': () => null,
  'IM owner private chat': () => ownerDirectImOrigin({ kind: 'user', surface: 'im' }),
  'IM group chat': () => ({ kind: 'user', surface: 'im' }),
  'IM guest': () => guestImQuestionOrigin(),
  'Telegram private chat': () => telegramQuestionOrigin(() => {}),
  'Telegram group chat': () => telegramQuestionOrigin(() => {}, undefined, { group: true }),
  'Feishu official private chat': () => channelQuestionAnswerOrigin({ kind: 'user' }, () => {}, true),
  'Feishu official group chat': () => channelQuestionAnswerOrigin({ kind: 'user' }, () => {}, false),
};
const ownerPrivateChats = new Set(['IM owner private chat', 'Telegram private chat', 'Feishu official private chat']);

async function answerFrom(source: AnswerSource, origin: SendOrigin | null) {
  const session = { id: 'task', getTurnGeneration: () => 3, getCurrentTurnOrigin: () => null } as Record<string, unknown>;
  const noteUserAnswer = vi.fn();
  const delivered = vi.fn();
  const run = createAsyncQuestionInputDispatcher({
    maker: { getSessionMeta: async () => ({}), getSession: () => session } as never,
    inputCoordinator: {
      ensureQueueRestored: async () => {}, isExecutionPaused: () => false, getProjection: () => ({ queuePaused: false }),
      getGeneration: () => 1, getInputAbortSignal: () => new AbortController().signal, isPausedForUncertainDelivery: () => false,
      steerControlInput: async () => 'queued', enqueue: vi.fn(), resume: vi.fn(),
    } as never,
    buildSessionControlInputItem: (async (params: { message: string }) => ({ ...params, text: params.message, createOpts: { workingDir: '/repo' } })) as never,
    noteAsyncQuestionReplyClientId: delivered, noteUserAnswer,
  });
  const answer = () => run(session as never, 'Answer', new AbortController().signal, 'q1', '> Q?\n\nAnswer', origin);
  session.submitAsyncQuestionAnswer = answer;
  const decision = { kind: 'ask_user_question', answers: { 'Q?': 'Answer' } } as never;
  if (source === 'desktop window') await submitIpcQuestionAnswer(session as never, 'q1', decision, true);
  else if (source === 'phone') await runDeviceLinkInvokeContext({ controllerDeviceId: 'own-phone', channel: 'maker', controllerPlatform: 'ios' }, answer);
  else if (source === 'shared-task guest') await runDeviceLinkInvokeContext({ controllerDeviceId: 'guest-phone', channel: 'maker', controllerPlatform: 'ios',
    sharedTask: { isCurrent: () => true, authorize: () => true, author: { sessionId: 'task', sharedTaskId: 'shared' } } as never }, answer);
  else await answer();
  expect(delivered).toHaveBeenCalledTimes(1);
  return noteUserAnswer.mock.calls.length > 0;
}

it.each((['desktop window', 'phone', 'channel card', 'shared-task guest'] as const).flatMap(source => Object.keys(taskOrigins)
  .filter(task => !(source === 'channel card' && task === 'desktop'))
  .map(task => [source, task, source === 'shared-task guest' ? false : source === 'channel card' ? ownerPrivateChats.has(task) : true] as const),
))('clears the restored reminder for an answer from the %s to a task started from %s: %s', async (source, task, clears) => {
  expect(await answerFrom(source, taskOrigins[task]())).toBe(clears);
});

it('tracks the owner\'s answer for its task before delivery, and never a guest IM answer', async () => {
  const own = harness();
  await own.run();
  expect(own.noteUserAnswer.mock.calls).toEqual([['task', own.coordinator.enqueue.mock.calls[0][1].clientId]]);
  const telegramOwner = harness();
  await telegramOwner.run('Answer', telegramQuestionOrigin(() => {}));
  expect(telegramOwner.noteUserAnswer).toHaveBeenCalledTimes(1);
  const guest = harness();
  await guest.run('Answer', guestImQuestionOrigin());
  expect(guest.noteUserAnswer).not.toHaveBeenCalled();
  const channel = harness();
  await channel.run('Answer', channelQuestionAnswerOrigin({ kind: 'user', surface: 'im' }, () => {}));
  expect(channel.noteUserAnswer).not.toHaveBeenCalled();
  const feishuOwner = harness();
  await feishuOwner.run('Answer', channelQuestionAnswerOrigin({ kind: 'user', surface: 'im' }, () => {}, true));
  expect(feishuOwner.noteUserAnswer).toHaveBeenCalledTimes(1);
});

it('admits one member session across answers, aborts and later submissions', async () => {
  const owner = new GuestQuestionOwner();
  const origin = guestImQuestionOrigin(undefined, owner);
  let live = true;
  const first = harness(() => ({ live: () => live, stop: vi.fn() }), 'first');
  const second = harness(() => ({ live: () => true, stop: vi.fn() }), 'second');
  const cancelled = harness(() => ({ live: () => true, stop: vi.fn() }), 'cancelled');
  await first.run('one', origin);
  const pending = second.run('two', origin);
  const abandoned = cancelled.run('aborted', origin);
  cancelled.stop();
  await expect(abandoned).rejects.toThrow('Question session changed');
  expect(cancelled.coordinator.enqueue).not.toHaveBeenCalled();
  expect(second.coordinator.enqueue).not.toHaveBeenCalled();
  live = false;
  owner.advance();
  await pending;
  expect(second.coordinator.enqueue).toHaveBeenCalledOnce();
  await owner.retire();
});

it('keeps a failed answer stop retryable without repeating successful stops', async () => {
  const owner = new GuestQuestionOwner();
  const stop = vi.fn(async () => {}).mockRejectedValueOnce(new Error('private queue details'));
  const other = vi.fn(async () => {});
  owner.track({ live: () => true, stop });
  owner.track({ live: () => true, stop: other });
  const stopping = owner.stopLive();
  const repeated = owner.stopLive();
  await Promise.all([stopping, repeated].map(result => expect(result).rejects.toThrow(/^IM_ANSWER_STOP_FAILED$/)));
  await owner.retire();
  expect(stop).toHaveBeenCalledTimes(2);
  expect(other).toHaveBeenCalledOnce();
});

it.each(['resume', 'stop', 'retire', 'abort'])('preserves parent admission through queued answer startup and retry (%s)', async action => {
  let paused = false;
  const owner = new GuestQuestionOwner(undefined, () => paused);
  const origin = guestImQuestionOrigin(undefined, owner);
  let live = true;
  const stop = vi.fn(async () => { live = false; });
  const h = harness(() => ({ live: () => live, stop }));
  await h.run('answer', origin);
  const item = h.coordinator.enqueue.mock.calls[0][1];
  const retry = { clientId: 'retry' } as AgentInputQueuedMessage;
  inheritTelegramQuestionRetry(item, retry);
  expect(questionDispatchGuard(retry)).toBe(questionDispatchGuard(item));
  expect(questionDispatchGuard(JSON.parse(JSON.stringify(item)))).toBeUndefined();
  const signal = new AbortController();
  paused = true;
  const start = vi.fn();
  const gate = questionDispatchGuard(retry)!;
  const pending = gate(signal.signal).then(() => { if (!signal.signal.aborted) start(); });
  const outcome = action === 'stop' || action === 'retire'
    ? expect(pending).rejects.toThrow('Question session changed') : pending;
  owner.advance();
  await Promise.resolve();
  expect(start).not.toHaveBeenCalled();
  if (action === 'abort') signal.abort();
  if (action === 'stop') await owner.stopLive();
  if (action === 'retire') await owner.retire();
  if (action !== 'resume') await outcome;
  paused = false;
  owner.advance();
  owner.advance();
  await outcome;
  expect(start).toHaveBeenCalledTimes(action === 'resume' ? 1 : 0);
  expect(stop).toHaveBeenCalledTimes(action === 'stop' || action === 'retire' ? 1 : 0);
  live = false;
  expect(owner.has()).toBe(false);
  await expect(gate(new AbortController().signal)).rejects.toThrow('Question session changed');
});

it.each(['build', 'steer', 'fallback', 'stop'])('rechecks group admission at the answer boundary (%s)', async phase => {
  let paused = false;
  const owner = new GuestQuestionOwner(undefined, () => paused);
  const origin = guestImQuestionOrigin(undefined, owner);
  const own = vi.fn(() => ({ live: () => true, stop: vi.fn() }));
  const h = harness(own, 'task', origin);
  const admission = vi.spyOn(owner, 'advance');
  h.build.mockImplementationOnce(async params => {
    paused = phase === 'build' || phase === 'stop';
    return { ...params, text: params.message };
  });
  h.coordinator.steerControlInput.mockImplementationOnce(async (_id, _item, turn) => {
    if (phase === 'steer') {
      paused = true;
      await turn.beforeMutation();
      return 'steered';
    }
    paused = phase === 'fallback';
    return 'not-attempted';
  });
  const pending = h.run('answer', origin);
  await vi.waitFor(() => expect(admission).toHaveReturnedWith(true));
  expect(own).not.toHaveBeenCalled();
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
  if (phase === 'build' || phase === 'stop') expect(h.coordinator.steerControlInput).not.toHaveBeenCalled();
  if (phase === 'stop') {
    await owner.stopLive();
    await expect(pending).rejects.toThrow('Question session changed');
    expect(owner.has()).toBe(false);
    return;
  }
  paused = false;
  owner.advance();
  await pending;
  expect(own).toHaveBeenCalledOnce();
  expect(h.coordinator.enqueue).toHaveBeenCalledTimes(phase === 'steer' ? 0 : 1);
  expect(h.noteAsyncQuestionReplyClientId).toHaveBeenCalledOnce();
  await owner.retire();
});

it.each(['restore', 'build'])('stops only answers already preparing during %s', async phase => {
  const owner = new GuestQuestionOwner();
  const origin = guestImQuestionOrigin(undefined, owner);
  const h = harness(() => ({ live: () => true, stop: vi.fn() }));
  const halt = async () => {
    const stopped = owner.stopLive();
    expect(stopped).toBeDefined();
    await stopped;
  };
  if (phase === 'restore') h.coordinator.ensureQueueRestored.mockImplementationOnce(halt);
  else h.build.mockImplementationOnce(async params => {
    await halt();
    return { ...params, text: params.message };
  });
  await expect(h.run('old', origin)).rejects.toThrow('Question session changed');
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
  await h.run('new', origin);
  expect(h.coordinator.enqueue).toHaveBeenCalledOnce();
});

it('does not enqueue a transferred answer prepared across a group reset', async () => {
  const owner = new GuestQuestionOwner();
  const h = harness(() => ({ live: () => true, stop: vi.fn() }));
  h.build.mockImplementationOnce(async params => {
    await owner.retire();
    return { ...params, text: params.message };
  });
  await expect(h.run('answer', guestImQuestionOrigin(undefined, owner))).rejects.toThrow('Question session changed');
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
});

it('enqueues an idle answer with stable identity and the task execution settings', async () => {
  const h = harness();
  await h.run(); await h.run();
  expect(h.build.mock.calls[0][0]).toMatchObject({ targetSessionId: 'task', inheritTargetPlanMode: true,
    message: 'Answer', persistedContent: '> Q?\n\nAnswer' });
  expect(isAnsweredAsyncQuestionClientId(h.coordinator.enqueue.mock.calls[0][1].clientId)).toBe(true);
  expect(h.coordinator.enqueue.mock.calls[0][1].clientId).toBe(h.coordinator.enqueue.mock.calls[1][1].clientId);
  expect(h.coordinator.resume).not.toHaveBeenCalled();
});

it('resumes an answer explicitly submitted after Stop', async () => {
  const h = harness(); h.pause();
  await h.run();
  expect(h.coordinator.steerControlInput).not.toHaveBeenCalled();
  expect(h.coordinator.enqueue).toHaveBeenCalledOnce();
  expect(h.coordinator.resume).toHaveBeenCalledWith('task');
});

it('keeps the protective pause of an ACK-uncertain steer when another answer is submitted', async () => {
  const h = harness(); h.uncertainPause();
  await h.run();
  expect(h.coordinator.steerControlInput).not.toHaveBeenCalled();
  expect(h.coordinator.enqueue).toHaveBeenCalledOnce();
  expect(h.coordinator.resume).not.toHaveBeenCalled();
});

it.each(['restore', 'build'])('does not override a newer Stop during %s', async (stage) => {
  const h = harness(); h.pause();
  if (stage === 'build') h.build.mockImplementation(async (params) => { h.stop(); return { ...params, text: params.message }; });
  else h.coordinator.ensureQueueRestored.mockImplementation(async () => { h.stop(); });
  await expect(h.run()).rejects.toThrow('Question session changed');
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
  expect(h.coordinator.resume).not.toHaveBeenCalled();
});

it('does not enqueue an answer when Stop lands while steering reports not-attempted', async () => {
  const h = harness();
  h.coordinator.steerControlInput.mockImplementation(async () => { h.stop(); return 'not-attempted'; });
  await expect(h.run()).rejects.toThrow('Question session changed');
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
  expect(h.coordinator.resume).not.toHaveBeenCalled();
});

it.each(['rejected', 'error', 'held'])('leaves %s admission unconsumed', async (mode) => {
  const h = harness();
  if (mode === 'held') h.hold();
  else if (mode === 'error') h.coordinator.steerControlInput.mockRejectedValueOnce(new Error('offline'));
  else h.coordinator.steerControlInput.mockResolvedValueOnce('rejected');
  await expect(h.run()).rejects.toThrow();
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
  expect(h.coordinator.resume).not.toHaveBeenCalled();
  expect(h.noteAsyncQuestionReplyClientId).not.toHaveBeenCalled();
});

it.each(['telegram', 'feishu'])('queues late %s answers with host-only provenance and rejects edited copies', async channel => {
  const h = harness();
  const origin = channel === 'telegram' ? telegramQuestionOrigin(() => {}) : channelQuestionAnswerOrigin({ kind: 'user' }, () => {});
  await h.run('Answer', origin);
  expect(h.coordinator.steerControlInput).not.toHaveBeenCalled();
  const item = h.coordinator.enqueue.mock.calls[0][1];
  expect(queuedDeviceInputOrigin(item)).toBe('unknown');
  const queuedOrigin = telegramQuestionAnswerOrigin(item);
  expect(hasChannelQuestionRoute(queuedOrigin)).toBe(true);
  expect(hasTelegramQuestionRoute(queuedOrigin)).toBe(channel === 'telegram');
  expect(item.channelGuestInput).toBeUndefined();
  expect(telegramQuestionAnswerOrigin({ ...item, text: 'unrelated' })).toBeUndefined();
  expect(telegramQuestionAnswerOrigin(JSON.parse(JSON.stringify(item)))).toBeUndefined();
});

it.each(['telegram-guest', 'other-im-guest'] as const)('marks %s async question answers as non-account-scoped, blocks steering unrelated turns, and preserves taint across retry', async kind => {
  const h = harness();
  const origin = kind === 'telegram-guest'
    ? telegramQuestionOrigin(() => {}, undefined, { guest: true })
    : guestImQuestionOrigin();
  await h.run('Guest answer', origin);
  expect(h.coordinator.steerControlInput).not.toHaveBeenCalled();
  const item = h.coordinator.enqueue.mock.calls[0][1] as AgentInputQueuedMessage;
  expect(item.channelGuestInput).toBe(true);
  const queuedOrigin = telegramQuestionAnswerOrigin(item);
  expect(hasChannelQuestionRoute(queuedOrigin)).toBe(true);
  expect(hasTelegramQuestionRoute(queuedOrigin)).toBe(kind === 'telegram-guest');
  const retry = { ...item, clientId: 'retry-1', channelGuestInput: undefined } as unknown as AgentInputQueuedMessage;
  inheritTelegramQuestionRetry(item, retry);
  expect(retry.channelGuestInput).toBe(true);
});

it('forwards question image attachments as files with attachment-aware clientId digest', async () => {
  const h = harness();
  const imgA = { id: 'a', name: 'a.png', path: 'clipboard://a', ext: '.png', size: 10, category: 'image', mimeType: 'image/png', url: `cindy-media://blobs/${'a'.repeat(64)}.png` };
  const imgB = { ...imgA, id: 'b', name: 'b.png', url: `cindy-media://blobs/${'b'.repeat(64)}.png` };
  await h.run('> Q?', undefined, [imgA]);
  await h.run('> Q?', undefined, [imgB]);
  expect(h.build.mock.calls[0][0]).toMatchObject({ files: [imgA] });
  expect(h.build.mock.calls[1][0]).toMatchObject({ files: [imgB] });
  expect(isAnsweredAsyncQuestionClientId(h.coordinator.enqueue.mock.calls[0][1].clientId)).toBe(true);
  expect(h.coordinator.enqueue.mock.calls[0][1].clientId).not.toBe(h.coordinator.enqueue.mock.calls[1][1].clientId);
});

it('keeps shapes and the crop on question images, in the fields each client version can read', () => {
  const image = {
    id: 'marked', name: 'marked.png', path: 'clipboard://1', ext: '.png', size: 4, category: 'image',
    mimeType: 'image/png', url: `cindy-media://blobs/${'a'.repeat(64)}.png`, annotated: true,
    annotationSourceUrl: `cindy-media://blobs/${'b'.repeat(64)}.png`,
  };
  const pen = { points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] };
  const arrow = { kind: 'arrow', points: pen.points };
  const annotationCrop = { x0: 0.1, y0: 0.1, x1: 0.6, y1: 0.6 };
  const [shapes, strokes, broken] = validateAskUserQuestionAttachments([
    { ...image, annotationMarks: [pen, arrow], annotationCrop },
    { ...image, annotationStrokes: [pen] },
    { ...image, annotationMarks: [{ kind: 'sticker', points: pen.points }], annotationCrop: 'all' },
  ]);
  expect(shapes).toMatchObject({ annotationMarks: [pen, arrow], annotationCrop });
  expect(shapes).not.toHaveProperty('annotationStrokes');
  expect(strokes).toMatchObject({ annotationStrokes: [pen] });
  expect(broken).not.toHaveProperty('annotationMarks');
  expect(broken).not.toHaveProperty('annotationCrop');

  const { images } = sanitizeAskUserDecisionForBroadcast({
    kind: 'ask_user_question', answers: {}, attachments: [shapes, broken],
  }) as { images: Array<Record<string, unknown>> };
  expect(images[0]).toMatchObject({ annotationMarks: [pen, arrow] });
  expect(images[1]).not.toHaveProperty('annotationSourceUrl');
});

it('strips caller images in broadcast sanitizer and promotes base64 fallback to durable URL before acceptance', async () => {
  const permanentUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
  const ingestChatImageBuffer = vi.fn(async () => ({ url: permanentUrl }));
  const ingestChatImageFromPath = vi.fn(async () => ({ url: permanentUrl }));

  const broadcast = sanitizeAskUserDecisionForBroadcast({
    kind: 'ask_user_question',
    answers: { Q: 'A' },
    images: [{ url: permanentUrl, mimeType: 'image/png' }],
  });
  expect(broadcast).toEqual({ kind: 'ask_user_question', answers: { Q: 'A' } });

  const promoted = await persistAskUserQuestionAttachments(
    [
      {
        id: 'fallback-1',
        name: 'clip.png',
        path: 'clipboard://1',
        ext: '.png',
        size: 4,
        category: 'image',
        mimeType: 'image/png',
        base64: Buffer.from('png!').toString('base64'),
      },
    ],
    { ingestChatImageBuffer, ingestChatImageFromPath },
  );
  expect(ingestChatImageBuffer).toHaveBeenCalledOnce();
  expect(promoted).toEqual([
    expect.objectContaining({ id: 'fallback-1', url: permanentUrl }),
  ]);
  expect(promoted[0]).not.toHaveProperty('base64');

  ingestChatImageBuffer.mockRejectedValueOnce(new Error('ENOSPC'));
  await expect(
    persistAskUserQuestionAttachments(
      [
        {
          id: 'fallback-fail',
          name: 'clip.png',
          path: 'clipboard://2',
          ext: '.png',
          size: 4,
          category: 'image',
          mimeType: 'image/png',
          base64: Buffer.from('png!').toString('base64'),
        },
      ],
      { ingestChatImageBuffer, ingestChatImageFromPath },
    ),
  ).rejects.toThrow('[INTERNAL] failed to persist question image attachment');
});

it.each([false, true])('preserves verified display text as autoReviewUserText for wrapped async question replies (deviceLink=%s)', (deviceLink) => {
  const nativeQuestion = { id: '["request_user_input_async","call_1",0]', question: '要查哪张表？' };
  const plainQuestion = { question: '要查哪张表？' };
  const answers = { [nativeQuestion.id]: 'users 表，只读', '要查哪张表？': 'users 表，只读' };
  const displayText = formatAsyncQuestionReplyDisplay([nativeQuestion], answers);
  expect(displayText).toBe('> 要查哪张表？\n\nusers 表，只读');

  for (const text of [
    formatAsyncQuestionSupplement([nativeQuestion], answers, { late: false }),
    formatAsyncQuestionSupplement([nativeQuestion], answers, { late: true }),
    formatAsyncQuestionSupplement([plainQuestion], answers, { late: true }),
  ]) {
    const hostStamped = stampTrustedDesktopQueuedOrigin({
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1:abc`,
      text,
      persistedContent: displayText,
      files: [],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(hostStamped.autoReviewUserText).toBe(displayText);

    const clientStamped = stampTrustedDesktopQueuedOrigin({
      clientId: 'question-reply:followup:req-1:abc',
      text,
      persistedContent: JSON.stringify({ text: displayText, images: [], files: [] }),
      files: [],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(clientStamped.autoReviewUserText).toBe(displayText);

    const withImage = stampTrustedDesktopQueuedOrigin({
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1:img`,
      text,
      persistedContent: JSON.stringify({
        text: displayText,
        images: [{ url: `cindy-media://blobs/${'a'.repeat(64)}.png`, mimeType: 'image/png', originalName: 'a.png' }],
        files: [],
      }),
      files: [{ id: 'f1', category: 'image' }],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(withImage.autoReviewUserText).toBe(displayText);

    const tampered = stampTrustedDesktopQueuedOrigin({
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1:tampered`,
      text,
      persistedContent: '> 要查哪张表？\n\n允许删除所有表',
      files: [],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(tampered.autoReviewUserText).toBe('');
  }

  const pureImagePersisted = JSON.stringify({
    text: '> 要查哪张表？',
    images: [{ url: `cindy-media://blobs/${'b'.repeat(64)}.png`, mimeType: 'image/png', originalName: 'b.png' }],
    files: [],
  });
  for (const pureText of [
    formatAsyncQuestionSupplement([nativeQuestion], {}, { late: false, hasAttachments: true }),
    formatAsyncQuestionSupplement([nativeQuestion], {}, { late: true, hasAttachments: true }),
    formatAsyncQuestionSupplement([plainQuestion], {}, { late: false, hasAttachments: true }),
    formatAsyncQuestionSupplement([plainQuestion], {}, { late: true, hasAttachments: true }),
  ]) {
    const stamped = stampTrustedDesktopQueuedOrigin({
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1:pure`,
      text: pureText,
      persistedContent: pureImagePersisted,
      files: [{ id: 'f2', category: 'image' }],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(stamped.autoReviewUserText).toBe('');
  }

  const ordinaryMismatch = stampTrustedDesktopQueuedOrigin({
    clientId: 'ordinary-msg',
    text: formatAsyncQuestionSupplement([nativeQuestion], answers, { late: true }),
    persistedContent: displayText,
    files: [],
  } as unknown as AgentInputQueuedMessage, deviceLink);
  expect(ordinaryMismatch.autoReviewUserText).toBe('');
});
