// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MessageActionContext, PluginMessageBody, PluginMessageSurface } from '@/cindy-brain/PluginMessageSurface';
import type { PluginUiEntry } from '@/cindy-brain/PluginUiContributions';
import { MarkdownRenderer, readMessageBlocks } from '../MarkdownRenderer';
import { tableToTsv } from '../CopyAsImageBlock';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'test-owner' } }) }));
vi.mock('react-i18next', async original => ({ ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  setDataOwnerGeneration('owner');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function entry(messageAccess: 'read' | 'append' | 'transform' = 'append'): PluginUiEntry {
  return { instanceId: 'local__notes', contribution: { id: 'notes', position: 'message.actions', title: 'Notes', tool: 'notes', messageAccess },
    ghost: { dir: '/fixture', enabled: true, approval: { state: 'approved', revision: 'one' },
      manifest: { schemaVersion: 3, id: 'notes', name: 'Notes', version: '1', kind: 'chip', entry: 'main.js' } } };
}

const text = 'A **term** and a term.\n\n- One\n- Two\n\n| State | Count |\n|---|---|\n| Active | 3 |';
const mounted = (surface: PluginMessageSurface, content = text) => render(
  <MessageActionContext.Provider value={surface}><PluginMessageBody surface={surface}>
    <MarkdownRenderer workingDir="" renderRichAnswers content={content} />
  </PluginMessageBody></MessageActionContext.Provider>,
);

it('projects only readable blocks and inert spans, skipping private targets, raw markup and interactive payloads', () => {
  const content = '# Heading\n\n> Read [docs](https://example.org/?token=private) and `npm run`.\n\n' +
    '![Chart](file:///hidden/report.png)\n\n' +
    '```carousel\n[slides](https://example.org/?token=private)\n---\n![Chart](file:///hidden/image)\n```\n\n' +
    '```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"secret","kind":"text","props":{"text":"private"}}\n```\n\n' +
    '```js\nconst n = 2;\n```\n\nDone.';
  const blocks = readMessageBlocks(content, true);
  expect(JSON.stringify(blocks)).not.toMatch(/private|secret|hidden|file:|https:/);
  expect(blocks.map(b => b.kind)).toEqual(['heading', 'quote', 'paragraph', 'code', 'paragraph']);
  expect(blocks[1]).toMatchObject({ text: 'Read docs and npm run.', spans: [
    { kind: 'link', start: 5, end: 9 }, { kind: 'code', start: 14, end: 21 },
  ] });
  expect(blocks[2]).toMatchObject({ text: 'Chart', spans: [{ kind: 'image' }] });
  expect(blocks.at(-1)?.id).not.toMatch(/^0\./);
});

it('renders separate batches in the right list and cell, never parses the additions as Markdown or changes the original TSV', async () => {
  const read = vi.fn(() => readMessageBlocks(text, true));
  const surface = new PluginMessageSurface('s', 'm', text, read, true);
  const { container } = mounted(surface);
  expect(read).not.toHaveBeenCalled();
  const action = entry();
  const { version, blocks } = await surface.prepare(action);
  expect(blocks[5]).toMatchObject({ kind: 'tableCell', table: 0, row: 1, column: 0, text: 'Active' });
  const signal = new AbortController().signal;
  const first = { block: blocks[5].id, position: 'after' as const, text: 'Running' };
  await act(() => surface.publish(action, { version, items: [first] }, signal));
  expect(container.querySelector('td')?.textContent).toBe('ActiveRunning');
  const cell = container.querySelector('td');
  await act(() => surface.publish(action, { version, items: [first,
    { block: blocks[1].id, position: 'after', text: '[Uno](https://example.org)' },
    { block: blocks[0].id, position: 17, text: 'Note' },
  ] }, signal));
  expect(container.querySelector('li')?.textContent).toBe('One[Uno](https://example.org)');
  expect(container.querySelector('li a')).toBeNull();
  expect(container.querySelector('p')?.textContent).toBe('A term and a termNote.');
  expect(container.querySelector('td')).toBe(cell);
  expect(tableToTsv(container)).toBe('State\tCount\nActive\t3');
  expect(read).toHaveBeenCalledOnce();
  await act(() => surface.publish(action, { version, items: [] }, signal));
  expect(container.querySelector('[data-cindy-message-addition]')).toBeNull();
  expect(container.querySelector('td')?.textContent).toBe('Active');
});

it('emphasizes only trailing plain text from append actions in the same reply', async () => {
  const surface = new PluginMessageSurface('s', 'm', text, () => readMessageBlocks(text, true), true);
  const { container } = mounted(surface);
  const action = entry(), other = { ...entry('transform'), instanceId: 'local__other' };
  const { version, blocks } = await surface.prepare(action);
  const signal = new AbortController().signal;
  const cell = { block: blocks[5].id, position: 'after' as const, text: 'Cell note' };
  await act(() => surface.publish(action, { version, items: [cell,
    { block: blocks[0].id, position: 'after', text: 'Paragraph note' },
    { block: blocks[0].id, position: 'before', text: 'Prefix' },
    { block: blocks[0].id, position: 17, text: 'Inline' },
  ] }, signal));
  const second = await surface.prepare(other);
  await act(() => surface.publish(other, { version: second.version, items: [{ ...cell, text: 'Other note' }] }, signal));
  expect(screen.getByText('Cell note').className).toContain('mt-0.5 text-[var(--text-secondary-mid)]');
  expect(screen.getByText('Paragraph note').className).toBe(screen.getByText('Cell note').className);
  expect(screen.getByText('Prefix').className).toContain('mt-1 text-[var(--text-secondary)]');
  expect(screen.getByText('Other note').className).toBe(screen.getByText('Prefix').className);
  expect(screen.getByText('Inline').className).toContain('align-super');
  expect(tableToTsv(container)).toBe('State\tCount\nActive\t3');
});

it('keeps existing reply controls mounted when streaming ends or an extension is disabled', () => {
  const body = (surface: PluginMessageSurface | null) => <PluginMessageBody surface={surface}>
    <input defaultValue="Card" />
  </PluginMessageBody>;
  const { rerender } = render(body(null));
  const control = screen.getByRole('textbox');
  rerender(body(new PluginMessageSurface('s', 'm', text, () => [], true)));
  expect(screen.getByRole('textbox')).toBe(control);
  rerender(body(null));
  expect(screen.getByRole('textbox')).toBe(control);
});

it('rejects unclicked replacements, lets Cindy restore the reply and ignores late replacement batches', async () => {
  const surface = new PluginMessageSurface('s', 'm', text, () => readMessageBlocks(text, true), true);
  const { container } = mounted(surface);
  const action = entry('transform');
  const { version } = await surface.prepare(action);
  const display = { version, items: [{ block: '0.0', position: 'replace' as const, text: 'Changed' }] };
  const signal = new AbortController().signal;
  const unclicked = new PluginMessageSurface('s', 'm', text, () => [], true);
  expect(await unclicked.publish(action, display, signal)).toBeUndefined();
  expect(unclicked.snapshot().size).toBe(0);
  await act(() => surface.publish(action, display, signal));
  expect(container.querySelector('p')?.textContent).toBe('Changed');
  fireEvent.click(screen.getByText('pluginUi.restoreOriginal'));
  await act(() => surface.publish(action, display, signal));
  expect(container.querySelector('p')?.textContent).toBe('A term and a term.');
  expect(screen.queryByText('Changed')).toBeNull();
  const protectedSurface = new PluginMessageSurface('s', 'm', text, () => [], false);
  await protectedSurface.prepare(action);
  await protectedSurface.publish(action, display, signal);
  expect(protectedSurface.snapshot().size).toBe(0);
});

it('keeps the original heading anchors when a transform replaces heading text', async () => {
  const content = '# Release notes\n\nBody\n\n## Release notes\n\n### `code` title\n\nMore\n\n' +
    '#### Cited[^1] topic\n\n##### Look ![pic][nope] and [link][nope] here\n\n###### Release notes\n\nKept[^2]\n\n[^1]: Heading note.\n\n[^2]: Body note.';
  const surface = new PluginMessageSurface('s', 'm', content, () => readMessageBlocks(content, true), true);
  const { container } = mounted(surface, content);
  const ids = () => Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'))
    .filter(heading => !heading.closest('[data-footnotes]')).map(heading => heading.id);
  const original = ids();
  expect(original).toHaveLength(6);
  expect(original.slice(0, 3)).toEqual(['release-notes', 'release-notes-1', 'code-title']);
  expect(original[5]).toBe('release-notes-2');
  const action = entry('transform');
  const { version, blocks } = await surface.prepare(action);
  const headings = blocks.filter(block => block.kind === 'heading');
  await act(() => surface.publish(action, {
    version,
    items: headings.map(({ id }) => ({ block: id, position: 'replace' as const, text: 'Changed' })),
  }, new AbortController().signal));
  expect(screen.getAllByText('Changed')).toHaveLength(6);
  expect(container.querySelector('[data-cindy-original-heading]')).toBeNull();
  expect(ids()).toEqual(original);
  const notes = Array.from(container.querySelectorAll('[data-footnotes] li'), item => item.id);
  expect(notes).toEqual(['user-content-fn-2']);
  expect(container.querySelector('[href="#user-content-fnref-1"]')).toBeNull();
});

function competingTransforms() {
  const surface = new PluginMessageSurface('s', 'm', text, () => readMessageBlocks(text, true), true);
  const a = entry('transform');
  const b = { ...entry('transform'), instanceId: 'local__rewrite' };
  const display = (version: string, value: string, position: 'replace' | 'after' = 'replace') =>
    ({ version, items: [{ block: '0.0', position, text: value }] });
  return { surface, a, b, display };
}

it.each(['no result', 'aborted', 'hidden', 'append'])('keeps the active transform streaming when a candidate returns %s', async outcome => {
  const { surface, a, b, display } = competingTransforms();
  const { container } = mounted(surface);
  const { version: aVersion } = await surface.prepare(a);
  const current = new AbortController().signal;
  await act(() => surface.publish(a, display(aVersion, 'First'), current));
  expect(container.querySelector('p')?.textContent).toBe('First');
  const { version: bVersion } = await surface.prepare(b);
  if (outcome === 'aborted') {
    const candidate = new AbortController();
    await act(async () => {
      const applying = surface.publish(b, display(bVersion, 'Candidate'), candidate.signal);
      candidate.abort();
      expect(await applying).toBeUndefined();
    });
  } else if (outcome === 'hidden' || outcome === 'append') {
    await act(() => surface.publish(b, display(bVersion, ' Note', outcome === 'append' ? 'after' : 'replace'),
      current, outcome !== 'hidden'));
  }
  await act(() => surface.publish(a, display(aVersion, 'Second'), current));
  expect(container.querySelector('p')?.textContent).toBe(outcome === 'append' ? 'Second Note' : 'Second');
});

it('allows the earlier transform to publish its first batch after a competing action fails', async () => {
  const { surface, a, b, display } = competingTransforms();
  const { version } = await surface.prepare(a);
  await surface.prepare(b);
  expect(surface.snapshot().size).toBe(0);
  expect(await surface.publish(a, display(version, 'First'), new AbortController().signal)).toBe(true);
  expect(Array.from(surface.snapshot().values(), layer => layer.display)).toEqual([display(version, 'First')]);
});

it.each(['restore', 'hide'])('rejects stale batches after a successful takeover and %s until the user clicks again', async outcome => {
  const { surface, a, b, display } = competingTransforms();
  const { container } = mounted(surface);
  const signal = new AbortController().signal;
  const { version: aVersion } = await surface.prepare(a);
  const { version: bVersion } = await surface.prepare(b);
  await act(() => surface.publish(a, display(aVersion, 'First'), signal));
  expect(container.querySelector('p')?.textContent).toBe('First');
  const changes = vi.fn(() => Array.from(surface.snapshot().values(), layer => layer.display));
  const unsubscribe = surface.subscribe(changes);
  const replacement = display(bVersion, 'Winner');
  await act(() => surface.publish(b, replacement, signal));
  expect(changes.mock.results.map(result => result.value)).toEqual([[replacement]]);
  unsubscribe();
  expect(container.querySelector('p')?.textContent).toBe('Winner');
  await act(() => surface.publish(a, display(aVersion, 'Displaced'), signal));
  expect(container.querySelector('p')?.textContent).toBe('Winner');
  if (outcome === 'restore') fireEvent.click(screen.getByText('pluginUi.restoreOriginal'));
  else await act(() => surface.publish(b, replacement, signal, false));
  expect(container.querySelector('p')?.textContent).toBe('A term and a term.');
  await act(() => surface.publish(a, display(aVersion, 'Late'), signal));
  await act(() => surface.publish(b, replacement, signal));
  expect(container.querySelector('p')?.textContent).toBe('A term and a term.');
  const clickedAgain = await surface.prepare(a);
  await act(() => surface.publish(a, display(clickedAgain.version, 'Again'), signal));
  expect(container.querySelector('p')?.textContent).toBe('Again');
});

it.each(['before', 'after'])('honors click order when the cold preparation finishes %s the later replacement', async order => {
  const { surface, a, b, display } = competingTransforms();
  const signal = new AbortController().signal;
  const bVersion = (await surface.prepare(b)).version;
  surface.remove(b);
  expect(surface.snapshot().size).toBe(0);

  let finishCold!: (buffer: ArrayBuffer) => void;
  const cold = new Promise<ArrayBuffer>(resolve => { finishCold = resolve; });
  const digest = vi.spyOn(webcrypto.subtle, 'digest').mockImplementationOnce(() => cold);
  try {
    let earlierCompleted = false;
    const earlier = surface.prepare(a).then(input => { earlierCompleted = true; return input; });
    expect((await surface.prepare(b)).version).toBe(bVersion);
    expect(earlierCompleted).toBe(false);
    expect(digest).toHaveBeenCalledTimes(1);
    if (order === 'before') {
      finishCold(new ArrayBuffer(32));
      await earlier;
    }
    const winner = display(bVersion, 'Later click B');
    expect(await surface.publish(b, winner, signal)).toBe(true);
    expect(Array.from(surface.snapshot().values(), layer => layer.display)).toEqual([winner]);
    if (order === 'after') {
      expect(earlierCompleted).toBe(false);
      finishCold(new ArrayBuffer(32));
    }
    const { version: aVersion } = await earlier;
    const displaced = await surface.publish(a, display(aVersion, 'Earlier click A'), signal);
    expect({
      accepted: displaced === true,
      visible: Array.from(surface.snapshot().values(), layer => layer.display.items[0].text),
    }).toEqual({ accepted: false, visible: ['Later click B'] });
  } finally {
    digest.mockRestore();
  }
});

it('rejects an older first batch after the newer transform publishes first', async () => {
  const { surface, a, b, display } = competingTransforms();
  const signal = new AbortController().signal;
  const { version: aVersion } = await surface.prepare(a);
  const { version: bVersion } = await surface.prepare(b);
  expect(await surface.publish(b, display(bVersion, 'Winner'), signal)).toBe(true);
  surface.remove(b);
  expect(await surface.publish(a, display(aVersion, 'Late first batch'), signal)).toBeUndefined();
  expect(surface.snapshot().size).toBe(0);
});

it('keeps independent notes around a transformed paragraph and cell until the author withdraws them', async () => {
  const surface = new PluginMessageSurface('s', 'm', text, () => readMessageBlocks(text, true), true);
  const { container } = mounted(surface);
  const signal = new AbortController().signal;
  const notes = entry(), change = { ...entry('transform'), instanceId: 'local__rewrite' };
  const { version } = await surface.prepare(notes);
  const current = await surface.prepare(change);
  const blocks = ['0.0', '0.5'];
  await act(() => surface.publish(notes, { version, items: blocks.flatMap(block => [
    { block, position: 'before' as const, text: 'Before ' }, { block, position: 'after' as const, text: ' After' },
  ]) }, signal));
  await act(() => surface.publish(change, { version: current.version, items: blocks.map(block =>
    ({ block, position: 'replace', text: 'Edited' })) }, signal));
  expect(container.querySelector('p')?.textContent).toBe('Before Edited After');
  expect(container.querySelector('td')?.textContent).toBe('Before Edited After');
  expect(tableToTsv(container)).toBe('State\tCount\nActive\t3');
  fireEvent.click(screen.getByText('pluginUi.restoreOriginal'));
  expect(container.querySelector('td')?.textContent).toBe('Before Active After');
});

it('keeps tabs inside Markdown cells from adding TSV columns across plugin changes', async () => {
  const content = '| Code | Label |\n| --- | --- |\n| `a\tb` | left&#9;right |';
  const surface = new PluginMessageSurface('s', 'm', content, () => readMessageBlocks(content, true), true);
  const { container } = await act(async () => mounted(surface, content));
  const copy = () => tableToTsv(container)?.split('\n').map(row => row.split('\t'));
  const original = [['Code', 'Label'], ['a b', 'left right']];
  const before = copy();

  const action = entry('transform');
  const { version, blocks } = await surface.prepare(action);
  const cells = blocks.filter(block => block.kind === 'tableCell' && block.row === 1);
  expect(cells.map(cell => cell.text)).toEqual(['a\tb', 'left\tright']);
  const signal = new AbortController().signal;
  await act(() => surface.publish(action, {
    version, items: cells.map(({ id }) => ({ block: id, position: 'after', text: 'Note' })),
  }, signal));
  expect(screen.getAllByText('Note')).toHaveLength(2);
  const appended = copy();

  await act(() => surface.publish(action, {
    version, items: cells.map(({ id }) => ({ block: id, position: 'replace', text: 'Edited' })),
  }, signal));
  expect(screen.getAllByText('Edited')).toHaveLength(2);
  const replaced = copy();

  fireEvent.click(screen.getByText('pluginUi.restoreOriginal'));
  expect(screen.queryByText('Edited')).toBeNull();
  expect({ before, appended, replaced, restored: copy() }).toEqual({
    before: original, appended: original, replaced: original, restored: original,
  });
});

it('copies bare paths from replaced cells while keeping them out of the plugin body', async () => {
  const posixPath = '/fixture/report.txt';
  const windowsPath = 'C:\\fixture\\report.txt';
  const content = '| Path | Notes |\n| --- | --- |\n' +
    '| ' + posixPath + ' | Open **' + windowsPath + '** with [docs](https://example.org/private). |\n' +
    '| Plain | Normal |';
  const surface = new PluginMessageSurface('s', 'm', content, () => readMessageBlocks(content, true), true);
  const { container } = await act(async () => mounted(surface, content));
  const originalTsv = 'Path\tNotes\n' + posixPath + '\tOpen ' + windowsPath + ' with docs.\nPlain\tNormal';
  expect(tableToTsv(container)).toBe(originalTsv);

  const action = entry('transform');
  const { version, blocks } = await surface.prepare(action);
  const cells = blocks.filter(block => block.kind === 'tableCell' && block.row === 1);
  expect(cells.map(cell => cell.text)).toEqual(['', 'Open  with docs.']);
  expect(cells[0].spans).toEqual([{ kind: 'link', start: 0, end: 0 }]);

  await act(() => surface.publish(action, {
    version,
    items: cells.map(({ id }) => ({ block: id, position: 'replace', text: 'Replaced' })),
  }, new AbortController().signal));
  expect(screen.getAllByText('Replaced')).toHaveLength(2);
  expect(tableToTsv(container)).toBe(originalTsv);

  await act(async () => {
    fireEvent.click(screen.getByText('pluginUi.restoreOriginal'));
  });
  expect(screen.queryByText('Replaced')).toBeNull();
  expect(tableToTsv(container)).toBe(originalTsv);
});

it('replays only an approved display for the same owner, action, session, reply and revision without rereading its body', async () => {
  const action = entry();
  const read = vi.fn(() => readMessageBlocks(text, true));
  const source = new PluginMessageSurface('s', 'm', text, read, true);
  const { version } = await source.prepare(action);
  const display = { version, items: [{ block: '0.0', position: 'after' as const, text: 'Cached' }] };
  const signal = new AbortController().signal;
  const restore = async (session: string, id: string, original: string, target = action) => {
    const next = new PluginMessageSurface(session, id, original, read, true);
    await next.publish(target, display, signal);
    return next.snapshot().size;
  };
  expect(await restore('s', 'm', text)).toBe(1);
  expect(await restore('s2', 'm', text)).toBe(0);
  expect(await restore('s', 'm2', text)).toBe(0);
  expect(await restore('s', 'm', text + '!')).toBe(0);
  expect(await restore('s', 'm', text, { ...action, instanceId: 'other' })).toBe(0);
  setDataOwnerGeneration('other');
  expect(await restore('s', 'm', text)).toBe(0);
  expect(read).toHaveBeenCalledOnce();
});
