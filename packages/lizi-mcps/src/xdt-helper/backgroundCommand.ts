import { z } from "zod";

import type { LiziMcpSessionContext } from "../types.js";
import type { XdtHelperToolRegistry } from "../lizi_xdtHelperToolRegistry.js";
import { errorPayload, okPayload } from "./_payload.js";

export interface BackgroundCommandStartRequest {
  sessionId: string;
  sessionInstanceId?: string;
  command: string;
  shell?: "bash" | "powershell";
  cwd: string;
  timeoutMs?: number;
}

export interface BackgroundCommandToolDeps {
  getSessionContext: () => LiziMcpSessionContext | undefined;
  start: (
    request: BackgroundCommandStartRequest,
  ) => Promise<
    | {
        ok: true;
        runId: string;
        logPath: string;
        pid: number | undefined;
        completed?: {
          code: number | null;
          signal: string | null;
          timedOut: boolean;
          outputCapped: boolean;
          treeUnconfirmed?: boolean;
          hostKilled?: boolean;
          spawnError?: string;
          tail: string;
        };
      }
    | { ok: false; errorCode: string; message: string }
  >;
  wait?: (request: { sessionId: string; sessionInstanceId?: string; executorId: string; waitId?: string }) => Promise<
    | { ok: true; waitId: string; state: 'waiting' | 'completed' | 'removed'; outcome?: string; result?: string }
    | { ok: false; errorCode: string; message: string }
  >;
}

const DESCRIPTION =
  "把一条长耗时 shell 命令交给宿主在本机后台运行;受理后有约 3 秒宽限窗,窗口内就退出的命令(写错/秒败/短命令)退出码与日志尾部直接作为本调用结果返回,秒败不占额外轮次;" +
  "仍在运行的立即返回 run_id 与 log_path,本回合可以结束或继续做别的;命令结束时宿主会自动向本任务发来一条「后台命令完成」消息(退出码 + 日志尾部 + 完整日志路径),无需轮询等待。" +
  "适用:预计超过一两分钟的测试、构建、门禁、`gh run watch --exit-status` 等;短命令仍用普通 bash。" +
  "注意:命令以当前任务工作目录为 cwd 在本机执行(远程/SSH 会话不可用),由 shell 参数点名的解释器执行——bash(Git Bash -lc,默认)或 powershell(pwsh 优先、Windows PowerShell 兜底),与前台 bash/powershell 工具同一份菜单:用什么语法写就报什么,不需要为后台改写口径;日志文件保留 14 天、单条输出上限 5MB(超过即终止命令树,完成报告会标记超限并附终止前的日志尾部——预估输出很大的命令请自行分步或重定向);应用重启不会恢复命令,资源释放未确认时会记录在后续报告中,日志文件保留;并发上限 8 条;Windows Job 或 POSIX 进程组中的后代在作用域释放前同样计入名额(POSIX 自行脱离进程组的后代除外)。" +
  "不要让命令自行后台化:请让命令自身持续运行,宿主会在 24h 硬顶到点时连同子进程树一起结束它。Windows Job 中的后代和 POSIX 同进程组的后代随硬顶一并清理。完成报告在作用域释放后发送；终止确认超时则先发送结果和释放未确认状态，宿主继续管理剩余进程。" +
  "启动成功后不要 sleep 或反复查看;完成报告在本回合边界之后才投递(会话正忙时排队,回合结束后派发),依赖本结果的步骤在受理成功后即可结束回合,不依赖的可以继续做别的。" +
  "分工:若本任务已启用 /pr 后台跟进(PR 心跳门),CI、bot review、维护者动作等外部事件的等待不要再起本工具,直接结束回合交由门唤醒(含 PR 状态变化即触发);本工具留给本地长命令(测试/构建/门禁)和未启用跟进时的等待。";

