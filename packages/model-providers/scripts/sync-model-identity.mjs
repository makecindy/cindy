#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'src/modelIdentity/upstream.json');
const args = process.argv.slice(2);
const sourceIndex = args.indexOf('--source');
const source = sourceIndex < 0 ? undefined : args[sourceIndex + 1];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

if (!source) {
  for (const entry of manifest.files) {
    if (hash(await readFile(path.join(root, entry.target))) !== entry.sha256) {
      throw new Error(`Local copy changed: ${entry.target}. Change the Server package, then sync with --source.`);
    }
  }
  console.log(`Verified ${manifest.files.length} files from Server ${manifest.commit}.`);
  process.exit(0);
}

const serverRoot = path.resolve(source);
const packageDir = path.join(serverRoot, manifest.path);
const git = (...gitArgs) => execFileSync('git', ['-C', serverRoot, ...gitArgs], { encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--', manifest.path)) throw new Error(`Commit ${manifest.path} in the Server checkout before syncing.`);
for (const entry of manifest.files) {
  const bytes = await readFile(path.join(packageDir, entry.source));
  const target = path.join(root, entry.target);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  entry.sha256 = hash(bytes);
}
manifest.commit = git('rev-parse', 'HEAD');
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`Synced ${manifest.files.length} files from Server ${manifest.commit}. Run the model-providers tests before committing.`);
