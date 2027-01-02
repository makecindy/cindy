import { randomUUID } from 'node:crypto';
import { appendTelegramGroupHtmlSignature, layoutTelegramCard } from '@cindy/im';
import { makeMessageOp, MESSAGE_OP_ERROR_RATE_LIMITED } from '@cindy/slack-hook-protocol';
import { TELEGRAM_OP_MARKER, MSG_OP_UNKNOWN_REPLAYS, isMsgOpOutcomeUnknown, type MsgOpResultRouter, type MsgOpSendFn } from './telegramMsgOp';
import { createQuestionCard, retryQuestionSend, type QuestionRequest } from '../im/shared/questionCard';
import type { QuestionControls } from '../maker-ipc/interactionRouter';

const TELEGRAM_HTML_MAX_CHARS = 4096;

export function createTelegramNoticePublisher(deps: {
  connectionId: string;
  requestId: string;
  externalKey: string;
  directMessage?: boolean;
  ownerName?: string | null;
  locale?: string;
  getSend(): MsgOpSendFn | undefined;
  router: MsgOpResultRouter;
  register(id: string, click: (button: string, text?: string) => Promise<boolean>): () => void;
  signals?: () => readonly (AbortSignal | undefined)[];
  log?: { warn(msg: string): void };
}) {
  let accepting = true;
  const drainAbort = new AbortController();
  const initial = new Set<Promise<void>>();
  return {
    async open(request: QuestionRequest, controls: QuestionControls): Promise<void> {
      if (!accepting) return;
      let messageId: string | undefined;
      let attempted = false;
      let cardSettled = false;
      void controls.settled.then(() => { cardSettled = true; }, () => { cardSettled = true; });
      const retrySignals = [...(deps.signals?.() ?? []), request.delivery === 'async' ? undefined : drainAbort.signal];
      const interactionId = randomUUID();
      const card = createQuestionCard(request, controls, async (spec, closed) => {
        if (!messageId && attempted) throw new Error('question send already attempted');
        const send = deps.getSend();
        if (!send) throw new Error('question channel unavailable');
        const { html: rawHtml, rows } = layoutTelegramCard(spec);
        const signedHtml =
          deps.directMessage === false
            ? appendTelegramGroupHtmlSignature(rawHtml, deps.ownerName, deps.locale)
            : rawHtml;
        const html = signedHtml.length <= TELEGRAM_HTML_MAX_CHARS ? signedHtml : rawHtml;
        const buttons = rows.map(row => row.map(({ button, text }) => ({ token: button.id, label: text })));
        attempted = true;
        const sendOnce = async () => {
          let transmitted = false;
          const opId = `${deps.requestId}${TELEGRAM_OP_MARKER.notice}${randomUUID()}`;
          const frame = makeMessageOp({
            opId, requestId: deps.requestId, scope: { externalKey: deps.externalKey },
            purpose: 'turn-notice', interactionId, questionMode: request.delivery === 'async' ? 'async' : 'blocking',
            ...(messageId && closed ? { interactionClosed: true } : {}),
            action: { ...(messageId ? { kind: 'edit' as const, messageId } : { kind: 'send' as const }),
              text: html, tier: 'html', buttons },
          });
          let res = await deps.router.request(deps.connectionId, m => (transmitted = send(m)), frame, opId, 10_000);
          for (let replay = 0; messageId && isMsgOpOutcomeUnknown(res)
            && replay < MSG_OP_UNKNOWN_REPLAYS && deps.getSend() === send; replay += 1) {
            res = await deps.router.request(deps.connectionId, send, frame, opId, 10_000);
          }
          return { res, transmitted };
        };
        const { res: result } = messageId ? await sendOnce() : await retryQuestionSend(sendOnce, ({ res, transmitted }, d) =>
          res?.ok ? undefined : !transmitted ? d
            : res?.errorCode !== MESSAGE_OP_ERROR_RATE_LIMITED && res?.channelErrorCode !== 429 ? undefined
              : typeof res.retryAfterMs === 'number' && res.retryAfterMs > 0 ? Math.min(res.retryAfterMs, 15_000) : d,
        () => !cardSettled && deps.getSend() === send, controls.settled, retrySignals);
        if (!result?.ok || !result.messageId) throw new Error('question delivery not confirmed');
        messageId = result.messageId;
      });
      const unregister = deps.register(interactionId, (button, text) => button === 'question:reply' && text !== undefined
        ? card.replyText(text) : card.click(button));
      void controls.settled.finally(unregister).catch(() => undefined);
      if (request.delivery !== 'async') {
        initial.add(card.completed);
        void card.completed.finally(() => { initial.delete(card.completed); });
      }
      initial.add(card.ready);
      try { await card.ready; } catch (error) {
        unregister(); if (!cardSettled) deps.log?.warn(`telegram question ${deps.requestId} could not be shown`); throw error;
      } finally { initial.delete(card.ready); }
    },
    async drain(): Promise<void> {
      accepting = false;
      drainAbort.abort();
      if (!initial.size) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.allSettled([...initial]),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000); timer.unref?.(); })]);
      } finally { if (timer) clearTimeout(timer); }
    },
  };
}
