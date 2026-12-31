const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_MARKDOWN_FILENAME_CHARS = 80;
const FALLBACK_FILENAME_STEM = 'session';
const MARKDOWN_EXT = '.md';

function clipCodePoints(value: string, maxChars: number): string {
  const chars = Array.from(value);
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join('');
}

function cleanFileNameStem(value: string): string {
  const replaced = value
    // eslint-disable-next-line no-control-regex -- Strip ASCII control characters and invalid filename characters.
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!replaced) return '';
  let safe = clipCodePoints(replaced, MAX_MARKDOWN_FILENAME_CHARS).replace(/[.\s]+$/g, '');
  if (!safe) return '';
  if (WINDOWS_RESERVED_NAME_RE.test(safe)) {
    safe = clipCodePoints(`_${safe}`, MAX_MARKDOWN_FILENAME_CHARS).replace(/[.\s]+$/g, '');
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
