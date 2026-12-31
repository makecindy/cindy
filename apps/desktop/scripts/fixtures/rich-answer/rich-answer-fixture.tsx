import { useState } from 'react';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { mountPage } from '../../ui-page/harness';
import { AssistantMessage } from '../../../src/renderer/components/chat/AssistantMessage';
import { RichAnswer } from '../../../src/renderer/components/chat/RichAnswer';
import { SessionQuickSendProvider } from '../../../src/renderer/components/chat/SessionQuickSendContext';

const nodes = [
  { id: 'title', kind: 'heading', props: { text: '周末去哪儿' } },
  { id: 'where', kind: 'select', props: { label: '目的地', default: '公园', options: [{ label: '公园', value: '公园' }, { label: '博物馆', value: '博物馆' }] } },
  { id: 'note', kind: 'input', props: { label: '补充要求', default: '慢慢逛，不赶时间' } },
  { id: 'send', kind: 'button', props: { label: '请帮我安排', send: { op: 'concat', args: ['请安排周末去', { ref: 'where' }, '。', { ref: 'note' }] } } },
];
function answerSource(scenario: string) {
  if (scenario === 'recovery') return [
    '{"version":1,"seq":1,"op":"create","id":"a","kind":"text","props":{"text":"First paragraph"}}',
    '{"seq":2,',
    '{"seq":3,"op":"create","id":"b","parent":"lost","kind":"text","props":{"text":"Missing paragraph"}}',
    '{"seq":4,"op":"create","id":"c","kind":"text","props":{"text":"Last paragraph"}}',
  ].join('\n');
  if (scenario === 'range') return JSON.stringify({
    version: 1, seq: 1, op: 'create', id: 'progress', kind: 'range',
    props: { label: '进度', min: 0, max: 100, default: 9, suffix: '%' },
  });
  if (scenario.startsWith('weighted-options')) return choiceSource(previewOptions, [1, 2], scenario.endsWith('expandable'));
  if (scenario.startsWith('side-by-side-options')) return sideBySideOptionsSource(scenario === 'side-by-side-options-fixed');
  if (scenario === 'long-options-preview') return choiceSource(previewOptions);
  if (scenario.startsWith('long-options')) return optionSource;
  if (scenario.startsWith('invalid-image')) return invalidImageSource;
  return nodes.map((node, i) => JSON.stringify({
    version: 1, seq: i + 1, op: 'create', ...node,
    props: scenario === 'argument-limit' && node.id === 'send'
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
function sideBySideOptionsSource(fixedColumns: boolean) {
  return sideBySideOptionsNodes.map((node, i) => JSON.stringify({
    version: 1, seq: i + 1, op: 'create', ...node,
    props: fixedColumns && node.id === 'options' ? { ...node.props, weights: [1, 1, 1] } : node.props,
  })).join('\n');
}
const invalidImageSource = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'image', kind: 'image', props: { src: 'cindy-media://__SCALE__', alt: '图片对比' } });
function choiceSource(options: { label: string; send: string }[], weights?: number[], expandFirst = false) {
  return [
    { id: 'options', kind: 'grid', props: { columns: weights?.length ?? 3, weights } },
    ...options.map((props, index) => ({
      id: `option-${index}`, parent: 'options', kind: 'button',
      props: expandFirst && index === 0 ? { ...props, expand: true } : props,
    })),
  ].map((node, i) => JSON.stringify({ version: 1, seq: i + 1, op: 'create', ...node })).join('\n');
}
const optionSource = choiceSource([
  { label: '按街区安排两天的步行路线，并列出沿途可以休息的地方', send: '按街区安排步行路线。' },
  { label: '下载 WeekendWalkingItineraryWithAllStopsAndRestAreas', send: '下载完整行程。' },
  { label: '只看地图', send: '显示路线地图。' },
]);
const previewOptions = [
  { label: '按街区安排两天的步行路线，把午餐地点和沿途能休息的地方标出来', send: '请按街区规划两天行程。\n每天步行不超过五公里。\n沿途标出休息点。\n午餐选在路线附近。\n附上两天的路线地图。' },
  { label: '先按博物馆的预约时间排行程，再选两三个步行就能到的周边景点', send: '从预约时段倒推当天安排，给每次转场留出半小时。' },
  { label: '每天只保留一处最想去的地方，把其余时间留给散步，再附一条雨天路线', send: '给我一份宽松的日程，把雨天也适合的室内去处列在一起。' },
];

function Example({ scenario }: { scenario: string }) {
  const readOnly = scenario.endsWith('readonly');
  const listLength = scenario === 'oversized-answer' ? 10_001 : scenario === 'at-list-limit' ? 10_000 : 0;
  const maxWidth = scenario.startsWith('side-by-side-options') ? 760 : /^(long|weighted)-options/.test(scenario) ? 720 : 560;
  const [messages, setMessages] = useState<string[]>([]);
  async function send(text: string) {
    if (scenario.startsWith('weighted-options') && text === previewOptions[1].send) return false;
    setMessages(current => [...current, text]);
    return true;
  }
  return <main style={{ padding: 16, maxWidth, margin: '0 auto' }}>
    <SessionQuickSendProvider value={readOnly ? null : { send }}>
      {listLength ? (
        <div className="h-[70vh] overflow-y-auto">
          <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="" content={[
            Array.from({ length: listLength }, (_, i) => `- 检查项 ${i + 1}`).join('\n'),
            '~~~cindy-ui',
            JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'next', kind: 'button', props: { label: '查看汇总', send: '请汇总检查结果。' } }),
            '~~~',
          ].join('\n')} />
        </div>
      ) : <RichAnswer source={answerSource(scenario)} complete stateKey={scenario} renderMarkdown={text => <p>{text}</p>} />}
    </SessionQuickSendProvider>
    <div data-testid="sent-messages">{messages.map((text, i) => <p key={i}>{text}</p>)}</div>
  </main>;
}
mountPage({ route: '/cc-agent/fixture', render: ctx => <Example scenario={ctx.case} /> });
