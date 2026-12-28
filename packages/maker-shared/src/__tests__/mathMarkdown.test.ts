import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { latexToUnicodeApproximation, normalizeMathDelimiters, tokenizeInlineMath } from '../mathMarkdown.js';

describe('normalizeMathDelimiters', () => {
  it('无定界符时返回原引用(快速通路,保住下游缓存)', () => {
    const src = '普通文本,含 $5 货币和 `code`。';
    expect(normalizeMathDelimiters(src)).toBe(src);
  });

  it('inline \\(...\\) → $...$', () => {
    expect(normalizeMathDelimiters('质能方程 \\(E=mc^2\\) 很有名')).toBe(
      '质能方程 $E=mc^2$ 很有名',
    );
  });

  it('inline 定界符内侧空白被 trim', () => {
    expect(normalizeMathDelimiters('\\( a+b \\)')).toBe('$a+b$');
  });

  it('单行 display \\[...\\] → 独立 $$ 块', () => {
    expect(normalizeMathDelimiters('结论:\\[E=mc^2\\]完毕')).toBe(
      '结论:\n\n$$\nE=mc^2\n$$\n\n完毕',
    );
  });

  it('多行 display(定界符各占一行)', () => {
    const src = '\\[\n\\int_0^1 x\\,dx = \\frac{1}{2}\n\\]';
    expect(normalizeMathDelimiters(src)).toBe(
      '\n\n$$\n\\int_0^1 x\\,dx = \\frac{1}{2}\n$$\n\n',
    );
  });

  it('display 内容里嵌套 \\(...\\) 不被二次转换', () => {
    const src = '\\[f\\(x\\) = 1\\]';
    expect(normalizeMathDelimiters(src)).toBe('\n\n$$\nf\\(x\\) = 1\n$$\n\n');
  });

  it('fenced code block 内的定界符原样保留', () => {
    const src = '前文 \\(a\\)\n```tex\n\\(raw\\) \\[raw\\]\n```\n后文 \\(b\\)';
    expect(normalizeMathDelimiters(src)).toBe(
      '前文 $a$\n```tex\n\\(raw\\) \\[raw\\]\n```\n后文 $b$',
    );
  });

  it('~~~ fence 同样跳过,且闭 fence 长度可更长', () => {
    const src = '~~~\n\\(raw\\)\n~~~~\n\\(x\\)';
    expect(normalizeMathDelimiters(src)).toBe('~~~\n\\(raw\\)\n~~~~\n$x$');
  });

  it('未闭合 fence(streaming 中途)内不转换', () => {
    const src = '```\n\\(raw\\)';
    expect(normalizeMathDelimiters(src)).toBe(src);
  });

  it('引用块内不同符号或更短的围栏不结束代码示例', () => {
    const src = [
      '> ~~~',
      String.raw`> \(tilde\)`,
      '> ````',
      String.raw`> \(still code\)`,
      '> ~~~~',
      String.raw`> 正文 \(math\)`,
      '> ```',
      String.raw`> \(backtick\)`,
      '> ~~~~',
      String.raw`> \(still code\)`,
      '> ````',
      String.raw`> 正文 \(more math\)`,
    ].join('\n');
    expect(normalizeMathDelimiters(src)).toBe([
      '> ~~~',
      String.raw`> \(tilde\)`,
      '> ````',
      String.raw`> \(still code\)`,
      '> ~~~~',
      '> 正文 $math$',
      '> ```',
      String.raw`> \(backtick\)`,
      '> ~~~~',
      String.raw`> \(still code\)`,
      '> ````',
      '> 正文 $more math$',
    ].join('\n'));
  });

  it('嵌套引用围栏按层级识别,退出引用后继续转换公式', () => {
    const src = [
      '> 引用正文 \\(before\\)',
      '> > ~~~~',
      '> > ~~~',
      String.raw`> > \(nested code\)`,
      '> > ~~~~',
      String.raw`> > 正文 \(nested math\)`,
      String.raw`> 引用正文 \(after\)`,
      String.raw`普通正文 \(outside\)`,
    ].join('\n');
    expect(normalizeMathDelimiters(src)).toBe([
      '> 引用正文 $before$',
      '> > ~~~~',
      '> > ~~~',
      String.raw`> > \(nested code\)`,
      '> > ~~~~',
      '> > 正文 $nested math$',
      '> 引用正文 $after$',
      '普通正文 $outside$',
    ].join('\n'));
  });

  it('引用列表项围栏关闭后继续转换引用正文', () => {
    const src = [
      '> - ~~~tex',
      String.raw`>   \(x\)`,
      '>   ~~~',
      '>',
      String.raw`> next \(x\)`,
    ].join('\n');
    expect(normalizeMathDelimiters(src)).toBe([
      '> - ~~~tex',
      String.raw`>   \(x\)`,
      '>   ~~~',
      '>',
      '> next $x$',
    ].join('\n'));
  });

  it.each([
    ['- ', 2],
    ['-   ', 4],
    ['* ', 2],
    ['+  ', 3],
    ['1. ', 3],
    ['10. ', 4],
    ['321) ', 5],
    ['  10. ', 6],
  ] as const)('引用列表前缀 %j 保留围栏内容缩进', (listPrefix, contentIndent) => {
    for (const [open, close] of [['~~~', '~~~~'], ['```', '````']]) {
      const codeLine = `> ${' '.repeat(contentIndent)}\\(inside\\)`;
      const source = [
        `> ${listPrefix}${open}tex`,
        codeLine,
        `> ${' '.repeat(contentIndent)}${close}`,
        '>',
        String.raw`> next \(outside\)`,
      ].join('\n');
      const expected = [
        `> ${listPrefix}${open}tex`,
        codeLine,
        `> ${' '.repeat(contentIndent)}${close}`,
        '>',
        '> next $outside$',
      ].join('\n');
      expect(normalizeMathDelimiters(source)).toBe(expected);
    }
  });

  it.each(['> \t', '>  \t', ' > \t'])('按原始列宽识别引用内带制表符的围栏 %j', prefix => {
    const src = [prefix + '~~~tex', '> \\(x\\)', prefix + '~~~', '> after \\(y\\)'].join('\n');
    expect(normalizeMathDelimiters(src)).toBe(
      [prefix + '~~~tex', '> \\(x\\)', prefix + '~~~', '> after $y$'].join('\n'),
    );
  });

  it('引用列表项中的制表符按 tab stop 对齐围栏', () => {
    const src = ['> -\t~~~tex', '> \t\\(x\\)', '> \t~~~', '> after \\(y\\)'].join('\n');
    expect(normalizeMathDelimiters(src)).toBe(
      ['> -\t~~~tex', '> \t\\(x\\)', '> \t~~~', '> after $y$'].join('\n'),
    );
  });

  it('引用列表第二项会结束未闭合的第一项围栏', () => {
    const src = [
      '> - ~~~tex',
      String.raw`>   \(x\)`,
      String.raw`> - second \(x\)`,
      '>',
      String.raw`> next \(x\)`,
    ].join('\n');
    expect(normalizeMathDelimiters(src)).toBe([
      '> - ~~~tex',
      String.raw`>   \(x\)`,
      '> - second $x$',
      '>',
      '> next $x$',
    ].join('\n'));
  });

  it('引用内围栏保留缩进并遵守 preserveLineCount', () => {
    const src = [
      '>   ~~~',
      String.raw`>   \(code\)`,
      '>   ~~~~',
      String.raw`> 正文 \(x\)`,
    ].join('\n');
    expect(normalizeMathDelimiters(src)).toBe([
      '>   ~~~',
      String.raw`>   \(code\)`,
      '>   ~~~~',
      '> 正文 $x$',
    ].join('\n'));
    expect(normalizeMathDelimiters(src, { preserveLineCount: true })).toBe([
      '>   ~~~',
      String.raw`>   \(code\)`,
      '>   ~~~~',
      '> 正文 $x$',
    ].join('\n'));
  });

  it('引用内未闭合围栏退出后识别普通围栏,且保留同长 inline code', () => {
    const src = [
      '> 示例 `\\(inline\\)` 和围栏：',
      '> ````',
      String.raw`> \(unclosed fence\)`,
      '```',
      String.raw`\(ordinary fence\)`,
      '```',
      String.raw`\(outside\)`,
    ].join('\n');
    const expected = [
      '> 示例 `\\(inline\\)` 和围栏：',
      '> ````',
      String.raw`> \(unclosed fence\)`,
      '```',
      String.raw`\(ordinary fence\)`,
      '```',
      '$outside$',
    ].join('\n');
    expect(normalizeMathDelimiters(src)).toBe(expected);
    expect(normalizeMathDelimiters(src, { preserveLineCount: true })).toBe(expected);
  });

  it('inline code span 内的定界符原样保留', () => {
    const src = '用 `\\(x\\)` 语法写 \\(y\\)';
    expect(normalizeMathDelimiters(src)).toBe('用 `\\(x\\)` 语法写 $y$');
  });

  it('引用内同行的反引号 inline code 不会屏蔽公式或后续行', () => {
    const src = '> ```var``` and \\(x\\)\n> next \\(x\\)';
    expect(normalizeMathDelimiters(src)).toBe('> ```var``` and $x$\n> next $x$');
  });

  it('未闭合定界符(streaming 中途)不动', () => {
    const src = '推导:\\(E=mc^2';
    expect(normalizeMathDelimiters(src)).toBe(src);
    const src2 = '\\[\n\\int x dx';
    expect(normalizeMathDelimiters(src2)).toBe(src2);
  });

  it('空内容定界符不转换', () => {
    expect(normalizeMathDelimiters('\\(\\) 和 \\[\\]')).toBe('\\(\\) 和 \\[\\]');
  });

  it('同段多个公式全部转换', () => {
    expect(normalizeMathDelimiters('\\(a\\) 与 \\(b\\)')).toBe('$a$ 与 $b$');
  });

  it('keeps escaped literal delimiters and skips escaped closers', () => {
    expect(normalizeMathDelimiters(String.raw`\\(literal\\) and \(x\)`)).toBe(String.raw`\\(literal\\) and $x$`);
    expect(normalizeMathDelimiters(String.raw`\(a\\)b\)`)).toBe(String.raw`$a\\)b$`);
    expect(normalizeMathDelimiters(String.raw`\\[literal\\]`)).toBe(String.raw`\\[literal\\]`);
  });
});

