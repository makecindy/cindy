import { describe, expect, it } from 'vitest';
import type { BotCollaborationMeta } from '../botCollaboration';
import { botGroupLiveTaskReplyLine, botGroupLiveTaskStateOfPhase, buildBotGroupLiveTaskCard, buildBotGroupTaskCard, parseBotGroupTaskCardView, readBotGroupLiveTaskCard, readBotGroupTaskCard, type BotGroupTaskCardLabels } from '../botGroupTask';

const meta: BotCollaborationMeta = {
  v: 1, role: 'delegation-request', delegationId: 'task-1', fromBotId: 'bot-a', fromBotName: 'LiZi',
  toBotId: null, toBotName: 'Cindy', parentSessionId: 'group-lane', childSessionId: 'child-1', objective: 'Write the launch post',
};
const en: BotGroupTaskCardLabels = { task: 'Task', untitled: 'Background task',
  states: { started: 'In progress', waiting: 'Waiting for your confirmation', completed: 'Done', failed: 'Failed', cancelled: 'Cancelled', 'timed-out': 'Timed out' } };
const zh: BotGroupTaskCardLabels = { task: '任务', untitled: '后台任务',
  states: { started: '进行中', waiting: '等你确认', completed: '已完成', failed: '失败了', cancelled: '已取消', 'timed-out': '已超时' } };

