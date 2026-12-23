import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, transform } from 'esbuild';
import { asciiHostEntry, hostAsciiOptions, hostEntryOptions, writeHostEntry } from '../scripts/host-package-ascii.ts';

test('Host preserves tagged raw text with invalid escapes and original notices', async () => {
  const source = 'String.raw' + '`中文\\xZ`';
  const { code } = await transform(source, { ...hostAsciiOptions, target: 'node22' });
  const notice = '/*! 版权所有 */';
  const result = asciiHostEntry(notice + '\n' + code);
  assert.equal(result.notices, notice);
  assert.doesNotMatch(result.code, /[^\x00-\x7f]/);
  assert.equal(runInNewContext(result.code), runInNewContext(source));
});

test('Host keeps matching semantics across regexp modes and escapes', () => {
  for (const [pattern, flags, input] of [
    ['中文', '', '中文'], ['🍏+', 'u', '🍏🍏'], ['[🍏]', 'v', '🍏'], ['🍏+', '', '🍏🍏'],
    ['\ud800', '', '\ud800'], ['\\\\中', '', '\\中'], ['\\中', '', '中'],
  ]) {
    const source = 'const pattern = /' + pattern + '/' + flags + '; pattern';
    const { code } = asciiHostEntry(source);
    assert.doesNotMatch(code, /[^\x00-\x7f]/);
    assert.equal(runInNewContext(code).exec(input)?.[0], new RegExp(pattern, flags).exec(input)?.[0]);
  }
});

test('Host rejects unexpected high bytes and avoids expanding dense chunks', () => {
  assert.throws(() => asciiHostEntry('const 变量 = 1;'), /Unexpected non-ASCII/);
  const dense = '/中文中文中文/';
  assert.equal(asciiHostEntry(dense).code, dense);
});

test('Host release keeps its launcher and loads the encoded feature chunk on demand', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'host-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'main.ts'), "export const load = () => import('./feature.js');");
  await writeFile(path.join(dir, 'feature.ts'), "export const text = /中文/u.test('中文') && require('node:path').basename('a/b');");
  const { outputFiles } = await build({
    ...hostEntryOptions, absWorkingDir: dir, platform: 'node', target: 'node22',
    bundle: true, entryPoints: ['main.ts'], outdir: dir,
  });
  await writeHostEntry(outputFiles);
  const entry = path.join(dir, 'host.mjs');
  assert.match(await readFile(entry, 'utf8'), /import\("\.\/host-part-[\w-]+\.mjs"\)/);
  for (const file of outputFiles) assert.doesNotMatch(await readFile(file.path, 'utf8'), /[^\x00-\x7f]/);
  const { load } = await import(pathToFileURL(entry).href);
  assert.equal((await load()).text, 'b');
});

test('Host release keeps uncaught startup errors readable through piped stderr', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'host-error-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const contents = 'globalThis.ready = true;'.repeat(8192) + 'throw new Error(process.argv[2]);';
  const { outputFiles } = await build({
    ...hostEntryOptions, absWorkingDir: dir, platform: 'node', target: 'node22',
    bundle: true, stdin: { contents }, outdir: dir,
  });
  await writeHostEntry(outputFiles);
  const child = spawnSync(process.execPath, [path.join(dir, 'host.mjs'), 'Cindy Host profile is busy'], { encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.ok(Buffer.byteLength(child.stderr) < 8192, 'Host startup errors must not dump the minified bundle');
  assert.match(child.stderr, /^Error: Cindy Host profile is busy$/m);
});
