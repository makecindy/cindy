/**
 * 伙伴默认上下文上限（这台电脑）：伙伴设置页 →「智能路由」→「上下文上限」里的「默认上下文上限」一行。
 *
 * File: <owner-scoped userData>/buddy-context-window-default.json
 * 形态: `{ contextWindowBudget: 500000 }`；缺省（或无文件）= 跟随模型默认。
 *
 * 口径与「默认模型」一行一致：它管这台电脑上**所有没有单独设置上限的伙伴**，新建的与从
 * 别的电脑接过来的伙伴也继承；某个伙伴资料里存了自己的 `capabilities.contextWindowBudget`
 * 时以伙伴自己的为准。优先级链只在 `sessionContextBudgetCore.ts` 一处合成：
 * 显式窗口（远程 / IM / 定时任务）> 任务级档位 > 伙伴自己的值 > 本文件 > 模型级上限 / 目录默认。
 *
 * 为什么在 main 而不是 renderer localStorage：它在会话启动期参与预算合成，而启动可能发生在
 * 没有 renderer 窗口的路径上（IM 消息、定时任务、MCP）。与 model-context-limit-store 同理。
 *
 * 「跟随模型默认」= 删除该键，不写当前默认值的快照：模型目录把窗口调大后，没设置过的伙伴
 * 直接吃到新默认。
 */

import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget.js';
import { ownerScopedPath } from '../ownerContext.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile } from './override-settings-file.js';

const log = desktopMakerLogger.child('buddy-context-window-default');

export interface BuddyContextWindowDefaults {
  /** 这台电脑所有伙伴的默认窗口（tokens）；null = 跟随各自模型的默认窗口。 */
  contextWindowBudget: number | null;
}

const DEFAULTS: BuddyContextWindowDefaults = { contextWindowBudget: null };

function normalize(raw: unknown): BuddyContextWindowDefaults {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  return { contextWindowBudget: normalizeContextWindowBudget(record.contextWindowBudget) };
}

const store = createOverrideSettingsFile<BuddyContextWindowDefaults>({
  filePath: () => ownerScopedPath('buddy-context-window-default.json'),
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'buddy-context-window-default',
  maxBytes: 64 * 1024,
  preserveUnreadableFile: true,
});

/**
 * 这台电脑的伙伴默认窗口；没设过 / 文件读不了都按「跟随模型默认」处理 —— 预算缺席时
 * 引擎回退到模型级上限 / 目录默认，与引入这个设置之前完全一致。
 */
export function readBuddyContextWindowDefault(): number | null {
  try {
    // 手改文件也是正式契约：mtime 守卫让下一次读取生效。
    store.invalidateIfChanged();
    return store.read().contextWindowBudget;
  } catch (error) {
    log.warn('buddy context window default read failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * 写入默认窗口（null = 清除，回到跟随模型默认）。
 *
 * 返回落盘后读回的值：调用方（设置页）用它刷新控件，而不是乐观地相信自己传进去的数字。
 */
export async function writeBuddyContextWindowDefault(value: unknown): Promise<number | null> {
  const next = normalizeContextWindowBudget(value);
  if (next === null) await store.commitAtomic({ clear: ['contextWindowBudget'] });
  else await store.writePatchAtomic({ contextWindowBudget: next }, { preserveDefaults: true });
  const state = store.readState();
  log.info('buddy context window default written', { customized: state.isCustomized });
  return state.value.contextWindowBudget;
}
