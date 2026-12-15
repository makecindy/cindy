import { decodeTelegramHtmlEntities, escapeHtml } from './telegram/markdown.js';

const NO_REPLY = 'NO_REPLY';
const OWNER_NAME_MAX_CHARS = 40;
const SIGNATURE_LINE_MAX_CHARS = 120;

const STORED_OWNERSHIP_SUFFIX = /\) · (你的|其他成员)$/;
const BARE_NUMERIC_ID = /^-?\d+$/;
const RAW_FEISHU_ID = /^(?:ou|on)_[0-9a-f]{16,}$/i;

export function sanitizeSharedBotOwnerName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw
    .replace(/[\r\n\t\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/@+/g, '')
    .replace(/[*`~\\[\]<>]/g, '')
    .replace(/_{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^_|_$/g, '')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length > OWNER_NAME_MAX_CHARS) {
    cleaned = cleaned.slice(0, OWNER_NAME_MAX_CHARS).trim();
  }
  if (!cleaned) return null;
  if (BARE_NUMERIC_ID.test(cleaned) || RAW_FEISHU_ID.test(cleaned)) return null;
  return cleaned;
}

function isChineseLocale(locale?: string): boolean {
  if (!locale || !locale.trim()) return true;
  return locale.trim().toLowerCase().startsWith('zh');
}

export function formatSharedBotPlainSignature(
  ownerName: string | null | undefined,
  locale?: string,
): string | null {
  const owner = sanitizeSharedBotOwnerName(ownerName);
  if (!owner) return null;
  return isChineseLocale(locale) ? `— ${owner} 的 Cindy` : `— ${owner}'s Cindy`;
}

export function formatSharedBotMarkdownSignature(
  ownerName: string | null | undefined,
  locale?: string,
): string | null {
  const plain = formatSharedBotPlainSignature(ownerName, locale);
  return plain ? `*${plain}*` : null;
}

export function formatSharedBotHtmlSignature(
  ownerName: string | null | undefined,
  locale?: string,
): string | null {
  const plain = formatSharedBotPlainSignature(ownerName, locale);
  return plain ? `<i>${escapeHtml(plain)}</i>` : null;
}

function unwrapSignatureLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('*') && trimmed.endsWith('*') && !trimmed.startsWith('**')) {
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith('_') && trimmed.endsWith('_') && !trimmed.startsWith('__')) {
    return trimmed.slice(1, -1).trim();
  }
  if (/^<i>[\s\S]*<\/i>$/i.test(trimmed)) {
    return decodeTelegramHtmlEntities(trimmed.slice(3, -4)).trim();
  }
  return trimmed;
}

function parseSignatureLineOwner(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > SIGNATURE_LINE_MAX_CHARS) return null;
  const inner = unwrapSignatureLine(trimmed);
  let rest: string;
  if (inner.startsWith('—')) rest = inner.slice(1);
  else if (inner.startsWith('–')) rest = inner.slice(1);
  else if (inner.startsWith('--')) rest = inner.slice(2);
  else return null;
  rest = rest.trim();
  if (!rest) return null;

  let rawOwner: string | null = null;
  if (/ 的 Cindy$/i.test(rest)) {
    rawOwner = rest.slice(0, -' 的 Cindy'.length).trim();
  } else if (/'s Cindy$/i.test(rest)) {
    rawOwner = rest.slice(0, -"'s Cindy".length).trim();
  } else if (/’s Cindy$/i.test(rest)) {
    rawOwner = rest.slice(0, -'’s Cindy'.length).trim();
  }
  if (!rawOwner) return null;
  return sanitizeSharedBotOwnerName(rawOwner);
}

export function hasTrailingSharedBotSignature(text: string): boolean {
  return extractOwnerFromTrailingSignature(text) !== null;
}

export function extractOwnerFromTrailingSignature(text: string): string | null {
  const trimmed = text.trimEnd();
  if (!trimmed) return null;
  const lastNewline = trimmed.lastIndexOf('\n');
  const lastLine = trimmed.slice(lastNewline + 1);
  const owner = parseSignatureLineOwner(lastLine);
  return owner && !findUnclosedCodeFence(trimmed) ? owner : null;
}

export function stripTrailingSharedBotSignature(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed) return text;
  const lastNewline = trimmed.lastIndexOf('\n');
  if (lastNewline === -1 || !hasTrailingSharedBotSignature(trimmed)) return text;
  const body = trimmed.slice(0, lastNewline).trimEnd();
  return body.length > 0 ? body : text;
}

function findUnclosedCodeFence(markdown: string): string | null {
  const lines = markdown.split('\n');
  let openChar: '`' | '~' | null = null;
  let openLen = 0;
  for (const line of lines) {
    if (openChar === null) {
      const tick = line.match(/^[ \t]{0,3}(`{3,})[^`]*$/);
      if (tick) {
        openChar = '`';
        openLen = tick[1]!.length;
        continue;
      }
      const tilde = line.match(/^[ \t]{0,3}(~{3,})/);
      if (tilde) {
        openChar = '~';
        openLen = tilde[1]!.length;
      }
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= openLen &&
        [...trimmed].every((ch) => ch === openChar)
      ) {
        openChar = null;
        openLen = 0;
      }
    }
  }
  return openChar?.repeat(openLen) ?? null;
}

