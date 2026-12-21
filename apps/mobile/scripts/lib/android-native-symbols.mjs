import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

function toolDirectory() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    (process.platform === 'darwin' ? join(homedir(), 'Library/Android/sdk') : undefined);
  const ndks = sdk && join(sdk, 'ndk');
  const roots = [process.env.ANDROID_NDK_HOME, process.env.ANDROID_NDK_ROOT];
  if (ndks && existsSync(ndks)) {
    roots.push(...readdirSync(ndks).sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(v => join(ndks, v)));
  }
  for (const root of roots.filter(Boolean)) {
    const prebuilt = join(root, 'toolchains/llvm/prebuilt');
    if (!existsSync(prebuilt)) continue;
    for (const host of readdirSync(prebuilt)) {
      const bin = join(prebuilt, host, 'bin');
      if (existsSync(join(bin, process.platform === 'win32' ? 'llvm-readelf.exe' : 'llvm-readelf'))) return bin;
    }
  }
  throw new Error('请设置 ANDROID_NDK_HOME');
}

function llvm(bin, tool, args) {
  const exe = process.platform === 'win32' ? tool + '.exe' : tool;
  const result = spawnSync(join(bin, exe), args, { encoding: 'utf8', timeout: 15000 });
  return result.status === 0 ? result.stdout : null;
}

function buildId(bin, file) {
  return llvm(bin, 'llvm-readelf', ['-n', file])?.match(/Build ID: ((?:[a-f0-9]{2}){4,64})\b/i)?.[1].toLowerCase();
}

export function archiveNativeSymbols(androidDir, variants, directory, bin = toolDirectory()) {
  let archived = 0;
  let missing = 0;
  for (const variant of variants) {
    const merged = join(androidDir, 'app/build/intermediates/merged_native_libs', variant);
    const task = 'merge' + variant[0].toUpperCase() + variant.slice(1) + 'NativeLibs';
    const root = [join(merged, task, 'out/lib'), join(merged, 'out/lib')].find(existsSync);
    if (!root) {
      missing++;
      continue;
    }
    for (const abi of readdirSync(root, { withFileTypes: true })) {
      if (!abi.isDirectory()) continue;
      for (const lib of readdirSync(join(root, abi.name), { withFileTypes: true })) {
        if (!lib.isFile() || !lib.name.endsWith('.so')) continue;
        const file = join(root, abi.name, lib.name);
        const id = buildId(bin, file);
        if (!id || !llvm(bin, 'llvm-readelf', ['-S', file])?.match(/\.(?:symtab|debug_info)\s/)) {
          missing++;
          continue;
        }
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const output = join(directory, id + '.dbg');
        const temp = output + '.' + process.pid + '.tmp';
        try {
          if (llvm(bin, 'llvm-objcopy', ['--only-keep-debug', file, temp]) === null || buildId(bin, temp) !== id) {
            missing++;
            continue;
          }
          renameSync(temp, output);
          archived++;
        } finally {
          rmSync(temp, { force: true });
        }
      }
    }
  }
  return { archived, missing };
}

export function symbolizeFrame(directory, id, pc, bin = toolDirectory()) {
  if (!/^(?:[0-9a-f]{2}){4,64}$/.test(id) || !/^[1-9a-f][0-9a-f]{0,15}$/.test(pc)) return null;
  const file = resolve(directory, id + '.dbg');
  if (!existsSync(file) || buildId(bin, file) !== id) return null;
  const result = llvm(bin, 'llvm-addr2line', ['-C', '-f', '-i', '-e', file, '0x' + pc])?.trim();
  return result && !result.startsWith('??\n??') ? result : null;
}
