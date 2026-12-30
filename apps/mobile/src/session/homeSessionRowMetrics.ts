import type { ReadingLayout } from '@/theme/readingLayout';
import { lineHeight } from '@/theme/tokens';

const HOME_SESSION_ROW_HEIGHT = 70;
const HOME_SESSION_SINGLE_LINE_ROW_HEIGHT = 52;
const HOME_SESSION_ROW_VERTICAL_PADDING = 6;
const MIN_COMPACT_VERTICAL_PADDING = 3;
const HOME_SESSION_ICON_TOP = 15;

export type HomeSessionRowMetrics = {
  height: number;
  singleLineHeight: number;
  verticalPadding: number;
  iconTop: number;
  iconTopShift: number;
};

export function homeSessionRowMetrics(reading: ReadingLayout): HomeSessionRowMetrics {
  const padding = reading.multiplier < 1
    ? Math.max(MIN_COMPACT_VERTICAL_PADDING, reading.scale(HOME_SESSION_ROW_VERTICAL_PADDING))
    : HOME_SESSION_ROW_VERTICAL_PADDING;
  const textHeight = lineHeight.listTitle + lineHeight.bodySmall;
  const title = reading.scale(lineHeight.listTitle);
  const height = reading.fitRow(HOME_SESSION_ROW_HEIGHT, textHeight, padding * 2);
  const titleCenter = (height - padding * 2 - title - reading.scale(lineHeight.bodySmall)) / 2 + padding + title / 2;
  const baseTitleCenter = (HOME_SESSION_ROW_HEIGHT - HOME_SESSION_ROW_VERTICAL_PADDING * 2 - textHeight) / 2
    + HOME_SESSION_ROW_VERTICAL_PADDING + lineHeight.listTitle / 2;
  const iconTopShift = Math.round(titleCenter - baseTitleCenter);
  return {
    height,
    singleLineHeight: reading.fitRow(HOME_SESSION_SINGLE_LINE_ROW_HEIGHT, lineHeight.listTitle, padding * 2),
    verticalPadding: padding,
    iconTop: HOME_SESSION_ICON_TOP + iconTopShift,
    iconTopShift,
  };
}
