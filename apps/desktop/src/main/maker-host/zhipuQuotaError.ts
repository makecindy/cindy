function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isZhipuQuotaError(status: number, upstreamUrl: string, bodyText: string): boolean {
  if (status !== 429) return false;
  let body: unknown;
  try {
    if (new URL(upstreamUrl).origin !== 'https://open.bigmodel.cn') return false;
    body = JSON.parse(bodyText);
  } catch {
    return false;
  }
  return isPlainObject(body) && isPlainObject(body.error)
    && (body.error.code === '1113' || body.error.code === 1113);
}
