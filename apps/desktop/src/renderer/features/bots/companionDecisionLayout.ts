import type { DecisionPanelGrowth } from './companionDecisions';

export const DECISION_PANEL_WIDTH = 380;
export const DECISION_PANEL_MIN_HEIGHT = 320;
export const DECISION_PANEL_MARGIN = 12;
const DECISION_PANEL_GAP = 8;

export interface DecisionPanelPlacement {
  x: number;
  y: number;
  width: number;
  maxHeight: number;
  growth: DecisionPanelGrowth;
}

type Rect = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;

export function decisionPanelPlacement(
  anchor: Rect,
  viewport: { width: number; height: number; top: number },
  prefer: 'beside' | 'above',
): DecisionPanelPlacement {
  const width = Math.min(DECISION_PANEL_WIDTH, viewport.width - DECISION_PANEL_MARGIN * 2);
  const beside = prefer === 'beside'
    && anchor.right + DECISION_PANEL_GAP + width + DECISION_PANEL_MARGIN <= viewport.width;
  const downFrom = beside ? anchor.top : anchor.bottom + DECISION_PANEL_GAP;
  const upFrom = beside ? anchor.bottom : anchor.top - DECISION_PANEL_GAP;
  const below = viewport.height - DECISION_PANEL_MARGIN - downFrom;
  const above = upFrom - viewport.top;
  const wanted = prefer === 'above' ? above : below;
  const preferred: DecisionPanelGrowth = prefer === 'above' ? 'start' : 'end';
  const growth = wanted >= DECISION_PANEL_MIN_HEIGHT ? preferred : above > below ? 'start' : 'end';
  const x = beside
    ? anchor.right + DECISION_PANEL_GAP
    : Math.max(DECISION_PANEL_MARGIN, Math.min(anchor.left, viewport.width - width - DECISION_PANEL_MARGIN));
  return {
    x,
    y: growth === 'end' ? downFrom : upFrom,
    width,
    maxHeight: Math.max(0, growth === 'end' ? below : above),
    growth,
  };
}

export type DecisionCardPositions = ReadonlyMap<string, number>;

export function decisionCardsShifted(before: DecisionCardPositions, after: DecisionCardPositions): boolean {
  return [...after].some(([id, position]) => {
    const previous = before.get(id);
    return previous !== undefined && Math.abs(position - previous) > 1;
  });
}
