export const CINDY_PLAN_EXTENSION_FILENAME = 'cindy-plan.js';

export const CINDY_TODO_WRITE_TOOL_NAME = 'TodoWrite';

export function isCindyTodoWriteEnabled(
  raw: string | undefined = process.env.CINDY_PI_TODO_WRITE,
): boolean {
  const value = raw?.trim().toLowerCase();
  return value !== '0' && value !== 'off';
}

export const CINDY_PLAN_EXTENSION_SOURCE = `
const TOOL_NAME = '${CINDY_TODO_WRITE_TOOL_NAME}';
const STATUSES = ['pending', 'in_progress', 'completed'];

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

const UPDATE_REMINDER =
  ' Call TodoWrite again whenever an item finishes or the plan changes;'
  + ' keep exactly one in_progress.';

const PLAN_PROMPT_MARKER = '# TodoWrite discipline';

const PLAN_DISCIPLINE_PROMPT =
  '\\n\\n' + PLAN_PROMPT_MARKER + '\\n'
  + 'TodoWrite holds the task plan for this session. While the list has pending or in_progress items:\\n'
  + '- Call TodoWrite again immediately after an item finishes or the plan changes, sending the complete updated list. Do not batch updates and do not wait for the task to finish.\\n'
  + '- Keep exactly one item in_progress while working; do not reopen completed items.\\n'
  + '- Build the list before starting multi-step work (about 3 or more steps); skip it for single-step tasks.';

function summarize(todos) {
  if (todos.length === 0) return 'Todo list cleared.';
  const count = (status) => todos.filter((todo) => todo.status === status).length;
  const parts = [todos.length + (todos.length === 1 ? ' item' : ' items')];
  if (count('in_progress') > 0) parts.push(count('in_progress') + ' in progress');
  if (count('pending') > 0) parts.push(count('pending') + ' pending');
  if (count('completed') > 0) parts.push(count('completed') + ' completed');
  // 全部完成时不带续单提醒:此时没有剩余工作,模型若照「保持一个 in_progress」
  // 执行会把已完成项重开,让已收口的计划在下一轮对账里重新变成未完成。
  return parts.join(' · ') + (count('pending') + count('in_progress') > 0 ? UPDATE_REMINDER : '');
}

export default async function cindyPlan(pi) {
  pi.registerTool({
    name: TOOL_NAME,
    label: TOOL_NAME,
    description:
      "Create or replace this task's todo list. Use it for multi-step work (about 3 or more steps) "
      + 'or when the user asks for a plan: write the full list first, keep exactly one item '
      + 'in_progress, and call it again as soon as an item finishes or the plan changes. '
      + 'Always send the complete list; an empty list clears it. Skip it for single-step tasks.',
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
      const todos = normalizeTodos(params && params.todos);
      return { content: [{ type: 'text', text: summarize(todos) }] };
    },
  });
  pi.on('before_agent_start', (event) => {
    const prompt = event && typeof event.systemPrompt === 'string' ? event.systemPrompt : '';
    if (prompt.indexOf(PLAN_PROMPT_MARKER) !== -1) return undefined;
    return { systemPrompt: prompt + PLAN_DISCIPLINE_PROMPT };
  });
}
`;
