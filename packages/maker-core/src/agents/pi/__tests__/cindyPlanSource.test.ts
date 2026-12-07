/**
 * cindy-plan 扩展源码契约。
 *
 * 需求依据：Pi 会话需要与 Claude/Codex 同款「边做边记」清单，由共享渲染层按
 * TodoWrite 工具名还原为计划卡。
 * 覆盖缺口：不启动真实 Pi 进程，也不覆盖 renderer 卡片布局。
 * 最小失败输入：源码模板重新出现反引号/插值，或 execute 把整份清单回显给模型。
 * tier=unit
 */
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

import {
  CINDY_PLAN_EXTENSION_FILENAME,
  CINDY_PLAN_EXTENSION_SOURCE,
  CINDY_TODO_WRITE_TOOL_NAME,
  isCindyTodoWriteEnabled,
} from '../cindy-plan-source.js';

interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (toolCallId: string, params: unknown) => Promise<{
    content: Array<{ type: string; text: string }>;
  }>;
}

async function loadExtension(): Promise<RegisteredTool> {
  const compiled = ts.transpileModule(CINDY_PLAN_EXTENSION_SOURCE, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });
  const diagnostics = (compiled.diagnostics ?? []).filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  );
  expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(
    diagnostic.messageText,
    '\n',
  ))).toEqual([]);

  const module = { exports: {} as { default?: (pi: unknown) => Promise<void> } };
  new Function('exports', 'module', 'require', compiled.outputText)(
    module.exports,
    module,
    () => undefined,
  );

  let registered: RegisteredTool | undefined;
  await module.exports.default?.({
    registerTool: (tool: RegisteredTool) => {
      registered = tool;
    },
  });
  if (!registered) throw new Error('extension did not register a tool');
  return registered;
}

describe('cindy-plan extension source', () => {
  it('keeps the kill switch on the host so remote spawns inherit it', () => {
    expect(isCindyTodoWriteEnabled(undefined)).toBe(true);
    expect(isCindyTodoWriteEnabled('')).toBe(true);
    expect(isCindyTodoWriteEnabled('1')).toBe(true);
    expect(isCindyTodoWriteEnabled('0')).toBe(false);
    expect(isCindyTodoWriteEnabled(' OFF ')).toBe(false);
  });

  it('registers the tool name the shared renderer recognises', async () => {
    const tool = await loadExtension();
    expect(CINDY_TODO_WRITE_TOOL_NAME).toBe('TodoWrite');
    expect(CINDY_PLAN_EXTENSION_FILENAME).toBe('cindy-plan.js');
    expect(tool.name).toBe(CINDY_TODO_WRITE_TOOL_NAME);
    expect(tool.label).toBe(CINDY_TODO_WRITE_TOOL_NAME);
  });

  it('accepts the full list and returns only a compact summary to the model', async () => {
    const tool = await loadExtension();
    const result = await tool.execute('call-1', {
      todos: [
        { content: '  inspect source  ', status: 'completed', activeForm: 'Inspecting source' },
        { content: 'implement tool', status: 'in_progress' },
        { content: 'run tests', status: 'pending' },
      ],
    });

    expect(result.content).toEqual([
      {
        type: 'text',
        text:
          '3 items · 1 in progress · 1 pending · 1 completed '
          + 'Call TodoWrite again whenever an item finishes or the plan changes; keep exactly one in_progress.',
      },
    ]);
    // The result travels back through every later request; never echo the list.
    expect(result.content[0]?.text).not.toContain('inspect source');
  });

  it('uses an empty list as the clear operation', async () => {
    const tool = await loadExtension();
    const result = await tool.execute('call-2', { todos: [] });
    expect(result.content).toEqual([{ type: 'text', text: 'Todo list cleared.' }]);
  });

  it('reminds submissions with remaining work to keep the list current, but not clear or all-completed calls', async () => {
    const tool = await loadExtension();
    const update = await tool.execute('call-3', {
      todos: [
        { content: 'implement tool', status: 'completed' },
        { content: 'write tests', status: 'pending' },
      ],
    });
    expect(update.content[0]?.text).toContain('Call TodoWrite again');
    // 全部完成时不带提醒:没有剩余工作,照「保持一个 in_progress」执行会重开已完成项。
    const finished = await tool.execute('call-3b', {
      todos: [
        { content: 'implement tool', status: 'completed' },
        { content: 'write tests', status: 'completed' },
      ],
    });
    expect(finished.content[0]?.text).not.toContain('Call TodoWrite again');
    expect(finished.content[0]?.text).toContain('2 items · 2 completed');
    const cleared = await tool.execute('call-4', { todos: [] });
    expect(cleared.content[0]?.text).toBe('Todo list cleared.');
  });

  it('rejects malformed input instead of storing a partial list', async () => {
    const tool = await loadExtension();
    const invalid: unknown[] = [
      undefined,
      {},
      { todos: 'not-an-array' },
      { todos: [{ content: '', status: 'pending' }] },
      { todos: [{ content: 'x', status: 'doing' }] },
      { todos: [null] },
    ];
    for (const params of invalid) {
      await expect(tool.execute('call-x', params)).rejects.toThrow('TodoWrite:');
    }
  });
});
