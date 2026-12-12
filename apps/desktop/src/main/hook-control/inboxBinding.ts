export type HookInboxLocation = {
  workingDir?: string | null;
  projectDir?: string | null;
};

type BindingCheck = (sessionId: string, location: HookInboxLocation) => boolean;
let checkBinding: BindingCheck | undefined;

export function registerInboxHookBinding(check: BindingCheck) {
  checkBinding = check;
  return () => {
    if (checkBinding === check) checkBinding = undefined;
  };
}

export function hasActiveHookBinding(sessionId: string, location: HookInboxLocation): boolean {
  return checkBinding?.(sessionId, location) === true;
}

export const imRouteColumns = (columns: typeof import('../localDb/schema.js').sessions) => ({
  imChannel: columns.imChannel,
  imBotContextId: columns.imBotContextId,
  imUserId: columns.imUserId,
  feishuBotAppId: columns.feishuBotAppId,
  feishuOpenId: columns.feishuOpenId,
});

const imSources = new Set(['slack', 'telegram', 'feishu', 'discord', 'discord-hook', 'x', 'wechat', 'wecom', 'dingtalk', 'imessage']);

export function isBoundInboxSession(row: HookInboxLocation & {
  id: string;
  status: string;
  source: string;
  imChannel?: string | null;
  imBotContextId?: string | null;
  imUserId?: string | null;
  feishuBotAppId?: string | null;
  feishuOpenId?: string | null;
}) {
  if (row.status !== 'active') return false;
  if (row.source === 'desktop') return !!row.imChannel && hasActiveHookBinding(row.id, row);
  return imSources.has(row.source) && Boolean(
    (row.imBotContextId && row.imUserId) ||
    (row.source === 'feishu' && row.feishuBotAppId && row.feishuOpenId) ||
    hasActiveHookBinding(row.id, row)
  );
}
