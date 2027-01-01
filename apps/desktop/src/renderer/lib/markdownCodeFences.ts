const OPEN_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

export function closeUnclosedCodeFences(text: string): string {
  let openFence: { char: '`' | '~'; length: number } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!openFence) {
      const match = OPEN_FENCE_RE.exec(line);
      if (!match) continue;
      const marker = match[1];
      const info = match[2];
      if (marker[0] === '`' && info.includes('`')) continue;
      openFence = { char: marker[0] as '`' | '~', length: marker.length };
      continue;
    }
    const closeMatch = CLOSE_FENCE_RE.exec(line);
    if (
      closeMatch &&
      closeMatch[1][0] === openFence.char &&
      closeMatch[1].length >= openFence.length
    ) {
      openFence = null;
    }
  }
  if (!openFence) return text;
  const closing = openFence.char.repeat(openFence.length);
  return text.endsWith('\n') ? `${text}${closing}` : `${text}\n${closing}`;
}
