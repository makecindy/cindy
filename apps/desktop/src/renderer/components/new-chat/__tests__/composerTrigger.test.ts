import { describe, expect, it } from 'vitest';
import { Schema, type Node as PMNode } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';

import { detectTrigger } from '../composerTrigger';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*' },
    text: { group: 'inline' },
    hardBreak: { group: 'inline', inline: true },
    mentionChip: { group: 'inline', inline: true, atom: true },
    composerQuote: { group: 'inline', inline: true, atom: true },
  },
});

const p = (...children: PMNode[]) => schema.nodes.paragraph.create(null, children);
const txt = (text: string) => schema.text(text);
const doc = (...paragraphs: PMNode[]) => schema.nodes.doc.create(null, paragraphs);
const chip = () => schema.nodes.mentionChip.create();

function triggerAtEnd(source: PMNode, buddyName?: string) {
  return detectTrigger(EditorState.create({ doc: source, selection: TextSelection.atEnd(source) }), buddyName);
}

function inlineTriggerAtEnd(text: string, slashOffset = text.lastIndexOf('/')) {
  const source = doc(p(txt(text)));
  return detectTrigger(
    EditorState.create({ doc: source, selection: TextSelection.atEnd(source) }),
    undefined,
    slashOffset >= 0 ? slashOffset + 1 : null,
  );
}

describe('detectTrigger', () => {
  it('recognizes the buddy alias at the end of a long draft without taking over a standalone slash', () => {
    const draft = '/part '.repeat(10_000);
    expect(triggerAtEnd(doc(p(txt(`${draft}/Jill /help`))), 'Jill /help'))
      .toMatchObject({ kind: 'slash', query: 'help', from: draft.length + 7 });
    expect(triggerAtEnd(doc(p(txt(`${draft}/Jill /help:demo`))), 'Jill /help'))
      .toMatchObject({ kind: 'slash', query: 'Jill /help:demo', from: draft.length + 1 });
    expect(triggerAtEnd(doc(p(txt(`${draft}/Jill /help:demo arguments`))), 'Jill /help'))
      .toEqual({ kind: 'none' });
  });

  it('`/` 保持原规则:段首或空白后触发,粘在词里不触发', () => {
    expect(triggerAtEnd(doc(p(txt('/com'))))).toEqual({
      kind: 'slash',
      sigil: '/',
      query: 'com',
      from: 1,
    });
    expect(triggerAtEnd(doc(p(txt('正文 /le'))))).toEqual({
      kind: 'slash',
      sigil: '/',
      query: 'le',
      from: 4,
    });
    expect(triggerAtEnd(doc(p(txt('甲/乙'))))).toEqual({ kind: 'none' });
  });

  it.each(['中文/', 'abc/', '中文abc/skill', '任务 abc/', '中文/skill'])('识别刚输入的正文内斜杠：%s', (text) => {
    const slashOffset = text.lastIndexOf('/');
    expect(inlineTriggerAtEnd(text)).toEqual({
      kind: 'slash',
      sigil: '/',
      query: text.slice(slashOffset + 1),
      from: slashOffset + 1,
      inlineSkill: true,
    });
  });

  it('正文内斜杠只在刚输入的位置有效，且不接管路径或除法', () => {
    expect(inlineTriggerAtEnd('中文/skill', 1)).toEqual({ kind: 'none' });
    expect(inlineTriggerAtEnd('https://example.com/path')).toEqual({ kind: 'none' });
    expect(inlineTriggerAtEnd('repo/src/file')).toEqual({ kind: 'none' });
    expect(inlineTriggerAtEnd('6/2')).toEqual({ kind: 'none' });
    expect(inlineTriggerAtEnd('中文/skill name')).toEqual({ kind: 'none' });
  });

  it('段首或空白后的斜杠仍走原规则，不标记为正文内 Skill', () => {
    const atStart = doc(p(txt('/skill')));
    expect(detectTrigger(
      EditorState.create({ doc: atStart, selection: TextSelection.atEnd(atStart) }),
      undefined,
      1,
    )).toEqual({ kind: 'slash', sigil: '/', query: 'skill', from: 1 });

    const afterSpace = doc(p(txt('正文 /skill')));
    expect(detectTrigger(
      EditorState.create({ doc: afterSpace, selection: TextSelection.atEnd(afterSpace) }),
      undefined,
      4,
    )).toEqual({ kind: 'slash', sigil: '/', query: 'skill', from: 4 });
  });

  it('文档首字符是顿号时等同 `/`,输入期间不改写字符', () => {
    expect(triggerAtEnd(doc(p(txt('、'))))).toEqual({
      kind: 'slash',
      sigil: '/',
      query: '',
      from: 1,
    });
    expect(triggerAtEnd(doc(p(txt('、lea'))))).toEqual({
      kind: 'slash',
      sigil: '/',
      query: 'lea',
      from: 1,
    });
    expect(triggerAtEnd(doc(p(txt('、还有第三条'))))).toEqual({
      kind: 'slash',
      sigil: '/',
      query: '还有第三条',
      from: 1,
    });
  });

  it('顿号不在文档第一个字符时不触发', () => {
    expect(triggerAtEnd(doc(p(txt('甲、乙'))))).toEqual({ kind: 'none' });
    expect(triggerAtEnd(doc(p(txt('甲 、'))))).toEqual({ kind: 'none' });
    expect(triggerAtEnd(doc(p(txt('甲')), p(txt('、abc'))))).toEqual({ kind: 'none' });
    expect(triggerAtEnd(doc(p(chip(), txt('、abc'))))).toEqual({ kind: 'none' });
    expect(triggerAtEnd(doc(p(txt('、 lea'))))).toEqual({ kind: 'none' });
    expect(triggerAtEnd(doc(p(txt('、'), schema.nodes.hardBreak.create(), txt('abc'))))).toEqual({
      kind: 'none',
    });
  });

  it('全角 `$` 别名与 `@` 提及的识别不变', () => {
    expect(triggerAtEnd(doc(p(txt('＄画图'))))).toEqual({
      kind: 'slash',
      sigil: '$',
      query: '画图',
      from: 1,
    });
    expect(triggerAtEnd(doc(p(txt('￥画图'))))).toEqual({
      kind: 'slash',
      sigil: '$',
      query: '画图',
      from: 1,
    });
    expect(triggerAtEnd(doc(p(txt('＄画图 一只猫'))))).toEqual({ kind: 'none' });
    expect(triggerAtEnd(doc(p(txt('open @src'))))).toEqual({
      kind: 'at',
      query: 'src',
      from: 6,
    });
    expect(triggerAtEnd(doc(p(txt('mail@company'))))).toEqual({ kind: 'none' });
  });

  it('有选区或光标不在段落里时不触发', () => {
    const source = doc(p(txt('、lea')));
    const selected = detectTrigger(
      EditorState.create({ doc: source, selection: TextSelection.create(source, 1, 3) }),
    );
    expect(selected).toEqual({ kind: 'none' });
  });
});
