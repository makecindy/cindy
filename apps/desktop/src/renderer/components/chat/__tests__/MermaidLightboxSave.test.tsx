// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { i18n } from '@/i18n';
import '@/themes/colors';
import { cindyDark } from '@/themes/builtin/cindy-dark';
import { cindyLight } from '@/themes/builtin/cindy-light';
import { ThemeService } from '@/themes/theme-service';
import { MarkdownMermaidBlock } from '../MarkdownMermaidBlock';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(SVGElement.prototype, 'getBBox');
  document.getElementById('theme-vars')?.remove();
  document.getElementById('theme-decorations')?.remove();
  document.documentElement.classList.remove('dark');
  document.documentElement.style.removeProperty('color-scheme');
  delete document.documentElement.dataset.theme;
});

async function saveDiagram(theme: typeof cindyLight, raw: string) {
  new ThemeService().applyTheme(theme);
  // jsdom has no SVG layout engine.
  Object.defineProperty(SVGElement.prototype, 'getBBox', {
    configurable: true,
    value: () => ({ x: 0, y: 0, width: 80, height: 24 }),
  });
  const saveMediaAs = vi.fn().mockResolvedValue({ canceled: false });
  vi.stubGlobal('electronAPI', { saveMediaAs });
  render(<MarkdownMermaidBlock raw={raw} fullscreen forceModal />, {
    wrapper: Tooltip.Provider,
  });
  await waitFor(() => expect(document.querySelector('[data-mermaid-lightbox-overlay] svg.flowchart')).not.toBeNull(), { timeout: 15000 });
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.media.saveAs') }));
  await waitFor(() => expect(saveMediaAs).toHaveBeenCalledOnce());
  const { url } = saveMediaAs.mock.calls[0][0];
  expect(url).toMatch(/^data:image\/svg\+xml;base64,/);
  const xml = Buffer.from(url.split(',')[1], 'base64').toString('utf8');
  const saved = new DOMParser().parseFromString(xml, 'image/svg+xml');
  expect(saved.querySelector('parsererror')).toBeNull();
  return saved.querySelector('svg')!;
}

it.each([cindyLight, cindyDark])('saves a standalone flowchart with the $type theme', async (theme) => {
  const saved = await saveDiagram(theme, 'flowchart TD\n A[入口] --> B[(存储)]');
  expect(saved.querySelector('.database-icon')).not.toBeNull();
  expect(saved.querySelector('style')?.textContent).toContain('var(--text-primary)');
  for (const token of ['--text-primary', '--surface-elevated', '--info-700']) {
    const color = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    expect(color).not.toBe('');
    expect(saved.style.getPropertyValue(token).trim()).toBe(color);
  }
}, 20000);

it('preserves an explicit Mermaid theme without injecting app colors', async () => {
  const saved = await saveDiagram(cindyDark, '---\nconfig:\n  theme: forest\n---\nflowchart TD\n A --> B');
  expect(saved.querySelector('style')?.textContent).not.toContain('var(--text-primary)');
  expect(saved.style.getPropertyValue('--text-primary')).toBe('');
}, 20000);
