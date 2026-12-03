import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { resolveWechatWorkingDir } from './channelSettings';
import { ui } from './uiText';
import { sessionIdFor, type WechatIM } from './WechatIM';

function ensureWorkingDir(botId: string): string {
  return resolveWechatWorkingDir(botId);
}

export function buildWechatAdapter(
  wechatIm: WechatIM,
  config: ImOrchestratorConfig,
): ImChannelAdapter {
  return {
    channel: 'wechat',
    im: wechatIm,
    output: {
      kind: 'chunked-text',
      im: wechatIm,
      commitFinal: (output) => wechatIm.commitFinal(output),
    },
    config,
    ui,
    companionLane: (userId) => wechatIm.isOwner(userId)
      ? { kind: 'owner-dm' }
      : { kind: 'guest-dm', userId },
    // 主人在微信显式选择「完全访问」时遵守 bypassPermissions，不再静默降回 Auto 或拒跑；
    // 非主人访客轮次仍保留策略。
    turnPolicyOptionalForMode: (mode, policy) =>
      mode === 'bypassPermissions' && policy.autoReviewContext?.requesterAuthority === 'owner',
    sessions: {
      source: 'wechat',
      sessionIdFor,
      defaultTitle: (peerId) => `微信 · ${peerId.slice(-6)}`,
      generatedTitlePrefix: '微信 · ',
      workspaceKind: 'dialogue',
      ensureWorkingDir,
      extraInsertColumns: (botId, peerId) => ({
        imBotContextId: botId,
        imUserId: peerId,
      }),
    },
    processingEmoji: '',
    buildVendorOptions: (userId) => ({ source: 'wechat', wechatPeerId: userId }),
    handleTextInteraction: (userId, request, options) =>
      wechatIm.handleTextInteraction(userId, request, options),
    cancelTextInteraction: (userId, requestId, decision) =>
      wechatIm.cancelTextInteraction(userId, requestId, decision),
    onUserMessagePersisted: (args) => wechatIm.onUserMessagePersisted(args),
  };
}