describe('normalizeMathDelimiters — link destination 保护', () => {
  it('URL 里的转义括号不被当成定界符:[log](./run\\(1\\).md)', () => {
    const src = '看 [log](./run\\(1\\).md) 文件';
    expect(normalizeMathDelimiters(src)).toBe(src);
  });

  it('URL 里的转义方括号同样保护', () => {
    const src = '![img](./a\\[1\\].png)';
    expect(normalizeMathDelimiters(src)).toBe(src);
  });

  it('link 前后的公式照常转换', () => {
    expect(normalizeMathDelimiters('\\(a\\) [x](./p\\(1\\).md) \\(b\\)')).toBe(
      '$a$ [x](./p\\(1\\).md) $b$',
    );
  });

  it('reference 式定义行整行保护:[r]: ./run\\(1\\).md', () => {
    const src = '[r]: ./run\\(1\\).md\n正文 \\(a\\) 公式';
    expect(normalizeMathDelimiters(src)).toBe('[r]: ./run\\(1\\).md\n正文 $a$ 公式');
  });

  it('reference 定义在文末无换行同样保护', () => {
    const src = '公式 \\(x\\)\n[img]: ./a\\[1\\].png';
    expect(normalizeMathDelimiters(src)).toBe('公式 $x$\n[img]: ./a\\[1\\].png');
  });

  it('未闭合 destination 不吞掉后续公式', () => {
    expect(normalizeMathDelimiters('[x](broken\ndest \\(a\\)')).toBe('[x](broken\ndest $a$');
  });
});

