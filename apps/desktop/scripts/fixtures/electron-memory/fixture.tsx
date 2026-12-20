import { useLayoutEffect, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { SessionMessageStream } from '../../../src/renderer/features/cc-agent/CCAgentSessionView';
import { makerChatStore, type ChatMessage } from '../../../src/renderer/lib/makerChatStore';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const { taskCount, turns, largeTurns, imageCount, imageSize } = ctx.data as Record<string, number>;
const tasks = Array.from({ length: taskCount }, (_, i) => 'task-' + i);
const reference = 'reference';

function history(id: string, count: number) {
  const rows: ChatMessage[] = [];
  for (let i = 0; i < count; i++) {
    const key = id + '-' + i;
    const createdAt = new Date(1700000000000 + i * 1000).toISOString();
    rows.push(
      {
        role: 'user',
        clientId: key + '-q',
        createdAt,
        content: 'Review sample ' + key,
        images:
          id.startsWith('images-') && i === count - 1
            ? Array.from({ length: imageCount }, (_, n) => ({
                url: location.origin + '/assets/sample-' + id + '-' + n + '.png',
                mimeType: 'image/png',
                originalName: 'sample-' + n + '.png',
              }))
            : undefined,
      },
      {
        role: 'assistant',
        clientId: key + '-a',
        createdAt,
        turnCompleted: true,
        assistantPhase: 'final_answer',
        content:
          '### Sample ' +
          key +
          '\n\n' +
          (
            '**Result** ' +
            key +
            ' is within range.\n\n| metric | value |\n| --- | --- |\n| rows | 17 |\n\n'
          ).repeat(3) +
          'Complete ' +
          key,
      },
    );
  }
  return rows;
}

const histories = new Map([reference, ...tasks].map((id) => [id, history(id, turns)]));
function Pane({ id }: { id: string }) {
  useLayoutEffect(() => makerChatStore.enterView(id), [id]);
  const rows = useMemo(() => histories.get(id) ?? history(id, largeTurns), [id]);
  return (
    <section data-pane={id} className="flex h-screen flex-col">
      <SessionMessageStream
        switchView="task"
        sessionId={id}
        liveSessionId={id}
        messages={[]}
        prependMessages={rows}
        workingDir=""
        historyLoaded
        bottomPadding={64}
      />
    </section>
  );
}

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
async function waitForText(id: string, marker: string) {
  const start = performance.now();
  while (performance.now() - start < 10000) {
    await frame();
    const root = document.querySelector('[data-pane="' + id + '"] [data-scroll-container]');
    if (root?.textContent?.includes(marker) && root.clientHeight > 0) {
      await frame();
      return;
    }
  }
  throw new Error('Missing rendered message in ' + id);
}

let revision = 0;
async function update() {
  revision++;
  for (const sessionId of tasks) {
    const text = 'Update ' + sessionId + '#' + revision + ' ' + 'sample text '.repeat(160);
    makerChatStore.__applyStreamEventForTest(sessionId, {
      sessionId,
      type: 'text',
      persistId: sessionId + '-live',
      data: { text, isFinal: false, isFullText: true },
    });
    const messages = makerChatStore.getSnapshot(sessionId).messages;
    if (messages.length !== 1 || messages[0].content !== text || !messages[0].isStreaming)
      throw new Error('Unexpected stream state');
  }
  await waitForText(tasks[0], 'Update ' + tasks[0] + '#' + revision + ' ');
}

function streamingCount() {
  return tasks.filter((id) => {
    const state = makerChatStore.getSnapshot(id);
    return (
      state.streamingClientId || state.isStreaming || state.messages.some((m) => m.isStreaming)
    );
  }).length;
}

function finish() {
  if (streamingCount() !== taskCount) throw new Error('Missing stream before completion');
  for (const sessionId of tasks) {
    makerChatStore.__applyStreamEventForTest(sessionId, { sessionId, type: 'done', data: {} });
  }
  if (streamingCount() !== 0) throw new Error('Unfinished stream');
}

let referenceView: string | undefined;
function checkReference() {
  const pane = document.querySelector('[data-pane="reference"]');
  const root = pane?.querySelector('[data-scroll-container]');
  if (
    !root ||
    !root.textContent?.includes('Complete reference-' + (turns - 1)) ||
    document.querySelectorAll('[data-pane]').length !== 1 ||
    streamingCount() !== 0 ||
    makerChatStore.getSnapshot(reference).messages.length !== 0
  )
    throw new Error('Reference session is not idle');
  const keys = [...root.querySelectorAll('[data-render-item-key]')].map((el) =>
    el.getAttribute('data-render-item-key'),
  );
  const dimensions = [root.clientWidth, root.clientHeight, root.scrollHeight, root.scrollTop];
  const current = JSON.stringify([root.textContent, keys, dimensions]);
  referenceView ??= current;
  if (current !== referenceView) throw new Error('Reference content or viewport changed');
  return { chars: root.textContent.length, items: keys.length, dimensions, streaming: 0 };
}

function Subject() {
  const navigate = useNavigate();
  const id = useLocation().pathname.split('/').at(-1)!;
  useLayoutEffect(() => {
    Object.assign(window, {
      memoryBench: {
        update,
        finish,
        checkReference,
        streamingCount,
        async open(next: string) {
          if (next !== id) navigate('/cc-agent/' + next, { replace: true });
          const count = histories.has(next) ? turns : largeTurns;
          await waitForText(next, 'Complete ' + next + '-' + (count - 1));
          const images = [
            ...document.querySelectorAll<HTMLImageElement>(
              'img[data-gallery-src*="/assets/sample-"]',
            ),
          ];
          if (images.length !== (next.startsWith('images-') ? imageCount : 0))
            throw new Error('Incorrect image count in ' + next + ': ' + images.length);
          for (const image of images) {
            if (image.src) continue;
            image.parentElement?.scrollIntoView({ block: 'center', inline: 'center' });
            const start = performance.now();
            while (!image.src && performance.now() - start < 3000) await frame();
            if (!image.src) throw new Error('Image did not enter preload window');
          }
          await Promise.all(images.map((image) => image.decode()));
          if (
            images.some(
              (image) => image.naturalWidth !== imageSize || image.naturalHeight !== imageSize,
            )
          )
            throw new Error('Incorrect decoded image dimensions');
          await frame();
        },
      },
    });
  }, [navigate, id]);
  return <Pane key={id} id={id} />;
}

void mountPage({
  route: '/cc-agent/' + reference,
  host: {
    onSelectionContextMenuAddToChat: subscription('selection'),
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: { polishWorkingStatus: async () => null },
  },
  render: () => <Subject />,
});
