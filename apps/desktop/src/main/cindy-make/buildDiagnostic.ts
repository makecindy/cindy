import { stripVTControlCharacters } from 'node:util';
import {
  parseCindyMakeBuildDiagnostic,
  sanitizeMakeBuildMessage,
  type CindyMakeBuildDiagnostic,
} from '../../shared/cindyMakeBuildDiagnostic.js';

const OUTPUT_LIMIT = 32_768;
const DIAGNOSTIC_LINE_LIMIT = 8;
const DIAGNOSTIC_MESSAGE_LIMIT = 2_000;
const ERROR_LINE =
  /fatal error|\berror\b|\b\w*Error:|\bERR_[A-Z0-9_]+\b|\b(?:TS|MSB)\d{4,}\b|\b(?:ENOSPC|EACCES|EPERM|ENOENT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b|cannot find|not found/i;
const HEAP_ERROR = /heap out of memory|allocation failed.*heap/i;
const DECISIVE_ERROR_LINE = /fatal error|\bENOSPC\b/i;

function selectDiagnosticLines(errors: string[]): string[] {
  if (errors.length === 1) return errors;

  const displayLengths = errors.map((line) => {
    const length = sanitizeMakeBuildMessage(line).length;
    return length < DIAGNOSTIC_MESSAGE_LIMIT ? length : Math.max(length, line.length);
  });
  const messageLength = displayLengths.reduce((sum, length) => sum + length, errors.length - 1);
  if (errors.length <= DIAGNOSTIC_LINE_LIMIT && messageLength <= DIAGNOSTIC_MESSAGE_LIMIT) {
    return errors;
  }

  const selectedIndexes = new Set<number>();
  let selectedLength = 0;
  const addLine = (index: number) => {
    if (selectedIndexes.has(index) || selectedIndexes.size >= DIAGNOSTIC_LINE_LIMIT) return;
    const nextLength = selectedLength + displayLengths[index]! + (selectedIndexes.size ? 1 : 0);
    if (nextLength > DIAGNOSTIC_MESSAGE_LIMIT) return;
    selectedIndexes.add(index);
    selectedLength = nextLength;
  };

  const heapIndex = errors.findLastIndex((line) => HEAP_ERROR.test(line));
  const decisiveIndex = heapIndex >= 0
    ? heapIndex
    : errors.findLastIndex((line) => DECISIVE_ERROR_LINE.test(line));
  if (decisiveIndex >= 0 && displayLengths[decisiveIndex]! > DIAGNOSTIC_MESSAGE_LIMIT) {
    return [errors[decisiveIndex]!];
  }
  if (decisiveIndex >= 0) addLine(decisiveIndex);
  addLine(errors.length - 2);
  addLine(errors.length - 1);
  addLine(0);
  for (
    let index = 1;
    index < errors.length - 1 && selectedIndexes.size < DIAGNOSTIC_LINE_LIMIT;
    index += 1
  ) {
    addLine(index);
  }

  if (!selectedIndexes.size) return errors;

  return [...selectedIndexes]
    .sort((left, right) => left - right)
    .map((index) => errors[index]!);
}

export function createMakeBuildOutput() {
  let tail = '';
  let discardingLine = false;
  return {
    append(chunk: string) {
      if (discardingLine) {
        const boundary = chunk.indexOf('\n');
        if (boundary < 0) return;
        chunk = chunk.slice(boundary + 1);
        discardingLine = false;
      }
      const combined = tail + chunk;
      if (combined.length <= OUTPUT_LIMIT) {
        tail = combined;
        return;
      }
      const boundary = combined.indexOf('\n', combined.length - OUTPUT_LIMIT);
      tail = boundary < 0 ? '' : combined.slice(boundary + 1);
      discardingLine = boundary < 0;
    },
    failure(exitCode?: number, timedOut = false): CindyMakeBuildDiagnostic {
      const text = stripVTControlCharacters(tail);
      const lines = text
        .split(/[\r\n]+/)
        .map((line) => line.trim())
        .filter(Boolean);
      const errors = lines.filter(
        (line) => (ERROR_LINE.test(line) || HEAP_ERROR.test(line)) && !/^at\s/.test(line),
      );
      const uniqueErrors = [...new Set(errors)];
      const message = (
        uniqueErrors.length ? selectDiagnosticLines(uniqueErrors) : lines.slice(-8)
      ).join('\n');
      return parseCindyMakeBuildDiagnostic({
        kind: timedOut
          ? 'timeout'
          : HEAP_ERROR.test(text)
            ? 'outOfMemory'
            : 'process',
        exitCode,
        message,
      })!;
    },
  };
}

export function makeBuildErrorDiagnostic(error: unknown): CindyMakeBuildDiagnostic | undefined {
  if (!error || typeof error !== 'object') return;
  return parseCindyMakeBuildDiagnostic((error as { diagnostic?: unknown }).diagnostic);
}
