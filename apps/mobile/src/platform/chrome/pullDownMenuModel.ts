import type { NativePullDownAction } from "@/platform/chrome/NativePullDownMenu";

export type PullDownMenuSection = {
  key: string;
  title?: string;
  rows: NativePullDownAction[];
};

export function buildPullDownMenuSections(
  actions: readonly NativePullDownAction[],
): PullDownMenuSection[] {
  const sections: PullDownMenuSection[] = [];
  let loose: NativePullDownAction[] = [];
  const flushLoose = () => {
    if (!loose.length) return;
    sections.push({ key: `loose:${loose[0].id}`, rows: loose });
    loose = [];
  };
  for (const action of actions) {
    if (action.displayInline && action.subactions?.length) {
      flushLoose();
      sections.push({
        key: `group:${action.id}`,
        title: action.title.trim() || undefined,
        rows: action.subactions.flatMap((item) =>
          item.displayInline && item.subactions?.length
            ? item.subactions
            : [item],
        ),
      });
      continue;
    }
    loose.push(action);
  }
  flushLoose();
  return sections;
}

export function resolvePullDownSubmenu(
  actions: readonly NativePullDownAction[],
  path: readonly string[],
): NativePullDownAction | null {
  let level: readonly NativePullDownAction[] = actions;
  let found: NativePullDownAction | null = null;
  for (const id of path) {
    const candidates = level.flatMap((item) =>
      item.displayInline && item.subactions?.length ? item.subactions : [item],
    );
    found =
      candidates.find((item) => item.id === id && !!item.subactions?.length) ??
      null;
    if (!found) return null;
    level = found.subactions ?? [];
  }
  return found;
}

export function pullDownMenuVerticalLayout(
  anchor: { top: number; bottom: number },
  viewport: { height: number; insetTop: number; insetBottom: number },
  preferredHeight: number,
) {
  const { height, insetTop, insetBottom } = viewport;
  const safeBottom = height - insetBottom;
  const spaceBelow = safeBottom - Math.max(insetTop, anchor.bottom);
  const spaceAbove = Math.min(safeBottom, anchor.top) - insetTop;
  const below = spaceBelow >= preferredHeight || spaceBelow >= spaceAbove;
  const maxPanelHeight = Math.min(
    Math.max(0, safeBottom - insetTop),
    Math.max(120, below ? spaceBelow : spaceAbove),
  );
  return {
    maxPanelHeight,
    vertical: below
      ? { top: safeBottom - maxPanelHeight }
      : { bottom: height - insetTop - maxPanelHeight },
  };
}
