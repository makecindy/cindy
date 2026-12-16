import { createHash } from 'node:crypto';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
const labels: Record<string, string> = { x: 'X', slack: 'Slack', telegram: 'Telegram', feishu: '飞书', discord: 'Discord', wecom: '企业微信' };
export function officialCompanionLane(provider: string, externalKey: string, subject = '') {
  const key = createHash('sha256').update(externalKey).digest('hex');
  return { routeKey: `im:${provider}:official:${key}`, title: formatTaskTopicTitle(subject, labels[provider] ?? provider) };
}
