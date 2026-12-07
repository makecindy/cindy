/**
 * Cindy 的「边做边记」工具：TodoWrite。
 *
 * 注册进 Pi 的独立内部扩展，和 bridge / subagent 分开：
 * - 只做会话内状态，不碰文件、命令、网络，因此不需要权限确认；
 * - 无进程内状态，每次提交完整清单，历史/恢复后由消息记录重建；
 * - 回执只回一行统计加续单提醒，避免整份清单反复占用模型上下文；提醒行是轮内
 *   纪律的唯一载体（Pi 引擎没有 Claude 那样的 TodoWrite 使用间隔提醒钩子，
 *   跨轮的滞留清单由宿主侧计划对账接管）。
 *
 * 生成进 internal-extensions/cindy-plan.js，经 --extension 显式加载。
 */
export const CINDY_PLAN_EXTENSION_FILENAME = 'cindy-plan.js';

/** Cindy 共享渲染层按这个工具名识别计划卡；改名要同步改 renderer。 */
export const CINDY_TODO_WRITE_TOOL_NAME = 'TodoWrite';

/**
 * 应急关闭开关在宿主侧读取：远端的 spawnEnv 不继承本机 env，扩展内再读
 * process.env 对 SSH 会话无效。宿主决定是否加载扩展，本地与远端一致。
 */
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
}
`;
