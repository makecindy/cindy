export type PushAppVariant = 'cn' | 'global';

export function resolvePushAppVariant(region: 'cn' | 'global' | 'dev'): PushAppVariant {
  return region === 'global' ? 'global' : 'cn';
}

export interface PushTokenRegistrationBody {
  token: string;
  platform: 'ios' | 'android';
  provider: 'apns' | 'fcm';
  appVariant: PushAppVariant;
  apnsEnv?: 'prod' | 'sandbox';
}

export function buildPushTokenRegistrationBody(opts: {
  token: string;
  region: 'cn' | 'global' | 'dev';
  apnsEnvironment?: string | null;
  platform?: 'ios' | 'android';
}): PushTokenRegistrationBody | null {
  const appVariant = resolvePushAppVariant(opts.region);
  const token = opts.token.trim();
  if (!token) return null;
  if (opts.platform !== 'android' && !['development', 'production'].includes(opts.apnsEnvironment ?? '')) {
    throw new Error('Cannot register push token: unknown APNs signing environment');
  }
  return {
    token,
    platform: opts.platform ?? 'ios',
    provider: opts.platform === 'android' ? 'fcm' : 'apns',
    appVariant,
    ...(opts.platform === 'android' ? {} : { apnsEnv: opts.apnsEnvironment === 'development' ? 'sandbox' as const : 'prod' as const }),
  };
}

const BOT_GROUP_DEEP_LINK = /^\/companions\/groups\/([^/?#]+)\?([^#]*)$/;
const MAX_DEEP_LINK_ID_CHARS = 256;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) < 0x20 || value.charCodeAt(index) === 0x7f) return true;
  }
  return false;
}

function decodedDeepLinkId(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    return decoded && decoded.length <= MAX_DEEP_LINK_ID_CHARS && !hasControlCharacter(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function parseBotGroupDeepLink(deepLink: string): string | null {
  const match = BOT_GROUP_DEEP_LINK.exec(deepLink);
  if (!match) return null;
  const [, encodedGroupId, query] = match;
  const groupId = decodedDeepLinkId(encodedGroupId!);
  if (!groupId || encodeURIComponent(groupId) !== encodedGroupId) return null;
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length || keys.some(key => !['deviceId', 'messageId', 'threadRootId'].includes(key))) return null;
  const deviceId = params.get('deviceId') ?? '';
  const messageId = params.get('messageId');
  const threadRootId = params.get('threadRootId');
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if ((!deviceId && (!messageId || !uuid.test(groupId))) || (params.has('deviceId') && !deviceId)
    || deviceId.length > MAX_DEEP_LINK_ID_CHARS || hasControlCharacter(deviceId)
    || (messageId !== null && !uuid.test(messageId)) || (threadRootId !== null && (!messageId || !uuid.test(threadRootId)))) return null;
  const clean = new URLSearchParams();
  if (deviceId) clean.set('deviceId', deviceId);
  if (messageId) clean.set('messageId', messageId);
  if (threadRootId) clean.set('threadRootId', threadRootId);
  return `/companions/groups/${encodeURIComponent(groupId)}?${clean}`;
}

export function parseNotificationDeepLink(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const deepLink = (data as Record<string, unknown>).deepLink;
  if (typeof deepLink !== 'string') return null;
  if (deepLink.includes('://') || deepLink.startsWith('//')) return null;
  if (deepLink.startsWith('/companions/groups/')) return parseBotGroupDeepLink(deepLink);
  if (!deepLink.startsWith('/sessions/')) return null;
  return deepLink;
}

function parseNotificationPayloadDeepLink(data: unknown): string | null {
  const direct = parseNotificationDeepLink(data);
  if (direct) return direct;
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  return parseNotificationDeepLink(record.body) ?? parseNotificationDeepLink(record.data);
}

const TOPIC_PARAMS = ['resourceThreadRootSessionId', 'resourceThreadRootClientId'];
const TOPIC_TARGET_PARAMS = [...TOPIC_PARAMS, 'resourceCollectionId', 'resourceKind', 'resourceId'];

export function notificationRecoveryRoute(deepLink: string, responseKey: string): string {
  const hashIndex = deepLink.indexOf('#');
  const path = hashIndex < 0 ? deepLink : deepLink.slice(0, hashIndex);
  const fragment = hashIndex < 0 ? '' : deepLink.slice(hashIndex);
  const queryIndex = path.indexOf('?');
  const pathname = queryIndex < 0 ? path : path.slice(0, queryIndex);
  const query = new URLSearchParams(queryIndex < 0 ? '' : path.slice(queryIndex + 1));
  if (!TOPIC_TARGET_PARAMS.every(name => query.get(name))) TOPIC_PARAMS.forEach(name => query.delete(name));
  query.set('notificationResponse', responseKey);
  return `${pathname}?${query.toString()}${fragment}`;
}

export function parseNotificationResponseDeepLink(response: unknown): string | null {
  if (!response || typeof response !== 'object') return null;
  const notification = (response as Record<string, unknown>).notification;
  if (!notification || typeof notification !== 'object') return null;
  const request = (notification as Record<string, unknown>).request;
  if (!request || typeof request !== 'object') return null;
  const requestRecord = request as Record<string, unknown>;
  const content = requestRecord.content;
  if (content && typeof content === 'object') {
    const contentData = (content as Record<string, unknown>).data;
    const fromContent = parseNotificationPayloadDeepLink(contentData);
    if (fromContent) return fromContent;
  }
  const trigger = requestRecord.trigger;
  if (!trigger || typeof trigger !== 'object') return null;
  return parseNotificationPayloadDeepLink((trigger as Record<string, unknown>).payload);
}
