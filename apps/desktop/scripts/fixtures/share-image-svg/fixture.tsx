import { useState } from 'react';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { buildShareImageBlob, queryShareableMessageIds } from '@/lib/shareConversationImage';
import { mountPage } from '../../ui-page/harness';
import { BotGroupTimelineItem } from '../../../src/renderer/features/bots/BotGroupTimelineItem';

const SCOPE = 'share-image-svg';
const LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
window.fetch = async (input) => {
  const match = /^data:([^;]+);base64,(.*)$/.exec(String(input));
  if (!match) throw new Error(`unexpected request: ${String(input).slice(0, 80)}`);
  return new Response(Uint8Array.from(atob(match[2]), (char) => char.charCodeAt(0)), { headers: { 'content-type': match[1] } });
};
for (const sheet of Array.from(document.styleSheets)) {
  for (let i = sheet.cssRules.length - 1; i >= 0; i -= 1) {
    if (sheet.cssRules[i] instanceof CSSFontFaceRule) sheet.deleteRule(i);
  }
}
const toDataUrl = (blob: Blob) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsDataURL(blob);
});
const days = ['12-26', '12-27', '12-28', '12-29', '12-30'];
const line = (id: string, label: string, values: number[]) => ({
  id, kind: 'chart', parent: 'charts',
  props: { label, variant: 'line', showValues: true, yMin: 0, yMax: 30, data: days.map((day, i) => ({ label: day, value: values[i] })) },
});
const nodes = [
  { id: 'charts', kind: 'grid', props: { columns: 2 } },
  line('returning', 'Returning players (%)', [18.1, 18.7, 15.7, 19.3, 22.5]),
  line('new', 'New visitors (%)', [18, 14.9, 10.4, 10.5, 13.4]),
  { id: 'route', kind: 'svg', props: { label: 'Route', viewBox: [0, 0, 320, 48], shapes: [
    { type: 'line', x1: 20, y1: 24, x2: 300, y2: 24, stroke: 'tertiary', strokeWidth: 2 },
    { type: 'circle', cx: 20, cy: 24, r: 7, fill: 'success' },
    { type: 'text', x: 160, y: 16, text: 'Secondary label', fill: 'secondary', fontSize: 12, textAnchor: 'middle' },
  ] } },
];
const content = 'Body text above the charts.\n\n```cindy-ui\n'
  + nodes.map((node, i) => JSON.stringify({ version: 1, seq: i + 1, op: 'create', ...node })).join('\n')
  + '\n```\n\n```mermaid\nflowchart LR\n  A[Open] -->|play| B{Two minutes}\n  B --> C[Return]\n```'
  + '\n\n```mermaid\nsequenceDiagram\n  User->>Cindy: Share\n  Cindy-->>User: Image\n```';

function Example() {
  const [image, setImage] = useState('');
  const share = async () => {
    const blob = await buildShareImageBlob({
      sessionId: SCOPE,
      orderedSelectedIds: queryShareableMessageIds(SCOPE),
      contentWidth: 760,
      logoSrc: LOGO,
    });
    setImage(await toDataUrl(blob));
  };
  if (image) return <img data-testid="exported" src={image} alt="" style={{ width: 840 }} />;
  return (
    <main style={{ padding: 16, width: 840 }}>
      <BotGroupTimelineItem
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={{ id: 'answer', sequence: 1, kind: 'message', authorKind: 'bot', authorBotId: 'aster', authorName: 'Aster', content,
          mentions: { all: false, botIds: [] }, noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1700000000000 }}
        continued={false} authorName="Aster" avatar={{ name: 'Aster', avatar: null, avatarColor: null }} members={[]}
        mentionLabels={[]} locale="en" shareScope={SCOPE} sharing={false} showActions={false} onChanged={() => {}}
        readOnly={false} onRichSend={async () => true}
      />
      <button type="button" onClick={() => void share()}>Export</button>
    </main>
  );
}

mountPage({ render: () => <Example /> });
