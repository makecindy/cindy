import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('the report detects nested cloud copy without replacing common copy', (context) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-same-source-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const scriptDir = path.join(root, 'scripts');
  const script = path.join(scriptDir, 'check-same-source.mjs');
  mkdirSync(scriptDir);
  copyFileSync(new URL('../check-same-source.mjs', import.meta.url), script);

  for (const [locale, common, cloud] of [
    ['zh-CN', '设置', '设置'],
    ['en', 'Settings', 'Settings'],
    ['id', 'Setelan', 'Pengaturan'],
  ]) {
    const dir = path.join(root, 'apps/desktop/src/renderer/i18n/locales', locale);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'common.json'), JSON.stringify({
      settings: { title: common, section: { title: common } },
    }));
    writeFileSync(path.join(dir, 'cloud.json'), JSON.stringify({
      settings: { section: { title: 'shadowed', cloudTitle: cloud } },
    }));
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
