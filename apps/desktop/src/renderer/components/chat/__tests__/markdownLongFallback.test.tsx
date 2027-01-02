// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { Tooltip } from '@/components/ui/tooltip';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { toast } from '@/lib/toast';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { FilePreviewLightboxProvider } from '../FilePreviewLightboxHost';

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
  await act(async () => {});
  expect(calls).toHaveLength(count + 1);
  expect(new Set(calls).size).toBe(count + 1);
  rendered.rerender(view(`[long](${href})`));
  await act(async () => {});
  expect(calls).toHaveLength(count + 1);
  rendered.unmount();
  await act(async () => {});
  expect(calls).toHaveLength(count + 1);
}, 60000);


it('stops an unfinished traversal after switching links or unmounting', async () => {
  const pending: Array<(result: Record<string, { status: 'none' | 'unique'; candidates: string[] }>) => void> = [];
  const calls: string[] = [];
  const resolvePathBatch = vi.fn(({ hrefs }: { hrefs: string[] }) => {
    calls.push(...hrefs);
    return new Promise<Record<string, { status: 'none' | 'unique'; candidates: string[] }>>(resolve => pending.push(resolve));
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
  await act(async () => { pending[1]!({ [second]: { status: 'unique', candidates: ['/repo/b.md'] } }); });
  const link = screen.getByRole('link', { name: 'link' });
  await waitFor(() => expect(link.querySelector('svg')).not.toBeNull());
  fireEvent.click(link);
  expect(await screen.findByText('/repo/b.md')).toBeTruthy();
  const third = 'c.md#'.repeat(500) + 'intro';
  rendered.rerender(view(third));
  await waitFor(() => expect(pending).toHaveLength(3));
  rendered.unmount();
  await act(async () => { pending[2]!({ [third]: { status: 'none', candidates: [] } }); });
  expect(calls).toEqual([first, second, third]);
});


it('passes the chapter to the shared document preview', async () => {
  const calls: string[] = [];
  vi.stubGlobal('electronAPI', { resolvePathBatch: async ({ hrefs }: { hrefs: string[] }) => {
    calls.push(...hrefs);
    return Object.fromEntries(hrefs.map(href => [href, href === 'docs/example.md'
      ? { status: 'unique', candidates: ['/repo/docs/example.md'], kind: 'file' }
      : { status: 'none', candidates: [] }]));
  } });
  render(<MemoryRouter><Tooltip.Provider>
    <ChatSessionFileProvider value={{ sessionId: 'synthetic', workingDir: '/repo', origin: { kind: 'local' }, localConfirmed: true }}>
      <FilePreviewLightboxProvider>
        <MarkdownRenderer content="[说明](docs/example.md#使用说明)" workingDir="/repo" currentSessionId="synthetic" />
      </FilePreviewLightboxProvider>
    </ChatSessionFileProvider>
  </Tooltip.Provider></MemoryRouter>);
  await waitFor(() => expect(calls).toHaveLength(2));
  fireEvent.click(screen.getByText('说明'));
  expect((await screen.findByText('/repo/docs/example.md')).getAttribute('data-fragment')).toBe('使用说明');
  expect(calls).toEqual(['docs/example.md#使用说明', 'docs/example.md']);
});

it.each([
  ['intro', false], ['使用说明', false], ['intro', true], ['使用说明', true],
] as Array<[string, boolean]>)('resolves a directory-qualified document before a same-name attachment for %s, streaming=%s', async (fragment, streaming) => {
  const calls: string[] = [];
  const resolve = (href: string) => {
    calls.push(href);
    return href === 'docs/guide.md'
      ? { status: 'unique', candidates: ['/repo/docs/guide.md'], kind: 'file' }
      : { status: 'none', candidates: [] };
  };
  vi.stubGlobal('electronAPI', {
    resolvePathBatch: async ({ hrefs }: { hrefs: string[] }) => Object.fromEntries(hrefs.map(href => [href, resolve(href)])),
    resolvePath: async ({ href }: { href: string }) => resolve(href),
  });
  render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content={`[guide](docs/guide.md#${fragment})`} workingDir="/repo" isStreaming={streaming}
    localFileRefs={[{ name: 'guide.md', path: '/repo/archive/guide.md' }]}
  /></Tooltip.Provider></MemoryRouter>);
  if (!streaming) await waitFor(() => expect(screen.getByRole('link', { name: 'guide' }).querySelector('svg')).not.toBeNull());
  fireEvent.click(screen.getByRole('link', { name: 'guide' }));
  expect((await screen.findByText('/repo/docs/guide.md')).getAttribute('data-fragment')).toBe(fragment);
  expect(calls).toEqual([`docs/guide.md#${fragment}`, 'docs/guide.md']);
});


it.each([false, true])('bounds missing long-chain lookups during streaming=%s', async (streaming) => {
  const calls: string[] = [];
  const missing = (href: string) => {
    calls.push(href);
    return { status: 'none', candidates: [] };
  };
  vi.stubGlobal('electronAPI', {
    resolvePathBatch: async ({ hrefs }: { hrefs: string[] }) => Object.fromEntries(hrefs.map(href => [href, missing(href)])),
    resolvePath: async ({ href }: { href: string }) => missing(href),
  });
  const notify = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
  const href = 'a.md#'.repeat(514) + 'intro';
  const rendered = render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content={`[missing](${href})`} workingDir="/repo" isStreaming={streaming}
  /></Tooltip.Provider></MemoryRouter>);
  if (streaming) fireEvent.click(screen.getByRole('link', { name: 'missing' }));
  await waitFor(() => expect(calls).toHaveLength(513));
  await act(async () => {});
  expect(new Set(calls).size).toBe(513);
  if (streaming) expect(notify).toHaveBeenCalledOnce();
  rendered.unmount();
  await act(async () => {});
  expect(calls).toHaveLength(513);
  notify.mockRestore();
});

