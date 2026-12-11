import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parseLegalSegments } from '../LoginControls';
import { SUPPORTED_LOCALES } from '../../../../shared/locale';
import { CONSENT_DIALOG, CONSENT_ROW } from '../loginDesignTokens';

function loadLogin(locale: string): Record<string, unknown> {
  const raw = readFileSync(
    resolve(process.cwd(), `src/renderer/i18n/locales/${locale}/common.json`),
    'utf8',
  );
  return (JSON.parse(raw) as { login: Record<string, unknown> }).login;
}

describe('协议行与弹窗标题单行长度预算(全部语言)', () => {
  const estimate = (value: string) =>
    [...value].reduce((sum, character) => sum + ((character.codePointAt(0) ?? 0) <= 0xff ? 0.5 : 1), 0);
  const budgetUnits = ((CONSENT_ROW.width - CONSENT_ROW.radio.hitSize - CONSENT_ROW.gap) * 0.95) / CONSENT_ROW.fontSize;

  it.each(SUPPORTED_LOCALES)('%s:协议声明不超出协议行', (locale) => {
    const statement = parseLegalSegments(loadLogin(locale).consentStatement as string)
      .map((segment) => segment.text)
      .join('');
    expect(estimate(statement), statement).toBeLessThanOrEqual(budgetUnits);
  });

  it.each(SUPPORTED_LOCALES)('%s:协议弹窗标题不超出单行', (locale) => {
    const title = (loadLogin(locale).consentDialog as { title: string }).title;
    expect(estimate(title), title).toBeLessThanOrEqual((CONSENT_DIALOG.width * 0.95) / CONSENT_DIALOG.title.fontSize);
  });
});
