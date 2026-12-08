import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

interface BashTestEnvironment {
  available: boolean;
  command: string;
  path: string;
  toPath(value: string): string;
}

function bashCandidates(): string[] {
  if (process.platform !== 'win32') return ['bash'];
  const listed = spawnSync('where.exe', ['bash'], { encoding: 'utf8' });
  if (listed.status !== 0) return [];
  return listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function probeBash(command: string): { kernel: string; path: string } | null {
  const probe = spawnSync(command, ['-lc', 'uname -s; printf "\\n%s" "$PATH"'], {
    encoding: 'utf8',
  });
  if (probe.status !== 0) return null;
  const [kernel = '', ...pathLines] = probe.stdout.split(/\r?\n/);
  return { kernel: kernel.trim(), path: pathLines.join('\n') };
}

function makeWindowsPathConverter(command: string, kernel: string): (value: string) => string {
  return (value: string): string => {
    const converted = spawnSync(command, ['-lc', 'cygpath -a "$1"', 'bash-path', value], {
      encoding: 'utf8',
    });
    if (converted.status !== 0 || !converted.stdout.trim()) {
      throw new Error(`Unable to convert Windows path for ${kernel || 'bash'}: ${value}`);
    }
    return converted.stdout.trim();
  };
}

export function resolveBashTestEnvironment(): BashTestEnvironment {
  const isWindows = process.platform === 'win32';
  for (const command of bashCandidates()) {
    const probed = probeBash(command);
    if (!probed) continue;
    if (isWindows && !/^(MINGW|MSYS|CYGWIN)/i.test(probed.kernel)) continue;
    return {
      available: true,
      command,
      path: probed.path,
      toPath: isWindows ? makeWindowsPathConverter(command, probed.kernel) : (value) => value,
    };
  }
  return { available: false, command: '', path: '', toPath: (value) => value };
}

export function bashCommandWorks(
  environment: BashTestEnvironment,
  command: string,
): boolean {
  if (!environment.available) return false;
  return spawnSync(environment.command, ['-lc', command], {
    encoding: 'utf8',
  }).status === 0;
}

export function withBashTestBin(
  environment: BashTestEnvironment,
  binDir: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const bashBinDir = environment.toPath(binDir);
  const bashEnvPath = join(dirname(binDir), 'bash-env');
  writeFileSync(bashEnvPath, 'export PATH="$XDT_TEST_BIN_DIR:$PATH"\n');
  return {
    ...env,
    BASH_ENV: environment.toPath(bashEnvPath),
    XDT_TEST_BIN_DIR: bashBinDir,
    PATH: `${bashBinDir}:${environment.path}`,
  };
}
