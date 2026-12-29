import { describe, expect, it } from 'vitest';
import {
  buildMessageRenderItems,
  type MessageRenderNormalizedMessage,
  type MessageRenderSourceMessageLike,
} from '../messageRender';
import {
  answeredQuestionPreview,
  findMessageSearchHits,
  findTextSearchHit,
  NAV_RAIL_PROMPT_MAX_CHARS,
  nextMessageSearchIndex,
  normalizeMessageSearchIndex,
  promptPreviewLine,
  type MessageSearchMessageLike,
} from '../messageSearch';
import { classifyAskUserCard, queuedAsyncQuestionReplyRequestId, asyncQuestionNeedsSupplement } from '../interaction';

describe('answered question previews', () => {
  const questions = [{ id: 'color', question: 'Which color?', multiSelect: true }, { id: 'size', question: 'Which size?' }];

  it('shows only authored answers in question order and truncates long previews', () => {
    const classification = classifyAskUserCard({ status: 'answered', questions, answers: { size: ' Large ', color: '["Red","Blue"]' } });
    expect(answeredQuestionPreview(classification, 0)).toEqual({ preview: 'Red, Blue · Large', isOwn: true,
      attachmentsOnly: undefined, responderName: undefined });
    const partial = classifyAskUserCard({ status: 'answered', questions, answers: { size: 'x'.repeat(NAV_RAIL_PROMPT_MAX_CHARS + 1) },
      answeredBy: { kind: 'shared_member', displayName: 'Lin' } });
    expect(answeredQuestionPreview(partial, 1)).toEqual({ preview: 'x'.repeat(NAV_RAIL_PROMPT_MAX_CHARS), isOwn: false,
      attachmentsOnly: undefined, responderName: 'Lin' });
  });

  it('clips a long answer without splitting an emoji at the preview limit', () => {
    const prefix = 'a'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 1);
    const classification = classifyAskUserCard({
      status: 'answered',
      questions: [{ id: 'color', question: 'Which color?' }],
      answers: { color: `${prefix}😀 tail` },
    });
    expect(answeredQuestionPreview(classification, 0)).toEqual({
      preview: prefix, isOwn: true, attachmentsOnly: undefined, responderName: undefined,
    });
  });

  it('clips a long own prompt preview without splitting an emoji at the preview limit', () => {
    const prefix = 'a'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 1);
    expect(promptPreviewLine(`${prefix}😀 and more`, true)).toBe(prefix);
    const beforeWord = 'b'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 2);
    expect(promptPreviewLine(`${beforeWord} 😀 tail`, true)).toBe(`${beforeWord} `);
    expect(promptPreviewLine(`${'c'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 2)}😀 tail`, true))
      .toBe(`${'c'.repeat(NAV_RAIL_PROMPT_MAX_CHARS - 2)}😀`);
  });

  it('requires an answer or images, ignores withdrawal, and treats the owner as self', () => {
    const noText = classifyAskUserCard({ status: 'answered', questions, answeredBy: { kind: 'owner' } });
    expect(answeredQuestionPreview(noText, 2)).toEqual({ preview: '', isOwn: true, attachmentsOnly: 2, responderName: undefined });
    expect(answeredQuestionPreview(noText, 0)).toBeNull();
    const skipped = classifyAskUserCard({ status: 'answered', questions, skippedKeys: ['color', 'size'] });
    expect(answeredQuestionPreview(skipped, 0)).toBeNull();
    const withdrawn = classifyAskUserCard({ status: 'cancelled', questions, withdrawalReason: 'Moved on' });
    expect(answeredQuestionPreview(withdrawn, 1)).toBeNull();
  });
});

describe('visible async question replies', () => {
  it('extracts the complete request ID without including hidden answers or follow-ups', () => {
    expect(queuedAsyncQuestionReplyRequestId('question-reply:codex:thread:1:digest')).toBe('codex:thread:1');
    expect(queuedAsyncQuestionReplyRequestId('question-reply:answered:codex:thread:1:digest')).toBeUndefined();
    expect(queuedAsyncQuestionReplyRequestId('question-reply:followup:codex:thread:1:digest')).toBeUndefined();
    expect(queuedAsyncQuestionReplyRequestId('question-reply::digest')).toBeUndefined();
  });

  it('uses a separate visible supplement only if the persisted card is cancelled', async () => {
    const resolve = async () => ({ accepted: false });
    const requestId = 'q1';
    await expect(asyncQuestionNeedsSupplement(resolve, async () => ({ requestId, status: 'cancelled' }), requestId)).resolves.toBe(true);
    await expect(asyncQuestionNeedsSupplement(resolve, async () => ({ requestId, status: 'answered' }), requestId)).resolves.toBe(false);
  });
});

