import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('rejects a same-object key that would overwrite the earlier translation', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cindy-check-i18n-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, 'apps', 'desktop', 'src');
  const locale = join(src, 'renderer', 'i18n', 'locales', 'en');
  const file = join(locale, 'common.json');
  mkdirSync(locale, { recursive: true });
  mkdirSync(join(src, 'shared'));
  mkdirSync(join(root, 'scripts'));
  for (const script of ['check-i18n.mjs', 'i18n-cross-locale.mjs']) {
    copyFileSync(new URL('../' + script, import.meta.url), join(root, 'scripts', script));
  }
  writeFileSync(join(src, 'shared', 'locale.ts'), "const SUPPORTED_LOCALES = ['en']; const DEFAULT_LOCALE = 'en';");

  const valid = JSON.stringify({
    orca: { teamChatCard: { append: { finished: 'Members added' } } },
    examples: [{ append: '"append": {"finished":"Example"}' }, { append: 'Other object' }],
  });
  const duplicate = valid.replace('"append":', '"append":{"finished":"Old text"},"\\u0061ppend":');
  assert.deepEqual(JSON.parse(duplicate), JSON.parse(valid));
  writeFileSync(file, valid);
  const run = (script) => spawnSync(process.execPath, [join(root, 'scripts', script)], { encoding: 'utf8' });
  const generate = run('i18n-cross-locale.mjs');
  assert.equal(generate.status, 0, generate.stderr);
  const clean = run('check-i18n.mjs');
  assert.equal(clean.status, 0, clean.stderr);

  writeFileSync(file, duplicate);
  const rejected = run('check-i18n.mjs');
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.ok(rejected.stderr.includes(file), rejected.stderr);
  assert.ok(rejected.stderr.includes('$.orca.teamChatCard.append'), rejected.stderr);
});
