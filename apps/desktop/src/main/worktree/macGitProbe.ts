import { execFile } from 'node:child_process';
import path from 'node:path';
import {
  beginExecFileDiagnostic,
  type ExecFileDiagnosticSpan,
} from '../utils/execFileDiagnostics.js';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget.js';

const DEFAULT_PATH = '/usr/bin:/bin';
const DEVELOPER_TOOLS_CACHE_MS = 5_000;
const DEVELOPER_TOOLS_PROBE_TIMEOUT_MS = 10_000;
const PROBE_DIAGNOSTIC_THROTTLE_MS = 10 * 60_000;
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

type MacGitProbeDiagnosticSource =
  | 'worktree.git.mac-probe.select-git'
  | 'worktree.git.mac-probe.check-developer-tools'
  | 'worktree.git.mac-probe.check-selected-git';

const lastProbeDiagnosticAt = new Map<string, number>();

let developerToolsCheck: {
  developerDir: string | undefined;
  expiresAt: number;
  result: Promise<'available' | 'missing' | 'unknown'>;
} | undefined;

export function resetMacGitProbeDiagnosticsForTests(): void {
  lastProbeDiagnosticAt.clear();
}

function diagnosticErrorKey(error: unknown): string {
  if (error && typeof error === 'object') {
    const errno = error as NodeJS.ErrnoException & {
      timedOut?: unknown;
      killed?: unknown;
      signal?: unknown;
    };
    if (typeof errno.code === 'string' || typeof errno.code === 'number') return String(errno.code);
    if (typeof errno.signal === 'string' && errno.signal) return errno.signal;
    if (errno.timedOut === true) return 'TIMED_OUT';
    if (errno.killed === true) return 'KILLED';
  }
  return 'UNKNOWN';
}

function recordMacGitProbeFailure(
  diagnostic: ExecFileDiagnosticSpan,
  source: MacGitProbeDiagnosticSource,
  error: unknown,
): void {
  const now = performance.now();
  const key = `${source}:${diagnosticErrorKey(error)}`;
  const lastAt = lastProbeDiagnosticAt.get(key);
  if (lastAt !== undefined && now - lastAt < PROBE_DIAGNOSTIC_THROTTLE_MS) {
    diagnostic.fail(error, { failureLevel: 'silent' });
    return;
  }
  lastProbeDiagnosticAt.set(key, now);
  diagnostic.fail(error, { failureLevel: 'warn' });
}

function settleAbortedProbe(diagnostic: ExecFileDiagnosticSpan, source: MacGitProbeDiagnosticSource, signal: AbortSignal): void {
  if (signal.reason instanceof SnapshotOperationDeadlineError
    || (signal.reason as { timedOut?: unknown } | null | undefined)?.timedOut === true) {
    recordMacGitProbeFailure(diagnostic, source, { code: 'DEADLINE_EXCEEDED', timedOut: true });
  } else diagnostic.succeed();
}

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
    const toolsDiagnostic = beginExecFileDiagnostic('worktree.git.mac-probe.check-developer-tools');
    try {
      execFile('/usr/bin/xcode-select', ['-p'], {
        env: { ...env, LANG: 'C', LC_ALL: 'C' }, timeout: DEVELOPER_TOOLS_PROBE_TIMEOUT_MS,
      }, (error, stdout, stderr) => {
        if (!error && stdout.trim()) {
          toolsDiagnostic.succeed();
          const selectedDirectory = stdout.replace(/\n$/, '');
          const selectedDiagnostic = beginExecFileDiagnostic('worktree.git.mac-probe.check-selected-git');
          try {
            execFile('/bin/sh', ['-c', CHECK_SELECTED_GIT, 'selected-developer-git-probe', selectedDirectory],
              { env, timeout: DEVELOPER_TOOLS_PROBE_TIMEOUT_MS }, (checkError) => {
                if (checkError) {
                  recordMacGitProbeFailure(selectedDiagnostic, 'worktree.git.mac-probe.check-selected-git', checkError);
                  resolve('unknown');
                  return;
                }
                selectedDiagnostic.succeed();
                resolve('available');
              });
          } catch (checkError) {
            recordMacGitProbeFailure(selectedDiagnostic, 'worktree.git.mac-probe.check-selected-git', checkError);
            resolve('unknown');
          }
        } else if (error?.code === 2 && !error.killed && !error.signal &&
          /unable to get active developer directory/i.test(stderr)) {
          toolsDiagnostic.succeed();
          resolve('missing');
        } else {
          recordMacGitProbeFailure(
            toolsDiagnostic,
            'worktree.git.mac-probe.check-developer-tools',
            error ?? { code: 'INVALID_OUTPUT' },
          );
          resolve('unknown');
        }
      });
    } catch (error) {
      recordMacGitProbeFailure(toolsDiagnostic, 'worktree.git.mac-probe.check-developer-tools', error);
      resolve('unknown');
    }
  });
  const entry = { developerDir, expiresAt: Number.POSITIVE_INFINITY, result };
  developerToolsCheck = entry;
  void result.then((value) => {
    if (developerToolsCheck !== entry) return;
    if (value === 'unknown') developerToolsCheck = undefined;
    else entry.expiresAt = performance.now() + DEVELOPER_TOOLS_CACHE_MS;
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
  const selectDiagnostic = beginExecFileDiagnostic('worktree.git.mac-probe.select-git');
  const selection = await new Promise<string>((resolve, reject) => {
    execFile('/bin/sh', ['-c', SELECT_GIT, 'git-path-probe', ...candidates],
      { signal }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout.trim());
      });
  }).catch((error: unknown) => {
    if (signal.aborted) {
      settleAbortedProbe(selectDiagnostic, 'worktree.git.mac-probe.select-git', signal);
      signal.throwIfAborted();
    }
    recordMacGitProbeFailure(selectDiagnostic, 'worktree.git.mac-probe.select-git', error);
    throw new MacGitProbeUncertainError();
  });
  if (signal.aborted) {
    settleAbortedProbe(selectDiagnostic, 'worktree.git.mac-probe.select-git', signal);
    signal.throwIfAborted();
  }
  if (!selection) {
    selectDiagnostic.succeed();
    return undefined;
  }
  const match = /^(\d+) (apple|independent)$/.exec(selection);
  if (!match) {
    recordMacGitProbeFailure(selectDiagnostic, 'worktree.git.mac-probe.select-git', { code: 'INVALID_OUTPUT' });
    throw new MacGitProbeUncertainError();
  }
  const index = Number(match[1]);
  const kind = match[2];
  const file = candidates[index];
  if (!file) {
    recordMacGitProbeFailure(selectDiagnostic, 'worktree.git.mac-probe.select-git', { code: 'INVALID_OUTPUT' });
    throw new MacGitProbeUncertainError();
  }
  selectDiagnostic.succeed();
  const next = offset + index + 1;
  if (kind === 'apple') {
    const waitDiagnostic = beginExecFileDiagnostic('worktree.git.mac-probe.check-developer-tools');
    const tools = await checkDeveloperTools(env);
    if (signal.aborted && tools !== 'unknown') settleAbortedProbe(waitDiagnostic, 'worktree.git.mac-probe.check-developer-tools', signal);
    if (tools === 'missing') return { file: null, next };
    if (tools === 'unknown') throw new MacGitProbeUncertainError();
  }
  return { file, next };
}
