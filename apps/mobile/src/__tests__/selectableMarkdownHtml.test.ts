import { describe, expect, it } from 'vitest';

import { buildSelectableMarkdownHtml } from '@/session/selectableMarkdownHtml';

const DOC = [
  '# 标题',
  '',
  '第一段',
  '',
  '第二段',
].join('\n');

describe('ordinary Markdown blocks after a pipe table', () => {
  const table = '| Stage | Status |\n| --- | --- |\n| Draft | Done |';

  it.each([
    ['## Cost | Risk', '<h2>Cost | Risk</h2>'],
    ['> Compare A | B', '<blockquote>Compare A | B</blockquote>'],
    ['- Compare A | B', '<span class="list-text">Compare A | B</span>'],
    ['1. Compare A | B', '<span class="list-text">Compare A | B</span>'],
  ])('renders %s outside the preceding table', (line, expected) => {
    const body = buildSelectableMarkdownHtml(table + '\n' + line);
    expect(body.match(/<tr>/g)).toHaveLength(2);
    expect(body.slice(body.indexOf('</table>'))).toContain(expected);
  });

  it('ends a separatorless table before an unwrapped heading with a pipe', () => {
    const html = buildSelectableMarkdownHtml('Stage | Status\nDraft | Done\n## Cost | Risk');
    expect(html).toContain('</table>');
    expect(html).toContain('<h2>Cost | Risk</h2>');
  });

  it('retains pipe-delimited cells that start with Markdown markers and compact rows', () => {
    const body = buildSelectableMarkdownHtml(table + '\n| ## Cost | Risk |\nA | B\n2. Tail | Done\n-5 | Debit');
    expect(body.match(/<tr>/g)).toHaveLength(6);
    expect(body).toContain('<td>## Cost</td><td>Risk</td>');
  });
});

describe('buildSelectableMarkdownHtml 渲染态行定位', () => {
  it('带 targetLine 时每个块包 data-src-line 容器(源码起始行)', () => {
    const html = buildSelectableMarkdownHtml(DOC, { targetLine: 3 });
    expect(html).toContain('<div data-src-line="0"><h1>');
    expect(html).toContain('<div data-src-line="2"><p>');
    expect(html).toContain('<div data-src-line="4"><p>');
  });

  it('无 targetLine 时保持原 HTML 结构(不包 data-src-line 容器)', () => {
    expect(buildSelectableMarkdownHtml(DOC)).not.toContain('data-src-line');
  });

  it('targetLine 注入定位脚本(1-based → 0-based),并带闪两下即移除的高亮', () => {
    const html = buildSelectableMarkdownHtml(DOC, { targetLine: 5 });
    expect(html).toContain('n<=4');
    expect(html).toContain('xdt-line-flash');
    expect(html).toContain('ease-in-out 2;');
    expect(html).toContain("addEventListener('animationend'");
    expect(html).toContain('classList.remove');
  });

  it('adds an exact rendered row anchor even when the target row contains an escaped pipe', () => {
    const rows = Array.from({ length: 30 }, (_, i) => i === 27
      ? '| Item 28\\| escaped | 28 |'
      : `| Item ${i + 1} | ${i + 1} |`);
    for (const delimiter of ['| --- | --- |', '|-|-|']) {
      const doc = ['# Report', '', '| Item | Value |', delimiter, ...rows].join('\n');
      const html = buildSelectableMarkdownHtml(doc, { targetLine: 32 });
      expect(html).toContain('<div data-src-line="2"><table>');
      expect(html).toContain('<tr data-src-line="31"><td>Item 28| escaped</td><td>28</td></tr>');
      expect(html).toContain('n<=31');
    }
  });

  it('does not add row anchors or change ordinary Markdown table markup without a target', () => {
    const doc = ['| Item | Value |', '| --- | --- |', '| A | 1 |'].join('\n');
    const html = buildSelectableMarkdownHtml(doc);
    expect(html).toContain('<tbody><tr><td>A</td><td>1</td></tr></tbody>');
    expect(html).not.toContain('data-src-line');
  });

  it('不传 targetLine 不注入脚本;非法值(0 / 非整数)同样不注入', () => {
    expect(buildSelectableMarkdownHtml(DOC)).not.toContain('<script>');
    expect(buildSelectableMarkdownHtml(DOC, { targetLine: 0 })).not.toContain('<script>');
    expect(buildSelectableMarkdownHtml(DOC, { targetLine: 1.5 })).not.toContain('<script>');
  });
});

