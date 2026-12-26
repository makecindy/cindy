import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { convertAll } from '../converter.js';
import { rewriteTerms } from '../converters/term-rewrite.js';
import type { MigrationItem, MigrationStepEvent } from '../types.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xagent-conv-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('rewriteTerms', () => {
  it('to-codex: claude code → codex (preserves case)', () => {
    expect(rewriteTerms('use Claude Code today', 'to-codex')).toBe('use Codex today');
    expect(rewriteTerms('use claude code today', 'to-codex')).toBe('use codex today');
  });

  it('to-codex: variants (claude-code / claude_code / claudecode / claude)', () => {
    expect(rewriteTerms('claude-code rocks', 'to-codex')).toBe('codex rocks');
    expect(rewriteTerms('claude_code rocks', 'to-codex')).toBe('codex rocks');
    expect(rewriteTerms('claudecode rocks', 'to-codex')).toBe('codex rocks');
    expect(rewriteTerms('claude rocks', 'to-codex')).toBe('codex rocks');
  });

  it('to-codex: 单词边界保护 (myclaude123 / claudette 不变)', () => {
    expect(rewriteTerms('myclaude123 stays', 'to-codex')).toBe('myclaude123 stays');
    expect(rewriteTerms('claudette stays', 'to-codex')).toBe('claudette stays');
  });

  it('to-codex: 优先匹配最长 (claude code > claude)', () => {
    expect(rewriteTerms('claude code only', 'to-codex')).toBe('codex only');
  });

  it('to-claude: codex → claude code (preserves case, word boundary)', () => {
    expect(rewriteTerms('use Codex today', 'to-claude')).toBe('use Claude code today');
    expect(rewriteTerms('mycodex123 stays', 'to-claude')).toBe('mycodex123 stays');
  });

  it('preserves file paths, dotfiles, filenames, URLs, and model names while still rewriting prose', () => {
    expect(
      rewriteTerms(
        'Run .codex/hooks/a.sh and config in ~/.codex/config.toml or codex.json, then ask Codex.',
        'to-claude',
      ),
    ).toBe(
      'Run .codex/hooks/a.sh and config in ~/.codex/config.toml or codex.json, then ask Claude code.',
    );

    expect(
      rewriteTerms(
        'Keep .claude/settings.json, CLAUDE.md, claude-opus-4, claude-sonnet-4-5, and https://docs.anthropic.com/claude-code while guiding Claude Code.',
        'to-codex',
      ),
    ).toBe(
      'Keep .claude/settings.json, CLAUDE.md, claude-opus-4, claude-sonnet-4-5, and https://docs.anthropic.com/claude-code while guiding Codex.',
    );

    expect(
      rewriteTerms(
        'Use gpt-5-codex, @openai/codex, and C:\\repo\\.codex\\hooks\\run.ps1 with Codex: ok.',
        'to-claude',
      ),
    ).toBe(
      'Use gpt-5-codex, @openai/codex, and C:\\repo\\.codex\\hooks\\run.ps1 with Claude code: ok.',
    );

    expect(
      rewriteTerms('Skip claude-code-cli, @anthropic-ai/claude-code, $CLAUDE, and ${CLAUDE}.', 'to-codex'),
    ).toBe('Skip claude-code-cli, @anthropic-ai/claude-code, $CLAUDE, and ${CLAUDE}.');
  });

  it('keeps package versions and dollar suffixes intact while rewriting Codex in prose', () => {
    expect(rewriteTerms('Install codex@latest, keep codex$HOME and @codex, then ask Codex.', 'to-claude'))
      .toBe('Install codex@latest, keep codex$HOME and @codex, then ask Claude code.');
  });

  it('keeps email addresses and complete Claude variants intact while rewriting Claude in prose', () => {
    expect(rewriteTerms('Ask Claude about claude@example.com, Claude Code@latest and Claude Code$.', 'to-codex'))
      .toBe('Ask Codex about claude@example.com, Claude Code@latest and Claude Code$.');
  });

  it('protects both slash directions after a drive name without blocking a prose colon', () => {
    expect(rewriteTerms('Codex: open Codex:/docs or Codex:\\docs.', 'to-claude'))
      .toBe('Claude code: open Codex:/docs or Codex:\\docs.');
  });

  it('keeps commands in Markdown code and rewrites the prose around them', () => {
    expect(rewriteTerms('Codex: run `codex exec`.\n\n```sh\ncodex exec "hi"\n```\n\nAsk Codex.', 'to-claude'))
      .toBe('Claude code: run `codex exec`.\n\n```sh\ncodex exec "hi"\n```\n\nAsk Claude code.');
    expect(rewriteTerms('~~~\nclaude -p hi\n~~~\nAsk Claude.', 'to-codex'))
      .toBe('~~~\nclaude -p hi\n~~~\nAsk Codex.');
  });

  it('never rewrites only half of a longer term', () => {
    expect(rewriteTerms('Claude Code/Cursor and Claude Code-specific rules', 'to-codex'))
      .toBe('Claude Code/Cursor and Claude Code-specific rules');
    expect(rewriteTerms('Ask Claude codebase questions', 'to-codex')).toBe('Ask Codex codebase questions');
  });

  it('rewrites terms next to Chinese text and punctuation', () => {
    expect(rewriteTerms('请用Claude Code修改，问Claude。CLAUDE_CODE_USE_BEDROCK和CLAUDE.md不变', 'to-codex'))
      .toBe('请用Codex修改，问Codex。CLAUDE_CODE_USE_BEDROCK和CLAUDE.md不变');
  });
});

