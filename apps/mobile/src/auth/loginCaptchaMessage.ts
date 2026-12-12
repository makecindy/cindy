const MAX_CAPTCHA_TOKEN_LENGTH = 2048;

export function parseCaptchaWebViewMessage(
  raw: string,
): { ok: true; token: string } | { ok: false; code: string } | null {
  let data: { type?: unknown; ok?: unknown; token?: unknown; code?: unknown };
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    return null;
  }
  if (data.type !== 'cindy-captcha') return null;
  if (
    data.ok === true &&
    typeof data.token === 'string' &&
    data.token.length > 0 &&
    data.token.length <= MAX_CAPTCHA_TOKEN_LENGTH
  ) {
    return { ok: true, token: data.token };
  }
  if (data.ok === false) {
    return { ok: false, code: typeof data.code === 'string' ? data.code : 'unknown' };
  }
  return null;
}
