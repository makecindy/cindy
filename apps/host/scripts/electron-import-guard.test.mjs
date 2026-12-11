import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test } from 'vitest';

test('refuses sibling requires after a CommonJS Electron import is rejected', ({ onTestFinished }) => {
  const fixture = mkdtempSync(join(tmpdir(), 'cindy-electron-import-guard-'));
  onTestFinished(() => rmSync(fixture, { recursive: true, force: true }));
  const entry = join(fixture, 'entry.cjs');
  const marker = 'COMMONJS_SIBLING_EXECUTED';
  writeFileSync(entry, `try { require('electron'); } finally { require('./sibling.cjs'); }`);
  writeFileSync(join(fixture, 'sibling.cjs'), `console.log('${marker}');`);

  const script = fileURLToPath(new URL('./check-e2e-imports.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--load', 'fixture', pathToFileURL(entry).href], {
    encoding: 'utf8',
    timeout: 5_000,
  });

  expect(result.status, result.error?.message ?? result.stderr).toBe(1);
  expect(result.stderr).toMatch(/ELECTRON_IMPORT: .*entry\.cjs -> electron/);
  expect(result.stdout).not.toContain(marker);
});
