import { parse, postprocess, preprocess } from 'micromark';

export interface MarkdownFenceInfo {
  lang: string;
  indent: string;
  closeLineIndex: number | null;
  implicitEndLineIndex: number | null;
}

export interface MarkdownFenceMap {
  readonly openByLine: ReadonlyMap<number, MarkdownFenceInfo>;
}

export interface FenceState {
  inFence: boolean;
  fenceLang: string;
  fenceIndent: string;
  fenceCloseLineIndex: number | null;
  fenceImplicitEndLineIndex: number | null;
  closedExplicitly: boolean;
  closedImplicitly: boolean;
}

export const INITIAL_FENCE_STATE: FenceState = {
  inFence: false,
  fenceLang: '',
  fenceIndent: '',
  fenceCloseLineIndex: null,
  fenceImplicitEndLineIndex: null,
  closedExplicitly: false,
  closedImplicitly: false,
};

const BACKTICK_FENCE_OPEN_RE = /^([ \t]*)```([^`\r\n]*)\r?\n?$/;
const BACKTICK_FENCE_CLOSE_RE = /^([ \t]*)```[ \t]*\r?\n?$/;
const UNINDENTED_FENCE_LINE_RE = /^```[^`\n]*\n?$/;

function indentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) {
    width += ch === '\t' ? 4 - (width % 4) : 1;
  }
  return width;
}

export function buildMarkdownFenceMap(
  text: string,
  tokens: readonly string[],
): MarkdownFenceMap {
  const openByLine = new Map<number, MarkdownFenceInfo>();
  if (!text.includes('```')) {
    return { openByLine };
  }

  const lineStarts: number[] = new Array(tokens.length);
  let cursor = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    lineStarts[i] = cursor;
    cursor += tokens[i]!.length;
  }

  const lineIndexAt = (offset: number): number => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const start = lineStarts[mid]!;
      const end = mid + 1 < lineStarts.length ? lineStarts[mid + 1]! : cursor;
      if (offset < start) {
        high = mid - 1;
      } else if (offset >= end) {
        low = mid + 1;
      } else {
        return mid;
      }
    }
    return Math.max(0, Math.min(lineStarts.length - 1, low));
  };

  const events = postprocess(parse().document().write(preprocess()(text, undefined, true)));
  let active: { openLine: number; closeLine: number | null; fencesSeen: number; isBacktick: boolean } | null =
    null;

  for (const [kind, token, context] of events) {
    if (kind === 'enter' && token.type === 'codeFenced') {
      active = {
        openLine: lineIndexAt(token.start.offset),
        closeLine: null,
        fencesSeen: 0,
        isBacktick: false,
      };
    } else if (active && kind === 'enter' && token.type === 'codeFencedFence') {
      active.fencesSeen += 1;
      if (active.fencesSeen === 2) {
        active.closeLine = lineIndexAt(token.start.offset);
      }
    } else if (active && active.fencesSeen === 1 && kind === 'exit' && token.type === 'codeFencedFenceSequence') {
      const seq = context.sliceSerialize(token);
      active.isBacktick = seq === '```';
    } else if (active && kind === 'exit' && token.type === 'codeFenced') {
      if (active.isBacktick) {
        const line = tokens[active.openLine];
        const match = line?.match(BACKTICK_FENCE_OPEN_RE);
        if (match) {
          const endOffset = Math.max(token.start.offset, token.end.offset - 1);
          const implicitEndLineIndex =
            active.closeLine === null && token.end.offset < text.length
              ? lineIndexAt(endOffset)
              : null;
          openByLine.set(active.openLine, {
            indent: match[1] ?? '',
            lang: match[2] ?? '',
            closeLineIndex: active.closeLine,
            implicitEndLineIndex,
          });
        }
      }
      active = null;
    }
  }

  for (const [openLine, info] of openByLine) {
    if (info.closeLineIndex !== null || info.implicitEndLineIndex === null) continue;
    let nextLine = info.implicitEndLineIndex + 1;
    while (nextLine < tokens.length && /^[ \t]*\r?\n?$/.test(tokens[nextLine]!)) {
      nextLine += 1;
    }
    if (nextLine >= tokens.length) continue;
    const closing = tokens[nextLine]!.match(BACKTICK_FENCE_CLOSE_RE);
    if (!closing) continue;
    if (indentWidth(closing[1] ?? '') > Math.max(3, indentWidth(info.indent))) continue;
    const nextBlock = openByLine.get(nextLine);
    if (nextBlock && nextBlock.closeLineIndex !== null) continue;
    openByLine.set(openLine, {
      ...info,
      closeLineIndex: nextLine,
      implicitEndLineIndex: null,
    });
    if (nextBlock) {
      openByLine.delete(nextLine);
    }
  }

  return { openByLine };
}

