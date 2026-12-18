import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { residentOwnerCompiler } from './build-target.mjs';

const [requestedOutput, platform = process.platform, arch = process.arch] = process.argv.slice(2);
if (platform === 'win32' && !requestedOutput) process.exit(0);
const output = requestedOutput ?? fileURLToPath(new URL(`./dist/${platform}-${arch}/cindy-resident-owner`, import.meta.url));
const compiler = residentOwnerCompiler(process.platform, process.arch, platform, arch);
mkdirSync(path.dirname(output), { recursive: true });
const temporary = `${output}.${randomUUID()}.tmp`;
try {
  execFileSync(compiler.command, [...compiler.args, '-std=c99', '-O2', '-Wall', '-Wextra', '-Werror', fileURLToPath(new URL('./main.c', import.meta.url)), '-o', temporary], { stdio: 'inherit' });
  renameSync(temporary, output);
} finally {
  rmSync(temporary, { force: true });
}