describe('buildSelectableMarkdownHtml 移动阅读视口', () => {
  const css = () => buildSelectableMarkdownHtml('# 标题');

  it('正文沿用文件预览的左右安全边距且根视口不横向滚动', () => {
    expect(css()).toMatch(/body \{[^}]*box-sizing:\s*border-box[^}]*padding:\s*0 16px[^}]*overflow-x:\s*hidden[^}]*touch-action:\s*auto/s);
    expect(buildSelectableMarkdownHtml('# 标题', { horizontalPadding: 12 })).toContain('padding: 0 12px;');
    expect(css()).toMatch(/html \{[^}]*overflow-x:\s*hidden[^}]*overscroll-behavior-x:\s*none[^}]*touch-action:\s*auto/s);
    expect(css()).toMatch(/#xdt-content \{[^}]*max-width:\s*100%[^}]*min-width:\s*0[^}]*width:\s*100%/s);
  });

  it('表格适应视口，宽公式保留独立横向滚动且不撑宽文档', () => {
    expect(css()).toMatch(/table \{[^}]*table-layout:\s*fixed[^}]*width:\s*100%/s);
    expect(css()).toMatch(/th, td \{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere[^}]*word-break:\s*break-word/s);
    expect(css()).toMatch(/\.xdt-math-block \{[^}]*max-width:\s*100%[^}]*min-width:\s*0[^}]*overflow-x:\s*auto/s);
    expect(css()).toMatch(/\.xdt-math-inline \{[^}]*display:\s*inline-block[^}]*max-width:\s*100%[^}]*overflow-x:\s*auto/s);
    expect(css()).not.toMatch(/touch-action:\s*pan-x/);
  });
});

describe('buildSelectableMarkdownHtml 代码块语法着色', () => {
  const fence = (code: string, lang = 'ts') => ['```' + lang, code, '```'].join('\n');

  it('围栏代码块产出 syn-* span(着色确实接上了,不是静默退化为纯文本)', () => {
    const html = buildSelectableMarkdownHtml(fence('const a = 1; // c'));
    expect(html).toContain('<span class="syn-keyword">const</span>');
    expect(html).toContain('<span class="syn-number">1</span>');
    expect(html).toContain('<span class="syn-comment">// c</span>');
  });

  it('着色片段与 plain 片段都经过转义,原始尖括号不落地', () => {
    const html = buildSelectableMarkdownHtml(fence('const s = "<script>alert(1)</script>";'));
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&quot;');
  });

  it('& 只转义一次(不出现 &amp;amp; 这类双重转义)', () => {
    const html = buildSelectableMarkdownHtml(fence('const x = a && b;'));
    expect(html).toContain('&amp;&amp;');
    expect(html).not.toContain('&amp;amp;');
  });

  it('超出着色预算的代码块退回纯文本,但仍然转义', () => {
    const long = 'const a = "<b>";\n'.repeat(2000);
    const html = buildSelectableMarkdownHtml(fence(long));
    expect(long.length).toBeGreaterThan(20_000);
    expect(html).not.toContain('<span class="syn-');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
  });
});

describe('buildSelectableMarkdownHtml 代码块内不套行内 code 装饰', () => {
  const css = (): string => buildSelectableMarkdownHtml('# 标题');

  it('存在 pre code 复位规则,且把底色清成 transparent', () => {
    const rule = css().match(/pre code \{([^}]*)\}/);
    expect(rule, '找不到 pre code 复位规则').toBeTruthy();
    expect(rule![1]).toMatch(/background:\s*transparent/);
  });

  it('行内 code 自己的规则仍在(复位只针对代码块内,不是全局取消)', () => {
    expect(css()).toMatch(/\n\s*code \{[^}]*font-family/);
  });

  it('无语言标注的围栏同样进 pre(复位规则因此对它生效)', () => {
    const html = buildSelectableMarkdownHtml(['```', '任务(Session)', '```'].join('\n'));
    expect(html).toContain('<pre>');
    expect(html).toContain('<code>');
  });
});

