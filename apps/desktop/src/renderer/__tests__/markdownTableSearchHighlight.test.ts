// @vitest-environment jsdom
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { EditorState, type Text as CodeMirrorText } from '@codemirror/state';
import { EditorView, type DecorationSet, type WidgetType } from '@codemirror/view';
import { SearchCursor } from '@codemirror/search';

import {
  collectMarkdownTableBlocks,
  collectMarkdownTableHiddenRanges,
  findMarkdownTableAtLine,
  markdownTableDecorationField,
} from '@/components/markdown/markdownTableLivePreview';
import {
  collectDocSearchHiddenRanges,
  searchHighlightField,
} from '@/components/markdown/PlaintextEditor';
import {
  docSearchIndexOfLine,
  docSearchRangesField,
  filterVisibleDocSearchRanges,
  setDocSearchRangesEffect,
  type DocSearchRange,
} from '@/components/markdown/docSearchRanges';

const DOC = [
  'alpha outside table',
  '',
  '| Name | Status |',
  '| --- | --- |',
  '| alpha | ready |',
  '| beta | blocked |',
].join('\n');

const DOC_WITH_MERMAID = [
  'intro alpha',
  '',
  '```mermaid',
  'graph TD',
  '  A[alpha] --> B[结束]',
  '```',
  '',
  'tail alpha',
].join('\n');

const DOC_WITH_MARKUP = [
  '# alpha heading',
  '',
  '- alpha bullet',
  '',
  'plain **alpha** text with `alpha` code',
  '',
  '> alpha quote',
].join('\n');

interface TableWidgetLike extends WidgetType {
  highlights: DocSearchRange[];
  updateDOM: (dom: HTMLElement, view: EditorView, from: WidgetType) => boolean;
}

function docOf(doc = DOC): CodeMirrorText {
  return EditorState.create({ doc }).doc;
}

function findMatches(query: string, doc: CodeMirrorText): DocSearchRange[] {
  const cursor = new SearchCursor(doc, query, 0, doc.length, (s) => s.toLowerCase());
  const out: DocSearchRange[] = [];
  while (!cursor.next().done) {
    out.push({ from: cursor.value.from, to: cursor.value.to, active: false });
  }
  return out;
}

function visibleMatches(query: string, doc: CodeMirrorText = docOf()): DocSearchRange[] {
  return filterVisibleDocSearchRanges(
    findMatches(query, doc),
    collectDocSearchHiddenRanges(doc, true),
  );
}

function mountView(doc = DOC): EditorView {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [docSearchRangesField, markdownTableDecorationField, searchHighlightField],
    }),
    parent: host,
  });
  view.requestMeasure();
  return view;
}

function readTableWidget(view: EditorView): { dom: HTMLElement; widget: TableWidgetLike } {
  const decorations = view.state.field(markdownTableDecorationField) as DecorationSet;
  let widget: TableWidgetLike | undefined;
  decorations.between(0, view.state.doc.length, (_from, _to, decoration) => {
    if (!widget) widget = decoration.spec.widget as TableWidgetLike;
  });
  if (!widget) throw new Error('expected exactly one markdown table widget');
  const dom = view.dom.querySelector('.cm-md-table-widget') as HTMLElement | null;
  if (!dom) throw new Error('expected .cm-md-table-widget in editor DOM');
  return { dom, widget };
}

function dispatchRanges(view: EditorView, ranges: DocSearchRange[]): void {
  view.dispatch({ effects: setDocSearchRangesEffect.of(ranges) });
  view.requestMeasure();
}

