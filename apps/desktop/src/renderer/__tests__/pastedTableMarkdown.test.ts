// @vitest-environment jsdom
import katex from 'katex';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';

import { pastedTableToMarkdown } from '../components/new-chat/pastedTableMarkdown';

function parseGfmTable(markdown: string) {
  const tree = unified().use(remarkParse).use(remarkGfm, { singleTilde: false }).parse(markdown);
  return tree.children;
}

describe('pastedTableToMarkdown', () => {
  it('converts a standard HTML table using the first row as the Markdown header', () => {
    const html = [
      '<table>',
      '<thead><tr><th>Item</th><th>Qty</th><th>Price</th></tr></thead>',
      '<tbody>',
      '<tr><td>Apple</td><td>3</td><td>12</td></tr>',
      '<tr><td>Pear</td><td>5</td><td>15</td></tr>',
      '</tbody>',
      '</table>',
    ].join('');

    const md = pastedTableToMarkdown(html, 'Item\tQty\tPrice\nApple\t3\t12\nPear\t5\t15');
    expect(md).toBe(
      [
        '| Item | Qty | Price |',
        '| --- | --- | --- |',
        '| Apple | 3 | 12 |',
        '| Pear | 5 | 15 |',
      ].join('\n'),
    );

    const blocks = parseGfmTable(md!);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('table');
  });

  it('converts a single-row multi-column table and an all-td table without thead', () => {
    const singleRow = '<table><tr><td>Metric</td><td>Value</td><td>Unit</td></tr></table>';
    expect(pastedTableToMarkdown(singleRow)).toBe(
      ['| Metric | Value | Unit |', '| --- | --- | --- |'].join('\n'),
    );

    const noThead =
      '<table><tbody><tr><td>Name</td><td>Score</td></tr><tr><td>Lin</td><td>98</td></tr></tbody></table>';
    expect(pastedTableToMarkdown(noThead)).toBe(
      ['| Name | Score |', '| --- | --- |', '| Lin | 98 |'].join('\n'),
    );
  });

  it('handles realistic spreadsheet clipboard HTML structures', () => {
    const fragmentWithColgroup = [
      '<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8">',
      '<style>td { border: 1px solid #d0d0d0; }</style></head>',
      '<body><table><colgroup><col width="80"><col width="100"></colgroup>',
      '<tbody><!--StartFragment-->',
      '<tr><td>Region</td><td>Target</td></tr>',
      '<tr><td>North</td><td>420</td></tr>',
      '<!--EndFragment--></tbody></table></body></html>',
    ].join('');
    expect(pastedTableToMarkdown(fragmentWithColgroup)).toBe(
      ['| Region | Target |', '| --- | --- |', '| North | 420 |'].join('\n'),
    );

    const wrappedWithStyleAndCustomOrigin = [
      '<meta charset="utf-8">',
      '<sheet-html-origin><style type="text/css">td { color: #111; }</style>',
      '<table cellspacing="0" cellpadding="0"><tbody>',
      '<tr><td><span>Owner</span></td><td><span>Stage</span></td></tr>',
      '<tr><td><span>Ava</span></td><td><span>Done</span></td></tr>',
      '</tbody></table></sheet-html-origin>',
    ].join('');
    expect(pastedTableToMarkdown(wrappedWithStyleAndCustomOrigin)).toBe(
      ['| Owner | Stage |', '| --- | --- |', '| Ava | Done |'].join('\n'),
    );

    const paragraphWrappedCells = [
      '<html><head><meta charset="utf-8"><style>table { border-collapse: collapse; }</style></head>',
      '<body><div><table><tbody>',
      '<tr><td><p>Code</p></td><td><p>Note</p></td></tr>',
      '<tr><td><p>A-01</p></td><td><p>Ready</p></td></tr>',
      '</tbody></table></div></body></html>',
    ].join('');
    expect(pastedTableToMarkdown(paragraphWrappedCells)).toBe(
      ['| Code | Note |', '| --- | --- |', '| A-01 | Ready |'].join('\n'),
    );
  });

  it('escapes pipes including pre-escaped backslash-pipe sequences', () => {
    const html = [
      '<table>',
      '<tr><td>Expr</td><td>Raw</td></tr>',
      '<tr><td>a | b</td><td>x\\|y</td></tr>',
      '<tr><td>c\\</td><td>m\\\\|n</td></tr>',
      '</table>',
    ].join('');

    const md = pastedTableToMarkdown(html);
    expect(md).toBe(
      [
        '| Expr | Raw |',
        '| --- | --- |',
        '| a \\| b | x\\\\\\|y |',
        '| c\\ | m\\\\\\\\\\|n |',
      ].join('\n'),
    );

    const blocks = parseGfmTable(md!);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe('table');
  });

  it('normalizes in-cell line breaks into single spaces that render safely under skipHtml GFM', () => {
    const html = [
      '<table>',
      '<tr><td>Task</td><td>Details</td></tr>',
      '<tr><td>Build<br>Release</td><td><p>Step 1</p><p>Step 2</p></td></tr>',
      '<tr><td>Check</td><td><div>Line A</div><div>Line B<br/>Line C</div></td></tr>',
      '</table>',
    ].join('');

    const md = pastedTableToMarkdown(html);
    expect(md).toBe(
      [
        '| Task | Details |',
        '| --- | --- |',
        '| Build Release | Step 1 Step 2 |',
        '| Check | Line A Line B Line C |',
      ].join('\n'),
    );
    expect(md).not.toContain('<br');
  });

  it('treats hr and consecutive aside elements as separators inside cells', () => {
    const html = [
      '<table>',
      '<tr><th>Metric</th><th>Notes</th></tr>',
      '<tr><td>10<hr>20</td><td><aside>Alpha</aside><aside>Beta</aside></td></tr>',
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      ['| Metric | Notes |', '| --- | --- |', '| 10 20 | Alpha Beta |'].join('\n'),
    );
  });

  it.each([
    ['aside', '<aside>First</aside><aside>Second</aside>'],
    ['main', '<main>First</main><main>Second</main>'],
    ['nav', '<nav>First</nav><nav>Second</nav>'],
    ['address', '<address>First</address><address>Second</address>'],
    ['figure and figcaption', '<figure>First<figcaption>Second</figcaption></figure>'],
    ['dl', 'First<dl><dt>Second</dt></dl>'],
    ['ul', 'First<ul><li>Second</li></ul>'],
    ['ol', 'First<ol><li>Second</li></ol>'],
    ['menu', 'First<menu><li>Second</li></menu>'],
    ['open details and summary', '<details open><summary>First</summary>Second</details>'],
    ['fieldset and legend', '<fieldset><legend>First</legend>Second</fieldset>'],
    ['hgroup', '<hgroup>First</hgroup><hgroup>Second</hgroup>'],
    ['search', '<search>First</search><search>Second</search>'],
    ['open dialog', '<dialog open>First</dialog><dialog open>Second</dialog>'],
    ['center', '<center>First</center><center>Second</center>'],
    ['block-styled span', '<span style="display: block">First</span><span style="display:block">Second</span>'],
  ])('separates block-level cell content for %s without concatenating values', (_label, cellHtml) => {
    const html = `<table><tr><th>Col 1</th><th>Col 2</th></tr><tr><td>${cellHtml}</td><td>Ok</td></tr></table>`;
    expect(pastedTableToMarkdown(html)).toBe(
      ['| Col 1 | Col 2 |', '| --- | --- |', '| First Second | Ok |'].join('\n'),
    );
  });

  it('does not insert extra spaces between adjacent inline elements', () => {
    const html = [
      '<table>',
      '<tr><th>Code</th><th>Label</th></tr>',
      '<tr><td><span>Q</span><b>1</b><code>x</code></td><td><i>foo</i><em>bar</em><strong>baz</strong></td></tr>',
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      ['| Code | Label |', '| --- | --- |', '| Q1x | foobarbaz |'].join('\n'),
    );
  });

  it('places merged cell text in the top-left slot and leaves spanned slots empty without shifting', () => {
    const html = [
      '<table>',
      '<tr><th colspan="2">Quarter 1</th><th>Quarter 2</th></tr>',
      '<tr><td>Jan</td><td>Feb</td><td>Apr</td></tr>',
      '<tr><td rowspan="2" colspan="2">Combined</td><td>May</td></tr>',
      '<tr><td>Jun</td></tr>',
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      [
        '| Quarter 1 |  | Quarter 2 |',
        '| --- | --- | --- |',
        '| Jan | Feb | Apr |',
        '| Combined |  | May |',
        '|  |  | Jun |',
      ].join('\n'),
    );
  });

  it('clamps rowspan to section bounds and handles rowspan=0 without inventing extra rows', () => {
    const html = [
      '<table>',
      '<thead><tr><th>Group</th><th>Member</th></tr></thead>',
      '<tbody>',
      '<tr><td rowspan="0">Core</td><td>Lin</td></tr>',
      '<tr><td>Kai</td></tr>',
      '</tbody>',
      '<tfoot><tr><td>Total</td><td>2</td></tr></tfoot>',
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      [
        '| Group | Member |',
        '| --- | --- |',
        '| Core | Lin |',
        '|  | Kai |',
        '| Total | 2 |',
      ].join('\n'),
    );
  });

  it('pads jagged rows to the widest column count and preserves empty rows and columns', () => {
    const html = [
      '<table>',
      '<tr><td>A</td><td></td></tr>',
      '<tr><td></td><td></td><td></td></tr>',
      '<tr><td>1</td><td>&nbsp;</td><td>3</td></tr>',
      '<tr><td>4</td></tr>',
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      [
        '| A |  |  |',
        '| --- | --- | --- |',
        '|  |  |  |',
        '| 1 |  | 3 |',
        '| 4 |  |  |',
      ].join('\n'),
    );
  });

  it('preserves HTTP and HTTPS link destinations in Markdown cells', () => {
    const html = [
      '<table><tr><th>Metric</th><th>Link</th></tr>',
      '<tr><td>Report</td><td><a href=https://example.com/report>Report</a></td></tr>',
      '<tr><td>Query</td><td><a href="https://example.com/report?year=2026&amp;sort=asc">Query</a></td></tr>',
      '<tr><td>Filter</td><td><a href="http://example.com/report)?filter=a|b&amp;page=2">[a|b]</a></td></tr>',
      '<tr><td>Other</td><td><a href="/report">Relative</a> <a href="mailto:qa@example.com">Email</a></td></tr>',
      '</table>',
    ].join('');

    const markdown = pastedTableToMarkdown(html);
    expect(markdown).toContain('| Report | [Report](https://example.com/report) |');
    expect(markdown).toContain('| Query | [Query](https://example.com/report?year=2026&sort=asc) |');
    expect(markdown).toContain('| Other | Relative Email |');
    expect(parseGfmTable(markdown!)).toMatchObject([
      {
        type: 'table',
        children: [
          expect.anything(),
          expect.anything(),
          expect.anything(),
          {
            children: [
              expect.anything(),
              {
                children: [
                  {
                    type: 'link',
                    url: 'http://example.com/report)?filter=a|b&page=2',
                    children: [{ type: 'text', value: '[a|b]' }],
                  },
                ],
              },
            ],
          },
          expect.anything(),
        ],
      },
    ]);
  });

  it('keeps whitespace at the edges of a web link label between adjacent cell text', () => {
    const html =
      '<table><tr><th>Name</th><th>Link</th></tr>' +
      '<tr><td>Report</td><td>Go<a href="https://example.com/report"> here </a>now</td></tr>' +
      '<tr><td>Details</td><td>See<a href="https://example.com/report"><br>details<br></a>below</td></tr></table>';

    const markdown = pastedTableToMarkdown(html);
    expect(markdown).toContain('| Report | Go [here](https://example.com/report) now |');
    expect(markdown).toContain('| Details | See [details](https://example.com/report) below |');
  });

  it('keeps backslashes before a pipe in the rendered web link label and destination', () => {
    const html =
      '<table><tr><th>Name</th><th>Link</th></tr>' +
      '<tr><td>Report</td><td><a href="https://example.com/report?filter=x\\|y">x\\|y\\\\|z</a></td></tr></table>';

    expect(parseGfmTable(pastedTableToMarkdown(html)!)).toMatchObject([
      {
        type: 'table',
        children: [
          expect.anything(),
          {
            children: [
              expect.anything(),
              {
                children: [
                  {
                    type: 'link',
                    url: 'https://example.com/report?filter=x\\|y',
                    children: [{ type: 'text', value: 'x\\|y\\\\|z' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ]);
  });

  it('keeps literal exclamation marks before a web link from becoming image syntax', () => {
    const html =
      '<table><tr><th>Name</th><th>Link</th></tr>' +
      '<tr><td>Plain</td><td>!<a href="https://example.com/report">Read</a></td></tr>' +
      '<tr><td>Escaped</td><td><span>\\</span>!<a href="https://example.com/report">Read</a></td></tr>' +
      '<tr><td>Separated</td><td>!<a href="https://example.com/report"> Read</a></td></tr></table>';
    const link = {
      type: 'link',
      url: 'https://example.com/report',
      children: [{ type: 'text', value: 'Read' }],
    };

    expect(parseGfmTable(pastedTableToMarkdown(html)!)).toMatchObject([
      {
        type: 'table',
        children: [
          expect.anything(),
          { children: [expect.anything(), { children: [{ type: 'text', value: '!' }, link] }] },
          { children: [expect.anything(), { children: [{ type: 'text', value: '!' }, link] }] },
          { children: [expect.anything(), { children: [{ type: 'text', value: '! ' }, link] }] },
        ],
      },
    ]);
  });

  it('preserves literal backslashes immediately before a web link across inline nodes', () => {
    const href = 'https://example.com/report';
    const html =
      '<table><tr><th>Name</th><th>Link</th></tr>' +
      '<tr><td>Single</td><td>path\\<a href="' + href + '">Read</a></td></tr>' +
      '<tr><td>Split</td><td>path\\<span>\\</span><span>\\</span><a href="' + href + '">Read</a></td></tr>' +
      '<tr><td>Double</td><td>path\\\\<a href="' + href + '">Read</a></td></tr></table>';
    const link = { type: 'link', url: href, children: [{ type: 'text', value: 'Read' }] };

    expect(parseGfmTable(pastedTableToMarkdown(html)!)).toMatchObject([
      {
        type: 'table',
        children: [
          expect.anything(),
          { children: [expect.anything(), { children: [{ type: 'text', value: 'path\\' }, link] }] },
          { children: [expect.anything(), { children: [{ type: 'text', value: 'path\\\\\\' }, link] }] },
          { children: [expect.anything(), { children: [{ type: 'text', value: 'path\\\\' }, link] }] },
        ],
      },
    ]);
  });

  it('round-trips a web link with a long backslash run in the query', () => {
    const href = 'https://example.com/report?filter=' + '\\'.repeat(20_000) + 'end';
    const html = '<table><tr><th>Name</th><th>Link</th></tr>' +
      '<tr><td>Report</td><td><a href="' + href + '">Read</a></td></tr></table>';

    expect(parseGfmTable(pastedTableToMarkdown(html)!)).toMatchObject([
      {
        type: 'table',
        children: [
          expect.anything(),
          { children: [expect.anything(), { children: [{ type: 'link', url: href }] }] },
        ],
      },
    ]);
  });

  it('preserves deep links, project paths, and chat KaTeX cell content cleanly', () => {
    const sessionHref = 'xdt-maker://session/ee59672a-5591-48a7-a44d-aa97e3808c64';
    const projectHref = 'xdt-maker://project/%2FUsers%2Fdemo%2Frepo';
    const radicalHtml = katex.renderToString('\\sqrt{x^2 + 1}');
    expect(radicalHtml).toContain('<svg');
    const mathmlCopy =
      '<math><semantics><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><annotation encoding="application/x-tex">a + b</annotation></semantics></math>';
    const html = [
      '<table>',
      '<tr><th>Kind</th><th>Value</th></tr>',
      `<tr><td>Session</td><td><a href="${sessionHref}">Fix | crash</a></td></tr>`,
      `<tr><td>Project</td><td><a href="${projectHref}">${projectHref}</a></td></tr>`,
      '<tr><td>Path</td><td>/Users/demo/repo/src/index.ts</td></tr>',
      `<tr><td>Formula</td><td>${katex.renderToString('E = mc^2')}<span data-cindy-message-addition="true">extra</span></td></tr>`,
      `<tr><td>Radical</td><td>${radicalHtml}</td></tr>`,
      `<tr><td>MathML</td><td>${mathmlCopy}</td></tr>`,
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      [
        '| Kind | Value |',
        '| --- | --- |',
        `| Session | [Fix \\| crash](${sessionHref}) |`,
        `| Project | ${projectHref} |`,
        '| Path | /Users/demo/repo/src/index.ts |',
        '| Formula | E = mc^2 |',
        '| Radical | \\sqrt{x^2 + 1} |',
        '| MathML | a + b |',
      ].join('\n'),
    );
  });

  it('ignores data-cindy-original-cell attributes and extracts only visible cell text', () => {
    const html = [
      '<table>',
      '<tr><th>Item</th><th>Count</th></tr>',
      '<tr><td>Apples</td><td data-cindy-original-cell="substituted value">42</td></tr>',
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      ['| Item | Count |', '| --- | --- |', '| Apples | 42 |'].join('\n'),
    );
  });

  it('does not treat print-only stylesheet rules or keyframes as hidden screen content', () => {
    const html = [
      '<style>',
      '@media only print { .screen-cell { display: none; } }',
      '@keyframes fade { from { opacity: 0; } to { opacity: 1; } }',
      'td { border: 1px solid #ccc; }',
      '</style>',
      '<table>',
      '<tr><th>Col A</th><th>Col B</th></tr>',
      '<tr><td class="screen-cell">Visible</td><td>Ok</td></tr>',
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      ['| Col A | Col B |', '| --- | --- |', '| Visible | Ok |'].join('\n'),
    );
  });

  it.each([
    ['unmatched :is selector list', '<style>:is(.other, .unused) { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td><span class="keep">Apple</span></td><td>3</td></tr></table>'],
    ['unmatched :where selector list', '<style>:where(.other, .unused) { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td><span class="keep">Apple</span></td><td>3</td></tr></table>'],
    ['unmatched :not selector list', '<style>span:not(.other, .keep) { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td><span class="keep">Apple</span></td><td>3</td></tr></table>'],
    ['non-hiding nested selector rule', '<style>table { td { border: 1px solid #ccc; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr></table>'],
    ['non-hiding declarations around nested rule', '<style>.keep { color: red; &:hover { color: blue; } font-weight: bold; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td><span class="keep">Apple</span></td><td>3</td></tr></table>'],
    ['unmatched comma attribute selector', '<style>[title="a,b"] { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td><span title="a">Apple</span></td><td>3</td></tr></table>'],
    ['unmatched ordinary comma selector list', '<style>.unused-a, .unused-b { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr></table>'],
    ['comment-wrapped spreadsheet stylesheet', '<style><!--\n.unused-hidden { display: none; }\ntd { border: 1px solid #ccc; }\n--></style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr></table>'],
  ])('still converts tables when %s does not hide any table element', (_label, html) => {
    expect(pastedTableToMarkdown(html)).toBe(
      ['| Item | Qty |', '| --- | --- |', '| Apple | 3 |'].join('\n'),
    );
  });

  it('does not execute scripts or attach parsed HTML to the active document', () => {
    const markerKey = '__cindyTablePasteScriptExecuted__';
    const win = window as unknown as Record<string, unknown>;
    delete win[markerKey];
    const bodyBefore = document.body.innerHTML;

    const html = [
      `<script>window.${markerKey} = true;</script>`,
      '<table>',
      '<tr><td>Col 1</td><td>Col 2</td></tr>',
      `<tr><td><script>window.${markerKey} = true;</script>Safe</td><td><style>.x{color:red}</style>Text</td></tr>`,
      '</table>',
    ].join('');

    expect(pastedTableToMarkdown(html)).toBe(
      ['| Col 1 | Col 2 |', '| --- | --- |', '| Safe | Text |'].join('\n'),
    );
    expect(win[markerKey]).toBeUndefined();
    expect(document.body.innerHTML).toBe(bodyBefore);
  });

  it.each([
    ['empty html with TSV plain text', '', 'A\tB\n1\t2'],
    ['plain paragraph without table', '<p>Hello world</p>', 'Hello world'],
    ['single image from browser copy image', '<meta charset="utf-8"><img src="https://example.com/photo.png">', ''],
    ['text before table', '<p>Summary:</p><table><tr><td>A</td><td>B</td></tr></table>', 'Summary:\nA\tB'],
    ['text after table', '<table><tr><td>A</td><td>B</td></tr></table><p>Note</p>', 'A\tB\nNote'],
    ['image outside table', '<img src="https://example.com/a.png"><table><tr><td>A</td><td>B</td></tr></table>', ''],
    ['multiple tables', '<table><tr><td>A</td><td>B</td></tr></table><table><tr><td>C</td><td>D</td></tr></table>', ''],
    ['nested layout table', '<table><tr><td><table><tr><td>A</td><td>B</td></tr></table></td><td>C</td></tr></table>', ''],
    ['email presentation table', '<table role="presentation"><tr><td>Nav</td><td>Body</td></tr></table>', ''],
    ['email none-role table', '<table role="none"><tr><td>Left</td><td>Right</td></tr></table>', ''],
    ['table containing embedded image', '<table><tr><td><img src="https://example.com/banner.png"></td><td>Text</td></tr></table>', ''],
    ['table containing standalone input', '<table><tr><th>Field</th><th>Value</th></tr><tr><td>Qty</td><td><input value="42"></td></tr></table>', ''],
    ['table containing textarea', '<table><tr><th>Field</th><th>Value</th></tr><tr><td>Note</td><td><textarea>hello</textarea></td></tr></table>', ''],
    ['table containing select', '<table><tr><th>Field</th><th>Value</th></tr><tr><td>Mode</td><td><select><option selected>A</option></select></td></tr></table>', ''],
    ['table containing button', '<table><tr><th>Field</th><th>Action</th></tr><tr><td>Job</td><td><button>Run</button></td></tr></table>', ''],
    ['table containing standalone svg', '<table><tr><th>Icon</th><th>Label</th></tr><tr><td><svg><rect width="8" height="8"></rect></svg></td><td>Done</td></tr></table>', ''],
    ['table containing presentation MathML without TeX annotation', '<table><tr><th>Expr</th><th>Note</th></tr><tr><td><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></td><td>Half</td></tr></table>', ''],
    ['table containing canvas', '<table><tr><th>Chart</th><th>Label</th></tr><tr><td><canvas></canvas></td><td>Trend</td></tr></table>', ''],
    ['table containing preformatted code', '<table><tr><th>Lang</th><th>Snippet</th></tr><tr><td>Py</td><td><pre>print("a  b")</pre></td></tr></table>', ''],
    ['table containing progress element', '<table><tr><th>Task</th><th>Status</th></tr><tr><td>Sync</td><td><progress value="70" max="100"></progress></td></tr></table>', ''],
    ['table containing meter element', '<table><tr><th>Disk</th><th>Usage</th></tr><tr><td>Root</td><td><meter value="0.6"></meter></td></tr></table>', ''],
    ['table containing closed details', '<table><tr><th>Item</th><th>More</th></tr><tr><td>Row</td><td><details><summary>Show</summary><p>Detail</p></details></td></tr></table>', ''],
    ['table containing closed dialog', '<table><tr><th>Item</th><th>Note</th></tr><tr><td>Row</td><td><dialog>Hidden</dialog>Visible</td></tr></table>', ''],
    ['table cell with hidden attribute child', '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span hidden>extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell with display none child', '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span style="display: none">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell with visibility hidden child', '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span style="visibility: hidden !important">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell with opacity zero child', '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span style="opacity: 0">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell with zero font-size child', '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span style="font-size: 0px">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via stylesheet rule', '<style>.is-hidden { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="is-hidden">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via comma selector list', '<style>.a, .h { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via :is selector', '<style>:is(.other, .h) { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via :where selector', '<style>:where(.other, .h) { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via :not selector', '<style>span:not(.keep, .other) { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span><span class="keep">3</span></td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via attribute value with comma', '<style>[title="a,b"] { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span title="a,b">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via comment-wrapped stylesheet rule', '<style><!--\n.h { display: none; }\n--></style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table with unparseable hiding selector', '<style>div > :bad-pseudo( { display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table with nested selector hiding rule', '<style>table { .h { display: none; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table with hiding declaration after nested block', '<style>.h { &:hover { color: red; } display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table with hiding declaration surrounding nested block', '<style>.h { color: red; &:hover { color: red; } display: none; }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via media screen rule', '<style>@media screen { .h { display: none; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via layer rule', '<style>@layer base { .h { display: none; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via supports rule', '<style>@supports (display: grid) { .h { visibility: hidden; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via mixed print and screen media rule', '<style>@media print, screen { .h { display: none; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via not print media rule', '<style>@media not print { .h { display: none; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via conditional viewport media rule', '<style>@media (max-width: 600px) { .h { display: none; } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['table cell hidden via nested at-rules', '<style>@layer a { @media screen { .h { opacity: 0; } } }</style><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span class="h">extra</span>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['hidden table row', '<table><tr><th>Item</th><th>Qty</th></tr><tr hidden><td>Apple</td><td>3</td></tr><tr><td>Pear</td><td>5</td></tr></table>', 'Item\tQty\nPear\t5'],
    ['hidden table cell', '<table><tr><th>Item</th><th>Qty</th></tr><tr><td style="display:none">Apple</td><td>3</td></tr></table>', 'Item\tQty\n3'],
    ['hidden table element', '<table style="visibility:hidden"><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr></table>', 'Item\tQty\nApple\t3'],
    ['hidden wrapper ancestor around table', '<div hidden><table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td>3</td></tr></table></div>', 'Item\tQty\nApple\t3'],
    ['table with non-empty caption', '<table><caption>Title</caption><tr><td>A</td><td>B</td></tr></table>', ''],
    ['single cell 1x1', '<table><tr><td>Only</td></tr></table>', 'Only'],
    ['single merged cell', '<table><tr><td colspan="2">Only merged</td></tr></table>', 'Only merged'],
    ['single column multiple rows', '<table><tr><td>Row 1</td></tr><tr><td>Row 2</td></tr></table>', 'Row 1\nRow 2'],
    ['all empty cells', '<table><tr><td></td><td>&nbsp;</td></tr><tr><td><br></td><td>   </td></tr></table>', ''],
    ['excessive colspan guard', '<table><tr><td colspan="500">Wide</td><td>B</td></tr></table>', ''],
  ])('returns null when clipboard content should not convert (%s)', (_label, html, text) => {
    expect(pastedTableToMarkdown(html, text)).toBeNull();
  });
});
