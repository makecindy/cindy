/**
 * sharedBotAttribution.ts
 * ---------------------------------------------------------------------------
 * 共享官方 IM Bot 群聊署名与群上下文身份标注（纯逻辑，无 I/O / Electron 依赖）。
 *
 * 产品约束：
 *   1. 只显示主人可读显示名，绝不显示模型名、设备名或裸数字/平台 ID；
 *   2. 绝不带 `@`（避免在群里触发 mention 提醒主人）；
 *   3. 仅用于多人共用同一官方 Bot 身份的群聊，私聊（DM）与个人独立自建 Bot 一律不加；
 *   4. 代码块末尾先闭合未闭合围栏再在代码块之外空一行署名；
 *   5. 幂等：正文末尾已有同类署名时不再重复拼接；
 *   6. 群上下文渲染时区分「自己的 Cindy」与「其他成员的 Cindy」，并剥离 bot 回复末尾的
 *      冗余系统署名以减少提示词噪音。
 */

import { escapeHtml } from './telegram/markdown.js';

const NO_REPLY = 'NO_REPLY';
const OWNER_NAME_MAX_CHARS = 40;
const SIGNATURE_LINE_MAX_CHARS = 120;

const CINDY_BOT_AUTHOR_PREFIX = /^cindy\s*\(\s*bot(?:\s*[·•]\s*(.*))?\s*\)$/i;
const BARE_NUMERIC_ID = /^-?\d+$/;
const RAW_FEISHU_ID = /^(?:ou|on)_[0-9a-f]{16,}$/i;

/**
 * 清洗并校验主人显示名：
 *   - 去除控制字符、换行并压缩空白；
 *   - 去除所有 `@`（绝不触发 mention）；
 *   - 去除可能破坏 Markdown / HTML 的格式字符；
 *   - 拒绝空串、裸数字 ID 与飞书原始 open_id/union_id（安全降级为 null，不拼署名）。
 */
export function sanitizeSharedBotOwnerName(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw
    .replace(/[\r\n\t\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/@+/g, '')
    .replace(/[*`~\\[\]<>]/g, '')
    .replace(/_{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^_+|_+$/g, '')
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

/** 共享 Bot 群聊署名的纯文本内容（不含外层斜体标签，如 `— Dash 的 Cindy` / `— Dash's Cindy`）。 */
export function formatSharedBotPlainSignature(
  ownerName: string | null | undefined,
  locale?: string,
): string | null {
  const owner = sanitizeSharedBotOwnerName(ownerName);
  if (!owner) return null;
  return isChineseLocale(locale) ? `— ${owner} 的 Cindy` : `— ${owner}'s Cindy`;
}

/** Telegram Markdown 斜体署名（方案 1：`*— <主人名> 的 Cindy*` / `*— <主人名>'s Cindy*`）。 */
export function formatSharedBotMarkdownSignature(
  ownerName: string | null | undefined,
  locale?: string,
): string | null {
  const plain = formatSharedBotPlainSignature(ownerName, locale);
  return plain ? `*${plain}*` : null;
}

/** Telegram HTML 斜体署名（方案 1：`<i>— <主人名> 的 Cindy</i>`）。 */
export function formatSharedBotHtmlSignature(
  ownerName: string | null | undefined,
  locale?: string,
): string | null {
  const plain = formatSharedBotPlainSignature(ownerName, locale);
  return plain ? `<i>${escapeHtml(plain)}</i>` : null;
}

/** 剥除单行外层的斜体标记（`*...*` / `_..._` / `<i>...</i>`），仅在成对包裹时剥除。 */
function unwrapSignatureLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('*') && trimmed.endsWith('*') && !trimmed.startsWith('**')) {
    return trimmed.slice(1, -1).trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith('_') && trimmed.endsWith('_') && !trimmed.startsWith('__')) {
    return trimmed.slice(1, -1).trim();
  }
  if (/^<i>[\s\S]*<\/i>$/i.test(trimmed)) {
    return trimmed
      .slice(3, -4)
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .trim();
  }
  return trimmed;
}

/** 从单行署名解析主人原文；非标准 Cindy 署名返回 null。线性扫描、长度有界，无回溯风险。 */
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

/** 判断文本末尾最后一行是否已经带有同类 Cindy 主人署名（幂等防双署名）。 */
export function hasTrailingSharedBotSignature(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed) return false;
  const lastNewline = trimmed.lastIndexOf('\n');
  const lastLine = trimmed.slice(lastNewline + 1);
  return parseSignatureLineOwner(lastLine) !== null;
}

/** 从正文末尾的系统署名提取主人显示名（仅用于 bot 消息兜底识别）。 */
export function extractOwnerFromTrailingSignature(text: string): string | null {
  const trimmed = text.trimEnd();
  if (!trimmed) return null;
  const lastNewline = trimmed.lastIndexOf('\n');
  const lastLine = trimmed.slice(lastNewline + 1);
  return parseSignatureLineOwner(lastLine);
}

/**
 * 剥除 bot 消息末尾的系统自动署名（用于 `<group_chat_context>` 渲染降噪）。
 * 只有剥除后仍有非空正文时才剥除，避免把仅含署名的消息变空。
 */
export function stripTrailingSharedBotSignature(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed) return text;
  const lastNewline = trimmed.lastIndexOf('\n');
  const lastLine = trimmed.slice(lastNewline + 1);
  if (parseSignatureLineOwner(lastLine) === null) return text;
  if (lastNewline === -1) return text;
  const body = trimmed.slice(0, lastNewline).trimEnd();
  return body.length > 0 ? body : text;
}

