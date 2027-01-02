import { parse, postprocess, preprocess } from 'micromark';

export interface MarkdownFenceInfo {
  lang: string;
  indent: string;
  closeLineIndex: number | null;
}

export interface MarkdownFenceMap {
  readonly openByLine: ReadonlyMap<number, MarkdownFenceInfo>;
}

const BACKTICK_FENCE_OPEN_RE = /^([ \t]*)```([^`\r\n]*)\r?\n?$/;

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
          openByLine.set(active.openLine, {
            indent: match[1] ?? '',
            lang: match[2] ?? '',
            closeLineIndex: active.closeLine,
          });
        }
      }
      active = null;
    }
  }

  return { openByLine };
}
