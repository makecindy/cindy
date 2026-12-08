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

interface ExtensionApi {
  registerTool: (tool: RegisteredTool) => void;
  on: (eventName: string, handler: (event: unknown) => unknown) => void;
}

async function loadExtension(): Promise<{ tool: RegisteredTool; handlers: Map<string, (event: unknown) => unknown> }> {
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
  const handlers = new Map<string, (event: unknown) => unknown>();
  await module.exports.default?.({
    registerTool: (tool: RegisteredTool) => {
      registered = tool;
    },
    on: (eventName: string, handler: (event: unknown) => unknown) => {
      handlers.set(eventName, handler);
    },
  } satisfies ExtensionApi);
  if (!registered) throw new Error('extension did not register a tool');
  return { tool: registered, handlers };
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
    const { tool } = await loadExtension();
    expect(CINDY_TODO_WRITE_TOOL_NAME).toBe('TodoWrite');
    expect(CINDY_PLAN_EXTENSION_FILENAME).toBe('cindy-plan.js');
    expect(tool.name).toBe(CINDY_TODO_WRITE_TOOL_NAME);
    expect(tool.label).toBe(CINDY_TODO_WRITE_TOOL_NAME);
  });

  it('appends a resident discipline section to the system prompt exactly once', async () => {
    const { handlers } = await loadExtension();
    const handler = handlers.get('before_agent_start');
    expect(handler).toBeTypeOf('function');

    const first = handler!({ systemPrompt: 'Base prompt.' }) as { systemPrompt: string };
    expect(first.systemPrompt.startsWith('Base prompt.')).toBe(true);
    expect(first.systemPrompt).toContain('# TodoWrite discipline');
    expect(first.systemPrompt).toContain('Do not batch updates');

    const second = handler!(first) as unknown;
    expect(second).toBeUndefined();

    const bare = handler!({}) as { systemPrompt: string };
    expect(bare.systemPrompt).toContain('# TodoWrite discipline');
  });

  it('accepts the full list and returns only a compact summary to the model', async () => {
    const { tool } = await loadExtension();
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
    expect(result.content[0]?.text).not.toContain('inspect source');
  });

  it('uses an empty list as the clear operation', async () => {
    const { tool } = await loadExtension();
    const result = await tool.execute('call-2', { todos: [] });
    expect(result.content).toEqual([{ type: 'text', text: 'Todo list cleared.' }]);
  });

  it('reminds submissions with remaining work to keep the list current, but not clear or all-completed calls', async () => {
    const { tool } = await loadExtension();
    const update = await tool.execute('call-3', {
      todos: [
        { content: 'implement tool', status: 'completed' },
        { content: 'write tests', status: 'pending' },
      ],
    });
    expect(update.content[0]?.text).toContain('Call TodoWrite again');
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
    const { tool } = await loadExtension();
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
