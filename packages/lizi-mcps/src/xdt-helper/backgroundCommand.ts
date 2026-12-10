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
          spawnError?: string;
          tail: string;
        };
      }
    | { ok: false; errorCode: string; message: string }
  >;
}

const DESCRIPTION =
  "把一条长耗时 shell 命令交给宿主在本机后台运行;受理后有约 3 秒宽限窗,窗口内就退出的命令(写错/秒败/短命令)退出码与日志尾部直接作为本调用结果返回,秒败不占额外轮次;" +
  "仍在运行的立即返回 run_id 与 log_path,本回合可以结束或继续做别的;命令结束时宿主会自动向本任务发来一条「后台命令完成」消息(退出码 + 日志尾部 + 完整日志路径),无需轮询等待。" +
  "适用:预计超过一两分钟的测试、构建、门禁、`gh run watch --exit-status` 等;短命令仍用普通 bash。" +
  "注意:命令以当前任务工作目录为 cwd 在本机执行(远程/SSH 会话不可用),由 shell 参数点名的解释器执行——bash(Git Bash -lc,默认)或 powershell(pwsh 优先、Windows PowerShell 兜底),与前台 bash/powershell 工具同一份菜单:用什么语法写就报什么,不需要为后台改写口径;日志文件保留 14 天、单条输出上限 5MB(超过即终止命令树,完成报告会标记超限并附终止前的日志尾部——预估输出很大的命令请自行分步或重定向);应用重启会丢失完成回报,但日志文件保留;并发上限 8 条;POSIX 上同进程组的后代在进程组释放前同样计入名额,自行脱离进程组的后代与 Windows 上 shell 退出后的后代不计入。" +
  "不要让命令自行后台化:请让命令自身持续运行,宿主会在 24h 硬顶到点时连同子进程树一起结束它。POSIX 上同进程组的后代随硬顶一并清理;Windows 上 shell 退出后宿主不再按 PID 查杀后代(防 PID 复用误杀),这类自行脱离的后代不受硬顶治理。" +
  "启动成功后不要 sleep 或反复查看;完成报告在本回合边界之后才投递(会话正忙时排队,回合结束后派发),依赖本结果的步骤在受理成功后即可结束回合,不依赖的可以继续做别的。" +
  "分工:若本任务已启用 /pr 后台跟进(PR 心跳门),CI、bot review、维护者动作等外部事件的等待不要再起本工具,直接结束回合交由门唤醒(含 PR 状态变化即触发);本工具留给本地长命令(测试/构建/门禁)和未启用跟进时的等待。";

export function registerBackgroundCommandTool(
  registry: XdtHelperToolRegistry,
  deps: BackgroundCommandToolDeps,
): void {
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
        const { code, signal, timedOut, outputCapped, spawnError, tail } = result.completed;
        const tailText = tail.trim() ? `\n日志尾部:\n---\n${tail.trim()}\n---\n` : '';
        const logLine = `\n完整日志: ${result.logPath}`;
        if (spawnError) {
          return errorPayload("SPAWN_FAILED", `命令启动失败:${spawnError}${tailText}${logLine}`);
        }
        const status = code !== null ? `exit ${code}` : `被信号终止(${signal ?? 'unknown'})`;
        if (timedOut) {
          return errorPayload(
            "COMMAND_TIMED_OUT",
            `命令超过时限(${status});进程树终止未由此结果确认,若有副作用请先核实${tailText}${logLine}`,
          );
        }
        if (outputCapped || code !== 0) {
          const cap = outputCapped ? '输出超过宿主上限(5MB),进程树终止未由此结果确认;' : '';
          return errorPayload("COMMAND_FAILED", `命令已结束(${cap}${status}),成败看输出${tailText}${logLine}`);
        }
        return okPayload({
          run_id: result.runId,
          log_path: result.logPath,
          pid: result.pid ?? null,
          ...(tail.trim() ? { log_tail: tail } : {}),
          note: "命令在受理窗口内已结束(exit 0),成败看输出;不会再有「后台命令完成」回报。",
        });
      }
      return okPayload({
        run_id: result.runId,
        log_path: result.logPath,
        pid: result.pid ?? null,
        note: "命令已在后台运行。本任务会在它结束时自动收到退出码与日志尾部;应用若在期间重启,回报会丢失但日志保留。结束回合即可,不要轮询。",
      });
    },
  });
}
