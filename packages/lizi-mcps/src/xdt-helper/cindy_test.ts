import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

export type CindyTestCallback = (
  context: LiziMcpSessionContext, payload: unknown, signal?: AbortSignal,
) => Promise<unknown>;

const id = z.string().trim().min(1).max(36);
const hints = new Map([
  ['MODELS_REQUIRED', '请先在 CindyTest 中选择支持看图的执行模型。'],
  ['WINDOW_NOT_FOUND', '未找到目标窗口，请确认窗口已打开并核对标题。'],
  ['WINDOW_AMBIGUOUS', '有多个同名窗口，请保留一个目标窗口后重试。'],
  ['BUSY', '已有测试正在运行，请等待它结束。'],
  ['CASE_NOT_FOUND', '用例不存在，请重新查询测试用例。'],
  ['INVALID_CASE', '测试用例配置无效，请核对目标和操作上限。'],
  ['GAMEPAD_FOREGROUND_REQUIRED', '虚拟手柄需要 Windows 前台输入。获得用户许可并确认目标窗口在前台后，本次运行传 foreground: true。'],
  ['GAMEPAD_TERRA_REQUIRED', '虚拟手柄需要在线的共享 Terra。请检查执行模型所在的分享是否提供 Terra。'],
]);
const device = z.enum(['window', 'android', 'vm']);
const condition = z.string().trim().min(1).max(800);
const input = z.object({
  target: z.enum(['window', 'android', 'vm', 'site', 'game', 'web', 'bug']),
  goal: z.string().trim().min(1).max(1500),
  count: z.number().int().min(1).max(100),
  rules: z.object({
    actWhen: condition.describe('允许操作的画面条件和操作范围'),
    stopWhen: condition.describe('遇到哪些异常或风险时立即停止'),
    passWhen: condition.describe('哪些可见证据表明测试通过'),
  }).strict().optional(),
  windowTitle: z.string().trim().min(1).max(512).optional(),
  control: z.literal('gamepad').optional().describe('仅用于 Windows 游戏窗口的虚拟手柄移动。须填完整 rules，运行时需要明确启用前台及同一分享的 Terra。'),
  tracking: z.literal(true).optional().describe('仅配合 gamepad 走向画面中可见的目标。Terra 负责定位，本地视觉连续跟踪并控制移动。在 goal 中描述目标和停下的位置。仅适合前方可直接接近的静态地标，不支持绕障。count 限制本地摇杆更新次数，短距离接近可设为 100。'),
  url: z.string().url().max(4096).optional(),
  id: z.string().trim().min(1).max(512).optional(),
}).strict();

export function registerCindyTestTools(
  registry: XdtHelperToolRegistry,
  context: () => LiziMcpSessionContext,
  call: CindyTestCallback,
) {
  async function invoke(payload: unknown, signal?: AbortSignal) {
    const ctx = context();
    if (!ctx.sessionId || !ctx.sessionInstanceId || ctx.remoteHostId || ctx.hostCaller)
      return errorPayload('PERMISSION_DENIED', '仅本机当前账号的对话可使用测试用例。');
    try {
      signal?.throwIfAborted();
      const result = await call(ctx, payload, signal);
      return okPayload({ result });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const hint = hints.get(code);
      if (!signal?.aborted && hint) return errorPayload(code, hint);
      return errorPayload(signal?.aborted ? 'CANCELLED' : 'CINDY_TEST_FAILED', '操作未完成，请检查测试目标和任务权限。');
    }
  }
  registry.register({
    name: 'list_test_cases', category: 'cindy', description: '列出任务所在电脑的 CindyTest 测试用例和文件夹。修改、删除或运行前先核对用例 ID。',
    inputShape: {}, handler: (_, signal) => invoke({ op: 'library' }, signal),
  });
  registry.register({
    name: 'list_test_targets', category: 'cindy', description: '查找可供 CindyTest 使用的后台窗口、Android 设备或隔离虚拟机。仅选择用户指定的目标。',
    inputShape: { target: device }, handler: ({ target }, signal) => invoke({ op: 'targets', target }, signal),
  });
  registry.register({
    name: 'save_test_case', category: 'cindy',
    description: '创建或修改 CindyTest 黑盒测试用例。新增省略 id。修改前用 list_test_cases 查原配置，传已有用例 id 和完整配置，保留用户未要求修改的规则。folder 为文件夹名。input 包含 goal、操作上限 count 及 target。创建或更新规则时，在 input.rules 中写明允许操作的条件 actWhen、必须停止的条件 stopWhen 和可从画面验证的通过条件 passWhen，三项均需填写，每项最多 800 字。site 使用 url，window 使用 windowTitle，android 和 vm 使用 list_test_targets 返回的 id。game、web、bug 为内置示例。保存后不会立即运行。',
    inputShape: { id: id.optional(), name: z.string().trim().min(1).max(160), folder: z.string().trim().max(256), input },
    handler: async (args, signal) => {
      const { target, url, windowTitle, id: deviceId } = args.input;
      if (args.input.tracking && args.input.control !== 'gamepad')
        return errorPayload('INVALID_ARGS', '目标跟踪需要使用手柄控制。');
      if (args.input.control && (target !== 'window' || !args.input.rules))
        return errorPayload('INVALID_ARGS', '手柄测试需要选择窗口并填写操作、停止和通过条件。');
      if ((target === 'site') !== !!url || (target === 'window') !== !!windowTitle ||
          (['android', 'vm'].includes(target) !== !!deviceId))
        return errorPayload('INVALID_ARGS', '测试目标与网址、窗口标题或设备 ID 不匹配。');
      if (url) {
        const address = new URL(url);
        if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password)
          return errorPayload('INVALID_ARGS', '请使用不含凭据的 HTTP 或 HTTPS 网址。');
      }
      return invoke({ op: 'save', ...args }, signal);
    },
  });
  registry.register({
    name: 'delete_test_case', category: 'cindy', description: '仅在用户明确要求删除指定 CindyTest 用例时调用。使用 list_test_cases 返回的准确用例 ID。',
    inputShape: { id }, handler: ({ id }, signal) => invoke({ op: 'delete', id }, signal),
  });
  registry.register({
    name: 'run_test_case', category: 'cindy',
    description: '运行用户指定的已保存 CindyTest 测试用例，会读取目标画面并按配置执行操作。窗口默认后台操作。仅当用户明确允许 Windows 前台输入且目标窗口已在前台时才传 foreground。手柄用例只支持前台，本次会用执行模型同一分享的 Terra。请以返回的测试结果和报告判断是否通过。',
    inputShape: {
      id,
      foreground: z.literal(true).optional().describe('仅本轮使用 Windows 前台输入。目标窗口须已在前台，失焦即停，不抢焦点。'),
      executionOnly: z.literal(true).optional().describe('兼容旧版用例。现在所有测试都只使用执行模型。'),
    },
    handler: ({ id, foreground, executionOnly }, signal) => invoke({
      op: 'runCase', id,
      ...(foreground ? { foreground } : {}),
      ...(executionOnly ? { executionOnly } : {}),
    }, signal),
  });
}
