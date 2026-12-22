import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sourceDir = path.dirname(fileURLToPath(import.meta.url));
const [outputDir] = process.argv.slice(2);
if (!outputDir || !path.isAbsolute(outputDir)) {
  throw new Error('Absolute output directory required');
}
fs.mkdirSync(outputDir, { recursive: true });

const binary = path.join(outputDir, 'cindy-linux-xbox-gamepad-helper');
const temp = `${binary}.${process.pid}.tmp`;
const result = spawnSync(
  'cc',
  [
    '-std=c11',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-O2',
    path.join(sourceDir, 'linux-xbox-gamepad-helper.c'),
    '-lm',
    '-o',
    temp,
  ],
  { encoding: 'utf8', timeout: 60_000 },
);
if (result.error || result.status !== 0) {
  fs.rmSync(temp, { force: true });
  throw new Error(
    `Linux Xbox gamepad helper build failed: ${result.stderr || result.error?.message || result.status}`,
  );
}
fs.chmodSync(temp, 0o755);
fs.renameSync(temp, binary);
