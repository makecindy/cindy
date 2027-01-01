import { createHash } from 'node:crypto';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
const labels: Record<string, string> = { x: 'X', slack: 'Slack', telegram: 'Telegram', feishu: '飞书', discord: 'Discord', wecom: '企业微信', dingtalk: '钉钉', taptap: 'TapTap' };
const OFFICIAL_COMPANION_HEX = /^[0-9a-f]{64}$/;
export function officialCompanionLane(provider: string, externalKey: string, subject = '') {
  const key = createHash('sha256').update(externalKey).digest('hex');
  return { routeKey: `im:${provider}:official:${key}`, title: formatTaskTopicTitle(subject, labels[provider] ?? provider) };
}
export function isOfficialCompanionRouteKey(routeKey: string | null | undefined, provider?: string): boolean {
  if (!routeKey) return false;
  if (provider !== undefined) {
    const prefix = `im:${provider}:official:`;
    return routeKey.startsWith(prefix) && OFFICIAL_COMPANION_HEX.test(routeKey.slice(prefix.length));
  }
  const parts = routeKey.split(':');
  return parts.length === 4 && parts[0] === 'im' && Object.hasOwn(labels, parts[1]!)
    && parts[2] === 'official' && OFFICIAL_COMPANION_HEX.test(parts[3]!);
}
