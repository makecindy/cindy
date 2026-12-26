// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { TextLightbox } from '../TextLightbox';

vi.mock('@/components/markdown/PlaintextEditor', () => ({
  PlaintextEditor: ({ wordWrap, showLineNumbers }: {
    wordWrap: boolean;
    showLineNumbers: boolean;
  }) => <div data-testid="source-editor" data-wrap={wordWrap} data-lines={showLineNumbers} />,
}));
vi.mock('../MarkdownRenderer', () => ({ MarkdownRenderer: () => <div>Rendered preview</div> }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function openPreview(path: string, content: string) {
  vi.useFakeTimers();
  vi.stubGlobal('electronAPI', {
    readTextFilePreview: vi.fn(async () => ({ success: true, data: content, size: content.length })),
  });
  render(<TextLightbox filePath={path} onClose={vi.fn()} />);
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
}

const more = () => {
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
  return within(screen.getByRole('menu'));
};
const wrapLabel = () => i18n.t('attachmentPreview.wrap');
const linesLabel = () => i18n.t('attachmentPreview.lineNumbers');
const source = () => screen.getByTestId('source-editor');

it('exposes source formatting as checked options and applies each toggle in plain text', async () => {
  await openPreview('/synthetic-preview.txt', 'First line');
  let menu = more();
  const wrap = menu.getByRole('menuitemcheckbox', { name: wrapLabel() });
  expect(wrap.getAttribute('aria-checked')).toBe('true');
  expect(menu.getByRole('menuitemcheckbox', { name: linesLabel() }).getAttribute('aria-checked')).toBe('true');

  fireEvent.click(wrap);
  expect(source().dataset).toMatchObject({ wrap: 'false', lines: 'true' });
  menu = more();
  expect(menu.getByRole('menuitemcheckbox', { name: wrapLabel() }).getAttribute('aria-checked')).toBe('false');
  fireEvent.click(menu.getByRole('menuitemcheckbox', { name: linesLabel() }));
  expect(source().dataset).toMatchObject({ wrap: 'false', lines: 'false' });
});

it.each([
  { path: '/synthetic-preview.md', content: '# Test',
    toSource: 'attachmentPreview.source', toRendered: 'attachmentPreview.rendered' },
  { path: '/synthetic-preview.csv', content: 'A,B\n1,2',
    toSource: 'ccAgent.workdirBrowse.fileBody.spreadsheet.sourceView',
    toRendered: 'ccAgent.workdirBrowse.fileBody.spreadsheet.tableView' },
])('only shows source formatting in the source view of $path', async ({
  path, content, toSource, toRendered,
}) => {
  await openPreview(path, content);
  let menu = more();
  expect(menu.queryByText(wrapLabel(), { exact: false })).toBeNull();
  expect(menu.queryByText(linesLabel(), { exact: false })).toBeNull();
  fireEvent.click(menu.getByRole('menuitem', { name: i18n.t(toSource) }));
  expect(source().dataset).toMatchObject({ wrap: 'true', lines: 'true' });

  menu = more();
  fireEvent.click(menu.getByRole('menuitemcheckbox', { name: linesLabel() }));
  expect(source().dataset.lines).toBe('false');
  menu = more();
  fireEvent.click(menu.getByRole('menuitem', { name: i18n.t(toRendered) }));
  expect(screen.queryByTestId('source-editor')).toBeNull();

  menu = more();
  expect(menu.queryByText(linesLabel(), { exact: false })).toBeNull();
  fireEvent.click(menu.getByRole('menuitem', { name: i18n.t(toSource) }));
  expect(source().dataset.lines).toBe('false');
});