export function registerBackgroundCommandTool(
  registry: XdtHelperToolRegistry,
  deps: BackgroundCommandToolDeps,
): void {
  if (deps.wait) registry.register({
    name: 'wait_for_execution',
    category: 'control',
    description: '声明等待本任务的后台命令结束。登记后自然结束本轮；宿主会在命令完成时交付报告。用户消息和其他订阅仍可独立到达。',
    inputShape: {
      executor_id: z.string().min(1).max(128).describe('run_command_background 返回的 run_id'),
      wait_id: z.string().min(1).max(128).optional().describe('可选的本次等待幂等标识'),
    },
    handler: async args => {
      const context = deps.getSessionContext();
      if (!context?.sessionId || context.remoteHostId || context.hostCaller?.kind === 'plugin') {
        return errorPayload('UNSUPPORTED_CAPABILITY', '等待需要绑定本机任务。');
      }
      const response = await deps.wait!({ sessionId: context.sessionId, executorId: args.executor_id,
        ...(context.sessionInstanceId ? { sessionInstanceId: context.sessionInstanceId } : {}),
        ...(args.wait_id ? { waitId: args.wait_id } : {}) });
      if (!response.ok) return errorPayload(response.errorCode, response.message);
      return okPayload({ wait_id: response.waitId, state: response.state,
        ...(response.outcome ? { outcome: response.outcome } : {}),
        ...(response.result !== undefined ? { result: response.result } : {}),
        note: response.state === 'waiting' ? '等待已登记；请自然结束本轮，完成报告会恢复任务。' : '该等待已有结果。' });
    },
  });
  registry.register({
    name: "run_command_background",
    category: "control",
    description: DESCRIPTION,
    inputShape: {
      command: z
        .string()
        .min(1)
        .describe(
          "要后台运行的 shell 命令(整条命令行,stdout/stderr 会写入日志文件)",
        ),
      shell: z
        .enum(["bash", "powershell"])
        .optional()
        .describe(
          "解释 command 的 shell:bash(Git Bash -lc,默认)或 powershell(pwsh 优先、Windows PowerShell 兜底)。与前台 bash/powershell 工具同一份菜单——用什么语法写就报什么。",
        ),
      timeout_seconds: z
        .number()
        .int()
        .min(1)
        .max(86400)
        .optional()
        .describe("时限(秒),超时强制终止并汇报;缺省 86400(24 小时硬顶)"),
    },
    handler: async (args) => {
      const context = deps.getSessionContext();
      if (!context?.sessionId) {
        if (context?.hostCaller?.kind === "plugin") {
          return errorPayload(
            "UNSUPPORTED_CAPABILITY",
            "后台命令的完成回报要投递到发起任务;插件调用没有绑定任务,无处投递。",
          );
        }
        return errorPayload(
          "NO_SESSION_CONTEXT",
          "当前调用没有绑定的 Cindy 任务,无法投递完成回报。",
        );
      }
      if (context.remoteHostId) {
        return errorPayload(
          "REMOTE_SESSION_NOT_SUPPORTED",
          "远程(SSH)会话的工作目录在远端机器上;本命令只能在本机运行,请在远端 shell 里执行。",
        );
      }
      const result = await deps.start({
        sessionId: context.sessionId,
        ...(context.sessionInstanceId
          ? { sessionInstanceId: context.sessionInstanceId }
          : {}),
        command: args.command,
        ...(args.shell ? { shell: args.shell } : {}),
        cwd: context.workingDir,
        ...(args.timeout_seconds
          ? { timeoutMs: args.timeout_seconds * 1000 }
          : {}),
      });
      if (!result.ok)
        return errorPayload(
          result.errorCode,
          `后台命令启动失败:${result.message}`,
        );
      if (result.completed) {
        const { code, signal, timedOut, outputCapped, spawnError, tail, treeUnconfirmed, hostKilled } = result.completed;
        const tailText = tail.trim() ? `\n日志尾部:\n---\n${tail.trim()}\n---\n` : '';
        const logLine = `\n${treeUnconfirmed ? '当前日志' : '完整日志'}: ${result.logPath}`;
        const details = {
          run_id: result.runId,
          log_path: result.logPath,
          exit_code: code,
          signal,
          tree_unconfirmed: treeUnconfirmed ?? null,
        };
        const releaseStatus = treeUnconfirmed === false ? '受管理的进程作用域已释放' : '进程树终止未确认';
        if (spawnError) {
          return errorPayload("SPAWN_FAILED", `命令启动失败:${spawnError}${tailText}${logLine}`, details);
        }
        const status = code !== null ? `exit ${code}` : signal ? `被信号终止(${signal})` : '退出结果未知';
        if (timedOut) {
          return errorPayload(
            "COMMAND_TIMED_OUT",
            `命令超过时限(${status});${releaseStatus},若有副作用请先核实${tailText}${logLine}`,
            details,
          );
        }
        if (outputCapped || code !== 0 || treeUnconfirmed || hostKilled) {
          const reason = outputCapped ? '输出超过宿主上限(5MB);' : hostKilled ? '宿主请求终止;' : '';
          return errorPayload("COMMAND_FAILED", `命令终态(${reason}${status});${releaseStatus},成败看输出${tailText}${logLine}`, details);
        }
        return okPayload({
          ...details,
          pid: result.pid ?? null,
          ...(tail.trim() ? { log_tail: tail } : {}),
          note: "命令在受理窗口内已结束(exit 0),成败看输出;不会再有「后台命令完成」回报。",
        });
      }
      return okPayload({
        run_id: result.runId,
        log_path: result.logPath,
        pid: result.pid ?? null,
        note: "命令已在后台运行。本任务会在它结束时自动收到退出码与日志尾部;应用若在期间重启,命令不会恢复,下次启动会补交终态或观察中断报告。结束回合即可,不要轮询。",
      });
    },
  });
}
