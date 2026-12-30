import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync } from 'node:fs';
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

export function assertOpenToOtherUsers(root: string) {
  if (process.platform === 'win32') return;
  const blocked: string[] = [];
  const pending = [root];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) continue;
    const needed = stat.isDirectory() || stat.mode & 0o100 ? 0o555 : 0o444;
    if ((stat.mode & needed) !== needed)
      blocked.push(`${path.relative(root, file) || '.'} (${(stat.mode & 0o777).toString(8)})`);
    if (stat.isDirectory()) for (const name of readdirSync(file)) pending.push(path.join(file, name));
  }
  if (blocked.length) throw new Error(`Other users cannot open ${blocked.length} entries in ${root}: ${blocked.sort().slice(0, 20).join(', ')}`);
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