it.each(['none', 'unique'] as const)('stops click-time fallback after unmount with a %s result', async (status) => {
  let finish!: (result: { status: 'none' | 'unique'; candidates: string[] }) => void;
  const resolvePath = vi.fn(() => new Promise<{ status: 'none' | 'unique'; candidates: string[] }>(resolve => { finish = resolve; }));
  vi.stubGlobal('electronAPI', { resolvePath });
  const notify = vi.spyOn(toast, 'error').mockImplementation(() => 'error');
  const rendered = render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#b.md#intro)" workingDir="/repo" isStreaming
  /></Tooltip.Provider></MemoryRouter>);
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  expect(resolvePath).toHaveBeenCalledTimes(1);
  rendered.unmount();
  await act(async () => { finish({ status, candidates: status === 'unique' ? ['/repo/a.md'] : [] }); });
  expect(resolvePath).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('/repo/a.md')).toBeNull();
  expect(notify).not.toHaveBeenCalled();
  notify.mockRestore();
});

it('keeps a pending click through an equivalent rerender', async () => {
  let finish!: (result: { status: 'none'; candidates: string[] }) => void;
  const resolvePath = vi.fn(({ href }: { href: string }) => href === 'a.md#intro'
    ? new Promise<{ status: 'none'; candidates: string[] }>(resolve => { finish = resolve; })
    : Promise.resolve({ status: 'unique', candidates: ['/repo/a.md'], kind: 'file' }));
  vi.stubGlobal('electronAPI', { resolvePath });
  const view = () => <MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#intro)" workingDir="/repo" isStreaming
    localFileRefs={[{ name: 'unrelated.md', path: '/repo/unrelated.md' }]}
  /></Tooltip.Provider></MemoryRouter>;
  const rendered = render(view());
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  rendered.rerender(view());
  await act(async () => { finish({ status: 'none', candidates: [] }); });
  expect((await screen.findByText('/repo/a.md')).getAttribute('data-fragment')).toBe('intro');
  expect(resolvePath).toHaveBeenCalledTimes(2);
});

it('allows a later click on the same link to supersede a pending click', async () => {
  const pending: Array<(result: { status: 'none' | 'unique'; candidates: string[] }) => void> = [];
  const resolvePath = vi.fn(() => new Promise<{ status: 'none' | 'unique'; candidates: string[] }>(resolve => pending.push(resolve)));
  vi.stubGlobal('electronAPI', { resolvePath });
  render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#intro)" workingDir="/repo" isStreaming
  /></Tooltip.Provider></MemoryRouter>);
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  expect(pending).toHaveLength(2);
  await act(async () => { pending[1]!({ status: 'unique', candidates: ['/repo/full.md'] }); });
  expect(await screen.findByText('/repo/full.md')).toBeTruthy();
  await act(async () => { pending[0]!({ status: 'none', candidates: [] }); });
  expect(resolvePath).toHaveBeenCalledTimes(2);
});

