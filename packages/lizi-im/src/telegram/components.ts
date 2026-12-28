import type { IMCardActionEvent, InteractiveCardSpec, InteractiveCardVerbatim } from '../types.js';
import { completeCommandSpec, FENCE, splitVerbatim } from '../verbatim.js';
import type { TgCallbackQuery } from './api.js';
import { decodeCallbackData, encodeCallbackData, encodeMessageId, encodeLaneUserId } from './codec.js';
import { TELEGRAM_CARD_LAYOUT } from './cardLayout.js';
import { capRenderedText } from './htmlCap.js';
import { markdownToTelegramHtml, renderCodeBlock } from './markdown.js';

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramCardLayoutInput<B extends { label: string }> {
  title?: string;
  body: string;
  buttons: readonly B[];
  verbatim?: InteractiveCardVerbatim;
}

function renderCardText({ title, body, verbatim }: Omit<TelegramCardLayoutInput<never>, 'buttons'>): string {
  const split = splitVerbatim(body, verbatim?.text);
  const html = split
    ? [
        markdownToTelegramHtml(split.before).html,
        renderCodeBlock(split.text, split.opener.slice(FENCE.length).trim()),
        markdownToTelegramHtml(split.after).html,
      ].join('')
    : markdownToTelegramHtml(body).html;
  return `${title ? `<b>${escapeTitle(title)}</b>\n\n` : ''}${html}`;
}

export function buildCompleteCommand(
  spec: InteractiveCardSpec,
): { html: string } | { fileText: string } | null {
  if (!spec.verbatim) return null;
  const { text, full } = spec.verbatim;
  const max = TELEGRAM_CARD_LAYOUT.cardTextMax;
  if (full === text && renderCardText(spec).length <= max) return null;
  const html = renderCardText(completeCommandSpec(spec, full));
  return html.length <= max ? { html } : { fileText: full };
}

export function layoutTelegramCard<B extends { label: string }>(
  spec: TelegramCardLayoutInput<B>,
): { html: string; rows: Array<Array<{ button: B; text: string }>> } {
  const html = capRenderedText(renderCardText(spec), TELEGRAM_CARD_LAYOUT.cardTextMax);

  const rows: Array<Array<{ button: B; text: string }>> = [];
  let pendingPair: { button: B; text: string } | null = null;
  for (const button of spec.buttons) {
    const rendered = { button, text: button.label.slice(0, TELEGRAM_CARD_LAYOUT.buttonLabelMax) };
    if (button.label.length <= TELEGRAM_CARD_LAYOUT.pairLabelMax) {
      if (pendingPair) {
        rows.push([pendingPair, rendered]);
        pendingPair = null;
      } else {
        pendingPair = rendered;
      }
      continue;
    }
    if (pendingPair) {
      rows.push([pendingPair]);
      pendingPair = null;
    }
    rows.push([rendered]);
  }
  if (pendingPair) rows.push([pendingPair]);
  return { html, rows };
}

export function buildCardPayload(spec: InteractiveCardSpec): {
  html: string;
  replyMarkup: { inline_keyboard: TelegramInlineKeyboardButton[][] } | undefined;
} {
  const { html, rows } = layoutTelegramCard(spec);
  return {
    html,
    replyMarkup: {
      inline_keyboard: rows.map((row) =>
        row.map(({ button, text }) => ({
          text,
          callback_data: encodeCallbackData(button.id, button.payload ?? {}),
        })),
      ),
    },
  };
}

export function hasLiveCallbackToken(message: TgCallbackQuery['message']): boolean {
  const rows = message?.reply_markup?.inline_keyboard;
  if (!rows) return true;
  const tokens = rows.flat().map((b) => b?.callback_data);
  const known = tokens.filter((data): data is string => typeof data === 'string');
  if (known.length === 0) return true;
  return known.some((data) => decodeCallbackData(data) !== null);
}

export function parseCallbackQuery(q: TgCallbackQuery): IMCardActionEvent | null {
  if (!q.data || !q.message) return null;
  const decoded = decodeCallbackData(q.data);
  if (!decoded) return null;
  const chat = q.message.chat;
  const isPrivate = chat.type === 'private';
  const laneThreadId =
    q.message.is_topic_message === true && q.message.message_thread_id !== undefined
      ? String(q.message.message_thread_id)
      : '';
  return {
    channelName: 'telegram',
    senderId: isPrivate ? String(q.from.id) : encodeLaneUserId(String(chat.id), laneThreadId),
    chatId: String(chat.id),
    messageId: encodeMessageId(String(chat.id), String(q.message.message_id)),
    buttonId: decoded.buttonId,
    payload: decoded.payload,
    threadTs: undefined,
    scopeKey: undefined,
  };
}

function escapeTitle(title: string): string {
  return title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
