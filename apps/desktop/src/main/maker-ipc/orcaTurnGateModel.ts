import { getMaker } from '../maker-host/index.js';
import { requestUtilityText } from '../utility-model/oneShotCandidates.js';
import { JUDGE_MAX_TOKENS, setDispatchJudgeModel } from './orcaTurnGate.js';

/**
 * 桌面的 L1 判定实现：走桌面辅助模型链。
 *
 * 放在这里而不是 orcaTurnGate.ts 内部，是因为 Host 也会加载 orcaTeamService
 * -> orcaTurnGate，而 oneShotCandidates 静态拉 createDesktopProviderService
 * -> authManager -> localProfileDataMigration -> original-fs（Electron 专有），
 * 会把 Host 的纯 node 构建图打穿。端口分离后，两边各自在自己的装配层注入。
 * 本文件只被桌面装配（register.ts）引用，不在 Host 的入口图里。
 */
export function installDesktopDispatchJudgeModel(): void {
  setDispatchJudgeModel(({ prompt, signal }) =>
    requestUtilityText(getMaker(), prompt, {
      source: 'orca-turn-gate',
      maxTokens: JUDGE_MAX_TOKENS,
      disableReasoning: true,
      signal,
    }),
  );
}
