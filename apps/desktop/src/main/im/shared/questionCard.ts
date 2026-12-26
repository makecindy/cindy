import { randomUUID } from 'node:crypto';
import { answerKey, askAnswerError } from '@cindy/maker-shared';
import type { InteractionRequest } from '@cindy/maker-core';
import type { InteractiveCardSpec } from '@cindy/im';
import type { QuestionControls } from '../../maker-ipc/interactionRouter';
import { imText } from './imText';
import {
  attributeImQuestion,
  encodeAskOptionAnswers,
  formatAskAnswersForDisplay,
  formatAskOptionPreviewLines,
  IM_ASK_TOTAL_PREVIEW_MAX_BYTES,
} from './interactionCardModel';

export type QuestionRequest = Extract<InteractionRequest, { kind: 'ask_user_question' }>;

const MAX_CARD_BUTTONS = 24;

export interface QuestionCardLook {
  title?: string;
  submitLabel?: string;
  single?: boolean;
  muted?: (line: string) => string;
}

const RECEIPT_TITLE_ANSWER_MAX = 60;

export function needsQuestionSubmitButton(question: QuestionRequest['questions'][number]): boolean {
  if (question.multiSelect) return true;
  const { answerConstraints, options } = question;
  const hasFreeTextChoice = options?.length && !answerConstraints?.choices;
  return answerConstraints?.required === false && !hasFreeTextChoice;
}

function withMultiSelectHint(question: QuestionRequest['questions'][number]): string {
  if (!question.multiSelect) return question.question;
  const hint = imText('imBot.text.questions.multiSelectHint');
  return question.question.includes(hint.trim()) ? question.question : `${question.question}${hint}`;
}

export const QUESTION_SEND_RETRY_DELAYS_MS = [1_000, 3_000, 9_000] as const;

export async function retryQuestionSend<T>(
  attempt: () => Promise<T> | T, nextDelayMs: (result: T, baseDelayMs: number) => number | undefined,
  canRetry: () => boolean, settled: Promise<unknown>, signals: readonly (AbortSignal | undefined)[],
): Promise<T> {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  let result = await attempt();
  for (const baseDelay of QUESTION_SEND_RETRY_DELAYS_MS) {
    const delay = canRetry() && !active.some(s => s.aborted) ? nextDelayMs(result, baseDelay) : undefined;
    if (delay === undefined) break;
    const ok = await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (v: boolean) => { if (done) return; done = true; clearTimeout(t); active.forEach(s => s.removeEventListener('abort', stop)); resolve(v); };
      const stop = () => finish(false);
      const t = setTimeout(() => finish(true), delay);
      t.unref?.();
      active.forEach(s => s.addEventListener('abort', stop, { once: true }));
      void settled.then(stop, stop);
    });
    if (!ok || !canRetry() || active.some(s => s.aborted)) break;
    result = await attempt();
  }
  return result;
}

