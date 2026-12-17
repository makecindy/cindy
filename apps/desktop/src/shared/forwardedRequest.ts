import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from './locale.js';
export { verifiedOwnerRequestText } from '@cindy/maker-shared/auto-review-intent';

export interface ForwardedRequestCopy {
  sourcePresent: string;
  sourceMissing: string;
  userPrefix: string;
  agentPrefix: string;
}

export type ForwardedRequestCopyTable = Record<SupportedLocale, ForwardedRequestCopy>;

let installedCopyTable: ForwardedRequestCopyTable | null = null;

export function setForwardedRequestCopyTable(table: ForwardedRequestCopyTable): void {
  installedCopyTable = table;
}

function copyTable(): ForwardedRequestCopyTable {
  if (!installedCopyTable) throw new Error('forwarded-request copy table is not installed');
  return installedCopyTable;
}

export interface ForwardedRequestSource {
  userText?: string | null;
  sessionId?: string;
  clientId?: string;
  ownerVerified?: true;
  plainBody?: true;
  delegatedText?: string;
}

export interface AgentRequestReceipt {
  kind: 'agent-request' | 'delegated-continuation';
  request?: ForwardedRequestSource;
  interrupted?: true;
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

export function formatForwardedRequest(source: ForwardedRequestSource, supplement: string, locale: SupportedLocale = DEFAULT_LOCALE): string {
  if (source.plainBody) return supplement;
  const wireLocale = locale === 'es' || locale === 'fr' || locale === 'de' || locale === 'pt-PT' || locale === 'pt-BR' || locale === 'it'
    ? 'en' : locale;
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

export function matchesForwardedRequest(source: ForwardedRequestSource, body: string): boolean {
  if (source.plainBody) return source.delegatedText !== undefined && source.delegatedText === body;
  const lines = body.split('\n');
  if (lines.length !== 3) return false;
  return SUPPORTED_LOCALES.some(locale => {
    const prefix = copyTable()[locale].agentPrefix;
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
      const legacySource = source.userText === null
        ? '[来源] 未找到可核验的用户原话。'
        : '[来源] 用户原话由宿主从已接收的输入原样保留。';
      return [legacySource, `${copyTable()['zh-CN'].userPrefix}${JSON.stringify(source.userText ?? '')}`,
        `${legacyPrefix}${JSON.stringify(supplement)}`].join('\n') === body;
    } catch { return false; }
  });
}

export const FORWARDED_REQUEST_RECEIPT = Symbol('forwarded-request-receipt');
