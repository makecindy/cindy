export interface WecomAppRegistrationBeginResult {
  scode: string;
  verificationUrl: string;
  qrPageUrl: string;
  expiresIn: number;
  interval: number;
}

export interface WecomAppRegistrationSuccessResult {
  botId: string;
  secret: string;
}

export type WecomAppRegistrationPollResult =
  | { status: 'pending' }
  | { status: 'scanned' }
  | { status: 'success'; result: WecomAppRegistrationSuccessResult }
  | { status: 'expired'; message: string }
  | { status: 'denied'; message: string }
  | { status: 'error'; message: string };

export type WecomHttpGetJson = (
  url: string,
) => Promise<{ status: number; body: unknown }>;

export const WECOM_QR_GENERATE_URL = 'https://work.weixin.qq.com/ai/qc/generate';
export const WECOM_QR_QUERY_URL = 'https://work.weixin.qq.com/ai/qc/query_result';
export const WECOM_QR_PAGE_URL = 'https://work.weixin.qq.com/ai/qc/gen';
export const WECOM_QR_SOURCE = 'cindy';
export const WECOM_QR_EXPIRES_IN_SECONDS = 300;
export const WECOM_QR_POLL_INTERVAL_SECONDS = 3;

const ALLOWED_WECOM_AUTH_ORIGIN = 'https://work.weixin.qq.com';

export function wecomPlatformCode(platform: string = process.platform): number {
  switch (platform) {
    case 'darwin':
      return 1;
    case 'win32':
      return 2;
    case 'linux':
      return 3;
    default:
      return 0;
  }
}

export function buildWecomQrPageUrl(scode: string, source: string = WECOM_QR_SOURCE): string {
  const url = new URL(WECOM_QR_PAGE_URL);
  url.searchParams.set('source', source);
  url.searchParams.set('sourceID', source);
  url.searchParams.set('scode', scode);
  return url.toString();
}

function validateWecomAuthUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid WeCom authorization URL');
  }
  if (parsed.origin !== ALLOWED_WECOM_AUTH_ORIGIN) {
    throw new Error('Unexpected WeCom authorization origin');
  }
  return parsed.toString();
}

export async function requestWecomAppRegistration(
  httpGetJson: WecomHttpGetJson,
  options?: { platform?: string; source?: string },
): Promise<WecomAppRegistrationBeginResult> {
  const source = options?.source?.trim() || WECOM_QR_SOURCE;
  const generateUrl = new URL(WECOM_QR_GENERATE_URL);
  generateUrl.searchParams.set('source', source);
  generateUrl.searchParams.set('sourceID', source);
  generateUrl.searchParams.set('plat', String(wecomPlatformCode(options?.platform)));

  const res = await httpGetJson(generateUrl.toString());
  const body = asRecord(res.body);
  const errcode = getNumber(body, 'errcode', 0);
  if (res.status >= 400 || errcode !== 0) {
    const errmsg = getString(body, 'errmsg') || getString(body, 'error');
    throw new Error(errmsg || `WeCom QR generate failed (HTTP ${res.status})`);
  }

  const data = asRecord(body.data);
  const scode = getString(data, 'scode').trim();
  const authUrlRaw = getString(data, 'auth_url').trim();
  if (!scode || !authUrlRaw) {
    throw new Error('WeCom QR generate response missing scode or auth_url');
  }

  const verificationUrl = validateWecomAuthUrl(authUrlRaw);
  return {
    scode,
    verificationUrl,
    qrPageUrl: buildWecomQrPageUrl(scode, source),
    expiresIn: WECOM_QR_EXPIRES_IN_SECONDS,
    interval: WECOM_QR_POLL_INTERVAL_SECONDS,
  };
}

export async function pollWecomAppRegistration(
  httpGetJson: WecomHttpGetJson,
  scode: string,
): Promise<WecomAppRegistrationPollResult> {
  const trimmed = scode.trim();
  if (!trimmed) {
    return { status: 'error', message: 'Missing WeCom QR scode' };
  }

  const queryUrl = new URL(WECOM_QR_QUERY_URL);
  queryUrl.searchParams.set('scode', trimmed);

  const res = await httpGetJson(queryUrl.toString());
  const body = asRecord(res.body);
  const errcode = getNumber(body, 'errcode', 0);
  if (res.status >= 400 || errcode !== 0) {
    const errmsg = getString(body, 'errmsg') || getString(body, 'error') || `HTTP ${res.status}`;
    return { status: 'error', message: errmsg };
  }

  const data = asRecord(body.data);
  const status = getString(data, 'status').trim().toLowerCase();
  switch (status) {
    case '':
    case 'init':
    case 'waiting':
      return { status: 'pending' };
    case 'scanned':
    case 'scaned':
      return { status: 'scanned' };
    case 'success': {
      const botInfo = asRecord(data.bot_info);
      const botId = getString(botInfo, 'botid').trim();
      const secret = getString(botInfo, 'secret').trim();
      if (!botId || !secret) {
        return { status: 'pending' };
      }
      return { status: 'success', result: { botId, secret } };
    }
    case 'expired':
      return { status: 'expired', message: 'WeCom QR code expired, please try again' };
    case 'cancelled':
    case 'canceled':
    case 'denied':
    case 'rejected':
      return { status: 'denied', message: 'Authorization denied by user' };
    default:
      return { status: 'pending' };
  }
}

export async function defaultWecomHttpGetJson(
  url: string,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as unknown };
  } catch {
    return { status: res.status, body: { error: text || `HTTP ${res.status}` } };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function getString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  return typeof value === 'string' ? value : '';
}

function getNumber(obj: Record<string, unknown>, key: string, fallback: number): number {
  const value = obj[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
