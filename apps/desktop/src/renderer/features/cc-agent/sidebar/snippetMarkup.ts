export interface SnippetPart {
  text: string;
  marked: boolean;
}

export interface ParseSnippetMarkupOptions {
  protocol?: boolean;
}

export function parseSnippetMarkup(
  snippet: string | null | undefined,
  options?: ParseSnippetMarkupOptions,
): SnippetPart[] | null {
  if (snippet == null || snippet === '') return null;
  if (!options?.protocol) return [{ text: snippet, marked: false }];
  const parts = snippet.split(/(<\/?mark>)/g);
  const out: SnippetPart[] = [];
  let marked = false;
  for (const part of parts) {
    if (!part) continue;
    if (part === '<mark>') {
      marked = true;
      continue;
    }
    if (part === '</mark>') {
      marked = false;
      continue;
    }
    out.push({ text: unescapeSnippetText(part), marked });
  }
  return out.length > 0 ? out : [{ text: snippet, marked: false }];
}

export function unescapeSnippetText(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}
