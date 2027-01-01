import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const COMPILERS = ['/usr/bin/cc', '/usr/bin/gcc', '/usr/bin/clang'];

export function linuxX11SnapshotCompilerArgs(sourceDir, outputFile) {
  return [
    '-std=c11',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-O2',
    path.join(sourceDir, 'main.c'),
    '-ldl',
    '-lm',
    '-o',
    outputFile,
  ];
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(scriptPath);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(scriptPath);
  }
}

export function buildLinuxX11Snapshot(output = process.argv[2]) {
  const source = path.dirname(scriptPath);
  if (!output || !path.isAbsolute(output)) {
    throw new Error('Absolute output directory required');
  }
  fs.mkdirSync(output, { recursive: true });

  const compiler = COMPILERS.find((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!compiler) {
    throw new Error(`Linux X11 snapshot build failed: no C compiler found at ${COMPILERS.join(', ')}`);
  }

  const binary = path.join(output, 'cindy-linux-screenshot-snapshot');
  const temporary = `${binary}.${process.pid}.tmp`;
  const result = spawnSync(
    compiler,
    linuxX11SnapshotCompilerArgs(source, temporary),
    { encoding: 'utf8', timeout: 60_000 },
  );
  if (result.error || result.status !== 0) {
    fs.rmSync(temporary, { force: true });
    throw new Error(
      `Linux X11 snapshot build failed: ${compiler}: ${result.stderr || result.error?.message || result.status}`,
    );
  }
  fs.chmodSync(temporary, 0o755);
  fs.renameSync(temporary, binary);
}

if (isEntrypoint()) {
  buildLinuxX11Snapshot();
}
