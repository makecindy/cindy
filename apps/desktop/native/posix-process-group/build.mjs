import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const [platform = process.platform, arch = process.arch, output = path.join(source, 'dist', `${platform}-${arch}`, 'cindy-posix-process-group.node')] = process.argv.slice(2);
if (platform === 'win32' && process.argv.length === 2) process.exit(0);
const targets = {
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
};
const target = targets[`${platform}-${arch}`];
if (!target) throw new Error(`Unsupported POSIX process group target: ${platform}-${arch}`);
if (process.platform !== platform) throw new Error(`Cannot build ${platform} process group addon on ${process.platform}`);
const build = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-posix-process-group-build-'));
try {
  execFileSync('cargo', ['build', '--release', '--locked', '--target', target, '--manifest-path', path.join(source, 'Cargo.toml'), '--target-dir', build], { stdio: 'inherit' });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(path.join(build, target, 'release', `libcindy_posix_process_group.${platform === 'darwin' ? 'dylib' : 'so'}`), output);
  console.log(`POSIX process group (${platform}-${arch}): ${output}`);
} finally {
  fs.rmSync(build, { recursive: true, force: true });
}