describe('markdown table hidden ranges (search visibility)', () => {
  it('renders single-dash delimiters and keeps dashes in data cells searchable', ({ onTestFinished }) => {
    const view = mountView('| **名词** | **说明** | **备注** |\n|-|-|-|\n| demo | demo | demo |\n| - | - | - |');
    onTestFinished(() => view.destroy());
    const { dom } = readTableWidget(view);
    expect(Array.from(dom.querySelectorAll('th strong'), (cell) => cell.textContent))
      .toEqual(['名词', '说明', '备注']);
    const doc = view.state.doc;
    expect(visibleMatches('-', doc).map((match) => doc.lineAt(match.from).number)).toEqual([4, 4, 4]);
  });

  it('excludes structural characters but keeps every cell text', () => {
    const doc = docOf();
    const hidden = collectMarkdownTableHiddenRanges(doc);
    const tableFrom = doc.line(3).from;
    const tableTo = doc.line(6).to;
    const isHidden = (from: number, to: number) =>
      hidden.some((span) => from < span.to && to > span.from);

    expect(isHidden(tableFrom, tableFrom + 1)).toBe(true);
    const tableStart = DOC.indexOf('| Name');
    for (const needle of ['Name', 'Status', 'alpha', 'ready', 'beta', 'blocked']) {
      const at = DOC.indexOf(needle, tableStart);
      expect(isHidden(at, at + needle.length)).toBe(false);
    }
    const separator = doc.line(4);
    expect(isHidden(separator.from, separator.to)).toBe(true);
    for (const span of hidden) {
      expect(span.from).toBeGreaterThanOrEqual(tableFrom);
      expect(span.to).toBeLessThanOrEqual(tableTo);
    }
  });

  it('drops separator matches from the hit count but keeps cell matches', () => {
    expect(visibleMatches('---')).toEqual([]);
    expect(visibleMatches('alpha')).toHaveLength(2);
  });

  it('keeps every match when the document has no markdown table', () => {
    const doc = docOf('plain text without tables');
    expect(collectMarkdownTableHiddenRanges(doc)).toEqual([]);
    expect(visibleMatches('plain', doc)).toHaveLength(1);
  });
});

