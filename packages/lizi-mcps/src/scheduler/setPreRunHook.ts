import { z } from 'zod';

import { prTriggerPreRunHookWarning } from './_prSessionGuard.js';
import { withScheduler } from './_shared.js';
import type { SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

const CONTENT_PREVIEW_CAP = 4000;

export function registerScheduleSetPreRunHookTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
): void {
  const hookScript = deps.hookScript;
  const install = hookScript?.install?.bind(hookScript);
  if (!hookScript || !install) return;
  registry.register({
    name: 'schedule_set_pre_run_hook',
    category: 'scheduler',
    description:
      '创建/修改一条 schedule 的前置检查脚本(preRunHook)的**唯一通道**——不要自己写脚本文件再手填 preRunHook.command,本工具由宿主代码统一保证:脚本协议(exit 0 放行 / exit 2 跳过 / 其它异常 fail-closed 阻止本轮)、落盘路径规范(项目任务进 scripts/schedule-checks/,无目录任务进应用数据目录)、落盘后**立即自测**并返回完整结果。' +
      '仅支持 Node ESM（无需传 language 等语言字段）。' +
      '检查完整成功后(包括正常无事可做),在 exit 0/2 前向 stdout 单独输出一行 CINDY_PRECHECK_OK,仅恢复此前的检查告警,不恢复执行失败；限流退避或检查不完整时不得输出,exit 2 本身不代表恢复。' +
      '参数仅接受 scheduleId / script / description / workingDir / scheduleName / timeoutMs（均为可选，严格校验，不接受 name / language 等未声明字段）。' +
      '用法:(1) 传 scheduleId → 自动继承该任务的 workingDir / scheduleName / 现有脚本 / timeoutMs(修改流覆写同一文件),安装成功后直接挂载到任务;现有脚本在别的目录、无法原地覆写时不写文件也不改任务,返回 INVALID_PARAMS 并说明脚本位置,由你传 workingDir 指定后重调;不传 scheduleId 时只落盘返回 command(可选传 scheduleName 用于脚本命名、workingDir 指定目录),由你随后在 schedule_create 的 preRunHook 里带上。' +
      '挂到 GitHub PR 任务时，若 change 不是 any，定时轮次不运行检查脚本，需每轮运行请改 any。' +
      '(2) script 与 description 至少给一个:你有项目上下文时**优先自己写好 script**(仅支持 Node ESM,只用 node 内置模块,外部 CLI 用 child_process；意外失败必须非零退出以阻止本轮);只有需求很通用时才用 description 让宿主生成。' +
      '(3) 可选传 timeoutMs(正整数毫秒)控制自测超时,传 scheduleId 时同步更新任务的 preRunHook.timeoutMs,省略则自测默认 30000ms 且挂载沿用任务现有 timeoutMs。' +
      '(4) 返回的 test 字段是刚跑完的自测结果——决策不符合预期(比如该放行却 skip)就修了再来,不要把没自测通过的脚本留给任务。',
    inputShape: {
      scheduleId: z
        .string()
        .optional()
        .describe('目标任务 id。传了 → 自动继承任务的 workingDir/scheduleName/现有命令/timeoutMs,并在安装后直接挂载;不传 → 只落盘返回 command'),
      script: z
        .string()
        .optional()
        .describe('你写好的脚本内容(仅支持 Node ESM,无需传语言字段)。协议:exit 0 放行 / exit 2 跳过 / 其它异常阻止本轮;完整成功检查后在 exit 0/2 前向 stdout 单独输出 CINDY_PRECHECK_OK,限流退避或检查不完整时不得输出;只用 node 内置模块;外部 CLI 意外失败必须非零退出'),
      description: z
        .string()
        .optional()
        .describe('自然语言需求(如"仓库有新的未处理 PR 才运行"),由宿主 utility model 生成脚本。与 script 二选一,都给时 script 优先'),
      workingDir: z
        .string()
        .optional()
        .describe('落盘/执行目录(绝对路径)。传了 scheduleId 时自动继承,只在要换目录或本工具报告现有脚本在别的目录时才传:传该脚本所属项目目录 = 原地更新,传其他目录 = 在那里新建并改挂到新脚本'),
      scheduleName: z
        .string()
        .optional()
        .describe('任务名(用于脚本文件命名,字段名为 scheduleName 而非 name)。传了 scheduleId 时自动继承'),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('可选：前置检查超时毫秒（正整数）。透传给落盘后自测，传 scheduleId 时同步写入任务的 preRunHook.timeoutMs；省略时自测默认 30000ms，挂载沿用任务现有 timeoutMs（需清除超时用 schedule_update 传 preRunHook.timeoutMs: null）'),
    },
    handler: async (args) => {
      const {
        scheduleId,
        script,
        description,
        workingDir: argWorkingDir,
        scheduleName: argScheduleName,
        timeoutMs: argTimeoutMs,
      } = args as {
        scheduleId?: string;
        script?: string;
        description?: string;
        workingDir?: string;
        scheduleName?: string;
        timeoutMs?: number;
      };
      return withScheduler(deps, async (scheduler) => {
        if (!script?.trim() && !description?.trim()) {
          throw new Error('invalid request: script 与 description 至少提供一个');
        }
        let workingDir = argWorkingDir;
        let scheduleName = argScheduleName;
        let currentCommand: string | undefined;
        let currentTimeoutMs: number | undefined;
        let providerId: string | undefined;
        let agentKind: 'codex' | 'claude-code' | 'pi' | undefined;
        let model: string | undefined;
        if (scheduleId) {
          const schedule = await scheduler.get(scheduleId);
          if (!schedule) throw new Error(`Schedule not found: ${scheduleId}`);
          if (!workingDir && schedule.executionMode !== 'script' && schedule.targetSessionId && hookScript.resolveSessionWorkDir) {
            const sessionDir = await hookScript
              .resolveSessionWorkDir(schedule.targetSessionId)
              .catch(() => undefined);
            if (sessionDir?.trim()) workingDir = sessionDir;
          }
          workingDir = workingDir ?? schedule.workingDir;
          scheduleName = scheduleName ?? schedule.name;
          currentCommand = schedule.preRunHook?.command;
          currentTimeoutMs = schedule.preRunHook?.timeoutMs;
          const remoteAgent = schedule.targetSessionId && hookScript.isSessionAgentOnOtherDevice
            ? await hookScript.isSessionAgentOnOtherDevice(schedule.targetSessionId)
            : !!schedule.agentDeviceId;
          if (!remoteAgent && schedule.agentKind !== 'acp') {
            providerId = schedule.providerId;
            agentKind = schedule.agentKind;
            model = schedule.model;
          }
        }
        const effectiveTimeoutMs = argTimeoutMs ?? currentTimeoutMs;

        const installed = await install({
          script,
          description,
          scheduleName,
          workingDir,
          currentCommand,
          keepCurrentLocation: !argWorkingDir,
          ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
          providerId,
          agentKind,
          model,
        });

        let attached = false;
        let warning: ReturnType<typeof prTriggerPreRunHookWarning>;
        if (scheduleId) {
          const updated = await scheduler.update(scheduleId, {
            preRunHook: {
              command: installed.command,
              ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
            },
          });
          attached = true;
          warning = prTriggerPreRunHookWarning(updated);
        }
        return {
          command: installed.command,
          filePath: installed.filePath,
          attached,
          ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
          ...(warning ? { prTriggerPreRunHookWarning: warning } : {}),
          test: installed.test,
          content:
            installed.content.length > CONTENT_PREVIEW_CAP
              ? `${installed.content.slice(0, CONTENT_PREVIEW_CAP)}…(truncated)`
              : installed.content,
          hint: attached
            ? '已挂载到任务。test 是刚执行的自测结果,决策不符合预期请修正脚本后重调本工具。'
            : effectiveTimeoutMs !== undefined
              ? '尚未挂载:在 schedule_create 的 preRunHook 里带上返回的 command 和 timeoutMs,或传 scheduleId 重调本工具。'
              : '尚未挂载:在 schedule_create 的 preRunHook.command 里带上返回的 command,或传 scheduleId 重调本工具。',
        };
      });
    },
  });
}
