import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function compilerArgs(platform, arch, hostPlatform, hostArch, source, output) {
  const targets = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
  if (!targets.includes(`${platform}-${arch}`)) throw new Error(`Unsupported POSIX scope launcher target: ${platform}-${arch}`);
  if (hostPlatform !== platform || (platform === 'linux' && hostArch !== arch)) {
    throw new Error(`POSIX scope launcher requires a matching native host: ${platform}-${arch}`);
  }
  return ['-std=c11', '-O2', ...(platform === 'darwin' ? ['-arch', arch === 'x64' ? 'x86_64' : 'arm64'] : []), source, '-o', output];
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const source = path.dirname(script);
  const [platform = process.platform, arch = process.arch, output = path.join(source, 'dist', `${platform}-${arch}`, 'cindy-posix-scope-launcher')] = process.argv.slice(2);
  if (process.platform === 'win32' && process.argv.length === 2) process.exit(0);
  const args = compilerArgs(platform, arch, process.platform, process.arch, path.join(source, 'launcher.c'), output);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync('cc', args, { stdio: 'inherit' });
  fs.chmodSync(output, 0o755);
  console.log(`POSIX scope launcher (${platform}-${arch}): ${output}`);
}