describe('search only matches text the user can see', () => {
  it('does not pair a literal closing marker with a later strong opening', ({ onTestFinished }) => {
    const rows = [
      '\\**literal** and **real**',
      '\\**foo ** and **real**',
      '\\**foo\t** and **real**',
      '\\**literal and **real**',
      '\\**字面**和**real**',
      '\\**字面\\**和**real**',
    ];
    const view = mountView(['| h1 | h2 |', '| --- | --- |', ...rows.map((s) => '| ' + s + ' | tail |')].join('\n'));
    onTestFinished(() => view.destroy());

    const { dom } = readTableWidget(view);
    const cells = Array.from(dom.querySelectorAll('tbody td:first-child'));
    expect(cells.map((cell) => cell.textContent)).toEqual([
      '\\**literal** and real', '\\**foo ** and real', '\\**foo\t** and real',
      '\\**literal and real', '\\**字面**和real', '\\**字面\\**和real',
    ]);
    expect(cells.map((cell) => cell.querySelector('strong')?.textContent)).toEqual(Array(rows.length).fill('real'));
  });

  it('renders escaped backticks literally without claiming a later code span', ({ onTestFinished }) => {
    const source = '\\`literal\\` and `real code`';
    const sourceWithOneEscapedTick = '\\`literal and `real code`';
    const view = mountView(`| h1 | h2 |\n| --- | --- |\n| ${source} | tail |\n| ${sourceWithOneEscapedTick} | tail |`);
    onTestFinished(() => view.destroy());

    const { dom } = readTableWidget(view);
    const cells = Array.from(dom.querySelectorAll('tbody td:first-child'));
    expect(cells[0].textContent).toBe('\\`literal\\` and real code');
    expect(cells[1].textContent).toBe('\\`literal and real code');
    for (const cell of cells) {
      expect(cell.querySelectorAll('code')).toHaveLength(1);
      expect(cell.querySelector('code')?.textContent).toBe('real code');
    }
  });

  it('drops mermaid block matches because the figure cannot be highlighted', () => {
    const doc = docOf(DOC_WITH_MERMAID);
    expect(findMatches('alpha', doc)).toHaveLength(3);
    const visible = visibleMatches('alpha', doc);
    expect(visible).toHaveLength(2);
    for (const range of visible) {
      expect(doc.lineAt(range.from).text).toContain('alpha');
    }
    expect(visibleMatches('开始', doc)).toEqual([]);
  });

  it('drops concealed markdown markers but keeps the text around them', () => {
    const doc = docOf(DOC_WITH_MARKUP);
    expect(visibleMatches('#', doc)).toEqual([]);
    expect(visibleMatches('> ', doc)).toEqual([]);
    expect(visibleMatches('**', doc)).toEqual([]);
    expect(visibleMatches('`', doc)).toEqual([]);
    expect(visibleMatches('alpha', doc)).toHaveLength(5);
  });

  it('drops table structure and cell-level inline markers, keeps cell words', () => {
    const doc = docOf(
      [
        '| h1 | h2 |',
        '| :--- | ---: |',
        '| **x** | y |',
        '| a \\| b | `c` |',
        '| <br> d | e |',
      ].join('\n'),
    );
    expect(visibleMatches('-', doc)).toEqual([]);
    expect(visibleMatches(':', doc)).toEqual([]);
    expect(visibleMatches('**', doc)).toEqual([]);
    expect(visibleMatches('`', doc)).toEqual([]);
    expect(visibleMatches('<br>', doc)).toEqual([]);
    expect(visibleMatches('x', doc)).toHaveLength(1);
    expect(visibleMatches('y', doc)).toHaveLength(1);
    expect(visibleMatches('c', doc)).toHaveLength(1);
    expect(visibleMatches('e', doc)).toHaveLength(1);
    expect(visibleMatches('\\|', doc)).toEqual([]);
    expect(visibleMatches('\\', doc)).toEqual([]);
    expect(visibleMatches('|', doc)).toHaveLength(1);
  });

  it('highlights visible pipes and text after them without showing the table escapes', ({ onTestFinished }) => {
    const source = [
      '| left\\|right | Note |',
      '| --- | --- |',
      '| **X\\|Y** and `one\\|two` | path\\\\\\|end |',
      '| **A\\\\\\|B** and `c\\\\\\|d` | dir\\\\\\\\\\|end |',
    ].join('\n');
    const view = mountView(source);
    onTestFinished(() => view.destroy());
    const doc = view.state.doc;
    const marks = () => Array.from(view.dom.querySelectorAll('.cm-md-table-widget .cm-doc-search-match'), node => node.textContent);
    const cells = view.dom.querySelectorAll('td');
    expect(view.dom.querySelector('th')?.textContent).toBe('left|right');
    expect(cells[0].querySelector('strong')?.textContent).toBe('X|Y');
    expect(cells[0].querySelector('code')?.textContent).toBe('one|two');
    expect(cells[1].textContent).toBe('path\\|end');
    expect(cells[2].querySelector('strong')?.textContent).toBe('A\\|B');
    expect(cells[2].querySelector('code')?.textContent).toBe('c\\|d');
    expect(cells[3].textContent).toBe('dir\\\\|end');
    expect(visibleMatches('\\', doc)).toHaveLength(5);
    dispatchRanges(view, visibleMatches('\\', doc));
    expect(marks()).toEqual(['\\', '\\', '\\', '\\', '\\']);
    dispatchRanges(view, visibleMatches('\\\\', doc));
    expect(marks()).toEqual(['\\\\']);
    expect(visibleMatches('\\\\\\', doc)).toEqual([]);
    dispatchRanges(view, visibleMatches('path\\', doc));
    expect(marks()).toEqual(['path\\']);
    dispatchRanges(view, visibleMatches('dir\\\\', doc));
    expect(marks()).toEqual(['dir\\\\']);
    dispatchRanges(view, visibleMatches('|', doc));
    expect(marks()).toEqual(['|', '|', '|', '|', '|', '|', '|']);
    dispatchRanges(view, visibleMatches('two', doc));
    expect(marks()).toEqual(['two']);
    dispatchRanges(view, visibleMatches('end', doc));
    expect(marks()).toEqual(['end', 'end']);
    expect(view.state.doc.toString()).toBe(source);
  });

  it('matches non-overlapping multi-backslash queries only across visible leading backslashes', ({ onTestFinished }) => {
    const source = [
      '| Cell | Note |',
      '| --- | --- |',
      '| raw\\\\\\\\\\\\\\|tail | ok |',
    ].join('\n');
    const view = mountView(source);
    onTestFinished(() => view.destroy());
    const doc = view.state.doc;
    const marks = () => Array.from(view.dom.querySelectorAll('.cm-md-table-widget .cm-doc-search-match'), node => node.textContent);
    expect(view.dom.querySelector('td')?.textContent).toBe('raw\\\\\\|tail');
    expect(visibleMatches('\\', doc)).toHaveLength(3);
    dispatchRanges(view, visibleMatches('\\\\', doc));
    expect(marks()).toEqual(['\\\\']);
    dispatchRanges(view, visibleMatches('\\\\\\', doc));
    expect(marks()).toEqual(['\\\\\\']);
    expect(visibleMatches('\\\\\\\\', doc)).toEqual([]);
    dispatchRanges(view, visibleMatches('raw\\\\\\', doc));
    expect(marks()).toEqual(['raw\\\\\\']);
    dispatchRanges(view, visibleMatches('|tail', doc));
    expect(marks()).toEqual(['|tail']);
  });

  it('stays linear on cells with long backslash runs not followed by pipes', ({ onTestFinished }) => {
    const longBackslashes = '\\'.repeat(40_000);
    const source = [
      '| Key | Value |',
      '| --- | --- |',
      `| ${longBackslashes}x | ${longBackslashes}x\\|y |`,
    ].join('\n');
    const view = mountView(source);
    onTestFinished(() => view.destroy());
    const cells = view.dom.querySelectorAll('td');
    expect(cells[0].textContent).toBe(`${longBackslashes}x`);
    expect(cells[1].textContent).toBe(`${longBackslashes}x|y`);
    expect(visibleMatches('x', view.state.doc)).toHaveLength(2);
    expect(visibleMatches('|', view.state.doc)).toHaveLength(1);
  });

  it('leaves non-mermaid fenced code alone', () => {
    const doc = docOf(['```js', 'const alpha = 1;', '```', '', 'alpha tail'].join('\n'));
    expect(visibleMatches('alpha', doc)).toHaveLength(2);
  });

  it('drops cells beyond the rendered column count', () => {
    const doc = docOf(['| h1 | h2 |', '| --- | --- |', '| a | b | c |', '| d | e | f |'].join('\n'));
    expect(visibleMatches('c', doc)).toEqual([]);
    expect(visibleMatches('f', doc)).toEqual([]);
    expect(visibleMatches('a', doc)).toHaveLength(1);
    expect(visibleMatches('b', doc)).toHaveLength(1);
  });

  it.each(['```', '~~~'])('keeps table examples inside %s fences literal and searchable', (fence) => {
    const example = '| A | B |\n| --- | --- |\n| x | y |';
    const view = mountView([fence + 'markdown', example, fence, example].join('\n'));
    onTestFinished(() => view.destroy());
    const doc = view.state.doc;
    expect(view.dom.querySelectorAll('.cm-md-table-widget')).toHaveLength(1);
    expect(findMarkdownTableAtLine(view, 3)).toBeNull();
    expect(findMarkdownTableAtLine(view, 8)?.from).toBe(doc.line(6).from);
    expect(visibleMatches('---', doc).map(hit => doc.lineAt(hit.from).number)).toEqual([3, 3]);
    view.dispatch({ changes: [
      { from: 0, to: doc.line(2).from },
      { from: doc.line(5).from, to: doc.line(5).to },
    ] });
    expect(findMarkdownTableAtLine(view, 1)?.from).toBe(0);
    expect(view.dom.querySelectorAll('.cm-md-table-widget')).toHaveLength(2);
  });

  it('stays linear on documents full of pipes that are not tables', ({ onTestFinished }) => {
    const lines: string[] = [];
    for (let index = 0; index < 200; index++) lines.push(`| pipe line ${index} | tail`);
    const doc = docOf(lines.join('\n'));
    const readLine = vi.spyOn(doc, 'line');
    onTestFinished(() => readLine.mockRestore());
    expect(collectMarkdownTableBlocks(doc)).toEqual([]);
    expect(readLine.mock.calls.length).toBeLessThan(6 * doc.lines);
    expect(visibleMatches('pipe', doc)).toHaveLength(200);
  });

  it('never filters anything for non-markdown documents', () => {
    const doc = docOf(['# alpha', '- alpha', '```mermaid', 'graph TD', '```'].join('\n'));
    expect(collectDocSearchHiddenRanges(doc, false)).toEqual([]);
    expect(visibleMatches('alpha', doc)).toHaveLength(2);
  });
});

