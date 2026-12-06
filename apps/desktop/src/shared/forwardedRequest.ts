import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from './locale.js';
export { verifiedOwnerRequestText } from '@cindy/maker-shared/auto-review-intent';

/** The four localized strings a forwarded-request receipt is built from. */
export interface ForwardedRequestCopy {
  sourcePresent: string;
  sourceMissing: string;
  userPrefix: string;
  agentPrefix: string;
}

/** Keep every historical dialect readable: persisted receipts are verified byte-for-byte. */
export type ForwardedRequestCopyTable = Record<SupportedLocale, ForwardedRequestCopy>;

// Importing the 13 catalogs here typed every one of their ~19k keys into every consumer of this
// widely shared module (Desktop main typecheck OOM, 2026-11-30). The host that owns the catalogs
// installs the four strings instead; until it does, formatting refuses to guess.
let installedCopyTable: ForwardedRequestCopyTable | null = null;

export function setForwardedRequestCopyTable(table: ForwardedRequestCopyTable): void {
  installedCopyTable = table;
}

function copyTable(): ForwardedRequestCopyTable {
  if (!installedCopyTable) throw new Error('forwarded-request copy table is not installed');
  return installedCopyTable;
}

/** Host-owned source evidence. It describes authorship, never execution permission. */
export interface ForwardedRequestSource {
  /**
   * The owner's words, quoted by the pre-2026-11-05 envelope. Plain-body receipts omit it:
   * where the request started is the ids below, and what was asked is `delegatedText`.
   */
  userText?: string | null;
  /** The task and accepted input where the owner's request started. */
  sessionId?: string;
  clientId?: string;
  /**
   * Older envelopes only: the sending host admitted this relay as the owner's request or its
   * accepted continuation, so `userText` is the owner's request for this task. Optional on the
   * wire; older hosts drop or never send it. Plain-body receipts use `delegatedText` instead.
   */
  ownerVerified?: true;
  /** The message body is the agent's own text, not the 用户原话 / Agent补充 envelope (2026-11-05). */
  plainBody?: true;
  /**
   * The sending host checked, in a turn that spoke for the owner, that the owner asked for this
   * hand-off (its Auto review, the owner's own confirmation, or Full Access); the body is exactly
   * this text. Its presence is the owner authority; the receiver reviews against it.
   */
  delegatedText?: string;
}

/** Kept under the existing protected, non-human input receipt. */
export interface AgentRequestReceipt {
  kind: 'agent-request' | 'delegated-continuation';
  request?: ForwardedRequestSource;
}

export function readForwardedRequestSource(value: unknown): ForwardedRequestSource | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  if (source.userText === null) return { userText: null };
  if (typeof source.sessionId !== 'string' || !source.sessionId
    || typeof source.clientId !== 'string' || !source.clientId) return null;
  if (source.plainBody === true) {
    return { sessionId: source.sessionId, clientId: source.clientId, plainBody: true,
      ...(typeof source.delegatedText === 'string' && source.delegatedText.trim()
        ? { delegatedText: source.delegatedText } : {}) };
  }
  if (typeof source.userText !== 'string') return null;
  return { userText: source.userText, sessionId: source.sessionId, clientId: source.clientId,
    ...(source.ownerVerified === true ? { ownerVerified: true as const } : {}) };
}

/** JSON string quoting keeps an agent-written label inside the supplement. No trimming or summarizing. */
/** Languages added after the wire format shipped: legacy receivers reject anything but the original set. */
const WIRE_ENGLISH_LOCALES = new Set<SupportedLocale>(['es', 'fr', 'de', 'pt-PT', 'pt-BR', 'it']);

export function formatForwardedRequest(source: ForwardedRequestSource, supplement: string, locale: SupportedLocale = DEFAULT_LOCALE): string {
  if (source.plainBody) return supplement;
  // New UI languages must also reach receivers released before those catalogs.
  // Until the wire negotiates dialect support, emit an existing English envelope.
  const wireLocale = WIRE_ENGLISH_LOCALES.has(locale) ? 'en' : locale;
  return formatReceiptDialect(source, supplement, wireLocale);
}

function formatReceiptDialect(source: ForwardedRequestSource, supplement: string, locale: SupportedLocale): string {
  const copy = copyTable()[locale];
  return [
    source.userText === null ? copy.sourceMissing : copy.sourcePresent,
    `${copy.userPrefix}${JSON.stringify(source.userText ?? '')}`,
    `${copy.agentPrefix}${JSON.stringify(supplement)}`,
  ].join('\n');
}

/** Validate the sender's locale independently of this computer's language. Includes the original Chinese format. */
export function matchesForwardedRequest(source: ForwardedRequestSource, body: string): boolean {
  // A plain body carries no quotation to compare; only a checked hand-off names its exact text.
  if (source.plainBody) return source.delegatedText !== undefined && source.delegatedText === body;
  const lines = body.split('\n');
  if (lines.length !== 3) return false;
  return SUPPORTED_LOCALES.some(locale => {
    const prefix = copyTable()[locale].agentPrefix;
    // Pre-localization hosts used a lowercase Chinese prefix. Keep their exact bodies valid.
    const legacyPrefix = locale === 'zh-CN' ? 'agent补充：' : null;
    const matchedPrefix = lines[2].startsWith(prefix) ? prefix
      : legacyPrefix && lines[2].startsWith(legacyPrefix) ? legacyPrefix : null;
    if (!matchedPrefix) return false;
    try {
      const supplement: unknown = JSON.parse(lines[2].slice(matchedPrefix.length));
      if (typeof supplement !== 'string') return false;
      const expected = formatReceiptDialect(source, supplement, locale);
      if (expected === body) return true;
      if (locale !== 'zh-CN' || matchedPrefix !== legacyPrefix) return false;
      // Original Chinese hosts predate the localized source wording as well as the capitalized label.
      const legacySource = source.userText === null
        ? '[来源] 未找到可核验的用户原话。'
        : '[来源] 用户原话由宿主从已接收的输入原样保留。';
      return [legacySource, `${copyTable()['zh-CN'].userPrefix}${JSON.stringify(source.userText ?? '')}`,
        `${legacyPrefix}${JSON.stringify(supplement)}`].join('\n') === body;
    } catch { return false; }
  });
}

/** Main-process persistence capability: JSON / IPC cannot mint this key. */
export const FORWARDED_REQUEST_RECEIPT = Symbol('forwarded-request-receipt');
