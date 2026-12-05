import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import {
  computeTextareaContinuation,
  computeTextareaBackspace,
} from '../composerListTextarea';

/**
 * textarea 列表适配层纯逻辑测试。用 `|` 标记光标:helper 去掉标记后返回
 * { value, caret },避免手数 offset。
 */
function caret(marked: string): { value: string; caret: number } {
  const idx = marked.indexOf('|');
  if (idx < 0) throw new Error('测试字符串缺少光标标记 |');
  return { value: marked.slice(0, idx) + marked.slice(idx + 1), caret: idx };
}

function continuation(marked: string) {
  const { value, caret: c } = caret(marked);
  return computeTextareaContinuation(value, c, c);
}

function backspace(marked: string) {
  const { value, caret: c } = caret(marked);
  return computeTextareaBackspace(value, c, c);
}

describe('computeTextareaContinuation', () => {
  it('有序列表接续:序号 +1', () => {
    expect(continuation('1. buy|')).toEqual({ value: '1. buy\n2. ', caret: 10 });
  });

  it('有序列表用 ) 分隔也接续', () => {
    expect(continuation('3) foo|')).toEqual({ value: '3) foo\n4) ', caret: 10 });
  });

  it('中文顿号序号接续', () => {
    const r = continuation('1、买菜|');
    expect(r).toEqual({ value: '1、买菜\n2、', caret: 7 });
  });

  it('无序列表接续:前缀原样复制', () => {
    expect(continuation('- item|')).toEqual({ value: '- item\n- ', caret: 9 });
  });

  it('待办项接续:新项永远未勾选', () => {
    const r = continuation('- [x] done|');
    expect(r).toEqual({ value: '- [x] done\n- [ ] ', caret: 17 });
  });

  it('引用行接续', () => {
    expect(continuation('> quote|')).toEqual({ value: '> quote\n> ', caret: 10 });
  });

  it('空项(前缀后无内容)→ 清掉前缀退出列表', () => {
    // "1. buy\n2. " 的第二行只有前缀,光标在行尾。
    const value = '1. buy\n2. ';
    const c = value.length;
    expect(computeTextareaContinuation(value, c, c)).toEqual({
      value: '1. buy\n',
      caret: 7,
    });
  });

  it('保留缩进', () => {
    expect(continuation('  - a|')).toEqual({ value: '  - a\n  - ', caret: 10 });
  });

  it('非列表行 → null', () => {
    expect(continuation('hello|')).toBeNull();
  });

  it('有选区(非折叠光标)→ null', () => {
    expect(computeTextareaContinuation('1. buy', 0, 6)).toBeNull();
  });

  it('多行文本中间行接续,后文保留', () => {
    // "1. a\n2. b|\ntail" —— 在第二行尾接续,tail 不受影响。
    const r = continuation('1. a\n2. b|\ntail');
    expect(r).toEqual({ value: '1. a\n2. b\n3. \ntail', caret: 13 });
  });

  it('光标在标记后、正文前(`1. |todo`)→ 接续拆分,不退出(codex P2)', () => {
    // 不能只看光标前("1. "),否则误判空项退出、删标记留裸 "todo"。整行有正文 → 拆分。
    expect(continuation('1. |todo')).toEqual({ value: '1. \n2. todo', caret: 7 });
  });

  it('真正空项(光标前后都无正文)仍退出列表', () => {
    // "1. |" 行尾无正文 → exit(清前缀回行首)。
    expect(continuation('1. |')).toEqual({ value: '', caret: 0 });
  });
});

describe('computeTextareaBackspace', () => {
  it('空列表项在行尾退格:只删前缀、保留换行,停在空行行首', () => {
    // "1. a\n2. " 第二行是空项,光标在末尾。
    const value = '1. a\n2. ';
    const c = value.length;
    expect(computeTextareaBackspace(value, c, c)).toEqual({ value: '1. a\n', caret: 5 });
    // 空行上再退格不再拦截,交给默认退格回到上一行。
    expect(computeTextareaBackspace('1. a\n', 5, 5)).toBeNull();
  });

  it('首行空列表项退格:只删前缀', () => {
    const value = '1. ';
    const c = value.length;
    expect(computeTextareaBackspace(value, c, c)).toEqual({ value: '', caret: 0 });
  });

  it('前缀后有内容 → null(走默认逐字符退格)', () => {
    expect(backspace('2. x|')).toBeNull();
  });

  it('光标不在行尾 → null', () => {
    // "2. " 中光标在前缀中间。
    expect(backspace('2.| ')).toBeNull();
  });

  it('非列表行 → null', () => {
    expect(backspace('plain|')).toBeNull();
  });

  it('空项后紧跟换行(非文本末尾)也退出:只删前缀、保留前后换行', () => {
    // "x\n- \nnext" 光标在第二行(空 bullet)行尾,其后是 \n(非 EOF)。
    const value = 'x\n- \nnext';
    expect(computeTextareaBackspace(value, 4, 4)).toEqual({ value: 'x\n\nnext', caret: 2 });
  });

  it('有选区 → null', () => {
    expect(computeTextareaBackspace('1. ', 0, 3)).toBeNull();
  });
});

