import { z } from "zod";
import type { XdtHelperToolRegistry } from "../lizi_xdtHelperToolRegistry.js";
import type { LiziMcpSessionContext } from "../types.js";
import { errorPayload, okPayload } from "./_payload.js";

export interface GithubToolCallbacks {
  call(
    callerSessionId: string | undefined,
    method: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}
const pr = z.union([
  z.object({ url: z.string().url().max(2048) }).strict(),
  z
    .object({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      number: z.number().int().positive().safe(),
    })
    .strict(),
]);
const device = z
  .string()
  .min(1)
  .max(512)
  .optional()
  .describe("省略为本机；跨电脑传同账号已连接设备 ID。");
const freshness = z.enum(["cached_or_refresh", "refresh"]).optional();
const after = z.string().min(1).max(2048).optional();
const limit = z.number().int().min(1).max(100).optional();

export function registerGithubTools(
  registry: XdtHelperToolRegistry,
  deps: GithubToolCallbacks,
  current: () => LiziMcpSessionContext,
): void {
  const call = async (method: string, args: Record<string, unknown>) => {
    const { sessionId, hostCaller } = current();
    if (hostCaller?.kind === "plugin") {
      if (method === "manage_session_prs" && !args.session_id)
        return errorPayload("SESSION_REQUIRED", "插件必须明确指定目标任务的 session_id。");
    } else if (!sessionId)
      return errorPayload("SESSION_REQUIRED", "需要宿主绑定的当前任务。");
    try {
      const result = await deps.call(sessionId, method, args);
      return result.ok === false
        ? errorPayload(
            String(result.errorCode ?? "GITHUB_READ_FAILED"),
            result.errorCode === "GITHUB_READ_UNSUPPORTED"
              ? "目标电脑不支持此 GitHub 操作，请更新目标电脑。"
              : "查询未完成；请根据错误码重新同步或检查 GitHub 登录。",
            result,
          )
        : okPayload(result);
    } catch (error) {
      const code =
        error instanceof Error && /^[A-Z_0-9-]+$/i.test(error.message)
          ? error.message
          : "GITHUB_OPERATION_FAILED";
      return errorPayload(
        code,
        "操作未完成；请检查参数、目标电脑与 GitHub 登录后重试。",
      );
    }
  };
  registry.register({
    name: "get_pr_status",
    category: "github",
    description:
      "读取明确 PR 的状态、当前提交 CI、评审汇总、采集时间与版本。本机或跨电脑，与界面共用缓存。查询不会关联任务或启动跟进；CI 通过不等于可合并。",
    inputShape: { pr, device, freshness },
    handler: (args) => call("get_pr_status", args),
  });
  registry.register({
    name: "get_pr_changes",
    category: "github",
    description:
      "读取观察到的 PR/提交/CI/评审/评论/线程变化。首次不传 after 建立基线，当前待办另读详情；后续传 next_cursor。读取不确认投递，成功处理后自行保存游标。RESYNC_REQUIRED 时重同步并沿已有回执去重。无周期监听副作用。",
    inputShape: { pr, device, after, limit, freshness },
    handler: (args) => call("get_pr_changes", args),
  });
  registry.register({
    name: "get_pr_details",
    category: "github",
    description:
      "按需获取检查、评审线程（含评论）、普通评论、reviews 或目标分支规则。保留原始事实与链接，按 next_cursor 分页；partial 不代表完整。",
    inputShape: {
      pr,
      device,
      kind: z.enum(["checks", "threads", "comments", "reviews", "rules"]),
      item: z.string().min(1).max(512).optional(),
      after,
      limit,
      freshness,
    },
    handler: (args) => call("get_pr_details", args),
  });
  registry.register({
    name: "find_pr_sessions",
    category: "github",
    description:
      "按明确的 GitHub PR 查找目标电脑上仍有关联的可见 Cindy 任务。返回任务标题、状态与可打开的任务链接，可返回零个或多个任务。省略 device 时查本机。若有 next_cursor，传入 after 继续读取。此操作只读任务库，无需 GitHub 登录，不会新增关联或启动跟进。",
    inputShape: { pr, device, after, limit },
    handler: (args) => call("find_pr_sessions", args),
  });
  registry.register({
    name: "manage_session_prs",
    category: "github",
    description:
      "明确管理任务的 PR 关联（本机/跨电脑）。插件必须传 session_id；Agent 省略时为当前任务。list 含历史引用与已移除记录；attach 不恢复已移除关系，restore 才恢复。reorder 传同一固定分组内全部 PR。用户或助手消息提到完整 PR 链接时会自动关联；需要主动关联时用 attach。查询工具本身不建立关联。此工具不创建自动跟进。",
    inputShape: {
      session_id: z.string().min(1).max(512).optional(),
      device,
      action: z.enum([
        "list",
        "attach",
        "detach",
        "restore",
        "pin",
        "unpin",
        "reorder",
      ]),
      pr: pr.describe("attach / detach / restore / pin / unpin 使用单条 PR；不支持批量 attach。").optional(),
      prs: z.array(pr).min(1).max(2000).describe("仅用于 reorder，传同一固定分组内全部 PR。").optional(),
      after,
      limit,
    },
    handler: (args) => call("manage_session_prs", args),
  });
}
