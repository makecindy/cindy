import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('../brand-terminology-guard.mjs', import.meta.url));

// Real CLI and pipe, synthetic Git output and virtual files: no dependency on
// checkout size or thousands of filesystem fixtures (#8132). The existing brand
// identity tests only cover static mirrors, so this needs its own CLI fixture.
function runGuard(mode) {
  const producer = "process.stdout.write(('virtual-' + 'a'.repeat(200) + '\\0').repeat(6000) + 'tail.txt\\0')";
  const preload = [
    "import cp from 'node:child_process';",
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const originalSpawn = cp.spawnSync;',
    'const originalRead = fs.readFileSync;',
    'const mode = ' + JSON.stringify(mode) + ';',
    'cp.spawnSync = (_command, _args, options) => {',
    "  if (mode === 'spawn-error') return { status: 0, error: Object.assign(new Error('synthetic buffer failure'), { code: 'ENOBUFS' }), stdout: Buffer.alloc(0) };",
    "  if (mode === 'git-error') return { status: 128, stderr: Buffer.from('not a git repository') };",
    '  return originalSpawn(process.execPath, ["-e", ' + JSON.stringify(producer) + '], options);',
    '};',
    "fs.readFileSync = (file, ...args) => String(file).startsWith('virtual-') || file === 'tail.txt' ? Buffer.from(file === 'tail.txt' && mode === 'violation' ? 'XDT' + ' Maker' : '') : originalRead(file, ...args);",
    'syncBuiltinESMExports();',
  ].join('\n');
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), guard], {
    encoding: 'utf8',
  });
}

test('brand CLI scans a Git listing larger than 1 MiB, including the last file', () => {
  const clean = runGuard('clean');
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /PASS/);
  const violation = runGuard('violation');
  assert.equal(violation.status, 1);
  assert.match(violation.stderr, /tail\.txt:1:1/);
});

test('brand CLI rejects spawn errors even when the exit status is zero', () => {
  const result = runGuard('spawn-error');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOBUFS/);
  assert.doesNotMatch(result.stdout, /PASS/);
});

test('brand CLI preserves Git failure diagnostics', () => {
  const result = runGuard('git-error');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exit 128/);
  assert.match(result.stderr, /not a git repository/);
});

function runGuardWithFiles(virtualFiles) {
  const names = Object.keys(virtualFiles);
  const producer = `process.stdout.write(${JSON.stringify(names.join('\0') + '\0')})`;
  const preload = [
    "import cp from 'node:child_process';",
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const originalSpawn = cp.spawnSync;',
    'const originalRead = fs.readFileSync;',
    'const files = ' + JSON.stringify(virtualFiles) + ';',
    'cp.spawnSync = (_command, _args, options) => originalSpawn(process.execPath, ["-e", ' + JSON.stringify(producer) + '], options);',
    'fs.readFileSync = (file, ...args) => Object.prototype.hasOwnProperty.call(files, String(file)) ? Buffer.from(files[String(file)]) : originalRead(file, ...args);',
    'syncBuiltinESMExports();',
  ].join('\n');
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), guard], {
    encoding: 'utf8',
  });
}

test('brand CLI blocks master-servant relationship terms in source, locales, and runtime prompts', () => {
  const zhViolation = runGuardWithFiles({
    'docs/example.md': '这里是' + '主' + '人说明',
  });
  assert.equal(zhViolation.status, 1);
  assert.match(zhViolation.stderr, /docs\/example\.md:1/);

  const koLocaleViolation = runGuardWithFiles({
    'apps/desktop/src/renderer/i18n/locales/ko/common.json': JSON.stringify({ msg: '주' + '인 전용' }),
  });
  assert.equal(koLocaleViolation.status, 1);
  assert.match(koLocaleViolation.stderr, /key "msg"/);

  const lzhLocaleViolation = runGuardWithFiles({
    'apps/desktop/src/renderer/i18n/locales/zh-Hans-x-lzh/common.json': JSON.stringify({ ownerOf: '{{name}} ' + '之' + '主' }),
  });
  assert.equal(lzhLocaleViolation.status, 1);
  assert.match(lzhLocaleViolation.stderr, /key "ownerOf"/);

  const promptOwnerViolation = runGuardWithFiles({
    'packages/maker-core/src/examplePrompt.ts': 'const p = "Reply to " + "your " + "owner";\nconst q = "your ' + 'owner";',
  });
  assert.equal(promptOwnerViolation.status, 1);
  assert.match(promptOwnerViolation.stderr, /examplePrompt\.ts:2/);

  const allowedTechnical = runGuardWithFiles({
    'apps/desktop/src/main/db.ts': "const sql = 'SELECT name FROM sqlite_master';",
    'apps/desktop/src/renderer/i18n/locales/zh-Hans-x-lzh/common.json': JSON.stringify({ topic: '群之主题', host: '此机之主机' }),
  });
  assert.equal(allowedTechnical.status, 0, allowedTechnical.stderr);
  assert.match(allowedTechnical.stdout, /PASS/);
});