/*
 * 测试价值（修复历史 → 性质）
 * - 生产入口与可观察结果：computeTextareaContinuation / computeTextareaBackspace（所有原生
 *   textarea 输入框的 Enter 接续与退格）；用户看到的是换行后补出的列表前缀、空项退出时
 *   被删掉的文字和光标落点。
 * - Bug 依据：5ef716c3d73（只含零宽字符的项当成有内容，Enter 无法退出列表）、
 *   a91af0fd30e（空项退格连同上一行换行一起删）、2ada3b4508f（三位以上数字加顿号被当序号）。
 * - 现有覆盖缺口：上方用例只用普通空格当「空」，只测一两个数字；这里对不可见字符全集、
 *   任意前后文与全部序号位数生成输入。
 * - 最小失败输入：`- \u200b`、`x\n- ` 光标在末尾退格、`100、x`。
 * - tier：unit（纯字符串）。实测耗时：整文件约 0.3 秒。
 */
describe('properties from fix history', () => {
  const opts = (seed: number, numRuns = 200) => ({ seed, numRuns });
  const indent = fc.constantFrom('', '  ', '\t');
  const prefix = fc.oneof(
    fc.tuple(fc.constantFrom('-', '+', '*', '•'), fc.constantFrom(' ', '  ', '\t')).map(([m, s]) => `${m}${s}`),
    fc.tuple(fc.integer({ min: 1, max: 999_999 }), fc.constantFrom('.', ')'), fc.constantFrom(' ', '\t')).map(([n, m, s]) => `${n}${m}${s}`),
    fc.integer({ min: 1, max: 98 }).map((n) => `${n}、`),
    fc.constantFrom('- [ ] ', '* [x] ', '> '),
  );
  // Whitespace, format (Cf) and control characters render nothing.
  const invisible = fc
    .array(fc.constantFrom(' ', '\t', '\u00a0', '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u3000'), { maxLength: 4 })
    .map((c) => c.join(''));
  const visible = fc.constantFrom('x', '中', 'todo', '😀');
  const before = fc.array(fc.constantFrom('plain', '- a', '1. b', ''), { maxLength: 3 }).map((l) => (l.length ? `${l.join('\n')}\n` : ''));
  const after = fc.array(fc.constantFrom('next', '2. c', ''), { maxLength: 2 }).map((l) => (l.length ? `\n${l.join('\n')}` : ''));

  // 5ef716c3d73: an item whose body is only invisible characters is empty — Enter exits
  // (removing the prefix, keeping both neighbours) instead of continuing the list.
  it('Enter exits an item whose body renders nothing, and continues any visible body', () => {
    fc.assert(
      fc.property(before, indent, prefix, invisible, after, (head, ind, pre, body, tail) => {
        const line = `${ind}${pre}${body}`;
        const value = `${head}${line}${tail}`;
        const caret = head.length + line.length;
        expect(computeTextareaContinuation(value, caret, caret)).toEqual({ value: `${head}${tail}`, caret: head.length });
      }),
      opts(0x2c01, 300),
    );
    fc.assert(
      fc.property(before, indent, prefix, invisible, visible, after, (head, ind, pre, body, text, tail) => {
        const line = `${ind}${pre}${body}${text}`;
        const value = `${head}${line}${tail}`;
        const caret = head.length + line.length;
        const edit = computeTextareaContinuation(value, caret, caret);
        expect(edit).not.toBeNull();
        // Continue inserts exactly one newline plus a new prefix at the caret, nothing else.
        const inserted = edit!.value.slice(caret, edit!.caret);
        expect(edit!.value).toBe(`${value.slice(0, caret)}${inserted}${value.slice(caret)}`);
        expect(inserted.startsWith(`\n${ind}`)).toBe(true);
        expect(inserted.slice(1).trim()).not.toBe('');
      }),
      opts(0x2c02, 300),
    );
  });

  // a91af0fd30e: Backspace at the end of an empty item removes only its prefix; the line
  // break before it (and everything else) stays.
  it('Backspace on an empty item removes only that prefix and keeps the line', () => {
    fc.assert(
      fc.property(before, indent, prefix, invisible, after, (head, ind, pre, body, tail) => {
        const line = `${ind}${pre}${body}`;
        const value = `${head}${line}${tail}`;
        const caret = head.length + line.length;
        expect(computeTextareaBackspace(value, caret, caret)).toEqual({ value: `${head}${tail}`, caret: head.length });
      }),
      opts(0x2c03, 300),
    );
  });

  // 2ada3b4508f: ideographic-comma ordinals stop at two digits; longer digit runs are IDs
  // or amounts in running text and never trigger list continuation.
  it('CJK ordinals continue only up to two digits', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 999_999_999 }), visible, (n, text) => {
        const value = `${n}、${text}`;
        const edit = computeTextareaContinuation(value, value.length, value.length);
        if (n <= 99) expect(edit?.value).toBe(`${value}\n${n + 1}、`);
        else expect(edit).toBeNull();
      }),
      opts(0x2c04, 300),
    );
  });
});
