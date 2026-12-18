import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const desktop = fileURLToPath(new URL('../../', import.meta.url));
const scripts = JSON.parse(readFileSync(path.join(desktop, 'package.json'), 'utf8')).scripts;

test('Desktop dev commands build before launching without relying on lifecycle hooks', { skip: process.platform === 'win32', timeout: 30000 }, () => {
  const pnpm = execFileSync('which', ['pnpm'], { encoding: 'utf8' }).trim();
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-desktop-dev-'));
  try {
    const native = path.join(root, 'native', 'posix-resident-owner');
    const bin = path.join(root, 'fake-bin');
    mkdirSync(native, { recursive: true });
    mkdirSync(bin);
    for (const file of ['main.c', 'build.mjs', 'build-target.mjs']) cpSync(path.join(desktop, 'native', 'posix-resident-owner', file), path.join(native, file));
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'resident-owner-entry-test', private: true, scripts: {
      dev: scripts.dev, 'dev:remote': scripts['dev:remote'], 'dev:inspect': scripts['dev:inspect'],
    } }));
    const compiler = `#!/bin/sh\nprintf 'compiler\\n' >> "$TEST_TRACE"\n[ "$TEST_FAIL" = 1 ] && exit 37\nwhile [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then shift; output="$1"; fi; shift; done\nprintf '#!/bin/sh\\nexit 0\\n' > "$output"\nchmod +x "$output"\n`;
    for (const name of ['cc', 'clang']) { writeFileSync(path.join(bin, name), compiler); chmodSync(path.join(bin, name), 0o755); }
    writeFileSync(path.join(bin, 'pnpm'), '#!/bin/sh\nprintf "launcher\\n" >> "$TEST_TRACE"\nexit 93\n');
    chmodSync(path.join(bin, 'pnpm'), 0o755);
    for (const name of ['dev', 'dev:remote', 'dev:inspect']) {
      for (const fail of ['1', '0']) {
        const trace = path.join(root, 'trace');
        writeFileSync(trace, '');
        const result = spawnSync(pnpm, ['--config.enable-pre-post-scripts=false', '--config.verify-deps-before-run=false', 'run', name], {
          cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TEST_TRACE: trace, TEST_FAIL: fail },
        });
        assert.notEqual(result.status, 0, result.stderr);
        assert.equal(readFileSync(trace, 'utf8'), fail === '1' ? 'compiler\n' : 'compiler\nlauncher\n', `${name}: ${result.stdout}\n${result.stderr}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
