import { execFile } from 'node:child_process';
import path from 'node:path';

const DEFAULT_PATH = '/usr/bin:/bin';
const DEVELOPER_TOOLS_CACHE_MS = 5_000;
const SELECT_GIT = `
  index=0
  for candidate do
    if [ -x "$candidate" ] && [ -f "$candidate" ]; then
      kind=independent
      if [ "$candidate" -ef /usr/bin/git ]; then kind=apple; fi
      printf '%s %s\\n' "$index" "$kind"
      exit 0
    fi
    index=$((index + 1))
  done
`;
const CHECK_SELECTED_GIT = '[ -f "$1/usr/bin/git" ] && [ -x "$1/usr/bin/git" ]';
let developerToolsCheck: {
  developerDir: string | undefined;
  expiresAt: number;
  result: Promise<'available' | 'missing' | 'unknown'>;
} | undefined;

export class MacGitProbeUncertainError extends Error {
  constructor() {
    super('Unable to determine macOS Git availability');
    this.name = 'MacGitProbeUncertainError';
  }
}

function checkDeveloperTools(env: NodeJS.ProcessEnv): Promise<'available' | 'missing' | 'unknown'> {
  const developerDir = env.DEVELOPER_DIR;
  const now = performance.now();
  if (developerToolsCheck && developerToolsCheck.developerDir === developerDir && developerToolsCheck.expiresAt > now) {
    return developerToolsCheck.result;
  }

  const result = new Promise<'available' | 'missing' | 'unknown'>((resolve) => {
    try {
      execFile('/usr/bin/xcode-select', ['-p'], {
        env: { ...env, LANG: 'C', LC_ALL: 'C' }, timeout: 1_000,
      }, (error, stdout, stderr) => {
        if (!error && stdout.trim()) {
          const selectedDirectory = stdout.replace(/\n$/, '');
          try {
            execFile('/bin/sh', ['-c', CHECK_SELECTED_GIT, 'selected-developer-git-probe', selectedDirectory],
              { env, timeout: 1_000 }, (checkError) => resolve(checkError ? 'unknown' : 'available'));
          } catch {
            resolve('unknown');
          }
        } else if (error?.code === 2 && !error.killed && !error.signal &&
          /unable to get active developer directory/i.test(stderr)) resolve('missing');
        else resolve('unknown');
      });
    } catch {
      resolve('unknown');
    }
  });
  const entry = { developerDir, expiresAt: now + DEVELOPER_TOOLS_CACHE_MS, result };
  developerToolsCheck = entry;
  void result.then((value) => {
    if (value === 'unknown' && developerToolsCheck === entry) developerToolsCheck = undefined;
  });
  return result;
}

export async function resolveMacGitProbe(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  offset: number,
): Promise<{ file: string | null; next: number } | undefined> {
  const candidates = (env.PATH ?? DEFAULT_PATH).split(path.posix.delimiter).slice(offset).map((directory) => {
    return (path.posix.isAbsolute(directory)
      ? [directory, 'git']
      : [path.posix.resolve(cwd ?? process.cwd()), directory, 'git']
    ).filter(Boolean).join(path.posix.sep);
  });

  if (!candidates.length) return undefined;
  const selection = await new Promise<string>((resolve, reject) => {
    execFile('/bin/sh', ['-c', SELECT_GIT, 'git-path-probe', ...candidates],
      { signal }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout.trim());
      });
  }).catch(() => {
    signal.throwIfAborted();
    throw new MacGitProbeUncertainError();
  });
  signal.throwIfAborted();
  if (!selection) return undefined;
  const match = /^(\d+) (apple|independent)$/.exec(selection);
  if (!match) throw new MacGitProbeUncertainError();
  const index = Number(match[1]);
  const kind = match[2];
  const file = candidates[index];
  if (!file) throw new MacGitProbeUncertainError();
  const next = offset + index + 1;
  if (kind === 'apple') {
    const tools = await checkDeveloperTools(env);
    if (tools === 'missing') return { file: null, next };
    if (tools === 'unknown') throw new MacGitProbeUncertainError();
  }
  return { file, next };
}
