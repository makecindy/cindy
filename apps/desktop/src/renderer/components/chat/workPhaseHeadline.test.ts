import { expect, it } from 'vitest';
import { narrationHeadline } from './workPhaseHeadline';

it.each([
  ['**构建**在类型检查阶段失败，先定位 `config.ts`。\n\n第二段', '构建在类型检查阶段失败，先定位 config.ts。'],
  ['```sh\npnpm build\n```\n\n---\nThen [the log](https://example.com/log) says *why*.', 'Then the log says why.'],
  ['- first item\n- second item', 'first item'],
  ['a'.repeat(100), `${'a'.repeat(84)}…`],
  ['[Draft] [report](report.md)![chart](chart.png) ready', '[Draft] reportchart ready'],
  ['[report](report.md) | [scratch](draft', 'report | [scratch](draft'],
  ['检查 **kwargs、__init__.py、*.py 和 *.ts', '检查 **kwargs、__init__.py、*.py 和 *.ts'],
  ['**构建**后查 `**kwargs`、`` `[x](file)` `` 和 `__init__`', '构建后查 **kwargs、`[x](file)` 和 __init__'],
  ['__加粗__、~~旧方案~~和 *重点*，保留 **args', '加粗、旧方案和 重点，保留 **args'],
  ['**检查 `**kwargs`** 和 [打开 `__init__.py`](file)', '检查 **kwargs 和 打开 __init__.py'],
  ['字'.repeat(60), `${'字'.repeat(42)}…`],
  ['***nested*** and **more *emphasis***', 'nested and more emphasis'],
  ['> - **检查[代码 `__init__.py`](src/file_(old).py)**', '检查代码 __init__.py'],
  ['\\*literal\\* and **unfinished', '*literal* and **unfinished'],
  ['~~~sh\n```\nignored\n~~~\n\n***\nFirst line\n**Second**', 'First line'],
  ['First line  \n**Second**', 'First line'],
  ['**检查** Array<string> 与 Map<Key, Array<Value>>', '检查 Array<string> 与 Map<Key, Array<Value>>'],
  ['<Button>\n**Second**', '<Button>'],
  ['Update <https://example.com/docs>', 'Update https://example.com/docs'],
  ['```sh\nonly code\n```', ''],
  ['\n\n', ''],
])('titles a phase with the first line of its narration as plain text: %#', (markdown, headline) => {
  expect(narrationHeadline(markdown)).toBe(headline);
});
