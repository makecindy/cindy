import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { assertWebRegion, readWebRegions } from './release-region.mjs';

const exec = promisify(execFile);
const hostDir = fileURLToPath(new URL('..', import.meta.url));

function makeWebFixture(root: string, name: string, files: Array<[string, string]>): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html></html>\n');
  for (const [relative, content] of files) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function buildChildEnv(home: string): NodeJS.ProcessEnv {
  const allow = [
    'PATH', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'COMSPEC',
    'CI', 'GITHUB_ACTIONS', 'NODE_TEST_CONTEXT', 'VITEST_WORKER_ID', 'TSX_DISABLE_CACHE',
  ];
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
  };
  for (const key of allow) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

test('dual-region web artifacts accept double-quoted, single-quoted, backtick and spaced markers', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-region-markers-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const region of ['cn', 'global', 'dev'] as const) {
    const cases: Array<[string, string]> = [
      [`double-${region}`, `const e={MODE:"production",VITE_CINDY_AUTH_REGION:"${region}"};`],
      [`single-${region}`, `const e={MODE:'production',VITE_CINDY_AUTH_REGION:'${region}'};`],
      [`backtick-${region}`, `MZ(e={MODE:\`production\`,VITE_CINDY_AUTH_REGION:\`${region}\`});`],
      [`spaced-${region}`, `const env = { VITE_CINDY_AUTH_REGION : \`${region}\` };`],
    ];
    for (const [label, chunk] of cases) {
      const webDir = makeWebFixture(root, label, [
        ['assets/index-main.js', chunk],
        ['assets/nested/chunk-empty.js', 'export const ok = true;'],
        ['assets/ignore.css', '/* VITE_CINDY_AUTH_REGION:"other" */'],
      ]);
      assert.deepEqual(readWebRegions(webDir), [region]);
      assert.doesNotThrow(() => assertWebRegion(webDir, region));
      const wrong = region === 'cn' ? 'global' : 'cn';
      assert.throws(() => assertWebRegion(webDir, wrong), new RegExp(`is for ${region}, not ${wrong}`));
    }
  }
});

test('malformed, mismatched, missing and mixed dual-region markers are rejected fail-closed', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-region-reject-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const unreadableCases: Array<[string, string]> = [
    ['missing', 'export const value = 1;'],
    ['mismatched-double-backtick', 'const e={VITE_CINDY_AUTH_REGION:"cn`};'],
    ['mismatched-backtick-single', "const e={VITE_CINDY_AUTH_REGION:`global'};"],
    ['interpolation', 'const e={VITE_CINDY_AUTH_REGION:`${region}`};'],
    ['empty-value', 'const e={VITE_CINDY_AUTH_REGION:``};'],
    ['uppercase', 'const e={VITE_CINDY_AUTH_REGION:`CN`};'],
    ['unquoted', 'const e={VITE_CINDY_AUTH_REGION:cn};'],
    ['prefixed-key', 'const e={OTHER_VITE_CINDY_AUTH_REGION:`cn`};'],
  ];
  for (const [label, chunk] of unreadableCases) {
    const webDir = makeWebFixture(root, label, [['assets/chunk.js', chunk]]);
    assert.deepEqual(readWebRegions(webDir), []);
    assert.throws(() => assertWebRegion(webDir, 'cn'), /Cannot read the region/);
    assert.throws(() => assertWebRegion(webDir, 'global'), /Cannot read the region/);
  }

  const mixedAcrossQuotes = makeWebFixture(root, 'mixed-across-quotes', [
    ['assets/a.js', 'const a={VITE_CINDY_AUTH_REGION:"cn"};'],
    ['assets/b.js', 'const b={VITE_CINDY_AUTH_REGION:`global`};'],
  ]);
  assert.deepEqual(readWebRegions(mixedAcrossQuotes), ['cn', 'global']);
  assert.throws(() => assertWebRegion(mixedAcrossQuotes, 'cn'), /is for cn, global, not cn/);
  assert.throws(() => assertWebRegion(mixedAcrossQuotes, 'global'), /is for cn, global, not global/);
});

test('host release build rejects mismatched and missing backtick-marked web artifacts before writing output', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-region-build-check-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const globalWeb = makeWebFixture(root, 'web-global', [
    ['assets/index.js', 'MZ(e={MODE:`production`,VITE_CINDY_AUTH_REGION:`global`});'],
  ]);
  const missingWeb = makeWebFixture(root, 'web-missing', [
    ['assets/index.js', 'MZ(e={MODE:`production`});'],
  ]);

  const outMismatch = path.join(root, 'out-mismatch');
  await assert.rejects(
    exec(process.execPath, ['scripts/build.mjs', '--region', 'cn', '--web-dir', globalWeb, '--output', outMismatch], {
      cwd: hostDir,
      env: buildChildEnv(home),
    }),
    (error: unknown) => {
      const stderr = String((error as { stderr?: string }).stderr ?? '');
      return /is for global, not cn/.test(stderr);
    },
  );
  assert.equal(fs.existsSync(outMismatch), false);

  const outMissing = path.join(root, 'out-missing');
  await assert.rejects(
    exec(process.execPath, ['scripts/build.mjs', '--region', 'global', '--web-dir', missingWeb, '--output', outMissing], {
      cwd: hostDir,
      env: buildChildEnv(home),
    }),
    (error: unknown) => {
      const stderr = String((error as { stderr?: string }).stderr ?? '');
      return /Cannot read the region/.test(stderr);
    },
  );
  assert.equal(fs.existsSync(outMissing), false);
});