it('does not open a previous target after the link changes', async () => {
  let finish!: (result: { status: 'unique'; candidates: string[] }) => void;
  const resolvePath = vi.fn(({ href }: { href: string }) => href.startsWith('a.md')
    ? new Promise<{ status: 'unique'; candidates: string[] }>(resolve => { finish = resolve; })
    : Promise.resolve({ status: 'unique', candidates: ['/repo/b.md'] }));
  vi.stubGlobal('electronAPI', { resolvePath });
  const view = (href: string) => <MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content={`[link](${href})`} workingDir="/repo" isStreaming
  /></Tooltip.Provider></MemoryRouter>;
  const rendered = render(view('a.md#intro'));
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  rendered.rerender(view('b.md#intro'));
  await act(async () => { finish({ status: 'unique', candidates: ['/repo/a.md'] }); });
  expect(screen.queryByText('/repo/a.md')).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  expect(await screen.findByText('/repo/b.md')).toBeTruthy();
  expect(resolvePath).toHaveBeenCalledTimes(2);
});

it('keeps independent pending clicks on different links', async () => {
  const pending = new Map<string, (result: { status: 'unique'; candidates: string[] }) => void>();
  const resolvePath = vi.fn(({ href }: { href: string }) => new Promise<{ status: 'unique'; candidates: string[] }>(resolve => { pending.set(href, resolve); }));
  vi.stubGlobal('electronAPI', { resolvePath });
  render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[first](a.md#intro) [second](b.md#intro)" workingDir="/repo" isStreaming
  /></Tooltip.Provider></MemoryRouter>);
  fireEvent.click(screen.getByRole('link', { name: 'first' }));
  fireEvent.click(screen.getByRole('link', { name: 'second' }));
  await act(async () => { pending.get('b.md#intro')!({ status: 'unique', candidates: ['/repo/b.md'] }); });
  expect(await screen.findByText('/repo/b.md')).toBeTruthy();
  await act(async () => { pending.get('a.md#intro')!({ status: 'unique', candidates: ['/repo/a.md'] }); });
  expect(await screen.findByText('/repo/a.md')).toBeTruthy();
  expect(resolvePath).toHaveBeenCalledTimes(2);
});

it('keeps a click valid when precheck resolves the same target', async () => {
  let finishPrecheck!: (result: Record<string, { status: 'unique'; candidates: string[] }>) => void;
  let finishClick!: (result: { status: 'unique'; candidates: string[] }) => void;
  const resolvePathBatch = vi.fn(() => new Promise<Record<string, { status: 'unique'; candidates: string[] }>>(resolve => { finishPrecheck = resolve; }));
  const resolvePath = vi.fn(() => new Promise<{ status: 'unique'; candidates: string[] }>(resolve => { finishClick = resolve; }));
  vi.stubGlobal('electronAPI', { resolvePathBatch, resolvePath });
  render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#intro)" workingDir="/repo"
  /></Tooltip.Provider></MemoryRouter>);
  await waitFor(() => expect(resolvePathBatch).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  await act(async () => { finishPrecheck({ 'a.md#intro': { status: 'unique', candidates: ['/repo/full.md'] } }); });
  await waitFor(() => expect(screen.getByRole('link', { name: 'link' }).querySelector('svg')).not.toBeNull());
  await act(async () => { finishClick({ status: 'unique', candidates: ['/repo/full.md'] }); });
  expect(await screen.findByText('/repo/full.md')).toBeTruthy();
  expect(resolvePath).toHaveBeenCalledOnce();
});

it('a direct prechecked click supersedes an earlier pending click', async () => {
  let finishPrecheck!: (result: Record<string, { status: 'unique'; candidates: string[] }>) => void;
  let finishClick!: (result: { status: 'none'; candidates: string[] }) => void;
  const resolvePathBatch = vi.fn(() => new Promise<Record<string, { status: 'unique'; candidates: string[] }>>(resolve => { finishPrecheck = resolve; }));
  const resolvePath = vi.fn(() => new Promise<{ status: 'none'; candidates: string[] }>(resolve => { finishClick = resolve; }));
  vi.stubGlobal('electronAPI', { resolvePathBatch, resolvePath });
  render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#intro)" workingDir="/repo"
  /></Tooltip.Provider></MemoryRouter>);
  await waitFor(() => expect(resolvePathBatch).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  await act(async () => { finishPrecheck({ 'a.md#intro': { status: 'unique', candidates: ['/repo/full.md'] } }); });
  await waitFor(() => expect(screen.getByRole('link', { name: 'link' }).querySelector('svg')).not.toBeNull());
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  expect(await screen.findByText('/repo/full.md')).toBeTruthy();
  await act(async () => { finishClick({ status: 'none', candidates: [] }); });
  expect(resolvePath).toHaveBeenCalledOnce();
});