describe('normalizeMathDelimiters — link label / GFM table / 正文转义方括号保护', () => {
  it.each([
    [
      'inline link label 里的 \\[Schedule\\](含 cindy:// 深链)',
      '[\\[Schedule\\] torchlight2 PR 审查与合并](cindy://session/b379a11d-3b48-4eb3-8f6f-2a6be2d284b7?device=dev1)',
    ],
    [
      'inline link label 内混排 inline code 与 \\[...\\]',
      '[\\[Schedule\\] `torchlight2` 巡检](cindy://session/abc)',
    ],
    [
      'inline link label 含数学形态的转义方括号也不拆成 display 块',
      '[\\[E=mc^2\\] 推导笔记](https://example.com/math)',
    ],
    [
      'reference link label 里的 \\[...\\]',
      '[\\[Schedule\\] 每日汇总][ref-1]',
    ],
    [
      'GFM 表格行(含同行 inline code + 多个转义方括号链接)不插入换行',
      [
        '| 类别 | 数量 | 说明与代表项 |',
        '| --- | ---: | --- |',
        '| 过期定时任务 | 10 | `torchlight2` 巡检，如 [\\[Schedule\\] A](cindy://session/1)、[\\[Schedule\\] B](cindy://session/2) 与 \\[E=mc^2\\] |',
      ].join('\n'),
    ],
    [
      '列表项与正文行中的 CommonMark 转义方括号标签',
      '4. \\[飞书·Cindy·CRT鸣谢添加感谢zkyo创意\\] 805a77\n请填写 \\[姓名\\] 和 \\[日期\\]，访问 a\\[i\\] 与 b\\[0\\]。',
    ],
    [
      '未闭合的游离 \\[ 不与后续链接标签内的 \\] 跨界配对',
      '未闭合 \\[foo 见 [\\[Schedule\\] 巡检](cindy://session/1)',
    ],
  ])('原样保留 %s', (_label, src) => {
    expect(normalizeMathDelimiters(src)).toBe(src);
  });

  it('链接标签与表格单元格内的行内 \\(...\\) 仍正常转成 $...$', () => {
    expect(normalizeMathDelimiters('[公式 \\(E=mc^2\\) \\[注\\]](https://example.com)')).toBe(
      '[公式 $E=mc^2$ \\[注\\]](https://example.com)',
    );
    expect(
      normalizeMathDelimiters('| 名称 | 公式 |\n| --- | --- |\n| 质能 | \\(E=mc^2\\) \\[注\\] |'),
    ).toBe('| 名称 | 公式 |\n| --- | --- |\n| 质能 | $E=mc^2$ \\[注\\] |');
  });

  it('独占一行(含引用块 / CRLF)与含明确数学信号的行中 \\[...\\] 仍转为 display 块', () => {
    expect(normalizeMathDelimiters('> \\[x\\]')).toBe('> \n\n$$\nx\n$$\n\n');
    expect(normalizeMathDelimiters('\\[x\\]\r\n下段')).toBe('\n\n$$\nx\n$$\n\n\r\n下段');
    expect(normalizeMathDelimiters('即 \\[\\frac{1}{2}\\] 如下')).toBe('即 \n\n$$\n\\frac{1}{2}\n$$\n\n 如下');
    expect(normalizeMathDelimiters('有 \\[a + b = c\\] 成立')).toBe('有 \n\n$$\na + b = c\n$$\n\n 成立');
  });
});

describe('normalizeMathDelimiters — preserveLineCount(行锚点模式)', () => {
  it('单行 inline 照常转换,行数不变', () => {
    const src = '第一行 \\(E=mc^2\\) 结尾\n第二行';
    const out = normalizeMathDelimiters(src, { preserveLineCount: true });
    expect(out).toBe('第一行 $E=mc^2$ 结尾\n第二行');
    expect(out.split('\n').length).toBe(src.split('\n').length);
  });

  it('display 与跨行 inline 原样保留(转换会改行数)', () => {
    const src = '前\n\\[\nx=1\n\\]\n后 \\(a\n+b\\) 尾';
    const out = normalizeMathDelimiters(src, { preserveLineCount: true });
    expect(out).toBe(src);
  });

  it('混合场景:display 保留、同段单行 inline 转换', () => {
    const out = normalizeMathDelimiters('圆 \\(\\pi r^2\\)\n\\[x\\]', { preserveLineCount: true });
    expect(out).toBe('圆 $\\pi r^2$\n\\[x\\]');
  });
});

