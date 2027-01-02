const MAX_LINE_CHARS = 64 * 1024;

const SKIPPED_PATH_LINE = process.platform === 'win32'
  ? /^.+: .*\(os error (?:2|3|5|32)\)$/
  : /^.+: .*\(os error (?:1|2|13)\)$/;
const IGNORE_FILE_WARNING_LINE = /: line \d+: error parsing glob /;

const toSlashes = (value: string): string => process.platform === 'win32' ? value.replaceAll('\\', '/') : value;

function normalizeTargetPath(target: string): string {
  const path = toSlashes(target);
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}

export function createRipgrepStderrTracker(target?: string) {
  const targetPath = target === undefined ? undefined : normalizeTargetPath(target);
  let pending = '';
  let skipped = false;
  let otherError = false;

  const isTarget = (line: string): boolean => {
    if (targetPath === undefined) return false;
    const reported = toSlashes(line.replace(/^rg: /, ''));
    return reported.startsWith(targetPath) && /^\/*: /.test(reported.slice(targetPath.length));
  };

  const readLine = (line: string): void => {
    if (!line || IGNORE_FILE_WARNING_LINE.test(line)) return;
    if (SKIPPED_PATH_LINE.test(line) && !isTarget(line)) skipped = true;
    else otherError = true;
  };

  return {
    push(chunk: string): void {
      if (otherError) return;
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop()!;
      lines.forEach(readLine);
      if (pending.length > MAX_LINE_CHARS) otherError = true;
      if (otherError) pending = '';
    },
    onlySkippedPaths(): boolean {
      readLine(pending);
      pending = '';
      return skipped && !otherError;
    },
  };
}
