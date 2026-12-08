import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { reviewGitErrorText } from '../reviewGitErrorCopy';

const LOCALES = path.resolve(__dirname, '../../../../../i18n/locales');

function lookup(locale: string) {
  const messages = JSON.parse(fs.readFileSync(path.join(LOCALES, locale, 'common.json'), 'utf8'));
  return (key: string) => key.split('.').reduce((node, part) => node?.[part], messages) ?? key;
}

describe('review git error copy', () => {
  it('explains every non-interactive SSH refusal in every locale instead of the raw Host message', () => {
    const locales = fs.readdirSync(LOCALES);
    expect(locales).toHaveLength(13);
    for (const locale of locales) {
      const t = lookup(locale);
      for (const code of ['SSH_HOST_UNVERIFIED', 'SSH_PASSPHRASE_REQUIRED', 'SSH_AGENT_UNAVAILABLE', 'SSH_HOST_KEY_MISMATCH']) {
        const text = reviewGitErrorText(t, code, 'SSH workspace review could not connect to the remote host');
        expect(text, `${locale} ${code}`).not.toBe(`ipcError.${code}`);
        expect(text, `${locale} ${code}`).not.toMatch(/could not connect/);
      }
    }
  });

  it('points to the exact Remote Connection section name', () => {
    for (const locale of fs.readdirSync(LOCALES)) {
      const t = lookup(locale);
      const section = t('settings.sections.remoteControl');
      expect(reviewGitErrorText(t, 'SSH_HOST_UNVERIFIED', ''), locale).toContain(section);
      expect(reviewGitErrorText(t, 'SSH_PASSPHRASE_REQUIRED', ''), locale).toContain(section);
    }
  });

  it('keeps the Host message for every other code', () => {
    const t = lookup('zh-CN');
    expect(reviewGitErrorText(t, 'SSH_CONNECT_FAILED', 'raw')).toBe('raw');
    expect(reviewGitErrorText(t, 'PRECONDITION_FAILED', 'raw')).toBe('raw');
    expect(reviewGitErrorText(t, 'toString', 'raw')).toBe('raw');
    expect(reviewGitErrorText(t, null, 'raw')).toBe('raw');
  });
});
