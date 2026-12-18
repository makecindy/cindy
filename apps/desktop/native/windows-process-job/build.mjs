import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const [arch = process.arch, output = path.join(source, 'dist', arch, 'cindy-windows-process-job.node')] = process.argv.slice(2);
if (process.platform !== 'win32') process.exit(0);
const target = arch === 'x64' ? 'x86_64-pc-windows-msvc' : arch === 'arm64' ? 'aarch64-pc-windows-msvc' : null;
if (!target) throw new Error(`Unsupported Windows process job architecture: ${arch}`);
const cargo = path.join(os.homedir(), '.cargo', 'bin', 'cargo.exe');
const build = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-process-job-build-'));
try {
  execFileSync(fs.existsSync(cargo) ? cargo : 'cargo', [
    'build', '--release', '--locked', '--target', target,
    '--manifest-path', path.join(source, 'Cargo.toml'), '--target-dir', build,
  ], { stdio: 'inherit', windowsHide: true });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.copyFileSync(path.join(build, target, 'release', 'cindy_windows_process_job.dll'), output);
  const owner = path.join(path.dirname(output), 'cindy-resident-owner.exe');
  fs.copyFileSync(path.join(build, target, 'release', 'resident-owner.exe'), owner);
  console.log(`Windows process job (${arch}): ${output}; resident owner: ${owner}`);
} finally {
  fs.rmSync(build, { recursive: true, force: true });
}
