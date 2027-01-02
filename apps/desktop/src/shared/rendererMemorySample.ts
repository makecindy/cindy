export const WINDOW_MEMORY_SAMPLE_REQUEST_CHANNEL = 'window-memory-sample:request';
export const WINDOW_MEMORY_SAMPLE_ANSWER_CHANNEL = 'window-memory-sample:answer';
export const RENDERER_MEMORY_SAMPLE_TIMEOUT_MS = 1_000;

export const RENDERER_MEMORY_SAMPLE_KEYS = [
  'heapUsedKiB',
  'heapTotalKiB',
  'heapPhysicalKiB',
  'v8MallocKiB',
  'blinkAllocatedKiB',
  'blinkTotalKiB',
  'domNodes',
  'sessions',
  'activeSessions',
  'historyViews',
  'historyItems',
  'messages',
  'messageChars',
] as const;

export type RendererMemorySampleKey = (typeof RENDERER_MEMORY_SAMPLE_KEYS)[number];
export type RendererMemorySample = Partial<Record<RendererMemorySampleKey, number>>;

export type RendererProcessMemoryStats = Pick<
  RendererMemorySample,
  | 'heapUsedKiB'
  | 'heapTotalKiB'
  | 'heapPhysicalKiB'
  | 'v8MallocKiB'
  | 'blinkAllocatedKiB'
  | 'blinkTotalKiB'
>;

export interface WindowMemorySampleApi {
  onRequest(listener: (requestId: string) => void): () => void;
  answer(requestId: string, sample: RendererMemorySample): void;
  readProcessMemory(): RendererProcessMemoryStats;
}

export function parseRendererMemorySample(raw: unknown): RendererMemorySample | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const out: RendererMemorySample = {};
  let validCount = 0;
  for (const key of RENDERER_MEMORY_SAMPLE_KEYS) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out[key] = Math.round(value);
      validCount += 1;
    }
  }
  return validCount > 0 ? out : null;
}

const MAX_ERROR_SUMMARY_CHARS = 256;
const MAX_ERROR_CAUSE_DEPTH = 3;

function singleLineBounded(text: string): string {
  const flat = text.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ');
  return flat.length > MAX_ERROR_SUMMARY_CHARS
    ? `${flat.slice(0, MAX_ERROR_SUMMARY_CHARS - 3)}...`
    : flat;
}

function describeOneSampleError(err: unknown): string {
  if (
    err instanceof SyntaxError
    || (typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'SyntaxError')
  ) {
    return 'SyntaxError';
  }
  if (!(err instanceof Error)) return singleLineBounded(String(err));
  const withCode = err as Error & { code?: unknown; errno?: unknown };
  let summary = singleLineBounded(err.message);
  for (const extra of [withCode.code, withCode.errno]) {
    if (typeof extra !== 'string' && typeof extra !== 'number') continue;
    const token = singleLineBounded(String(extra));
    if (token && !summary.includes(token)) {
      summary = summary ? `${summary} (${token})` : token;
    }
  }
  return summary || singleLineBounded(err.name);
}

export function formatMemorySampleError(err: unknown): string {
  try {
    if (!(err instanceof Error)) return describeOneSampleError(err);
    const parts: string[] = [];
    let current: unknown = err;
    for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH && current instanceof Error; depth += 1) {
      const part = describeOneSampleError(current);
      if (part) parts.push(part);
      if (part === 'SyntaxError' || depth === MAX_ERROR_CAUSE_DEPTH) break;
      current = (current as Error & { cause?: unknown }).cause;
    }
    return singleLineBounded(parts.join(' <- ') || 'Error');
  } catch {
    return '[error details unavailable]';
  }
}
