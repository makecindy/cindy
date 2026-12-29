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
      '检查完整成功后(包括正常无事可做),在 exit 0/2 前向 stdout 单独输出一行 CINDY_PRECHECK_OK,仅恢复此前的检查告警,不恢复执行失败；限流退避或检查不完整时不得输出,exit 2 本身不代表恢复。' +
      '用法:(1) 传 scheduleId → 自动继承该任务的目录/名称/现有脚本(修改流覆写同一文件),安装成功后直接挂载到任务;现有脚本在别的目录、无法原地覆写时不写文件也不改任务,返回 INVALID_PARAMS 并说明脚本位置,由你传 workingDir 指定后重调;不传则只落盘返回 command,由你随后在 schedule_create 里带上。' +
      '挂到 GitHub PR 任务时，若 change 不是 any，定时轮次不运行检查脚本，需每轮运行请改 any。' +
      '(2) script 与 description 至少给一个:你有项目上下文时**优先自己写好 script**(Node ESM,只用 node 内置模块,外部 CLI 用 child_process；意外失败必须非零退出以阻止本轮);只有需求很通用时才用 description 让宿主生成。' +
      '(3) 返回的 test 字段是刚跑完的自测结果——决策不符合预期(比如该放行却 skip)就修了再来,不要把没自测通过的脚本留给任务。',
    inputShape: {
      scheduleId: z
        .string()
        .optional()
        .describe('目标任务 id。传了 → 自动继承任务的 workingDir/名称/现有命令,并在安装后直接挂载;不传 → 只落盘返回 command'),
      script: z
        .string()
        .optional()
        .describe('你写好的脚本内容(Node ESM)。协议:exit 0 放行 / exit 2 跳过 / 其它异常阻止本轮;完整成功检查后在 exit 0/2 前向 stdout 单独输出 CINDY_PRECHECK_OK,限流退避或检查不完整时不得输出;只用 node 内置模块;外部 CLI 意外失败必须非零退出'),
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
        .describe('任务名(用于脚本文件命名)。传了 scheduleId 时自动继承'),
    },
    handler: async (args) => {
      const {
        scheduleId,
        script,
        description,
        workingDir: argWorkingDir,
        scheduleName: argScheduleName,
      } = args as {
        scheduleId?: string;
        script?: string;
        description?: string;
        workingDir?: string;
        scheduleName?: string;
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

        const installed = await install({
          script,
          description,
          scheduleName,
          workingDir,
          currentCommand,
          keepCurrentLocation: !argWorkingDir,
          providerId,
          agentKind,
          model,
        });

        let attached = false;
        let warning: ReturnType<typeof prTriggerPreRunHookWarning>;
        if (scheduleId) {
          const updated = await scheduler.update(scheduleId, {
            preRunHook: { command: installed.command, timeoutMs: currentTimeoutMs },
          });
          attached = true;
          warning = prTriggerPreRunHookWarning(updated);
        }
        return {
          command: installed.command,
          filePath: installed.filePath,
          attached,
          ...(warning ? { prTriggerPreRunHookWarning: warning } : {}),
          test: installed.test,
          content:
            installed.content.length > CONTENT_PREVIEW_CAP
              ? `${installed.content.slice(0, CONTENT_PREVIEW_CAP)}…(truncated)`
              : installed.content,
          hint: attached
            ? '已挂载到任务。test 是刚执行的自测结果,决策不符合预期请修正脚本后重调本工具。'
            : '尚未挂载:在 schedule_create 的 preRunHook.command 里带上返回的 command,或传 scheduleId 重调本工具。',
        };
      });
    },
  });
}
