export const MENTION_TOKEN_SPLIT = /(@"(?:\\.|[^"\\])*"|@\S+)/;

export function parseMentionToken(token: string): { ref: string; quoted: boolean } {
  if (token.startsWith('@"') && token.endsWith('"') && token.length >= 3) {
    return { ref: token.slice(2, -1).replace(/\\"/g, '"'), quoted: true };
  }
  return { ref: token.slice(1), quoted: false };
}
