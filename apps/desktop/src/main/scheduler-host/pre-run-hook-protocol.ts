/**
 * 定时任务前置检查脚本(Pre-run Hook)进程协议常量。
 *
 * 拆成零依赖叶模块供 `pre-run-hook.ts`、`pre-run-hook.desktop.ts` 与 `lifecycle.ts`
 * 共同引用，避免把子进程执行器或 Electron 接线副作用带入生命周期模块。
 */

/** 前置检查脚本「正常跳过本轮」的约定退出码（exit 0 放行，exit 2 跳过，其余 fail-closed）。 */
export const PRE_RUN_HOOK_SKIP_EXIT_CODE = 2;

/**
 * Desktop 侧 `utilityProcess.fork(..., { serviceName })` 使用的进程展示名。
 * Electron 会在 `app` 的 `child-process-gone` 事件里将其写入 `details.name`
 * （全平台一致，`details.serviceName` 固定为 `node.mojom.NodeService`）。
 */
export const PRE_RUN_HOOK_UTILITY_SERVICE_NAME = 'cindy-schedule-hook';
