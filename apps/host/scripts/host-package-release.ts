import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, lstatSync, readdirSync } from 'node:fs';
import { copyFile, readdir, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function releaseIdentity(env: NodeJS.ProcessEnv, version: string) {
  const github = env.GITHUB_ACTIONS === 'true';
  const commit = github ? env.GITHUB_SHA : env.CINDY_HOST_COMMIT;
  const runId = github ? env.GITHUB_RUN_ID : env.CINDY_HOST_RUN_ID;
  version = env.CINDY_HOST_VERSION ?? version;
  if (!github && commit === undefined && runId === undefined) return { version };
  assert(commit && /^[0-9a-f]{40}$/.test(commit), 'Invalid Host source commit');
  assert(runId && /^[1-9]\d*$/.test(runId), 'Invalid Host run ID');
  assert(version && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version), 'Invalid Host version');
  return { version, commit, runId };
}

export async function checksums(root: string, bundles = false) {
  const rows: [string, string][] = [];
  async function visit(dir: string) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      if (item.isDirectory()) await visit(file);
      else {
        const name = path.relative(root, file).split(path.sep).join('/');
        if (bundles && item.isSymbolicLink() && /^resources\/(chromium|credential-runtime)\//.test(name)) {
          const link = await readlink(file);
          assert(!path.isAbsolute(link) && (await realpath(file)).startsWith(await realpath(root) + path.sep));
          rows.push([name, createHash('sha256').update('link\0' + link).digest('hex')]);
          continue;
        }
        assert(item.isFile(), 'Unexpected link or special file in release');
        if (name === 'SHA256SUMS.json') continue;
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        rows.push([name, hash.digest('hex')]);
      }
    }
  }
  await visit(root);
  return Object.fromEntries(rows.sort(([a], [b]) => a < b ? -1 : 1));
}

export async function writeChecksums(root: string, bundles = false) {
  const hashes = await checksums(root, bundles);
  await writeFile(path.join(root, 'SHA256SUMS.json'), JSON.stringify(hashes, null, 2) + '\n');
  return hashes;
}

function* closedToOtherUsers(root: string) {
  if (process.platform === 'win32') return;
  const pending = [root];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) continue;
    const mode = stat.mode & 0o7777;
    const needed = stat.isDirectory() || mode & 0o100 ? 0o555 : 0o444;
    if ((mode & needed) !== needed) yield { file, mode, needed };
    if (stat.isDirectory()) for (const name of readdirSync(file)) pending.push(path.join(file, name));
  }
}

export function openToOtherUsers(root: string) {
  for (const { file, mode, needed } of closedToOtherUsers(root)) chmodSync(file, mode | needed);
}

export function assertOpenToOtherUsers(root: string) {
  const blocked = Array.from(closedToOtherUsers(root), ({ file, mode }) => `${path.relative(root, file) || '.'} (${mode.toString(8)})`);
  if (blocked.length) throw new Error(`Other users cannot open ${blocked.length} entries in ${root}: ${blocked.sort().slice(0, 20).join(', ')}`);
}

export function runBehindHostUntilItStops(app: string) {
  for (const key of ['LSUIElement', 'LSExcludeFromLogoutTermination'])
    execFileSync('/usr/bin/plutil', ['-replace', key, '-bool', 'YES', path.join(app, 'Contents/Info.plist')]);
}

export async function stageSqliteVec(source: string, target: string, override?: string) {
  if (!override) return copyFile(source, target);
  const original = await readFile(source);
  const pointer = original.length < 1024 && /^version https:\/\/git-lfs.github.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (\d+)\s*$/.exec(original.toString());
  const expected = pointer ? pointer[1] : createHash('sha256').update(original).digest('hex');
  const bytes = await readFile(override);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, 'Unexpected sqlite-vec binary');
  if (pointer) assert.equal(bytes.length, Number(pointer[2]));
  await writeFile(target, bytes);
}

export function renderHostLauncher(platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return '@echo off\r\nif "%NODE_USE_SYSTEM_CA%"=="0" goto :no_system_ca\r\n"%~dp0bin\\node.exe" --use-system-ca "%~dp0bin\\host.mjs" %*\r\nexit /b %ERRORLEVEL%\r\n:no_system_ca\r\n"%~dp0bin\\node.exe" "%~dp0bin\\host.mjs" %*\r\n';
  }
  return '#!/bin/sh\nset -eu\nHOST_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nif [ "${NODE_USE_SYSTEM_CA:-}" = "0" ]; then\n  exec "$HOST_ROOT/bin/node" "$HOST_ROOT/bin/host.mjs" "$@"\nfi\nexec "$HOST_ROOT/bin/node" --use-system-ca "$HOST_ROOT/bin/host.mjs" "$@"\n';
}

export function hideMacBundleFromDock(app: string) {
  assert(app.endsWith('.app'), `Expected macOS app bundle: ${app}`);
  execFileSync('/usr/bin/plutil', ['-replace', 'LSUIElement', '-bool', 'YES', path.join(app, 'Contents/Info.plist')]);
}
