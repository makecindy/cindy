import type { FeishuChatMembersPage } from './outbound.js';

// Consume code, existing tags and link destinations before looking for names.
function candidateOffsets(text: string): number[] {
  const tokens = /^(?: {4}|\t)[^\n]*|(`+|~{3,})|<at\b[^>]*>[\s\S]*?(?:<\/at>|$)|(?:[a-z][\w+.-]{0,31}:\/\/|www\.)[^\s<>]+|\]\([^\s)]*\)|(?<![^\s([{（【，。！？、：；>])@(?=[\p{L}\p{N}_])/gimu;
  const offsets: number[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text))) {
    if (match[1]) {
      const delimiter = match[1];
      const prefix = text.slice(Math.max(0, match.index - 4), match.index);
      const fenced = delimiter.length >= 3 && /(?:^|\n) {0,3}$/.test(prefix);
      const closing = fenced ? /^ {0,3}(`+|~+)[ \t]*\r?$/gm : /(`+|~+)/g;
      closing.lastIndex = tokens.lastIndex;
      tokens.lastIndex = text.length;
      let end: RegExpExecArray | null;
      while ((end = closing.exec(text))) {
        const run = end[1];
        if (run === delimiter || (fenced && run[0] === delimiter[0] && run.length >= delimiter.length)) {
          tokens.lastIndex = closing.lastIndex;
          break;
        }
      }
    } else if (match[0] === '@') {
      offsets.push(match.index);
    }
  }
  return offsets;
}

export async function resolveOutboundMentions(
  text: string,
  format: 'text' | 'markdown',
  readPage: (token?: string) => Promise<FeishuChatMembersPage>,
): Promise<string> {
  const offsets = candidateOffsets(text);
  if (!offsets.length) return text;
  const aliases = new Map<string, string | null>();
  const tokens = new Set<string>();
  const ids = new Set<string>();
  let expectedTotal = 0;
  let token: string | undefined;
  try {
    do {
      const page = await readPage(token);
      expectedTotal = Math.max(expectedTotal, page.memberTotal ?? 0);
      for (const { name, memberId } of page.items) {
        ids.add(memberId);
        const parts = /^(.+?)\s*[(（]([^()（）]+)[)）]$/.exec(name);
        for (const part of [name, ...(parts?.slice(1) ?? [])]) {
          const alias = part.trim();
          if (!alias) continue;
          const existing = aliases.get(alias);
          aliases.set(alias, existing === undefined || existing === memberId ? memberId : null);
        }
      }
      token = page.nextPageToken ?? undefined;
      if (token) {
        // Bound API pressure. An incomplete scan must never produce a mention.
        if (tokens.has(token) || tokens.size >= 19) return text;
        tokens.add(token);
      }
    } while (token);
  } catch {
    return text;
  }
  if (expectedTotal > ids.size) return text;
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length);
  let result = '';
  let previous = 0;
  for (const offset of offsets) {
    if (offset < previous) continue;
    const start = offset + 1;
    const name = names.find(n => text.startsWith(n, start) && !/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(text.slice(start + n.length)));
    if (!name) continue;
    const id = aliases.get(name);
    if (!id || !/^ou_[\w-]+$/.test(id)) continue;
    const escaped = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    result += text.slice(previous, offset) + (format === 'text' ? `<at user_id="${id}">${escaped}</at>` : `<at id="${id}"></at>`);
    previous = start + name.length;
  }
  return result + text.slice(previous);
}