it('inserts a row directly below the table header and places the caret in the same column', () => {
  const view = mountView();
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0);
    return 0;
  });
  try {
    const header = view.dom.querySelector<HTMLTableCellElement>('thead th:nth-child(2)')!;
    header.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    view.dom.querySelector<HTMLButtonElement>('button[data-action="add-row-below"]')!.click();

    const [table] = collectMarkdownTableBlocks(view.state.doc);
    expect(table.model.rows.map((row) => row.map((cell) => cell.text))).toEqual([
      ['', ''], ['alpha', 'ready'], ['beta', 'blocked'],
    ]);
    const newCell = view.dom.querySelector<HTMLTableCellElement>('tbody tr:first-child td:nth-child(2)')!;
    expect(newCell.contains(window.getSelection()?.focusNode ?? null)).toBe(true);
  } finally {
    frame.mockRestore();
    view.destroy();
  }
});

describe('markdown table widget search highlight', () => {
  it('highlights matches inside table cells, not just in the body text', () => {
    const view = mountView();
    const ranges = visibleMatches('alpha');
    expect(ranges).toHaveLength(2);
    dispatchRanges(view, ranges);

    const bodyMarks = view.dom.querySelectorAll('.cm-content > .cm-line .cm-doc-search-match');
    const widgetMarks = view.dom.querySelectorAll('.cm-md-table-widget .cm-doc-search-match');
    expect(bodyMarks).toHaveLength(1);
    expect(widgetMarks).toHaveLength(1);
    expect(widgetMarks[0].textContent).toBe('alpha');
    expect(widgetMarks[0].closest('td, th')?.getAttribute('data-source-text')).toBe('alpha');
    view.destroy();
  });

  it('keeps the active match distinguishable inside cells', () => {
    const view = mountView();
    const ranges = visibleMatches('alpha');
    dispatchRanges(
      view,
      ranges.map((range, index) => ({ ...range, active: index === 1 })),
    );

    const active = view.dom.querySelectorAll('.cm-md-table-widget .cm-doc-search-active');
    expect(active).toHaveLength(1);
    expect(active[0].textContent).toBe('alpha');
    view.destroy();
  });

  it('paints highlighted cell text that still serializes back to the source', () => {
    const view = mountView();
    dispatchRanges(view, visibleMatches('alpha'));

    const cell = view.dom.querySelector('.cm-md-table-widget td') as HTMLTableCellElement;
    expect(cell.textContent).toBe(cell.dataset.sourceText);
    view.destroy();
  });

  it('hands the widget the matches inside its own source range', () => {
    const view = mountView();
    const ranges = visibleMatches('alpha');
    dispatchRanges(view, ranges);

    const { widget } = readTableWidget(view);
    const doc = docOf();
    expect(widget.highlights).toHaveLength(1);
    expect(doc.sliceString(widget.highlights[0].from, widget.highlights[0].to)).toBe('alpha');
    expect(doc.lineAt(widget.highlights[0].from).number).toBe(5);
    view.destroy();
  });

  it('repaints in place when the query changes, without dropping cell DOM', () => {
    const view = mountView();
    dispatchRanges(view, visibleMatches('alpha'));
    const cell = view.dom.querySelector('.cm-md-table-widget td') as HTMLTableCellElement;

    dispatchRanges(view, visibleMatches('ready'));

    expect(view.dom.querySelector('.cm-md-table-widget td')).toBe(cell);
    expect(view.dom.querySelector('.cm-md-table-widget .cm-doc-search-match')?.textContent).toBe(
      'ready',
    );
    expect(cell.textContent).toBe('alpha');
    view.destroy();
  });

  it('leaves the cell being edited untouched so typing is not interrupted', () => {
    const view = mountView();
    dispatchRanges(view, visibleMatches('alpha'));
    const cell = view.dom.querySelector('.cm-md-table-widget td') as HTMLTableCellElement;

    cell.tabIndex = -1;
    cell.focus();
    cell.textContent = 'alpha edited';
    dispatchRanges(view, visibleMatches('lpha'));
    view.requestMeasure();

    expect(cell.textContent).toBe('alpha edited');
    expect(cell.dataset.searchHighlights).toBe('1:5');
    cell.blur();
    view.destroy();
  });
});

