import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import test from 'node:test';
import { writeChecksums } from '../scripts/host-package-release.ts';
import { assertPackagedTreeObserver, stageHostTreeObserver } from '../scripts/host-package-tree-observer.ts';
import {
  PACKAGED_TREE_OBSERVER_REL_PATH,
  inspectTreeObserverExecutable,
  treeObserverTargetSupported,
} from './agent/wave4/maintenanceTreeObserverExecutableCore.ts';

const native = treeObserverTargetSupported({ platform: process.platform, arch: process.arch });
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function observeDetachedDescendant(observer: string, dir: string) {
  const fifo = path.join(dir, `hold-${process.hrtime.bigint()}`);
  execFileSync('mkfifo', [fifo]);
  const child = spawn(observer, ['/bin/sh', '-c', 'cat "$1" > /dev/null & exit 7', 'sh', fifo], {
    stdio: ['ignore', 'ignore', 'inherit', 'ignore', 'pipe'],
  });
  const lines = createInterface({ input: child.stdio[4] as Readable })[Symbol.asyncIterator]();
  const next = async () => JSON.parse(String((await lines.next()).value)) as Record<string, unknown>;
  const spawned = await next();
  assert.equal(spawned.event, 'spawned');
  assert.ok(Number.isSafeInteger(spawned.pid) && Number(spawned.pid) > 0);
  assert.deepEqual(await next(), { event: 'root_exited', code: 7, signal: null });
  assert.equal(child.exitCode, null);
  const pending = next();
  const writer = await open(fifo, 'w');
  await writer.close();
  assert.deepEqual(await pending, { event: 'tree_empty' });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
}

test('the packaged tree observer built for this host keeps watching a detached descendant after the root exits', {
  skip: !native && 'no packaged tree observer target on this platform',
}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'host tree observer '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'host');
  const observer = path.join(root, ...PACKAGED_TREE_OBSERVER_REL_PATH.split('/'));
  const staged = await stageHostTreeObserver({ destination: observer, platform: process.platform, arch: process.arch });
  assert.ok(staged.staged);
  assert.equal(staged.arch, process.arch);
  assert.deepEqual(await assertPackagedTreeObserver(root, process.platform, process.arch),
    inspectTreeObserverExecutable(await readFile(observer), { platform: process.platform, arch: process.arch }));
  await observeDetachedDescendant(observer, dir);

  if (process.platform !== 'darwin') return;
  await writeFile(path.join(root, 'release.json'), '{}');
  const unsigned = await writeChecksums(root);
  assert.equal(unsigned[PACKAGED_TREE_OBSERVER_REL_PATH], staged.sha256);
  execFileSync('/usr/bin/codesign', ['--force', '--options', 'runtime', '--sign', '-', observer], { stdio: 'ignore' });
  assert.match(spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', observer], { encoding: 'utf8' }).stderr,
    /^CodeDirectory .*flags=.*\bruntime\b/m);
  const signed = await readFile(observer);
  assert.notEqual(sha(signed), staged.sha256);
  assert.equal((await assertPackagedTreeObserver(root, 'darwin', process.arch))?.arch, process.arch);
  const resealed = await writeChecksums(root);
  assert.equal(resealed[PACKAGED_TREE_OBSERVER_REL_PATH], sha(signed));
  await observeDetachedDescendant(observer, dir);
});

test('only supported targets get a tree observer and the build rejects a binary for the wrong target', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'host tree observer target '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [platform, arch] of [['win32', 'x64'], ['win32', 'arm64'], ['darwin', 'ia32']] as const) {
    const destination = path.join(dir, `${platform}-${arch}`);
    assert.equal((await stageHostTreeObserver({ destination, platform, arch })).staged, false);
    await assert.rejects(readFile(destination), { code: 'ENOENT' });
    assert.equal(await assertPackagedTreeObserver(dir, platform, arch), null);
  }
  const wrong = path.join(dir, 'wrong');
  await assert.rejects(stageHostTreeObserver({
    destination: wrong, platform: 'darwin', arch: 'arm64',
    compile: (_command, args) => execFileSync(process.execPath, ['-e',
      'require("fs").writeFileSync(process.argv[1], Buffer.from("7f454c460201", "hex").toString("binary").padEnd(64, "\\0"), "binary")',
      args[args.indexOf('-o') + 1]]),
  }), /Built tree observer rejected: Tree observer must be a thin 64-bit Mach-O executable/);
  await assert.rejects(readFile(wrong), { code: 'ENOENT' });
});
