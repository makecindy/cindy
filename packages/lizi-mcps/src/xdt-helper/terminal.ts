import { z } from 'zod';
import type { LiziMcpSessionContext } from '../types.js';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { errorPayload, okPayload } from './_payload.js';

export interface TerminalToolCallbacks {
  supportsJobs?: boolean;
  call(context: LiziMcpSessionContext, method: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

const id = z.string().min(1).max(128);
const size = z.number().int().min(1).max(1000);
const shell = z.enum(['auto', 'zsh', 'bash', 'fish', 'sh', 'pwsh', 'powershell', 'cmd', 'gitbash', 'wsl']);

export function registerTerminalTools(registry: XdtHelperToolRegistry, callbacks: TerminalToolCallbacks,
  current: () => LiziMcpSessionContext): void {
  const describeJob = (result: Record<string, unknown>) => {
    const job = result.job as { id: string; logPath: string; tail?: string; exit: {
      code: number | null; signal: string | null; timedOut: boolean; outputCapped: boolean;
      spawnError?: string; hostKilled: boolean; treeUnconfirmed: boolean;
    } | null };
    const exit = job.exit;
    if (!exit) return okPayload({ ...result, note: '可以结束本轮，无需轮询。任务空闲时会合并回报未读取的作业结果。' });
    const release = exit.treeUnconfirmed ? '宿主仍在确认进程树释放，日志是当前快照。' : '';
    if (exit.spawnError) return errorPayload('SPAWN_FAILED', '程序启动失败。' + release, result);
    if (exit.timedOut) return errorPayload('COMMAND_TIMED_OUT', '后台作业超时，请先核实执行结果。' + release, result);
    if (exit.outputCapped || exit.code !== 0 || exit.hostKilled || exit.signal) {
      const reason = exit.outputCapped ? '输出超过宿主上限' : exit.hostKilled ? '宿主请求终止' :
        exit.signal ? '信号 ' + exit.signal : 'exit ' + exit.code;
      return errorPayload('COMMAND_FAILED', reason + '。' + release, result);
    }
    return okPayload({ ...result, note: '根进程已退出，结果已直接返回，不会再有完成回报。' + release });
  };

  function register(name: string, description: string, inputShape: z.ZodRawShape) {
    registry.register({ name, category: 'terminal', description, inputShape,
      handler: async (args, signal) => {
        const context = current();
        if (context.remoteHostId) return errorPayload('REMOTE_TERMINAL_UNSUPPORTED', '宿主终端仅可在本机使用。');
        const job = name === 'terminal_start' && args.mode === 'job';
        if (job && (!callbacks.supportsJobs || !context.sessionId || context.hostCaller)) {
          return errorPayload('CAPABILITY_NOT_AVAILABLE', '后台命令仅可在支持作业回报的本机任务里启动。');
        }
        if (job && (!args.program || args.shell || args.cols || args.rows)) {
          return errorPayload('INVALID_ARGS', '后台作业需要 program，不能同时指定交互终端参数。');
        }
        if (!job && args.timeoutMs !== undefined) return errorPayload('INVALID_ARGS', 'timeoutMs 仅用于后台作业。');
        try {
          const result = await callbacks.call(context, name, args, signal);
          return job ? describeJob(result) : okPayload(result);
        } catch (error) {
          const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.message) ? error.message : 'TERMINAL_OPERATION_FAILED';
          const capacity = code === 'TERMINAL_JOB_LIMIT' && error instanceof Error &&
            'current' in error && typeof error.current === 'number' && 'limit' in error && typeof error.limit === 'number'
            ? { current: error.current, limit: error.limit } : {};
          return errorPayload(code, '终端操作未完成；请核对进程状态、执行位置与当前授权。', capacity);
        }
      },
    });
  }
  const jobOptions: z.ZodRawShape = callbacks.supportsJobs ? {
    mode: z.literal('job').optional().describe('非交互后台作业，必须提供 program。省略 mode 使用原有交互终端。'),
    timeoutMs: z.number().int().min(1000).max(86_400_000).optional().describe('后台作业执行时限（毫秒），默认 24 小时。'),
  } : {};
  const jobHint = callbacks.supportsJobs
    ? '后台执行构建、测试或门禁请用 mode="job"。后台命令由宿主管理，3 秒内退出直接返回结果，否则返回后台作业 id，继续在后台运行。任务空闲时合并回报未读取的结果，无需轮询。'
    : '';
  register('terminal_start', jobHint + '在运行工具的本机启动宿主管理的交互终端或程序，返回作业 id；输出用 terminal_read。程序的 command 与 args 直接传给进程，不做 shell 拼接。省略 program 为交互 shell；命令字符串请显式指定 shell 程序及其 -c 参数。作业不随本次读取结束，断开后可按 id 续读。本工具不在 SSH 工作区对应的本机代跑远程命令。', {
    ...jobOptions,
    cwd: z.string().min(1).max(4096).optional(), cols: size.optional(), rows: size.optional(), shell: shell.optional(),
    program: z.object({ command: z.string().min(1).max(4096), args: z.array(z.string().max(16384)).max(256) }).strict().optional(),
  });
  register('terminal_list', '列出当前宿主调用方创建的终端和后台作业，包括退出状态。仅执行电脑本机；读取不会停止进程。', {});
  register('terminal_read', '从指定作业续读有界输出。首次省略 cursor/generation，以后传返回值；游标不消费输出，可由重连客户端独立续读。resetRequired 表示代次改变或旧输出已被缓冲淘汰，hasMore 为 true 时继续读取。仅执行电脑本机。', {
    id, cursor: z.number().int().nonnegative().safe().optional(), generation: z.string().min(1).max(128).optional(),
  });
  register('terminal_write', '向当前调用方的运行中终端写入文本和控制字符；换行需显式带入 data。输入可能执行命令，遵循原任务权限或插件的逐次宿主确认。', { id, data: z.string().min(1).max(65536) });
  register('terminal_resize', '调整当前调用方终端的列数和行数。仅执行电脑本机。', { id, cols: size, rows: size });
  register('terminal_stop', '停止当前调用方的指定终端或后台作业，保留已收到的输出与退出状态供续读。只作用于该作业。', { id });
  register('terminal_forget', '移除当前调用方已退出作业的宿主记录和缓冲输出；运行中作业须先停止并收到退出状态。', { id });
}
