import { withDirectoryProbe } from './directoryProbe.js';

type DirectoryCheck = (cwd: string) => Promise<boolean | null>;

export function withImportDirectoryCheck<Result>(
  signal: AbortSignal,
  run: (check: DirectoryCheck) => Promise<Result>,
): Promise<Result> {
  return withDirectoryProbe<{ directory: string }, Result>(
    probe => run(async cwd => cwd.includes('\0') ? null : (await probe({ directory: cwd }))?.exists ?? null),
    { waitForSlowDirectory: true, signal },
  );
}

export function checkImportDirectory(cwd: string, signal: AbortSignal): Promise<boolean | null> {
  return withImportDirectoryCheck(signal, check => check(cwd));
}
