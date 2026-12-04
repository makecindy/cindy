/**
 * Stable hooks that theme decorations attach to. Components spread these props;
 * themes never target class names, test ids or DOM structure. A hooked element
 * must be positioned (`relative`) so row decorations draw inside it.
 */

/** A navigation row: sidebar entries, task rows, settings categories. */
export function themeDecorRowProps(selected: boolean) {
  return {
    'data-theme-decor': 'row',
    'data-theme-decor-state': selected ? 'selected' : undefined,
  } as const;
}

/**
 * A list whose selection may glide between its rows (`row.selected.glideMs`).
 * Rows glide only within one pane; the pane clips the moving ornament.
 */
export const THEME_DECOR_PANE_PROPS = { 'data-theme-decor-pane': '' } as const;

/** The framed message composer card. */
export const THEME_DECOR_COMPOSER_PROPS = { 'data-theme-decor': 'composer' } as const;