type TestSource = MessageRenderSourceMessageLike & {
  clientId: string;
  content: unknown;
  createdAt: string;
  id: string;
};

type TestMessage = MessageRenderNormalizedMessage<TestSource> & MessageSearchMessageLike;

function source(id: string, content: unknown, seconds: number): TestSource {
  return {
    clientId: id,
    content,
    createdAt: at(seconds),
    id,
  };
}

function message(
  patch: Partial<TestMessage> & Pick<TestMessage, 'kind' | 'source'>,
): TestMessage {
  return {
    key: patch.source.clientId,
    label: patch.kind,
    body: '',
    createdAt: patch.source.createdAt,
    ...patch,
  };
}

function at(seconds: number): string {
  return `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`;
}

describe('messageSearch', () => {
  it('keeps matches visible when lowercasing expands a source character', () => {
    const hit = findTextSearchHit({
      itemKey: 'synthetic',
      sourceKey: 'synthetic',
      label: 'synthetic',
      text: `${'İ'.repeat(40)}needle`,
    }, 'needle');

    expect(hit?.preview).toContain('needle');
    expect(findTextSearchHit({
      itemKey: 'synthetic',
      sourceKey: 'synthetic',
      label: 'synthetic',
      text: `${'x'.repeat(40)}İtail`,
    }, 'i')).toMatchObject({ preview: expect.stringContaining('İtail') });
    expect(findTextSearchHit({
      itemKey: 'synthetic',
      sourceKey: 'synthetic',
      label: 'synthetic',
      text: `${'x'.repeat(40)}İtail`,
    }, '\u0307')).toMatchObject({ preview: expect.stringContaining('İtail') });
  });

  it('keeps preview windows on UTF-16 character boundaries', () => {
    const startBoundaryHit = findTextSearchHit({
      itemKey: 'synthetic',
      sourceKey: 'synthetic',
      label: 'synthetic',
      text: `😀${'a'.repeat(31)}needle`,
    }, 'needle');
    const endBoundaryHit = findTextSearchHit({
      itemKey: 'synthetic',
      sourceKey: 'synthetic',
      label: 'synthetic',
      text: `needle${'a'.repeat(47)}😀tail`,
    }, 'needle');

    expect(startBoundaryHit?.preview).toBe(`😀${'a'.repeat(31)}needle`);
    expect(endBoundaryHit?.preview).toBe(`needle${'a'.repeat(47)}😀...`);
  });

  it('preserves the existing ASCII preview window and normalization behavior', () => {
    expect(findTextSearchHit({
      itemKey: 'synthetic',
      sourceKey: 'synthetic',
      label: 'synthetic',
      text: `${'a'.repeat(40)}Needle${'b'.repeat(60)}`,
    }, 'needle')?.preview).toBe(`...${'a'.repeat(32)}Needle${'b'.repeat(48)}...`);
    expect(findTextSearchHit({
      itemKey: 'synthetic',
      sourceKey: 'synthetic',
      label: 'synthetic',
      text: 'ΟΣ',
    }, 'οσ')?.preview).toBe('ΟΣ');
  });

  it('finds message body and attachment path matches in rendered items', () => {
    const items = buildMessageRenderItems([
      message({
        kind: 'user',
        source: source('user', 'release notes', 1),
        label: 'user',
        body: 'Please inspect the release notes.',
        attachments: [{ name: 'roadmap.pdf', path: '/repo/docs/roadmap.pdf' }],
      }),
      message({
        kind: 'assistant',
        source: source('answer', 'consistent', 2),
        label: 'assistant',
        body: 'The notes look consistent.',
      }),
    ]);

    expect(findMessageSearchHits(items, 'release notes')).toMatchObject([
      { itemKey: 'message-user', sourceKey: 'user', label: 'user' },
    ]);
    expect(findMessageSearchHits(items, 'roadmap.pdf')).toMatchObject([
      { itemKey: 'message-user', sourceKey: 'user', label: 'user' },
    ]);
  });

  it('returns the parent work group key when a folded child matches', () => {
    const items = buildMessageRenderItems([
      message({
        kind: 'user',
        source: source('user', 'run tests', 1),
        label: 'user',
        body: 'run tests',
      }),
      message({
        kind: 'thinking',
        source: source('thinking', { durationMs: 1200, isRedacted: false }, 2),
        label: 'thinking',
        body: 'checking commands',
      }),
      message({
        kind: 'tool',
        source: source('bash-1', { toolName: 'Bash', input: { command: 'pnpm test:mobile' } }, 3),
        label: 'Bash',
        body: 'Bash(pnpm test:mobile)',
      }),
      message({
        kind: 'assistant',
        source: source('answer', 'passed', 8),
        label: 'assistant',
        body: 'Mobile test passed.',
      }),
    ]);

    const hits = findMessageSearchHits(items, 'test:mobile');
    expect(hits).toMatchObject([
      {
        itemKey: 'work-thinking',
        sourceKey: 'bash-1',
        label: 'Bash',
      },
    ]);
    expect(hits[0]?.preview).toContain('pnpm test:mobile');
  });

  it('points matches within different folded phases at the visible timeline row', () => {
    const items = buildMessageRenderItems([
      message({ kind: 'user', source: source('user', 'question', 1), body: 'question' }),
      message({ kind: 'tool', source: source('first', {}, 2), secondaryBody: 'first receipt' }),
      message({ kind: 'assistant', source: source('middle', 'interim answer', 3), body: 'interim answer' }),
      message({ kind: 'tool', source: source('second', {}, 4), secondaryBody: 'second receipt' }),
      message({ kind: 'assistant', source: source('final', 'final answer', 5), body: 'final answer' }),
    ]);
    const parent = items.find(item => item.type === 'work_group');
    expect(parent?.children.filter(child => child.type === 'work_group')).toHaveLength(2);

    for (const [query, sourceKey] of [
      ['first receipt', 'first'], ['second receipt', 'second'], ['interim answer', 'middle'],
    ]) {
      expect(findMessageSearchHits(items, query)).toMatchObject([{ itemKey: parent?.key, sourceKey }]);
    }
    expect(findMessageSearchHits(items, 'final answer')).toMatchObject([{ itemKey: 'message-final', sourceKey: 'final' }]);
  });

  it('searches todo and diff payload text without expanding UI components first', () => {
    const items = buildMessageRenderItems([
      message({
        kind: 'tool',
        source: source('todo-1', {
          toolName: 'TodoWrite',
          input: {
            todos: [{ content: 'Verify remote screenshots', status: 'in_progress' }],
          },
        }, 1),
        label: 'TodoWrite',
        body: 'TodoWrite()',
      }),
      message({
        kind: 'tool',
        source: source('edit-1', {
          toolName: 'Edit',
          input: { file_path: '/repo/apps/mobile/app/sessions/[sessionId].tsx' },
        }, 2),
        label: 'Edit',
        body: 'Edit(/repo/apps/mobile/app/sessions/[sessionId].tsx)',
        diff: {
          filePath: '/repo/apps/mobile/app/sessions/[sessionId].tsx',
          segments: [{
            oldString: 'placeholder',
            newString: 'message search panel',
          }],
        },
      }),
      message({
        kind: 'assistant',
        source: source('answer', 'done', 5),
        label: 'assistant',
        body: 'done',
      }),
    ]);

    expect(findMessageSearchHits(items, 'remote screenshots')[0]).toMatchObject({
      itemKey: 'todo-todo-1',
      sourceKey: 'todo-todo-1',
      label: 'todo',
    });
    expect(findMessageSearchHits(items, 'message search panel')[0]).toMatchObject({
      itemKey: 'work-edit-1',
      sourceKey: 'edit-1',
      label: 'Edit',
    });
  });

  it('indexes a sub-agent task by tool input and persisted result when no live update exists', () => {
    const items = buildMessageRenderItems<TestMessage>([
      message({
        kind: 'tool',
        source: source('task-1', {
          toolName: 'Task',
          input: { description: 'Audit mobile parity', prompt: 'check reconnect path' },
        }, 1),
        label: 'Task',
        body: 'Task(...)',
        secondaryBody: 'Audited 3 files, all consistent',
      }),
    ]);

    expect(items.map((item) => item.type)).toEqual(['work_group']);
    expect(findMessageSearchHits(items, 'Audit mobile parity')).toHaveLength(1);
    expect(findMessageSearchHits(items, 'check reconnect path')).toHaveLength(1);
    expect(findMessageSearchHits(items, 'all consistent')).toHaveLength(1);
  });

  it('normalizes and wraps active hit indexes', () => {
    expect(normalizeMessageSearchIndex(0, 5)).toBe(-1);
    expect(normalizeMessageSearchIndex(3, -1)).toBe(0);
    expect(normalizeMessageSearchIndex(3, 7)).toBe(2);
    expect(nextMessageSearchIndex(3, -1, 'next')).toBe(0);
    expect(nextMessageSearchIndex(3, -1, 'previous')).toBe(2);
    expect(nextMessageSearchIndex(3, 2, 'next')).toBe(0);
    expect(nextMessageSearchIndex(3, 0, 'previous')).toBe(2);
  });
});