export function stateAfterFenceToken(
  token: string,
  startLineIndex: number,
  endLineIndex: number,
  state: FenceState,
  fenceMap: MarkdownFenceMap,
): FenceState {
  if (state.inFence) {
    if (startLineIndex >= 0) {
      const closesUnindented =
        state.fenceIndent.length === 0 && UNINDENTED_FENCE_LINE_RE.test(token);
      const closesExplicit =
        state.fenceCloseLineIndex !== null && startLineIndex === state.fenceCloseLineIndex;
      const closingFallback =
        state.fenceCloseLineIndex === null && state.fenceImplicitEndLineIndex === null
          ? token.match(BACKTICK_FENCE_CLOSE_RE)
          : null;
      const closesFallback =
        closingFallback !== null &&
        indentWidth(closingFallback[1] ?? '') <= Math.max(3, indentWidth(state.fenceIndent));
      if (closesUnindented || closesExplicit || closesFallback) {
        return { ...INITIAL_FENCE_STATE, closedExplicitly: true };
      }
    }
    if (
      endLineIndex >= 0 &&
      state.fenceImplicitEndLineIndex !== null &&
      endLineIndex >= state.fenceImplicitEndLineIndex
    ) {
      return { ...INITIAL_FENCE_STATE, closedImplicitly: true };
    }
    return { ...state, closedExplicitly: false, closedImplicitly: false };
  }

  if (startLineIndex >= 0) {
    const parsed = fenceMap.openByLine.get(startLineIndex);
    if (parsed) {
      if (
        parsed.closeLineIndex === null &&
        parsed.implicitEndLineIndex !== null &&
        endLineIndex >= 0 &&
        endLineIndex >= parsed.implicitEndLineIndex
      ) {
        return { ...INITIAL_FENCE_STATE };
      }
      return {
        inFence: true,
        fenceLang: parsed.lang,
        fenceIndent: parsed.indent,
        fenceCloseLineIndex: parsed.closeLineIndex,
        fenceImplicitEndLineIndex: parsed.implicitEndLineIndex,
        closedExplicitly: false,
        closedImplicitly: false,
      };
    }
    const fallback = token.match(BACKTICK_FENCE_OPEN_RE);
    if (fallback) {
      return {
        inFence: true,
        fenceLang: fallback[2] ?? '',
        fenceIndent: fallback[1] ?? '',
        fenceCloseLineIndex: null,
        fenceImplicitEndLineIndex: null,
        closedExplicitly: false,
        closedImplicitly: false,
      };
    }
  }

  return { ...state, closedExplicitly: false, closedImplicitly: false };
}

export function normalizeFenceIndent(indent: string): string {
  return /^ {0,3}$/.test(indent) ? indent : '';
}

export function normalizeClosingFence(token: string, renderedIndent: string): string {
  const indent = /^([ \t]*)/.exec(token)?.[1] ?? '';
  if (indent.length <= renderedIndent.length) return token;
  return `${renderedIndent}${token.slice(indent.length)}`;
}