export function closeUnclosedCodeFence(markdown: string): string {
  const fence = findUnclosedCodeFence(markdown);
  return fence ? `${markdown}\n${fence}` : markdown;
}

export function appendTelegramGroupMarkdownSignature(
  markdown: string,
  ownerName: string | null | undefined,
  locale?: string,
): string {
  const trimmed = markdown.trim();
  if (!trimmed || trimmed === NO_REPLY) return markdown;
  const sig = formatSharedBotMarkdownSignature(ownerName, locale);
  if (!sig) return markdown;
  if (hasTrailingSharedBotSignature(markdown)) return markdown;
  const safeBody = closeUnclosedCodeFence(markdown.trimEnd());
  return `${safeBody}\n\n${sig}`;
}

export function appendTelegramGroupPlainSignature(
  text: string,
  ownerName: string | null | undefined,
  locale?: string,
): string {
  const trimmed = text.trim();
  if (!trimmed || trimmed === NO_REPLY) return text;
  const sig = formatSharedBotPlainSignature(ownerName, locale);
  if (!sig) return text;
  if (hasTrailingSharedBotSignature(text)) return text;
  return `${text.trimEnd()}\n\n${sig}`;
}

export function appendTelegramGroupHtmlSignature(
  html: string,
  ownerName: string | null | undefined,
  locale?: string,
): string {
  const trimmed = html.trim();
  if (!trimmed) return html;
  const sig = formatSharedBotHtmlSignature(ownerName, locale);
  if (!sig) return html;
  if (hasTrailingSharedBotSignature(html)) return html;
  return `${html.trimEnd()}\n\n${sig}`;
}

export interface ParsedCindyBotAuthor {
  ownerName: string | null;
  ownership: 'self' | 'other' | 'unknown';
}

function readCindyBotOwnerName(label: string): string | null {
  if (!label.endsWith(')') || label.slice(0, 5).toLowerCase() !== 'cindy') return null;
  const open = label.slice(5, -1).trimStart();
  if (!open.startsWith('(')) return null;
  const contents = open.slice(1).trim();
  if (contents.slice(0, 3).toLowerCase() !== 'bot') return null;
  const tail = contents.slice(3).trimStart();
  if (!tail) return '';
  if (tail[0] !== '·' && tail[0] !== '•') return null;
  const ownerName = tail.slice(1).trim();
  return /[\r\n\u2028\u2029]/.test(ownerName) ? null : ownerName;
}

export function isBareCindyBotAuthor(authorName: string): boolean {
  return readCindyBotOwnerName(authorName.trim()) === '';
}

export function parseCindyBotAuthor(authorName: string): ParsedCindyBotAuthor | null {
  const label = authorName.trim();
  const suffix = label.match(STORED_OWNERSHIP_SUFFIX);
  const name = suffix ? label.slice(0, suffix.index! + 1) : label;
  const ownerName = readCindyBotOwnerName(name);
  if (ownerName === null) return null;
  return {
    ownerName: sanitizeSharedBotOwnerName(ownerName),
    ownership: suffix ? (suffix[1] === '你的' ? 'self' : 'other') : 'unknown',
  };
}

export function normalizeSharedBotStoredAuthor(
  author: {
    name: string;
    isBot?: boolean;
    ownerPrincipalId?: string;
    ownerName?: string;
  },
  currentPrincipalId: string,
  text?: string,
): string {
  if (author.isBot !== true) return author.name;
  const parsed = parseCindyBotAuthor(author.name);
  const resolvedOwner =
    sanitizeSharedBotOwnerName(author.ownerName) ??
    parsed?.ownerName ??
    (parsed && text ? extractOwnerFromTrailingSignature(text) : null);

  const label = resolvedOwner ? `Cindy(bot · ${resolvedOwner})` : 'Cindy(bot)';
  if (author.ownerPrincipalId) {
    const ownership = author.ownerPrincipalId === currentPrincipalId ? '你的' : '其他成员';
    return `${label} · ${ownership}`;
  }

  if (parsed && (resolvedOwner || parsed.ownership !== 'unknown')) return label;
  return author.name;
}

export function formatSharedBotGroupAuthor(
  authorName: string,
  options: {
    isBot: boolean;
    currentOwnerName?: string | null;
    fallbackText?: string;
  },
): string {
  if (!options.isBot) return authorName;
  const parsed = parseCindyBotAuthor(authorName);
  if (!parsed) return authorName;

  const owner =
    parsed.ownerName ??
    (options.fallbackText ? extractOwnerFromTrailingSignature(options.fallbackText) : null);

  if (parsed.ownership === 'self') {
    return owner ? `Cindy(bot · ${owner} · 你的)` : 'Cindy(bot · 你的)';
  }
  if (parsed.ownership === 'other') {
    return owner ? `Cindy(bot · ${owner} · 其他成员)` : 'Cindy(bot · 其他成员)';
  }
  if (!owner) return 'Cindy(bot)';

  const currentOwner = sanitizeSharedBotOwnerName(options.currentOwnerName);
  if (currentOwner && owner.toLowerCase() === currentOwner.toLowerCase()) {
    return `Cindy(bot · ${owner} · 你的)`;
  }
  return `Cindy(bot · ${owner})`;
}
