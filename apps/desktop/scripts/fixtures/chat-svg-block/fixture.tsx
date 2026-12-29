import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer';

const fence = '```';

function tooLarge(): string {
  const rows = Array.from(
    { length: 1800 },
    (_, i) => `<rect x="${(i % 60) * 10}" y="${Math.floor(i / 60) * 10}" width="9" height="9" fill="#2563eb" data-row="${'x'.repeat(40)}"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300">${rows.join('')}</svg>`;
}

function cindyUiCode(source: string): string {
  const op = { version: 1, seq: 1, op: 'create', id: 'code', kind: 'code', props: { language: 'svg', text: source } };
  return `\n\n${fence}cindy-ui\n${JSON.stringify(op)}\n${fence}\n`;
}

function Reply({ source, streaming, cindyUi }: { source: string; streaming: boolean; cindyUi: boolean }) {
  const [closed, setClosed] = useState(!streaming);
  const [live, setLive] = useState(streaming);
  const content = `Here is the picture:\n\n${fence}svg\n${source}\n${closed ? `${fence}\n\nDone.` : ''}${cindyUi ? cindyUiCode(source) : ''}`;
  return (
    <main style={{ padding: 24 }}>
      {streaming ? (
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <button onClick={() => setClosed(true)}>Close fence</button>
          <button onClick={() => setLive(false)}>Finish reply</button>
        </div>
      ) : null}
      <MarkdownRenderer workingDir="" content={content} isStreaming={live} allowPrivilegedLinks={false} renderRichAnswers={cindyUi} />
    </main>
  );
}

mountPage({
  render: (ctx) => (
    <Reply
      source={ctx.data.tooLarge ? tooLarge() : String(ctx.data.source)}
      streaming={ctx.data.streaming === true}
      cindyUi={ctx.data.cindyUi === true}
    />
  ),
});
