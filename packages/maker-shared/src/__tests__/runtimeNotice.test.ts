import { describe, expect, it } from 'vitest';
import { isRuntimeNoticeMeta, runtimeNoticeForEvent } from '../runtimeNotice';
import { buildSessionMessagePreviewIndex } from '../sessionList';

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

describe('loaded message preview', () => {
  const row = (content: string, runtimeNotice?: string) => ({
    id: content, clientId: content, sessionId: 's', role: 'assistant' as const, content,
    toolUseId: null, agentMeta: runtimeNotice ? { runtimeNotice } : null, createdAt: '2026-01-01T00:00:00.000Z',
  });

  it('keeps the last real reply ahead of notices and shows nothing for notices alone', () => {
    const notice = row('notice', 'codex-helper-unavailable');
    const preview = (...rows: ReturnType<typeof row>[]) =>
      buildSessionMessagePreviewIndex(['s'], () => rows as never).get('s');
    expect(preview(row('answer'), notice, notice)).toBe('answer');
    expect(preview(notice)).toBeUndefined();
    expect(preview(row('answer'), notice, row('later'))).toBe('later');
  });
});
