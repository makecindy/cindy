/**
 * Per-flush cost of the chat view's projection pipeline while the live tail
 * streams. The store flushes deltas every 32ms; each flush hands MessageStream a
 * new `messages` array whose last row grew. Plain assistant text already has a
 * fast path; this bench also covers a streaming thinking tail (extended
 * thinking / Codex reasoning), which is the common shape of long agent turns.
 *
 * Run: pnpm --dir apps/desktop exec vitest bench --run src/renderer/__tests__/streamingTailProjection.bench.ts
 */
import { bench, describe } from 'vitest';

import { buildCachedRenderItems } from '@/components/chat/MessageStream';
import {
  createStreamingMessageProjection,
  createStreamingWorkGroupProjection,
} from '@/components/chat/streamingMessageProjection';
import type { ChatMessage } from '@/lib/makerChatStore';

function history(turns: number, tailRole: 'assistant' | 'thinking'): ChatMessage[] {
  const rows: ChatMessage[] = [];
  const at = () => new Date(1_700_000_000_000 + rows.length * 1000).toISOString();
  for (let turn = 0; turn < turns; turn++) {
    const id = `t${turn}`;
    rows.push({ clientId: `${id}-u`, role: 'user', content: 'Inspect this project', createdAt: at() });
    rows.push({ clientId: `${id}-k`, role: 'thinking', content: 'Let me look at the files first.', createdAt: at(), thinkingDurationMs: 800 });
    rows.push({ clientId: `${id}-p`, role: 'assistant', content: 'Checking the files.', createdAt: at() });
    rows.push({
      clientId: `${id}-t`, role: 'tool_use', content: '', createdAt: at(),
      toolUseId: `${id}-tool`, toolName: 'Read', toolInput: { file_path: '/project/src/app.ts' },
    });
    rows.push({ clientId: `${id}-r`, role: 'tool_result', content: 'export const answer = 42;', createdAt: at(), toolUseId: `${id}-tool` });
    rows.push({
      clientId: `${id}-a`, role: 'assistant', createdAt: at(), turnCompleted: true,
      content: '# Findings\n\n' + 'A detailed explanation with `code` and **bold** text.\n\n'.repeat(20),
    });
  }
  rows.push({ clientId: 'live-u', role: 'user', content: 'Continue', createdAt: at() });
  rows.push({ clientId: 'live-k', role: 'thinking', content: 'Planning the next step.', createdAt: at(), thinkingDurationMs: 300 });
  rows.push({
    clientId: 'live-t', role: 'tool_use', content: '', createdAt: at(),
    toolUseId: 'live-tool', toolName: 'Read', toolInput: { file_path: '/project/src/next.ts' },
  });
  rows.push({ clientId: 'live-r', role: 'tool_result', content: 'export {};', createdAt: at(), toolUseId: 'live-tool' });
  rows.push({ clientId: 'live-tail', role: tailRole, content: 'Hmm', createdAt: at(), isStreaming: true });
  return rows;
}

function pipeline(turns: number, tailRole: 'assistant' | 'thinking') {
  let messages = history(turns, tailRole);
  const project = createStreamingMessageProjection();
  const groups = createStreamingWorkGroupProjection();
  const options = { workingDir: '/project', markdownImageTargetCache: new Map() };
  const frame = () => {
    const tail = messages[messages.length - 1];
    messages = [...messages.slice(0, -1), { ...tail, content: `${tail.content} next` }];
    const projected = project(messages, [options], () =>
      buildCachedRenderItems(messages, undefined, undefined, options),
    );
    return groups(projected.items, true);
  };
  frame(); // first build is not a streaming flush
  return frame;
}

for (const turns of [50, 200]) {
  describe(`${turns} turns (${turns * 6 + 5} rows), one flush`, () => {
    const assistantFrame = pipeline(turns, 'assistant');
    const thinkingFrame = pipeline(turns, 'thinking');
    bench('assistant text tail', () => { assistantFrame(); });
    bench('thinking tail', () => { thinkingFrame(); });
  });
}
