/** Reference syntax only; native targets still pass through the inline allowlists. */
export type MarkdownReferenceDefinitions = ReadonlyMap<string, string>;

/** Legacy markup guard for non-reference inline features. */
export const HTML_TAG_SPAN_RE =
  /<\/?[A-Za-z][\w.-]*(?::[A-Za-z][\w.-]*)*(?:\s(?:"[^"]*"|'[^']*'|[^<>"'])*)?\/?>/g;

// Reference masking follows the inline tag grammar, not the legacy loose guard.
const REFERENCE_HTML_TAG_RE =
  /(?:<[A-Za-z][A-Za-z0-9-]*(?:(?:[ \t]+|[ \t]*\r?\n[ \t]*)[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*(?:\r?\n[ \t]*)?=[ \t]*(?:\r?\n[ \t]*)?(?:"[^"]*"|'[^']*'|[^ \t\r\n"'=<>\x60]+))?)*[ \t]*(?:\r?\n[ \t]*)?\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*(?:\r?\n[ \t]*)?>)/;

const RAW_MARKUP_OPENER = /<!--|<!\[CDATA\[|<\?|<![A-Za-z]|<(script|pre|style|textarea)(?=[\s>]|$)/;
// An unsupported URI still consumes its complete CommonMark autolink syntax.
const REFERENCE_AUTOLINK_OPENER = /<[A-Za-z][A-Za-z0-9+.-]{1,31}:/;
// Any of the four exact end tags terminates a CommonMark type-1 HTML block.
export const RAW_HTML_BLOCK_END_RE = /<\/(?:script|pre|style|textarea)>/i;

/** Literal markup spans, in source order; code/escaped angles are blanked by the caller. */
export function markdownReferenceLiteralSpans(input: string, inComment: boolean, initialEnd?: RegExp, protectComments = true, rawElementBlockInitialIndent?: number, original = input): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  if (!initialEnd && !inComment && !input.includes('<')) return spans;
  // Scan raw openers and complete tags in source order. A tag consumes its
  // attributes together, so markup-looking text in a value never opens raw data.
  const opening = new RegExp(`${RAW_MARKUP_OPENER.source}|(${REFERENCE_HTML_TAG_RE.source})|(${REFERENCE_AUTOLINK_OPENER.source})`, 'gi');
  if (initialEnd || inComment) {
    const close = (initialEnd ?? /-->/).exec(input);
    const end = close ? close.index + close[0].length : input.length;
    if (initialEnd || protectComments) spans.push([0, end]);
    opening.lastIndex = end;
  }
  let inlineTag: RegExp | undefined;
  let autolinkTail: RegExp | undefined;
  let match: RegExpExecArray | null;
  while ((match = opening.exec(input))) {
    // Raw element names are case-insensitive, but CDATA's marker is exact.
    if (match[0].startsWith('<![') && match[0] !== '<![CDATA[') continue;
    if (match[2]) {
      spans.push([match.index, opening.lastIndex]);
      continue;
    }
    if (match[3]) {
      // The opening < was not escaped or inside code. Backticks inside the
      // URI itself are not code delimiters, so validate its unblanked tail.
      autolinkTail ??= /[^<>\x00-\x20\x7f]*>/y;
      autolinkTail.lastIndex = opening.lastIndex;
      if (autolinkTail.test(original)) {
        spans.push([match.index, autolinkTail.lastIndex]);
        opening.lastIndex = autolinkTail.lastIndex;
      }
      continue;
    }
    const preceding = input.slice(Math.max(0, match.index - 4), match.index);
    const rawBlock = match[1] && rawElementBlockInitialIndent !== undefined
      && (/\n {0,3}$/.test(preceding)
        || (rawElementBlockInitialIndent + match.index <= 3 && /^ *$/.test(preceding)));
    if (match[1] && !rawBlock) {
      // An inline raw-element name is just a complete tag or literal text.
      inlineTag ??= new RegExp(REFERENCE_HTML_TAG_RE.source, 'iy');
      inlineTag.lastIndex = match.index;
      if (inlineTag.test(input)) {
        spans.push([match.index, inlineTag.lastIndex]);
        opening.lastIndex = inlineTag.lastIndex;
      }
      continue;
    }
    const delimiter = match[0] === '<!--' ? /-->/ : match[0] === '<![CDATA[' ? /\]\]>/
      : match[0] === '<?' ? /\?>/ : rawBlock ? RAW_HTML_BLOCK_END_RE : null;
    let end = input.length;
    if (delimiter) {
      const close = delimiter.exec(input.slice(opening.lastIndex));
      if (close) end = opening.lastIndex + close.index + close[0].length;
    } else {
      let quote = '';
      let brackets = 0;
      for (let at = opening.lastIndex; at < input.length; at++) {
        const char = input[at];
        if (quote) { if (char === quote) quote = ''; continue; }
        if (char === '"' || char === "'") quote = char;
        else if (char === '[') brackets++;
        else if (char === ']') brackets = Math.max(0, brackets - 1);
        else if (char === '>' && brackets === 0) { end = at + 1; break; }
      }
    }
    if (protectComments || match[0] !== '<!--') spans.push([match.index, end]);
    opening.lastIndex = end;
  }
  return spans;
}

export function normalizeMarkdownReference(label: string): string {
  return label.replace(/[ \t\r\n]+/g, ' ').replace(/^ | $/g, '').toLowerCase().toUpperCase();
}

/** Match equal-length backtick runs once per inline body, for both link syntaxes. */
export function markdownCodeSpanEnds(input: string): ReadonlyMap<number, number> {
  const codeEnds = new Map<number, number>();
  if (input.includes('`')) {
    const runs: Array<{ start: number; end: number; len: number }> = [];
    const byLen = new Map<number, number[]>();
    let pos = 0;
    while (pos < input.length) {
      const tick = input.indexOf('`', pos);
      if (tick === -1) break;
      let end = tick + 1;
      while (end < input.length && input[end] === '`') end += 1;
      const len = end - tick;
      const idx = runs.length;
      runs.push({ start: tick, end, len });
      let list = byLen.get(len);
      if (!list) {
        list = [];
        byLen.set(len, list);
      }
      list.push(idx);
      pos = end;
    }
    const headByLen = new Map<number, number>();
    let r = 0;
    while (r < runs.length) {
      const run = runs[r];
      const list = byLen.get(run.len)!;
      let head = headByLen.get(run.len) ?? 0;
      while (head < list.length && list[head] <= r) head += 1;
      headByLen.set(run.len, head);
      if (head >= list.length) {
        r += 1;
        continue;
      }
      const closeIdx = list[head];
      headByLen.set(run.len, head + 1);
      codeEnds.set(run.start, runs[closeIdx].end);
      r = closeIdx + 1;
    }
  }
  return codeEnds;
}

function bracket(input: string, start: number, codeSpanEnds?: () => ReadonlyMap<number, number>): { text: string; end: number } | null {
  if (input[start] !== '[') return null;
  let depth = 0;
  for (let at = start + 1; at < input.length && at - start <= 1000; at++) {
    const char = input[at];
    if (char === '\\') { at++; continue; }
    if (char === '`' && codeSpanEnds) {
      const end = codeSpanEnds().get(at);
      if (end !== undefined) { at = end - 1; continue; }
    }
    if (char === '[') {
      if (!codeSpanEnds || ++depth > 32) return null;
    } else if (char === ']') {
      if (depth === 0) return { text: input.slice(start + 1, at), end: at + 1 };
      depth--;
    }
  }
  return null;
}

const DESTINATION_ESCAPE_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/;

function unescapeDestination(value: string): string {
  return value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1')
    .replace(/&(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-f]{1,6});/gi, (entity) => {
      const name = entity.slice(1, -1).toLowerCase();
      const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
      if (!name.startsWith('#')) return named[name] ?? entity;
      const code = name.startsWith('#x') ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code) : '\ufffd';
    });
}

/** Deliberately single-line: multiline targets/titles remain visible source. */
export function readMarkdownReferenceDefinition(line: string): { label: string; url: string } | null {
  const indent = /^ {0,3}(?=\[)/.exec(line)?.[0].length;
  if (indent === undefined) return null;
  const label = bracket(line, indent);
  if (!label || line[label.end] !== ':' || label.text.startsWith('^')) return null;
  const normalizedLabel = normalizeMarkdownReference(label.text);
  if (!normalizedLabel) return null;
  const rest = line.slice(label.end + 1).replace(/^[ \t]+|[ \t]+$/g, '');
  let at = 0;
  let destination = '';
  if (rest[0] === '<') {
    for (at = 1; at < rest.length; at++) {
      if (rest[at] === '\\') { at++; continue; }
      if (rest[at] === '<') return null;
      if (rest[at] === '>') break;
    }
    if (rest[at] !== '>') return null;
    destination = rest.slice(1, at++);
  } else {
    let depth = 0;
    for (; at < rest.length && !/\s/.test(rest[at]); at++) {
      if (rest[at] === '\\' && rest[at + 1] && DESTINATION_ESCAPE_PUNCTUATION.test(rest[at + 1])) { at++; continue; }
      if (rest[at] === '(') depth++;
      if (rest[at] === ')' && --depth < 0) return null;
      if (depth > 32) return null;
    }
    if (!at || depth !== 0) return null;
    destination = rest.slice(0, at);
  }
  // A simple same-line title is ignored by the existing native renderer.
  const tail = rest.slice(at);
  if (tail && !/^[ \t]+(?:"[^"\\]*"|'[^'\\]*'|\([^()\\]*\))?[ \t]*$/.test(tail)) return null;
  if (!destination) return null;
  return { label: normalizedLabel, url: unescapeDestination(destination) };
}

// Protect complete inline links and images even when the target is unsupported.
// Use the renderer's existing bracket pairs, so escaped/code labels are ignored.
export function inlineMarkdownLinkRanges(input: string, labelStarts: ReadonlyMap<number, number>): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const space = /[ \t]/;
  for (let close = input.indexOf(']('); close >= 0; close = input.indexOf('](', close + 2)) {
    const labelStart = labelStarts.get(close);
    if (labelStart === undefined) continue;
    let at = close + 2;
    while (space.test(input[at] ?? '')) at++;
    if (input[at] === '<') {
      for (at++; at < input.length && !/[\n\r<>]/.test(input[at]); at++) {
        if (input[at] === '\\' && DESTINATION_ESCAPE_PUNCTUATION.test(input[at + 1] ?? '')) at++;
      }
      if (input[at] !== '>') continue;
      at++;
    } else {
      let depth = 0;
      for (; at < input.length && !/\s/.test(input[at]); at++) {
        if (input[at] === '\\' && DESTINATION_ESCAPE_PUNCTUATION.test(input[at + 1] ?? '')) { at++; continue; }
        if (input[at] === '(' && ++depth > 32) break;
        if (input[at] === ')' && depth-- === 0) break;
      }
      if (depth > 0) continue;
    }
    if (space.test(input[at] ?? '')) {
      while (space.test(input[at] ?? '')) at++;
      const delimiter = input[at];
      if (delimiter === '"' || delimiter === "'" || delimiter === '(') {
        const end = delimiter === '(' ? ')' : delimiter;
        for (at++; at < input.length && !/[\r\n]/.test(input[at]) && input[at] !== end; at++) {
          if (input[at] === '\\' && DESTINATION_ESCAPE_PUNCTUATION.test(input[at + 1] ?? '')) at++;
          else if (delimiter === '(' && input[at] === '(') break;
        }
        if (input[at] !== end) continue;
        at++;
        while (space.test(input[at] ?? '')) at++;
      }
    }
    if (input[at] !== ')') continue;
    // Only reference starts are tested. An earlier full reference can still
    // end in this label, as in [text][ref](destination).
    ranges.push([labelStart, at + 1]);
    close = at - 1;
  }
  return ranges;
}

export function nextMarkdownReference(
  input: string, from: number, definitions: MarkdownReferenceDefinitions,
  exec: (regex: RegExp) => RegExpExecArray | null,
  codeSpanEnds: () => ReadonlyMap<number, number>,
): { index: number; end: number; image: boolean; text: string; url: string } | null {
  if (!definitions.size) return null;
  const opening = /!?\[/g;
  opening.lastIndex = from;
  let match: RegExpExecArray | null;
  while ((match = exec(opening))) {
    const image = match[0][0] === '!';
    const label = bracket(input, match.index + (image ? 1 : 0), codeSpanEnds);
    if (!label || input[label.end] === '(') continue;
    const explicit = input[label.end] === '[' ? bracket(input, label.end) : null;
    const name = explicit?.text || label.text;
    const url = definitions.get(normalizeMarkdownReference(name));
    if (url === undefined) continue;
    return { index: match.index, end: explicit?.end ?? label.end, image, text: label.text, url };
  }
  return null;
}
