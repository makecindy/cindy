import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { loadConfigFromFile } from 'vite';
import { describe, expect, it, onTestFinished } from 'vitest';

import { READ_SHEET_RUNTIME_PACKAGES } from '../../../../../../packages/lizi-mcps/src/cindy-docs/readSheetRuntimeDeps';

const desktopRoot = path.resolve(process.cwd());
const execFileAsync = promisify(execFile);
const forgeConfig = fs.readFileSync(path.join(desktopRoot, 'forge.config.ts'), 'utf8');

describe('read_sheet XLSX worker packaging contract', () => {
  it.each(['development', 'production'])(
    'keeps ExcelJS external in %s so its optional S3 reader is loaded only when needed',
    async (mode) => {
      const loaded = await loadConfigFromFile(
        { command: 'build', mode },
        path.join(desktopRoot, 'vite.main.config.ts'),
        desktopRoot,
      );
      expect(loaded?.config.build?.rollupOptions?.external).toContain('exceljs');
    },
  );

  it('copies the worker runtime dependency closures into packaged node_modules', () => {
    expect(READ_SHEET_RUNTIME_PACKAGES).toEqual(['jszip', 'exceljs']);
    expect(forgeConfig).toContain('copyRuntimeDependencyTrees(READ_SHEET_RUNTIME_PACKAGES, destModules)');
    expect(forgeConfig).toContain('copyRuntimeTrees(deps, destModules, resolvePackageDir)');
  });

  it('bundles the isolated read_sheet utility entry that the fork adapter spawns', () => {
    expect(forgeConfig).toContain("entry: 'src/main/doc-tools/readSheetUtilityProcess.ts'");
  });

  it('loads ExcelJS and JSZip from an isolated staged dependency tree', async () => {
    const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-read-sheet-package-'));
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    try {
      const probe = await execFileAsync(
        process.execPath,
        [
          '--experimental-strip-types',
          path.join(__dirname, 'fixtures', 'readSheetPackageProbe.mjs'),
          desktopRoot,
          temp,
        ],
        { cwd: temp, encoding: 'utf8', signal: controller.signal },
      );
      expect(fs.existsSync(path.join(temp, 'node_modules', 'exceljs', 'dist'))).toBe(false);
      expect(probe.stdout).toBe('ok');
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true });
    }
  }, 120_000);
});
