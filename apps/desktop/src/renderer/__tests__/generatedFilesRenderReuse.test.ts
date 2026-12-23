import { expect, it } from 'vitest';
import { buildMessageStreamRenderProjection, type RenderItem } from '../components/chat/MessageStream';

type Card = Extract<RenderItem, { type: 'generated_files' }>;

function artifactCard(key: string, title: string): Card {
  return {
    type: 'generated_files',
    key,
    files: [{
      path: '/repo/report.xlsx',
      name: 'report.xlsx',
      source: 'tool',
      artifact: { title, format: 'xlsx', preview: { kind: 'sheet', rows: [['region', 'total']], hasHeader: true } },
    }],
    turnStartMs: 1,
    turnEndMs: 2,
    turnSealed: true,
  };
}

function textRow(content: string): RenderItem {
  return {
    type: 'message',
    key: 'live-message',
    message: { clientId: 'live-message', role: 'assistant', content, isStreaming: true },
  };
}

function projectRaw(items: RenderItem[], cache: Map<string, Card>): RenderItem[] {
  return buildMessageStreamRenderProjection({
    historyView: null,
    historySnapshot: null,
    historyLiveMessages: [],
    isSessionStreaming: true,
    generatedFilesItemCache: cache,
    buildRaw: () => ({ items, singleResultMap: new Map() }),
  }).items;
}

it('keeps identical artifact cards and skips reading their metadata on a text-only update', () => {
  const artifact = artifactCard('report', 'Monthly review');
  let filesReads = 0;
  const counted: Card = {
    ...artifact,
    get files() {
      filesReads++;
      return artifact.files;
    },
  };
  const cache = new Map<string, Card>();
  const first = [counted, textRow('partial')];
  expect(projectRaw(first, cache)).toBe(first);
  const next = [counted, textRow('partial answer')];

  expect(projectRaw(next, cache)).toBe(next);
  expect(cache.get('report')).toBe(counted);
  expect(filesReads).toBe(0);
});

it('reuses equivalent rebuilt cards, accepts changed cards and prunes missing cards without mutating input', () => {
  const cache = new Map<string, Card>();
  const steady = artifactCard('steady', 'Current report');
  projectRaw([steady, artifactCard('edited', 'Old report'), artifactCard('gone', 'Gone')], cache);
  const rebuilt = artifactCard('steady', 'Current report');
  const updated = artifactCard('edited', 'New report');
  const live = textRow('complete');
  const input = [live, rebuilt, updated];

  const projected = projectRaw(input, cache);
  expect(projected).not.toBe(input);
  expect(projected[0]).toBe(live);
  expect(projected[1]).toBe(steady);
  expect(projected[2]).toBe(updated);
  expect(input[1]).toBe(rebuilt);
  expect(cache.get('edited')).toBe(updated);
  expect([...cache.keys()]).toEqual(['steady', 'edited']);
});
