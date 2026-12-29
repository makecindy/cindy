import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FileBrowserEmptyState } from '@/components/FileBrowserEmptyState';
import { darkColors, lightColors } from '@/theme/tokens';

const theme = vi.hoisted(() => ({ dark: false }));
vi.mock('react-native', () => ({
  ActivityIndicator: ({ color }: { color: string }) => createElement('i', { 'data-color': color }),
  StyleSheet: { create: (value: unknown) => value },
  View: 'div',
}));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: theme.dark ? tokens.darkColors : tokens.lightColors }),
  };
});

const render = (loading: boolean) => renderToStaticMarkup(<FileBrowserEmptyState loading={loading} />);

describe('the empty area of a file browser directory', () => {
  it.each([false, true])('shows a loading indicator in the muted theme colour while the first read is pending (dark=%s)', (dark) => {
    theme.dark = dark;
    const html = render(true);
    expect(html).toContain(`data-color="${dark ? darkColors.textTertiary : lightColors.textTertiary}"`);
    expect(html).not.toContain('files.browser.folderEmpty');
  });

  it('shows the empty-folder text only once nothing is loading', () => {
    const html = render(false);
    expect(html).toContain('>files.browser.folderEmpty</span>');
    expect(html).not.toContain('<i');
  });
});
