import hljs from 'highlight.js';

export type HighlightSingleRequest = { id: string; code: string; lang: string };
export type HighlightBatchRequest = { id: string; lines: string[]; lang: string };
export type HighlightWorkerRequest = HighlightSingleRequest | HighlightBatchRequest;

export type HighlightSingleResponse =
  | { id: string; ok: true; html: string }
  | { id: string; ok: false; error: string };
export type HighlightBatchResponse =
  | { id: string; ok: true; results: string[] }
  | { id: string; ok: false; error: string };
export type HighlightWorkerResponse = HighlightSingleResponse | HighlightBatchResponse;

const AUTO_DETECT_MAX_SAMPLE_CHARS = 2048;
const AUTO_DETECT_MIN_RELEVANCE = 10;
const AUTO_DETECT_SUBSET = [
  'typescript',
  'javascript',
  'python',
  'rust',
  'go',
  'java',
  'cpp',
  'csharp',
  'json',
  'yaml',
  'xml',
  'sql',
  'bash',
] as const;

const PLAIN_TEXT_LANGS = new Set([
  'plaintext',
  'text',
  'txt',
  'log',
  'lock',
  'env',
  'csv',
  'tsv',
  'license',
  'readme',
  'notice',
  'changelog',
  'authors',
  'contributors',
  'todo',
  'gitignore',
  'npmignore',
  'dockerignore',
  'gitattributes',
  'sln',
  'bat',
  'cmd',
]);

const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
};

function escapeHtml(text: string): string {
  return text.replace(HTML_ESCAPE_RE, (char) => HTML_ESCAPES[char] ?? char);
}

function resolveKnownLanguage(rawLang: string | undefined): string | undefined {
  const normalized = (rawLang ?? '').trim().toLowerCase();
  if (!normalized || PLAIN_TEXT_LANGS.has(normalized)) return undefined;
  return hljs.getLanguage(normalized) ? normalized : undefined;
}

function shouldAttemptBatchAutoDetect(rawLang: string | undefined): boolean {
  return (rawLang ?? '').trim().length === 0;
}

function buildAutoDetectSample(lines: readonly string[]): string {
  const parts: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const separatorLength = parts.length > 0 ? 1 : 0;
    const nextLength = length + separatorLength + line.length;
    if (nextLength > AUTO_DETECT_MAX_SAMPLE_CHARS) {
      const remaining = AUTO_DETECT_MAX_SAMPLE_CHARS - length - separatorLength;
      if (remaining > 0) parts.push(line.slice(0, remaining));
      break;
    }
    parts.push(line);
    length = nextLength;
  }
  return parts.join('\n');
}

function detectBatchLanguage(lines: readonly string[]): string | undefined {
  const sample = buildAutoDetectSample(lines);
  if (sample.length === 0) return undefined;
  const detected = hljs.highlightAuto(sample, [...AUTO_DETECT_SUBSET]);
  if (!detected.language || detected.relevance < AUTO_DETECT_MIN_RELEVANCE) {
    return undefined;
  }
  return detected.language;
}

function highlightWithLanguage(code: string, language: string): string {
  return hljs.highlight(code, { language, ignoreIllegals: true }).value;
}

export function processHighlightRequest(
  request: HighlightWorkerRequest | null | undefined,
): HighlightWorkerResponse | null {
  if (!request || typeof request.id !== 'string' || request.id.length === 0) {
    return null;
  }
  const { id, lang } = request;

  try {
    if ('lines' in request && Array.isArray(request.lines)) {
      const language =
        resolveKnownLanguage(lang) ??
        (shouldAttemptBatchAutoDetect(lang) ? detectBatchLanguage(request.lines) : undefined);
      const results = language
        ? request.lines.map((line) => highlightWithLanguage(line, language))
        : request.lines.map((line) => escapeHtml(line));
      return { id, ok: true, results };
    }

    const code = (request as HighlightSingleRequest).code;
    const language = resolveKnownLanguage(lang);
    const html = language ? highlightWithLanguage(code, language) : escapeHtml(code);
    return { id, ok: true, html };
  } catch (err) {
    return {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface HighlightWorkerScope {
  addEventListener: (
    type: 'message',
    listener: (event: MessageEvent<HighlightWorkerRequest>) => void,
  ) => void;
  postMessage: (message: HighlightWorkerResponse) => void;
}

export function attachHighlightWorkerScope(scope: HighlightWorkerScope): void {
  scope.addEventListener('message', (event: MessageEvent<HighlightWorkerRequest>) => {
    const response = processHighlightRequest(event.data);
    if (response) {
      scope.postMessage(response);
    }
  });
}

if (
  typeof self !== 'undefined' &&
  typeof self.addEventListener === 'function' &&
  typeof window === 'undefined'
) {
  attachHighlightWorkerScope(self as unknown as HighlightWorkerScope);
}

export {};
