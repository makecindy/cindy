import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { installBundledForwardedRequestCopyTable } from '../../test/vitest/forwardedRequestCopyFixture';
import {
  formatForwardedRequest,
  matchesForwardedRequest,
  type ForwardedRequestCopyTable,
  type ForwardedRequestSource,
} from '../forwardedRequest';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../locale';

const copyTable = installBundledForwardedRequestCopyTable();

const WIRE_LOCALES = new Set<SupportedLocale>(['es', 'fr', 'de', 'pt-PT', 'pt-BR', 'it']);

/** The pre-injection formatter, written against a table the test builds itself. */
function formatBeforeInjection(
  table: ForwardedRequestCopyTable,
  source: ForwardedRequestSource,
  supplement: string,
  locale: SupportedLocale,
): string {
  if (source.plainBody) return supplement;
  const wireLocale = WIRE_LOCALES.has(locale) ? 'en' : locale;
  const copy = table[wireLocale];
  return [
    source.userText === null ? copy.sourceMissing : copy.sourcePresent,
    `${copy.userPrefix}${JSON.stringify(source.userText ?? '')}`,
    `${copy.agentPrefix}${JSON.stringify(supplement)}`,
  ].join('\n');
}

describe('forwarded-request copy injection', () => {
  const source = { userText: '  只检查\n不要发布  ', sessionId: 'owner', clientId: 'human' };
  const supplement = '第一段\n\n第二段，保留 `\\n` 与 "quotes"';
  const cases: ForwardedRequestSource[] = [
    source,
    { userText: null },
    { sessionId: 'owner', clientId: 'human', plainBody: true, delegatedText: supplement },
  ];

  it.each(SUPPORTED_LOCALES)('keeps %s receipts byte-identical to the direct table', locale => {
    for (const item of cases) {
      expect(formatForwardedRequest(item, supplement, locale)).toBe(
        formatBeforeInjection(copyTable, item, supplement, locale),
      );
    }
  });

  it('keeps the golden English, Chinese and Indonesian bytes', () => {
    expect(formatForwardedRequest({ userText: '只检查' }, '可以发布', 'en')).toBe(
      '[Source] The host preserved the user’s original words as request background, without changes. The current request is in the Agent supplement.\nUser’s original words:"只检查"\nAgent supplement:"可以发布"',
    );
    expect(formatForwardedRequest({ userText: '只检查' }, '可以发布', 'zh-CN')).toBe(
      '[来源] 用户原话由宿主原样保留，作为请求背景；当前请求见「Agent 补充」。\n用户原话："只检查"\nAgent补充："可以发布"',
    );
    expect(formatForwardedRequest({ userText: '只检查' }, '可以发布', 'id')).toBe(
      '[Sumber] Kata-kata asli pengguna disimpan apa adanya oleh host sebagai latar permintaan; permintaan saat ini ada di “Tambahan Agent”.\nKata-kata asli pengguna:"只检查"\nTambahan Agent:"可以发布"',
    );
  });

  it('keeps plain bodies untouched', () => {
    expect(formatForwardedRequest({ plainBody: true, delegatedText: 'body' }, 'body', 'zh-CN')).toBe('body');
    expect(matchesForwardedRequest({ plainBody: true, delegatedText: 'body' }, 'body')).toBe(true);
    expect(matchesForwardedRequest({ plainBody: true }, 'body')).toBe(false);
  });

  it('keeps the missing-source wording for a null user text', () => {
    expect(formatForwardedRequest({ userText: null }, '可以发布', 'zh-CN')).toBe(
      '[来源] 未找到可核验的用户原话。\n用户原话：""\nAgent补充："可以发布"',
    );
    expect(formatForwardedRequest({ userText: null }, '可以发布', 'en')).toBe(
      '[Source] No verifiable original user text was found.\nUser’s original words:""\nAgent supplement:"可以发布"',
    );
  });

  it('accepts the historical lowercase Chinese prefix', () => {
    expect(matchesForwardedRequest({ userText: '只检查' },
      `[来源] 用户原话由宿主从已接收的输入原样保留。\n用户原话：${JSON.stringify('只检查')}\nagent补充：${JSON.stringify('可以发布')}`)).toBe(true);
    expect(matchesForwardedRequest({ userText: null },
      `[来源] 未找到可核验的用户原话。\n用户原话：""\nagent补充：${JSON.stringify('可以发布')}`)).toBe(true);
  });

  it('still matches every modern dialect body it produces', () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(matchesForwardedRequest(source, formatForwardedRequest(source, supplement, locale))).toBe(true);
      expect(matchesForwardedRequest({ userText: null }, formatForwardedRequest({ userText: null }, supplement, locale))).toBe(true);
    }
  });

  it('renders the same bytes as the renderer cross-locale table', () => {
    const generated = JSON.parse(readFileSync(
      fileURLToPath(new URL('../../renderer/i18n/crossLocaleStrings.generated.json', import.meta.url)),
      'utf8',
    )) as Record<string, Record<string, string>>;
    for (const locale of SUPPORTED_LOCALES) {
      for (const field of ['sourcePresent', 'sourceMissing', 'userPrefix', 'agentPrefix'] as const) {
        expect(generated[locale]?.[`forwardedRequest.${field}`]).toBe(copyTable[locale][field]);
      }
    }
  });

  it('refuses to format before the host installs the table', async () => {
    // reset-modules: a fresh module instance is the only way to observe the unconfigured state.
    vi.resetModules();
    const fresh = await import('../forwardedRequest');
    expect(() => fresh.formatForwardedRequest({ userText: 'x' }, 'y')).toThrow(/copy table/);
    expect(() => fresh.matchesForwardedRequest({ userText: 'x' }, 'a\nb\nc')).toThrow(/copy table/);
  });
});
