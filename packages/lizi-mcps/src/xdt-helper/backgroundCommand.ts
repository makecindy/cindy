/**
 * xdt-helper/backgroundCommand.ts —— run_command_background tool
 *
 * 把一条长耗时 shell 命令交给宿主后台运行。受理后有约 3 秒宽限窗:窗口内就退出的
 * 命令(写错/秒败/短命令)退出码与日志尾部直接作为本调用结果返回(不再发完成报告,
 * 秒败不占轮次);仍在运行的立即返回 run_id/log_path,命令结束时宿主把
 * 「后台命令完成」报告(退出码 + 日志尾部 + 日志路径)注入本任务,空闲即派发、
 * 正忙则排队。这是「跑测试/门禁不干等」的回调化通道:启动后可以结束回合或做
 * 别的事,不要 sleep 轮询。
 *
 * 命令在**本机**、以当前任务工作目录为 cwd 运行;远程(SSH)会话直接拒绝。
 * 每次调用都走会话权限档确认(prompt-each-time,见 mcp-tool-approval-policy)。
 */

import { z } from "zod";

import type { LiziMcpSessionContext } from "../types.js";
import type { XdtHelperToolRegistry } from "../lizi_xdtHelperToolRegistry.js";
import { errorPayload, okPayload } from "./_payload.js";

export interface BackgroundCommandStartRequest {
  sessionId: string;
  /** 调用时的会话实例;宿主用它拒绝过期实例的启动请求。 */
  sessionInstanceId?: string;
  command: string;
  /** 解释命令的 shell;缺省 bash。与桌面侧 BackgroundCommandShell 字面量对齐。 */
  shell?: "bash" | "powershell";
  cwd: string;
  timeoutMs?: number;
}

/** get_background_commands 的单条状态：运行中、或已退出且回注未收尾的条目。 */
export interface BackgroundCommandStatusEntry {
  runId: string;
  sessionId: string;
  /** 命令前 120 字 + 省略号；完整命令看任务消息与日志。 */
  commandPreview: string;
  startedAt: number;
  logPath: string;
  /** true=仍在运行；false=已退出、治理收尾中。 */
  active: boolean;
}

/** 已退出但完成回注尚未被任务队列受理（或投递失败/被丢弃）的条目。 */
export interface BackgroundCommandPendingReport {
  runId: string;
  sessionId: string;
  textPreview: string;
  attempts: number;
  /** retrying=退避重试中；failed=投递异常已放弃；discarded=服务作废丢弃。 */
  state: 'retrying' | 'failed' | 'discarded';
  /** 进入当前状态的时刻（Date.now()）。 */
  sinceMs: number;
}

export interface BackgroundCommandStatusSnapshot {
  entries: BackgroundCommandStatusEntry[];
  pendingReports: BackgroundCommandPendingReport[];
}

