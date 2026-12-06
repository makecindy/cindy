import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';
import { gfmTable } from 'micromark-extension-gfm-table';
import { decodeString } from 'micromark-util-decode-string';
import { cardBacktickDelimiters } from './cards.js';
import type { FeishuChatMembersPage } from './outbound.js';

export const MEMBER_PAGE_SIZE = 100;
const MAX_MEMBER_PAGES = 20;
const mentionPrefix = /^$|[\s\p{Ps}\p{Pi}",，。！？、：;；>|]/u;

// Preserve source offsets: the SDK receives the caller's original Markdown,
// with replacements only at valid mention positions.
function markdownSyntax(text: string, format: 'text' | 'markdown') {
  const plain = format === 'text';
  if (plain ? !/ {4}|\t|`|~{3}|\[/.test(text) : !/ {4}|\t|[&\\`[|*_<>]|~~/.test(text)) return undefined;
  const protectedSpans: Array<{ start: number; end: number }> = [];
  function protect(start: number, end: number) {
    // Right-to-left traversal may visit children of an already protected label.
    if (end <= (protectedSpans.at(-1)?.start ?? text.length)) protectedSpans.push({ start, end });
  }
  const paragraphs: Array<{ start: number; end: number }> = [];
  const textSpans: Array<{ start: number; end: number }> = [];
  const cells: Array<{ start: number; end: number; contentStart?: number }> = [];
  const hiddenMarkdown = new Map<number, number>();
  const syntax = { protectedSpans, paragraphs, cells, textSpans, hiddenMarkdown };
  const table = !plain && text.includes('|');
  const extensions = [cjkFriendlyExtension()];
  const mdastExtensions = [];
  if (table) {
    extensions.push(gfmTable());
    mdastExtensions.push(gfmTableFromMarkdown());
  }
  if (!plain && text.includes('~~')) {
    extensions.push(gfmStrikethrough({ singleTilde: false }));
    mdastExtensions.push(gfmStrikethroughFromMarkdown());
  }
  const pending = fromMarkdown(text, { extensions, mdastExtensions }).children.slice();
  // micromark discards a leading BOM before assigning offsets.
  const bomLength = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const startOf = (node: (typeof pending)[number]) => bomLength + node.position!.start.offset!;
  const endOf = (node: (typeof pending)[number]) => bomLength + node.position!.end.offset!;
  // Visit right-to-left so the next source range is at the end of the stack.
  while (pending.length) {
    const node = pending.pop()!;
    const start = startOf(node);
    const end = endOf(node);
    // Both transports protect the same code and link metadata. Only cards
    // remove formatting delimiters when determining the visible name.
    if (plain && node.type === 'paragraph') paragraphs.push({ start, end });
    if (!plain && node.type === 'text') textSpans.push({ start, end });
    if (!plain && node.type === 'html' && /^<\/?font(?:\s|>)/i.test(node.value)) {
      hiddenMarkdown.set(start, end);
    }
    if (!plain && node.type === 'inlineCode') {
      // The card strips backticks, so addresses can continue across the code
      // boundary. The full code span below still protects names inside it.
      let contentStart = start;
      while (text[contentStart] === '`') contentStart++;
      const contentEnd = end - (contentStart - start);
      textSpans.push({ start: contentStart, end: contentEnd });
      hiddenMarkdown.set(start, contentStart);
      hiddenMarkdown.set(contentEnd, end);
    }
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'definition'
      || node.type === 'image' || node.type === 'imageReference') {
      protect(start, end);
      continue;
    }
    if ('children' in node) {
      const first = node.children[0];
      const last = node.children.at(-1);
      if (node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete') {
        if (!plain && first && last) {
          hiddenMarkdown.set(start, startOf(first));
          hiddenMarkdown.set(endOf(last), end);
        }
      } else if (node.type === 'link' || node.type === 'linkReference') {
        // Keep the visible label eligible, and the whole destination (including
        // balanced parentheses, title or reference identifier) byte-for-byte.
        const labelStart = first ? startOf(first) : end;
        const labelEnd = last ? endOf(last) : start;
        if (!plain) {
          hiddenMarkdown.set(start, labelStart);
          hiddenMarkdown.set(labelEnd, end);
        }
        // A collapsed or shortcut reference uses its visible label as its key.
        // Its children still contribute to the visible text of adjacent addresses.
        const implicit = node.type === 'linkReference' && node.referenceType !== 'full';
        protect(implicit ? start : labelEnd, end);
      } else if (node.type === 'tableCell') {
        const contentStart = first ? startOf(first) : undefined;
        cells.push({ start, end, contentStart });
      }
      for (const child of node.children) pending.push(child);
    }
  }
  return syntax;
}

