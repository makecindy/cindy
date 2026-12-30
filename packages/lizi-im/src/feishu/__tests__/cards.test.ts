import { describe, expect, it } from 'vitest';

import {
  buildInteractiveCardV1,
  buildReplyCardV2,
  FEISHU_V1_ACTION_MAX_COMPONENTS,
} from '../cards.js';
import { messages } from '../messages.js';
import type { InteractiveCardSpec } from '../../types.js';

function specWithButtons(count: number): InteractiveCardSpec {
  return {
    title: 't',
    body: 'b',
    buttons: Array.from({ length: count }, (_, i) => ({
      id: `btn:${i}`,
      label: `L${i}`,
      type: i === count - 1 ? ('primary' as const) : ('default' as const),
      payload: { n: i },
    })),
  };
}

function actionModules(card: unknown): Array<{ tag: string; actions: unknown[] }> {
  const elements = (card as { elements: Array<{ tag: string; actions?: unknown[] }> }).elements;
  return elements.filter((el) => el.tag === 'action') as Array<{ tag: string; actions: unknown[] }>;
}

describe('buildInteractiveCardV1 action 模块拆分', () => {
  it('不超过上限时仍是一个 action 模块', () => {
    const card = buildInteractiveCardV1(specWithButtons(FEISHU_V1_ACTION_MAX_COMPONENTS));
    const actions = actionModules(card);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.actions).toHaveLength(FEISHU_V1_ACTION_MAX_COMPONENTS);
  });

  it('两道各 3 选项 + 提交共 7 钮拆成两模块, 每模块不超过 5', () => {
    const card = buildInteractiveCardV1(specWithButtons(7));
    const actions = actionModules(card);
    expect(actions).toHaveLength(2);
    expect(actions[0]!.actions).toHaveLength(5);
    expect(actions[1]!.actions).toHaveLength(2);
    expect(actions.every((mod) => mod.actions.length <= FEISHU_V1_ACTION_MAX_COMPONENTS)).toBe(true);
  });

  it('保持按钮顺序与 payload', () => {
    const card = buildInteractiveCardV1(specWithButtons(7));
    const labels = actionModules(card).flatMap((mod) =>
      (mod.actions as Array<{ text: { content: string }; value: { id: string; n: number } }>).map(
        (btn) => ({ id: btn.value.id, n: btn.value.n, label: btn.text.content }),
      ),
    );
    expect(labels).toEqual(
      Array.from({ length: 7 }, (_, i) => ({ id: `btn:${i}`, n: i, label: `L${i}` })),
    );
  });
});

describe('buildInteractiveCardV1 按钮排布', () => {
  type Mod = { tag: string; layout?: string; actions: Array<{ width?: string; text: { content: string }; value: { id: string } }> };

  it('默认横排: 不带 layout, 按钮不设满宽', () => {
    const mods = actionModules(buildInteractiveCardV1(specWithButtons(3))) as Mod[];
    expect(mods[0]!.layout).toBeUndefined();
    expect(mods[0]!.actions.every((btn) => btn.width === undefined)).toBe(true);
  });

  it('list: 每个模块 flow 布局、每个按钮满宽, 文案与回调 value 不变', () => {
    const spec = { ...specWithButtons(7), buttonLayout: 'list' as const };
    const mods = actionModules(buildInteractiveCardV1(spec)) as Mod[];
    expect(mods).toHaveLength(2);
    expect(mods.every((mod) => mod.layout === 'flow')).toBe(true);
    const buttons = mods.flatMap((mod) => mod.actions);
    expect(buttons.every((btn) => btn.width === 'fill')).toBe(true);
    expect(buttons.map((btn) => [btn.value.id, btn.text.content])).toEqual(
      Array.from({ length: 7 }, (_, i) => [`btn:${i}`, `L${i}`]),
    );
  });
});

describe('buildReplyCardV2 empty body', () => {
  it('keeps the empty-reply placeholder when the process record has no plan items', () => {
    const card = buildReplyCardV2({
      text: '  ',
      imageMap: null,
      process: { title: '过程记录', lines: ['读取文件'], plan: { title: '清单', items: [] } },
    });

    expect(card).toMatchObject({ body: { elements: [
      { tag: 'collapsible_panel', expanded: false },
      { tag: 'markdown', content: messages.streaming.emptyReply },
    ] } });
  });
});

describe('授权卡片完整、原样显示命令', () => {
  type Div = { tag: string; text?: { tag: string; content: string } };
  const texts = (body: string, command: string) =>
    (buildInteractiveCardV1({ body, buttons: [], verbatim: { text: command, full: command } }) as { elements: Div[] })
      .elements.map((el) => [el.text?.tag, el.text?.content]);

  it.each([
    'cat <<E\n```\n**a** `b` <at id=all></at>\n```\nE',
    'x\n```\necho `a` `b`',
    "printf '```x```' && echo **y** `z`",
  ])('含代码块标记的命令用纯文本显示, 处理后的卡片也一样 %#', (command) => {
    const body = `**Params** \`p\`\n\`\`\`\n${command}\n\`\`\``;
    expect(texts(body, command)).toEqual([['lark_md', '**Params** p'], ['plain_text', command]]);
    expect(texts(`${body}\n\n**Allowed**`, command)).toEqual([
      ['lark_md', '**Params** p'], ['plain_text', command], ['lark_md', '**Allowed**'],
    ]);
  });

  it('普通参数里的格式字符在待确认和拒绝后都按原文显示', () => {
    const command = 'echo `date` **/dist/** __main__';
    const body = `**Params**\n\`\`\`\n${command}\n\`\`\``;
    const preview = [['lark_md', '**Params**'], ['plain_text', command]];
    expect(texts(body, command)).toEqual(preview);
    expect(texts(`${body}\n\n**Denied**`, command)).toEqual([...preview, ['lark_md', '**Denied**']]);
  });

  it('仅将明确标记的预览作为纯文本，保留 JSON 中的空格、引号和换行', () => {
    const text = JSON.stringify({ pattern: "  '**docs**'  ", value: '<at id=all></at>' }, null, 2);
    const body = ['**Params**', '```json', text, '```'].join('\n');
    expect(texts(body, text)).toEqual([['lark_md', '**Params**'], ['plain_text', text]]);
    expect(texts(body, 'unmatched')).toEqual([['lark_md', body]]);
  });
});
