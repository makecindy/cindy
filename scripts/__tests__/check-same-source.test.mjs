import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function setupReport(context) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-same-source-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const scriptDir = path.join(root, 'scripts');
  const script = path.join(scriptDir, 'check-same-source.mjs');
  mkdirSync(scriptDir);
  copyFileSync(new URL('../check-same-source.mjs', import.meta.url), script);
  return { root, script };
}

function writeDesktopCatalog(root, locale, filename, catalog) {
  const dir = path.join(root, 'apps/desktop/src/renderer/i18n/locales', locale);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, filename), JSON.stringify(catalog));
}

test('the report detects nested cloud copy without replacing common copy', (context) => {
  const { root, script } = setupReport(context);

  for (const [locale, common, cloud] of [
    ['zh-CN', '设置', '设置'],
    ['en', 'Settings', 'Settings'],
    ['id', 'Setelan', 'Pengaturan'],
  ]) {
    writeDesktopCatalog(root, locale, 'common.json', {
      settings: { title: common, section: { title: common } },
    });
    writeDesktopCatalog(root, locale, 'cloud.json', {
      settings: { section: { title: 'shadowed', cloudTitle: cloud } },
    });
  }

  const report = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /组数：1/);
  assert.match(report.stdout, /"Setelan"\s+@ desktop:settings\.title \(\+1\)/);
  assert.match(report.stdout, /"Pengaturan"\s+@ desktop:settings\.section\.cloudTitle/);

  const strict = spawnSync(process.execPath, [script, '--strict'], { encoding: 'utf8' });
  assert.equal(strict.status, 1, strict.stderr);
  assert.match(strict.stderr, /--strict：存在同源多译/);
});

for (const { form, first, second } of [
  { form: 'one', first: '{{count}} computadora', second: '{{count}} ordenador' },
  { form: 'many', first: '{{count}} de computadoras', second: '{{count}} de ordenadores' },
]) {
  test('the report includes target plural form ' + form + ' missing from a reference', (context) => {
    const { root, script } = setupReport(context);
    for (const [locale, singular, other] of [
      ['zh-CN', undefined, '{{count}} 台电脑'],
      ['en', '{{count}} computer', '{{count}} computers'],
      ['es', '{{count}} equipo', '{{count}} equipos'],
    ]) {
      const common = { count_other: other };
      if (singular !== undefined) common.count_one = singular;
      const catalog = {
        settings: { ...common, ...(locale === 'es' && { ['count_' + form]: first }) },
        models: { ...common, ...(locale === 'es' && { ['count_' + form]: second }) },
      };
      writeDesktopCatalog(root, locale, 'common.json', catalog);
    }

    const report = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(report.status, 0, report.stderr);
    assert.match(report.stdout, /组数：1/);
    assert.ok(report.stdout.includes(JSON.stringify(first) + '  @ desktop:settings.count_' + form));
    assert.ok(report.stdout.includes(JSON.stringify(second) + '  @ desktop:models.count_' + form));

    const strict = spawnSync(process.execPath, [script, '--strict'], { encoding: 'utf8' });
    assert.equal(strict.status, 1, strict.stderr);
  });
}

test('distinct plural forms with identical source text do not conflict', (context) => {
  const { root, script } = setupReport(context);
  writeDesktopCatalog(root, 'zh-CN', 'common.json', { count_other: '{{count}} 条消息' });
  writeDesktopCatalog(root, 'en', 'common.json', { count_one: '{{count}}', count_other: '{{count}}' });
  writeDesktopCatalog(root, 'es', 'common.json', {
    count_one: '{{count}} mensaje',
    count_other: '{{count}} mensajes',
  });

  const strict = spawnSync(process.execPath, [script, '--strict'], { encoding: 'utf8' });
  assert.equal(strict.status, 0, strict.stderr);
  assert.match(strict.stdout, /组数：0/);
});
