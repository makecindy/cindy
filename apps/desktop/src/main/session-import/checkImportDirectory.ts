import { withDirectoryProbe } from './directoryProbe.js';

const IMPORT_LOOKUP_MS = 5000;
const SLOW_START_ALLOWANCE_MS = 20_000;

type DirectoryCheck = (cwd: string) => Promise<boolean | null>;

export function withImportDirectoryCheck<Result>(
  signal: AbortSignal,
  run: (check: DirectoryCheck) => Promise<Result>,
): Promise<Result> {
  let allowanceMs = SLOW_START_ALLOWANCE_MS;
  return withDirectoryProbe<{ directory: string }, Result>(probe => run(async cwd => {
    if (cwd.includes('\0')) return null;
    const normalDeadline = performance.now() + IMPORT_LOOKUP_MS;
    const info = await probe({ directory: cwd }, normalDeadline + allowanceMs);
    allowanceMs = Math.max(0, allowanceMs - Math.max(0, performance.now() - normalDeadline));
    return info?.exists ?? null;
  }), { lookupMs: IMPORT_LOOKUP_MS, signal });
}

export function checkImportDirectory(cwd: string, signal: AbortSignal): Promise<boolean | null> {
  return withImportDirectoryCheck(signal, check => check(cwd));
}
