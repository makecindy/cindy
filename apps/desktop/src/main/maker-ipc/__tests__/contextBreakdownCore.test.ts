import { describe, expect, it } from 'vitest';
import { TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX } from '../../../shared/toolResultPersistCap.js';
import {
  cleanSingleLinePreview,
  computeContextBreakdown,
  estimateTextTokens,
  formatToolLabel,
  TOKENS_PER_FILE_BASELINE,
  TOKENS_PER_IMAGE,
  type ContextBreakdownMessageRow,
} from '../contextBreakdownCore.js';

describe('contextBreakdownCore', () => {
  describe('estimateTextTokens', () => {
    it('returns 0 for empty, null, or non-string inputs', () => {
      expect(estimateTextTokens('')).toBe(0);
      expect(estimateTextTokens(null as unknown as string)).toBe(0);
      expect(estimateTextTokens(undefined as unknown as string)).toBe(0);
      expect(estimateTextTokens(123 as unknown as string)).toBe(0);
    });

    it('estimates tokens for English / ASCII text at ~4 chars per token', () => {
      expect(estimateTextTokens('Hello world!')).toBe(3);
      expect(estimateTextTokens('test')).toBe(1);
      expect(estimateTextTokens('hello')).toBe(2);
    });

    it('estimates tokens for CJK text at ~1.5 chars per token', () => {
      expect(estimateTextTokens('你好世界')).toBe(3);
      expect(estimateTextTokens('こんにちは')).toBe(4);
      expect(estimateTextTokens('안녕하세요')).toBe(4);
    });

    it('handles mixed CJK and English text deterministically', () => {
      expect(estimateTextTokens('Hello 你好')).toBe(4);
    });
  });

  describe('cleanSingleLinePreview & formatToolLabel', () => {
    it('strips composer quote markers and collapses whitespace', () => {
      const raw = `> <!-- cindy-composer-quote -->
> quoted text
> — source: foo.ts

Please help me optimize this function.`;
      const preview = cleanSingleLinePreview(raw, 72);
      expect(preview).not.toContain('<!-- cindy-composer-quote -->');
      expect(preview).not.toContain('\n');
      expect(preview).toBe('> quoted text > — source: foo.ts Please help me optimize this function.');
    });

    it('truncates preview to maxChars cleanly', () => {
      const longText = 'A'.repeat(100);
      const preview = cleanSingleLinePreview(longText, 72);
      expect(preview.length).toBe(72);
      expect(preview).toBe('A'.repeat(72));
    });

    it('replaces inline base64 image data URIs with [Image]', () => {
      const raw = 'Check this screenshot: data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg== in detail';
      const preview = cleanSingleLinePreview(raw, 72);
      expect(preview).toBe('Check this screenshot: [Image] in detail');
      expect(preview).not.toContain('base64');
    });

    it('formats tool labels with capitalization and known tool names', () => {
      expect(formatToolLabel('bash')).toBe('Bash');
      expect(formatToolLabel('Bash')).toBe('Bash');
      expect(formatToolLabel('read_file')).toBe('Read');
      expect(formatToolLabel('read')).toBe('Read');
      expect(formatToolLabel('edit_file')).toBe('Edit');
      expect(formatToolLabel('edit')).toBe('Edit');
      expect(formatToolLabel('glob')).toBe('Glob');
      expect(formatToolLabel('grep')).toBe('Grep');
      expect(formatToolLabel('write_file')).toBe('Write');
      expect(formatToolLabel('customTool')).toBe('CustomTool');
      expect(formatToolLabel('')).toBe('Tool');
    });
  });

  describe('computeContextBreakdown', () => {
    it('handles empty session with 0 messages and 0 tokens', () => {
      const result = computeContextBreakdown({
        sessionId: 'empty-session',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages: [],
      });

      expect(result.sessionId).toBe('empty-session');
      expect(result.messageCount).toBe(0);
      expect(result.reportedContextTokens).toBe(0);
      expect(result.reportedContextWindow).toBe(200_000);
      expect(result.estimatedVisibleTokens).toBe(0);
      expect(result.totalBasisTokens).toBe(0);
      expect(result.topItems).toEqual([]);
      expect(result.categories).toHaveLength(5);

      for (const cat of result.categories) {
        expect(cat.estimatedTokens).toBe(0);
        expect(cat.share).toBe(0);
        expect(cat.itemCount).toBe(0);
      }
    });

    it('handles mixed CJK & English user/assistant messages and thinking', () => {
      const messages: ContextBreakdownMessageRow[] = [
        {
          id: 'm1',
          clientId: 'c1',
          role: 'user',
          content: JSON.stringify({ text: '请帮我写一个 TypeScript 函数', images: [], files: [] }),
          createdAt: 1000,
        },
        {
          id: 'm2',
          clientId: 'c2',
          role: 'thinking',
          content: 'The user wants a TypeScript function. Let me think about implementation details.',
          createdAt: 2000,
        },
        {
          id: 'm3',
          clientId: 'c3',
          role: 'assistant',
          content: JSON.stringify('这是为您实现的 TypeScript 函数：\n\n```ts\nexport function solve(): void {}\n```'),
          createdAt: 3000,
        },
      ];

      const result = computeContextBreakdown({
        sessionId: 'session-mixed',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
      });

      expect(result.messageCount).toBe(3);
      const userCat = result.categories.find((c) => c.key === 'user')!;
      const assistantCat = result.categories.find((c) => c.key === 'assistant')!;
      const toolsCat = result.categories.find((c) => c.key === 'tools')!;

      expect(userCat.estimatedTokens).toBeGreaterThan(0);
      expect(userCat.itemCount).toBe(1);

      expect(assistantCat.estimatedTokens).toBeGreaterThan(0);
      expect(assistantCat.itemCount).toBe(2);

      expect(toolsCat.estimatedTokens).toBe(0);
      expect(toolsCat.itemCount).toBe(0);

      expect(result.topItems).toHaveLength(3);
      expect(result.topItems[0].estimatedTokens).toBeGreaterThanOrEqual(result.topItems[1].estimatedTokens);
    });

    it('pairs tool_result with tool_use via toolUseId and handles compacted results', () => {
      const messages: ContextBreakdownMessageRow[] = [
        {
          id: 'm1',
          clientId: 'c1',
          role: 'tool_use',
          toolUseId: 'call_bash_1',
          content: JSON.stringify({ toolName: 'bash', input: { command: 'pnpm test --run' } }),
          createdAt: 1000,
        },
        {
          id: 'm2',
          clientId: 'c2',
          role: 'tool_result',
          toolUseId: 'call_bash_1',
          content: 'Test Suites: 10 passed, 10 total\nTests: 80 passed, 80 total',
          createdAt: 2000,
        },
        {
          id: 'm3',
          clientId: 'c3',
          role: 'tool_use',
          toolUseId: 'call_read_2',
          content: JSON.stringify({ toolName: 'read_file', input: { path: 'src/index.ts' } }),
          createdAt: 3000,
        },
        {
          id: 'm4',
          clientId: 'c4',
          role: 'tool_result',
          toolUseId: 'call_read_2',
          content: JSON.stringify({
            type: 'tool_result_compacted',
            version: 1,
            originalBytes: 40_000,
            compactedAt: 4000,
          }),
          createdAt: 4000,
        },
      ];

      const result = computeContextBreakdown({
        sessionId: 'session-tools',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
      });

      expect(result.messageCount).toBe(4);
      const toolsCat = result.categories.find((c) => c.key === 'tools')!;
      expect(toolsCat.itemCount).toBe(4);
      expect(toolsCat.estimatedTokens).toBeGreaterThanOrEqual(10_000);

      const bashResultItem = result.topItems.find(
        (it) => it.role === 'tool_result' && it.label === 'Bash',
      )!;
      expect(bashResultItem).toBeDefined();
      expect(bashResultItem.clientId).toBe('c1');
      expect(bashResultItem.category).toBe('tools');

      const compactedResultItem = result.topItems.find(
        (it) => it.role === 'tool_result' && it.label === 'Read',
      )!;
      expect(compactedResultItem).toBeDefined();
      expect(compactedResultItem.clientId).toBe('c3');
      expect(compactedResultItem.preview).toBe('[Compacted result]');
      expect(compactedResultItem.estimatedTokens).toBe(10_000);
    });

    it('handles user messages with images, file attachments, and base64 protection', () => {
      const fakeBase64Data = 'A'.repeat(80_000);
      const base64Uri = `data:image/jpeg;base64,${fakeBase64Data}`;

      const messages: ContextBreakdownMessageRow[] = [
        {
          id: 'm1',
          clientId: 'c1',
          role: 'user',
          content: JSON.stringify({
            text: `Look at this screenshot: ${base64Uri} and help me understand it.`,
            images: [{ url: 'xdt-image://1' }],
            files: [
              { path: '/project/src/main.ts', size: 4000 },
              { path: '/project/docs/readme.md' },
            ],
          }),
          createdAt: 1000,
        },
      ];

      const result = computeContextBreakdown({
        sessionId: 'session-media',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
      });

      const mediaCat = result.categories.find((c) => c.key === 'media')!;
      const userCat = result.categories.find((c) => c.key === 'user')!;

      expect(mediaCat.estimatedTokens).toBe(3200 + 1000 + TOKENS_PER_FILE_BASELINE);
      expect(mediaCat.itemCount).toBe(4);

      expect(userCat.estimatedTokens).toBeLessThan(100);

      expect(result.topItems).toHaveLength(1);
      const top = result.topItems[0];
      expect(top.category).toBe('media');
      expect(top.mediaCount).toBe(4);
      expect(top.preview).not.toContain('base64');
      expect(top.preview).toContain('[Image]');
    });

    it('calculates system and runtime overhead correctly across all reportedContextTokens regimes', () => {
      const messages: ContextBreakdownMessageRow[] = [
        {
          id: 'm1',
          clientId: 'c1',
          role: 'user',
          content: 'Hello agent, what is the weather?',
          createdAt: 1000,
        },
        {
          id: 'm2',
          clientId: 'c2',
          role: 'assistant',
          content: 'The weather is currently sunny.',
          createdAt: 2000,
        },
      ];

      const visibleResult = computeContextBreakdown({
        sessionId: 's1',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
      });
      const visibleTokens = visibleResult.estimatedVisibleTokens;
      expect(visibleTokens).toBeGreaterThan(0);

      const reportedHigh = visibleTokens + 5000;
      const resultHigh = computeContextBreakdown({
        sessionId: 's1',
        reportedContextTokens: reportedHigh,
        reportedContextWindow: 200_000,
        messages,
      });

      const systemCatHigh = resultHigh.categories.find((c) => c.key === 'unattributed')!;
      expect(systemCatHigh.estimatedTokens).toBe(5000);
      expect(systemCatHigh.itemCount).toBe(1);
      expect(resultHigh.totalBasisTokens).toBe(reportedHigh);
      expect(systemCatHigh.share).toBeCloseTo(5000 / reportedHigh, 5);

      const sumTokensHigh = resultHigh.categories.reduce((acc, c) => acc + c.estimatedTokens, 0);
      expect(sumTokensHigh).toBe(reportedHigh);

      const reportedLow = Math.max(1, Math.floor(visibleTokens / 2));
      const resultLow = computeContextBreakdown({
        sessionId: 's1',
        reportedContextTokens: reportedLow,
        reportedContextWindow: 200_000,
        messages,
      });

      const systemCatLow = resultLow.categories.find((c) => c.key === 'unattributed')!;
      expect(systemCatLow.estimatedTokens).toBe(0);
      expect(systemCatLow.itemCount).toBe(0);
      expect(resultLow.totalBasisTokens).toBe(visibleTokens);

      const resultZero = computeContextBreakdown({
        sessionId: 's1',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
      });

      const systemCatZero = resultZero.categories.find((c) => c.key === 'unattributed')!;
      expect(systemCatZero.estimatedTokens).toBe(0);
      expect(resultZero.totalBasisTokens).toBe(visibleTokens);
    });

    it('enforces top-5 limit, tie-breaking by createdAt desc, and skips empty clientIds', () => {
      const messages: ContextBreakdownMessageRow[] = [
        { id: 'skip1', clientId: null, role: 'user', content: 'Huge message but no clientId', createdAt: 100 },
        { id: 'skip2', clientId: '   ', role: 'user', content: 'Huge message but whitespace clientId', createdAt: 200 },
        { id: 't1', clientId: 'tie-old', role: 'assistant', content: 'Same length text A', createdAt: 1000 },
        { id: 't2', clientId: 'tie-new', role: 'assistant', content: 'Same length text B', createdAt: 2000 },
        { id: 'm3', clientId: 'msg-3', role: 'user', content: 'Short', createdAt: 3000 },
        { id: 'm4', clientId: 'msg-4', role: 'user', content: 'Medium length message content here', createdAt: 4000 },
        { id: 'm5', clientId: 'msg-5', role: 'user', content: 'Longer message content with substantially more tokens to ensure ordering', createdAt: 5000 },
        { id: 'm6', clientId: 'msg-6', role: 'assistant', content: 'Even longer message content that contains many more characters and tokens for test ranking', createdAt: 6000 },
        { id: 'm7', clientId: 'msg-7', role: 'assistant', content: 'The absolute longest message content with the highest token count among all candidate messages in this test suite', createdAt: 7000 },
        { id: 'm8', clientId: 'msg-8', role: 'user', content: 'Another message', createdAt: 8000 },
      ];

      const result = computeContextBreakdown({
        sessionId: 'session-ranking',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
        topLimit: 5,
      });

      expect(result.topItems).toHaveLength(5);

      expect(result.topItems.some((it) => it.clientId === 'skip1' || it.clientId === 'skip2')).toBe(false);

      for (let i = 0; i < result.topItems.length - 1; i++) {
        expect(result.topItems[i].estimatedTokens).toBeGreaterThanOrEqual(result.topItems[i + 1].estimatedTokens);
      }

      expect(result.topItems[0].clientId).toBe('msg-7');

      const result3 = computeContextBreakdown({
        sessionId: 'session-ranking',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
        topLimit: 3,
      });
      expect(result3.topItems).toHaveLength(3);
    });

    it('resiliently ignores message_tombstone, context_rebuild, agent_switch, error and malformed JSON', () => {
      const messages: ContextBreakdownMessageRow[] = [
        { id: 'tomb', clientId: 'tomb-1', role: 'message_tombstone', content: '{}', createdAt: 100 },
        { id: 'rebuild', clientId: 'rebuild-1', role: 'context_rebuild', content: '{"handoff":"..."}', createdAt: 200 },
        { id: 'switch', clientId: 'switch-1', role: 'agent_switch', content: '{"fromAgentKind":"cc"}', createdAt: 300 },
        { id: 'err', clientId: 'err-1', role: 'error', content: 'Process died unexpectedly', createdAt: 400 },
        { id: 'bad1', clientId: 'bad-1', role: 'user', content: '{invalid json string...', createdAt: 500 },
        { id: 'bad2', clientId: 'bad-2', role: 'assistant', content: '[{"unclosed array', createdAt: 600 },
        { id: 'bad3', clientId: 'bad-3', role: 'tool_use', content: '{"toolName":', createdAt: 700 },
        { id: 'bad4', clientId: 'bad-4', role: 'tool_result', content: null, createdAt: 800 },
      ];

      expect(() => {
        const result = computeContextBreakdown({
          sessionId: 'session-malformed',
          reportedContextTokens: 1000,
          reportedContextWindow: 200_000,
          messages,
        });

        expect(result.messageCount).toBe(4);
        expect(result.sessionId).toBe('session-malformed');
        expect(result.estimatedVisibleTokens).toBeGreaterThanOrEqual(0);
      }).not.toThrow();
    });

    it('respects context_rebuild boundary, detects truncated tool results, and counts process media (#14210 regression)', () => {
      const messages: ContextBreakdownMessageRow[] = [
        {
          id: 'pre-rebuild-huge',
          clientId: 'client-pre-huge',
          role: 'user',
          content: 'X'.repeat(50_000),
          createdAt: 100,
        },
        {
          id: 'rebuild-marker',
          clientId: 'client-rebuild',
          role: 'context_rebuild',
          content: JSON.stringify({
            handoff: 'Previous conversation summarized: user worked on optimization.',
            reason: 'context-overflow',
          }),
          createdAt: 200,
        },
        {
          id: 'tu-1',
          clientId: 'client-tu-1',
          role: 'tool_use',
          toolUseId: 'call_bash_1',
          content: JSON.stringify({ toolName: 'bash', input: { command: 'cat /var/log/syslog' } }),
          createdAt: 300,
        },
        {
          id: 'tr-1',
          clientId: 'client-tr-1',
          role: 'tool_result',
          toolUseId: 'call_bash_1',
          content: 'log entry line\n'.repeat(500) + TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX,
          createdAt: 400,
        },
        {
          id: 'tu-2',
          clientId: 'client-tu-2',
          role: 'tool_use',
          toolUseId: 'call_screen_2',
          content: JSON.stringify({ toolName: 'screenshot', input: { window: 'main' } }),
          createdAt: 500,
        },
        {
          id: 'tr-2',
          clientId: 'client-tr-2',
          role: 'tool_result',
          toolUseId: 'call_screen_2',
          content: JSON.stringify({
            text: 'Screenshot captured successfully',
            cindy_process_media: [
              {
                kind: 'image',
                url: 'cindy-media://blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789.png',
              },
            ],
          }),
          createdAt: 600,
        },
      ];

      const reportedContextTokens = 30_000;
      const result = computeContextBreakdown({
        sessionId: 'session-rebuild-truncated',
        reportedContextTokens,
        reportedContextWindow: 200_000,
        messages,
      });

      expect(result.hasContextRebuild).toBe(true);
      expect(result.hasTruncatedToolResults).toBe(true);

      expect(result.messageCount).toBe(4);

      expect(result.topItems.some((it) => it.clientId === 'client-pre-huge')).toBe(false);
      expect(result.topItems.some((it) => it.clientId === 'client-rebuild')).toBe(false);

      const userCat = result.categories.find((c) => c.key === 'user')!;
      expect(userCat.estimatedTokens).toBe(0);

      const truncatedToolItem = result.topItems.find(
        (it) => it.clientId === 'client-tu-1' && it.role === 'tool_result',
      );
      expect(truncatedToolItem).toBeDefined();
      expect(truncatedToolItem!.truncated).toBe(true);
      expect(truncatedToolItem!.label).toBe('Bash');

      const mediaCat = result.categories.find((c) => c.key === 'media')!;
      expect(mediaCat.estimatedTokens).toBeGreaterThanOrEqual(TOKENS_PER_IMAGE);
      expect(mediaCat.itemCount).toBeGreaterThanOrEqual(1);

      const screenshotItem = result.topItems.find(
        (it) => it.clientId === 'client-tu-2' && it.role === 'tool_result',
      );
      expect(screenshotItem).toBeDefined();
      expect(screenshotItem!.category).toBe('media');
      expect(screenshotItem!.mediaCount).toBe(1);

      const unattributedCat = result.categories.find((c) => c.key === 'unattributed')!;
      expect(unattributedCat.estimatedTokens).toBe(reportedContextTokens - result.estimatedVisibleTokens);
      expect(unattributedCat.estimatedTokens).toBeGreaterThan(0);
      expect(result.totalBasisTokens).toBe(reportedContextTokens);
    });

    it('treats non-resumed agent_switch as active context boundary and preserves persisted handoffTokens after trimming', () => {
      const messages: ContextBreakdownMessageRow[] = [
        {
          id: 'pre-switch',
          clientId: 'client-pre',
          role: 'user',
          content: 'A'.repeat(40_000),
          createdAt: 100,
        },
        {
          id: 'switch-fresh',
          clientId: 'client-switch-fresh',
          role: 'agent_switch',
          content: JSON.stringify({
            fromAgentKind: 'cc',
            toAgentKind: 'codex',
            resumed: false,
            handoff: 'shortened preview',
            handoffTokens: 12_500,
          }),
          createdAt: 200,
        },
        {
          id: 'switch-resumed',
          clientId: 'client-switch-resumed',
          role: 'agent_switch',
          content: JSON.stringify({
            fromAgentKind: 'codex',
            toAgentKind: 'cc',
            resumed: true,
            handoff: 'delta',
          }),
          createdAt: 250,
        },
        {
          id: 'post-switch',
          clientId: 'client-post',
          role: 'user',
          content: 'Continue after switch',
          createdAt: 300,
        },
      ];

      const result = computeContextBreakdown({
        sessionId: 'session-agent-switch',
        reportedContextTokens: 0,
        reportedContextWindow: 200_000,
        messages,
      });

      expect(result.hasContextRebuild).toBe(true);
      expect(result.messageCount).toBe(1);
      expect(result.topItems.some((item) => item.clientId === 'client-pre')).toBe(false);
      expect(result.topItems.some((item) => item.clientId === 'client-post')).toBe(true);
      const unattributedCat = result.categories.find((c) => c.key === 'unattributed')!;
      expect(unattributedCat.estimatedTokens).toBe(12_500);
    });
  });
});
