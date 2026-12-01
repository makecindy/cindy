import type { FeishuChatMembersPage } from './outbound.js';

// List and quote prefixes affect both fence boundaries and whether indentation
// means code. Use CommonMark source positions without reserializing the reply.
async function markdownCodeBlocks(text: string) {
  const blocks: Array<{ start: number; end: number }> = [];
  if (!/ {4}|\t|`{3}|~{3}/.test(text)) return blocks;
  const { fromMarkdown } = await import('mdast-util-from-markdown');
  const pending = fromMarkdown(text).children.slice();
  // Visit right-to-left so the next source range is at the end of the stack.
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'code') {
      const { start, end } = node.position!;
      blocks.push({ start: start.offset!, end: end.offset! });
    } else if ('children' in node) {
      for (const child of node.children) pending.push(child);
    }
  }
  return blocks;
}

// Consume code, existing tags and link destinations before looking for names.
async function mentionCandidates(text: string, format: 'text' | 'markdown') {
  const blocks = format === 'markdown' ? await markdownCodeBlocks(text) : [];
  const tokens = /^(?: {4}|\t)|(`+|~{3,})|<at\b[^>]*>[\s\S]*?(?:<\/at>|$)|(?:[a-z][\w+.-]{0,31}:\/\/|www\.)[^\s<>]+|\]\([^\s)]*\)|(?<![^\s([{（【，。！？、：；>])(\*{1,3}|_{1,3})?@(?=[\p{L}\p{N}_])/gimu;
  const candidates: Array<{ start: number; emphasis: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text))) {
    while (blocks.length && blocks[blocks.length - 1].end <= match.index) blocks.pop();
    const block = blocks.at(-1);
    if (block && block.start <= match.index) {
      tokens.lastIndex = block.end;
      continue;
    }
    if (format === 'text' && /^\s/.test(match[0])) {
      const newline = text.indexOf('\n', tokens.lastIndex);
      tokens.lastIndex = newline < 0 ? text.length : newline + 1;
      continue;
    }
    if (match[1]) {
      // Outside code, a backslash escapes one punctuation character. Consume
      // only that character so the rest of a delimiter run can still open code.
      if (format === 'markdown') {
        let before = match.index;
        while (before > 0 && text[before - 1] === '\\') before--;
        if ((match.index - before) % 2 === 1) {
          tokens.lastIndex = match.index + 1;
          continue;
        }
      }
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
    } else if (match[0] === '@' || (format === 'markdown' && match[2])) {
      candidates.push({ start: tokens.lastIndex, emphasis: match[2] ?? '' });
    }
  }
  return candidates;
}

export async function resolveOutboundMentions(
  text: string,
  format: 'text' | 'markdown',
  readPage: (token?: string) => Promise<FeishuChatMembersPage>,
): Promise<string> {
  let candidates;
  try {
    candidates = await mentionCandidates(text, format);
  } catch {
    // Cannot establish protected spans: keep the original message deliverable.
    return text;
  }
  if (!candidates.length) return text;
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
  for (const { start, emphasis } of candidates) {
    const offset = start - 1;
    if (offset < previous) continue;
    const name = names.find(n => {
      if (!text.startsWith(n, start) || !text.startsWith(emphasis, start + n.length)) return false;
      const after = text.slice(start + n.length + emphasis.length);
      return !/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(after);
    });
    if (!name) continue;
    const id = aliases.get(name);
    if (!id || !/^ou_[\w-]+$/.test(id)) continue;
    const escaped = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    result += text.slice(previous, offset) + (format === 'text' ? `<at user_id="${id}">${escaped}</at>` : `<at id="${id}"></at>`);
    previous = start + name.length;
  }
  return result + text.slice(previous);
}
