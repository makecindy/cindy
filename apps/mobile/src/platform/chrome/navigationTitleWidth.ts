import { navigationChrome, spacing } from '@/theme/tokens';

export function navigationTitleMaxWidth(windowWidth: number, { barItems = 3, max = 260 }: { barItems?: number; max?: number } = {}): number {
  return Math.max(0, Math.min(max, windowWidth - barItems * navigationChrome.target - 4 * spacing.lg));
}

export function sessionNavigationTitleMaxWidth({ barWidth, additionalListButton, detailsOnly, statusRowReserve = 0 }: {
  barWidth: number;
  additionalListButton: boolean;
  detailsOnly: boolean;
  statusRowReserve?: number;
}): number {
  const items = (additionalListButton ? 2 : 1) + (detailsOnly ? 1 : 3);
  return Math.max(0, Math.min(240,
    barWidth - Math.max(0, statusRowReserve) - (spacing.lg + spacing.xs) * 2
      - navigationChrome.target * items - (additionalListButton ? spacing.sm : 0) - spacing.sm * 2));
}
