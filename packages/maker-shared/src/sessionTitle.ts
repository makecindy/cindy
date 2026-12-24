export const DEFAULT_DRAFT_SESSION_TITLE = 'New Maker';

export const FORK_PLACEHOLDER_TITLE_PREFIX = '[Fork';

export const AUTO_TITLE_MAX_CHARS = 40;

export function normalizeAutoTitle(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  let title = '';
  let count = 0;
  for (const char of normalized) {
    title += char;
    if (++count === AUTO_TITLE_MAX_CHARS) break;
  }
  return title.trimEnd();
}

export function formatTaskTopicTitle(topic: string, channel: string, detail?: { participant: string } | { context: string }): string {
  const label = (value: string) => Array.from(normalizeAutoTitle(value)).slice(0, 12).join('').trim();
  const member = detail && 'participant' in detail ? label(detail.participant) : '';
  const source = [label(channel), member].filter(Boolean).join('·');
  const context = detail && 'context' in detail ? label(detail.context) : '';
  const budget = AUTO_TITLE_MAX_CHARS - [source, context].reduce((used, part) =>
    used + (part ? Array.from(part).length + 3 : 0), 0);
  const subject = Array.from(normalizeAutoTitle(topic)).slice(0, budget).join('').trim();
  return [source, subject, context].filter(Boolean).join(' · ');
}

export function isDefaultDraftSessionTitle(title: string | null | undefined): boolean {
  return title === DEFAULT_DRAFT_SESSION_TITLE;
}

export function isForkPlaceholderTitle(
  title: string | null | undefined,
  parentSessionId?: string | null,
): boolean {
  return Boolean(parentSessionId && title && title.startsWith(FORK_PLACEHOLDER_TITLE_PREFIX));
}

export function isSideChatPlaceholderTitle(title: string | null | undefined): boolean {
  const trimmed = title?.trim() ?? '';
  return (
    !trimmed ||
    isDefaultDraftSessionTitle(trimmed) ||
    trimmed.startsWith(FORK_PLACEHOLDER_TITLE_PREFIX)
  );
}

export function resolveSideChatDisplayTitle(
  title: string | null | undefined,
  fallbackLabel: string,
): string {
  const trimmed = title?.trim() ?? '';
  if (isSideChatPlaceholderTitle(trimmed)) return fallbackLabel;
  return trimmed;
}

export function projectDraftSessionTitle(
  title: string | null | undefined,
  unnamedLabel: string | null | undefined,
): string {
  if (isDefaultDraftSessionTitle(title) && unnamedLabel) return unnamedLabel;
  return title ?? '';
}

function optimisticFileBaseName(name: string): string {
  return name.split(/[\\/]/).pop() ?? '';
}

export function deriveOptimisticSessionTitle(input: {
  text?: string | null;
  fileNames?: readonly string[] | null;
  imageLabel?: string | null;
  fileLabel?: string | null;
  firstFileIsImage?: boolean;
}): string {
  const fromText = normalizeAutoTitle(input.text ?? '');
  if (fromText) return fromText;
  for (const name of input.fileNames ?? []) {
    const fromFile = normalizeAutoTitle(optimisticFileBaseName(name));
    if (fromFile) return fromFile;
  }
  if (input.firstFileIsImage) return normalizeAutoTitle(input.imageLabel ?? '');
  if ((input.fileNames?.length ?? 0) > 0) return normalizeAutoTitle(input.fileLabel ?? '');
  return '';
}
