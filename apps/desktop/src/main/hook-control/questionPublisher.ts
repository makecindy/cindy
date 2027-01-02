import { randomBytes, randomUUID } from 'node:crypto';
import { makeInteractionRequest, makeInteractionCancel, type HookMessage } from '@cindy/slack-hook-protocol';
import type { InteractionDecision } from '@cindy/maker-core';
import type { QuestionControls } from '../maker-ipc/interactionRouter';
import { createQuestionCard, needsQuestionSubmitButton, retryQuestionSend, type QuestionCardLook, type QuestionRequest } from '../im/shared/questionCard';
import { imText } from '../im/shared/imText';

type Question = QuestionRequest['questions'][number];

export function createHookQuestionPublisher(deps: {
  requestId: string; send(frame: HookMessage): boolean;
  register(id: string, answer: (button: string, text?: string) => Promise<boolean>): () => void;
  sequential?: boolean;
  signals?: () => readonly (AbortSignal | undefined)[];
  log?: { info(msg: string): void; warn(msg: string): void };
}) {
  const pending = new Set<Promise<void>>();
  const drainAbort = new AbortController();
  let accepting = true;

  const openCard = async (
    request: QuestionRequest,
    controls: QuestionControls,
    hint: (code: string) => string,
    look?: QuestionCardLook,
    stepLabel?: string,
  ): Promise<void> => {
    const interactionId = randomUUID();
    const code = `Q${randomBytes(8).toString('hex')}`;
    const retrySignals = [...(deps.signals?.() ?? []), request.delivery === 'async' ? undefined : drainAbort.signal];
    let cardSettled = false;
    void controls.settled.then(() => { cardSettled = true; }, () => { cardSettled = true; });
    let shownTitle: string | undefined;
    const card = createQuestionCard(request, controls, async (spec, closed) => {
      const title = spec.title || '❓';
      const show = (): boolean => deps.send(makeInteractionRequest({
        requestId: deps.requestId, interactionId, kind: 'ask_user_question',
        questionMode: request.delivery === 'async' ? 'async' : 'blocking', questionCode: code,
        title, body: spec.body,
        buttons: (spec.buttons ?? []).map(b => ({ id: b.id, label: b.label, style: 'default' as const })),
      }));
      if (!closed) {
        const sent = shownTitle === undefined ? await retryQuestionSend(show, (ok, d) => (ok ? undefined : d),
          () => !cardSettled, controls.settled, retrySignals) : show();
        if (!sent) throw new Error('question connection unavailable');
        shownTitle = title;
        return;
      }
      if (shownTitle !== undefined && title !== shownTitle && !show()) throw new Error('question connection unavailable');
      if (!deps.send(makeInteractionCancel({ requestId: deps.requestId, interactionId, reason: spec.body }))) {
        throw new Error('question connection unavailable');
      }
    }, hint(code), look);
    const off = deps.register(interactionId, (button, text) => button === 'question:reply' && text !== undefined
      ? card.replyText(text) : card.click(button));
    void controls.settled.then(off, off);
    const pendingDelivery = request.delivery === 'async' ? card.ready : card.completed;
    pending.add(pendingDelivery);
    const remove = () => pending.delete(pendingDelivery);
    void pendingDelivery.then(remove, remove);
    try { await card.ready; } catch (error) {
      off(); if (!cardSettled) deps.log?.warn(`hook question ${deps.requestId}${stepLabel ? ` ${stepLabel}` : ''} could not be shown`); throw error;
    }
  };

  const nextLabel = (last: boolean): string =>
    imText(last ? 'imBot.text.questions.submitLabel' : 'imBot.text.questions.nextLabel');

  const stepHint = (question: Question, code: string, last: boolean): string => {
    if (!question.options?.length) return imText('imBot.text.questions.stepTextHint', { code });
    return needsQuestionSubmitButton(question)
      ? imText('imBot.text.questions.stepSubmitHint', { code, action: nextLabel(last) })
      : imText('imBot.text.questions.stepHint', { code });
  };

  const untitled = (): string => imText('imBot.text.questions.fallbackTitle');

  const stepTitle = (question: Question, index: number, total: number): string => {
    const header = question.header?.trim();
    const progress = total > 1 ? ` ${index + 1}/${total}` : '';
    return `${header || untitled()}${progress}`;
  };

  const muted = (line: string): string => `<font color='grey'>${line}</font>`;

  const openSequence = async (request: QuestionRequest, controls: QuestionControls): Promise<void> => {
    const total = request.questions.length;
    const answers: Record<string, string> = {};
    let hostSettled = false;
    const markSettled = (): void => { hostSettled = true; };
    void controls.settled.then(markSettled, markSettled);
    const openStep = async (index: number): Promise<void> => {
      const question = request.questions[index]!;
      const last = index === total - 1;
      let finishStep!: (decision: InteractionDecision) => void;
      const stepDone = new Promise<InteractionDecision>(resolve => { finishStep = resolve; });
      const step: QuestionControls = {
        answer: decision => {
          if (hostSettled || decision.kind !== 'ask_user_question') return;
          Object.assign(answers, decision.answers);
          finishStep(decision);
          deps.log?.info(`hook question ${deps.requestId} step ${index + 1}/${total} answered`);
          if (last) {
            controls.answer({ kind: 'ask_user_question', answers: { ...answers } });
            return;
          }
          if (!accepting) return;
          void openStep(index + 1).catch(() => undefined);
        },
        settled: Promise.race([stepDone, controls.settled]),
      };
      await openCard({ ...request, questions: [question] }, step, code => stepHint(question, code, last), {
        single: true, title: stepTitle(question, index, total), submitLabel: nextLabel(last), muted,
      }, `step ${index + 1}/${total}`);
      deps.log?.info(`hook question ${deps.requestId} step ${index + 1}/${total} shown`);
    };
    await openStep(0);
  };

  return {
    async open(request: QuestionRequest, controls: QuestionControls) {
      if (!accepting) return;
      const stepByStep = deps.sequential && request.questions.length > 0
        && (request.delivery !== 'async' || request.questions.length === 1);
      if (stepByStep) {
        await openSequence(request, controls);
        return;
      }
      await openCard(request, controls, code => imText('imBot.text.questions.replyHint', { code }),
        deps.sequential ? { title: untitled() } : undefined);
    },
    async drain() {
      accepting = false;
      drainAbort.abort();
      await Promise.allSettled([...pending]);
    },
  };
}
