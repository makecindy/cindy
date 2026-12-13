export function isFeishuAppId(value: unknown): value is string {
  return typeof value === 'string' && /^cli_[0-9a-fA-F]{16}$/.test(value);
}

export function feishuCardSetupLinks(
  service: unknown,
  appId?: string | null,
  permissions: readonly string[] = ['cardkit:card:write'],
) {
  const origin = service === 'feishu' ? 'https://open.feishu.cn'
    : service === 'lark' ? 'https://open.larksuite.com' : null;
  if (!origin) return null;
  const platform = origin + '/app';
  const id = appId?.trim();
  if (!isFeishuAppId(id)) return { platform, app: null };
  const base = platform + '/' + id;
  const query = encodeURIComponent(permissions.join(','));
  return {
    platform,
    app: {
      permission: base + '/auth' + (query ? '?q=' + query + '&op_from=openapi&token_type=tenant' : ''),
      callback: base + '/event?tab=callback',
      version: base + '/version',
    },
  };
}

export class PersonalFeishuCardPermissionError extends Error {
  constructor(readonly service?: string, readonly appId?: string, readonly permissions: readonly string[] = ['cardkit:card:write']) {
    super('CARD_PERMISSION_MISSING_PERSONAL_APP');
  }
}

export class ScheduledFeishuGroupPermissionError extends Error {
  constructor(readonly service?: string, readonly appId?: string, readonly permissions: readonly string[] = []) {
    super('FEISHU_99991672');
  }
}

export class RepeatedScheduledFeishuPermissionError extends Error {
  constructor(error: PersonalFeishuCardPermissionError | ScheduledFeishuGroupPermissionError) {
    super(error.message);
  }
}

export const FEISHU_PERSONAL_IMPORT_SCOPES = [
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:message:send_as_bot',
  'cardkit:card:write',
  'im:chat:readonly',
] as const;

export const FEISHU_GROUP_HISTORY_SCOPE = 'im:message.group_msg';

export function feishuPersonalPermissionsJson(): string {
  return JSON.stringify({ scopes: { tenant: FEISHU_PERSONAL_IMPORT_SCOPES, user: [] } }, null, 2);
}

export function feishuPermissionGuidance(service: unknown, appId: string | undefined, permissions: readonly string[]): string {
  const scopes = [...new Set(permissions.filter(scope =>
    typeof scope === 'string' && scope.length <= 128 && /^[a-z][a-z0-9_.-]*(?::[a-z0-9_.-]+)+$/.test(scope)))].slice(0, 64);
  const list = scopes.length > 0 ? '。飞书返回的权限项：' + scopes.join('、') : '';
  const url = scopes.length > 0 ? feishuCardSetupLinks(service, appId, scopes)?.app?.permission : undefined;
  const action = url ? `打开[权限管理](${url})` : '在开发者后台找到当前绑定的应用，打开权限管理';
  return `当前机器人权限不足${list}。请${action}，按该功能所需权限申请开通，如有提示再发布新版本。`;
}
