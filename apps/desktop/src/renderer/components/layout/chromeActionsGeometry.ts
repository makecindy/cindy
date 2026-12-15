export const CHROME_ACTIONS_GEOMETRY = {
  defaultLeft: 8,
  macTrafficLightLeft: 78,
  clusterWidth: 124,
} as const;

export const CHROME_ACTIONS_MAC_RIGHT_EDGE =
  CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft + CHROME_ACTIONS_GEOMETRY.clusterWidth;

export function chromeActionsHitHoleWidth(panelRightEdge: number): number {
  const overflow = CHROME_ACTIONS_MAC_RIGHT_EDGE - panelRightEdge;
  return Math.min(CHROME_ACTIONS_GEOMETRY.clusterWidth, Math.max(0, overflow));
}