describe('buildSelectableMarkdownHtml 本地路径不出死链', () => {

  it('markdown 形态的本地路径链接渲染成纯文本,不出 <a>', () => {
    const html = buildSelectableMarkdownHtml('见 [README.md](/Users/me/proj/README.md:17) 补充');
    expect(html).toContain('README.md');
    expect(html).not.toContain('<a href="/Users/me/proj/README.md:17"');
    expect(html).not.toContain('/Users/me/proj/README.md');
  });

  it('正文裸写的本地路径同样是纯文本', () => {
    const html = buildSelectableMarkdownHtml('见 src/App.tsx 第 20 行');
    expect(html).toContain('src/App.tsx');
    expect(html).not.toContain('<a href="src/App.tsx"');
  });

  it('http(s) 链接仍是可点 <a>(阅读器会交给系统浏览器)', () => {
    const html = buildSelectableMarkdownHtml('见 [站点](https://example.com/a.ts)');
    expect(html).toContain('<a href="https://example.com/a.ts">站点</a>');
  });

  it('keeps balanced parentheses in markdown link destinations rendered as links', () => {
    const html = buildSelectableMarkdownHtml(
      '见 [Python](https://en.wikipedia.org/wiki/Python_(programming_language)) 文档',
    );
    expect(html).toContain(
      '<p>见 <a href="https://en.wikipedia.org/wiki/Python_(programming_language)">Python</a> 文档</p>',
    );
  });

  it('加粗 / 删除线里的 http(s) 链接仍是可点 <a>,外层套强调标签', () => {
    expect(buildSelectableMarkdownHtml('打开 **https://example.com/a** 看')).toContain(
      '<strong><a href="https://example.com/a">https://example.com/a</a></strong>',
    );
    expect(buildSelectableMarkdownHtml('**~~https://example.com/b~~**')).toContain(
      '<strong><del><a href="https://example.com/b">https://example.com/b</a></del></strong>',
    );
  });

  it('会话深链渲染成不可点的 chip:保留 chip 观感,但不是 <a>、也不带 href', () => {
    const html = buildSelectableMarkdownHtml('[某会话](cindy://session/abc123)');
    expect(html).toContain('xdt-session-chip');
    expect(html).toContain('某会话');
    expect(html).not.toContain('cindy://session/abc123');
    expect(html).not.toMatch(/<a[^>]*xdt-session-chip/);
  });

  it('查不到标题的会话深链显示中性文字,不露内部任务 ID', () => {
    const html = buildSelectableMarkdownHtml('cindy://session/03e0c22d-19db-4ac5-814f-1ea04040b471');
    expect(html).toContain('xdt-session-chip');
    expect(html).not.toContain('03e0c22d');
    expect(html).not.toContain('b471');
  });
});

describe('阅读器里「有下划线 = 可点」不得出现反例(DESIGN.md §14.5 规则 1)', () => {
  const css = (): string => buildSelectableMarkdownHtml(DOC);
  const ruleBody = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const block = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css());
    expect(block, `未找到 ${selector} 的样式规则`).not.toBeNull();
    return block![1];
  };

  it('外链 a 带常显下划线(它是这个面唯一真能点的东西)', () => {
    expect(ruleBody('a')).toMatch(/text-decoration:\s*underline/);
  });

  it('外链 a 必须显式 color: inherit —— 留空会掉回 UA 蓝', () => {
    const body = ruleBody('a');
    expect(body, 'a 缺少显式 color: inherit').toMatch(/color:\s*inherit/);
    expect(body, 'a 不得写死具体颜色').not.toMatch(/color:\s*(#|rgb|hsl)/i);
  });

  it('点不动的元素一律不带下划线,也不带 pointer', () => {
    for (const selector of ['img', '.xdt-image-chip', '.xdt-session-chip']) {
      const body = ruleBody(selector);
      expect(body, `${selector} 点不动却带了下划线 —— 会成为「有下划线 = 可点」的反例`)
        .not.toMatch(/text-decoration:\s*underline/);
      expect(body, `${selector} 点不动却带了 pointer`).not.toMatch(/cursor:\s*pointer/);
    }
  });

  it('本地路径 / mailto 等非 http(s) 目标不出 <a>(不可点就不该是锚点)', () => {
    expect(buildSelectableMarkdownHtml('见 [README.md](/abs/README.md) 补充'))
      .not.toMatch(/<a[^>]*README/);
    expect(buildSelectableMarkdownHtml('[联系](mailto:a@b.com)'))
      .not.toContain('<a href="mailto:');
  });
});

