import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = path.join(root, 'src');
const excluded = path.join('src', 'plugins', 'remote-management.test.mjs');

function testFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return testFiles(absolute);
    const relative = path.relative(root, absolute);
    return entry.isFile() && relative.endsWith('.test.mjs') && relative !== excluded ? [relative] : [];
  });
}

const result = spawnSync(process.execPath, [
  '--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
  '--test', ...testFiles(source),
], { cwd: root, stdio: 'inherit', env: process.env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
