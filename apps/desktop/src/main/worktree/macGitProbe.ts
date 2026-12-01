import { execFile } from 'node:child_process';
import path from 'node:path';

const DEFAULT_PATH = '/usr/bin:/bin';
const DEVELOPER_TOOLS_CACHE_MS = 5_000;
// Shell builtins keep potentially blocked filesystem calls out of Main's
// libuv pool. Arguments are literal paths, and the shell starts no children.
// -ef follows aliases to Apple's stub, like the previous realpath check.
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
// xcode-select can echo an invalid DEVELOPER_DIR and exit successfully. Keep
// filesystem checks in a bounded child, away from Main's shared libuv pool.
const CHECK_SELECTED_GIT = '[ -f "$1/usr/bin/git" ] && [ -x "$1/usr/bin/git" ]';
let developerToolsCheck: {
  developerDir: string | undefined;
  expiresAt: number;
  result: Promise<'available' | 'missing' | 'unknown'>;
} | undefined;

/** The check could not determine availability; callers must preserve prior state. */
export class MacGitProbeUncertainError extends Error {
  constructor() {
    super('Unable to determine Apple developer tools availability');
    this.name = 'MacGitProbeUncertainError';
  }
}

function checkDeveloperTools(env: NodeJS.ProcessEnv): Promise<'available' | 'missing' | 'unknown'> {
  const developerDir = env.DEVELOPER_DIR;
  const now = performance.now();
  if (developerToolsCheck && developerToolsCheck.developerDir === developerDir && developerToolsCheck.expiresAt > now) {
    return developerToolsCheck.result;
  }

  // xcode-select -p only reads the selection. Even git --version can launch
  // Apple's installer if invoked through the stub without developer tools.
  const result = new Promise<'available' | 'missing' | 'unknown'>((resolve) => {
    try {
      execFile('/usr/bin/xcode-select', ['-p'], {
        env: { ...env, LANG: 'C', LC_ALL: 'C' }, timeout: 1_000,
      }, (error, stdout, stderr) => {
        if (!error && stdout.trim()) {
          // Remove the command's final newline, not whitespace in the path.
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
  // Share in-flight checks, but retry transient failures on the next probe.
  void result.then((value) => {
    if (value === 'unknown' && developerToolsCheck === entry) developerToolsCheck = undefined;
  });
  return result;
}

/** Return null if starting the selected Git could open the installer. */
export async function resolveMacGitProbe(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<string | null | undefined> {
  const candidates = (env.PATH ?? DEFAULT_PATH).split(path.posix.delimiter).map((directory) => {
    // Relative PATH entries are resolved in the child cwd. Preserve symlink/..
    // components so the filesystem resolves the same path as spawn.
    return (path.posix.isAbsolute(directory)
      ? [directory, 'git']
      : [path.posix.resolve(cwd ?? process.cwd()), directory, 'git']
    ).filter(Boolean).join(path.posix.sep);
  });

  const selection = await new Promise<string>((resolve, reject) => {
    execFile('/bin/sh', ['-c', SELECT_GIT, 'git-path-probe', ...candidates],
      { signal }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout.trim());
      });
  });
  signal.throwIfAborted();
  if (!selection) return undefined; // Preserve spawn's normal missing-Git error.
  const [index, kind] = selection.split(' ');
  if (kind === 'apple') {
    const tools = await checkDeveloperTools(env);
    if (tools === 'missing') return null;
    if (tools === 'unknown') throw new MacGitProbeUncertainError();
  }
  return candidates[Number(index)];
}