describe('buildSelectableMarkdownHtml remote images', () => {
  it('does not expose remote image URLs when an explicit empty image allowlist is supplied', () => {
    const html = buildSelectableMarkdownHtml(
      '![tracking pixel](https://tracker.example.test/pixel.png)',
      { imageSources: new Map() },
    );
    expect(html).not.toContain('https://tracker.example.test/pixel.png');
    expect(html).toContain('<span class="xdt-image-chip">tracking pixel</span>');
  });
});

it('preserves nested list rows and source-line locations in the file reader', () => {
  const html = buildSelectableMarkdownHtml('- A\n  - B\n    2. C', { targetLine: 3 });
  expect(html).toContain('<div class="list-row" style="margin-left:1em"><span class="list-marker">◦</span>');
  expect(html).toContain('<div data-src-line="2"><div class="list-row" style="margin-left:2em">');
  expect(html).toContain('<span class="list-marker">2.</span>');
});

it('lets long ordered-list markers grow on one line', () => {
  const html = buildSelectableMarkdownHtml('10. ten\n\n100. hundred', { markerWidth: 20 });
  expect(html).toContain('<span class="list-marker">100.</span>');
  const rule = html.match(/#xdt-content \.list-marker \{([^}]*)\}/)![1];
  expect(rule).toMatch(/flex:\s*0 0 auto;/);
  expect(rule).toMatch(/min-width:\s*20px;/);
  expect(rule).toMatch(/white-space:\s*nowrap;/);
});

describe('buildSelectableMarkdownHtml carousel & interactive images', () => {
  it('renders carousel blocks with slide switcher and interactive image slots when interactiveImages is enabled', () => {
    const md = [
      '````carousel',
      '![Dark](/tmp/01-dark.png)',
      '<!-- slide -->',
      '![Light](/tmp/01-light.png)',
      '````',
      '',
      '![Web](https://example.com/pic.png)',
    ].join('\n');

    const html = buildSelectableMarkdownHtml(md, { interactiveImages: true });
    expect(html).toContain('data-xdt-carousel="1"');
    expect(html).toContain('data-xdt-slide="0"');
    expect(html).toContain('data-xdt-slide="1"');
    expect(html).toContain('1 / 2');
    expect(html).toContain('data-xdt-img-index="0"');
    expect(html).toContain('data-xdt-img-index="1"');
    expect(html).toContain('data-xdt-img-index="2"');
    expect(html).toContain('window.__cindyUpdateMarkdownImage');
    expect(html).toContain("markdown-image:open:");
    expect(html).toContain("status==='deferred'");
    expect(html).toContain('xdt-md-img-deferred');
    expect(html).toContain("host.classList.contains('xdt-md-img-error')");
    expect(html).not.toContain("host.classList.contains('xdt-md-img-deferred')");
  });

  it('keeps explicit empty imageSources allowlist sealed even if interactiveImages is set', () => {
    const html = buildSelectableMarkdownHtml('![secret](https://evil.test/x.png)', {
      imageSources: new Map(),
      interactiveImages: true,
    });
    expect(html).not.toContain('https://evil.test/x.png');
    expect(html).not.toContain('__cindyUpdateMarkdownImage');
    expect(html).toContain('<span class="xdt-image-chip">secret</span>');
  });

  it('renders <br> inside table cells as real line breaks while keeping inline code and raw HTML escaped', () => {
    const html = buildSelectableMarkdownHtml(
      '| 列<br>头 | 示例 |\n| --- | --- |\n| 第一行<br />第二行 | `<br>`<br><b>x</b> |',
    );
    expect(html).toContain('<th>列<br>头</th>');
    expect(html).toContain('<td>第一行<br>第二行</td>');
    expect(html).toContain('<td><code>&lt;br&gt;</code><br>&lt;b&gt;x&lt;/b&gt;</td>');
  });
});
