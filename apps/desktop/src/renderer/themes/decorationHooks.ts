export function themeDecorRowProps(selected: boolean) {
  return {
    'data-theme-decor': 'row',
    'data-theme-decor-state': selected ? 'selected' : undefined,
  } as const;
}

export const THEME_DECOR_PANE_PROPS = { 'data-theme-decor-pane': '' } as const;

export const THEME_DECOR_COMPOSER_PROPS = { 'data-theme-decor': 'composer' } as const;
