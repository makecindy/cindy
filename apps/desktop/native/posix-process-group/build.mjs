import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const source = path.dirname(fileURLToPath(import.meta.url));
const targets = new Set(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']);

export function validateTarget(platform, arch, hostPlatform = process.platform, hostArch = process.arch) {
  if (!targets.has(`${platform}-${arch}`)) {
    throw new Error(`Unsupported POSIX process group target: ${platform}-${arch}`);
  }
  if (hostPlatform !== platform) {
    throw new Error(`Cannot build ${platform}-${arch} POSIX process group addon on ${hostPlatform}-${hostArch}`);
  }
  if (platform === 'linux' && hostArch !== arch) {
    throw new Error(`POSIX process group requires a matching native Linux architecture: ${platform}-${arch}`);
  }
}

function nodeGypOption(env, name) {
  const keys = Object.keys(env);
  const packageKey = keys.findLast(key => key.toLowerCase() === `npm_package_config_node_gyp_${name}`);
  const npmKey = keys.findLast(key => key.toLowerCase() === `npm_config_${name}`);
  return env[packageKey ?? npmKey];
}

function nodeGypCacheDir(platform, home, env) {
  const configured = nodeGypOption(env, 'devdir');
  if (configured) return path.resolve(configured);
  return platform === 'darwin'
    ? path.join(home, 'Library/Caches/node-gyp')
    : path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'node-gyp');
}

export function nodeHeadersDir(platform, home = os.homedir(), env = process.env, nodeVersion = process.versions.node) {
  const configured = nodeGypOption(env, 'nodedir');
  if (configured) return path.resolve(configured, 'include/node');
  const target = (nodeGypOption(env, 'target') || nodeVersion).replace(/^v/, '');
  return path.join(nodeGypCacheDir(platform, home, env), target, 'include/node');
}

export function compilerInvocation(platform, arch, input, output, headers) {
  const common = ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-DNAPI_VERSION=6', '-I', headers];
  if (platform === 'darwin') {
    return {
      command: 'xcrun',
      args: [
        'clang', ...common, '-bundle', '-undefined', 'dynamic_lookup',
        '-arch', arch === 'x64' ? 'x86_64' : 'arm64', '-mmacosx-version-min=12.0',
        input, '-o', output,
      ],
    };
  }
  return { command: 'cc', args: [...common, '-shared', '-fPIC', input, '-o', output] };
}

function ensureNodeHeaders(platform) {
  const headers = nodeHeadersDir(platform);
  if (fs.existsSync(path.join(headers, 'node_api.h'))) return headers;
  if (nodeGypOption(process.env, 'nodedir')) throw new Error(`Node headers unavailable at ${headers}`);
  const desktopRequire = createRequire(path.join(source, '../../package.json'));
  const rebuild = createRequire(desktopRequire.resolve('@electron/rebuild'));
  const cache = nodeGypCacheDir(platform, os.homedir(), process.env);
  execFileSync(process.execPath, [
    rebuild.resolve('node-gyp/bin/node-gyp.js'), 'install', '--ensure',
    '--devdir', cache,
  ], { stdio: 'inherit' });
  if (!fs.existsSync(path.join(headers, 'node_api.h'))) {
    throw new Error(`Node headers unavailable at ${headers}`);
  }
  return headers;
}

function build(platform, arch, output) {
  validateTarget(platform, arch);
  const headers = ensureNodeHeaders(platform);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const temporary = `${output}.${process.pid}.tmp`;
  try {
    const invocation = compilerInvocation(
      platform, arch, path.join(source, 'src', 'posix-process-group.c'), temporary, headers,
    );
    execFileSync(invocation.command, invocation.args, { stdio: 'inherit' });
    if (platform === 'darwin') {
      execFileSync('codesign', ['--force', '--sign', '-', temporary], { stdio: 'inherit' });
    }
    fs.renameSync(temporary, output);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  console.log(`POSIX process group (${platform}-${arch}): ${output}`);
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(script)) {
  const [platform = process.platform, arch = process.arch, output = path.join(source, 'dist', `${platform}-${arch}`, 'cindy-posix-process-group.node')] = process.argv.slice(2);
  if (platform === 'win32' && process.argv.length === 2) process.exit(0);
  build(platform, arch, output);
}
