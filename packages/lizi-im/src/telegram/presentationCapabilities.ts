export interface TelegramDriverCapabilities {
  progressSilent: boolean;
  typingKeepaliveMs: number;
  typingKeepaliveMaxMs: number;
  linkPreviewDisabled: boolean;
  noReplyScope: 'all-turns' | 'ambient-only';
  messageEffectIdSupported: boolean;
  threadIdDualSemantics: boolean;
  laneModel: 'per-principal' | 'per-chat';
}

export const TELEGRAM_PERSONAL_CAPABILITIES: TelegramDriverCapabilities = {
  progressSilent: true,
  typingKeepaliveMs: 4_500,
  typingKeepaliveMaxMs: 5 * 60_000,
  linkPreviewDisabled: true,
  noReplyScope: 'all-turns',
  messageEffectIdSupported: false,
  threadIdDualSemantics: true,
  laneModel: 'per-chat',
};
