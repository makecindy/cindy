import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Maker, Session, SendOrigin, AskUserQuestionImageAttachment } from '@cindy/maker-core';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke, isMobileControllerInvoke, readDeviceLinkInvokeSourceDevice, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { stampSharedTaskInput } from './sharedTaskInput.js';
import { stampMobileClientOrigin } from './mobileClientPromptNote.js';
import { type GuestQuestionOwner, questionAnswerOwner } from './telegramQuestionReply.js';
import { stampTrustedDesktopQueuedOrigin, stampTrustedDeviceLinkQueuedOrigin } from './queuedInputOrigin.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import { hasChannelQuestionRoute, isOwnerChannelQuestionAnswer, isOwnerDirectImOrigin, questionSourceTurn, stampTelegramQuestionAnswer } from './telegramQuestionReply.js';

type Input = { targetSessionId: string; message: string; persistedContent: string; clientId: string;
  meta: NonNullable<Awaited<ReturnType<Maker['getSessionMeta']>>>; inheritTargetPlanMode: true;
  files?: AgentInputQueuedMessage['files'] };

const rendererAnswer = new AsyncLocalStorage<{ session: Session; requestId: string } | null>();

export function submitIpcQuestionAnswer(session: Session, requestId: string, decision: Parameters<Session['submitAsyncQuestionAnswer']>[1], trustedRenderer: boolean) {
  return rendererAnswer.run(trustedRenderer ? { session, requestId } : null, () => session.submitAsyncQuestionAnswer(requestId, decision));
}

export function createAsyncQuestionInputDispatcher({ maker, inputCoordinator, buildSessionControlInputItem, noteAsyncQuestionReplyClientId, noteUserAnswer }: {
  maker: Pick<Maker, 'getSession' | 'getSessionMeta'>;
  inputCoordinator: Pick<AgentInputCoordinator, 'getProjection' | 'getGeneration' | 'getInputAbortSignal' | 'ensureQueueRestored' |
    'isExecutionPaused' | 'steerControlInput' | 'enqueue' | 'isPausedForUncertainDelivery' | 'resume' | 'ownQuestionInput'>;
  buildSessionControlInputItem(input: Input): Promise<AgentInputQueuedMessage>;
  noteAsyncQuestionReplyClientId(requestId: string, clientId: string): void;
  noteUserAnswer(sessionId: string, clientId: string): void;
}) {
  type Answer = [session: Session, text: string, signal: AbortSignal, requestId: string, displayText: string,
    origin: SendOrigin | null, attachments?: AskUserQuestionImageAttachment[]];
  const dispatch = async (preparing: ReturnType<GuestQuestionOwner['prepare']> | undefined, inputGeneration: number,
    [session, text, signal, requestId, displayText, origin, attachments]: Answer) => {
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    const pausedBeforeAnswer = inputCoordinator.getProjection(session.id).queuePaused;
    if (preparing) await preparing.ready;
    const assertCurrent = () => {
      if (preparing?.signal.aborted || signal.aborted || maker.getSession(session.id) !== session || inputCoordinator.getGeneration(session.id) !== inputGeneration) throw new Error('Question session changed');
      if (inputCoordinator.isExecutionPaused(session.id)) throw new Error('Question session is paused');
      if (sharedTask && (!sharedTask.isCurrent() || !sharedTask.authorize('input.send'))) throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
    };
    if (preparing) assertCurrent();
    await inputCoordinator.ensureQueueRestored(session.id);
    const meta = await maker.getSessionMeta(session.id);
    assertCurrent();
    if (!meta) throw new Error('Question session is no longer available');
    const hash = createHash('sha256').update(text);
    if (attachments?.length) {
      hash.update('\0');
      hash.update(JSON.stringify(attachments.map((file) => [
        file.url ?? '',
        file.path,
        file.name,
        file.size,
        file.mimeType,
        file.annotated === true,
        file.base64 ? file.base64.length : 0,
      ])));
    }
    const digest = hash.digest('hex');
    let item = await buildSessionControlInputItem({ targetSessionId: session.id, message: text,
      persistedContent: displayText, clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}${requestId}:${digest}`, meta, inheritTargetPlanMode: true,
      ...(attachments?.length ? { files: attachments } : {}) });
    const answer = rendererAnswer.getStore();
    const rendererInput = answer?.session === session && answer.requestId === requestId;
    const remote = isDeviceLinkInvoke();
    item = stampSharedTaskInput(item, sharedTask, item.createOpts, { allowAnsweredQuestionReply: true });
    item = stampTrustedDeviceLinkQueuedOrigin(
      stampTrustedDesktopQueuedOrigin(stampMobileClientOrigin(item, isMobileControllerInvoke()), remote, { rendererInput }),
      remote, readDeviceLinkInvokeSourceDevice(),
    );
    preparing?.bindDispatch(item);
    const withAdmission = async <T>(action: () => T) => {
      while (preparing?.paused()) await preparing.admit();
      assertCurrent();
      return action();
    };
    const claimInput = () => {
      if (preparing) preparing.claim(inputCoordinator.ownQuestionInput(session.id, item.clientId));
    };
    assertCurrent();
    const channelAnswer = !sharedTask && hasChannelQuestionRoute(origin);
    if (channelAnswer) stampTelegramQuestionAnswer(item, origin);
    const ownDevice = rendererInput || readDeviceLinkModelSelectionOrigin() === 'owner';
    if (!sharedTask && (ownDevice || (channelAnswer ? isOwnerChannelQuestionAnswer(origin)
      : origin?.surface !== 'im' || isOwnerDirectImOrigin(origin)))) noteUserAnswer(session.id, item.clientId);
    if (!pausedBeforeAnswer && (!channelAnswer || session.getCurrentTurnOrigin() === questionSourceTurn(origin))) {
      const turnGeneration = session.getTurnGeneration();
      const outcome = await withAdmission(() => inputCoordinator.steerControlInput(session.id, { item, touchUserSend: true }, {
        session, turnGeneration, beforeMutation: () => withAdmission(claimInput),
      }));
      if (outcome === 'steered' || outcome === 'queued') {
        noteAsyncQuestionReplyClientId(requestId, item.clientId);
        return;
      }
      if (outcome === 'rejected') throw new Error('Question answer was not accepted');
    }
    await withAdmission(() => {
      claimInput();
      inputCoordinator.enqueue(session.id, item);
      noteAsyncQuestionReplyClientId(requestId, item.clientId);
      if (pausedBeforeAnswer && inputCoordinator.getProjection(session.id).queuePaused &&
        !inputCoordinator.isPausedForUncertainDelivery(session.id)) inputCoordinator.resume(session.id);
    });
  };
  return async (...[session, text, signal, requestId, displayText, origin, attachments]: Answer) => {
    const owner = getDeviceLinkInvokeContext()?.sharedTask ? undefined : questionAnswerOwner(origin);
    const generation = inputCoordinator.getGeneration(session.id);
    const boundary = inputCoordinator.getInputAbortSignal(session.id, generation);
    const current = AbortSignal.any([signal, boundary]);
    const preparing = origin && owner ? owner.prepare(session.id, origin, current) : undefined;
    try {
      await dispatch(preparing, generation, [session, text, current, requestId, displayText, origin, attachments]);
    } finally {
      preparing?.release();
    }
  };
}
