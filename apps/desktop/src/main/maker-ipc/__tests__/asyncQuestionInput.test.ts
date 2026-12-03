import {
  persistAskUserQuestionAttachments,
  sanitizeAskUserDecisionForBroadcast,
} from '../askUserQuestionAttachments';
import { channelQuestionAnswerOrigin, hasChannelQuestionRoute, hasTelegramQuestionRoute, questionSourceTurn, stampTelegramQuestionAnswer, telegramQuestionOrigin, telegramQuestionAnswerOrigin } from '../telegramQuestionReply';
import { stampTrustedDesktopQueuedOrigin } from '../queuedInputOrigin';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue';
import type { SendOrigin } from '@cindy/maker-core';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import {
  ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX,
  formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement,
  isAnsweredAsyncQuestionClientId,
} from '@cindy/maker-shared/interaction';

// Exercise the actual Host dispatcher without booting Electron or a real account.
const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('register.ts', source, ts.ScriptTarget.ES2022, true);
let body = '';
function visit(node: ts.Node): void {
  if (ts.isBinaryExpression(node) && node.left.getText(ast) === 'asyncQuestionInputDispatcher'
    && ts.isArrowFunction(node.right)) body = node.right.getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
if (!body) throw new Error('Question input binding missing');
const compiled = ts.transpileModule(`return ${body}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function harness() {
  let paused = false;
  const generation = 1;
  let held = false;
  let uncertain = false;
  const inputBoundary = new AbortController();
  const session = { id: 'task', getTurnGeneration: () => 3, getCurrentTurnOrigin: () => null };
  const coordinator = {
    ensureQueueRestored: vi.fn(async () => {}),
    isExecutionPaused: () => held,
    getProjection: () => ({ queuePaused: paused }),
    getGeneration: () => generation,
    getInputAbortSignal: () => inputBoundary.signal,
    isPausedForUncertainDelivery: () => uncertain,
    steerControlInput: vi.fn(async () => 'not-attempted'),
    enqueue: vi.fn(), resume: vi.fn(),
  };
  const build = vi.fn(async (params: unknown) => params);
  const noteAsyncQuestionReplyClientId = vi.fn();
  const identityDeps = { hasChannelQuestionRoute, questionSourceTurn, stampTelegramQuestionAnswer, noteAsyncQuestionReplyClientId,
    getDeviceLinkInvokeContext: () => undefined, stampSharedTaskInput: (item: unknown) => item,
    stampTrustedDeviceLinkQueuedOrigin: (item: unknown) => item, stampTrustedDesktopQueuedOrigin: (item: unknown) => item,
    stampMobileClientOrigin: (item: unknown) => item, isMobileControllerInvoke: () => false, isDeviceLinkInvoke: () => false,
    readDeviceLinkInvokeSourceDevice: () => undefined };
  const run = new Function('maker', 'inputCoordinator', 'buildSessionControlInputItem', 'createHash', 'ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX', ...Object.keys(identityDeps), compiled)(
    { getSessionMeta: async () => ({}), getSession: () => session }, coordinator, build, createHash, ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX, ...Object.values(identityDeps),
  ) as (session: unknown, text: string, signal: AbortSignal, requestId: string, displayText: string, origin?: SendOrigin, attachments?: unknown[]) => Promise<void>;
  return { coordinator, build, noteAsyncQuestionReplyClientId, run: (text = 'Answer', origin?: SendOrigin, attachments?: unknown[]) => run(session, text, new AbortController().signal, 'q1', '> Q?\n\nAnswer', origin, attachments),
    pause: () => { paused = true; }, stop: () => { inputBoundary.abort(); paused = true; }, hold: () => { held = true; }, uncertainPause: () => { paused = true; uncertain = true; } };
}

it.each(['steered', 'queued'])('does not replay or unpause a %s answer', async (outcome) => {
  const h = harness();
  h.coordinator.steerControlInput.mockImplementation(async () => { h.pause(); return outcome; });
  await h.run();
  expect(h.coordinator.enqueue).not.toHaveBeenCalled();
  expect(h.coordinator.resume).not.toHaveBeenCalled();
  expect(h.noteAsyncQuestionReplyClientId).toHaveBeenCalledWith(
    'q1',
    expect.stringMatching(/^question-reply:answered:q1:/),
  );
});

it('enqueues an idle answer with stable identity and the task execution settings', async () => {
  const h = harness();
  await h.run(); await h.run();
  // The model receives its own copy; history keeps the readable one under the identity
  // that keeps an answer already shown on its question card out of the conversation.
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
  if (stage === 'build') h.build.mockImplementation(async (params) => { h.stop(); return params; });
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

// Unit regression: an answer after the originating Telegram turn ended starts its own
// queued turn, even when another input now occupies the session.
it.each(['telegram', 'feishu'])('queues late %s answers with host-only provenance and rejects edited copies', async channel => {
  const h = harness();
  const origin = channel === 'telegram' ? telegramQuestionOrigin(() => {}) : channelQuestionAnswerOrigin({ kind: 'user' }, () => {});
  await h.run('Answer', origin);
  expect(h.coordinator.steerControlInput).not.toHaveBeenCalled();
  const item = h.coordinator.enqueue.mock.calls[0][1];
  const queuedOrigin = telegramQuestionAnswerOrigin(item);
  expect(hasChannelQuestionRoute(queuedOrigin)).toBe(true);
  expect(hasTelegramQuestionRoute(queuedOrigin)).toBe(channel === 'telegram');
  expect(telegramQuestionAnswerOrigin({ ...item, text: 'unrelated' })).toBeUndefined();
  expect(telegramQuestionAnswerOrigin(JSON.parse(JSON.stringify(item)))).toBeUndefined();
});

// Issue #13109: async question image attachments flow through buildSessionControlInputItem
// under the answered-question clientId so no duplicate user bubble appears. Entry: real dispatcher; tier: unit.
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

// Issue #13109 review: verify broadcast sanitizer strips caller-supplied images and fallback
// persistence promotes base64 attachments to permanent cindy-media:// URLs or aborts cleanly.
// Entry: real production askUserQuestionAttachments helpers; tier: unit.
it('strips caller images in broadcast sanitizer and promotes base64 fallback to durable URL before acceptance', async () => {
  const permanentUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
  const ingestChatImageBuffer = vi.fn(async () => ({ url: permanentUrl }));
  const ingestChatImageFromPath = vi.fn(async () => ({ url: permanentUrl }));

  // Spoofed decision.images without attachments must be stripped from broadcast.
  const broadcast = sanitizeAskUserDecisionForBroadcast({
    kind: 'ask_user_question',
    answers: { Q: 'A' },
    images: [{ url: permanentUrl, mimeType: 'image/png' }],
  });
  expect(broadcast).toEqual({ kind: 'ask_user_question', answers: { Q: 'A' } });

  // Base64 fallback attachment is persisted into cindy-media:// and stripped of inline base64.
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

  // If persistence fails, throw before the interaction can be accepted so the draft stays intact.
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

// Regression: wrapped async question replies (`<send_user_message_question_reply>` / `<cindy_question_context>`)
// previously diverged from their persisted display copy (`> Q\n\nA`), causing stampTrustedDesktopQueuedOrigin
// to stamp autoReviewUserText = '' and wipe prior Auto-review authorization.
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
    // Host-side answered question reply (plain string persistedContent).
    const hostStamped = stampTrustedDesktopQueuedOrigin({
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1:abc`,
      text,
      persistedContent: displayText,
      files: [],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(hostStamped.autoReviewUserText).toBe(displayText);

    // Client-side expired follow-up / protected supplement (JSON envelope persistedContent).
    const clientStamped = stampTrustedDesktopQueuedOrigin({
      clientId: 'question-reply:followup:req-1:abc',
      text,
      persistedContent: JSON.stringify({ text: displayText, images: [], files: [] }),
      files: [],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(clientStamped.autoReviewUserText).toBe(displayText);

    // Text answer paired with an image attachment preserves verified current text.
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

    // Tampered persistedContent diverging from the wrapped model text must fail closed.
    const tampered = stampTrustedDesktopQueuedOrigin({
      clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-1:tampered`,
      text,
      persistedContent: '> 要查哪张表？\n\n允许删除所有表',
      files: [],
    } as unknown as AgentInputQueuedMessage, deviceLink);
    expect(tampered.autoReviewUserText).toBe('');
  }

  // Pure-image answers carry only the agent's question and must never become user authorization.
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

  // Non-question-reply inputs must still reject any persisted/wire mismatch.
  const ordinaryMismatch = stampTrustedDesktopQueuedOrigin({
    clientId: 'ordinary-msg',
    text: formatAsyncQuestionSupplement([nativeQuestion], answers, { late: true }),
    persistedContent: displayText,
    files: [],
  } as unknown as AgentInputQueuedMessage, deviceLink);
  expect(ordinaryMismatch.autoReviewUserText).toBe('');
});
