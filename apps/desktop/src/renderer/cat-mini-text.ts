import { t } from 'i18next';
const ZERO_WIDTH_RE = /[\u200B\u2060\uFEFF]/g;
const BARE_URL_RE =
  /\b(?:https?|cindy-media|cindy|file|mailto):\/\/[^\s)>\]」》"'`]+|\blibrary:[^\s)>\]」》"'`]+/gi;

export function formatMiniUnreadSummary(raw: string | null | undefined, maxChars = 110): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw.slice(0, 8192).replace(ZERO_WIDTH_RE, '').replace(/\r\n?/g, '\n');
  let hadImage = false;
  let hadCode = false;

  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, () => {
    hadImage = true;
    return ' ';
  });
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, (_match, label: string) => {
    const cleanLabel = label.trim();
    if (!cleanLabel || /^(?:https?|cindy-media|cindy|file|mailto):\/\//i.test(cleanLabel))
      return ' ';
    return cleanLabel;
  });
  text = text.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_match, body: string) => {
    hadCode = true;
    const single = body.replace(/\s+/g, ' ').trim();
    return single.length > 0 && single.length <= 36 ? ` ${single} ` : ' ';
  });
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(BARE_URL_RE, ' ');
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
  text = text
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*[-*_]{3,}\s*$/, '')
        .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, '')
        .trim(),
    )
    .filter(Boolean)
    .join(' ');
  text = text
    .replace(/\*\*|__|~~/g, '')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(
      /(^|[\s(（[【「『,，。!！?？:：;；])_([^_\s][^_]*?)_(?=$|[\s)）\]】」』,，。!！?？:：;；])/g,
      '$1$2',
    );
  text = text.replace(/\(\s*\)|（\s*）|\[\s*\]|【\s*】/g, '');
  text = text.replace(/\s+/g, ' ').trim();

  if (!text) {
    if (hadImage) return '[' + t('settings.notifications.chat.image') + ']';
    if (hadCode) return '[' + t('desktopCat.code') + ']';
    return '';
  }
  const characters = Array.from(text);
  if (characters.length > maxChars) {
    return (
      characters
        .slice(0, Math.max(0, maxChars - 1))
        .join('')
        .trimEnd() + '…'
    );
  }
  return text;
}
export function miniSendErrorText(error: unknown, voice = false): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const inner = raw
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^(?:\w*Error):\s*/, '')
    .trim();
  const reason =
    inner && inner.length <= 160 ? inner : t('issueTracker.comments.composer.errorSendFailed');
  return t(voice ? 'desktopCat.voiceFail' : 'desktopCat.draft', { reason });
}
