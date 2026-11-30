import { describe, expect, it } from 'vitest';

import { parseGhostPiExtensions } from '../pluginPiExtensions.js';

const files = ['extensions/guard.ts', 'extensions/notes.js', 'extensions/worker.mjs', 'docs/readme.md'];

// Install consent, unit: every declared entry becomes an `--extension` of every Pi process of a
// task, i.e. code that runs inside the agent with full Node permissions. The parser is the only
// gate before that row reaches the confirmation card, so each rejected shape must stay rejected —
// a path that escapes the install directory or names a file the package does not contain would
// either load third-party code the user never saw or silently never load at all.
// Existing coverage gap: the harness/file-opener parsers parse other v3 fields, and the manifest
// tests never touch `piExtensions`.
describe('parseGhostPiExtensions', () => {
  it('keeps packaged extension entries in declaration order', () => {
    expect(parseGhostPiExtensions(['extensions/guard.ts', 'extensions/notes.js'], files))
      .toEqual({ ok: true, extensions: ['extensions/guard.ts', 'extensions/notes.js'] });
  });

  it('folds a repeated entry instead of starting the same file twice', () => {
    expect(parseGhostPiExtensions(['extensions/guard.ts', 'extensions/guard.ts'], files))
      .toEqual({ ok: true, extensions: ['extensions/guard.ts'] });
  });

  it.each([
    ['more than four entries', ['extensions/guard.ts', 'extensions/notes.js', 'extensions/worker.mjs', 'extensions/guard.ts', 'extensions/notes.js']],
    ['an absolute path', ['/etc/evil.ts']],
    ['a parent-directory segment', ['extensions/../../evil.ts']],
    ['a wrong suffix', ['extensions/readme.md']],
    ['a file the package does not contain', ['extensions/absent.ts']],
    ['a backslash path', ['extensions\\guard.ts']],
    ['an empty list', [] as string[]],
  ])('rejects %s', (_label, value) => {
    expect(parseGhostPiExtensions(value, files)).toMatchObject({ ok: false });
  });

  it('reports which rule failed so an author can fix the package', () => {
    expect(parseGhostPiExtensions(['extensions/absent.ts'], files))
      .toEqual({ ok: false, reason: 'piExtensions entry "extensions/absent.ts" is not a file in this package' });
  });
});