it.each(['working directory', 'attachment set'])('cancels a pending click when the %s changes', async (change) => {
  let finish!: (result: { status: 'none'; candidates: string[] }) => void;
  const resolvePath = vi.fn(() => new Promise<{ status: 'none'; candidates: string[] }>(resolve => { finish = resolve; }));
  vi.stubGlobal('electronAPI', { resolvePath });
  const view = (changed: boolean) => <MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#intro)" workingDir={changed && change === 'working directory' ? '/other' : '/repo'} isStreaming
    localFileRefs={[{ name: 'other.md', path: changed && change === 'attachment set' ? '/repo/new.md' : '/repo/old.md' }]}
  /></Tooltip.Provider></MemoryRouter>;
  const rendered = render(view(false));
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  rendered.rerender(view(true));
  await act(async () => { finish({ status: 'none', candidates: [] }); });
  expect(resolvePath).toHaveBeenCalledOnce();
  expect(screen.queryByText('/repo/a.md')).toBeNull();
});

it('keeps a pending click when the same message finishes streaming', async () => {
  let finish!: (result: { status: 'unique'; candidates: string[] }) => void;
  const resolvePath = vi.fn(() => new Promise<{ status: 'unique'; candidates: string[] }>(resolve => { finish = resolve; }));
  const resolvePathBatch = vi.fn(() => new Promise<Record<string, { status: 'none'; candidates: string[] }>>(() => {}));
  vi.stubGlobal('electronAPI', { resolvePath, resolvePathBatch });
  const view = (streaming: boolean) => <MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#intro)" workingDir="/repo" isStreaming={streaming}
  /></Tooltip.Provider></MemoryRouter>;
  const rendered = render(view(true));
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  rendered.rerender(view(false));
  await act(async () => { finish({ status: 'unique', candidates: ['/repo/a.md'] }); });
  expect(await screen.findByText('/repo/a.md')).toBeTruthy();
  expect(resolvePath).toHaveBeenCalledOnce();
});

it('keeps duplicate links independent within a message', async () => {
  const pending: Array<(result: { status: 'unique'; candidates: string[] }) => void> = [];
  const resolvePath = vi.fn(() => new Promise<{ status: 'unique'; candidates: string[] }>(resolve => pending.push(resolve)));
  vi.stubGlobal('electronAPI', { resolvePath });
  render(<MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[first](a.md#intro) [second](a.md#intro)" workingDir="/repo" isStreaming
  /></Tooltip.Provider></MemoryRouter>);
  fireEvent.click(screen.getByRole('link', { name: 'first' }));
  fireEvent.click(screen.getByRole('link', { name: 'second' }));
  await act(async () => { pending[1]!({ status: 'unique', candidates: ['/repo/second.md'] }); });
  expect(await screen.findByText('/repo/second.md')).toBeTruthy();
  await act(async () => { pending[0]!({ status: 'unique', candidates: ['/repo/first.md'] }); });
  expect(await screen.findByText('/repo/first.md')).toBeTruthy();
  expect(resolvePath).toHaveBeenCalledTimes(2);
});

it('cancels a pending click when the message identity changes', async () => {
  let finish!: (result: { status: 'none'; candidates: string[] }) => void;
  const resolvePath = vi.fn(() => new Promise<{ status: 'none'; candidates: string[] }>(resolve => { finish = resolve; }));
  vi.stubGlobal('electronAPI', { resolvePath });
  const view = (key: string) => <MemoryRouter><Tooltip.Provider><MarkdownRenderer
    content="[link](a.md#intro)" workingDir="/repo" isStreaming streamFadeKey={key}
  /></Tooltip.Provider></MemoryRouter>;
  const rendered = render(view('first'));
  fireEvent.click(screen.getByRole('link', { name: 'link' }));
  rendered.rerender(view('second'));
  await act(async () => { finish({ status: 'none', candidates: [] }); });
  expect(resolvePath).toHaveBeenCalledOnce();
});
