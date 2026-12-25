import { describe, expect, it } from 'vitest';
import { repairMermaidSource } from '../mermaidAutofix.js';

describe('repairMermaidSource', () => {
  it('合法 flowchart 原样返回(逐字符相同)', () => {
    const src = 'flowchart TD\n  A["Start"] -->|"go"| B[End]\n  B --> C';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('unicode 箭头 → -->', () => {
    expect(repairMermaidSource('flowchart TD\nA → B\nB ⇒ C')).toBe(
      'flowchart TD\nA --> B\nB --> C',
    );
  });

  it('引号内的 unicode 箭头不动', () => {
    const src = 'flowchart TD\nA["输入 → 输出"] --> B';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('subgraph 头补空格(带引号标签)', () => {
    expect(repairMermaidSource('flowchart TD\nsubgraph L3["Layer 3"]\nA\nend')).toBe(
      'flowchart TD\nsubgraph L3 ["Layer 3"]\nA\nend',
    );
  });

  it('subgraph 头已有空格不动', () => {
    const src = 'flowchart TD\nsubgraph L3 ["Layer 3"]\nA\nend';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('// 行注释 → %%(所有图类型,含非 flowchart)', () => {
    expect(repairMermaidSource('sequenceDiagram\n// note here\nA->>B: hi')).toBe(
      'sequenceDiagram\n%% note here\nA->>B: hi',
    );
    expect(repairMermaidSource('flowchart TD\n  // step one\nA --> B')).toBe(
      'flowchart TD\n  %% step one\nA --> B',
    );
  });

  it('前置 // 注释和流程图连线一次修好，保留标签内的箭头', () => {
    expect(repairMermaidSource('// note\nflowchart LR\nA[先 → 后] → B')).toBe(
      '%% note\nflowchart LR\nA["先 → 后"] --> B',
    );
  });

  it.each([
    'A -- 先 → 后 --> B',
    'A -. 输入 → 输出 .-> B',
    'A == 输入 → 输出 ==> B',
    'A -- first\n→ second --> B',
    'A -- #quot;前 → 后#quot; --> B',
    'A -->|first\n→ second| B',
    'A e→1@--> B',
    'A |id|@--> B',
    'A →|id|@--> B',
    'A@{label: yes}|id|@--> B',
    'A["x"]|id|@--> B',
    'A("x")|id|@--> B',
    'A["x"]e--1@-->|first\n→ second| B',
    'A(("x"))e--1@-->|first\n→ second| B',
    'A |id|@x@--> B',
    'A e→1@\n--> B',
    'A e→1;x@--> B',
    'A :::id→1@--> B',
    'A e--1@-- 先 → 后 --> B',
    'A -- foo(x:y) --> B',
    'A e(foo:bar)@--> B',
  ])('修复前置注释和后续连线时保留边的原始内容 (%s)', (edge) => {
    const chart = '// note\nflowchart LR\n' + edge;
    expect(repairMermaidSource(chart)).toBe('%% note\nflowchart LR\n' + edge);
    expect(repairMermaidSource(chart + ' → C')).toBe('%% note\nflowchart LR\n' + edge + ' --> C');
  });

  it.each([
    'accTitle: 输入 → 输出',
    'A --> B; accDescr: 先 → 后',
    'accDescr {\n输入 → 输出\n}',
    'subgraph Demo [输入 → 输出]\nA --> B\nend',
    '用户[先 → 后] --> B',
  ])('修复前置注释与下一行连线时保留图中文字 (%s)', (content) => {
    const chart = 'flowchart LR\n' + content + '\n';
    expect(repairMermaidSource('// note\n' + chart + 'C → D')).toBe('%% note\n' + chart + 'C --> D');
  });

  it.each([
    'subgraph S[foo\n→ bar]\nA\nend',
    'subgraph S [a #amp; → b]\nA\nend',
    'A -- a|b → c --> B -->|go| C',
    'A--a|b-->B\nC["a\nf(→)"]-->|g|D',
    'A -- x|y --> B\nC@{label: a → b}\nD -->|go| E',
  ])('前置注释不改变跨行分组或带竖线的连线文本 (%s)', (content) => {
    const chart = 'flowchart TD\n' + content + '\n';
    expect(repairMermaidSource('// note\n' + chart + 'X → Z')).toBe('%% note\n' + chart + 'X --> Z');
  });

  it.each([
    'subgraph "S\n1" [first → second]\nA\nend',
    'subgraph "S"　[first → second]\nA\nend',
    'A -->\n\n|first\n→ second| B',
    'A -->\n%% note\n|first\n→ second| B',
    'subgraph "S" [first → second]\nA\nend',
    'A -->\n|first\n→ second| B',
  ])('保留带引号的分组 ID 或换行连线后的标签 (%s)', (content) => {
    const chart = 'flowchart TD\n' + content;
    expect(repairMermaidSource('// note\n' + chart)).toBe('%% note\n' + chart);
    expect(repairMermaidSource('// note\n' + chart + '\nX → Z')).toBe('%% note\n' + chart + '\nX --> Z');
  });

  it.each([
    'A[<b class="x">first → second</b>]',
    'A{<i title="x">输入 ⇒ 输出</i>}',
    'A{<i title="a}b">输入 ⇒ 输出</i>}',
    'A(<span title="x">左 ⟶ 右</span>)',
    'A[[<b class="x">前 → 后</b>]]',
    'A[[<b title="]">前 → 后</b>]]',
  ])('修复前置注释和节点外的连线时保留含引号的 HTML 标签 (%s)', (node) => {
    const chart = 'flowchart TD\n' + node;
    expect(repairMermaidSource('// note\n' + chart + ' --> B')).toBe('%% note\n' + chart + ' --> B');
    expect(repairMermaidSource('// note\n' + chart + ' → B[先 → 后]')).toBe(
      '%% note\n' + chart + ' --> B["先 → 后"]',
    );
  });

  it.each([
    'A(-first → second-)',
    'A(-first → second/)',
    'A(-first → second))',
    'A[|foo:bar|first → second]',
    'A(/api → /home)',
    'A{/api → /home}',
    'A(\\in ⇒ \\out)',
    'A{\\in ⇒ \\out}',
    'A[`/api/users`]',
    'A[`hello` → `ok`]',
    'A(`hello → ok`)',
    'A{`hello → ok` }',
  ])('修复前置注释时保留特殊形状、路径和反引号开头的标签 (%s)', (node) => {
    const chart = 'flowchart LR\n' + node;
    expect(repairMermaidSource('// note\n' + chart + ' --> B')).toBe('%% note\n' + chart + ' --> B');
    expect(repairMermaidSource('// note\n' + chart + ' → B')).toBe('%% note\n' + chart + ' --> B');
  });

  it.each(['加载', 'Δ', '端口1'])('保留双圆节点 %s 内的文字，只修复外部连线', (id) => {
    const node = id + '(((入口 → 结果)))';
    expect(repairMermaidSource('// note\nflowchart LR\n' + node)).toBe('%% note\nflowchart LR\n' + node);
    expect(repairMermaidSource('// note\nflowchart LR\n' + node + ' → B')).toBe(
      '%% note\nflowchart LR\n' + node + ' --> B',
    );
  });

  it('不把普通连线里的竖线当成下一条边的标签开头', () => {
    const chart = 'flowchart TD\nA--a|b-->B\nC["a\nf(→)"]-->|g|D\nX → Z';
    expect(repairMermaidSource(chart)).toBe('flowchart TD\nA--a|b-->B\nC["a\nf(→)"]-->|"g"|D\nX --> Z');
  });

  it.each([
    'A -- user\nclick → login --> B',
    'A -- user\nclass → instance --> B',
    'A -- user\nstyle → icon --> B',
    'A -->|"x|y"| B; C@{label: yes → no}',
    'subgraph "[old] a → b"\nA\nend',
    'subgraph "first; a → b"\nA\nend',
    'subgraph "first\n→ second"\nA\nend',
    'subgraph S [a\n→ b]\nA\nend',
    'A --> B; subgraph S [a → b]\nC\nend',
  ])('将跨行或分号后的文字留给原始语法 (%s)', (content) => {
    const chart = 'flowchart TD\n' + content + '\n';
    expect(repairMermaidSource('// note\n' + chart + 'X → Z')).toBe('%% note\n' + chart + 'X --> Z');
  });

  it.each(['S', '"S"'])('修复同一行分组标题 %s 后的连线', (id) => {
    expect(repairMermaidSource('// note\nflowchart TD\nsubgraph ' + id + '; A → B; end')).toBe(
      '%% note\nflowchart TD\nsubgraph ' + id + '; A --> B; end',
    );
  });

  it('普通流程图中带引号的跨行边文字不受影响', () => {
    const prefix = 'flowchart TD\nA -->|"first\nf(x:y)"| B\n';
    expect(repairMermaidSource(prefix + 'C → D')).toBe(prefix + 'C --> D');
  });

  it.each(['', '\n  '])('前置注释和管道边标签的括号不阻断后续连线修复 (%j)', (gap) => {
    expect(repairMermaidSource('// note\nflowchart LR\nA -->' + gap + '|hello (world)| B → C')).toBe(
      '%% note\nflowchart LR\nA -->' + gap + '|"hello (world)"| B --> C',
    );
  });

  it('连线标识不阻止行首注释转换', () => {
    expect(repairMermaidSource('// note\nflowchart TD\n//|id|@--> B\nA → B')).toBe(
      '%% note\nflowchart TD\n%%|id|@--> B\nA --> B',
    );
  });

  it('只转换连线和跨行标签之间的注释', () => {
    const tail = '\n|first\n// keep → second| B';
    expect(repairMermaidSource('// note\nflowchart TD\nA -->\n// gap' + tail + ' → C')).toBe(
      '%% note\nflowchart TD\nA -->\n%% gap' + tail + ' --> C',
    );
  });

  it('换行后的连线目标不与下一条边的标签合并', () => {
    const edge = 'D --> \r\n  |first\r\n→ second| E';
    expect(repairMermaidSource('// note\nflowchart TD\nA -->\nB → C\n' + edge + ' → F')).toBe(
      '%% note\nflowchart TD\nA -->\nB --> C\n' + edge + ' --> F',
    );
  });

  it.each(['foo(x:y)', '// keep'])('修复前置注释时保留跨行引号标签中的 %s', (line) => {
    const chart = 'flowchart LR\nA["first\n' + line + '"] --> B';
    expect(repairMermaidSource('// note\n' + chart)).toBe('%% note\n' + chart);
  });

  it('跳过标题后的空行和混合注释，不改写标题或注释里的箭头', () => {
    const header = '---\ntitle: 输入 → 输出\n---\n%% note\n\n';
    expect(repairMermaidSource(header + '  // A → B\ngraph TD\nA → B')).toBe(
      header + '  %% A → B\ngraph TD\nA --> B',
    );
  });

  it.each(['→', '⟶', '➔', '➜', '⇒', '⟹'])('修复前置注释和 %s 连线时保留跨行边文字', (arrow) => {
    const label = '|first\n→ second| B';
    expect(repairMermaidSource('// note\nflowchart TD\nA ' + arrow + label)).toBe(
      '%% note\nflowchart TD\nA -->' + label,
    );
  });

  it.each(['z1', '|id|', 'e→1', 'e(foo:bar)'])('修复带边标识 %s 的连线时保留两侧文字', (id) => {
    const tail = '\n// gap\n|first\n→ second| B';
    expect(repairMermaidSource('// note\nflowchart TD\nA ' + id + '@→' + tail + ' → C')).toBe(
      '%% note\nflowchart TD\nA ' + id + '@-->' + tail.replace('//', '%%') + ' --> C',
    );
  });

  it.each([
    "%%{init: {\n  flowchart: { curve: 'linear' }\n}}%%",
    '%%{init: {}}%% %%{init: {\r\n  graph: {}\r\n}}%%',
    '%% example %%{init: {\n  flowchart: {}\n}}%%',
    '%% example %%{init: {"theme":"dark"}}%% flowchart TD',
  ])('判断图类型时跳过完整的多行配置 (%s)', (directive) => {
    const chart = directive + '\nsequenceDiagram\nA->>B: first → second';
    expect(repairMermaidSource('// note\n' + chart)).toBe('%% note\n' + chart);
  });

  it('跨过多行配置后仍修复实际的流程图连线', () => {
    const directive = '%%{init: {\n  "flowchart": { "curve": "linear" }\n}}%%\n';
    expect(repairMermaidSource('// note\n' + directive + 'graph TD\nA → B')).toBe(
      '%% note\n' + directive + 'graph TD\nA --> B',
    );
    expect(repairMermaidSource(directive + '// note\ngraph TD\nA → B')).toBe(
      directive + '%% note\ngraph TD\nA --> B',
    );
  });

  it.each(['flowchart TD', 'graph TD'])('没有前置注释时跨过多行配置仍修复流程图连线 (%s)', (declaration) => {
    const directive = '%%{init: {\n  "flowchart": { "curve": "linear" }\n}}%%\n';
    const source = directive + declaration + '\nA → B';
    expect(repairMermaidSource(source)).toBe(directive + declaration + '\nA --> B');
  });

  it('YAML 前置信息后跨过多行配置仍修复流程图连线', () => {
    const frontmatter = '---\ntitle: demo\n---\n';
    const directive = '%%{init: {\n  "flowchart": { "curve": "linear" }\n}}%%\n';
    const source = frontmatter + directive + 'flowchart TD\nA → B';
    expect(repairMermaidSource(source)).toBe(frontmatter + directive + 'flowchart TD\nA --> B');
  });

  it('没有前置注释时修复同行配置之后的流程图连线', () => {
    expect(repairMermaidSource('%%{init: {"theme":"dark"}}%% flowchart TD\nA → B')).toBe(
      '%%{init: {"theme":"dark"}}%% flowchart TD\nA --> B',
    );
  });

  it('没有前置注释时多行配置后的跨行边标签和边标识保持原文', () => {
    const prefix = '%%{init: {\n  "flowchart": { "curve": "linear" }\n}}%%\nflowchart TD\n';
    const body = 'A -->|first\n→ second| B\nA e→1@--> B';
    expect(repairMermaidSource(prefix + body)).toBe(prefix + body);
  });

  it('同行图声明之前的配置和后续跨行标签都保留原文', () => {
    const body = 'flowchart TD; A -->|first\n→ second| B';
    const one = "%%{init: {'theme':'dark'}}%% ";
    const multi = "%%{init: {\n  'fontFamily': 'x → y'}}%% ";
    for (const directive of [one, multi]) {
      expect(repairMermaidSource('// note\n' + directive + body)).toBe('%% note\n' + directive + body);
      expect(repairMermaidSource('// note\n' + directive + body + ' → C')).toBe('%% note\n' + directive + body + ' --> C');
    }
  });

  it.each([
    '%%{init: {\n "flowchart": { "curve": "linear" }\n}}%%\nflowchart TD\n',
    '%%{init: {"theme":"dark"}}%% flowchart TD\n',
  ])('不把正文行注释当成前置注释 (%s)', (prefix) => {
    const body = 'A -->|first\n→ second| B\nA e→1@--> B';
    expect(repairMermaidSource(prefix + '// gap\n' + body)).toBe(prefix + '%% gap\n' + body);
  });

  it('正文行注释不触发保留式修复，仍补齐 subgraph 头空格', () => {
    expect(repairMermaidSource('flowchart TD\n// layer\nsubgraph L3["Layer 3"]\nA --> B\nend')).toBe(
      'flowchart TD\n%% layer\nsubgraph L3 ["Layer 3"]\nA --> B\nend',
    );
  });

  it.each([
    ['flowchart LR\n// step\nC1 -->|注册 + 入队| H1', 'flowchart LR\n%% step\nC1 -->|"注册 + 入队"| H1'],
    ['flowchart TD\n// step\nA -->|GET: /api/v1| B', 'flowchart TD\n%% step\nA -->|"GET: /api/v1"| B'],
    ['flowchart TD\n// step\nA -->|下单 → 支付| B\nB → C', 'flowchart TD\n%% step\nA -->|"下单 → 支付"| B\nB --> C'],
  ])('正文行注释不阻止管道边标签加引号 (%j)', (source, expected) => {
    expect(repairMermaidSource(source)).toBe(expected);
  });

  it('引号内行首 // 不算注释，不触发保留式修复', () => {
    expect(
      repairMermaidSource('flowchart TD\nA["line 1\n// not a comment"] --> B\nsubgraph L3["Layer 3"]\nC -->|注册 + 入队| D\nend'),
    ).toBe(
      'flowchart TD\nA["line 1\n// not a comment"] --> B\nsubgraph L3 ["Layer 3"]\nC -->|"注册 + 入队"| D\nend',
    );
  });

  it.each([
    [
      '---\ntitle: demo\n---\nflowchart TD\n// step\nC1 -->|注册 + 入队| H1',
      '---\ntitle: demo\n---\nflowchart TD\n%% step\nC1 -->|"注册 + 入队"| H1',
    ],
    [
      '%% comment\nflowchart TD\n// step\nC1 -->|注册 + 入队| H1',
      '%% comment\nflowchart TD\n%% step\nC1 -->|"注册 + 入队"| H1',
    ],
    [
      '%%{init: {"theme":"dark"}}%%\nflowchart TD\n// step\nC1 -->|注册 + 入队| H1',
      '%%{init: {"theme":"dark"}}%%\nflowchart TD\n%% step\nC1 -->|"注册 + 入队"| H1',
    ],
  ])('前置信息不是 // 注释时正文行注释仍按普通流程图修复 (%j)', (source, expected) => {
    expect(repairMermaidSource(source)).toBe(expected);
  });

  it('前置 // 注释不让时序图正文套用流程图规则', () => {
    expect(repairMermaidSource('// note\nsequenceDiagram\nA->>B: 输入 → 输出')).toBe(
      '%% note\nsequenceDiagram\nA->>B: 输入 → 输出',
    );
  });

  it('未引号边标签加引号', () => {
    expect(repairMermaidSource('flowchart LR\nC1 -->|注册 + 入队| H1')).toBe(
      'flowchart LR\nC1 -->|"注册 + 入队"| H1',
    );
  });

  it('已引号边标签不动', () => {
    const src = 'flowchart LR\nC1 -->|"注册 + 入队"| H1';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('含特殊字符的节点标签加引号(方/圆/菱)', () => {
    expect(repairMermaidSource('flowchart TD\nA[Step: parse (user) input] --> B')).toBe(
      'flowchart TD\nA["Step: parse (user) input"] --> B',
    );
    expect(repairMermaidSource('flowchart TD\nA(fn: init) --> B')).toBe(
      'flowchart TD\nA("fn: init") --> B',
    );
    expect(repairMermaidSource('flowchart TD\nA{ok?: yes/no} --> B')).toBe(
      'flowchart TD\nA{"ok?: yes/no"} --> B',
    );
  });

  it('无特殊字符的节点标签不动', () => {
    const src = 'flowchart TD\nA[plain text] --> B(round) --> C{choice}';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('形状变体不误伤([(db)] [[sub]] {{hex}} ((circle)) [/para/])', () => {
    const src = [
      'flowchart TD',
      'A[(database)] --> B[[subroutine]]',
      'C{{hexagon}} --> D((circle))',
      'E[/parallelogram/] --> F',
    ].join('\n');
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('保留 #7687 原报中两种形状标签的 Unicode 箭头', () => {
    const src = 'flowchart TD\nA([stadium → text]) --> B[[subroutine ⟶ text]]';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it.each([
    'A([before → "quoted ])" after → text])',
    'A([输入 (含括号) → 输出])',
    'A.([stadium → text])',
    'A,([stadium → text])',
    'A>draft → final]',
    'A->draft → final]',
    "A'([stadium → text])",
    'A`([stadium → text])',
    'A[[outer [inner] → text]]',
    'A[(database → text)]',
    'A{{hexagon ➔ text}}',
    'A((circle ➜ text))',
    'A[/parallelogram ⇒ text/]',
    'A[\\trapezoid ⟹ text/]',
  ])('保留 %s 的标签并修复同一行的边', (node) => {
    expect(repairMermaidSource(`flowchart TD\n${node} → B`)).toBe(
      `flowchart TD\n${node} --> B`,
    );
  });

  it.each(['A .-> B', 'A -. label .-> B'])('保留点线边和非对称节点，修复中间的 Unicode 连线 (%s)', (edge) => {
    const node = 'C>draft → final]';
    expect(repairMermaidSource(`flowchart TD\n${edge} → ${node}`)).toBe(
      `flowchart TD\n${edge} --> ${node}`,
    );
  });

  it.each([
    'A@{ shape: stadium, label: start → done }',
    'A@{ &props shape: stadium, label: start → done }',
    'A@{ "shape": "stadium", label: start → done }',
    "A@{ 'shape': 'stadium', label: start → done }",
    'A@{\n  shape: stadium\n  label: start → done\n}',
    'A@{\n  # node shape\n  shape: stadium\n  label: start → done\n}',
    'A@{\n  shape: stadium\n  label: "start } → done"\n}',
  ])('保留 @{...} 的属性内容并修复后续连线 (%s)', (node) => {
    expect(repairMermaidSource('flowchart TD\n' + node + ' → B')).toBe(
      'flowchart TD\n' + node + ' --> B',
    );
  });

  it('YAML 标题和边标签中的 @{ 不会阻止后续连线修复', () => {
    expect(repairMermaidSource('---\ntitle: Demo @{\n---\nflowchart TD\nA → B\nC{ok} --> D')).toBe(
      '---\ntitle: Demo @{\n---\nflowchart TD\nA --> B\nC{ok} --> D',
    );
    expect(repairMermaidSource('flowchart TD\nA -->|literal @{ text| B\nC → D\nE{ok} --> F')).toBe(
      'flowchart TD\nA -->|"literal @{ text"| B\nC --> D\nE{ok} --> F',
    );
  });

  it.each(['\n', '; '])('回调名中的 -- 不影响后续形状属性和连线 (%j)', (separator) => {
    const prefix = 'flowchart TD\nclick A call foo--bar()' + separator;
    const node = 'C@{ shape: rect, label: start → done }';
    expect(repairMermaidSource(prefix + node + ' → D')).toBe(prefix + node + ' --> D');
  });

  it.each(['C:::foo--bar\n', 'C:::foo--bar-->'])('类名中的 -- 不影响后续节点 (%j)', (line) => {
    const prefix = 'flowchart TD\n' + line;
    const node = 'D@{ shape: rect, label: start → done }';
    expect(repairMermaidSource(prefix + node + '\nD → E')).toBe(prefix + node + '\nD --> E');
  });

  it.each([
    'accTitle: Demo @{ shape: stadium',
    'accDescr: Demo @{ shape: stadium',
    'A --> B; accTitle: Demo @{ shape: stadium',
    'A -- literal @{ shape: stadium --> B',
    'A -- literal\n@{ shape: stadium --> B',
    'A -. literal @{ shape: stadium .-> B',
  ])('保留 %s 中的普通文本并修复下一行', (line) => {
    const source = 'flowchart TD\n' + line + '\nC → D\nE{ok} --> F';
    expect(repairMermaidSource(source)).toBe(
      'flowchart TD\n' + line + '\nC --> D\nE{ok} --> F',
    );
  });

  it.each(['A[foo -- bar]', 'A([foo == bar])', 'A(foo -. bar)', 'A>foo -- bar]', 'A["`foo\n-- bar`"]'])(
    '保留 %s 后面的形状属性与连线',
    (node) => {
      expect(repairMermaidSource('flowchart TD\n' + node + '\nC@{ shape: rect, label: start → done }\nC → D')).toBe(
        'flowchart TD\n' + node + '\nC@{ shape: rect, label: start → done }\nC --> D',
      );
    },
  );

  it.each(['A[[first\n→ second]]', 'A([first\n→ second])', 'A>first\n→ second]', 'A->first\n→ second]', 'A.>first\n→ second]', 'A["first\n→ second"]'])(
    'preserves a multiline node label while repairing the next connection (%s)',
    (node) => {
      const chart = `flowchart TD\n${node} → B`;
      expect(repairMermaidSource(chart)).toBe(`flowchart TD\n${node} --> B`);
    },
  );

  it.each(['e==1@-->', 'e--1@ ==>', 'e-.1@-->'])('preserves metadata after an edge ID containing a link marker (%s)', (link) => {
    const prefix = `flowchart TD\nA ${link} B\nC@{ shape: rect, label: start → done }\n`;
    expect(repairMermaidSource(prefix + 'C → D')).toBe(prefix + 'C --> D');
  });

  it('未闭合的形状不会吞掉后面的完整标签和连线', () => {
    const prefix = 'flowchart TD\n' + 'A(('.repeat(600);
    expect(repairMermaidSource(prefix + ' C([go → stop]) → B')).toBe(
      prefix + ' C([go → stop]) --> B',
    );
  });

  it('已引号的节点标签内容不被二次改写', () => {
    const src = 'flowchart TD\nA["call foo(x:y)"] --> B';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('同一标签先补方括号引号后,内部圆括号不再二次加引号', () => {
    expect(repairMermaidSource('flowchart TD\nA[call foo(x:y)] --> B')).toBe(
      'flowchart TD\nA["call foo(x:y)"] --> B',
    );
  });

  it('非 flowchart 图不应用 flowchart 规则(er 基数语法保全)', () => {
    const src = 'erDiagram\nPERSON ||--o{ ORDER : places';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('frontmatter 之后识别 flowchart', () => {
    expect(repairMermaidSource('---\ntitle: demo\n---\nflowchart TD\nA → B')).toBe(
      '---\ntitle: demo\n---\nflowchart TD\nA --> B',
    );
  });

  it('%% 注释与指令行不动', () => {
    const src = 'flowchart TD\n%%{init: {"theme": "dark"}}%%\n%% a → b comment\nA --> B';
    expect(repairMermaidSource(src)).toBe(src);
  });

  it('内容保真:合法行未引号标签里的 unicode 箭头不被改写,先引号保护再替换', () => {
    expect(repairMermaidSource('flowchart TD\nA -->|下单 → 支付| B\nB → C')).toBe(
      'flowchart TD\nA -->|"下单 → 支付"| B\nB --> C',
    );
    expect(repairMermaidSource('flowchart TD\nA[go → stop] --> B\nB → C')).toBe(
      'flowchart TD\nA["go → stop"] --> B\nB --> C',
    );
  });

  it('规模闸:超长单行 / 超大文档直接原样返回,不跑二次方正则', () => {
    const hugeLine = `flowchart TD\n${'x'.repeat(100_000)}`;
    const start = Date.now();
    expect(repairMermaidSource(hugeLine)).toBe(hugeLine);
    expect(Date.now() - start).toBeLessThan(500);

    const hugeDoc = `flowchart TD\n${'A --> B\n'.repeat(20_000)}`;
    expect(repairMermaidSource(hugeDoc)).toBe(hugeDoc);
  });

  it('组合修复:截图同款架构图常见笔误一次修齐', () => {
    const src = [
      'flowchart TD',
      'subgraph Pub["发布侧"]',
      'CFG[仓内正本 config/client-endpoints.json] → OSS[OSS assets 桶]',
      'end',
      'OSS -->|CDN 公开读| CDN',
    ].join('\n');
    expect(repairMermaidSource(src)).toBe(
      [
        'flowchart TD',
        'subgraph Pub ["发布侧"]',
        'CFG["仓内正本 config/client-endpoints.json"] --> OSS[OSS assets 桶]',
        'end',
        'OSS -->|"CDN 公开读"| CDN',
      ].join('\n'),
    );
  });
});
