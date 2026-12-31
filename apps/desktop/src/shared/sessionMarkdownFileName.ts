const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_MARKDOWN_FILENAME_CHARS = 80;
const MAX_MARKDOWN_FILENAME_BYTES = 255;
const FALLBACK_FILENAME_STEM = 'session';
const MARKDOWN_EXT = '.md';
const MAX_MARKDOWN_STEM_BYTES = MAX_MARKDOWN_FILENAME_BYTES - MARKDOWN_EXT.length;

function utf8CodePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function clipToLimits(value: string, maxChars: number, maxBytes: number): string {
  let chars = 0;
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const chBytes = utf8CodePointBytes(ch.codePointAt(0) ?? 0);
    if (chars + 1 > maxChars || bytes + chBytes > maxBytes) break;
    chars += 1;
    bytes += chBytes;
    end += ch.length;
  }
  return value.slice(0, end);
}

function cleanFileNameStem(value: string): string {
  const replaced = value
    // eslint-disable-next-line no-control-regex -- Strip ASCII control characters and invalid filename characters.
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!replaced) return '';
  let safe = clipToLimits(replaced, MAX_MARKDOWN_FILENAME_CHARS, MAX_MARKDOWN_STEM_BYTES).replace(
    /[.\s]+$/g,
    '',
  );
  if (!safe) return '';
  if (WINDOWS_RESERVED_NAME_RE.test(safe)) {
    safe = clipToLimits(`_${safe}`, MAX_MARKDOWN_FILENAME_CHARS, MAX_MARKDOWN_STEM_BYTES).replace(
      /[.\s]+$/g,
      '',
    );
  }
  return safe;
}

export function sanitizeMarkdownExportFileName(
  title: string | null | undefined,
  fallbackTitle: string = FALLBACK_FILENAME_STEM,
): string {
  const stem =
    cleanFileNameStem(typeof title === 'string' ? title : '') ||
    cleanFileNameStem(fallbackTitle) ||
    FALLBACK_FILENAME_STEM;
  return `${stem}${MARKDOWN_EXT}`;
}

export function normalizeSuggestedMarkdownFileName(
  suggestedFileName: string | null | undefined,
  fallbackTitle: string = FALLBACK_FILENAME_STEM,
): string {
  const raw = typeof suggestedFileName === 'string' ? suggestedFileName.trim() : '';
  const withoutExt = raw.toLowerCase().endsWith(MARKDOWN_EXT)
    ? raw.slice(0, -MARKDOWN_EXT.length)
    : raw;
  return sanitizeMarkdownExportFileName(withoutExt, fallbackTitle);
}
