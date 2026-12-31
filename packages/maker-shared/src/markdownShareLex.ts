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

export interface LexedMarkdownStructure {
  chunks: LexedMarkdownChunk[];
  defs: LexedMarkdownRefDef[];
  openFence: LexedMarkdownOpenFence | null;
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

type ContainerFrame =
  | { kind: "blockquote" }
  | { kind: "list"; indent: string };

function consumeListPrefix(rest: string, indentCols: number): string | null {
  let col = 0;
  let i = 0;
  while (i < rest.length && col < indentCols) {
    const ch = rest[i];
    if (ch === " ") {
      col += 1;
      i += 1;
    } else if (ch === "\t") {
      const nextCol = col + (4 - (col % 4));
      i += 1;
      if (nextCol > indentCols) {
        return " ".repeat(nextCol - indentCols) + rest.slice(i);
      }
      col = nextCol;
    } else {
      break;
    }
  }
  if (col >= indentCols) {
    return rest.slice(i);
  }
  const markerMatch = rest.match(/^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/);
  if (markerMatch) {
    return rest.slice(markerMatch[0].length);
  }
  return null;
}

function resolveFenceContainerPrefix(
  sourceLine: string,
  frames: readonly ContainerFrame[],
): string {
  let rest = sourceLine;
  let prefix = "";
  for (const frame of frames) {
    if (frame.kind === "blockquote") {
      const match = rest.match(/^ {0,3}>([ \t]?)/);
      if (!match) break;
      const after = rest.slice(match[0].length);
      if (match[1] === "\t") {
        const gtCol = match[0].length - 1;
        const tabCols = 4 - (gtCol % 4);
        rest = " ".repeat(Math.max(0, tabCols - 1)) + after;
      } else {
        rest = after;
      }
      prefix += "> ";
    } else {
      const next = consumeListPrefix(rest, frame.indent.length);
      if (next === null) break;
      rest = next;
      prefix += frame.indent;
    }
  }
  return prefix;
}

export function lexMarkdownStructure(normalized: string): LexedMarkdownStructure {
  const lines = normalized.split("\n");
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
  const defs: LexedMarkdownRefDef[] = [];
  let lastFenced: { raw: string; rawEndLine: number; prefix: string } | null = null;

  const walkBlockTokens = (
    list: readonly Token[],
    startLine: number,
    frames: readonly ContainerFrame[],
  ): void => {
    let line = startLine;
    for (let i = 0; i < list.length; i += 1) {
      const token = list[i];
      const raw = token.raw ?? "";
      const nl = countNewlines(raw);
      const endLine = line + countNewlines(raw.replace(/\n+$/, ""));

      if (token.type === "code") {
        const codeToken = token as Tokens.Code;
        if (codeToken.codeBlockStyle !== "indented") {
          for (let lineIdx = line; lineIdx <= endLine && lineIdx < lines.length; lineIdx += 1) {
            fencedLines.add(lineIdx);
          }
          lastFenced = {
            raw,
            rawEndLine: line + nl,
            prefix: resolveFenceContainerPrefix(lines[line] ?? "", frames),
          };
        }
      } else if (token.type === "def") {
        const defToken = token as Tokens.Def;
        const realTag = defRealTags.get(defToken) ?? defToken.tag;
        const key = normalizeMarkdownRefLabel(realTag);
        if (key && !key.startsWith("^")) {
          defs.push({
            startLine: line,
            endLine: Math.min(endLine, lines.length - 1),
            key,
            href: defToken.href,
            raw,
          });
        }
      } else if (token.type === "blockquote") {
        const blockquoteToken = token as Tokens.Blockquote;
        if (blockquoteToken.tokens?.length) {
          walkBlockTokens(blockquoteToken.tokens, line, [...frames, { kind: "blockquote" }]);
        }
      } else if (token.type === "list") {
        const listToken = token as Tokens.List;
        let itemLine = line;
        for (let itemIdx = 0; itemIdx < listToken.items.length; itemIdx += 1) {
          const item = listToken.items[itemIdx];
          const itemRaw = item.raw ?? "";
          if (item.tokens?.length) {
            const indentPrefix = listItemIndentPrefix(itemRaw);
            walkBlockTokens(item.tokens, itemLine, [
              ...frames,
              { kind: "list", indent: indentPrefix },
            ]);
          }
          const nextItemRaw =
            itemIdx + 1 < listToken.items.length ? (listToken.items[itemIdx + 1].raw ?? "") : "";
          const itemMissingNewline =
            itemIdx + 1 < listToken.items.length
            && itemRaw.length > 0
            && !itemRaw.endsWith("\n")
            && !nextItemRaw.startsWith("\n");
          itemLine += countNewlines(itemRaw) + (itemMissingNewline ? 1 : 0);
        }
      }

      const nextRaw = i + 1 < list.length ? (list[i + 1].raw ?? "") : "";
      const missingSeparatorNewline =
        i + 1 < list.length
        && raw.length > 0
        && !raw.endsWith("\n")
        && !nextRaw.startsWith("\n");
      line += nl + (missingSeparatorNewline ? 1 : 0);
    }
  };

  walkBlockTokens(tokens, 0, []);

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

  return { chunks, defs, openFence };
}
