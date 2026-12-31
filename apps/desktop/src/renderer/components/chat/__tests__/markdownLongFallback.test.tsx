// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { MarkdownRenderer } from '../MarkdownRenderer';

vi.mock('../lazyPreviewLightboxes', () => ({
  TextLightbox: ({ filePath, initialFragment }: { filePath: string; initialFragment?: string }) =>
    <output data-fragment={initialFragment}>{filePath}</output>,
}));

afterEach(() => {
  cleanup();
  _clearSmartResolveCache();
  vi.unstubAllGlobals();
});

it.each([[499, true], [500, true], [501, true], [500, false]])(
  'settles %i fallbacks with found=%s', async (count, found) => {
  const calls: string[] = [];
  const resolvePathBatch = vi.fn(async ({ hrefs }: { hrefs: string[] }) => {
    calls.push(...hrefs);
    if (calls.length > 600) return new Promise<never>(() => {});
    return Object.fromEntries(hrefs.map(href => [href, found && href === 'a.md'
      ? { status: 'unique', candidates: ['/repo/a.md'], kind: 'file' }
      : { status: 'none', candidates: [] }]));
  });
  vi.stubGlobal('electronAPI', { resolvePathBatch });
  const href = 'a.md#'.repeat(count) + 'intro';
  const view = (content: string) => <MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content={content} workingDir="/repo" isStreaming={false}
  /></Tooltip.Provider></MemoryRouter>;
  const rendered = render(view(`[long](${href})`));
  await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(count + 1), { timeout: 30000 });
  if (found) {
    const link = screen.getByRole('link', { name: 'long' });
    await waitFor(() => expect(link.querySelector('svg')).not.toBeNull());
    fireEvent.click(link);
    const preview = await screen.findByText('/repo/a.md');
    expect(preview.getAttribute('data-fragment')).toBe('a.md#'.repeat(count - 1) + 'intro');
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(calls).toHaveLength(count + 1);
  expect(new Set(calls).size).toBe(count + 1);
  rendered.rerender(view(`[long](${href})`));
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(calls).toHaveLength(count + 1);
  rendered.unmount();
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(calls).toHaveLength(count + 1);
}, 60000);


it('stops an unfinished traversal after switching links or unmounting', async () => {
  const pending: Array<(result: Record<string, { status: 'none'; candidates: string[] }>) => void> = [];
  const calls: string[] = [];
  const resolvePathBatch = vi.fn(({ hrefs }: { hrefs: string[] }) => {
    calls.push(...hrefs);
    return new Promise<Record<string, { status: 'none'; candidates: string[] }>>(resolve => pending.push(resolve));
  });
  vi.stubGlobal('electronAPI', { resolvePathBatch });
  const view = (href: string) => <MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content={`[link](${href})`} workingDir="/repo" isStreaming={false}
  /></Tooltip.Provider></MemoryRouter>;
  const first = 'a.md#'.repeat(500) + 'intro';
  const second = 'b.md#'.repeat(500) + 'intro';
  const rendered = render(view(first));
  await waitFor(() => expect(pending).toHaveLength(1));
  rendered.rerender(view(second));
  await waitFor(() => expect(pending).toHaveLength(2));
  await act(async () => { pending[0]!({ [first]: { status: 'none', candidates: [] } }); });
  expect(calls).toEqual([first, second]);
  rendered.unmount();
  await act(async () => { pending[1]!({ [second]: { status: 'none', candidates: [] } }); });
  expect(calls).toEqual([first, second]);
});