/**
 * 若 Markdown 正文末尾存在未闭合的代码块围栏（常见于流式输出中途），先补上闭合围栏，
 * 确保后续拼接的署名始终落在代码块之外、不破坏排版。
 */
export function closeUnclosedCodeFence(markdown: string): string {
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
  if (openChar === null) return markdown;
  return `${markdown}\n${openChar.repeat(openLen)}`;
}

/**
 * 在 Telegram 群聊 Markdown 正文末尾空一行追加斜体署名。
 * 空文本、NO_REPLY、拿不到可读主人名或末尾已有署名时原样返回。
 */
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

/**
 * 在 Telegram 群聊纯文本正文末尾空一行追加纯文本署名（用于 plain 回落与独立通知）。
 * 空文本、NO_REPLY、拿不到可读主人名或末尾已有署名时原样返回。
 */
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

/**
 * 在已渲染的 Telegram HTML 正文末尾空一行追加 HTML 斜体署名（如群内提问卡）。
 * 空文本、拿不到可读主人名或末尾已有署名时原样返回。
 */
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

/** 判断作者名是否为裸的 `Cindy(bot)`（未携带主人归属）。 */
export function isBareCindyBotAuthor(authorName: string): boolean {
  const match = authorName.trim().match(CINDY_BOT_AUTHOR_PREFIX);
  return match !== null && !(match[1] ?? '').trim();
}

/**
 * 解析 `Cindy(bot)` / `Cindy(bot · <主人名>)` / `Cindy(bot · <主人名> · 你的)` /
 * `Cindy(bot · <主人名> · 其他成员)` 形态；非 Cindy bot 返回 null。
 */
export function parseCindyBotAuthor(authorName: string): ParsedCindyBotAuthor | null {
  const match = authorName.trim().match(CINDY_BOT_AUTHOR_PREFIX);
  if (!match) return null;
  const detail = (match[1] ?? '').trim();
  if (!detail) return { ownerName: null, ownership: 'unknown' };
  const parts = detail
    .split(/[·•]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return { ownerName: null, ownership: 'unknown' };

  let ownership: 'self' | 'other' | 'unknown' = 'unknown';
  const last = parts[parts.length - 1]!;
  if (last === '你的' || last.toLowerCase() === 'yours') {
    ownership = 'self';
    parts.pop();
  } else if (last === '其他成员' || last.toLowerCase() === 'other') {
    ownership = 'other';
    parts.pop();
  }
  const rawOwner = parts.join(' ').trim();
  const ownerName = rawOwner ? sanitizeSharedBotOwnerName(rawOwner) : null;
  return { ownerName, ownership };
}

/**
 * 官方共享 Bot 的 `group.message` 入窗时规范化 `author` 字符串（无需改 SQLite schema）：
 *   - 若协议携带了结构化 `ownerPrincipalId`，按与当前绑定 `principalId` 精确比对结果写入
 *     `Cindy(bot · <主人名> · 你的)` 或 `Cindy(bot · <主人名> · 其他成员)`（同名不混淆）；
 *   - 若未携带 `ownerPrincipalId`，兼容保留服务端传入的 `Cindy(bot · <主人名>)`，并在裸
 *     `Cindy(bot)` 时优先补齐结构化 `ownerName` 或正文末尾署名中的主人名；
 *   - 非 bot 消息原样保留。
 */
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

  if (author.ownerPrincipalId) {
    if (author.ownerPrincipalId === currentPrincipalId) {
      return resolvedOwner ? `Cindy(bot · ${resolvedOwner} · 你的)` : 'Cindy(bot · 你的)';
    }
    return resolvedOwner ? `Cindy(bot · ${resolvedOwner} · 其他成员)` : 'Cindy(bot · 其他成员)';
  }

  if (parsed) {
    if (parsed.ownership === 'self') {
      return resolvedOwner ? `Cindy(bot · ${resolvedOwner} · 你的)` : 'Cindy(bot · 你的)';
    }
    if (parsed.ownership === 'other') {
      return resolvedOwner ? `Cindy(bot · ${resolvedOwner} · 其他成员)` : 'Cindy(bot · 其他成员)';
    }
    if (resolvedOwner) {
      return `Cindy(bot · ${resolvedOwner})`;
    }
  }
  return author.name;
}

/**
 * 拼装 `<group_chat_context>` 时渲染发言人标签：
 *   - 非 bot 行原样返回；
 *   - 共享 Cindy bot 行清晰标明不同主人的 Cindy，并与当前绑定主人比对区分「你的」vs 他人：
 *     如 `Cindy(bot · Dash · 你的)` vs `Cindy(bot · Fico)`；
 *   - 兼容老服务端仅发 `Cindy(bot)`（正文末尾含署名时自动回填主人名，无署名则保持 `Cindy(bot)`）。
 */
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
