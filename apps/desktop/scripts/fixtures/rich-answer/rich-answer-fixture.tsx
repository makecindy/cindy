import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { RichAnswer } from '../../../src/renderer/components/chat/RichAnswer';
import { SessionQuickSendProvider } from '../../../src/renderer/components/chat/SessionQuickSendContext';

const nodes = [
  { id: 'title', kind: 'heading', props: { text: '周末去哪儿' } },
  { id: 'where', kind: 'select', props: { label: '目的地', default: '公园', options: [{ label: '公园', value: '公园' }, { label: '博物馆', value: '博物馆' }] } },
  { id: 'note', kind: 'input', props: { label: '补充要求', default: '慢慢逛，不赶时间' } },
  { id: 'send', kind: 'button', props: { label: '请帮我安排', send: { op: 'concat', args: ['请安排周末去', { ref: 'where' }, '。', { ref: 'note' }] } } },
];
function answerSource(overLimit: boolean) {
  return nodes.map((node, i) => JSON.stringify({
    version: 1, seq: i + 1, op: 'create', ...node,
    props: overLimit && node.id === 'send'
      ? { ...node.props, send: { op: 'concat', args: Array.from({ length: 33 }, () => ({ ref: 'where' })) } }
      : node.props,
  })).join('\n');
}
const sideBySideOptionsNodes = [
  { id: 'intro', kind: 'text', props: { text: '开始修改前，可以先定一下视觉与节奏取向：' } },
  { id: 'options', kind: 'grid', props: { columns: 3 } },
  {
    id: 'opt-1',
    kind: 'button',
    parent: 'options',
    props: {
      label: '偏「清晰轻盈」（大面积留白 + 细线条层级，信息扫描更快）',
      send: '按这三点调整首页排版，风格偏「清晰轻盈」：保留大面积留白与细线条分隔，强化标题对比度，改完截前后对比图给我看',
    },
  },
  {
    id: 'opt-2',
    kind: 'button',
    parent: 'options',
    props: {
      label: '偏「紧凑高效」（单屏展示更多摘要字段 + 卡片间距收紧）',
      send: '按这三点调整首页排版，风格偏「紧凑高效」：收紧卡片间距并在首屏展示核心摘要字段，同时保留移动端折叠，改完截对比图',
    },
  },
  {
    id: 'opt-3',
    kind: 'button',
    parent: 'options',
    props: {
      label: '前半段清晰留白 + 列表区紧凑高密度（兼顾首屏与效率）',
      send: '按「前半段清晰留白 + 列表区紧凑高密度」的折中方案重排首页，改完截前后对比图给我看',
    },
  },
  { id: 'more-row', kind: 'row' },
  {
    id: 'local-opt',
    kind: 'button',
    parent: 'more-row',
    props: { label: '先只预览首屏与卡片密度组合方案（暂不发消息）', set: { picked: 'preview' } },
  },
  {
    id: 'link-opt',
    kind: 'button',
    parent: 'more-row',
    props: { label: '查看参考规范/design-system-long-unbroken-reference-slug', open: 'https://example.com/design-system' },
  },
];
const sideBySideOptionsSource = sideBySideOptionsNodes
  .map((node, i) => JSON.stringify({ version: 1, seq: i + 1, op: 'create', ...node }))
  .join('\n');
const invalidImageSource = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'image', kind: 'image', props: { src: 'cindy-media://__SCALE__', alt: '图片对比' } });
function Example({ readOnly, invalidImage, overLimit, sideBySideOptions }: {
  readOnly: boolean; invalidImage: boolean; overLimit: boolean; sideBySideOptions: boolean;
}) {
  const [messages, setMessages] = useState<string[]>([]);
  const source = sideBySideOptions ? sideBySideOptionsSource : invalidImage ? invalidImageSource : answerSource(overLimit);
  const stateKey = sideBySideOptions ? `side-by-side:${readOnly}` : `${invalidImage ? 'invalid-image' : 'fixture'}:${readOnly}`;
  return <main style={{ padding: 16, maxWidth: sideBySideOptions ? 760 : 560, margin: '0 auto' }}>
    <SessionQuickSendProvider value={readOnly ? null : { send: async text => { setMessages(current => [...current, text]); return true; } }}>
      <RichAnswer source={source} complete stateKey={stateKey} renderMarkdown={text => <p>{text}</p>} />
    </SessionQuickSendProvider>
    <div data-testid="sent-messages">{messages.map((text, i) => <p key={i}>{text}</p>)}</div>
  </main>;
}
mountPage({
  render: ctx => <Example
    readOnly={ctx.case.endsWith('readonly')}
    invalidImage={ctx.case.startsWith('invalid-image')}
    overLimit={ctx.case === 'argument-limit'}
    sideBySideOptions={ctx.case.startsWith('side-by-side-options')}
  />,
});
