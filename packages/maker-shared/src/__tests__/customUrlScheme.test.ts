import { describe, expect, it } from 'vitest';
import {
  CUSTOM_URL_MAX_LENGTH,
  normalizeCustomUrlSchemeAllowlist,
  normalizeCustomUrlSchemeInput,
  parseCustomExternalUrl,
  validateCustomUrlSchemeInput,
} from '../customUrlScheme';

// Basis: Issue #12251 custom URL scheme security boundary.
// Gap: Shared parser/allowlist validation across Desktop and Mobile had no tests.
// Minimal failing input: `eudic://dict/cut%20back`, `pab://internal.example.com/a`, `file:///etc/passwd`, `ms-msdt://...`.
// Tier: unit.
describe('customUrlScheme', () => {
  it.each([
    ['eudic://dict/cut%20back', 'eudic', 'eudic://dict/cut%20back'],
    ['obsidian://open?vault=Notes&file=Daily', 'obsidian', 'obsidian://open?vault=Notes&file=Daily'],
    ['anki://x-callback-url/addnote?profile=User', 'anki', 'anki://x-callback-url/addnote?profile=User'],
    ['things:///show?id=today', 'things', 'things:///show?id=today'],
    ['pab://internal.corp.example/app/path?q=1#top', 'pab', 'pab://internal.corp.example/app/path?q=1#top'],
    ['EUDIC://dict/hello', 'eudic', 'eudic://dict/hello'],
  ])('accepts valid third-party custom URL scheme: %s', (input, scheme, href) => {
    expect(parseCustomExternalUrl(input)).toEqual({ scheme, href });
  });

  it.each([
    'https://example.com',
    'http://localhost:3000',
    'javascript:alert(1)',
    'javascript://alert(1)',
    'data:text/html,<h1>x</h1>',
    'data://text/html,x',
    'vbscript:msgbox(1)',
    'blob:https://example.com/1',
    'file:///etc/passwd',
    'file:///C:/secret.txt',
    'smb://fileserver/share',
    'ms-msdt://id/PCWDiagnostic',
    'ms-officecmd://open',
    'search-ms://query=secret',
    'ftp://example.com/a.ts',
    'mailto:user@example.com',
    'cindy://session/abc',
    'xdt-maker://session/abc',
    'cindy-media://blobs/abc.png',
    'xdt-image://sess/a.png',
    'xdt-file:///Users/a/b.md',
    'sandbox:///C:/tmp/a.md',
    'eudic://user:pass@dict/word',
    'pab://user@internal.corp.example/path',
    'eudic://',
    'eudic://   ',
    'eudic:dict/word',
    'c://windows/system32',
    'eudic://dict/word\nfoo',
    `eudic://dict/${'a'.repeat(CUSTOM_URL_MAX_LENGTH)}`,
  ])('rejects blocked, internal, or malformed URL: %s', (input) => {
    expect(parseCustomExternalUrl(input)).toBeNull();
  });

  it('validates and normalizes user-entered scheme names', () => {
    expect(validateCustomUrlSchemeInput('  EUDIC:// ')).toEqual({ ok: true, scheme: 'eudic' });
    expect(validateCustomUrlSchemeInput('pab:')).toEqual({ ok: true, scheme: 'pab' });
    expect(validateCustomUrlSchemeInput('my-app.v2+open')).toEqual({ ok: true, scheme: 'my-app.v2+open' });
    expect(validateCustomUrlSchemeInput('javascript://')).toEqual({ ok: false, reason: 'blocked' });
    expect(validateCustomUrlSchemeInput('file')).toEqual({ ok: false, reason: 'blocked' });
    expect(validateCustomUrlSchemeInput('smb')).toEqual({ ok: false, reason: 'blocked' });
    expect(validateCustomUrlSchemeInput('ms-msdt')).toEqual({ ok: false, reason: 'blocked' });
    expect(validateCustomUrlSchemeInput('cindy')).toEqual({ ok: false, reason: 'blocked' });
    expect(validateCustomUrlSchemeInput('https')).toEqual({ ok: false, reason: 'blocked' });
    expect(validateCustomUrlSchemeInput('c')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomUrlSchemeInput('123bad')).toEqual({ ok: false, reason: 'invalid' });
    expect(validateCustomUrlSchemeInput('bad scheme')).toEqual({ ok: false, reason: 'invalid' });
    expect(normalizeCustomUrlSchemeInput('obsidian://')).toBe('obsidian');
  });

  it('normalizes persisted allowlists by dropping blocked/invalid entries and deduplicating', () => {
    expect(
      normalizeCustomUrlSchemeAllowlist([
        'PAB://',
        'eudic',
        'EUDIC:',
        'file',
        'javascript',
        'cindy',
        'obsidian://',
        'bad scheme',
        42,
      ]),
    ).toEqual(['eudic', 'obsidian', 'pab']);
  });
});
