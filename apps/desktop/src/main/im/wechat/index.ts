import { broadcastMessageRow } from '../../localDb/ipc/messages';
import type { ImOrchestratorConfig } from '../shared/types';
import { createImOrchestrator } from '../shared/orchestrator';
import { resetImSessionToChannelDefaults } from '../shared/channelDefaultRouteSync';
import { buildWechatAdapter } from './adapter';
import type { WechatIM } from './WechatIM';
import { readWechatChannelSettings } from './channelSettings';

export function wireWechatOrchestrator(wechatIm: WechatIM, config: ImOrchestratorConfig): void {
  const orchestrator = createImOrchestrator(buildWechatAdapter(wechatIm, config), {
    companionBotId: () => readWechatChannelSettings().companionBotId ?? null,
    mirrorLocalTurns: () => readWechatChannelSettings().syncDesktopReplies === true,
  });
  wechatIm.attachTurnRuntime({
    runner: orchestrator.turnRunner,
    publishExpiry(rows) {
      for (const row of rows) {
        broadcastMessageRow(row.sessionId, {
          id: row.id, clientId: row.id, rowid: row.rowid, sessionId: row.sessionId,
          role: 'assistant', content: row.text, toolUseId: null, agentMeta: null,
          createdAt: new Date(row.createdAt).toISOString(),
        });
      }
    },
    repo: orchestrator.repo,
    config,
    resetSessionToDefaults: (sessionId, nextConfig, prepared) =>
      resetImSessionToChannelDefaults(sessionId, nextConfig, prepared, 'wechat'),
  });
}

export { WechatIM, WECHAT_AUTH_BASE_URL } from './WechatIM';
export type { WechatBotPhase, WechatBotState, WechatIMDeps } from './WechatIM';
