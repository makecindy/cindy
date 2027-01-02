import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  const result = spawnSync(join(bin, exe), args, { encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

function buildId(bin, file) {
  return llvm(bin, 'llvm-readelf', ['-n', file])?.match(/Build ID: ((?:[a-f0-9]{2}){4,64})\b/i)?.[1].toLowerCase();
}

function dynamicFunctions(bin, file) {
  const output = llvm(bin, 'llvm-nm', ['-D', '-S', '--defined-only', '--demangle', file]);
  const functions = [];
  for (const line of output?.split('\n') ?? []) {
    const match = /^([a-f0-9]+) ([a-f0-9]+) [TW] (.+)$/.exec(line);
    if (match && !/^0+$/.test(match[2])) functions.push(match.slice(1));
  }
  return functions;
}

export function archiveNativeSymbols(androidDir, variants, directory, bin = toolDirectory()) {
  let archived = 0;
  let missing = 0;
  let dynamic = 0;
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
        const sections = id && llvm(bin, 'llvm-readelf', ['-W', '-S', file]);
        const debug = /\.(?:symtab|debug_info)\s/.test(sections);
        const functions = !debug && /\.dynsym\s/.test(sections) ? dynamicFunctions(bin, file) : [];
        if (!id || !debug && !functions.length) {
          missing++;
          continue;
        }
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const output = join(directory, id + (debug ? '.dbg' : '.dynsym.json'));
        const temp = output + '.' + process.pid + '.tmp';
        try {
          if (!debug) {
            writeFileSync(temp, JSON.stringify({ id, functions }), { mode: 0o600 });
            dynamic++;
          } else if (llvm(bin, 'llvm-objcopy', ['--only-keep-debug', file, temp]) === null || buildId(bin, temp) !== id) {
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
  return { archived, missing, dynamic };
}

export function symbolizeFrame(directory, id, pc, bin) {
  if (!/^(?:[0-9a-f]{2}){4,64}$/.test(id) || !/^[1-9a-f][0-9a-f]{0,15}$/.test(pc)) return null;
  const file = resolve(directory, id + '.dbg');
  if (!existsSync(file)) {
    const table = resolve(directory, id + '.dynsym.json');
    if (!existsSync(table)) return null;
    let data;
    try {
      data = JSON.parse(readFileSync(table, 'utf8'));
    } catch {
      return null;
    }
    if (data?.id !== id || !Array.isArray(data.functions)) return null;
    const address = BigInt('0x' + pc);
    for (const entry of data.functions) {
      if (!Array.isArray(entry) || entry.length !== 3) return null;
      const [start, size, name] = entry;
      if (typeof start !== 'string' || !/^[a-f0-9]{1,16}$/.test(start) ||
          typeof size !== 'string' || !/^[a-f0-9]{1,16}$/.test(size) ||
          typeof name !== 'string' || !name || /[\r\n]/.test(name)) return null;
      const offset = address - BigInt('0x' + start);
      if (offset >= 0n && offset < BigInt('0x' + size)) return name + '+0x' + offset.toString(16) + ' [dynsym]';
    }
    return null;
  }
  bin ??= toolDirectory();
  if (buildId(bin, file) !== id) return null;
  const result = llvm(bin, 'llvm-addr2line', ['-C', '-f', '-i', '-e', file, '0x' + pc])?.trim();
  return result && !result.startsWith('??\n??') ? result : null;
}
