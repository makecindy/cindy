import { writeSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { runNativeAbiProbe } from '../src/main/localDb/nativeAbiProbe.ts';

async function main() {
  const [mode, input, output] = process.argv.slice(2);
  if (mode === 'probe') {
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'cindy-native-abi-'));
    try {
      const vec = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'darwin' ? 'vec0.dylib' : 'vec0.so';
      const report = await runNativeAbiProbe({
        require: createRequire(path.join(input, 'bin', 'host.mjs')),
        sqliteVec: path.join(input, 'resources', 'native', vec),
        temporary,
      });
      await writeFile(output, JSON.stringify(report));
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  } else if (mode === 'wrong-abi') {
    let result: { loaded: boolean; code?: string; message?: string };
    try {
      process.dlopen({ exports: {} }, input);
      result = { loaded: true };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException;
      result = { loaded: false, code: failure.code, message: failure.message };
    }
    await writeFile(output, JSON.stringify(result));
  } else {
    throw new Error('Usage: native-abi-host-probe <probe <host-root>|wrong-abi <addon>> <output>');
  }
}

try {
  await main();
} catch (error) {
  writeSync(process.stderr.fd, String(error instanceof Error ? error.stack ?? error.message : error) + '\n');
  process.exit(1);
}
process.exit(0);