// Follow adjacent invisible source ranges to the next rendered character.
function skipAdjacentRanges(offset: number, delimiters?: Map<number, number>): number {
  let next = delimiters?.get(offset);
  while (next !== undefined && next > offset) {
    offset = next;
    next = delimiters?.get(offset);
  }
  return offset;
}

// Index balanced targets once, including closed links inside malformed runs.
// Whitespace ends a plain-text destination; escaped punctuation is literal.
function plainDestinationEnds(text: string): Map<number, number> {
  const ends = new Map<number, number>();
  const opens: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/\s/.test(ch)) opens.length = 0;
    else if (ch === '\\' && /[()\\]/.test(text[i + 1] ?? '')) i++;
    else if (ch === '(') opens.push(i);
    else if (ch === ')') {
      const open = opens.pop();
      if (open !== undefined && text[open - 1] === ']') ends.set(open, i + 1);
    }
  }
  return ends;
}

// Index complete comments on both sides of a mailbox, including nested comments.
function mailboxComments(text: string) {
  const stack: number[] = [];
  const after = new Map<number, number>();
  const before = new Map<number, number>();
  if (!text.includes('(') || !text.includes(')')) return { after, before };
  // A fold is CRLF followed by horizontal whitespace. Include padding only
  // around complete comments, so ordinary spaces still delimit mentions.
  let spaceStart = -1;
  let spaceEnd = -1;
  for (const run of text.matchAll(/(?:[ \t]|\r\n(?=[ \t]))+|\\[^\r\n]|[()]/g)) {
    if (run[0] === '(') stack.push(spaceEnd === run.index ? spaceStart : run.index);
    else if (run[0] === ')') {
      const start = stack.pop();
      if (start === undefined) continue;
      const end = run.index + 1;
      const first = before.get(start) ?? start;
      after.set(first, end);
      before.set(end, first);
    } else if (run[0][0] !== '\\') {
      spaceStart = run.index;
      spaceEnd = run.index + run[0].length;
      const first = before.get(spaceStart);
      if (first !== undefined) {
        after.set(first, spaceEnd);
        before.set(spaceEnd, first);
      }
    }
  }
  return { after, before };
}

