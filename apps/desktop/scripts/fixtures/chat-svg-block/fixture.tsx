import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer';

const fence = '```';

/** Over the 128 KB conversion limit: must show source, never a truncated picture. */
function tooLarge(): string {
  const rows = Array.from(
    { length: 1800 },
    (_, i) => `<rect x="${(i % 60) * 10}" y="${Math.floor(i / 60) * 10}" width="9" height="9" fill="#2563eb" data-row="${'x'.repeat(40)}"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300">${rows.join('')}</svg>`;
}

function Reply({ source, streaming }: { source: string; streaming: boolean }) {
  const [closed, setClosed] = useState(!streaming);
  const [live, setLive] = useState(streaming);
  const content = `Here is the picture:\n\n${fence}svg\n${source}\n${closed ? `${fence}\n\nDone.` : ''}`;
  return (
    <main style={{ padding: 24 }}>
      {streaming ? (
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <button onClick={() => setClosed(true)}>Close fence</button>
          <button onClick={() => setLive(false)}>Finish reply</button>
        </div>
      ) : null}
      <MarkdownRenderer workingDir="" content={content} isStreaming={live} allowPrivilegedLinks={false} />
    </main>
  );
}

mountPage({
  render: (ctx) => (
    <Reply
      source={ctx.data.tooLarge ? tooLarge() : String(ctx.data.source)}
      streaming={ctx.data.streaming === true}
    />
  ),
});
