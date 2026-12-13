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
      permission: base + '/auth?q=' + query + '&op_from=openapi&token_type=tenant',
      callback: base + '/event?tab=callback',
      version: base + '/version',
    },
  };
}

export class PersonalFeishuCardPermissionError extends Error {
  constructor(readonly service?: string, readonly appId?: string) {
    super('CARD_PERMISSION_MISSING_PERSONAL_APP');
  }
}

export class ScheduledFeishuGroupPermissionError extends Error {
  constructor(readonly service?: string, readonly appId?: string) {
    super('FEISHU_99991672');
  }
}

export class RepeatedScheduledFeishuPermissionError extends Error {
  constructor(error: PersonalFeishuCardPermissionError | ScheduledFeishuGroupPermissionError) {
    super(error.message);
  }
}