describe('group task card (bot-group-chat.md §10)', () => {
  it('builds a card older clients read as one fallback line and new clients read back as the view', () => {
    const card = buildBotGroupTaskCard({ meta, state: 'started', title: 'Launch post' }, en);
    expect(card).toMatchObject({ type: 'card', namespace: 'cindy.task', schemaRevision: 1, fallback: '[Task] Launch post · In progress' });
    expect(readBotGroupTaskCard(card)).toEqual({ meta, state: 'started', title: 'Launch post' });
    expect(parseBotGroupTaskCardView(card.data)).toEqual({ meta, state: 'started', title: 'Launch post' });
  });

  it('writes the fallback line in the sender\'s language and keeps the card data language-free', () => {
    expect(buildBotGroupTaskCard({ meta, state: 'timed-out', title: '' }, zh)).toMatchObject({
      fallback: '[任务] 后台任务 · 已超时', data: { meta, state: 'timed-out', title: '后台任务' } });
    expect(buildBotGroupTaskCard({ meta, state: 'timed-out', title: '' }, en).fallback).toBe('[Task] Background task · Timed out');
  });

  it('keeps what a waiting task asks for, clipped, and never a tool argument block', () => {
    const summary = `1. Which audience?（Developers / Everyone）\n${'x'.repeat(500)}`;
    const card = buildBotGroupTaskCard({ meta, state: 'waiting', title: 'Launch post', summary }, en);
    expect(card.data.summary!.length).toBeLessThanOrEqual(400);
    expect(card.fallback.startsWith('[Task] Launch post · Waiting for your confirmation: 1. Which audience?')).toBe(true);
    expect(readBotGroupTaskCard(card)?.summary).toBe(card.data.summary);
  });

  it.each([
    ['wrong namespace', { ...buildBotGroupTaskCard({ meta, state: 'started', title: 't' }, en), namespace: 'cindy.plan' }],
    ['future revision', { ...buildBotGroupTaskCard({ meta, state: 'started', title: 't' }, en), schemaRevision: 2 }],
    ['unknown state', { ...buildBotGroupTaskCard({ meta, state: 'started', title: 't' }, en), data: { meta, state: 'paused', title: 't' } }],
    ['result receipt instead of the anchor', { ...buildBotGroupTaskCard({ meta, state: 'started', title: 't' }, en), data: { meta: { ...meta, role: 'delegation-result' }, state: 'started', title: 't' } }],
    ['missing meta', { ...buildBotGroupTaskCard({ meta, state: 'started', title: 't' }, en), data: { state: 'started', title: 't' } }],
    ['not a card', { type: 'text', text: '[Task] t · In progress' }],
  ])('rejects a malformed card (%s) so the message falls back to text', (_label, block) => {
    expect(readBotGroupTaskCard(block)).toBeNull();
  });

  it('clips a title or summary before an emoji rather than through it', () => {
    const title = `${'a'.repeat(118)}😀 and more`;
    const card = buildBotGroupTaskCard({ meta, state: 'waiting', title, summary: `${'b'.repeat(398)}😀 tail` }, en);
    expect(card.data.title).toBe(`${'a'.repeat(118)}…`);
    expect(card.data.summary).toBe(`${'b'.repeat(398)}…`);
    expect(card.fallback).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it('rejects a view whose task anchor is not a delegation request', () => {
    expect(parseBotGroupTaskCardView({ meta: { ...meta, role: 'interjection' }, state: 'completed', title: 't' })).toBeNull();
    expect(parseBotGroupTaskCardView(null)).toBeNull();
  });
});

describe('live group task card (revision 2)', () => {
  it.each([['running', 'running'], ['needs-interaction', 'waiting'], ['completed', 'idle'], ['error', 'failed'], ['idle', undefined]] as const)(
    'shows a task whose phase is %s as %s, never as done', (phase, state) => {
      expect(botGroupLiveTaskStateOfPhase(phase)).toBe(state);
    });

  it('carries where the task stopped after the state, and reads cards without it', () => {
    const labels = { task: 'Task', untitled: 'Untitled task', states: { running: 'In progress', waiting: 'Waiting for a reply', idle: 'Idle', failed: 'Failed' } };
    const view = { taskId: 'task-1', deviceId: null, title: 'Fix login', state: 'idle' as const, requesterName: 'Ann', botName: 'Cindy',
      prUrl: 'https://github.com/makecindy/cindy/pull/42' };
    const card = buildBotGroupLiveTaskCard({ ...view, summary: 'Preflight failed: lint' }, labels);
    expect(card).toMatchObject({ schemaRevision: 2, fallback: '[Task] Fix login · Idle · Preflight failed: lint · https://github.com/makecindy/cindy/pull/42' });
    expect(readBotGroupLiveTaskCard(card)?.summary).toBe('Preflight failed: lint');
    const { summary: _none, ...earlier } = card.data;
    expect(readBotGroupLiveTaskCard({ ...card, data: earlier })).toEqual(view);
    expect(readBotGroupLiveTaskCard({ ...card, data: { ...earlier, summary: 7 } })).toBeNull();
  });

  it.each([
    ['## Preflight **failed**\n\nmore', 'Preflight failed'],
    ['\n\n- [x] Shipped `fix-login` in [#42](https://github.com/makecindy/cindy/pull/42)', 'Shipped fix-login in #42'],
    ['> Should I approve Pi 1.5.2?', 'Should I approve Pi 1.5.2?'],
    ['   \n', ''],
    ['x'.repeat(200), `${'x'.repeat(79)}…`],
  ])('takes the first line of a reply as plain text, clipped (%j)', (reply, line) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(line);
  });

  it.each([
    ['Use `__init__` here.', 'Use __init__ here.'],
    ['## **Compare** `a ** b` and `~~mask`', 'Compare a ** b and ~~mask'],
    ['[_see_](guide) and `[label](value)`', 'see and [label](value)'],
    ['[`__name__`](guide) and _next_', '__name__ and next'],
    ['Run `` `__name__` ``.', 'Run `__name__`.'],
    ['One `_x_`, then `0` and `__y__`.', 'One _x_, then 0 and __y__.'],
    ['```ts\n`__init__`\n```', '__init__'],
    ['Read [one](a`b) and [two](c`d).', 'Read one and two.'],
    ['![A](pic`1) [B](doc`2)', 'A B'],
    ['[`__key__`](a`1) + `**x**` + [next](z`2)', '__key__ + **x** + next'],
    ['[A [B] C](d_(1)`a) and [D](e`b)', 'A [B] C and D'],
    ['[report](a\\)b`c) then [end](x`y)', 'report then end'],
    ['See `[item](dest` then `out)`', 'See [item](dest then out)'],
    ['``[link](a`b)`` and [label](a`b)', '[link](a`b) and label'],
    ['Read [a](<t(u>) and [b](n).', 'Read a and b.'],
    ['[a](ref "a(b") + [b](ref "c)d")', 'a + b'],
    ['[a](r \'a)b\') and ![b](<f)g>)', 'a and b'],
    ['Read [a\\`b](one) and [c\\`d](two).', 'Read a`b and c`d.'],
    ['Literal \\`code\\` with `__init__`', 'Literal `code` with __init__'],
    ['`a\\` and _end_', 'a\\ and end'],
    ['[a](x(y)z "p(q") and [b](<x)z>)', 'a and b'],
    ['[``__tag__``](<a(b> "note )") and `a_b`', '__tag__ and a_b'],
    ['Outside \\\\`__code__`', 'Outside \\__code__'],
    ['See [**docs**](guide (section)) plus [other](<a)b>)', 'See docs plus other'],
    ['Fixed ~~`~~flag`~~ and [next](doc).', 'Fixed ~~flag and next.'],
    ['`a\\` and _end_ and `__iter__`', 'a\\ and end and __iter__'],
    ['The result is $2*3*4=24$.', 'The result is $2*3*4=24$.'],
    ['$a ** b$ next to `**step**` and **end**', '$a ** b$ next to **step** and end'],
    ['See https://example.test/?q=*draft*&page=1', 'See https://example.test/?q=*draft*&page=1'],
    ['See **https://example.test/a__b**.', 'See https://example.test/a__b.'],
    ['Say [one](<value)> "look (") and [two](ref "x)y")', 'Say one and two'],
    ['[a](a "literal \\"(word") and `**`', 'a and **'],
    ['[one](/one "info (`") and [two](/two "info )`")', 'one and two'],
    ['Use \\``x` and `__init__`', 'Use `x and __init__'],
    ['Vector $\\begin{pmatrix}1\\\\2\\end{pmatrix}$.', 'Vector $\\begin{pmatrix}1\\\\2\\end{pmatrix}$.'],
    ['**See our file https://example.test/a__b**', 'See our file https://example.test/a__b'],
    ['**Updated [one](x) https://example.test/a__b**.', 'Updated one https://example.test/a__b.'],
    ['**Link** https://example.test/a**', 'Link https://example.test/a**'],
    ['__Two https://example.test/x https://example.test/y__', 'Two https://example.test/x https://example.test/y'],
    ['[one](abc$) and [two](xyz$)', 'one and two'],
    ['Wrap $$a__b\\\\c__d$$', 'Wrap $$a__b\\\\c__d$$'],
    ['**X _Y_ https://example.test/x**!', 'X Y https://example.test/x!'],
    ['*Read https://example.test/a__b*。', 'Read https://example.test/a__b。'],
    ['（_See https://example.test/a__b_）', '（See https://example.test/a__b）'],
    ['Done (see "[report](report.md)").', 'Done (see "report").'],
    ['See https://example.test/$a and [guide](guide.md) at https://example.test/$b', 'See https://example.test/$a and guide at https://example.test/$b'],
    ['Done (see \'[report](rep "size (")\').', 'Done (see \'report\').'],
    ['See ("[a](x)" and "[b](y)")', 'See ("a" and "b")'],
    ['Check [docs](page "see \\"notes\\" (")', 'Check docs'],
    ['See [https://example.test/$a](guide) and [B](ref) https://example.test/$b', 'See https://example.test/$a and B https://example.test/$b'],
    ['$3 for [docs](a) https://example.test/$a', '$3 for docs https://example.test/$a'],
    ['See https://example.test/$a。**[表](ref)**，再读 https://example.test/$b', 'See https://example.test/$a。表，再读 https://example.test/$b'],
    ['***Created https://example.test/a__b***', 'Created https://example.test/a__b'],
    ['**_Created https://example.test/a__b_**.', 'Created https://example.test/a__b.'],
    ['_**Created https://example.test/a__b**_!', 'Created https://example.test/a__b!'],
    ['~~**Created https://example.test/a__b**~~', 'Created https://example.test/a__b'],
    ['**See https://example.test/path_**!', 'See https://example.test/path_!'],
    ['See https://example.test/item***', 'See https://example.test/item***'],
    ['See `](<`, [docs](guide), and `>)`.', 'See ](<, docs, and >).'],
    ['Fix ``](<`` then [index](file) and ``>)``', 'Fix ](< then index and >)'],
    ['Literal `](x "` and [docs](doc) and `")`.', 'Literal ](x " and docs and ").'],
    ['**Created https://example.test/9**—done.', 'Created https://example.test/9—done.'],
    ['**新增 https://example.test/9**随后继续', '新增 https://example.test/9随后继续'],
    ['**Try https://example.test/__init__.py**—finished', 'Try https://example.test/__init__.py—finished'],
    ['*Read https://example.test/a__b*注意', 'Read https://example.test/a__b注意'],
    ['Unstyled https://example.test/id__中文', 'Unstyled https://example.test/id__中文'],
    ['[ref](a](<b)c>) **done**', 'ref done'],
    ['[a](<x`y>) then `](<` and [b](ref) `>)`', 'a then ](< and b >)'],
    ['**See https://example.test/x**—https://example.test/v__1', 'See https://example.test/x—https://example.test/v__1'],
    ['**https://a.test**—**https://b.test**', 'https://a.test—https://b.test'],
    ['__https://a.test/x__–__https://b.test/y___', 'https://a.test/x–https://b.test/y_'],
    ['**https://a.test**—__https://b.test/b__c__…~~https://c.test~~!', 'https://a.test—https://b.test/b__c…https://c.test!'],
    ['**https://a.test**—**done** https://b.test/x**', 'https://a.test—done https://b.test/x**'],
    ['https://a.test/a__b**v** https://b.test/x**', 'https://a.test/a__b**v** https://b.test/x**'],
    ['https://a.test—**https://b.test**', 'https://a.test—https://b.test'],
    ['https://a.test—**[docs](ref)**', 'https://a.test—docs'],
    ['**https://a.test**或**https://b.test**', 'https://a.test或https://b.test'],
    ['**See https://example.test/old**—*read*', 'See https://example.test/old—read'],
    ['Matrix $$ a \\\\ b $$ ready', 'Matrix $$ a \\\\ b $$ ready'],
    ['Use <https://example.test/a`b> [docs](guide) <https://example.test/t`y>', 'Use <https://example.test/a`b> docs <https://example.test/t`y>'],
    ['Use <https://example.test/a`b> then `__init__`', 'Use <https://example.test/a`b> then __init__'],
    ['Result $$ \\begin{pmatrix}1\\\\2\\end{pmatrix} $$', 'Result $$ \\begin{pmatrix}1\\\\2\\end{pmatrix} $$'],
    ['**Read** <https://example.test/__v`2> and [next](x)', 'Read <https://example.test/__v`2> and next'],
    ['Use ``<https://example.test/a`b>`` and [next](x)', 'Use <https://example.test/a`b> and next'],
    ['[link](<https://example.test/a`b>) then `__x__`', 'link then __x__'],
    ['See $$ x__y $$ and $3 for [two](a) or $4', 'See $$ x__y $$ and $3 for two or $4'],
    ['Check <a `__x__` and [next](x)', 'Check <a __x__ and next'],
    ['**Updated [**config**](config.md) at https://example.test/x**', 'Updated config at https://example.test/x'],
    ['**[**docs**](guide) https://example.test/x**.', 'docs https://example.test/x.'],
    ['__See [__guide__](doc) https://example.test/id___!', 'See guide https://example.test/id_!'],
    ['~~A [~~link~~](u) https://example.test/x~~后续', 'A link https://example.test/x后续'],
    ['**[**one**](a) and [**two**](b)** https://example.test/x**', 'one and two https://example.test/x**'],
    ['<broken `__x__` [next](d)>', '<broken __x__ next>'],
  ])('preserves literal inline code in task summaries (%j)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    String.raw`\(\begin{pmatrix}1\\2\end{pmatrix}\)`,
    String.raw`\[ \begin{pmatrix}1\\2\end{pmatrix} \]`,
    String.raw`\(f[x](t)=\begin{matrix}1\\2\end{matrix}\)`,
    String.raw`\[g[i](x_{j})=\begin{pmatrix}a\\b\end{pmatrix}\]`,
    String.raw`\[f\(x\)=\begin{matrix}1\\2\end{matrix}\]`,
    String.raw`\[f\(x\)+g\(y\)=a\\b\]`,
    String.raw`\(g\[i\]=\begin{matrix}1\\2\end{matrix}\)`,
    String.raw`\(\begin{matrix}1\\2\end{matrix}\text{<https://x.test>}\)`,
    String.raw`\[\text{<${['a', 'x.test'].join('@')}>}\begin{matrix}1\\2\end{matrix}\]`,
    String.raw`$\begin{pmatrix}1\\2\end{pmatrix}\text{https://x.test}$`,
    String.raw`$$ \text{http://x.test/a__b} \begin{matrix}a\\b\end{matrix} $$`,
    String.raw`$2 \begin{matrix}a\\b\end{matrix} https://x.test$`,
    String.raw`$3 + \text{https://x.test/$a} + \begin{matrix}a\\b\end{matrix}$`,
    String.raw`$$\url{https://x.test/$q} + \begin{matrix}1\\2\end{matrix}$$`,
  ])('preserves TeX row separators in %s alongside Markdown', (formula) => {
    expect(botGroupLiveTaskReplyLine('**Vector** ' + formula + ' [next](doc)')).toBe('Vector ' + formula + ' next');
  });

  it.each([
    String.raw`Matrix \(\begin{matrix}1\\2\end{matrix},x<y z=1\) and q>0.`,
    String.raw`Matrix \[\begin{pmatrix}1\\2\end{pmatrix},x<y z=1\] and q>0.`,
    String.raw`\(a__b<x n=v\) and y>0`,
    String.raw`\[a**b<x n=v\] and y>0`,
    String.raw`\(f[i](x)<y id=v\) if q>0`,
    String.raw`\[f[i](x)<y id=v\] if q>0`,
    String.raw`\(x__v<y label="v\)">0`,
    String.raw`\[x=1\\2<y label='p\]'>0`,
    String.raw`\(x__v<y z=1\\\) and q>0`,
    String.raw`\[x=1\\2<y z=1\\\] and q>0`,
    String.raw`\(x__v<https://a.test/t\)>0`,
    String.raw`\[x=1\\2<https://a.test/t\]>0`,
    String.raw`\(x__i<y v=1\\) and q>0 + b__c\)`,
    String.raw`\[a=1\\2<y v=1\\] and q>0 + b__c\]`,
    String.raw`\(x__i<y v=1\] and q>0 + b__c\)`,
    String.raw`\(x__v<y z=1\) if q>0 \[x=1\\2<y z=2\] or t>0`,
    String.raw`\(x=1\\2<y data="x\\)" id=v> + **ok**\)`,
  ])('keeps backslash math closers visible across comparisons (case %#)', (text) => {
    expect(botGroupLiveTaskReplyLine(text)).toBe(text);
    expect(botGroupLiveTaskReplyLine('**Result** ' + text + ' [next](doc)')).toBe('Result ' + text + ' next');
  });

  it.each([
    [String.raw`\(x__i<y v=1\] and q>0 + b__c`, String.raw`\(xi<y v=1\] and q>0 + bc`],
    [String.raw`\(x__i<y v=1\\) and q>0`, String.raw`\(xi<y v=1\\) and q>0`],
    [String.raw`<span title="\(x__y\)"> [note](r) \(x__y\)`, String.raw`<span title="\(x__y\)"> note \(x__y\)`],
    [String.raw`\(unclosed <i title="\[x=1"> [d](r) \[x=1\\2\]`, String.raw`\(unclosed <i title="\[x=1"> d \[x=1\\2\]`],
    [String.raw`\[unclosed <i title="\(x__y"> [d](r) \(x=1\\2\)`, String.raw`\[unclosed <i title="\(x__y"> d \(x=1\\2\)`],
    [String.raw`[\(f[i](x)<y z=1\)](doc) and q>0`, String.raw`\(f[i](x)<y z=1\) and q>0`],
    [String.raw`\[f[i](x)<y name=1\] and q>0 [link](ref)`, String.raw`\[f[i](x)<y name=1\] and q>0 link`],
    [String.raw`\(a__b <y title="p\) [doc](target) q">0`, String.raw`\(a__b <y title="p\) doc q">0`],
    [String.raw`\(x__v<y z=1\) and q>0 <i title="aa">[go](r)</i>`, String.raw`\(x__v<y z=1\) and q>0 <i title="aa">go</i>`],
    [String.raw`<a data="\(a__b">x</a> \(y=1\\2<y z=1\) and t>0`, String.raw`<a data="\(a__b">x</a> \(y=1\\2<y z=1\) and t>0`],
    [String.raw`\(x=1\\2<y data="x\)" id=v> + **ok**`, String.raw`\(x=1\\2<y data="x\)" id=v> + ok`],
    [String.raw`\(x=1\\2<y data="[a](r\)q)"> + b__c\)`, String.raw`\(x=1\\2<y data="[a](r\)q)"> + b__c\)`],
    [String.raw`\(x=1\\2<y data="[a](r\)q)"> + b__c`, String.raw`\(x=1\2<y data="[a](r\)q)"> + bc`],
    [String.raw`\(x=1\\2<y data="x\)" id=v> + b__c\)`, String.raw`\(x=1\\2<y data="x\)" id=v> + bc\)`],
    [String.raw`\(1\\2\) [d](r)`, String.raw`\(1\\2\) d`],
    [String.raw`\[1\\2\] [d](r)`, String.raw`\[1\2\] d`],
    [String.raw`\[x=1\\2<y data="[a](r\]q)"> + b__c\]`, String.raw`\[x=1\\2<y data="[a](r\]q)"> + b__c\]`],
  ])('distinguishes backslash math across tags, escapes and links (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    [String.raw`https://a.test/\( \(x=1\\2<y z=1\) and q>0 [d](r)`, String.raw`https://a.test/\( \(x=1\\2<y z=1\) and q>0 d`],
    [String.raw`https://a.test/\[ \[x=1\\2<y z=1\] and q>0`, String.raw`https://a.test/\[ \[x=1\\2<y z=1\] and q>0`],
    [String.raw`HTTPS://a.test/?q[k]=\( \(x=1\\2\) [d](r)`, String.raw`HTTPS://a.test/?q[k]=\( \(x=1\\2\) d`],
    [String.raw`https://a.test/v/\[id \[x=1\\2\]`, String.raw`https://a.test/v/\[id \[x=1\\2\]`],
    [String.raw`[a](https://a.test/r)\(x__y<z a=1\) if t>0`, String.raw`a\(x__y<z a=1\) if t>0`],
    ['`https://a.test/v`\\[x=1\\\\2<y z=1\\] if b>0', String.raw`https://a.test/v\[x=1\\2<y z=1\] if b>0`],
    [String.raw`\(x=1\\2+\text{https://a.test/x}\) [d](r)`, String.raw`\(x=1\\2+\text{https://a.test/x}\) d`],
    [String.raw`https://a.test/x[\(x\in[0,1)\)](doc) **ok**`, String.raw`https://a.test/x\(x\in[0,1)\) ok`],
    [String.raw`https://a.test/x[\(x=1\\2<y v=1\)](doc) if t>0`, String.raw`https://a.test/x\(x=1\\2<y v=1\) if t>0`],
    [String.raw`$\text{https://a.test/v}$\(x=1\\2\)`, String.raw`$\text{https://a.test/v}$\(x=1\\2\)`],
    [String.raw`$$x=https://a.test/v$$\[x=1\\2<y z=1\] and q>0`, String.raw`$$x=https://a.test/v$$\[x=1\\2<y z=1\] and q>0`],
    [String.raw`https://a.test/$v/\( \(x=1\\2<y z=1\) and q>0`, String.raw`https://a.test/$v/\( \(x=1\\2<y z=1\) and q>0`],
    [String.raw`https://a.test/\( https://b.test/\( \(x=1\\2<y z=1\) and q>0`, String.raw`https://a.test/\( https://b.test/\( \(x=1\\2<y z=1\) and q>0`],
    [String.raw`https://a.test/a$\(f[i](v)=x\)`, String.raw`https://a.test/a$\(f[i](v)=x\)`],
    [String.raw`https://a.test/a$\(f[i](v)<y z=1\) and q>0`, String.raw`https://a.test/a$\(f[i](v)<y z=1\) and q>0`],
    [String.raw`\(x__1 [https://a.test/x](r) \(x=1\\2\) \)`, String.raw`\(x__1 [https://a.test/x](r) \(x=1\\2\) \)`],
    [String.raw`https://a.test/\[ https://b.test/\[ \[x=1\\2\] [d](r)`, String.raw`https://a.test/\[ https://b.test/\[ \[x=1\\2\] d`],
  ])('keeps bare URL escapes separate from backslash math openers (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    String.raw`$\begin{matrix}1\\2\end{matrix},x<y z=1$ and q>0.`,
    String.raw`$2 \begin{matrix}a\\b\end{matrix},x<y id=v$ if t>0`,
    String.raw`$$a__b<x n=1$$ and y>0`,
    String.raw`$2 + x__y <z a=1$ and b>0`,
    String.raw`$f[x](v)<y label="z$">0`,
    String.raw`$2 + f[i](x)<y z=1$ and q>0`,
    String.raw`$2 + x__y <z a="v$" q>0`,
    String.raw`$2 + [k](v)<y z=1$ and q>0`,
    String.raw`$2 + **x** <y z=1$ and q`,
    String.raw`$3 - __x__<y=2$ and q>0`,
  ])('keeps comparisons inside math when a later greater-than sign looks like a tag end (case %#)', (text) => {
    expect(botGroupLiveTaskReplyLine('Result ' + text)).toBe('Result ' + text);
    expect(botGroupLiveTaskReplyLine(text + ' [next](doc)')).toBe(text + ' next');
  });

  it.each([
    [String.raw`Status: \[**done**\].`, String.raw`Status: \[done\].`],
    [String.raw`见 \[**状态=完成**\] [详情](doc)`, String.raw`见 \[状态=完成\] 详情`],
    [String.raw`See \[[**guide**](ref)\] now`, String.raw`See \[guide\] now`],
    [String.raw`\[**done**\]`, String.raw`\[**done**\]`],
    [String.raw`Value \[x=y**z**\] **ok**`, String.raw`Value \[x=y**z**\] ok`],
    [String.raw`值 \[\text{**说明**}\] **OK**`, String.raw`值 \[\text{**说明**}\] OK`],
    [String.raw`\[open \(f[x](t)=a\\b\) **end**`, String.raw`\[open \(f[x](t)=a\\b\) end`],
    [String.raw`See [\[](r) **done** \[x=y\]`, String.raw`See \[ done \[x=y\]`],
    [String.raw`[\[x=](a) \(q\) **tail** \]`, String.raw`\[x= \(q\) tail \]`],
    [String.raw`\[x= \(q\) [**tail** \]](a)`, String.raw`\[x= \(q\) tail \]`],
    [String.raw`\[x=\(a\] **ok** \(y__z\)`, String.raw`\[x=\(a\] ok \(y__z\)`],
  ])('distinguishes display math from escaped brackets in prose (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['$P[X](<0)$ [docs](guide) $P[Y](>0)$', '$P[X](<0)$ docs $P[Y](>0)$'],
    ['$$ P[X](<0) $$ ![plot](image) $$ P[Y](>0) $$ **end**', '$$ P[X](<0) $$ plot $$ P[Y](>0) $$ end'],
    ['$P[X](<0)$ [**read**](v(2)) $$Q[Y](>1)$$ [end](d)', '$P[X](<0)$ read $$Q[Y](>1)$$ end'],
    ['[$P[X](<0)$](a) [docs](guide) [$P[Y](>0)$](b)', '$P[X](<0)$ docs $P[Y](>0)$'],
    [String.raw`$P[X](<0)$ \(f[i](t)=a\\b\) [docs](v/$key) $P[Y](>0)$`, String.raw`$P[X](<0)$ \(f[i](t)=a\\b\) docs $P[Y](>0)$`],
    ['$P[X](<0)$ [docs](' + 'guide/'.repeat(20) + ') $P[Y](>0)$ **end**', '$P[X](<0)$ docs $P[Y](>0)$ end'],
    ['$2 + P[X](<0)$ [docs](d) $3Q[Y](>0)$', '$2 + P[X](<0)$ docs $3Q[Y](>0)$'],
    ['$P[x](0,1]$ [docs](v(2)) $Q[y](1,2]$', '$P[x](0,1]$ docs $Q[y](1,2]$'],
    ['$P[X](a "b)$ [docs](d) $Q[Y](c")$ **ok**', '$P[X](a "b)$ docs $Q[Y](c")$ ok'],
    ['Cost $3, [docs](<a)b$tag>) **now**', 'Cost $3, docs now'],
    [String.raw`Cost $3 \(f[x](0,1]=a\\b\) [next](api/$tag)`, String.raw`Cost $3 \(f[x](0,1]=a\\b\) next`],
    ['$P[X](<0)$ [docs](api/$key) $P[Y](>0)$ **ok**', '$P[X](<0)$ docs $P[Y](>0)$ ok'],
    ['[docs](v/$key)$P[X](<0)$ [ref](r) $P[Y](>0)$', 'docs$P[X](<0)$ ref $P[Y](>0)$'],
    ['See $name [ref](api/$id) **done**', 'See $name ref done'],
    ['$3 [docs](api/$meta/$field) **next**', '$3 docs next'],
    ['**https://a.test**[$P[X](<0)$](t) [ref](d) $Q[Y](>0)$', 'https://a.test$P[X](<0)$ ref $Q[Y](>0)$'],
    ['Cost $3 [$P[X](<0)$](api/$ref) [docs](d) $Q[Y](>0)$', 'Cost $3 $P[X](<0)$ docs $Q[Y](>0)$'],
    [String.raw`\(x$t\)$P[X](<0)$ [docs](d) $Q[Y](>0)$`, String.raw`\(x$t\)$P[X](<0)$ docs $Q[Y](>0)$`],
    ['Cost $3 [docs](api/$meta[0]) **ok**', 'Cost $3 docs ok'],
    ['$P[X](<0)$ [docs](a) $Q[Y](>0)$ then $3 [go](v/$key)', '$P[X](<0)$ docs $Q[Y](>0)$ then $3 go'],
    ['($2 + P[X](<0)$) [docs](guide) $Q[Y](>0)$', '($2 + P[X](<0)$) docs $Q[Y](>0)$'],
    ['"$f [k](<a)$" [docs](guide) $g[y](>b)$', '"$f [k](<a)$" docs $g[y](>b)$'],
  ])('keeps dollar math out of Markdown link indexing (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    "\\[\\begin{matrix}1\\\\2\\end{matrix}\\text{``x''}\\]",
    "\\(\\text{`x'}=\\begin{pmatrix}a\\\\b\\end{pmatrix}\\)",
    "\\[f[i](t)=a\\\\b+\\text{``x'}\\]",
  ])('keeps unmatched TeX quotes inside a backslash formula (case %#)', (formula) => {
    expect(botGroupLiveTaskReplyLine('Vector ' + formula + '. [end](doc)')).toBe('Vector ' + formula + '. end');
  });

  it('still ends a pending formula at a paired code span', () => {
    expect(botGroupLiveTaskReplyLine('\\[a=``x__y`` [docs](guide) **end**\\]')).toBe('\\[a=x__y docs end\\]');
  });

  it.each([
    ['$$$x$$$+[docs](guide)=$y$', '$$$x$$$+docs=$y$'],
    ['$$$x$$$+[docs](' + 'guide/'.repeat(20) + ')=$y$', '$$$x$$$+docs=$y$'],
    ['$$$x__y$$$+![fig](v(2))=$$ z__w $$', '$$$x__y$$$+fig=$$ z__w $$'],
    ['$$$$ x__y $$$$+[docs](ref)=$$$a**b$$$', '$$$$ x__y $$$$+docs=$$$a**b$$$'],
    ['$$$P[X](<0)$$$ [docs](ref) $$$Q[Y](>0)$$$', '$$$P[X](<0)$$$ docs $$$Q[Y](>0)$$$'],
    ['$$$x__y$$ [docs](ref)', '$$$xy$$ docs'],
    ['$$x__y$$$ [docs](ref)', '$$xy$$$ docs'],
    ['$x__y$$ [docs](ref)', '$xy$$ docs'],
    ['$$$x__y$$+[link](r)=$z__a$', '$$$xy$$+link=$z__a$'],
    ['\\$$$$x__y$$$+[a](r)=$z__a$', '\\$$$$x__y$$$+a=$z__a$'],
    ['$x__y$2 [docs](ref)', '$xy$2 docs'],
    ['$$$x__y$$$2 [docs](ref)', '$$$x__y$$$2 docs'],
    ['`$$$x$$$+[docs](ref)` **ok**', '$$$x$$$+[docs](ref) ok'],
  ])('matches complete equal-length dollar delimiters (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    [String.raw`[\(x\in[0,1)\)](guide)`, String.raw`\(x\in[0,1)\)`],
    [String.raw`[\(open](d) [\(x\in[0,1)\)](r)`, String.raw`\(open \(x\in[0,1)\)`],
    [String.raw`[\((0,1] + [2,3)\)](r)`, String.raw`\((0,1] + [2,3)\)`],
    [String.raw`[\(x\in[0,1)\)](r) \(x= [**end** \)](d)`, String.raw`\(x\in[0,1)\) \(x= end \)`],
    [String.raw`[\(P[X](<0)+[0,1)\)](a) [docs](v) \(Q[Y](>0)\)`, String.raw`\(P[X](<0)+[0,1)\) docs \(Q[Y](>0)\)`],
    [String.raw`\(P[i](a "x)+[0,1)\) [docs](v) \(Q[j](b")\)`, String.raw`\(P[i](a "x)+[0,1)\) docs \(Q[j](b")\)`],
    [String.raw`\(see[doc](v(2)/a\)b) **ok**`, String.raw`\(seedoc ok`],
    [String.raw`\(see [doc](ref "a)b\)c](x)") **ok**`, String.raw`\(see doc ok`],
    [String.raw`[\(x\in[0,1)\)](v\)2) **ok**`, String.raw`\(x\in[0,1)\) ok`],
    [String.raw`[Range \([a,b)\) here](v(2)) **end**`, String.raw`Range \([a,b)\) here end`],
    [String.raw`![\(x\in[0,1)\cup[2,3)\)](plot) [doc](r)`, String.raw`\(x\in[0,1)\cup[2,3)\) doc`],
    [String.raw`[\(\left[0,1\right)\)](api/$id) **ok**`, String.raw`\(\left[0,1\right)\) ok`],
    [String.raw`[\([i__j,n)\) and $[a,b)$](ref)`, String.raw`\([i__j,n)\) and $[a,b)$`],
    [String.raw`[a [b] \(x\in[0,1)\)](ref) **ok**`, String.raw`a [b] \(x\in[0,1)\) ok`],
    [String.raw`[\(a\in[0,1)\)](one) [\(b\in[1,2)\)](two)`, String.raw`\(a\in[0,1)\) \(b\in[1,2)\)`],
    [String.raw`[\(f[i](t)\in[a,b)\)](guide) **end**`, String.raw`\(f[i](t)\in[a,b)\) end`],
    [String.raw`[\(x\in[0,1)=f[i](t)\)](doc)`, String.raw`\(x\in[0,1)=f[i](t)\)`],
    [String.raw`[\(x\in[0,1)=a\\b\)](img)`, String.raw`\(x\in[0,1)=a\\b\)`],
    [String.raw`**https://a.test/x**[\(x\in[0,1)\)](doc) **ok**`, String.raw`https://a.test/x\(x\in[0,1)\) ok`],
    [String.raw`[\[x\in[a,b)\]](guide)`, String.raw`\[x\in[a,b)\]`],
    [String.raw`[\(x\in[0,1)\)](` + 'guide/'.repeat(20) + ') **ok**', String.raw`\(x\in[0,1)\) ok`],
    [String.raw`[\(x=](v) **after** \)`, String.raw`\(x= after \)`],
    [String.raw`\(x= [**end** \)](v)`, String.raw`\(x= end \)`],
    [String.raw`[\(x=](a\)b) **ok**`, String.raw`\(x= ok`],
    [String.raw`[\[**done**\]](ref) **ok**`, String.raw`\[done\] ok`],
  ])('keeps backslash math separate from link-label brackets (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['[$[0,1)$](guide)', '$[0,1)$'],
    ['[$1∈[0,2)$+$x__y$](guide)', '$1∈[0,2)$+$x__y$'],
    ['[$[a,b[$units](doc)', '$[a,b[$units'],
    ['Cost $3 see [$[a,b)$ and $[c,d)$](ref) **ok**', 'Cost $3 see $[a,b)$ and $[c,d)$ ok'],
    ['[cost $3, see [$x__y$](d)]', '[cost $3, see $x__y$]'],
    ['[$2+[0,1)$](guide) [$1∈[0,2)$](more)', '$2+[0,1)$ $1∈[0,2)$'],
    ['[a [b] $[a,b[$](guide) **ok**', 'a [b] $[a,b[$ ok'],
    ['[$[i__j$ units](guide) **ok**', '$[i__j$ units ok'],
    ['$[0,1)$ $3, see [$x__y$](ref)', '$[0,1)$ $3, see $x__y$'],
    ['$P[X](<0)+[0,1)$ [docs](ref) $Q[Y](>0)$', '$P[X](<0)+[0,1)$ docs $Q[Y](>0)$'],
    ['**https://a.test/x**[$(0,1]$](r) **ok**', 'https://a.test/x$(0,1]$ ok'],
    ['**https://a.test/x**[$(0,1] + [2,3)$](r)', 'https://a.test/x$(0,1] + [2,3)$'],
    ['[https://a.test/?f[$k]=$v](site)[docs](api/$id)', 'https://a.test/?f[$k]=$vdocs'],
    ['[https://a.test/?f[x]=$v](site)[docs](api/$id)', 'https://a.test/?f[x]=$vdocs'],
    ['[Range $x \\in [a,b)$ here](v(2)) **ok**', 'Range $x \\in [a,b)$ here ok'],
    ['![$$ [0,1) \\cup [2,3) $$](plot) [next](doc)', '$$ [0,1) \\cup [2,3) $$ next'],
    ['[$$$[0,\\infty)$$$](api/$key) **done**', '$$$[0,\\infty)$$$ done'],
    ['[$\\left[0,1\\right)$](ref) [$[2,3)$](other)', '$\\left[0,1\\right)$ $[2,3)$'],
    ['Cost $3, see [$[0,1)$](api/$ref) **now**', 'Cost $3, see $[0,1)$ now'],
    ['Cost $3 \\(a\\\\b\\) [$x__y$](ref) **end**', 'Cost $3 \\(a\\\\b\\) $x__y$ end'],
    ['Cost $3 [\\(f[i](x)=a\\\\b\\)=$[0,1)$](r)', 'Cost $3 \\(f[i](x)=a\\\\b\\)=$[0,1)$'],
    ['[$2 \\in [1,3)$](' + 'guide/'.repeat(20) + ') **end**', '$2 \\in [1,3)$ end'],
    ['[**range** $[i__j,n)$ and $x__y$](d)', 'range $[i__j,n)$ and $x__y$'],
    ['Cost $3, see [rate (USD)=$x__y$](api/$key) **now**', 'Cost $3, see rate (USD)=$x__y$ now'],
    ['[$[0,1]$](closed) [$(0,1]$](other)', '$[0,1]$ $(0,1]$'],
  ])('keeps intervals inside dollar math in link labels (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['[Cost $3](pricing) **', 'Cost $3 ', '**'],
    ['[$3](r)', '$3', ''],
    ['[Cost $3.50](v(2)) — ', 'Cost $3.50 — ', ''],
    ['[Cost $3](pricing) + ', 'Cost $3 + ', ''],
    ['[Cost $3](pricing) =', 'Cost $3 =', ''],
    ['[US$12](fee) *', 'US$12 ', '*'],
    ['![Only $4](price.png) **', 'Only $4 ', '**'],
    ['[**Cost** $3](pricing) **', 'Cost $3 ', '**'],
    ['[Cost $3](price "USD") **', 'Cost $3 ', '**'],
    ['[Cost $3](<price list>) **', 'Cost $3 ', '**'],
    ['[Cost $3](' + 'fees/'.repeat(24) + ') **', 'Cost $3 ', '**'],
    ['[Cost $3 [USD]](r) **', 'Cost $3 [USD] ', '**'],
    ['[Cost $3](r)[docs](guide) **', 'Cost $3docs ', '**'],
    ['[Cost $3](r) [formula](d) **', 'Cost $3 formula ', '**'],
    ['[Cost $3](r) [', 'Cost $3 ', '](matrix)'],
    ['[Cost $3](api/$key) **', 'Cost $3 ', '**'],
    ['[Cost $3](https://a.test/price)', 'Cost $3', ''],
    ['[docs](https://a.test/price)', 'docs', ''],
    ['[Cost $3](r) **[', 'Cost $3 ', '](m)**'],
    ['[Cost $3](r) and [$5](v) **', 'Cost $3 and $5 ', '**'],
  ])('keeps a following dollar matrix outside a price label (case %#)', (prefix, expected, suffix) => {
    const matrix = String.raw`$\begin{matrix}1\\2\end{matrix}$`;
    expect(botGroupLiveTaskReplyLine(prefix + matrix + suffix)).toBe(expected + matrix);
  });

  it.each([
    ['[Cost $3](r) **$a__b$**', 'Cost $3 $a__b$'],
    ['[Cost $3](r) **$P[X](<0)$** [next](d)', 'Cost $3 $P[X](<0)$ next'],
    ['[Cost $3](r) **$[i__j,n)$**', 'Cost $3 $[i__j,n)$'],
    ['[Cost $3](r) **$$a__b$$**', 'Cost $3 $$a__b$$'],
    ['[Price $3 + x__y$](r) **$a__b$**', 'Price $3 + x__y$ $a__b$'],
    ['[Range $P[X](<0)$](guide) **$a__b$**', 'Range $P[X](<0)$ $a__b$'],
    ['[Range $[i__j,n)$](guide) **$a__b$**', 'Range $[i__j,n)$ $a__b$'],
    ['[$3](r) [$](s) **$a__b$**', '$3 $ $a__b$'],
    ['[Cost $3 **$a__b$**](ref)', 'Cost $3 $a__b$'],
    ['[Cost $3](r) **$x \\in [i__j,n)$**', 'Cost $3 $x \\in [i__j,n)$'],
    ['[Cost $3](r) **$f [k](0,1] + x__y$**', 'Cost $3 $f [k](0,1] + x__y$'],
    ['[Cost $3](r) [range $f(0,1](x__y)$](r)', 'Cost $3 range $f(0,1](x__y)$'],
    [String.raw`[Cost $3](r) **$x\](y)=a\\b$**`, String.raw`Cost $3 $x\](y)=a\\b$`],
    ['[Cost $3](https://a.test/price)$P[X](<0)$', 'Cost $3$P[X](<0)$'],
    ['[Cost $3 \\[USD](r) **$x__y$**', 'Cost $3 \\[USD $x__y$'],
    ['**$x__y$**', '$x__y$'],
  ])('keeps complete dollar math within its own label or prose (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each(['$', '$$'])('keeps %s in URLs separate from math and links', (mark) => {
    const left = 'https://a.test/' + mark + 'x';
    const right = 'https://b.test/?v=' + mark + 'y';
    expect(botGroupLiveTaskReplyLine(left + ' [docs](d) ' + right)).toBe(left + ' docs ' + right);
  });

  it.each([
    ['See**PR https://a.test/42**', 'SeePR https://a.test/42'],
    ['See*PR https://a.test/42*', 'SeePR https://a.test/42'],
    ['v2**PR https://a.test/x__y**!', 'v2PR https://a.test/x__y!'],
    ['See**https://a.test/42**.', 'Seehttps://a.test/42.'],
    ['See***PR https://a.test/42***', 'SeePR https://a.test/42'],
    ['See**PR https://a.test/42**[docs](ref)', 'SeePR https://a.test/42docs'],
    ['See**PR https://a.test/a__b**—done', 'SeePR https://a.test/a__b—done'],
    ['See**PR https://a.test/42**后续', 'SeePR https://a.test/42后续'],
    ['See**PR https://a.test/a https://b.test/b**', 'SeePR https://a.test/a https://b.test/b'],
    ['See**PR https://a.test/?q=*draft*&p=1**', 'SeePR https://a.test/?q=*draft*&p=1'],
    ['See**PR** https://a.test/42**', 'SeePR https://a.test/42**'],
    ['See*PR* https://a.test/42*', 'SeePR https://a.test/42*'],
    ['See**(PR) https://a.test/42**', 'See**(PR) https://a.test/42**'],
    ['See** PR https://a.test/42**', 'See** PR https://a.test/42**'],
    ['See ** PR https://a.test/42**', 'See ** PR https://a.test/42**'],
    ['See**PR [docs](guide) https://a.test/42**', 'SeePR docs https://a.test/42'],
    ['See**🙂 PR https://a.test/42**', 'See**🙂 PR https://a.test/42**'],
    ['See https://a.test/42**', 'See https://a.test/42**'],
  ])('tracks intraword asterisk emphasis ending at a URL (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['Done~~old https://a.test/42~~', 'Doneold https://a.test/42'],
    ['v2~~https://a.test/~user/a__b~~!', 'v2https://a.test/~user/a__b!'],
    ['café~~旧版 https://a.test/x~~', 'café旧版 https://a.test/x'],
    ['[v1~~old~~](guide)', 'v1old'],
    ['[v1~~🙂~~](guide)', 'v1🙂'],
    ['[v1~~old *~~](guide)', 'v1old *'],
    ['v1~~file *~~ https://a.test/path*', 'v1file * https://a.test/path*'],
    ['v1~~old **draft~~ new**', 'v1old **draft new**'],
    ['**old ~~item** x~~', 'old ~~item x~~'],
    ['**Done~~old https://a.test/42~~**', 'Doneold https://a.test/42'],
    ['v1~~old https://a.test/42~~[docs](guide)', 'v1old https://a.test/42docs'],
    ['v1~~draft [docs](guide)~~', 'v1draft docs'],
    ['[a~~b~~c~~d~~e](v)后续', 'abcde后续'],
    ['[v1~~old https://a.test/42~~](guide)', 'v1old https://a.test/42'],
    ['[v1~~old!~~](guide) https://a.test/x~~', 'v1old! https://a.test/x~~'],
    ['Done~~old~~v2 https://a.test/x~~', 'Doneoldv2 https://a.test/x~~'],
    ['Done~~old [v1~~draft~~](r) https://a.test/x~~', 'Doneold v1draft https://a.test/x'],
    ['Start https://a.test/x v1~~old~~v2', 'Start https://a.test/x v1oldv2'],
    ['v1~~old~~ and `v2~~raw~~`', 'v1old and v2~~raw~~'],
  ])('pairs intraword strikethrough in text, links and URL wrappers (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['Done~~ old https://a.test/42~~', 'Done~~ old https://a.test/42~~'],
    ['v1~~.log https://a.test/42~~', 'v1~~.log https://a.test/42~~'],
    ['[v1~~(old)~~](ref)', 'v1~~(old)~~'],
    ['[v1~~old!~~x](ref)', 'v1~~old!~~x'],
    ['[v1~~old ~~](guide)', 'v1~~old ~~'],
    ['[v1~~old](guide) https://a.test/x~~', 'v1~~old https://a.test/x~~'],
    ['v1~~~old https://a.test/42~~~', 'v1~~~old https://a.test/42~~~'],
    ['v1~~old https://a.test/42~~~', 'v1~~old https://a.test/42~~~'],
    ['v1~~old https://a.test/42~', 'v1~~old https://a.test/42~'],
    ['v1~old https://a.test/42~~', 'v1~old https://a.test/42~~'],
    ['v1~~old https://a.test/42~~~~', 'v1~~old https://a.test/42~~~~'],
    ['~~*See [~~https://a.test/x~~](guide)*~~后续', '~~See https://a.test/x~~后续'],
    ['[v1~~old](guide)~~', 'v1~~old~~'],
    ['v1~~[old](guide)~~', 'v1~~old~~'],
    ['v1~~unfinished', 'v1~~unfinished'],
    ['a~~old **~~x', 'a~~old **~~x'],
    ['[v1~~old~~](ref) https://a.test/x~~id~~', 'v1old https://a.test/x~~id~~'],
  ])('keeps literal tildes outside matched strikethrough (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['See__PR https://a.test/42__', 'See__PR https://a.test/42__'],
    ['See_PR https://a.test/42_', 'See_PR https://a.test/42_'],
    ['v2__PR https://a.test/a__b__!', 'v2__PR https://a.test/a__b__!'],
    ['See__https://a.test/42__', 'See__https://a.test/42__'],
    ['See __PR https://a.test/42__', 'See PR https://a.test/42'],
    ['See _PR https://a.test/42_', 'See PR https://a.test/42'],
    ['See (__PR https://a.test/42__)', 'See (PR https://a.test/42)'],
    ['__Read a__b at https://a.test/x__', 'Read a__b at https://a.test/x'],
    ['See**PR https://a.test/path__**', 'SeePR https://a.test/path__'],
    ['See__PR__ https://a.test/a__b__', 'See__PR__ https://a.test/a__b__'],
    ['See __ PR https://a.test/42__', 'See __ PR https://a.test/42__'],
    ['See___PR https://a.test/42___', 'See___PR https://a.test/42___'],
    ['See https://a.test/path__', 'See https://a.test/path__'],
  ])('keeps intraword underscores literal while tracking URL emphasis (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['见 [__文档__](guide)后续 https://a.test/x', '见 文档后续 https://a.test/x'],
    ['请[__查看__](doc)说明 https://a.test/x__', '请查看说明 https://a.test/x__'],
    ['A[__docs__](r)B https://a.test/x', 'AdocsB https://a.test/x'],
    ['见[_文档_](guide)后续 https://a.test/x_', '见文档后续 https://a.test/x_'],
    ['见[__一__](a)[__二__](b)后续 https://a.test/x', '见一二后续 https://a.test/x'],
    ['见![__图__](pic)示例 https://a.test/x', '见图示例 https://a.test/x'],
    ['前[__`a__b`__](r)后 https://a.test/x', '前a__b后 https://a.test/x'],
    ['前[__$x__y$__](r)后 https://a.test/x', '前$x__y$后 https://a.test/x'],
    ['见[__资料__](<a)b>)详情 https://a.test/x', '见资料详情 https://a.test/x'],
    ['https://a.test/x[__文档__](r)后续 https://b.test/y', 'https://a.test/x文档后续 https://b.test/y'],
    ['请[__https://a.test/abc___](r)说明 https://b.test/y__', '请https://a.test/abc_说明 https://b.test/y__'],
    ['__Read [__file__](d)后续 at https://a.test/x__', 'Read file后续 at https://a.test/x'],
    ['See *[docs](r)* at https://a.test/x*', 'See docs at https://a.test/x*'],
    ['见[_文档_](guide)后续', '见文档后续'],
    ['见[__文档__](guide)后续', '见文档后续'],
    ['前[café__v2](r)后 https://a.test/x__', '前café__v2后 https://a.test/x__'],
    ['前[__file__name__](d)后', '前file__name后'],
    ['_See [_docs_](r)_ after', 'See docs after'],
    ['[*.ts](guide) https://a.test/*', '*.ts https://a.test/*'],
    ['[x__$x__y$](r) **end**', 'x__$x__y$ end'],
    ['**Read [https://a.test/x**](d) then https://b.test/y**', 'Read https://a.test/x** then https://b.test/y'],
    ['**[https://a.test/x**](r)**', 'https://a.test/x**'],
    ['**See [foo**](r) next https://a.test/x**', 'See foo** next https://a.test/x'],
    ['**See [**foo](r) next https://a.test/x**', 'See **foo next https://a.test/x'],
  ])('keeps emphasis inside link labels separate from neighboring words (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['**Updated (**config**) at https://a.test/42**', 'Updated (config) at https://a.test/42'],
    ['**外层（**配置**）见 https://a.test/x**', '外层（配置）见 https://a.test/x'],
    ['**外层（**https://a.test/x**）见 https://b.test/y**', '外层（https://a.test/x）见 https://b.test/y'],
    ['**Read “**file**” at https://a.test/x**', 'Read “file” at https://a.test/x'],
    ['__Read 「__item__」 at https://a.test/x__', 'Read 「item」 at https://a.test/x'],
    ['*Read (*item*) at https://a.test/x*', 'Read (item) at https://a.test/x'],
    ['_Read (_item_) at https://a.test/x_', 'Read (item) at https://a.test/x'],
    ['***Read (***item***) at https://a.test/x***', 'Read (item) at https://a.test/x'],
    ['**Read 🔹**item**🔹 at https://a.test/x**', 'Read 🔹item🔹 at https://a.test/x'],
    ['**See:**config** at https://a.test/x**', 'See:config at https://a.test/x'],
    ['**Updated (**config**) at https://a.test/x***!', 'Updated (config) at https://a.test/x*!'],
    ['**See (**one**) and (**two**) at https://a.test/x**', 'See (one) and (two) at https://a.test/x'],
    ['__Read (__item__) at https://a.test/x__*!', 'Read (item) at https://a.test/x*!'],
    ['**Read (**item**) at https://a.test/x**__!', 'Read (item) at https://a.test/x__!'],
    ['**Done (ok)** at https://a.test/42**', 'Done (ok) at https://a.test/42**'],
    ['**Done (ok)**! See https://a.test/42**', 'Done (ok)! See https://a.test/42**'],
    ['**Use `x`**; see https://a.test/x**', 'Use x; see https://a.test/x**'],
  ])('closes URL emphasis only at a right-flanking marker (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    '*See https://a.test/*中文',
    '*查看 https://a.test/目录/*文件.txt',
    '*Read https://a.test/项目/*日志/详情',
    '*See https://a.test/目录/*日本語',
    '*See https://a.test/目录/*かな',
    '*See https://a.test/file.*中文',
    '*See https://a.test/?q=*中文',
    '*See https://a.test/#*中文',
    '*See https://a.test/)*中文',
    '*See https://a.test/~*中文',
    '*See https://a.test/_*中文',
    '*See https://a.test/*).*中文',
    '*See https://a.test/📁*中文',
    '*See https://a.test/份：部分/*中文',
    '*See https://a.test/图，集/目录/*文件',
    '*See https://a.test/目录/*图/*文件',
    '**See https://a.test/*中文',
    '__See https://a.test/目录/*中文',
    '**See https://a.test/目录/**中文',
    '***See https://a.test/***中文',
    '~~See https://a.test/~~中文',
    '_See https://a.test/_中文',
  ])('keeps literal markers after URL punctuation before CJK text (case %#)', (reply) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(reply);
  });

  it.each([
    ['*See https://a.test/*中文*', 'See https://a.test/*中文'],
    ['**See https://a.test/*中文**', 'See https://a.test/*中文'],
    ['*See https://a.test/目录/*图 and _x_*', 'See https://a.test/目录/*图 and x'],
    ['**See https://a.test/目录/**中文/图**', 'See https://a.test/目录/**中文/图'],
    ['*See https://a.test/目录/*中文*后续', 'See https://a.test/目录/*中文后续'],
    ['**See https://a.test/份：部分/**中文**', 'See https://a.test/份：部分/**中文'],
    ['*See https://a.test/图，集/*文件*', 'See https://a.test/图，集/*文件'],
    ['**See https://a.test/**中文 and [f](r)**后续', 'See https://a.test/**中文 and f后续'],
    ['**See (*https://a.test/目录/*图*).**后续', 'See (https://a.test/目录/*图).后续'],
    ['**See https://a.test/目录**：请看 **说明**', 'See https://a.test/目录：请看 说明'],
    ['*See https://a.test/目录*，再读 [说明](r)', 'See https://a.test/目录，再读 说明'],
    ['*See https://a.test/*中文 and https://b.test/y*', 'See https://a.test/*中文 and https://b.test/y'],
    ['[https://a.test/目录/*中文](r)', 'https://a.test/目录/*中文'],
    ['[**https://a.test/目录/**中文说明](r)', 'https://a.test/目录/中文说明'],
    ['*See https://a.test/*中文 [*https://b.test/*说明](r)', '*See https://a.test/*中文 https://b.test/说明'],
    ['*See https://a.test/*文件 [docs](r) `a_b`', '*See https://a.test/*文件 docs a_b'],
    ['**See https://a.test/目录**中文', 'See https://a.test/目录中文'],
    ['*See https://a.test/文件*后续', 'See https://a.test/文件后续'],
    ['**See https://a.test/v(2)**后续', 'See https://a.test/v(2)后续'],
    ['**See https://a.test/path_**后续', 'See https://a.test/path_后续'],
    ['~~See https://a.test/files**~~完成', 'See https://a.test/files**完成'],
    ['**_https://a.test/项目_**中文', 'https://a.test/项目中文'],
  ])('distinguishes CJK URL paths from closing emphasis (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    'café*.log at https://a.test/*',
    'cafe\u0301**/logs at https://a.test/**',
    '文件*.ts 见 https://a.test/*后续',
    'пакет*.txt at https://a.test/a__b*!',
    'v٣*? at https://a.test/*',
    '𐐀*.js at https://a.test/*',
    '𝟙**/src at https://a.test/**',
    'β***.log at https://a.test/***',
    '項目２*（注） https://a.test/x*',
    'α**🙂 at https://a.test/**',
  ])('keeps wildcard stars after Unicode letters and numbers (case %#)', (reply) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(reply);
  });

  it.each([
    ['café*PR https://a.test/42*', 'caféPR https://a.test/42'],
    ['cafe\u0301**中文 https://a.test/x**', 'cafe\u0301中文 https://a.test/x'],
    ['𝟙***https://a.test/x***!', '𝟙https://a.test/x!'],
    ['[café*.log](files) at https://a.test/*', 'café*.log at https://a.test/*'],
    ['café*.log at **https://a.test/***', 'café*.log at https://a.test/*'],
    ['文件*.ts 见 *链接 https://a.test/**', '文件*.ts 见 链接 https://a.test/*'],
  ])('distinguishes a wildcard from a later URL wrapper (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['**_See [**https://a.test/x**](r)_**', 'See https://a.test/x'],
    ['**_See [**https://a.test/x***](r)_**!', 'See https://a.test/x*!'],
    ['**_See [**https://a.test/x__**](r)_**.', 'See https://a.test/x__.'],
    ['**_See [**https://a.test/x**](r)_**[ok](d)', 'See https://a.test/xok'],
    ['**_See [**https://a.test/x**](r)_**后续', 'See https://a.test/x后续'],
    ['*__See [*https://a.test/x*](r)__*', 'See https://a.test/x'],
    ['_**Read [_https://a.test/x_](r)**_', 'Read https://a.test/x'],
    ['__*Read [__https://a.test/x__](r)*__', 'Read https://a.test/x'],
    ['~~**_See [**https://a.test/x**](r)_**~~', 'See https://a.test/x'],
    ['**A _B **C https://a.test/x**_**!', 'A B C https://a.test/x!'],
    ['**_See [**https://a.test/x**](r)_** and https://b.test/y**', 'See https://a.test/x and https://b.test/y**'],
    ['**_See [**https://a.test/?q=*draft***](r)_**!', 'See https://a.test/?q=*draft*!'],
  ])('removes each active layer of emphasis around a URL (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['[**https://a.test/42**/details](guide)', 'https://a.test/42/details'],
    ['[**https://a.test/x**/](r)', 'https://a.test/x/'],
    ['[_https://a.test/x_.txt](r)', 'https://a.test/x.txt'],
    ['[__https://a.test/x__-v2](r)', 'https://a.test/x-v2'],
    ['[~~https://a.test/x~~?edit=1](r)', 'https://a.test/x?edit=1'],
    ['[*https://a.test/x*#note](r)', 'https://a.test/x#note'],
    ['[**https://a.test/42**id](guide)', 'https://a.test/42id'],
    ['[***https://a.test/x***:80](r)', 'https://a.test/x:80'],
    ['[**See (*https://a.test/x*)**/docs](r)', 'See (https://a.test/x)/docs'],
    ['[**https://a.test/x**/**v2**](r)', 'https://a.test/x/v2'],
    ['[**https://a.test/x**/**https://b.test/y**](r)', 'https://a.test/x/https://b.test/y'],
    ['[__https://a.test/x__/__https://b.test/y__](r)', 'https://a.test/x/https://b.test/y'],
    ['![**https://a.test/42**/info](guide) now', 'https://a.test/42/info now'],
    ['前[**https://a.test/a__b**/x_y](g)[doc](r)后', '前https://a.test/a__b/x_ydoc后'],
    ['[**https://a.test/?q=*draft***&more](r)', 'https://a.test/?q=*draft*&more'],
    ['[*https://a.test/?q=*draft*&v=1*/details](r)', 'https://a.test/?q=*draft*&v=1/details'],
    ['[**https://a.test/x**/docs](r) **https://b.test/**/logs**', 'https://a.test/x/docs https://b.test/**/logs'],
    ['[**https://a.test/x**_beta](r)', 'https://a.test/x_beta'],
    ['[*https://a.test/x*~user](r)', 'https://a.test/x~user'],
    ['[**_https://a.test/x_**v2](r)', 'https://a.test/xv2'],
    ['[**https://a.test/x**/v**more**](r)', 'https://a.test/x/vmore'],
    ['[**https://a.test/x**/**(docs)**](r)', 'https://a.test/x/(docs)'],
    ['[*https://a.test/**/file_01*](r)', 'https://a.test/**/file_01'],
    ['[_https://a.test/__/file_01_](r)', 'https://a.test/__/file_01'],
    ['[**https://a.test/x**z**](r)', 'https://a.test/x**z'],
    ['[*https://a.test/**/v2*https://b.test/y](r)', 'https://a.test/**/v2https://b.test/y'],
  ])('ends URL emphasis before a suffix in a link label (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    'https://a.test/x**/docs',
    '*https://a.test/x**v2',
    '**https://a.test/x****v2',
    '__https://a.test/x__id',
    '_https://a.test/x_2',
    'https://a.test/a__b/x_y',
    'https://a.test/**/logs',
    'https://a.test/?q=*draft*&v=1',
    '**https://a.test/x\\**/docs',
    '~~https://a.test/x~~~/docs',
  ])('keeps literal markers within URL labels (case %#)', (label) => {
    expect(botGroupLiveTaskReplyLine('[' + label + '](r)')).toBe(label);
  });

  it.each([
    ['**See (*https://a.test/x*)**', 'See (https://a.test/x)'],
    ['**See (*https://a.test/x*).**!', 'See (https://a.test/x).!'],
    ['*Read (**https://a.test/a(b)**)*', 'Read (https://a.test/a(b))'],
    ['__Read (_https://a.test/a__b_)__', 'Read (https://a.test/a__b)'],
    ['~~Read [*https://a.test/x*]~~', 'Read [https://a.test/x]'],
    ['**Read (~~https://a.test/old~~)**', 'Read (https://a.test/old)'],
    ['**Read (*see [__https://a.test/x__]*).**', 'Read (see [https://a.test/x]).'],
    ['*See (*https://a.test/x*)*', 'See (https://a.test/x)'],
    ['***See (***https://a.test/x***)***', 'See (https://a.test/x)'],
    ['***Read (**https://a.test/x**)***', 'Read (https://a.test/x)'],
    ['**See (*https://a.test/x*)**后续', 'See (https://a.test/x)后续'],
    ['**See (*https://a.test/x*),** [docs](r)', 'See (https://a.test/x), docs'],
    ['**See (*https://a.test/x*)**[docs](r)', 'See (https://a.test/x)docs'],
    ['[**Read (*https://a.test/x*)**](guide) now', 'Read (https://a.test/x) now'],
    ['[**Read [*https://a.test/x*]**](guide) now', 'Read [https://a.test/x] now'],
    ['[**Read [*https://a.test/q[k]=x*]**](guide)', 'Read [https://a.test/q[k]=x]'],
  ])('keeps punctuation between paired URL emphasis markers (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['**See (https://a.test/path*)**', 'See (https://a.test/path*)'],
    ['**See (*https://a.test/f(*)*)**', 'See (https://a.test/f(*))'],
    ['**See (*https://a.test/?q=*draft**)**', 'See (https://a.test/?q=*draft*)'],
    ['**See (*https://a.test/x*)** and https://b.test/y*', 'See (https://a.test/x) and https://b.test/y*'],
    ['*See **https://a.test/f(*)** and https://b.test/y*', 'See https://a.test/f(*) and https://b.test/y'],
    ['*See **https://a.test/?q[*]** and https://b.test/y*', 'See https://a.test/?q[*] and https://b.test/y'],
    ['*See _https://a.test/**._ and https://b.test/y*', 'See https://a.test/**. and https://b.test/y'],
    ['_See **https://a.test/?q=__.** and https://b.test/y_', 'See https://a.test/?q=__. and https://b.test/y'],
    [String.raw`*See _https://a.test/x\**._ and https://b.test/y*`, String.raw`See https://a.test/x\**. and https://b.test/y`],
    ['*See *https://a.test/**.* and https://b.test/y*', 'See https://a.test/**. and https://b.test/y'],
    ['_See _https://a.test/?q=__._ and https://b.test/y_', 'See https://a.test/?q=__. and https://b.test/y'],
    ['*See *https://a.test/f(*)* and https://b.test/y*', 'See https://a.test/f(*) and https://b.test/y'],
  ])('keeps literal URL markers separate from nested emphasis (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    'araç_v2 at https://a.test/build_',
    'café__v2 at https://a.test/build__',
    'cafe\u0301_v2 at https://a.test/build_',
    '变量_版本 at https://a.test/构建_',
    'пакет_β at https://a.test/a__b_!',
    '項目２__a at https://a.test/build__',
    'v٣_更新 at https://a.test/build_',
    '𐐀_v2 at https://a.test/build_',
    '𝟙__v2 at https://a.test/build__',
    'α___β at https://a.test/build___',
    'café__https://a.test/build__',
    '项目_https://a.test/build_',
    '変数__https://a.test/build__',
  ])('preserves Unicode identifiers and literal URL underscores (case %#)', (reply) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(reply);
  });

  it.each([
    ['_Read araç_v2 at https://a.test/x_', 'Read araç_v2 at https://a.test/x'],
    ['__Read a__β at https://a.test/x__', 'Read a__β at https://a.test/x'],
    ['__Read a__𝟙 at https://a.test/x__', 'Read a__𝟙 at https://a.test/x'],
    ['_Read a_版本 at https://a.test/x_', 'Read a_版本 at https://a.test/x'],
    ['[café_v2](guide) at https://a.test/x_', 'café_v2 at https://a.test/x_'],
    ['__资料 https://a.test/x__后续', '资料 https://a.test/x后续'],
    ['_Read 变量_版本 at https://a.test/项目_编号_', 'Read 变量_版本 at https://a.test/项目_编号'],
    ['__Read a__β at https://a.test/目录__文件__!', 'Read a__β at https://a.test/目录__文件!'],
    ['__https://a.test/项目__编号__后续', 'https://a.test/项目__编号后续'],
    ['__https://a.test/x__或__https://b.test/y__', 'https://a.test/x或https://b.test/y'],
    ['❤️__PR https://a.test/x__', '❤️PR https://a.test/x'],
    ['café**PR https://a.test/x**', 'caféPR https://a.test/x'],
  ])('distinguishes Unicode word boundaries from URL emphasis (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    [String.raw`\***Important**`, String.raw`\*Important`],
    [String.raw`\***Created https://a.test/42**`, String.raw`\*Created https://a.test/42`],
    [String.raw`\**read*`, String.raw`\*read`],
    [String.raw`\__read_`, String.raw`\_read`],
    [String.raw`\___Update__`, String.raw`\_Update`],
    [String.raw`\~~~old~~`, String.raw`\~old`],
    [String.raw`\****now***`, String.raw`\*now`],
    [String.raw`[\***Important**](guide)`, String.raw`\*Important`],
    [String.raw`[\___Update__](guide) https://a.test/x__`, String.raw`\_Update https://a.test/x__`],
    [String.raw`\***[docs](ref)** and \~~~draft~~`, String.raw`\*docs and \~draft`],
    [String.raw`\___See https://a.test/a__b__!`, String.raw`\_See https://a.test/a__b!`],
    [String.raw`\~~~See https://a.test/~user~~`, String.raw`\~See https://a.test/~user`],
    [String.raw`\***Created https://a.test/42**[docs](r)`, String.raw`\*Created https://a.test/42docs`],
    [String.raw`**tail\***`, String.raw`tail\*`],
    [String.raw`\***one\*** and \**two*`, String.raw`\*one\* and \*two`],
    [String.raw`\\***Read https://a.test/42***`, String.raw`\Read https://a.test/42`],
    [String.raw`\\\***Read https://a.test/42**`, String.raw`\\*Read https://a.test/42`],
    [String.raw`\***one\***.`, String.raw`\*one\*.`],
    [String.raw`\***中文\***后续`, String.raw`\*中文\*后续`],
    [String.raw`\*_next_`, String.raw`\*next`],
    [String.raw`\***outer *inner***`, String.raw`\*outer inner`],
    [String.raw`\**see **link https://a.test/p***`, String.raw`\*see link https://a.test/p`],
    [String.raw`*\***see https://a.test/p***`, String.raw`\*see https://a.test/p`],
    [String.raw`\***see https://a.test/p\***`, String.raw`\*see https://a.test/p\*`],
    [String.raw`\***see https://a.test/p\\**`, String.raw`\*see https://a.test/p\\`],
    [String.raw`\***.ts and \***.js at https://a.test/***`, String.raw`\***.ts and \***.js at https://a.test/***`],
    [String.raw`***Files \***.ts at https://a.test/***`, String.raw`Files \***.ts at https://a.test/`],
    [String.raw`\***see https://a.test/x* and https://b.test/y**`, String.raw`\*see https://a.test/x* and https://b.test/y`],
    [String.raw`\**see https://a.test/x** and https://b.test/y*`, String.raw`\*see https://a.test/x** and https://b.test/y`],
    [String.raw`\***unfinished`, String.raw`\***unfinished`],
    [String.raw`\*** old**`, String.raw`\*** old**`],
  ])('escapes only the first character before an emphasis run (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    String.raw`Matches \*.log at https://a.test/*`,
    String.raw`Matches \*.log and \*.txt at https://a.test/a__b*`,
    String.raw`Find \**/logs at https://a.test/**`,
    String.raw`Pick \_tmp at https://a.test/path_`,
    String.raw`Pick \__tmp at https://a.test/path__`,
    String.raw`Match \~~old at https://a.test/path~~`,
    String.raw`查询 \*.log 见 https://a.test/*后续`,
    String.raw`Files \*.ts in https://a.test/?q=*.ts&filter=*.`,
  ])('keeps escaped patterns and literal URL suffixes (case %#)', (reply) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(reply);
  });

  it.each([
    [String.raw`See \\*PR https://a.test/42*`, String.raw`See \PR https://a.test/42`],
    [String.raw`See \\\*.log at https://a.test/*`, String.raw`See \\*.log at https://a.test/*`],
    [String.raw`See \\\\**PR https://a.test/a__b**!`, String.raw`See \\PR https://a.test/a__b!`],
    [String.raw`See \\\__name at https://a.test/x__`, String.raw`See \\__name at https://a.test/x__`],
    [String.raw`*Find \*.log at https://a.test/x*`, String.raw`Find \*.log at https://a.test/x`],
    [String.raw`**Find \**/logs at https://a.test/x**`, String.raw`Find \**/logs at https://a.test/x`],
    [String.raw`Files [\*.log](guide) at https://a.test/*[docs](r)`, String.raw`Files \*.log at https://a.test/*docs`],
    [String.raw`\*.log https://a.test/* **next https://b.test/b**`, String.raw`\*.log https://a.test/* next https://b.test/b`],
  ])('separates escaped markers from real URL emphasis (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it('keeps the text after a long link touching a bold URL', () => {
    const reply = '**Created https://a.test/x**[docs](' + 'guide/'.repeat(20) + 'index) **ready**';
    expect(botGroupLiveTaskReplyLine(reply)).toBe('Created https://a.test/xdocs ready');
  });

  it.each([
    ['**Created https://a.test/x**[docs](guide)', 'Created https://a.test/xdocs'],
    ['https://a.test/x[read me](v(2)) [next](more)', 'https://a.test/xread me next'],
    ['__https://a.test/a__b__![logo](<file name>) **end**', 'https://a.test/a__blogo end'],
    ['**https://a.test/x**[`__init__`](ref) [go](d)', 'https://a.test/x__init__ go'],
    ['*See https://a.test/x*[docs](guide)', 'See https://a.test/xdocs'],
    ['https://a.test/x[_docs_](abc)[next](v)', 'https://a.test/xdocsnext'],
    ['https://a.test/x[a [b] c](ref "a)b") `link`', 'https://a.test/xa [b] c link'],
    ['https://a.test/x[https://b.test/y__1](go) **ok**', 'https://a.test/xhttps://b.test/y__1 ok'],
    ['https://a.test/x[中文](a) and `[code](b)`', 'https://a.test/x中文 and [code](b)'],
    ['https://a.test/q?f[k]=$v[docs](api/$id) **ok**', 'https://a.test/q?f[k]=$vdocs ok'],
    ['https://a.test/q?f[key]=a__b [next](doc)', 'https://a.test/q?f[key]=a__b next'],
    ['https://a.test/x[unfinished](foo **more**', 'https://a.test/x[unfinished](foo more'],
    ['https://a.test/x\\[literal](r) [next](x)', 'https://a.test/x\\[literal](r) next'],
    [String.raw`https://a.test/x\![id](a) **done**`, String.raw`https://a.test/x\!id done`],
    [String.raw`https://a.test/x\\![id](a) **done**`, String.raw`https://a.test/x\\id done`],
    ['*[](r)[a](v)*', 'a'],
    ['[https://a.test/v[1]](doc) [next](d)', 'https://a.test/v[1] next'],
    ['[https://a.test/x](site)[_doc_](guide)', 'https://a.test/xdoc'],
    ['**[https://a.test/x](site)**[ok](doc)', 'https://a.test/xok'],
    ['[**https://a.test/x**](site)[docs](guide)', 'https://a.test/xdocs'],
    ['[https://a.test/x](site)**[ok](doc)**', 'https://a.test/xok'],
    ['https://a.test/a__b**[docs](guide)** done', 'https://a.test/a__bdocs done'],
    ['https://a.test/x*[more](guide)*', 'https://a.test/xmore'],
  ])('separates adjacent links from brackets in a URL (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['Value $2*3*4+https://e.test/x$ [ref](d)', 'Value $2*3*4+https://e.test/x$ ref'],
    ['$2.5*3*4 + http://e.test/x$ **ok**', '$2.5*3*4 + http://e.test/x$ ok'],
    ['[$2 + 3*4*5 + HTTPS://e.test/x$](d)', '$2 + 3*4*5 + HTTPS://e.test/x$'],
    ['$2 * 3*4*5 + https://e.test/x$ [ref](d)', '$2 * 3*4*5 + https://e.test/x$ ref'],
    ['$2*3*4 + x + https://e.test/x$', '$2*3*4 + x + https://e.test/x$'],
    ['$2 + https://e.test/x + a__b$ **ok**', '$2 + https://e.test/x + a__b$ ok'],
    ['$2 - https://e.test/x + **a**$ [ref](d)', '$2 - https://e.test/x + **a**$ ref'],
    ['$2 + [i](x) + https://e.test/x$ [ref](d)', '$2 + [i](x) + https://e.test/x$ ref'],
    ['$3 for **one** https://e.test/$sku', '$3 for one https://e.test/$sku'],
    ['$3 **100 credits** https://e.test/$sku', '$3 100 credits https://e.test/$sku'],
    ['$3 *2 months* https://e.test/?q=$', '$3 2 months https://e.test/?q=$'],
    ['$3 [plan](r?x=a*b) https://e.test/?q=$', '$3 plan https://e.test/?q=$'],
    ['$3+tax https://e.test/a **$a__b$**', '$3+tax https://e.test/a $a__b$'],
    ['$3/月 https://e.test/a **$x__y$**', '$3/月 https://e.test/a $x__y$'],
    ['$3 + **tax** https://e.test/a$b', '$3 + tax https://e.test/a$b'],
    ['$3 https://e.test/a - **$x__y$**', '$3 https://e.test/a - $x__y$'],
    ['$3 https://e.test/a **$2*3*4+http://a.test/v$**', '$3 https://e.test/a $2*3*4+http://a.test/v$'],
    ['$1,299.50/mo [plan](d) https://e.test/?q=$', '$1,299.50/mo plan https://e.test/?q=$'],
    ['$3，见**说明** https://e.test/$tag', '$3，见说明 https://e.test/$tag'],
  ])('distinguishes numeric math containing a URL from a price before one (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it('does not pair a price with a dollar in a link destination', () => {
    expect(botGroupLiveTaskReplyLine('$12.50 [docs](https://x.test/$v) **now**')).toBe('$12.50 docs now');
    expect(botGroupLiveTaskReplyLine('$3, see **[docs](a)** at https://x.test/$a')).toBe('$3, see docs at https://x.test/$a');
  });

  it.each([
    ['Cost $3, see [docs](api/$metadata) **now**.', 'Cost $3, see docs now.'],
    ['$12.50 [guide](../ref/v(2)?key=$value#part) and [more](#section)', '$12.50 guide and more'],
    ['[$5](#rate-$usd) ![stamp](img/$icon.png) **due**', '$5 stamp due'],
    ['Cost $4, [help](<file p$x.md>) [docs](ref "tag $id")', 'Cost $4, help docs'],
    ['Budget $8 [note](ref "item-$id") **sent**', 'Budget $8 note sent'],
    ['US$9 [a](x) [b](v\\)2/$id) **done**', 'US$9 a b done'],
    ['Cost $7 [info](api/$row) then $x__y$ and `$code`', 'Cost $7 info then $x__y$ and $code'],
    ['Cost $3, see [$x__y$](api/$metadata) **now**.', 'Cost $3, see $x__y$ now.'],
    ['Math $f[x](a__b)$ [ref](v/$x)', 'Math $f[x](a__b)$ ref'],
    [String.raw`Cost $3, [a \](v) b](api/$id) **now**`, String.raw`Cost $3, a \](v) b now`],
    [String.raw`Value $[a\](x__y$) [ref](w)`, String.raw`Value $[a\](x__y$) ref`],
    ['Cost $3, see [manual](' + 'v/'.repeat(60) + '$ref) **important**', 'Cost $3, see manual important'],
  ])('keeps prices and formulas separate from Markdown link destinations (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    [String.raw`[\(f[i](a__b)+g[j](t)\)](ref) **and** [next](doc)`, String.raw`\(f[i](a__b)+g[j](t)\) and next`],
    [String.raw`\(f[x](0,1]=a\\b\) [next](<a)b>)`, String.raw`\(f[x](0,1]=a\\b\) next`],
    [String.raw`Cost $3 \(f[i]($k)=a\\b\) [ref](api/$id)`, String.raw`Cost $3 \(f[i]($k)=a\\b\) ref`],
    [String.raw`Cost $3 \\[a$v](doc) **end**`, String.raw`Cost $3 \a$v end`],
    [String.raw`\(f[i](t) [next](doc)`, String.raw`\(fi next`],
    [String.raw`\[f[i](t)\) [next](doc)`, String.raw`\[fi\) next`],
    [String.raw`\(see [ref](a\)b "](x)") **end**`, String.raw`\(see ref end`],
    [String.raw`\(see [ref](v/](x)/a\)b) **end**`, String.raw`\(see ref end`],
    [String.raw`\[see [ref](a\]b) **end**`, String.raw`\[see ref end`],
  ])('distinguishes paired backslash math from Markdown links (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it('keeps ordinary escapes and Markdown outside paired math', () => {
    expect(botGroupLiveTaskReplyLine(String.raw`\\(a\\b\\) **next**`)).toBe(String.raw`\(a\b\) next`);
    expect(botGroupLiveTaskReplyLine(String.raw`\[a\\b\) [next](doc)`)).toBe(String.raw`\[a\b\) next`);
    expect(botGroupLiveTaskReplyLine('\\( `__code__` **next** \\)')).toBe('\\( __code__ next \\)');
    expect(botGroupLiveTaskReplyLine(String.raw`\(a\\b <https://x.test> \] [next](d)`)).toBe(String.raw`\(a\b <https://x.test> \] next`);
  });

  it('keeps a long link destination out of the summary between two bare URLs with backticks', () => {
    const reply = 'See https://a.test/a`b and [docs](' + 'path/'.repeat(24) + ') https://b.test/c`d **done**';
    expect(botGroupLiveTaskReplyLine(reply)).toBe('See https://a.test/a`b and docs https://b.test/c`d done');
  });

  it.each([
    ['https://a.test/a`b and `__init__`', 'https://a.test/a`b and __init__'],
    ['`__id__` https://a.test/`0`__v [docs](d)', '__id__ https://a.test/`0`__v docs'],
    ['https://a.test/q[k]=a``b [doc](r) http://b.test/c``d', 'https://a.test/q[k]=a``b doc http://b.test/c``d'],
    ['**https://a.test/x`y__z**[`__id__`](doc) **ok**', 'https://a.test/x`y__z__id__ ok'],
    ['https://a.test/?k[v]=x`y[`[doc](d)`](guide) **ok**', 'https://a.test/?k[v]=x`y[doc](d) ok'],
    ['https://a.test/a(b)`z[`]`](guide) **ok**', 'https://a.test/a(b)`z] ok'],
    ['[doc](https://a.test/a`b)`__id__` [end](ref)', 'doc__id__ end'],
    ['https://a.test/[x`y [doc](r) https://b.test/[c`d', 'https://a.test/[x`y doc https://b.test/[c`d'],
    ['https://a.test/x` [docs](r) https://b.test/y`', 'https://a.test/x` docs https://b.test/y`'],
    ['https://a.test/x`y `[literal](d)` [docs](doc)', 'https://a.test/x`y [literal](d) docs'],
    ['`https://a.test/x`[docs](ref) **ok**', 'https://a.test/xdocs ok'],
    ['``https://a.test/a`b`` [next](doc)', 'https://a.test/a`b next'],
  ])('distinguishes backticks in bare URLs from inline code (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it('keeps a long link target out of the summary between code spans', () => {
    const reply = 'Use `https://a.test`+`a b` and [docs](' + 'guide/'.repeat(20) + ') `c` **done**';
    expect(botGroupLiveTaskReplyLine(reply)).toBe('Use https://a.test+a b and docs c done');
  });

  it.each([
    ['Use `https://a.test`+`a b` and [docs](d) `c`', 'Use https://a.test+a b and docs c'],
    ['`http://a.test/x`/`__id__`', 'http://a.test/x/__id__'],
    ['Run ``https://a.test/a`b``+``[x](d)`` [read](r) ``z``', 'Run https://a.test/a`b+[x](d) read z'],
    ['`https://a.test/q[k]=v`+`a b` [doc](ref) `c`', 'https://a.test/q[k]=v+a b doc c'],
    ['[`https://a.test`/`a] b`](ref) [next](r) `c`', 'https://a.test/a] b next c'],
    ['[doc](https://a.test/x`y)`https://b.test`/`__id__`', 'dochttps://b.test/__id__'],
    ['https://a.test/x[`https://b.test`/`__id__`](ref)', 'https://a.test/xhttps://b.test/__id__'],
    ['[`http://a.test`/`]`](u`v) `http://b.test`/`a b` [d](r) `z`', 'http://a.test/] http://b.test/a b d z'],
    ['[http://a.test/[k`v]](r) http://a.test/`p`q [`z`](r)', 'http://a.test/[k`v] http://a.test/`p`q z'],
    ['http://a.test/[q`d] [`]`](s`v) `http://b.test`-`__q__`', 'http://a.test/[q`d] ] http://b.test-__q__'],
    ['https://a.test/q[k`v]=x [`x`](d) **ok**', 'https://a.test/q[k`v]=x x ok'],
    ['https://a.test/x[`a] b`](d) `__z__`', 'https://a.test/xa] b __z__'],
    ['http://a.test/[q`d][`[x](d)`](r) [d](r) `__z__`', 'http://a.test/[q`d][x](d) d __z__'],
    ['http://a.test/[q`d][`](`](r) [d](r) `__z__`', 'http://a.test/[q`d]]( d __z__'],
    ['[a](x`y) https://a.test/x`y [doc](r) `c`', 'a https://a.test/x`y doc c'],
    ['<https://a.test/a`b> https://b.test/x`y [doc](r) `c`', '<https://a.test/a`b> https://b.test/x`y doc c'],
    ['\\`https://a.test/x`y [doc](r) `c`', '`https://a.test/x`y doc c'],
  ])('respects code boundaries when scanning URLs (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it.each([
    ['See <i title="`">a</i> [docs](d) <i title="`">b</i>', 'See <i title="`">a</i> docs <i title="`">b</i>'],
    ["<i title='a`'>x</i> [go](d) <b id='b`'>y</b>", "<i title='a`'>x</i> go <b id='b`'>y</b>"],
    ['<i title="a > `"> [go](d) `__id__`', '<i title="a > `"> go __id__'],
    ['<x-btn a=1 disabled data-id="`"/> [d](r) `z`', '<x-btn a=1 disabled data-id="`"/> d z'],
    ["<x-i hidden lang = en :id = '>`' /> [d](r) `z`", "<x-i hidden lang = en :id = '>`' /> d z"],
    ['<B _a="" data-id="[`x`](r)" checked> [d](r)', '<B _a="" data-id="[`x`](r)" checked> d'],
    ['<i title="``">[text](r)</i> [d](r) ``a`b``', '<i title="``">text</i> d a`b'],
    ['<i title="[x](y) **k**">**a**</i> [doc](r)', '<i title="[x](y) **k**">a</i> doc'],
    ['[<b title="] `">**one**</b>](a) [go](r) `c`', '<b title="] `">one</b> go c'],
    ['<b data-q="https://a.test/x`y"> [docs](r) `a`', '<b data-q="https://a.test/x`y"> docs a'],
    ['<b title="`">[**https://a.test/x**/v](r)</b> `c`', '<b title="`">https://a.test/x/v</b> c'],
    ['``<b title="`">[x](y)</b>`` [go](r)', '<b title="`">[x](y)</b> go'],
    ['<i title="open `__x__` [go](r)', '<i title="open __x__ go'],
    ['<i title=`__x__`> [go](r)', '<i title=__x__> go'],
    ['<i id="x"title="`__x__`"> [go](r)', '<i id="x"title="__x__"> go'],
    ['<i title="`__x__`" data-id=> [go](r)', '<i title="__x__" data-id=> go'],
    ['<i title="`__x__`" / > [go](r)', '<i title="__x__" / > go'],
    ['\\<i title="`__x__`"> [go](r)', '\\<i title="__x__"> go'],
    ['$3 <i title="$a`b"> [d](r) `__x__`', '$3 <i title="$a`b"> d __x__'],
    ['$2.50 <i title="a\\b$`"> [d](r) `x`', '$2.50 <i title="a\\b$`"> d x'],
    ['$3 [a](x_y) <b id="$`"> [d](r) `z`', '$3 a <b id="$`"> d z'],
    ['$3 <i a=1$v id="`"> [d](r) `x`', '$3 <i a=1$v id="`"> d x'],
    ['$3 + tax <i t="$`"> [d](r) `x`', '$3 + tax <i t="$`"> d x'],
    ['$3 <i t="$`"> [d](r) <b h="`">', '$3 <i t="$`"> d <b h="`">'],
    ['<i title="v > x `"> $a_b$ [go](d) `x`', '<i title="v > x `"> $a_b$ go x'],
  ])('keeps complete HTML tags separate from inline code and links (case %#)', (reply, expected) => {
    expect(botGroupLiveTaskReplyLine(reply)).toBe(expected);
  });

  it('keeps text after a long link between HTML attributes containing backticks', () => {
    const reply = 'See <i title="`">a</i> [docs](' + 'guide/'.repeat(20) + ') <i title="`">b</i> **done**';
    expect(botGroupLiveTaskReplyLine(reply)).toBe('See <i title="`">a</i> docs <i title="`">b</i> done');
  });

  it('keeps backticks inside email autolinks separate from code and link labels', () => {
    const first = '<' + ['a`b', 'example.test'].join('@') + '>';
    const second = '<' + ['c`d', 'example.test'].join('@') + '>';
    expect(botGroupLiveTaskReplyLine(first + ' [docs](guide) ' + second)).toBe(first + ' docs ' + second);
    expect(botGroupLiveTaskReplyLine(first + ' and `__x__`')).toBe(first + ' and __x__');
    expect(botGroupLiveTaskReplyLine('``' + first + '`` [doc](x)')).toBe(first + ' doc');
  });
});