describe('docSearchIndexOfLine (project-search jump target)', () => {
  const DOC_WITH_HIDDEN_HIT = [
    '```mermaid',
    'graph TD',
    '  A[alpha] --> B[x]',
    '```',
    '',
    'alpha one',
    'alpha two',
    'alpha three',
    'alpha target',
  ].join('\n');

  it('counts only visible hits, so a hidden earlier hit does not offset the target', () => {
    const doc = docOf(DOC_WITH_HIDDEN_HIT);
    const visible = visibleMatches('alpha', doc);
    const lineOf = (from: number) => doc.lineAt(from).number;

    expect(visible).toHaveLength(4);
    expect(doc.lineAt(visible[0].from).number).toBe(6);
    expect(doc.lineAt(visible[3].from).number).toBe(9);

    expect(docSearchIndexOfLine(visible, lineOf, 9)).toBe(3);
    const linesBeforeTarget = DOC_WITH_HIDDEN_HIT.split(/\r?\n/).slice(0, 8);
    const sourceCount = linesBeforeTarget
      .join('\n')
      .toLowerCase()
      .split('alpha').length - 1;
    expect(sourceCount).toBe(4);
    expect(sourceCount).toBeGreaterThanOrEqual(visible.length);
  });

  it('returns 0 when no visible match is on or after the line', () => {
    const doc = docOf(DOC_WITH_MERMAID);
    const visible = visibleMatches('alpha', doc);
    const lineOf = (from: number) => doc.lineAt(from).number;
    expect(docSearchIndexOfLine(visible, lineOf, 99)).toBe(0);
    expect(docSearchIndexOfLine([], lineOf, 1)).toBe(0);
  });
});
