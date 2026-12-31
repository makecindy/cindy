import { Lexer, Tokenizer, type Token, type Tokens } from "marked";

export interface LexedMarkdownRefDef {
  startLine: number;
  endLine: number;
  key: string;
  href: string;
  raw: string;
}

export interface LexedMarkdownChunk {
  kind: "fence" | "text";
  startLine: number;
  lines: string[];
}

export interface LexedMarkdownOpenFence {
  closingLine: string;
}

export interface LexedMarkdownOpenHtmlBlock {
  closingLine: string;
}

export interface LexedMarkdownStructure {
  chunks: LexedMarkdownChunk[];
  defs: LexedMarkdownRefDef[];
  openFence: LexedMarkdownOpenFence | null;
  openHtmlBlock: LexedMarkdownOpenHtmlBlock | null;
  blockStartLines: ReadonlySet<number>;
}

export function normalizeMarkdownRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function measureColumns(text: string): number {
  let col = 0;
  for (let i = 0; i < text.length; i += 1) {
    col += text[i] === "\t" ? 4 - (col % 4) : 1;
  }
  return col;
}

function listItemIndentPrefix(itemRaw: string): string {
  const firstLine = itemRaw.split("\n", 1)[0] ?? "";
  const match = firstLine.match(/^( {0,3})([-+*]|\d{1,9}[.)])([ \t]*)(.*)$/);
  if (!match) return "  ";
  const leadCols = match[1].length;
  const markerCols = match[2].length;
  if (!match[4]) return " ".repeat(leadCols + markerCols + 1);
  const postCols = measureColumns(match[3]);
  const consumeCols = postCols >= 5 ? 1 : Math.max(1, postCols);
  return " ".repeat(leadCols + markerCols + consumeCols);
}

const HTML_BLOCK_OPENERS: ReadonlyArray<readonly [RegExp, RegExp, string]> = [
  [/^ {0,3}<!--/, /-->/, "-->"],
  [/^ {0,3}<\?/, /\?>/, "?>"],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/, "]]>"],
  [/^ {0,3}<![A-Za-z]/, />/, ">"],
];

function detectOpenHtmlBlock(
  chunks: readonly LexedMarkdownChunk[],
): LexedMarkdownOpenHtmlBlock | null {
  let open: { closeRe: RegExp; closingLine: string } | null = null;
  for (const chunk of chunks) {
    if (chunk.kind !== "text" && !open) continue;
    for (const line of chunk.lines) {
      if (!open) {
        const hit = HTML_BLOCK_OPENERS.find(([openRe]) => openRe.test(line));
        if (hit) {
          open = { closeRe: hit[1], closingLine: hit[2] };
        } else {
          const type1Match = /^ {0,3}<(script|pre|style|textarea)(?:[ \t>]|$)/i.exec(line);
          if (type1Match) {
            open = {
              closeRe: /<\/(?:script|pre|style|textarea)>/i,
              closingLine: `</${type1Match[1].toLowerCase()}>`,
            };
          }
        }
        if (!open) continue;
      }
      if (open.closeRe.test(line)) {
        open = null;
      }
    }
  }
  return open ? { closingLine: open.closingLine } : null;
}

