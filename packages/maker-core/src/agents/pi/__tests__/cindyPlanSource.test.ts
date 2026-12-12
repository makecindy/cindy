import { describe, expect, it } from 'vitest';
import ts from 'typescript';

import {
  CINDY_PI_TODO_WRITE_CALL_STATUS,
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
    details?: { cindyTodos: Array<{ content: string; status: string; activeForm?: string }> };
  }>;
}

interface ExtensionApi {
  registerTool: (tool: RegisteredTool) => void;
  on: (eventName: string, handler: (event: unknown) => unknown) => void;
  getAllTools: () => Array<{ name: string }>;
}

async function loadExtension(options: { existingTools?: Array<{ name: string }> } = {}): Promise<{ tool: RegisteredTool | null; handlers: Map<string, (event: unknown) => unknown> }> {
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

  let registered: RegisteredTool | null = null;
  const handlers = new Map<string, (event: unknown) => unknown>();
  const catalog = [...(options.existingTools ?? [])];
  await module.exports.default?.({
    registerTool: (tool: RegisteredTool) => {
      registered = tool;
      catalog.push({ name: tool.name });
    },
    on: (eventName: string, handler: (event: unknown) => unknown) => {
      handlers.set(eventName, handler);
    },
    getAllTools: () => catalog,
  } satisfies ExtensionApi);
  handlers.get('session_start')?.({});
  return { tool: registered, handlers };
}

async function loadTool(): Promise<RegisteredTool> {
  const { tool } = await loadExtension();
  if (!tool) throw new Error('extension did not register a tool');
  return tool;
}

describe('cindy-plan extension source', () => {
  it('returns the normalized executed list so hosts project the real input', async () => {
    const tool = await loadTool();
    const result = await tool.execute('call-1', {
      todos: [{ content: '  First  ', status: 'pending', activeForm: ' First ' }],
    });
    expect(result.details).toEqual({ cindyTodos: [{ content: 'First', status: 'pending', activeForm: 'First' }] });
  });

  it('marks only its own top-level TodoWrite calls for the translator', async () => {
    const { handlers } = await loadExtension();
    const statuses: Array<[string, string]> = [];
    const ctx = { ui: { setStatus: (key: string, text: string) => statuses.push([key, text]) } };
    const handler = handlers.get('tool_execution_start') as (event: unknown, ctx: unknown) => void;
    handler({ toolName: 'TodoWrite', toolCallId: 'top' }, ctx);
    handler({ toolName: 'TodoWrite', toolCallId: 'child', parentToolCallId: 'parent' }, ctx);
    handler({ toolName: 'update_plan', toolCallId: 'other' }, ctx);
    expect(statuses).toEqual([[CINDY_PI_TODO_WRITE_CALL_STATUS, 'top']]);
    const foreign = await loadExtension({ existingTools: [{ name: 'TodoWrite' }] });
    expect(foreign.handlers.has('tool_execution_start')).toBe(false);
  });

  it('keeps the kill switch on the host so remote spawns inherit it', () => {
    expect(isCindyTodoWriteEnabled(undefined)).toBe(true);
    expect(isCindyTodoWriteEnabled('')).toBe(true);
    expect(isCindyTodoWriteEnabled('1')).toBe(true);
    expect(isCindyTodoWriteEnabled('0')).toBe(false);
    expect(isCindyTodoWriteEnabled(' OFF ')).toBe(false);
  });

  it('registers the tool name the shared renderer recognises', async () => {
    const tool = await loadTool();
    expect(CINDY_TODO_WRITE_TOOL_NAME).toBe('TodoWrite');
    expect(CINDY_PLAN_EXTENSION_FILENAME).toBe('cindy-plan.js');
    expect(tool.name).toBe(CINDY_TODO_WRITE_TOOL_NAME);
    expect(tool.label).toBe(CINDY_TODO_WRITE_TOOL_NAME);
  });

  it('accepts the full list and returns only a compact summary to the model', async () => {
    const tool = await loadTool();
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
        text: '3 items · 1 in progress · 1 pending · 1 completed',
      },
    ]);
    expect(result.content[0]?.text).not.toContain('inspect source');
  });

  it('uses an empty list as the clear operation', async () => {
    const tool = await loadTool();
    const result = await tool.execute('call-2', { todos: [] });
    expect(result.content).toEqual([{ type: 'text', text: 'Todo list cleared.' }]);
  });

  it('keeps receipts to a single stats line without nagging the model', async () => {
    const tool = await loadTool();
    const update = await tool.execute('call-3', {
      todos: [
        { content: 'implement tool', status: 'completed' },
        { content: 'write tests', status: 'pending' },
      ],
    });
    expect(update.content[0]?.text).toBe('2 items · 1 pending · 1 completed');
    expect(update.content[0]?.text).not.toContain('Call TodoWrite again');
    const finished = await tool.execute('call-3b', {
      todos: [
        { content: 'implement tool', status: 'completed' },
        { content: 'write tests', status: 'completed' },
      ],
    });
    expect(finished.content[0]?.text).toBe('2 items · 2 completed');
    const cleared = await tool.execute('call-4', { todos: [] });
    expect(cleared.content[0]?.text).toBe('Todo list cleared.');
  });
  it('defers registration to session_start and never shadows an existing TodoWrite tool', async () => {
    const { tool, handlers } = await loadExtension();
    expect(tool?.name).toBe(CINDY_TODO_WRITE_TOOL_NAME);
    expect(handlers.has('session_start')).toBe(true);
    const busy = await loadExtension({ existingTools: [{ name: CINDY_TODO_WRITE_TOOL_NAME }] });
    expect(busy.tool).toBeNull();
    expect(busy.handlers.has('session_start')).toBe(true);
  });

  it('reports malformed input as an error result with its own marker', async () => {
    const tool = await loadTool();
    const invalid: unknown[] = [
      undefined,
      {},
      { todos: 'not-an-array' },
      { todos: [{ content: '', status: 'pending' }] },
      { todos: [{ content: 'x', status: 'doing' }] },
      { todos: [null] },
    ];
    for (const params of invalid) {
      const result = await tool.execute('call-x', params);
      expect(result).toMatchObject({ isError: true, details: { cindyTodos: [] } });
      expect(result.content[0]?.text).toContain('TodoWrite:');
    }
  });
});
