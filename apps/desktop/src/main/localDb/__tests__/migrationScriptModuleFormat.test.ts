import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const realScriptsDir = path.resolve(__dirname, '../../../../drizzle/scripts');

const typeStripArgs = process.features.typescript ? [] : ['--experimental-strip-types'];
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split('.').map(Number);
const nodeCanStripTypes =
  Boolean(process.features.typescript) || nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 6);

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('migration companion script module format', () => {
  it('drizzle/scripts 携带 type=commonjs 钉子', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(realScriptsDir, 'package.json'), 'utf8'),
    ) as { type?: string };
    expect(pkg.type).toBe('commonjs');
  });

  it.runIf(nodeCanStripTypes)(
    '祖先目录 type=module 时所有 companion 脚本仍可 require 并导出 run()',
    () => {
      const ancestor = mkdtempSync(path.join(tmpdir(), 'cindy-esm-ancestor-'));
      cleanupDirs.push(ancestor);
      writeFileSync(path.join(ancestor, 'package.json'), '{"type":"module"}\n', 'utf8');
      const scriptsDir = path.join(ancestor, 'drizzle', 'scripts');
      cpSync(realScriptsDir, scriptsDir, { recursive: true });

      const scriptFiles = readdirSync(scriptsDir).filter((name) => /^\d{4}_.*\.ts$/.test(name));
      expect(scriptFiles.length).toBeGreaterThan(0);

      const probe = `
        const results = {};
        for (const file of ${JSON.stringify(scriptFiles)}) {
          try {
            const mod = require(${JSON.stringify(scriptsDir)} + '/' + file);
            results[file] = typeof mod.run;
          } catch (err) {
            const msg = String(err && err.message ? err.message : err);
            results[file] = 'throw: ' + msg.split('\\n')[0];
          }
        }
        process.stdout.write(JSON.stringify(results));
      `;
      const stdout = execFileSync(process.execPath, [...typeStripArgs, '-e', probe], {
        encoding: 'utf8',
      });
      const results = JSON.parse(stdout) as Record<string, string>;
      for (const file of scriptFiles) {
        expect(results[file], file).toBe('function');
      }
    },
  );
});