describe('normalizeMathDelimiters — 对抗性输入(ReDoS 回归,CodeQL js/polynomial-redos)', () => {
  it('大量未闭合开定界符线性完成', () => {
    const adversarial = '\\[a'.repeat(50000);
    const started = Date.now();
    const out = normalizeMathDelimiters(adversarial);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out).toBe(adversarial);
  });

  it('大量反引号运行线性完成', () => {
    const adversarial = '\\(x\\) ' + '`'.repeat(2) .repeat(1) + '``a'.repeat(50000);
    const started = Date.now();
    normalizeMathDelimiters(adversarial);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('普通反斜杠命令穿插时不丢字符', () => {
    expect(normalizeMathDelimiters('a \\alpha b \\(x\\) c \\beta d')).toBe(
      'a \\alpha b $x$ c \\beta d',
    );
    expect(normalizeMathDelimiters('尾部未闭合 \\alpha \\(x')).toBe('尾部未闭合 \\alpha \\(x');
  });

  it('大量未闭合方括号、表格管道符与单长行重复 \\[...\\] 均线性完成', () => {
    const adversarial = '['.repeat(30000) + '\\[Schedule\\]' + '](x) ' + '|'.repeat(30000);
    const sameLineRepeatedMath = '\\[x=1\\] '.repeat(20000);
    const sameLineRepeatedTag = '\\[tag\\] '.repeat(20000);
    const started = Date.now();
    const out = normalizeMathDelimiters(adversarial);
    const outMath = normalizeMathDelimiters(sameLineRepeatedMath);
    const outTag = normalizeMathDelimiters(sameLineRepeatedTag);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(out).toBe(adversarial);
    expect(outMath).toContain('$$\nx=1\n$$');
    expect(outTag).toBe(sameLineRepeatedTag);
  });
});

describe('latexToUnicodeApproximation', () => {
  it('上标数字 → Unicode superscript', () => {
    expect(latexToUnicodeApproximation('E=mc^2')).toBe('E=mc²');
    expect(latexToUnicodeApproximation('x^{10}')).toBe('x¹⁰');
  });

  it('下标 → Unicode subscript', () => {
    expect(latexToUnicodeApproximation('x_1 + x_2')).toBe('x₁ + x₂');
    expect(latexToUnicodeApproximation('a_{ij}')).toBe('aᵢⱼ');
  });

  it('无法整体映射的上下标退化为 ^(...) / _(...)', () => {
    expect(latexToUnicodeApproximation('x^{a+b+c}')).toBe('x^(a+b+c)');
    expect(latexToUnicodeApproximation('e^w')).toBe('e^w');
  });

  it('希腊字母与运算符映射', () => {
    expect(latexToUnicodeApproximation('\\alpha + \\beta \\times \\gamma')).toBe('α + β × γ');
    expect(latexToUnicodeApproximation('a \\leq b \\neq c')).toBe('a ≤ b ≠ c');
  });

  it('\\frac → 线性 a/b,复合分子分母加括号', () => {
    expect(latexToUnicodeApproximation('\\frac{1}{2}')).toBe('1/2');
    expect(latexToUnicodeApproximation('\\frac{a+b}{c}')).toBe('(a+b)/c');
  });

  it('\\sqrt → √', () => {
    expect(latexToUnicodeApproximation('\\sqrt{2}')).toBe('√2');
    expect(latexToUnicodeApproximation('\\sqrt{a+b}')).toBe('√(a+b)');
  });

  it.each([
    ['\\frac{2\\sqrt{3}}{3}\\pi = 3.63', '((2√3)/3)π = 3.63'],
    ['\\frac{1}{\\frac{a}{b}}', '1/(a/b)'],
    ['\\frac{a}{bc}', 'a/(bc)'],
    ['\\sqrt{\\frac{a+b}{c}}', '√((a+b)/c)'],
    ['\\dot c', 'c\u0307'],
    ['\\dot{c}(t)', 'c\u0307(t)'],
    ['\\ddot{x}_1', 'x\u0308₁'],
    ['\\dot{\\theta}', 'θ\u0307'],
    ['t_s \\approx \\frac{3}{\\xi\\omega_n}', 'tₛ ≈ 3/(ξωₙ)'],
    ['\\frac{a}{b}^2', '(a/b)²'],
    ['\\frac{a}{b}c', '(a/b)c'],
    ['\\frac{x^{a+b}}{y}', '(x^(a+b))/y'],
    ['\\frac\\sqrt{3}2', '(√3)/2'],
    ['\\sqrt[3]{x}', '∛x'],
    ['\\sqrt[4]{x}', '∜x'],
    ['\\sqrt[n]{a+b}', '√[n](a+b)'],
    ['\\sqrt{1-x^{2}}', '√(1-x²)'],
    ['\\sqrt{\\alpha}x', '√αx'],
    ['\\sqrt[n]{\\alpha}x', '√[n]αx'],
    ['\\hat{x} + \\bar{y} + \\vec{v}', 'x\u0302 + y\u0305 + v\u20d7'],
    ['\\{x\\} + x\\_1', '{x} + x_1'],
    ['x\\,y\\quad z', 'x y z'],
  ])('preserves inline math structure: %s', (source, expected) => {
    expect(latexToUnicodeApproximation(source)).toBe(expected);
  });

  it('handles incomplete streaming fragments and bounded nesting without throwing', () => {
    for (const source of [String.raw`\frac{\sqrt[3]{x}}{y}`, String.raw`e\in\mathcal{\mathbf E}_\mathrm i`]) {
      for (let end = 0; end <= source.length; end += 1) {
        expect(() => latexToUnicodeApproximation(source.slice(0, end))).not.toThrow();
      }
    }
    for (const command of ['\\sqrt{', '\\mathbf{']) {
      expect(() => latexToUnicodeApproximation(command.repeat(2000) + 'x' + '}'.repeat(2000))).not.toThrow();
    }
  });

  it('returns readable text for nested fractions with missing denominators', () => {
    const source = '\\frac{'.repeat(30) + 'x' + '}'.repeat(30);
    expect(latexToUnicodeApproximation(source)).toBe('frac'.repeat(30) + 'x');
  });

  it('样式包装剥壳保内容,函数名保字面', () => {
    expect(latexToUnicodeApproximation('\\text{速度} v')).toBe('速度 v');
    expect(latexToUnicodeApproximation('\\mathbf{A} \\sin x')).toBe('A sin x');
  });

  it.each([
    [String.raw`e\in\mathcal E`, 'e∈E'],
    [String.raw`e\in\mathcal{E}`, 'e∈E'],
    [String.raw`\mathrm{\alpha}x`, 'αx'],
    [String.raw`\mathbf{\mathcal{E}}`, 'E'],
    [String.raw`\mathbf\alpha+x`, 'α+x'],
    [String.raw`\frac\mathrm{12}2`, '(12)/2'],
    [String.raw`\sqrt\mathrm{2}`, '√2'],
    [String.raw`x^{\mathrm{12}}+y_\mathrm i`, 'x¹²+yᵢ'],
    [String.raw`e\in\mathrm{\{E\}}`, 'e∈{E}'],
    [String.raw`\mathcal{}x`, 'x'],
  ])('preserves styled inline math argument boundaries: %s', (source, expected) => {
    expect(latexToUnicodeApproximation(source)).toBe(expected);
  });

  it('\\left \\right 修饰被丢弃', () => {
    expect(latexToUnicodeApproximation('\\left( x \\right)')).toBe('( x )');
  });

  it('strips environment boundaries and row breaks, renders matrix brackets, and avoids double parentheses with \\left/\\right', () => {
    expect(latexToUnicodeApproximation('\\left(\\frac{a}{b}\\right)^n')).toBe('(a/b)ⁿ');
    expect(latexToUnicodeApproximation('\\left[\\frac{a+b}{c}\\right]')).toBe('[(a+b)/c]');
    expect(latexToUnicodeApproximation('\\begin{pmatrix}a & b\\\\ c & d\\end{pmatrix}')).toBe('(a b; c d)');
    expect(latexToUnicodeApproximation('\\begin{bmatrix}1 & 0\\\\ 0 & 1\\end{bmatrix}')).toBe('[1 0; 0 1]');
    expect(latexToUnicodeApproximation('\\begin{vmatrix}a & b\\end{vmatrix}')).toBe('|a b|');
    expect(latexToUnicodeApproximation('\\begin{pmatrix}\\begin{bmatrix}1&2\\\\3&4\\end{bmatrix}\\end{pmatrix}')).toBe('([1 2; 3 4])');
    expect(latexToUnicodeApproximation('\\begin{cases}x^2,&x\\ge 0\\\\-x,&x<0\\end{cases}')).toBe('x², x≥ 0; -x, x<0');
    expect(latexToUnicodeApproximation('\\begin{pmatrix}\\frac{a}{b}\\end{pmatrix}')).toBe('(a/b)');
    expect(latexToUnicodeApproximation('a \\& b')).toBe('a & b');
  });

  it('preserves control-word boundaries and fraction brackets around transparent commands', () => {
    expect(latexToUnicodeApproximation('\\int\\nolimits f(x) dx')).toBe('∫f(x) dx');
    expect(latexToUnicodeApproximation('\\alpha\\displaystyle x')).toBe('αx');
    expect(latexToUnicodeApproximation('\\begin{matrix}\\alpha\\end{matrix}x')).toBe('αx');
    expect(latexToUnicodeApproximation('\\frac{a}{b}\\left[x+y\\right]')).toBe('(a/b)[x+y]');
    expect(latexToUnicodeApproximation('\\frac{a}{b}\\left|x\\right|')).toBe('(a/b)|x|');
    expect(latexToUnicodeApproximation('\\frac{a}{b}\\displaystyle x')).toBe('(a/b)x');
  });

  it('keeps fraction parentheses when a delimiter-less environment is followed by an atom', () => {
    expect(latexToUnicodeApproximation('\\begin{matrix}\\frac{a}{b}\\end{matrix}^2')).toBe('(a/b)²');
    expect(latexToUnicodeApproximation('\\begin{matrix}\\frac{a}{b}\\end{matrix}x')).toBe('(a/b)x');
    expect(latexToUnicodeApproximation('\\begin{pmatrix}\\frac{a}{b}\\end{pmatrix}^2')).toBe('(a/b)²');
    expect(latexToUnicodeApproximation('\\begin{bmatrix}\\frac{a}{b}\\end{bmatrix}x')).toBe('[a/b]x');
  });

  it('keeps fraction grouping before sized bracket factors', () => {
    expect(latexToUnicodeApproximation('\\frac{a}{b}\\bigl[x+y\\bigr]')).toBe('(a/b)[x+y]');
    expect(latexToUnicodeApproximation('\\frac{a}{b}\\big|x\\big|')).toBe('(a/b)|x|');
    expect(latexToUnicodeApproximation('\\frac{a}{b}\\Bigl[x\\Bigr]')).toBe('(a/b)[x]');
    expect(latexToUnicodeApproximation('\\frac{a}{b}\\biggl(x\\biggr)')).toBe('(a/b)(x)');
    expect(latexToUnicodeApproximation('\\big(\\frac{a}{b}\\big)')).toBe('(a/b)');
  });

  it('样式/上下限修饰命令被丢弃且不误伤同前缀命令', () => {
    expect(latexToUnicodeApproximation('\\displaystyle\\lim_{x\\to+\\infty}x^{1/\\sqrt{x}}')).toBe('lim_(x→+∞)x^(1/√x)');
    expect(latexToUnicodeApproximation('\\lim\\limits_{x\\to 0}\\frac{\\sin x}{x}=1')).toBe('lim_(x→ 0)(sin x)/x=1');
    expect(latexToUnicodeApproximation('\\lim\\nolimits_{x\\to 0} x')).toBe('lim_(x→ 0) x');
    expect(latexToUnicodeApproximation('\\textstyle\\frac{1}{2}+\\scriptstyle x+\\scriptscriptstyle y')).toBe('1/2+x+y');
    expect(latexToUnicodeApproximation('\\rightarrow\\leftrightarrow')).toBe('→↔');
  });

  it('积分/求和等大型运算符', () => {
    expect(latexToUnicodeApproximation('\\int_0^1 x dx')).toBe('∫₀¹ x dx');
    expect(latexToUnicodeApproximation('\\sum_{i=1}^n i')).toBe('∑ᵢ₌₁ⁿ i');
  });

  it('未知命令去反斜杠保留名字,永不抛错', () => {
    expect(latexToUnicodeApproximation('\\unknowncmd x')).toBe('unknowncmd x');
  });
});

describe('tokenizeInlineMath', () => {
  it('renders all subscript letters cleanly without falling back to raw underscores', () => {
    expect(tokenizeInlineMath("f'_x(0,0)=f'_y(0,0)=0")).toEqual([
      { kind: 'var', text: 'f' },
      { kind: 'text', text: "'" },
      { kind: 'sub', text: 'x', italic: true },
      { kind: 'text', text: '(0,0)=' },
      { kind: 'var', text: 'f' },
      { kind: 'text', text: "'" },
      { kind: 'sub', text: 'y', italic: true },
      { kind: 'text', text: '(0,0)=0' },
    ]);
  });

  it('keeps functions, numbers, operators and sqrt delimiters upright and avoids double parens', () => {
    expect(tokenizeInlineMath('(\\sqrt{|x|}+\\sqrt{|y|})^2 = \\rho(\\sqrt{|\\cos\\theta|}+\\sqrt{|\\sin\\theta|})^2')).toEqual([
      { kind: 'text', text: '(√|' },
      { kind: 'var', text: 'x' },
      { kind: 'text', text: '|+√|' },
      { kind: 'var', text: 'y' },
      { kind: 'text', text: '|)' },
      { kind: 'sup', text: '²', italic: false },
      { kind: 'text', text: ' = ' },
      { kind: 'var', text: 'ρ' },
      { kind: 'text', text: '(√|cos ' },
      { kind: 'var', text: 'θ' },
      { kind: 'text', text: '|+√|sin ' },
      { kind: 'var', text: 'θ' },
      { kind: 'text', text: '|)' },
      { kind: 'sup', text: '²', italic: false },
    ]);
  });

  it('separates variables from upright digits/operators and supports extended letter superscripts', () => {
    expect(tokenizeInlineMath('x^4+y^4 \\le (x^2+y^2)^2 = \\rho^4')).toEqual([
      { kind: 'var', text: 'x' },
      { kind: 'sup', text: '⁴', italic: false },
      { kind: 'text', text: '+' },
      { kind: 'var', text: 'y' },
      { kind: 'sup', text: '⁴', italic: false },
      { kind: 'text', text: ' ≤ (' },
      { kind: 'var', text: 'x' },
      { kind: 'sup', text: '²', italic: false },
      { kind: 'text', text: '+' },
      { kind: 'var', text: 'y' },
      { kind: 'sup', text: '²', italic: false },
      { kind: 'text', text: ')' },
      { kind: 'sup', text: '²', italic: false },
      { kind: 'text', text: ' = ' },
      { kind: 'var', text: 'ρ' },
      { kind: 'sup', text: '⁴', italic: false },
    ]);
    expect(tokenizeInlineMath('e^z + \\|x\\|_{a,1}')).toEqual([
      { kind: 'var', text: 'e' },
      { kind: 'sup', text: 'ᶻ', italic: false },
      { kind: 'text', text: ' + ‖' },
      { kind: 'var', text: 'x' },
      { kind: 'text', text: '‖' },
      { kind: 'sub', text: 'a', italic: true },
      { kind: 'sub', text: ',1', italic: false },
    ]);
  });

  it('handles \\text / \\mathrm upright, \\frac, and deeply nested streaming inputs safely', () => {
    expect(tokenizeInlineMath('\\text{速度} v + \\mathrm{d}x')).toEqual([
      { kind: 'text', text: '速度 ' },
      { kind: 'var', text: 'v' },
      { kind: 'text', text: ' + d' },
      { kind: 'var', text: 'x' },
    ]);
    expect(() => tokenizeInlineMath('\\sqrt{'.repeat(2000) + 'x')).not.toThrow();
  });

  it('ignores Object.prototype keys like \\toString and \\constructor instead of throwing', () => {
    expect(tokenizeInlineMath('\\toString + \\constructor + \\valueOf')).toEqual([
      { kind: 'text', text: 'toString + constructor + valueOf' },
    ]);
    expect(latexToUnicodeApproximation('\\toString + \\constructor')).toBe('toString + constructor');
  });

  it('keeps outer parentheses unless a single delimiter pair wraps the whole operand', () => {
    const plain = (latex: string) => tokenizeInlineMath(latex).map((s) => s.text).join('');
    expect(plain('\\frac{(a)+(b)}{c}')).toBe('((a)+(b))/c');
    expect(plain('\\frac{a}{(b)+(c)}')).toBe('a/((b)+(c))');
    expect(plain('\\sqrt{(a)+(b)}')).toBe('√((a)+(b))');
    expect(plain('\\sqrt{|x|+|y|}')).toBe('√(|x|+|y|)');
    expect(plain('\\sqrt{(a+b)}')).toBe('√(a+b)');
    expect(plain('\\sqrt{|x|}')).toBe('√|x|');
  });

  it('ignores TeX style and limit modifiers instead of leaking their names', () => {
    const plain = (latex: string) => tokenizeInlineMath(latex).map((s) => s.text).join('');
    expect(plain('\\displaystyle\\lim_{x\\to+\\infty}x^{1/\\sqrt{x}}')).toBe('limx→+∞x^(1/√x)');
    expect(plain('\\displaystyle\\sum_{n=1}^{\\infty}\\frac{1}{n^2}')).toBe('∑n=1^∞1/(n²)');
    expect(plain('\\lim\\limits_{x\\to 0}\\frac{\\sin x}{x}=1')).toBe('lim x→ 0(sin x)/x=1');
    expect(plain('\\lim\\nolimits_{x\\to 0} x')).toBe('lim x→ 0 x');
    expect(plain('\\textstyle\\frac{1}{2}+\\scriptstyle x+\\scriptscriptstyle y')).toBe('1/2+x+y');
  });

  it('strips environment boundaries and row breaks, renders matrix brackets, and avoids double parentheses with \\left/\\right', () => {
    const plain = (latex: string) => tokenizeInlineMath(latex).map((s) => s.text).join('');
    expect(plain('\\left(\\frac{a}{b}\\right)^n')).toBe('(a/b)ⁿ');
    expect(plain('\\left[\\frac{a+b}{c}\\right]')).toBe('[(a+b)/c]');
    expect(plain('\\frac{a}{b}x')).toBe('(a/b)x');
    expect(plain('\\begin{pmatrix}a & b\\\\ c & d\\end{pmatrix}')).toBe('(a b; c d)');
    expect(plain('\\begin{bmatrix}1 & 0\\\\ 0 & 1\\end{bmatrix}')).toBe('[1 0; 0 1]');
    expect(plain('\\begin{vmatrix}a & b\\end{vmatrix}')).toBe('|a b|');
    expect(plain('\\begin{pmatrix}\\begin{bmatrix}1&2\\\\3&4\\end{bmatrix}\\end{pmatrix}')).toBe('([1 2; 3 4])');
    expect(plain('\\begin{cases}x^2,&x\\ge 0\\\\-x,&x<0\\end{cases}')).toBe('x², x≥ 0; -x, x<0');
    expect(plain('\\begin{pmatrix}\\frac{a}{b}\\end{pmatrix}')).toBe('(a/b)');
    expect(plain('a \\& b')).toBe('a & b');
  });

  it('preserves control-word boundaries and fraction brackets around transparent commands', () => {
    const plain = (latex: string) => tokenizeInlineMath(latex).map((s) => s.text).join('');
    expect(plain('\\int\\nolimits f(x) dx')).toBe('∫f(x) dx');
    expect(plain('\\alpha\\displaystyle x')).toBe('αx');
    expect(plain('\\begin{matrix}\\alpha\\end{matrix}x')).toBe('αx');
    expect(plain('\\frac{a}{b}\\left[x+y\\right]')).toBe('(a/b)[x+y]');
    expect(plain('\\frac{a}{b}\\left|x\\right|')).toBe('(a/b)|x|');
    expect(plain('\\frac{a}{b}\\displaystyle x')).toBe('(a/b)x');
  });

  it('keeps fraction parentheses when a delimiter-less environment is followed by an atom', () => {
    const plain = (latex: string) => tokenizeInlineMath(latex).map((s) => s.text).join('');
    expect(plain('\\begin{matrix}\\frac{a}{b}\\end{matrix}^2')).toBe('(a/b)²');
    expect(plain('\\begin{matrix}\\frac{a}{b}\\end{matrix}x')).toBe('(a/b)x');
    expect(plain('\\begin{pmatrix}\\frac{a}{b}\\end{pmatrix}^2')).toBe('(a/b)²');
    expect(plain('\\begin{bmatrix}\\frac{a}{b}\\end{bmatrix}x')).toBe('[a/b]x');
  });

  it('keeps fraction grouping before sized bracket factors', () => {
    const plain = (latex: string) => tokenizeInlineMath(latex).map((s) => s.text).join('');
    expect(plain('\\frac{a}{b}\\bigl[x+y\\bigr]')).toBe('(a/b)[x+y]');
    expect(plain('\\frac{a}{b}\\big|x\\big|')).toBe('(a/b)|x|');
    expect(plain('\\frac{a}{b}\\Bigl[x\\Bigr]')).toBe('(a/b)[x]');
    expect(plain('\\frac{a}{b}\\biggl(x\\biggr)')).toBe('(a/b)(x)');
    expect(plain('\\big(\\frac{a}{b}\\big)')).toBe('(a/b)');
  });

  it('preserves nested subscript boundaries inside superscripts', () => {
    const plain = (latex: string) => tokenizeInlineMath(latex).map((s) => s.text).join('');
    expect(plain('x^{a_b}')).toBe('x^(a_b)');
    expect(plain('2^{n_1+n_2}')).toBe('2^(n₁+n₂)');
  });
});

describe('properties from fix history', () => {
  const B = '\\';
  const atom = fc.constantFrom(
    `${B}(`, `${B})`, `${B}[`, `${B}]`, '$', '`', '```', '[', ']', '(', ')', '|', '\n', ' ', '> ',
    'x', 'E=mc^2', '中文', '-', '*', '1. ', '| --- |', '](https://e.com)',
  );
  const markdown = fc.array(atom, { maxLength: 40 }).map((parts) => parts.join(''));
  const strip = (text: string) =>
    text
      .split(`${B}(`).join('')
      .split(`${B})`).join('')
      .split(`${B}[`).join('')
      .split(`${B}]`).join('')
      .replace(/[$\s]/g, '');

  it('only delimiters and whitespace change; every other character survives in order', () => {
    fc.assert(
      fc.property(markdown, (src) => {
        expect(strip(normalizeMathDelimiters(src))).toBe(strip(src));
      }),
      { seed: 20261210, numRuns: 600 },
    );
  });

  it('preserveLineCount keeps the exact line count', () => {
    fc.assert(
      fc.property(markdown, (src) => {
        const kept = normalizeMathDelimiters(src, { preserveLineCount: true });
        expect(kept.split('\n').length).toBe(src.split('\n').length);
      }),
      { seed: 20261211, numRuns: 600 },
    );
  });

  it('escaped delimiters are literal text and never open or close math', () => {
    const literal = fc.constantFrom(`${B}${B}(`, `${B}${B})`, `${B}${B}[`, `${B}${B}]`, 'x', ' ', '中文', '\n', '$');
    fc.assert(
      fc.property(fc.array(literal, { maxLength: 30 }), (parts) => {
        const src = parts.join('');
        expect(normalizeMathDelimiters(src)).toBe(src);
      }),
      { seed: 20261214, numRuns: 400 },
    );
  });

  it('escaped brackets inside link labels, table rows and inline code stay verbatim', () => {
    const word = fc.constantFrom('Schedule', 'E=mc^2', '姓名', 'x', 'a + b = c');
    const protectedSnippet = fc.oneof(
      fc.tuple(word, word).map(([a, b]) => `[${B}[${a}${B}] ${b}](cindy://session/1)`),
      fc.tuple(word, word).map(([a, b]) => `[${B}[${a}${B}] ${b}][ref-1]`),
      fc.tuple(word, word).map(([a, b]) => `\n| 名称 | 说明 |\n| --- | ---: |\n| ${a} | ${B}[${b}${B}] |\n`),
      word.map((a) => `\`${B}(${a}${B})\``),
      word.map((a) => `\`\`${B}[${a}${B}]\`\``),
    );
    const prose = fc.constantFrom('', '见 ', '请填写 ', 'see ');
    fc.assert(
      fc.property(prose, protectedSnippet, prose, (before, snippet, after) => {
        const src = `${before}${snippet}${after}`;
        expect(normalizeMathDelimiters(src)).toBe(src);
      }),
      { seed: 20261212, numRuns: 300 },
    );
  });

  const shallowTex = fc
    .array(
      fc.constantFrom(
        `${B}frac`, `${B}sqrt`, `${B}text`, `${B}mathrm`, `${B}left`, `${B}right`, `${B}toString`,
        `${B}constructor`, `${B}__proto__`, `${B}hasOwnProperty`, `${B}alpha`, `${B}theta`, `${B},`,
        '{', '}', '^', '_', '(', ')', '|', 'x', '2', '+', '=', ' ', "'", `${B}`,
      ),
      { maxLength: 30 },
    )
    .map((parts) => parts.join(''));
  const deepTex = fc
    .tuple(
      fc.constantFrom(`${B}sqrt{`, `${B}frac{`, `${B}text{`, `${B}mathrm{`, '^{', '_{', '{'),
      fc.integer({ min: 1, max: 2500 }),
      fc.boolean(),
    )
    .map(([open, depth, closed]) => open.repeat(depth) + 'x' + (closed ? '}'.repeat(depth) : ''));
  const tex = fc.oneof({ arbitrary: shallowTex, weight: 9 }, { arbitrary: deepTex, weight: 1 });
  const streamingPrefix = fc
    .tuple(tex, fc.nat())
    .map(([source, cut]) => source.slice(0, cut % (source.length + 1)));

  it('latexToUnicodeApproximation never throws on any streaming prefix, including prototype keys', () => {
    fc.assert(
      fc.property(streamingPrefix, (prefix) => {
        expect(typeof latexToUnicodeApproximation(prefix)).toBe('string');
      }),
      { seed: 20261213, numRuns: 600 },
    );
  });

  it('tokenizeInlineMath never throws and never emits empty segments on any streaming prefix', () => {
    fc.assert(
      fc.property(streamingPrefix, (prefix) => {
        for (const seg of tokenizeInlineMath(prefix)) expect(seg.text.length).toBeGreaterThan(0);
      }),
      { seed: 20261215, numRuns: 600 },
    );
  });
});
