export function mentionRefNeedsQuoting(path: string): boolean {
  return /\s/.test(path) || path.includes('"');
}

export function formatMentionRef(path: string, options: { forceQuote?: boolean } = {}): string {
  return options.forceQuote || mentionRefNeedsQuoting(path)
    ? `"${path.replace(/"/g, '\\"')}"`
    : path;
}

export const MENTION_TOKEN_SPLIT = /(@"(?:\\.|[^"\\])*"|@\S+)/;

export function parseMentionToken(token: string): { ref: string; quoted: boolean } {
  if (token.startsWith('@"') && token.endsWith('"') && token.length >= 3) {
    return { ref: token.slice(2, -1).replace(/\\"/g, '"'), quoted: true };
  }
  return { ref: token.slice(1), quoted: false };
}
