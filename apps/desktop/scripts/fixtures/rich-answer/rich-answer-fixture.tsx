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
const optionSource = [
  { id: 'options', kind: 'grid', props: { columns: 3 } },
  { id: 'walk', parent: 'options', kind: 'button', props: { label: '按街区安排两天的步行路线，并列出沿途可以休息的地方', send: '按街区安排步行路线。' } },
  { id: 'download', parent: 'options', kind: 'button', props: { label: '下载 WeekendWalkingItineraryWithAllStopsAndRestAreas', send: '下载完整行程。' } },
  { id: 'map', parent: 'options', kind: 'button', props: { label: '只看地图', send: '显示路线地图。' } },
].map((node, i) => JSON.stringify({ version: 1, seq: i + 1, op: 'create', ...node })).join('\n');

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