export function lexMarkdownStructure(input: string): LexedMarkdownStructure {
  const appended = !input.endsWith("\n");
  const normalized = appended ? `${input}\n` : input;
  const lines = normalized.split("\n");
  const realLineCount = appended ? lines.length - 1 : lines.length;
  const defRealTags = new WeakMap<object, string>();
  let defSeq = 0;
  const tokenizer = new Tokenizer();
  const baseDef = tokenizer.def.bind(tokenizer);
  tokenizer.def = (src: string) => {
    const token = baseDef(src);
    if (!token) return token;
    defRealTags.set(token, token.tag);
    defSeq += 1;
    token.tag = `${token.tag}\0${defSeq}`;
    return token;
  };
  const tokens = new Lexer({ tokenizer }).lex(normalized);
  const fencedLines = new Set<number>();
  const blockStartLines = new Set<number>();
  const defs: LexedMarkdownRefDef[] = [];
  let lastFenced: { raw: string; rawEndLine: number; prefix: string } | null = null;

  const walkBlockTokens = (
    list: readonly Token[],
    startLine: number,
    containerPrefix: string,
  ): void => {
    let line = startLine;
    for (const token of list) {
      const raw = token.raw ?? "";
      const nl = countNewlines(raw);
      const endLine = line + countNewlines(raw.replace(/\n+$/, ""));

      if (token.type !== "space" && line < realLineCount) {
        blockStartLines.add(line);
      }
      if (token.type === "html" || token.type === "table") {
        for (let lineIdx = line; lineIdx <= endLine && lineIdx < realLineCount; lineIdx += 1) {
          blockStartLines.add(lineIdx);
        }
      }

      if (token.type === "code") {
        const codeToken = token as Tokens.Code;
        if (codeToken.codeBlockStyle !== "indented") {
          for (let lineIdx = line; lineIdx <= endLine && lineIdx < lines.length; lineIdx += 1) {
            fencedLines.add(lineIdx);
          }
          lastFenced = { raw, rawEndLine: line + nl, prefix: containerPrefix };
        }
      } else if (token.type === "def") {
        const defToken = token as Tokens.Def;
        const realTag = defRealTags.get(defToken) ?? defToken.tag;
        const key = normalizeMarkdownRefLabel(realTag);
        if (key && !key.startsWith("^")) {
          defs.push({
            startLine: line,
            endLine: Math.min(endLine, realLineCount - 1),
            key,
            href: defToken.href,
            raw,
          });
        }
      } else if (token.type === "blockquote") {
        const blockquoteToken = token as Tokens.Blockquote;
        if (blockquoteToken.tokens?.length) {
          walkBlockTokens(blockquoteToken.tokens, line, `${containerPrefix}> `);
        }
      } else if (token.type === "list") {
        const listToken = token as Tokens.List;
        let itemLine = line;
        for (const item of listToken.items) {
          const itemRaw = item.raw ?? "";
          if (itemLine < realLineCount) {
            blockStartLines.add(itemLine);
          }
          if (item.tokens?.length) {
            const indentPrefix = listItemIndentPrefix(itemRaw);
            walkBlockTokens(item.tokens, itemLine, `${containerPrefix}${indentPrefix}`);
          }
          itemLine += countNewlines(itemRaw);
        }
      }

      line += nl;
    }
  };

  walkBlockTokens(tokens, 0, "");

  const chunks: LexedMarkdownChunk[] = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const kind: "fence" | "text" = fencedLines.has(lineIdx) ? "fence" : "text";
    const lastChunk = chunks[chunks.length - 1];
    if (!lastChunk || lastChunk.kind !== kind) {
      chunks.push({ kind, startLine: lineIdx, lines: [lines[lineIdx]] });
    } else {
      lastChunk.lines.push(lines[lineIdx]);
    }
  }

  let openFence: LexedMarkdownOpenFence | null = null;
  if (lastFenced !== null) {
    const candidate: { raw: string; rawEndLine: number; prefix: string } = lastFenced;
    if (candidate.rawEndLine === lines.length - 1) {
      const openLine = candidate.raw.split("\n", 1)[0] ?? "";
      const openMatch = openLine.match(/^ {0,3}(`{3,}|~{3,})/);
      if (openMatch) {
        const fenceChar = openMatch[1][0];
        const fenceLen = openMatch[1].length;
        const rawLines = candidate.raw.replace(/\n+$/, "").split("\n");
        let isClosed = false;
        if (rawLines.length > 1) {
          const closeLine = rawLines[rawLines.length - 1] ?? "";
          const closeMatch = closeLine.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
          if (
            closeMatch
            && closeMatch[1][0] === fenceChar
            && closeMatch[1].length >= fenceLen
          ) {
            isClosed = true;
          }
        }
        if (!isClosed) {
          openFence = {
            closingLine: `${candidate.prefix}${fenceChar.repeat(fenceLen)}`,
          };
        }
      }
    }
  }

  if (appended) {
    const last = chunks[chunks.length - 1];
    if (last) {
      last.lines.pop();
      if (last.lines.length === 0) chunks.pop();
    }
  }

  const openHtmlBlock = detectOpenHtmlBlock(chunks);

  return { chunks, defs, openFence, openHtmlBlock, blockStartLines };
}
