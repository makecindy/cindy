import { describe, expect, it } from 'vitest';
import { isRuntimeNoticeMeta, runtimeNoticeForEvent } from '../runtimeNotice';

const code = 'CINDY_EXPECTED_HELPER_UNAVAILABLE';
const trusted = { type: 'text', source: 'codex', standaloneText: true, data: { code, text: 'notice' } };

describe('runtime notice recognition', () => {
  it('accepts only the standalone Codex unavailable event', () => {
    expect(runtimeNoticeForEvent(trusted)).toBe('codex-helper-unavailable');
    for (const event of [
      { ...trusted, source: 'claude-code' },
      { ...trusted, source: 'pi' },
      { ...trusted, standaloneText: undefined },
      { ...trusted, type: 'error' },
      { ...trusted, data: { code: 'CINDY_EXPECTED_HELPER_UNVERIFIED' } },
      { ...trusted, data: { text: code } },
    ]) {
      expect(runtimeNoticeForEvent(event)).toBeNull();
    }
  });

  it('matches only the exact stored marker', () => {
    expect(isRuntimeNoticeMeta({ runtimeNotice: 'codex-helper-unavailable' })).toBe(true);
    for (const meta of [null, undefined, {}, { runtimeNotice: true }, { runtimeNotice: 'other' }]) {
      expect(isRuntimeNoticeMeta(meta)).toBe(false);
    }
  });
});
