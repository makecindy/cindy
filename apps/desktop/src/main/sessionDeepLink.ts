import { buildTaskDeepLink, DEEP_LINK_URL_PREFIX } from '../shared/deepLinkSchemes';

export function buildSessionDeepLink(
  sessionId: string,
  opts?: { deviceId?: string | null },
): string {
  return buildTaskDeepLink(sessionId, opts?.deviceId);
}

export function buildSessionMessageDeepLink(
  sessionId: string,
  messageClientId: string,
  opts?: { deviceId?: string | null },
): string {
  const device = opts?.deviceId ? `&device=${encodeURIComponent(opts.deviceId)}` : '';
  return `${DEEP_LINK_URL_PREFIX}session/${encodeURIComponent(sessionId)}?message=${encodeURIComponent(messageClientId)}${device}`;
}

function parseSessionQueryParam(
  rawValue: string,
  key: 'message' | 'focusClientId' | 'device' | 'deviceId' | 'group',
): string | null {
  const hashIdx = rawValue.indexOf('#');
  const noHash = hashIdx >= 0 ? rawValue.slice(0, hashIdx) : rawValue;
  const queryIdx = noHash.indexOf('?');
  if (queryIdx < 0) return null;
  const query = noHash.slice(queryIdx + 1);
  for (const pair of query.split('&')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0 || pair.slice(0, eqIdx) !== key) continue;
    const rawParam = pair.slice(eqIdx + 1);
    if (!rawParam) return null;
    try {
      const decoded = decodeURIComponent(rawParam);
      return decoded || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function parseSessionDeepLinkValue(decoded: string, rawValue: string) {
  const messageClientId = parseSessionQueryParam(rawValue, 'message')
    ?? parseSessionQueryParam(rawValue, 'focusClientId');
  const deviceId = parseSessionQueryParam(rawValue, 'device')
    ?? parseSessionQueryParam(rawValue, 'deviceId');
  return {
    type: 'session' as const, id: decoded,
    ...(messageClientId ? { messageClientId } : {}),
    ...(deviceId ? { deviceId } : {}),
  };
}
