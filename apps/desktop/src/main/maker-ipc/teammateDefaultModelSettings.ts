/**
 * 设置页「伙伴的模型 → 默认模型」的 AI 入口（update_app_settings 分类 teammate-default-model）。
 *
 * 与设置页同一份存储（bot-model-chain-settings-store）与同一套伙伴模型校验（resolveTeammateModelSelections，
 * 也是 update_teammate_profile 用的那一份）：只接受 get_app_default_model 列出的已启用 route id，
 * 伙伴只用一个模型；恢复默认后伙伴默认跟随新任务默认模型。
 */
import { z } from 'zod';
import type { AppSettingsSection } from '../app-settings/service.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import type { TaskModelSelection } from './appDefaultModelControl.js';

type ChainState = { value: { modelChain: BotModelRoute[] }; isCustomized: boolean; defaults?: { modelChain: BotModelRoute[] } };

export interface TeammateDefaultModelSettingsDeps {
  readState(): Promise<ChainState>;
  write(modelChain: BotModelRoute[], options: { assertWritable?: () => void }): Promise<unknown>;
  reset(options: { assertWritable?: () => void }): Promise<unknown>;
  resolve(
    selections: readonly TaskModelSelection[],
    guards: { assertOwner: () => void },
  ): Promise<{ ok: true; routes: BotModelRoute[] } | { ok: false; message: string }>;
  /** Throws once the account that started the save is no longer current. */
  captureOwner(): { assertCurrent(): void };
}

const routeSchema = z.strictObject({
  id: z.string().min(1).max(2048).describe('get_app_default_model 列出的已启用 route id（具体模型或自定义路由）。'),
  effort: z.string().max(64).optional().describe('只用于具体模型；自定义路由沿用路由自己的推理强度，请省略。'),
  fastMode: z.union([z.boolean(), z.literal('ultrafast')]).optional(),
});

export function createTeammateDefaultModelSettingsSection(deps: TeammateDefaultModelSettingsDeps): AppSettingsSection {
  const project = (state: ChainState) => ({
    value: { modelChain: state.value.modelChain.slice(0, 1) },
    isCustomized: state.isCustomized,
    followsAppDefault: !state.isCustomized,
  });
  return {
    id: 'teammate-default-model',
    title: '伙伴默认模型',
    description: '没有单独设置模型的伙伴使用的默认模型（全局，影响所有跟随默认的伙伴，下一轮生效）。' +
      'modelChain 只传一项 {id, effort?, fastMode?}，id 取自 get_app_default_model；reset 恢复为跟随新任务默认模型。' +
      '只改某一个伙伴自己的模型请在那个伙伴的任务里用 update_teammate_profile。',
    effective: 'next-turn',
    schema: z.strictObject({ modelChain: z.array(routeSchema).length(1).optional() }),
    read: async () => project(await deps.readState()),
    update: async (patch, guard) => {
      const selections = patch.modelChain as TaskModelSelection[] | undefined;
      if (!selections) return { ok: false, errorCode: 'INVALID_ARGS', message: '请提供 modelChain。' };
      const owner = deps.captureOwner();
      const resolved = await deps.resolve(selections, { assertOwner: () => owner.assertCurrent() });
      if (!resolved.ok) return { ok: false, errorCode: 'MODEL_NOT_AVAILABLE', message: resolved.message };
      owner.assertCurrent();
      await deps.write(resolved.routes, { assertWritable: () => { owner.assertCurrent(); guard?.assertUnchanged(); } });
      return undefined;
    },
    reset: async guard => {
      const owner = deps.captureOwner();
      await deps.reset({ assertWritable: () => { owner.assertCurrent(); guard?.assertUnchanged(); } });
      return undefined;
    },
  };
}
