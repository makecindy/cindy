import { describe, expect, it } from 'vitest';
import { DEFAULT_TOOL_ROW_WORDING, type ToolRowWording } from '@cindy/maker-shared/message-presentation';

import { formatIslandToolDetail } from '../toolDetail.js';

const wording = DEFAULT_TOOL_ROW_WORDING;

function detail(toolName: string, input: unknown, requireCommandVisible = false): string | null {
  return formatIslandToolDetail(toolName, input, { wording, requireCommandVisible });
}

describe('formatIslandToolDetail', () => {
  it('humanizes intent-classified commands into panel-style labels', () => {
    expect(detail('Bash', { command: 'pnpm test' })).toBe('运行测试');
    expect(detail('exec', { command: 'git status --short' })).toBe('查看工作区状态');
    expect(detail('exec', {
      command: 'bash -lc "pnpm build"',
      displayCommand: 'pnpm build',
    })).toBe('构建');
  });

  it('keeps the raw command for unclassifiable or destructive commands', () => {
    expect(detail('Bash', { command: 'rm -rf dist' })).toBe('$ rm -rf dist');
    const opaque = 'docker run --rm -v /repo:/w node:22 bash -lc "true"';
    expect(detail('Bash', { command: opaque })).toBe(`$ ${opaque}`);
  });

  it('keeps model descriptions verbatim with the command as suffix', () => {
    expect(detail('Bash', { command: 'pnpm test', description: 'Run tests' }))
      .toBe('Run tests · $ pnpm test');
    expect(detail('Bash', { command: 'pnpm test', description: 'Run tests: pnpm test' }))
      .toBe('Run tests: pnpm test');
  });

  it('forces the real command to stay visible for permission prompts', () => {
    expect(detail('Bash', { command: 'pnpm test' }, true)).toBe('$ pnpm test · 运行测试');
    expect(detail('Bash', { command: 'rm -rf dist' }, true)).toBe('$ rm -rf dist');
  });

  it.each(['Bash', 'bash', 'exec', 'powershell', 'Shell', 'local_shell', 'run_command'])(
    'always starts the %s permission prompt with the command',
    (toolName) => {
      const command = 'docker compose up';
      expect(detail(toolName, { command }, true)).toBe(`$ ${command}`);
      expect(detail(toolName, { command, questions: [{ question: 'Continue?' }] }, true)).toBe(`$ ${command}`);
      expect(detail(toolName, { command, description: 'Start services. '.repeat(20) }, true))
        .toMatch(/^\$ docker compose up · Start services\./);
      expect(detail(toolName, { command, description: `Start services: ${command}` }, true))
        .toBe(`$ ${command} · Start services: ${command}`);
    },
  );

  it('starts permission prompts with the command that will run', () => {
    expect(detail('exec', { command: 'bash -lc "pnpm build"', displayCommand: 'pnpm lint' }, true))
      .toBe('$ pnpm build · 构建');
    expect(detail('Shell', { command: ['docker', 'compose', 'up'] }, true)).toBe('$ docker compose up');
    expect(detail('local_shell', { cmd: 'docker compose up' }, true)).toBe('$ docker compose up');
  });

  it('shows a permission command once when the description matches it', () => {
    expect(detail('Bash', { command: 'pnpm test', description: 'pnpm test' }, true)).toBe('$ pnpm test');
  });

  it('renders non-command descriptors with shared panel wording', () => {
    expect(detail('Read', { file_path: '/repo/src/app.ts' })).toBe('读取 app.ts');
    expect(detail('Edit', { file_path: '/repo/src/app.ts' })).toBe('编辑 app.ts');
    expect(detail('Grep', { pattern: 'useMemo', path: 'src/renderer' })).toBe('搜索 useMemo');
    expect(detail('WebFetch', { url: 'https://example.com/docs' })).toBe('访问 https://example.com/docs');
    expect(detail('TodoWrite', { todos: [] })).toBe('更新待办');
    expect(detail('mcp__lizi_feishu__read_by_url', { url: 'https://example.com' }))
      .toBe('正在调用工具…');
    expect(detail('file_change', {
      changes: [
        { path: '/repo/a.ts', kind: { type: 'update' }, diff: '-a\n+b' },
        { path: '/repo/b.ts', kind: { type: 'add' }, diff: '+b' },
      ],
    })).toBe('更新 2 个文件');
  });

  it('covers the codex canonical tool shapes with the same shared pipeline', () => {
    expect(detail('web_search', { query: 'electron notch api', action: 'search' }))
      .toBe('搜索 electron notch api');
    expect(detail('update_plan', { plan: [] })).toBe('更新待办');
    expect(detail('file_change', {
      changes: [{ path: '/repo/src/old.ts', kind: { type: 'update', move_path: '/repo/src/new.ts' }, diff: '' }],
    })).toBe('重命名 old.ts → new.ts');
    expect(detail('exec', {
      command: 'rg -n useMemo src/renderer',
      commandActions: [{ type: 'search', query: 'useMemo', path: 'src/renderer', command: 'rg' }],
    })).toBe('搜索 useMemo');
  });

  it('surfaces informative input fields for descriptor-opaque tools (codex MCP elicitation)', () => {
    expect(detail('mcp:lizi_feishu', {
      serverName: 'lizi_feishu',
      message: '允许写入飞书文档《周报》?',
      toolTitle: '写入文档',
    }, true)).toBe('允许写入飞书文档《周报》?');
    expect(detail('mcp:lizi_feishu', {
      serverName: 'lizi_feishu',
      toolTitle: '写入文档',
    })).toBe('写入文档');
    expect(formatIslandToolDetail('permissions', { permissions: ['network'] }, { wording }, {
      description: 'Needs network access to fetch docs',
    })).toBe('Needs network access to fetch docs');
  });

  it('truncates task descriptions and readable summaries to the island cap', () => {
    const longDescription = 'x'.repeat(120);
    const taskLabel = detail('Task', { description: longDescription, prompt: 'ignored' });
    expect(taskLabel).not.toBeNull();
    expect(taskLabel!.length).toBeLessThanOrEqual(80);
    expect(detail('mcp:server:tool', { toolTitle: longDescription })!.length).toBeLessThanOrEqual(80);
    expect(detail('SomeUnknownTool', { anything: true })).toBe('正在调用工具…');
    expect(detail('SomeUnknownTool', { query: 'find usages' })).toBe('正在调用工具…');
  });

  it('prefers codex tool-side questions over tool shape', () => {
    expect(detail('some_tool', {
      questions: [{ question: 'Continue?' }, { question: 'Second' }],
    })).toBe('Continue? (+1)');
  });

  it('falls back to request metadata when input is not a record', () => {
    expect(formatIslandToolDetail('CustomTool', undefined, { wording }, {
      description: 'Do the thing',
    })).toBe('Do the thing');
    expect(formatIslandToolDetail('CustomTool', undefined, { wording }, {
      displayName: 'Custom Tool',
    })).toBe('Custom Tool');
    expect(formatIslandToolDetail('CustomTool', undefined, { wording })).toBe('正在调用工具…');
  });

  it.each([
    'mcp__lizi_feishu__read_by_url',
    'mcp:lizi_feishu:read_by_url',
    'dynamic:tools:read_by_url',
    'collab:wait',
    'SomeUnknownTool',
  ])('prefers readable metadata and a localized fallback for %s', (name) => {
    const localized = { ...wording, toolCallLabel: () => 'Calling a tool…' };
    expect(formatIslandToolDetail(name, { toolTitle: '读取飞书文档' }, { wording: localized }))
      .toBe('读取飞书文档');
    expect(formatIslandToolDetail(name, {}, { wording: localized }, { description: '读取飞书文档' }))
      .toBe('读取飞书文档');
    expect(formatIslandToolDetail(name, {}, { wording: localized })).toBe('Calling a tool…');
    expect(formatIslandToolDetail(name, null, { wording: localized })).toBe('Calling a tool…');
  });

  it('keeps tool identity and opaque input detail available for permission prompts', () => {
    expect(detail('mcp__lizi_feishu__read_by_url', {}, true)).toBe('调用 lizi_feishu · read by url');
    expect(detail('mcp__lizi_feishu__read_by_url', { toolTitle: '读取飞书文档' }, true))
      .toBe('调用 lizi_feishu · read by url');
    expect(detail('SomeUnknownTool', { query: 'find usages' }, true))
      .toBe('调用 SomeUnknownTool · find usages');
  });

  it('routes wording through the injected implementation', () => {
    const fake: ToolRowWording = {
      verb: (key) => `verb:${key}`,
      intentVerb: (action) => `intent:${action}`,
      updateFilesLabel: (count) => `updated ${count} files`,
    };
    expect(formatIslandToolDetail('Bash', { command: 'pnpm test' }, { wording: fake }))
      .toBe('intent:test');
    expect(formatIslandToolDetail('Read', { file_path: '/repo/a.ts' }, { wording: fake }))
      .toBe('verb:read a.ts');
    expect(formatIslandToolDetail('sleep', { durationMs: 45_000 }, { wording: fake }))
      .toBe('verb:wait 45s');
    expect(detail('sleep', { durationMs: 45_000 })).toBe('等待 45s');
  });
});