export function createQuestionCard(
  request: QuestionRequest,
  controls: QuestionControls,
  publish: (card: InteractiveCardSpec, closed: boolean) => Promise<void>,
  hint?: string,
  look: QuestionCardLook = {},
) {
  const id = `aq:${randomUUID()}`;
  const selections = new Map<number, Set<number>>();
  const written = new Map<number, string>();
  let revision = 0;
  let closed = false;
  let submitted = false;
  let settledAnswers: Record<string, string> | undefined;
  let tail = Promise.resolve();
  const requiresSubmit = request.questions.length > 1 || request.questions.some(needsQuestionSubmitButton);
  const answerFor = (qi: number): string => {
    const q = request.questions[qi];
    if (written.has(qi)) return encodeAskOptionAnswers(q.multiSelect === true, [written.get(qi)!]);
    if (!selections.get(qi)?.size) return '';
    return encodeAskOptionAnswers(q.multiSelect === true,
      [...(selections.get(qi) ?? [])].sort((a, b) => a - b).map(oi => q.options![oi].label));
  };
  const shownAnswer = (qi: number): string => {
    if (!settledAnswers) return answerFor(qi);
    const q = request.questions[qi];
    return settledAnswers[answerKey(q)] ?? settledAnswers[q.question] ?? (q.header ? settledAnswers[q.header] : undefined) ?? '';
  };
  const displayAnswer = (qi: number): string => formatAskAnswersForDisplay({ value: shownAnswer(qi) });
  const resolvedLine = (qi: number): string[] => displayAnswer(qi)
    ? [imText('imBot.text.questions.resolved', { option: displayAnswer(qi) })]
    : [];
  const muted = (text: string): string => look.muted
    ? text.split('\n').map(line => (line.trim() ? look.muted!(line) : line)).join('\n')
    : text;
  const hintText = (): string => muted(hint ?? imText('imBot.text.questions.cardHint'));
  const body = () => {
    if (look.single) return singleBody();
    const previewBudget = { remainingBytes: IM_ASK_TOTAL_PREVIEW_MAX_BYTES };
    return request.questions.map((q, i) => [
      `${i + 1}. ${withMultiSelectHint(q)}`,
      ...(q.options ?? []).flatMap((o, j) => [
        `${i + 1}·${j + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`,
        ...formatAskOptionPreviewLines(o.preview, previewBudget),
      ]),
      ...resolvedLine(i),
    ].join('\n')).join('\n\n');
  };
  const choiceButtonsOmitted = (): boolean =>
    request.questions.reduce((count, q) => count + (q.options?.length ?? 0), 0) + (requiresSubmit ? 1 : 0)
      > MAX_CARD_BUTTONS;
  const singleBody = (): string => {
    const q = request.questions[0];
    const options = q.options ?? [];
    const detailed = options.some(o => o.description || o.preview?.trim());
    const previewBudget = { remainingBytes: IM_ASK_TOTAL_PREVIEW_MAX_BYTES };
    return [
      withMultiSelectHint(q),
      ...(detailed || choiceButtonsOmitted()
        ? ['', ...options.flatMap((o, j) => [
          `${j + 1}. ${detailed ? `**${o.label}**` : o.label}${o.description ? ` ${muted(o.description)}` : ''}`,
          ...formatAskOptionPreviewLines(o.preview, previewBudget),
        ])]
        : []),
      ...resolvedLine(0).flatMap(line => ['', line]),
    ].join('\n');
  };
  const receipt = (): InteractiveCardSpec | undefined => {
    if (!look.single || !(closed || submitted)) return undefined;
    const q = request.questions[0];
    const answer = displayAnswer(0);
    const question = muted(q.question);
    const base = { buttonLayout: 'list' as const, buttons: [] };
    if (!answer) {
      return settledAnswers
        ? { ...base, title: look.title ?? '❓', body: `${question}\n\n${imText('imBot.text.questions.expired')}` }
        : undefined;
    }
    const label = q.header?.trim();
    if (answer.length > RECEIPT_TITLE_ANSWER_MAX || answer.includes('\n')) {
      return { ...base, title: label ? `✅ ${label}` : '✅', body: `${answer}\n\n${question}` };
    }
    return { ...base, body: question, title: label
      ? imText('imBot.text.questions.resolvedLabeled', { label, option: answer })
      : imText('imBot.text.questions.resolved', { option: answer }) };
  };
  const render = (status?: string): InteractiveCardSpec => {
    const done = receipt();
    if (done) return done;
    const choices = request.questions.flatMap((q, qi) => (q.options ?? []).map((o, oi) => ({
      id: `${id}:${revision}:${qi}:${oi}`,
      label: `${selections.get(qi)?.has(oi) ? '✓ ' : ''}${look.single ? '' : `${qi + 1}·${oi + 1} `}${o.label}`,
    })));
    const submit = requiresSubmit ? [{
      id: `${id}:${revision}:submit`, label: look.submitLabel ?? imText('imBot.text.questions.submitLabel'),
    }] : [];
    return {
      title: look.title ?? '❓',
      body: [body(), status ?? hintText()].filter(Boolean).join('\n\n'),
      buttonLayout: 'list',
      buttons: closed || submitted ? [] : [
        ...(choices.length + submit.length <= MAX_CARD_BUTTONS ? choices : []),
        ...submit,
      ],
    };
  };
  let delivered = false;
  const update = (status?: string) => {
    const card = render(status);
    const isClosed = closed;
    tail = tail.catch(() => undefined).then(async () => {
      if (isClosed && !delivered) return;
      await publish(card, isClosed);
      if (!isClosed) delivered = true;
    });
    return tail;
  };
  const ready = update();
  const completed = controls.settled.then(decision => {
    closed = true;
    settledAnswers = decision.kind === 'ask_user_question' ? decision.answers : {};
    const answers = formatAskAnswersForDisplay(settledAnswers);
    if (!answers) return update(imText('imBot.text.questions.expired'));
    return update(request.questions.some((_, qi) => displayAnswer(qi))
      ? '' : imText('imBot.text.questions.resolved', { option: answers }));
  }, () => { closed = true; return update(); }).catch(() => undefined);
  return {
    id, ready, completed,
    async submit(isOwner?: boolean): Promise<boolean> { return this.click(`${id}:${revision}:submit`, isOwner); },
    async replyText(text: string, isOwner?: boolean): Promise<boolean> {
      if (closed || submitted || !text.trim()) return false;
      if (requiresSubmit && text.trim().toLowerCase() === 'ok') return this.submit(isOwner);
      const numbered = /^(\d+)\s*[:：]\s*([\s\S]+)$/.exec(text.trim());
      const qi = request.questions.length === 1 ? 0 : numbered ? Number(numbered[1]) - 1 : -1;
      const value = request.questions.length === 1 ? text.trim() : numbered?.[2].trim() ?? '';
      const q = request.questions[qi];
      if (!q || !value) return false;
      const indices = /^\d+(?:\s*[,，]\s*\d+)*$/.test(value) ? value.split(/[,，]/).map(v => Number(v.trim()) - 1) : [];
      const numberedChoice = indices.length > 0 && (q.multiSelect || indices.length === 1)
        && indices.every(index => q.options?.[index]);
      const answer = encodeAskOptionAnswers(q.multiSelect === true, numberedChoice
        ? [...new Set(indices)].sort((a, b) => a - b).map(index => q.options![index].label) : [value]);
      if (askAnswerError(q, answer)) return false;
      if (numberedChoice) {
        written.delete(qi); selections.set(qi, new Set(indices));
      } else { written.set(qi, value); selections.delete(qi); }
      revision += 1;
      if (request.questions.length === 1 && !q.multiSelect) {
        submitted = true;
        controls.answer(attributeImQuestion({ kind: 'ask_user_question', answers: { [answerKey(q)]: answerFor(qi) } }, isOwner));
      }
      await update();
      return true;
    },
    async click(buttonId: string, isOwner?: boolean): Promise<boolean> {
      if (closed || submitted || !buttonId.startsWith(`${id}:${revision}:`)) return false;
      const action = buttonId.slice(`${id}:${revision}:`.length);
      if (action === 'submit') {
        const answers: Record<string, string> = {};
        request.questions.forEach((q, qi) => {
          const value = answerFor(qi);
          answers[answerKey(q)] = value;
        });
        const missing = request.questions.flatMap((q, qi) =>
          (!answers[answerKey(q)] && q.answerConstraints?.required !== false)
            || askAnswerError(q, answers[answerKey(q)]!) ? [qi + 1] : []);
        if (!Object.keys(answers).length || missing.length > 0) {
          const warning = look.single || request.questions.length === 1
            ? imText('imBot.text.questions.unansweredSingle')
            : imText('imBot.text.questions.unanswered', { numbers: missing.join(imText('imBot.text.questions.numberSeparator')) });
          await update(`${warning}\n${hintText()}`);
          return false;
        }
        submitted = true;
        controls.answer(attributeImQuestion({ kind: 'ask_user_question', answers }, isOwner));
        await update();
        return true;
      }
      if (!/^\d+:\d+$/.test(action)) return false;
      const [qi, oi] = action.split(':').map(Number);
      const q = request.questions[qi];
      if (!Number.isInteger(qi) || !Number.isInteger(oi) || !q?.options?.[oi]
        || askAnswerError(q, q.options[oi].label)) return false;
      written.delete(qi);
      const selected = selections.get(qi) ?? new Set<number>();
      if (selected.has(oi)) selected.delete(oi);
      else { if (!q.multiSelect) selected.clear(); selected.add(oi); }
      selections.set(qi, selected);
      revision += 1;
      if (request.questions.length === 1 && !q.multiSelect && selected.size === 1) {
        submitted = true;
        controls.answer(attributeImQuestion({ kind: 'ask_user_question', answers: { [answerKey(q)]: q.options[oi].label } }, isOwner));
      }
      await update();
      return true;
    },
  };
}
