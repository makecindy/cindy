import { describe, expect, it } from 'vitest';

import {
  normalizeSuggestedMarkdownFileName,
  sanitizeMarkdownExportFileName,
} from '../sessionMarkdownFileName';

describe('sanitizeMarkdownExportFileName', () => {
  it('replaces slashes, colons, control chars, and invalid symbols', () => {
    expect(sanitizeMarkdownExportFileName('Fix / login: bug\\path*?|"<>')).toBe(
      'Fix login bug path.md',
    );
    expect(sanitizeMarkdownExportFileName('Line1\u0000\nLine2\tEnd')).toBe('Line1 Line2 End.md');
  });

  it('truncates overly long titles by code points and UTF-8 bytes without breaking surrogate pairs', () => {
    const longAscii = 'a'.repeat(150);
    expect(sanitizeMarkdownExportFileName(longAscii)).toBe(`${'a'.repeat(80)}.md`);

    const longEmoji = '🎉'.repeat(90);
    const result = sanitizeMarkdownExportFileName(longEmoji);
    expect(result.endsWith('.md')).toBe(true);
    expect(new TextEncoder().encode(result).length).toBeLessThanOrEqual(255);
    expect(Array.from(result.slice(0, -3))).toHaveLength(63);

    const reservedLongEmoji = `CON.${'🎉'.repeat(70)}`;
    const reservedResult = sanitizeMarkdownExportFileName(reservedLongEmoji);
    expect(reservedResult.startsWith('_CON.')).toBe(true);
    expect(reservedResult.endsWith('.md')).toBe(true);
    expect(new TextEncoder().encode(reservedResult).length).toBeLessThanOrEqual(255);
    expect(Array.from(reservedResult.slice(0, -3)).length).toBeLessThanOrEqual(80);
  });

  it('uses fallback label for empty, whitespace-only, or null titles', () => {
    expect(sanitizeMarkdownExportFileName('', '未命名任务')).toBe('未命名任务.md');
    expect(sanitizeMarkdownExportFileName('   \t\n  ', 'Untitled session')).toBe(
      'Untitled session.md',
    );
    expect(sanitizeMarkdownExportFileName(null, '未命名任务')).toBe('未命名任务.md');
    expect(sanitizeMarkdownExportFileName(undefined, '')).toBe('session.md');
  });

  it('rejects dot-only names and strips leading and trailing dots', () => {
    expect(sanitizeMarkdownExportFileName('.', '未命名任务')).toBe('未命名任务.md');
    expect(sanitizeMarkdownExportFileName('..', '未命名任务')).toBe('未命名任务.md');
    expect(sanitizeMarkdownExportFileName('...', '未命名任务')).toBe('未命名任务.md');
    expect(sanitizeMarkdownExportFileName(' . . ', '未命名任务')).toBe('未命名任务.md');
    expect(sanitizeMarkdownExportFileName('...Release notes...')).toBe('Release notes.md');
  });

  it('prefixes Windows reserved device names regardless of case or dot suffix', () => {
    expect(sanitizeMarkdownExportFileName('CON')).toBe('_CON.md');
    expect(sanitizeMarkdownExportFileName('prn')).toBe('_prn.md');
    expect(sanitizeMarkdownExportFileName('aux.txt')).toBe('_aux.txt.md');
    expect(sanitizeMarkdownExportFileName('NUL')).toBe('_NUL.md');
    expect(sanitizeMarkdownExportFileName('com1')).toBe('_com1.md');
    expect(sanitizeMarkdownExportFileName('LPT9.log')).toBe('_LPT9.log.md');
    expect(sanitizeMarkdownExportFileName('control')).toBe('control.md');
  });

  it('strips path traversal and duplicate .md suffix in normalizeSuggestedMarkdownFileName', () => {
    expect(normalizeSuggestedMarkdownFileName('../../etc/passwd')).toBe('etc passwd.md');
    expect(normalizeSuggestedMarkdownFileName('Notes.md')).toBe('Notes.md');
    expect(normalizeSuggestedMarkdownFileName('Notes.MD')).toBe('Notes.md');
  });
});
