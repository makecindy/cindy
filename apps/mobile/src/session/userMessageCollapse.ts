import type { NormalizedRemoteMessage } from '@/session/messageNormalize';

export function canFoldPluginDirective(message: NormalizedRemoteMessage, companion = false): boolean {
  return message.kind === 'user' && message.align === 'user'
    && !companion && !message.hookSource && !message.systemCardType && message.draftBody === undefined;
}

export const LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD = 14;

export const AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD = 4;

export const LONG_USER_MESSAGE_COLLAPSED_LINES = 10;

export const AUTOMATION_USER_MESSAGE_COLLAPSED_LINES = 3;

const HALF_WIDTH_UNITS_PER_VISUAL_LINE = 34;

export const MIN_HALF_WIDTH_UNITS_PER_VISUAL_LINE = 24;

const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g;

const LINE_BREAK_RE = /\r\n|\r|\n/;

function estimateVisualLineCount(
  line: string,
  halfWidthUnitsPerLine: number = HALF_WIDTH_UNITS_PER_VISUAL_LINE,
): number {
  if (!line) return 1;
  const wideCount = line.match(WIDE_CHAR_RE)?.length ?? 0;
  const units = line.length + wideCount;
  return Math.max(1, Math.ceil(units / halfWidthUnitsPerLine));
}

export function estimateTextVisualLineCount(
  content: string,
  halfWidthUnitsPerLine: number = HALF_WIDTH_UNITS_PER_VISUAL_LINE,
): number {
  if (!content) return 0;
  return content
    .split(LINE_BREAK_RE)
    .reduce((total, line) => total + estimateVisualLineCount(line, halfWidthUnitsPerLine), 0);
}

export function truncateTextToVisualLines(
  content: string,
  maxLines: number,
  halfWidthUnitsPerLine: number = HALF_WIDTH_UNITS_PER_VISUAL_LINE,
): string {
  if (maxLines <= 0 || !content) return '';
  let visualLine = 1;
  let lineUnits = 0;
  let truncated = false;
  let result = '';
  for (const character of content) {
    if (character === '\n') {
      if (visualLine >= maxLines) {
        truncated = true;
        break;
      }
      result += character;
      visualLine += 1;
      lineUnits = 0;
      continue;
    }
    WIDE_CHAR_RE.lastIndex = 0;
    const units = WIDE_CHAR_RE.test(character) ? 2 : 1;
    WIDE_CHAR_RE.lastIndex = 0;
    if (lineUnits > 0 && lineUnits + units > halfWidthUnitsPerLine) {
      if (visualLine >= maxLines) {
        truncated = true;
        break;
      }
      visualLine += 1;
      lineUnits = 0;
    }
    result += character;
    lineUnits += units;
  }
  return truncated ? result.trimEnd() : result;
}

export function shouldAutoCollapseUserMessageContent(
  content: string,
  threshold: number = LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;

  let visualLines = 0;
  for (const line of trimmed.split(LINE_BREAK_RE)) {
    visualLines += estimateVisualLineCount(line);
    if (visualLines > threshold) return true;
  }
  return false;
}

export function mayExceedVisualLineThreshold(
  content: string,
  threshold: number = LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD,
): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;

  const logicalLines = trimmed.split(LINE_BREAK_RE).length;
  return (
    logicalLines + (trimmed.length * 2) / MIN_HALF_WIDTH_UNITS_PER_VISUAL_LINE >
    threshold
  );
}

export function resolveUserMessageCollapse(
  content: string,
  measuredLines: number | null,
  threshold: number,
): boolean {
  if (measuredLines !== null) return measuredLines > threshold;
  return shouldAutoCollapseUserMessageContent(content, threshold);
}