function mailboxSpans(text: string, domain: RegExp, includeBare: boolean) {
  const spans: Array<{ start: number; end: number }> = [];
  const { after, before } = mailboxComments(text);
  // Group syntax only applies to a complete, semicolon-terminated mailbox list.
  const groupMembers = text.includes(':') && text.includes(';') ? new Map<number, number>() : undefined;
  const wordStarts = new Map<number, number>();
  // Index international atoms once for both the local part and the display name.
  for (const atom of text.matchAll(/[A-Za-z0-9\u0080-\ud7ff\ue000-\u{10ffff}!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9\u0080-\ud7ff\ue000-\u{10ffff}!#$%&'*+/=?^_`{|}~-]+)*/gu)) {
    wordStarts.set(atom.index + atom[0].length, atom.index);
  }
  const foldingSpace = /(?:[ \t]|\r\n(?=[ \t]))*/y;
  function skipMailboxPadding(offset: number): number {
    foldingSpace.lastIndex = skipAdjacentRanges(offset, after);
    foldingSpace.test(text);
    return foldingSpace.lastIndex;
  }
  function precedingSpace(offset: number): number {
    while (text[offset - 1] === ' ' || text[offset - 1] === '\t') {
      offset--;
      if (offset >= 2 && text.startsWith('\r\n', offset - 2)) offset -= 2;
    }
    return offset;
  }
  function beforeMailboxPadding(offset: number): number {
    return before.get(offset) ?? precedingSpace(offset);
  }
  function displayNameStart(open: number): number {
    let cursor = open;
    for (;;) {
      const end = beforeMailboxPadding(cursor);
      const word = wordStarts.get(end);
      if (word !== undefined) cursor = word;
      else if (text[end - 1] === '.') cursor = end - 1;
      else return end;
    }
  }
  function recordLocal(start: number, end: number, quoted: boolean) {
    const at = skipMailboxPadding(end);
    if (text[at] !== '@') return;
    domain.lastIndex = skipMailboxPadding(at + 1);
    const host = domain.exec(text);
    if (!host) return;
    // A dot can connect complete words across comments on either side.
    let first = before.get(start) ?? start;
    for (;;) {
      const dot = beforeMailboxPadding(first) - 1;
      if (text[dot] !== '.') break;
      const previous = wordStarts.get(beforeMailboxPadding(dot));
      if (previous === undefined) break;
      first = before.get(previous) ?? previous;
    }
    const hostEnd = domain.lastIndex;
    let qualified = host[0].includes('.') || host[0].startsWith('[');
    let last = skipAdjacentRanges(hostEnd, after);
    while (!host[0].startsWith('[')) {
      const dot = skipMailboxPadding(last);
      if (text[dot] !== '.') break;
      domain.lastIndex = skipMailboxPadding(dot + 1);
      if (text[domain.lastIndex] === '[' || !domain.test(text)) break;
      qualified = true;
      last = skipAdjacentRanges(domain.lastIndex, after);
    }
    // After whitespace, an unqualified @name is also a standalone recipient.
    if (at > end && /[ \t]/.test(text[at - 1]) && !qualified) return;
    const open = precedingSpace(first) - 1;
    const close = skipMailboxPadding(last);
    if (text[open] === '<' && text[close] === '>') {
      first = displayNameStart(open);
      last = after.get(close + 1) ?? close + 1;
      spans.push({ start: first, end: last });
    } else if (at === end && text.charCodeAt(end - 1) >= 0x80 && mentionPrefix.test(text[end - 1])) {
      // A CJK separator or opening quote before @ also starts a prose mention.
      return;
    } else if (quoted || first < start || after.has(end) || after.has(at + 1) || last > hostEnd) {
      spans.push({ start: first, end: last });
    } else if (includeBare && at === end) {
      // Whitespace alone can separate prose from a dotted member name.
      spans.push({ start: at, end: last });
    }
    groupMembers?.set(skipMailboxPadding(first), last);
    return last;
  }

  // Track the comment enclosing each opening quote, including group comments
  // outside individual mailbox spans.
  let open = -1;
  let commentEnd = 0;
  let openCommentEnd = 0;
  const quotedWord = /"(?:[^"\\\r\n]|\\[^\r\n]|\r\n(?=[ \t]))*"/y;
  for (let i = 0; i < text.length; i++) {
    commentEnd = Math.max(commentEnd, after.get(i) ?? 0);
    const atom = wordStarts.get(i);
    if (atom !== undefined && text[atom] !== '"') {
      const end = recordLocal(atom, i, false);
      if (end !== undefined && open < 0) {
        i = end - 1;
        continue;
      }
    }
    if (text.startsWith('\r\n', i) && (text[i + 2] === ' ' || text[i + 2] === '\t')) i++;
    else if (text[i] === '\r' || text[i] === '\n') {
      open = -1;
    } else if (open >= 0 && text[i] === '\\' && text[i + 1] !== '\r' && text[i + 1] !== '\n') i++;
    else if (text[i] === '"') {
      if (open >= 0) {
        const leftComment = open < openCommentEnd && i >= openCommentEnd;
        // A quote in a completed comment cannot consume the opening quote
        // of the following local part. Parentheses inside a quoted word are literal.
        quotedWord.lastIndex = i;
        const startsLocal = leftComment && quotedWord.test(text)
          && ['@', '.'].includes(text[skipMailboxPadding(quotedWord.lastIndex)]);
        if (!startsLocal) {
          const end = recordLocal(open, i + 1, true);
          if (!leftComment || end !== undefined) {
            wordStarts.set(i + 1, open);
            open = -1;
            if (end !== undefined) i = end - 1;
            continue;
          }
        }
      }
      open = i;
      openCommentEnd = commentEnd;
    }
  }
  if (groupMembers) {
    for (const colon of text.matchAll(/:/g)) {
      let cursor = skipMailboxPadding(colon.index + 1);
      while (groupMembers.has(cursor)) {
        cursor = skipMailboxPadding(groupMembers.get(cursor)!);
        if (text[cursor] !== ',') break;
        cursor = skipMailboxPadding(cursor + 1);
      }
      if (text[cursor] !== ';') continue;
      const start = displayNameStart(colon.index);
      if (skipMailboxPadding(start) < colon.index) {
        spans.push({ start, end: after.get(cursor + 1) ?? cursor + 1 });
      }
    }
  }
  return spans;
}

