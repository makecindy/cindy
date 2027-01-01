import { buildSettingsNavigationUrl, parseSettingsNavigationUrl } from '@cindy/maker-shared/settings-navigation';
import { parseGroupThreadLink } from '../../shared/groupThreadLink.js';
import { buildSessionDeepLink, buildSessionMessageDeepLink, parseSessionDeepLinkValue } from '../sessionDeepLink.js';

const SESSION_PREFIX = 'cindy://session/';

function parseTarget(url: string) {
  if (url.startsWith('cindy://group-thread/')) return parseGroupThreadLink(url);
  if (url.startsWith('cindy://settings-link/')) {
    const target = parseSettingsNavigationUrl(url);
    return target ? { type: 'settings-navigation' as const, target } : null;
  }
  const rawValue = url.slice(SESSION_PREFIX.length);
  try {
    const decoded = decodeURIComponent(rawValue.replace(/[/?#].*$/, ''));
    return decoded ? parseSessionDeepLinkValue(decoded, rawValue) : null;
  } catch {
    return null;
  }
}

export function parseMcpAppCindyLink(url: string) {
  if (url.length > 8192 || /[\s\x00-\x1f]/.test(url)) return null;
  if (!/^cindy:\/\/(?:group-thread\/|settings-link\/|session\/[^/?#]+(?:\?[^#]+)?$)/.test(url)) return null;
  const target = parseTarget(url);
  if (target?.type === 'settings-navigation') return { target, url: buildSettingsNavigationUrl(target.target) };
  if (target?.type === 'chat-message' && target.threadRootId) return { target, url };
  if (target?.type !== 'session' || /[\x00-\x1f]/.test(target.id)) return null;
  try {
    const device = { deviceId: target.deviceId };
    const canonical = target.messageClientId
      ? buildSessionMessageDeepLink(target.id, target.messageClientId, device)
      : buildSessionDeepLink(target.id, device);
    return canonical.length <= 8192 ? { target, url: canonical } : null;
  } catch {
    return null;
  }
}
