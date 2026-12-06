import path from 'node:path';

export const FLAKY_RETRIED_PREFIX = '[flaky-retried]';

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
const MAX_ERROR_SUMMARY_LENGTH = 160;

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, '');
}

function sanitizeSingleLine(text) {
  return stripAnsi(text).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function summarizeFlakyError(errors, maxLength = MAX_ERROR_SUMMARY_LENGTH) {
  if (!Array.isArray(errors) || errors.length === 0) return '';
  for (const error of errors) {
    const raw =
      typeof error === 'string'
        ? error
        : typeof error?.message === 'string' && error.message.trim()
          ? error.message
          : typeof error?.name === 'string'
            ? error.name
            : '';
    if (!raw) continue;
    const firstLine = stripAnsi(raw)
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .find(Boolean);
    if (!firstLine) continue;
    if (firstLine.length <= maxLength) return firstLine;
    return `${firstLine.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
  }
  return '';
}

export function formatFlakyRetriedLine({ file, fullName, retryCount, errors } = {}) {
  const safeFile = sanitizeSingleLine(file) || '(unknown-file)';
  const safeName = sanitizeSingleLine(fullName) || '(unnamed-test)';
  const retries = Number.isFinite(retryCount) && retryCount > 0 ? Math.floor(retryCount) : 1;
  const errorSummary = summarizeFlakyError(errors);
  const detail = errorSummary ? `retries=${retries}; ${errorSummary}` : `retries=${retries}`;
  return `${FLAKY_RETRIED_PREFIX} ${safeFile} > ${safeName} (${detail})`;
}

export function collectFlakyRetriedLines(testModules, root = process.cwd()) {
  if (!testModules) return [];
  const lines = [];
  for (const testModule of testModules) {
    const moduleId = testModule?.moduleId;
    const relPath =
      typeof moduleId === 'string' && moduleId
        ? path.relative(root, moduleId).replace(/\\/g, '/')
        : '';
    const file = relPath || (typeof moduleId === 'string' ? moduleId.replace(/\\/g, '/') : '');
    const allTests = testModule?.children?.allTests?.() ?? [];
    for (const testCase of allTests) {
      const result = testCase?.result?.();
      if (result?.state !== 'passed') continue;
      const diagnostic = testCase?.diagnostic?.();
      const retryCount = diagnostic?.retryCount ?? 0;
      if (diagnostic?.flaky !== true && retryCount <= 0) continue;
      lines.push(
        formatFlakyRetriedLine({
          file,
          fullName: testCase.fullName ?? testCase.name,
          retryCount,
          errors: result.errors,
        }),
      );
    }
  }
  return lines;
}

export function extractFlakyRetriedLines(output) {
  if (typeof output !== 'string' || !output) return [];
  const prefix = `${FLAKY_RETRIED_PREFIX} `;
  const lines = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = stripAnsi(rawLine).trim();
    if (line.startsWith(prefix)) lines.push(line);
  }
  return lines;
}

/**
 * Lightweight Vitest reporter that surfaces tests which failed at least once
 * and only passed on retry. Emits zero bytes when no tests were retried.
 */
export default class VitestFlakyReporter {
  constructor({ write = (line) => process.stdout.write(`${line}\n`) } = {}) {
    this.root = process.cwd();
    this.write = write;
  }

  onInit(vitest) {
    if (vitest?.config?.root) this.root = vitest.config.root;
  }

  onTestRunEnd(testModules) {
    for (const line of collectFlakyRetriedLines(testModules, this.root)) {
      this.write(line);
    }
  }
}