describe('convertAll — agents-md kind', () => {
  it('emits running → success and writes target', async () => {
    const src = path.join(tmpDir, 'CLAUDE.md');
    const dst = path.join(tmpDir, 'AGENTS.md');
    await fs.writeFile(src, '# Claude Code Project\n\nUse claude for tasks.');
    const item: MigrationItem = {
      id: 'agents-md:0',
      kind: 'agents-md',
      direction: 'to-codex',
      label: 'CLAUDE.md → AGENTS.md',
      source: src,
      target: dst,
    };
    const events: MigrationStepEvent[] = [];
    const summary = await convertAll([item], (ev) => events.push(ev));

    expect(events.map((e) => e.status)).toEqual(['running', 'success']);
    expect(summary).toEqual({ total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });
    expect(await fs.readFile(dst, 'utf8')).toBe('# Codex Project\n\nUse codex for tasks.');
  });

  it('target already exists at convert time → skipped, NOT failed, original target untouched', async () => {
    const src = path.join(tmpDir, 'CLAUDE.md');
    const dst = path.join(tmpDir, 'AGENTS.md');
    await fs.writeFile(src, '# x');
    await fs.writeFile(dst, '# user existing content');
    const item: MigrationItem = {
      id: 'agents-md:0',
      kind: 'agents-md',
      direction: 'to-codex',
      label: 'X',
      source: src,
      target: dst,
    };
    const events: MigrationStepEvent[] = [];
    const summary = await convertAll([item], (ev) => events.push(ev));

    expect(events[1].status).toBe('skipped');
    expect(summary.skippedCount).toBe(1);
    expect(await fs.readFile(dst, 'utf8')).toBe('# user existing content');
  });

  it('source missing → failed, summary.failedCount=1', async () => {
    const item: MigrationItem = {
      id: 'agents-md:0',
      kind: 'agents-md',
      direction: 'to-codex',
      label: 'X',
      source: path.join(tmpDir, 'nope.md'),
      target: path.join(tmpDir, 'AGENTS.md'),
    };
    const events: MigrationStepEvent[] = [];
    const summary = await convertAll([item], (ev) => events.push(ev));

    expect(events[1].status).toBe('failed');
    expect(summary.failedCount).toBe(1);
  });

  it('多项串行：一项失败不阻塞其他项', async () => {
    const src1 = path.join(tmpDir, 'AGENTS.md');
    const dst1 = path.join(tmpDir, 'CLAUDE.md');
    await fs.writeFile(src1, '# good');

    const items: MigrationItem[] = [
      {
        id: 'agents-md:0',
        kind: 'agents-md',
        direction: 'to-claude',
        label: 'A',
        source: src1,
        target: dst1,
      },
      {
        id: 'agents-md:1',
        kind: 'agents-md',
        direction: 'to-claude',
        label: 'B (will fail)',
        source: path.join(tmpDir, 'gone.md'),
        target: path.join(tmpDir, 'B.md'),
      },
    ];
    const events: MigrationStepEvent[] = [];
    const summary = await convertAll(items, (ev) => events.push(ev));

    expect(summary).toEqual({ total: 2, successCount: 1, skippedCount: 0, failedCount: 1 });
  });

  it('callback fires per step in order', async () => {
    const src = path.join(tmpDir, 'CLAUDE.md');
    const dst = path.join(tmpDir, 'AGENTS.md');
    await fs.writeFile(src, '# x');
    const cb = vi.fn();
    await convertAll(
      [
        {
          id: 'i1',
          kind: 'agents-md',
          direction: 'to-codex',
          label: 'X',
          source: src,
          target: dst,
        },
      ],
      cb,
    );
    expect(cb).toHaveBeenCalledTimes(2);
    expect(cb.mock.calls[0][0].status).toBe('running');
    expect(cb.mock.calls[1][0].status).toBe('success');
  });

  it('forwards manual MCP header names on step events without leaking header values or changing summary shape', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.writeFile(
      src,
      JSON.stringify({
        mcpServers: {
          defaultExpr: {
            type: 'http',
            url: 'https://default.example.test/mcp',
            headers: {
              Authorization: 'Bearer ${TOKEN:-fallback-secret}',
              'X-Key': '${KEY:-default-secret}',
            },
          },
          cleanServer: {
            type: 'http',
            url: 'https://clean.example.test/mcp',
            headers: {
              Authorization: 'Bearer ${CLEAN_TOKEN}',
            },
          },
        },
      }),
    );

    const events: MigrationStepEvent[] = [];
    const summary = await convertAll(
      [
        {
          id: 'mcp:0',
          kind: 'mcp',
          direction: 'to-codex',
          label: '.mcp.json -> .codex/config.toml',
          source: src,
          target: dst,
        },
      ],
      (ev) => events.push(ev),
    );

    expect(summary).toEqual({ total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });
    expect(events).toHaveLength(2);
    expect(events[1]?.status).toBe('success');
    expect(events[1]?.manualHeaders).toEqual(['defaultExpr.Authorization', 'defaultExpr.X-Key']);
    expect(events[1]?.target).toBe(dst);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('fallback-secret');
    expect(serialized).not.toContain('default-secret');
    expect(serialized).not.toContain('CLEAN_TOKEN');
  });

  it('omits manualHeaders from MCP step events when no headers require manual setup', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.writeFile(
      src,
      JSON.stringify({
        mcpServers: {
          cleanServer: {
            type: 'http',
            url: 'https://clean.example.test/mcp',
            headers: {
              Authorization: 'Bearer ${CLEAN_TOKEN}',
            },
          },
        },
      }),
    );

    const events: MigrationStepEvent[] = [];
    const summary = await convertAll(
      [
        {
          id: 'mcp:0',
          kind: 'mcp',
          direction: 'to-codex',
          label: '.mcp.json -> .codex/config.toml',
          source: src,
          target: dst,
        },
      ],
      (ev) => events.push(ev),
    );

    expect(summary).toEqual({ total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });
    expect(events).toHaveLength(2);
    expect(events[1]?.manualHeaders).toBeUndefined();
  });
});