export interface BackgroundCommandToolDeps {
  getSessionContext: () => LiziMcpSessionContext | undefined;
  /** 宿主侧服务入口(maker-host/background-commands);缺失 = HOST_NOT_READY。 */
  start: (
    request: BackgroundCommandStartRequest,
  ) => Promise<
    | {
        ok: true;
        runId: string;
        logPath: string;
        pid: number | undefined;
        /** 命令在受理宽限窗内退出:结果随本调用同步返回,不再发完成报告。 */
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
  /**
   * 宿主侧状态快照（maker-host/background-commands 的 getStatusSnapshot）。
   * 缺失时不注册 get_background_commands 工具。
   */
  status?: () => Promise<BackgroundCommandStatusSnapshot>;
}

const DESCRIPTION =
  "把一条长耗时 shell 命令交给宿主在本机后台运行;受理后有约 3 秒宽限窗,窗口内就退出的命令(写错/秒败/短命令)退出码与日志尾部直接作为本调用结果返回,秒败不占额外轮次;" +
  "仍在运行的立即返回 run_id 与 log_path,本回合可以结束或继续做别的;命令结束时宿主会自动向本任务发来一条「后台命令完成」消息(退出码 + 日志尾部 + 完整日志路径),无需轮询等待。" +
  "适用:预计超过一两分钟的测试、构建、门禁、`gh run watch --exit-status` 等;短命令仍用普通 bash。" +
  "注意:命令以当前任务工作目录为 cwd 在本机执行(远程/SSH 会话不可用),由 shell 参数点名的解释器执行——bash(Git Bash -lc,默认)或 powershell(pwsh 优先、Windows PowerShell 兜底),与前台 bash/powershell 工具同一份菜单:用什么语法写就报什么,不需要为后台改写口径;日志文件保留 14 天、单条输出上限 5MB(超过即终止命令树,完成报告会标记超限并附终止前的日志尾部——预估输出很大的命令请自行分步或重定向);应用重启会丢失完成回报,但日志文件保留;并发上限 8 条,命令自行脱离的后代(`&`/`start /b`)同样计入名额。" +
  "不要让命令自行后台化:请让命令自身持续运行,宿主会在 24h 硬顶到点时连同子进程树一起结束它。POSIX 上同进程组的后代随硬顶一并清理;Windows 上 shell 退出后宿主不再按 PID 查杀后代(防 PID 复用误杀),这类自行脱离的后代不受硬顶治理。" +
  "启动成功后不要 sleep 或反复查看;完成报告在本回合边界之后才投递(会话正忙时排队,回合结束后派发),依赖本结果的步骤在受理成功后即可结束回合,不依赖的可以继续做别的。" +
  "长时间没等到「后台命令完成」时,调 get_background_commands 一次性核对状态(仍在跑/报告滞留队列),不要轮询;" +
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
        // 受理宽限窗内就退出:工具结果即报告,不再回注。失败带日志尾部,模型当回合
        // 就能看到原因并改写重挂,不用等下一轮唤醒。
        const { code, signal, timedOut, outputCapped, spawnError, tail } = result.completed;
        const tailText = tail.trim() ? `\n日志尾部:\n---\n${tail.trim()}\n---\n` : '';
        const logLine = `\n完整日志: ${result.logPath}`;
        if (spawnError) {
          return errorPayload("SPAWN_FAILED", `命令启动失败:${spawnError}${tailText}${logLine}`);
        }
        if (timedOut) {
          return errorPayload(
            "COMMAND_TIMED_OUT",
            `命令超过时限被强制终止(结果未知;若有副作用请先核实)${tailText}${logLine}`,
          );
        }
        if (code !== 0) {
          const status = outputCapped
            ? '输出超过宿主上限(5MB),命令树已被强制终止'
            : code !== null
              ? `exit ${code}`
              : `被信号终止(${signal ?? 'unknown'})`;
          return errorPayload("COMMAND_FAILED", `命令已结束(${status}),成败看输出${tailText}${logLine}`);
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

  const readStatus = deps.status;
  if (!readStatus) return;
  const STATUS_DESCRIPTION =
    "查询本机后台命令的实时状态,不启动新命令。entries:仍在运行或退出后治理收尾中的条目(run_id/命令摘要/开始时间/日志路径/是否仍在运行);" +
    "pendingReports:已退出但完成回注尚未被任务队列受理的条目(attempts=重试次数;retrying=退避重试中,failed=投递异常已放弃,discarded=账号边界丢弃)。" +
    "适用:回合被任何消息唤醒后核对后台任务的一次性检查——长时间未收到「后台命令完成」时,用它确认命令是还在跑、还是报告滞留在队列;" +
    "不要用它做轮询等待,运行中的条目完成时会自动回注。";
  registry.register({
    name: "get_background_commands",
    category: "control",
    description: STATUS_DESCRIPTION,
    inputShape: {},
    handler: async () => {
      const snapshot = await readStatus();
      return okPayload({
        entries: snapshot.entries.map((entry) => ({
          run_id: entry.runId,
          session_id: entry.sessionId,
          command_preview: entry.commandPreview,
          started_at: entry.startedAt,
          log_path: entry.logPath,
          active: entry.active,
        })),
        pending_reports: snapshot.pendingReports.map((report) => ({
          run_id: report.runId,
          session_id: report.sessionId,
          text_preview: report.textPreview,
          attempts: report.attempts,
          state: report.state,
          since_ms: report.sinceMs,
        })),
      });
    },
  });
}
