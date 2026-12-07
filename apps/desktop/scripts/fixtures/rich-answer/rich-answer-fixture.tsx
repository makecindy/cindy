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
function answerSource(scenario: string) {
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
const invalidImageSource = JSON.stringify({ version: 1, seq: 1, op: 'create', id: 'image', kind: 'image', props: { src: 'cindy-media://__SCALE__', alt: '图片对比' } });
function choiceSource(options: { label: string; send: string }[]) {
  return [
    { id: 'options', kind: 'grid', props: { columns: 3 } },
    ...options.map((props, index) => ({ id: `option-${index}`, parent: 'options', kind: 'button', props })),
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
  const longOptions = scenario.startsWith('long-options');
  const [messages, setMessages] = useState<string[]>([]);
  return <main style={{ padding: 16, maxWidth: longOptions ? 720 : 560, margin: '0 auto' }}>
    <SessionQuickSendProvider value={readOnly ? null : { send: async text => { setMessages(current => [...current, text]); return true; } }}>
      <RichAnswer source={answerSource(scenario)} complete stateKey={scenario} renderMarkdown={text => <p>{text}</p>} />
    </SessionQuickSendProvider>
    <div data-testid="sent-messages">{messages.map((text, i) => <p key={i}>{text}</p>)}</div>
  </main>;
}
mountPage({ render: ctx => <Example scenario={ctx.case} /> });
