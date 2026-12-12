import {
  makeMessageOp,
  type InteractionButton,
  type MessageOpAction,
} from '@cindy/slack-hook-protocol';
import { callWithTelegramRateLimitRetry, layoutTelegramCard } from '@cindy/im';

import {
  abortableSleep,
  isMsgOpOutcomeUnknown,
  MSG_OP_UNKNOWN_REPLAYS,
  msgOpErrorFromResult,
  TELEGRAM_OP_MARKER,
  TelegramMsgOpError,
  type MsgOpResultRouter,
  type MsgOpSendFn,
} from './telegramMsgOp.js';

export interface OfficialInteractionCard {
  interactionId: string;
  kind: string;
  title: string;
  body: string;
  buttons: InteractionButton[];
}

type CardState = { mode: 'client'; messageId: string } | { mode: 'legacy' } | { mode: 'lost' };

export interface OfficialTelegramCardPublisherDeps {
  connectionId: string;
  requestId: string;
  externalKey: string;
  getSend: () => MsgOpSendFn | undefined;
  router: MsgOpResultRouter;
  legacy: {
    open(card: OfficialInteractionCard): void;
    close(interactionId: string, reason: string): void;
  };
  log: { info(msg: string): void; warn(msg: string): void };
  resultTimeoutMs?: number;
}

export interface OfficialTelegramCardPublisher {
  open(card: OfficialInteractionCard): void;
  close(interactionId: string, reason: string): void;
  drain(timeoutMs?: number): Promise<void>;
  dispose(): void;
}

const CARD_DRAIN_TIMEOUT_MS = 5_000;

export function createOfficialTelegramCardPublisher(
  deps: OfficialTelegramCardPublisherDeps,
): OfficialTelegramCardPublisher {
  const { connectionId, requestId, externalKey, router, log } = deps;
  const cards = new Map<string, Promise<CardState>>();
  const inflight = new Set<Promise<unknown>>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    inflight.add(promise);
    void promise.finally(() => inflight.delete(promise)).catch(() => undefined);
    return promise;
  };
  const abort = new AbortController();
  const sleep = abortableSleep(abort.signal);
  const isLive = (): boolean => !abort.signal.aborted;

  async function perform(
    interactionId: string,
    opIdBase: string,
    action: MessageOpAction,
    interactionClosed: boolean,
  ): Promise<string | null> {
    let attempt = 0;
    let replays = 0;
    const once = async (): Promise<string | null> => {
      if (!isLive()) throw new TelegramMsgOpError('telegram card publisher is disposed');
      const send = deps.getSend();
      if (!send) throw new TelegramMsgOpError('telegram card publisher is offline');
      const opId = `${opIdBase}:${attempt}`;
      const result = await router.request(
        connectionId,
        send,
        makeMessageOp({
          opId,
          requestId,
          scope: { externalKey },
          purpose: 'interaction-card',
          interactionId,
          ...(interactionClosed ? { interactionClosed: true } : {}),
          action,
        }),
        opId,
        deps.resultTimeoutMs,
      );
      if (isMsgOpOutcomeUnknown(result)) {
        throw new TelegramMsgOpError(`telegram msg.op ${opId} outcome unknown`);
      }
      if (result!.ok) return result!.messageId ?? result!.messageIds?.[0] ?? null;
      attempt += 1;
      throw msgOpErrorFromResult(result!);
    };
    for (;;) {
      try {
        return await callWithTelegramRateLimitRetry(once, { sleep, isLive });
      } catch (err) {
        const unknown =
          err instanceof TelegramMsgOpError && err.errorCode === undefined && !err.serverCode;
        if (unknown && isLive() && replays < MSG_OP_UNKNOWN_REPLAYS) {
          replays += 1;
          continue;
        }
        throw err;
      }
    }
  }

  async function publish(card: OfficialInteractionCard): Promise<CardState> {
    const { html, rows } = layoutTelegramCard({
      title: card.title,
      body: card.body,
      buttons: card.buttons,
    });
    try {
      const messageId = await perform(
        card.interactionId,
        `${requestId}${TELEGRAM_OP_MARKER.card}${card.interactionId}:open`,
        {
          kind: 'send',
          text: html,
          tier: 'html',
          buttons: rows.map((row) =>
            row.map(({ button, text }) => ({ token: button.id, label: text })),
          ),
        },
        false,
      );
      if (messageId !== null) return { mode: 'client', messageId };
      log.warn(
        `telegram card ${card.interactionId} published without a messageId; it cannot be closed`,
      );
      return { mode: 'lost' };
    } catch (err) {
      const unknown =
        err instanceof TelegramMsgOpError && err.errorCode === undefined && !err.serverCode;
      if (unknown || !isLive()) {
        log.warn(`telegram card ${card.interactionId} outcome unknown; not falling back`);
        return { mode: 'lost' };
      }
      log.info(
        `telegram card ${card.interactionId} rejected (${err instanceof Error ? err.message : String(err)}); falling back to interaction.request`,
      );
      deps.legacy.open(card);
      return { mode: 'legacy' };
    }
  }

  return {
    open(card) {
      if (!isLive() || cards.has(card.interactionId)) return;
      cards.set(card.interactionId, track(publish(card)));
    },
    close(interactionId, reason) {
      const pending = cards.get(interactionId);
      if (!pending) return;
      cards.delete(interactionId);
      void track(
        pending.then(async (state) => {
          if (state.mode === 'legacy') {
            deps.legacy.close(interactionId, reason);
            return;
          }
          if (state.mode !== 'client' || !isLive()) return;
          const { html } = layoutTelegramCard({ body: reason, buttons: [] });
          try {
            await perform(
              interactionId,
              `${requestId}${TELEGRAM_OP_MARKER.card}${interactionId}:close`,
              { kind: 'edit', messageId: state.messageId, text: html, tier: 'html', buttons: [] },
              true,
            );
          } catch (err) {
            log.warn(
              `telegram card ${interactionId} close failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }),
      );
    },
    async drain(timeoutMs = CARD_DRAIN_TIMEOUT_MS) {
      if (inflight.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...inflight]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    },
    dispose() {
      abort.abort();
      cards.clear();
    },
  };
}
