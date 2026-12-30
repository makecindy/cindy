import { withDirectoryProbe } from './directoryProbe.js';
import { importStartBudget, type ProbeStartBudget } from './probeStartBudget.js';

const IMPORT_LOOKUP_MS = 5000;

type DirectoryCheck = (cwd: string) => Promise<boolean | null>;

export function withImportDirectoryCheck<Result>(
  signal: AbortSignal,
  startBudget: ProbeStartBudget,
  run: (check: DirectoryCheck, available: () => boolean) => Promise<Result>,
): Promise<Result> {
  return withDirectoryProbe<{ directory: string }, Result>(
    (probe, available) => run(
      async cwd => cwd.includes('\0') ? null : (await probe({ directory: cwd }))?.exists ?? null,
      available,
    ),
    { minLookupMs: IMPORT_LOOKUP_MS, startBudget, signal },
  );
}

export function checkImportDirectory(cwd: string, signal: AbortSignal): Promise<boolean | null> {
  return withImportDirectoryCheck(signal, importStartBudget(), check => check(cwd));
}
