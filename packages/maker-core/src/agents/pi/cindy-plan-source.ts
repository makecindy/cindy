export const CINDY_PLAN_EXTENSION_FILENAME = 'cindy-plan.js';

export const CINDY_TODO_WRITE_TOOL_NAME = 'TodoWrite';

export const CINDY_PI_TODO_WRITE_CALL_STATUS = 'cindy:todo-write-call';

export function isCindyTodoWriteEnabled(
  raw: string | undefined = process.env.CINDY_PI_TODO_WRITE,
): boolean {
  const value = raw?.trim().toLowerCase();
  return value !== '0' && value !== 'off';
}

export const CINDY_PLAN_EXTENSION_SOURCE = `
const TOOL_NAME = '${CINDY_TODO_WRITE_TOOL_NAME}';
const STATUSES = ['pending', 'in_progress', 'completed'];
const CALL_STATUS = '${CINDY_PI_TODO_WRITE_CALL_STATUS}';

function invalid(message) {
  throw new Error('TodoWrite: ' + message);
}

function normalizeTodos(raw) {
  if (!Array.isArray(raw)) invalid('todos must be an array');
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid('todos[' + index + '] must be an object');
    }
    if (typeof item.content !== 'string' || item.content.trim().length === 0) {
      invalid('todos[' + index + '].content must be a non-empty string');
    }
    if (!STATUSES.includes(item.status)) {
      invalid('todos[' + index + '].status must be one of ' + STATUSES.join(', '));
    }
    const todo = { content: item.content.trim(), status: item.status };
    if (typeof item.activeForm === 'string' && item.activeForm.trim().length > 0) {
      todo.activeForm = item.activeForm.trim();
    }
    return todo;
  });
}

function summarize(todos) {
  if (todos.length === 0) return 'Todo list cleared.';
  const count = (status) => todos.filter((todo) => todo.status === status).length;
  const parts = [todos.length + (todos.length === 1 ? ' item' : ' items')];
  if (count('in_progress') > 0) parts.push(count('in_progress') + ' in progress');
  if (count('pending') > 0) parts.push(count('pending') + ' pending');
  if (count('completed') > 0) parts.push(count('completed') + ' completed');
  return parts.join(' · ');
}

function registerTodoWrite(pi) {
  pi.registerTool({
    name: TOOL_NAME,
    label: TOOL_NAME,
    description:
      "Create or replace this task's todo list. Use it for multi-step work (about 3 or more steps) "
      + 'or when the user asks for a plan. Always send the complete list; an empty list clears it.',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              status: { type: 'string', enum: STATUSES },
              activeForm: { type: 'string' },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['todos'],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      try {
        const todos = normalizeTodos(params && params.todos);
        return { content: [{ type: 'text', text: summarize(todos) }], details: { cindyTodos: todos } };
      } catch (error) {
        return {
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          details: { cindyTodos: [] },
          isError: true,
        };
      }
    },
  });
  pi.on('tool_execution_start', (event, ctx) => {
    if (event.toolName !== TOOL_NAME || event.parentToolCallId || typeof event.toolCallId !== 'string') return;
    if (typeof ctx?.ui?.setStatus !== 'function') return;
    ctx.ui.setStatus(CALL_STATUS, event.toolCallId);
  });
}

function hasTodoWriteTool(pi) {
  try {
    const tools = typeof pi.getAllTools === 'function' ? pi.getAllTools() : null;
    return Array.isArray(tools) && tools.some((tool) => tool && tool.name === TOOL_NAME);
  } catch {
    return false;
  }
}

export default async function cindyPlan(pi) {
  const registerWhenFree = () => {
    if (!hasTodoWriteTool(pi)) registerTodoWrite(pi);
  };
  if (typeof pi.on === 'function' && typeof pi.getAllTools === 'function') {
    pi.on('session_start', registerWhenFree);
    return;
  }
  registerWhenFree();
}
`;