// A URI protects its whole non-whitespace target, including any apparent names.
function addressSpans(text: string, domain: RegExp) {
  const spans = mailboxSpans(text, domain, true);
  const uri = /(?:(?<![a-z\d+.\-])[a-z][a-z\d+.\-]*:|\/\/(?=[^\s/<>])|www\.)[^\s<>]+/giu;
  for (const match of text.matchAll(uri)) spans.push({ start: match.index, end: match.index + match[0].length });
  return spans;
}

// Match addresses in visible Markdown text and translate their bounds
// back to the original source. An opaque gap ends the run; adjacent emphasis
// and link delimiters can be skipped without joining unrelated blocks.
function renderedAddressSpans(
  text: string, syntax: NonNullable<ReturnType<typeof markdownSyntax>>, escapes: MarkdownEscapes, domain: RegExp,
) {
  let visible = '';
  const offsets: number[] = [];
  let previousEnd = 0;
  const removed = new Map(cardBacktickDelimiters(text));
  // Decode the spelling the card actually receives. An entity or a backslash
  // escape may span a removed delimiter, so retain both source endpoints.
  if (removed.size && /[\\&]/.test(text)) {
    const source: number[] = [];
    let card = '';
    for (let i = 0; i < text.length;) {
      const end = removed.get(i);
      if (end !== undefined) {
        i = end;
      } else {
        source.push(i);
        card += text[i++];
      }
    }
    escapes = markdownEscapes(card, source);
  }
  let consumed = 0;
  for (let index = syntax.textSpans.length - 1; index >= 0; index--) {
    const { start, end } = syntax.textSpans[index];
    if (skipAdjacentRanges(previousEnd, syntax.hiddenMarkdown) !== start) {
      visible += '\n';
      offsets.push(previousEnd);
    }
    for (let i = Math.max(start, consumed); i < end;) {
      const delimiterEnd = removed.get(i);
      if (delimiterEnd !== undefined) {
        i = delimiterEnd;
        continue;
      }
      const escape = escapes.get(i);
      const value = escape?.value ?? text[i];
      visible += value;
      for (let j = 0; j < value.length; j++) offsets.push(i);
      i = escape?.end ?? i + 1;
      consumed = i;
    }
    previousEnd = end;
  }
  return addressSpans(visible, domain).map(({ start, end }) => {
    const last = offsets[end - 1];
    return { start: offsets[start], end: escapes.get(last)?.end ?? last + 1 };
  });
}

// Pair complete mention elements once, including labels that span lines.
function mentionTagEnds(text: string) {
  const ends = new Map<number, number>();
  const opens: number[] = [];
  for (const tag of text.matchAll(/<at\b[^<>]*>|<\/at>/gi)) {
    const end = tag.index + tag[0].length;
    if (tag[0][1] === '/') {
      const open = opens.pop();
      if (open !== undefined) ends.set(open, end);
    } else if (tag[0].endsWith('/>')) ends.set(tag.index, end);
    else opens.push(tag.index);
  }
  return ends;
}

function characterBefore(text: string, offset: number, format: 'text' | 'markdown'): string {
  const previous = text[offset - 1] ?? '';
  if (previous === ';' && format === 'markdown') {
    // A character reference ends in a source semicolon, but the rendered
    // character may still be part of an email address.
    const reference = /&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{0,31});$/i.exec(text.slice(Math.max(0, offset - 34), offset));
    if (reference) return decodeString(reference[0]).slice(-1);
  }
  return previous;
}

