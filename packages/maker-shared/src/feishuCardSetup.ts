const CARD_PERMISSION_QUERY = 'q=cardkit%3Acard%3Awrite&op_from=openapi&token_type=tenant';

export function isFeishuAppId(value: unknown): value is string {
  return typeof value === 'string' && /^cli_[0-9a-fA-F]{16}$/.test(value);
}

export function feishuCardSetupLinks(service: unknown, appId?: string | null) {
  const origin = service === 'feishu' ? 'https://open.feishu.cn'
    : service === 'lark' ? 'https://open.larksuite.com' : null;
  if (!origin) return null;
  const platform = origin + '/app';
  const id = appId?.trim();
  if (!isFeishuAppId(id)) return { platform, app: null };
  const base = platform + '/' + id;
  return {
    platform,
    app: {
      permission: base + '/auth?' + CARD_PERMISSION_QUERY,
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