// Consume code, existing tags and link destinations before looking for names.
function mentionCandidates(text: string, format: 'text' | 'markdown', escapes?: MarkdownEscapes) {
  const parsed = markdownSyntax(text, format);
  const syntax = format === 'markdown' ? parsed : undefined;
  const blocks = parsed?.protectedSpans ?? [];
  const paragraphs = parsed?.paragraphs ?? [];
  const domain = /(?:\[[^\[\]\\\r\n]+\]|[\p{L}\p{N}-][\p{L}\p{M}\p{N}-]*(?:\.[\p{L}\p{N}-][\p{L}\p{M}\p{N}-]*)*)/uy;
  const addresses = syntax && escapes
    ? renderedAddressSpans(text, syntax, escapes, domain)
    : addressSpans(text, domain);
  // Autolinks hide angle brackets and Markdown can consume mailbox escapes.
  if (syntax && (escapes?.size || (text.includes('<') && text.includes('(')))) {
    for (const span of mailboxSpans(text, domain, false)) addresses.push(span);
  }
  addresses.sort((a, b) => a.start - b.start);
  let addressIndex = 0;
  const cells = syntax?.cells ?? [];
  const textSpans = syntax?.textSpans ?? [];
  const hiddenBefore = new Map<number, number>();
  for (const [start, end] of syntax?.hiddenMarkdown ?? []) {
    if (start < end) hiddenBefore.set(end, start);
  }
  let destinationEnds: Map<number, number> | undefined;
  let tagEnds: Map<number, number> | undefined;
  const lastTagEnd = text.lastIndexOf('>');
  const lineEnd = /[ \t]*\r?\n/y;
  const tokens = /(`{3,}|~{3,})|<at\b|\]\(|@(?=\S)/gimu;
  const candidates: Array<{ start: number; limit: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text))) {
    while (addressIndex < addresses.length && addresses[addressIndex].end <= match.index) addressIndex++;
    const address = addresses[addressIndex];
    if (address && address.start <= match.index) {
      tokens.lastIndex = address.end;
      continue;
    }
    while (cells.length && cells[cells.length - 1].end <= match.index) cells.pop();
    const cell = cells.at(-1);
    while (blocks.length && blocks[blocks.length - 1].end <= match.index) blocks.pop();
    const block = blocks.at(-1);
    if (block && block.start <= match.index) {
      tokens.lastIndex = block.end;
      continue;
    }
    if (match[0].toLowerCase() === '<at') {
      const limit = cell && cell.start <= match.index ? cell.end : text.length;
      tagEnds ??= mentionTagEnds(text);
      const closed = tagEnds.get(match.index);
      if (closed !== undefined && closed <= limit) {
        tokens.lastIndex = closed;
        continue;
      }
      // An unclosed element protects its opening line only.
      if (tokens.lastIndex <= lastTagEnd) {
        let end = tokens.lastIndex;
        while (end < limit && text[end] !== '>') end++;
        if (end < limit) {
          end++;
          while (end < limit && !/[\r\n\u2028\u2029]/.test(text[end])) end++;
        }
        tokens.lastIndex = end;
      }
      continue;
    }
    if (match[0] === '](') {
      if (format === 'text') {
        destinationEnds ??= plainDestinationEnds(text);
        tokens.lastIndex = destinationEnds.get(match.index + 1) ?? tokens.lastIndex;
      }
      continue;
    }
    if (match[1]) {
      // Plain callers also put a fence after prose at the end of a line.
      // Preserve the rest of that paragraph, even if the next fence starts a new block.
      while (paragraphs.length && paragraphs[paragraphs.length - 1].end <= match.index) paragraphs.pop();
      const paragraph = paragraphs.at(-1);
      lineEnd.lastIndex = tokens.lastIndex;
      if (paragraph && paragraph.start <= match.index && lineEnd.test(text)) tokens.lastIndex = paragraph.end;
    } else if (match[0] === '@') {
      const at = match.index;
      while (textSpans.length && textSpans[textSpans.length - 1].end <= at) textSpans.pop();
      const span = textSpans.at(-1);
      let left = at;
      while (hiddenBefore.has(left)) left = hiddenBefore.get(left)!;
      const previous = characterBefore(text, left, format);
      if (text[left - 1] === '|' && cell?.contentStart !== left) continue;
      if (!mentionPrefix.test(previous)) continue;
      // A display name can contain punctuation, but never consume a link,
      // HTML tag or inline code adjacent to the visible @.
      if (syntax && (!span || span.start > at || span.end === at + 1)) continue;
      candidates.push({ start: at + 1, limit: span?.end ?? text.length });
    }
  }
  return { candidates, delimiters: syntax?.hiddenMarkdown };
}

type MarkdownEscapes = Map<number, { value: string; end: number }>;

// CommonMark backslash escapes and character references change display length.
// Index only those source spans; all other offsets advance one UTF-16 unit.
function markdownEscapes(text: string, source?: number[]) {
  const escapes: MarkdownEscapes = new Map();
  if (!/[\\&]/.test(text)) return escapes;
  for (const match of text.matchAll(/\\[!-/:-@[-`{-~]|&(?:#(?:\d{1,7}|x[\da-f]{1,6})|[\da-z]{1,31});/gi)) {
    const value = decodeString(match[0]);
    if (value === match[0]) continue;
    const last = match.index + match[0].length - 1;
    escapes.set(source?.[match.index] ?? match.index, { value, end: (source?.[last] ?? last) + 1 });
  }
  return escapes;
}

interface AliasNode {
  children?: Map<string, AliasNode>;
  alias?: string;
}

// Shared prefixes are traversed once per candidate, including escaped input.
function indexAliases(aliases: Iterable<string>): AliasNode {
  const root: AliasNode = {};
  for (const alias of aliases) {
    let node = root;
    for (let i = 0; i < alias.length; i++) {
      const children = node.children ??= new Map<string, AliasNode>();
      let child = children.get(alias[i]);
      if (!child) {
        child = {};
        children.set(alias[i], child);
      }
      node = child;
    }
    node.alias = alias;
  }
  return root;
}

export async function resolveOutboundMentions(
  text: string,
  format: 'text' | 'markdown',
  readPage: (token?: string) => Promise<FeishuChatMembersPage>,
): Promise<string> {
  let scan;
  let escapes: MarkdownEscapes | undefined;
  try {
    if (format === 'markdown') escapes = markdownEscapes(text);
    scan = mentionCandidates(text, format, escapes);
  } catch {
    // Cannot establish protected spans: keep the original message deliverable.
    return text;
  }
  const { candidates, delimiters } = scan;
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
      // Even a full response on every remaining page could not prove uniqueness.
      const pagesRemaining = MAX_MEMBER_PAGES - tokens.size - 1;
      if (expectedTotal > ids.size + pagesRemaining * MEMBER_PAGE_SIZE) return text;
      token = page.nextPageToken ?? undefined;
      if (token) {
        // Bound API pressure. An incomplete scan must never produce a mention.
        if (tokens.has(token) || pagesRemaining === 0) return text;
        tokens.add(token);
      }
    } while (token);
  } catch {
    return text;
  }
  if (expectedTotal > ids.size) return text;
  const root = indexAliases(aliases.keys());
  let result = '';
  let previous = 0;
  for (const { start, limit } of candidates) {
    const offset = start - 1;
    if (offset < previous) continue;
    let name: string | undefined;
    let sourceEnd = start;
    // Compare longer names across inline formatting before considering a shorter
    // recipient. A match spanning text nodes is left untouched to keep markup.
    const continuation = delimiters?.has(limit) ? delimiters : undefined;
    let node: AliasNode | undefined = root;
    let end = start;
    const scanLimit = continuation ? text.length : limit;
    while (node?.children) {
      end = skipAdjacentRanges(end, continuation);
      if (end >= scanLimit) break;
      const escape = escapes?.get(end);
      const value = escape?.value ?? text[end];
      for (let i = 0; node && i < value.length; i++) node = node.children?.get(value[i]);
      end = escape?.end ?? end + 1;
      if (!node?.alias || end > scanLimit) continue;
      name = node.alias;
      sourceEnd = end;
    }
    if (!name) continue;
    // Check the longest alias once. A continued name cannot fall back to a shorter recipient.
    const after = skipAdjacentRanges(sourceEnd, delimiters);
    const next = escapes?.get(after);
    const first = next?.value ?? text.slice(after, after + 1);
    const second = skipAdjacentRanges(next?.end ?? after + 1, delimiters);
    const suffix = first + (escapes?.get(second)?.value ?? text.slice(second, second + 2));
    const continued = (format === 'markdown' && text[after] === '`')
      || /^(?:[\p{L}\p{M}\p{N}\p{Emoji_Modifier}_\u200d-]|\.[\p{L}\p{N}])/u.test(suffix);
    const id = aliases.get(name);
    if (sourceEnd <= limit && !continued && id && /^ou_[\w-]+$/.test(id)) {
      const escaped = name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      result += text.slice(previous, offset) + (format === 'text' ? `<at user_id="${id}">${escaped}</at>` : `<at id="${id}"></at>`);
    } else {
      // The complete match stays literal, including any nested candidates.
      result += text.slice(previous, sourceEnd);
    }
    previous = sourceEnd;
  }
  return result + text.slice(previous);
}
