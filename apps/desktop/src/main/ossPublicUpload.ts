import { requestErrorMessage } from './requestErrorMessage';

export interface PresignPutResponse {
  putUrl: string;
  publicUrl: string;
  key: string;
  headers: Record<string, string>;
}

export type PublicUploadResult =
  | { ok: true; publicUrl: string; key: string }
  | { ok: false; stage: 'presign' | 'put'; status: number; code?: string };

export interface PublicUploadDeps {
  fetchImpl(input: string, init?: RequestInit): Promise<Response>;
  getBaseUrl(): string;
  getToken(): string | null;
  onError?: (stage: 'presign' | 'put', message: string) => void;
}

const PRESIGN_TIMEOUT_MS = 15_000;
const PUT_TIMEOUT_MS = 60_000;

async function fetchWithTimeout(
  fetchImpl: PublicUploadDeps['fetchImpl'],
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function parsePresignResponse(data: unknown): PresignPutResponse | null {
  if (data === null || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  if (
    typeof record.putUrl !== 'string' ||
    record.putUrl === '' ||
    typeof record.publicUrl !== 'string' ||
    record.publicUrl === '' ||
    typeof record.key !== 'string'
  ) {
    return null;
  }
  const headers: Record<string, string> = {};
  if (record.headers !== null && typeof record.headers === 'object') {
    for (const [name, value] of Object.entries(record.headers as Record<string, unknown>)) {
      if (typeof value === 'string') headers[name] = value;
    }
  }
  return { putUrl: record.putUrl, publicUrl: record.publicUrl, key: record.key, headers };
}

export async function uploadPublicAsset(
  deps: PublicUploadDeps,
  params: { scene: 'avatar'; contentType: string; body: Uint8Array },
): Promise<PublicUploadResult> {
  const token = deps.getToken();
  if (!token) {
    return { ok: false, stage: 'presign', status: 0, code: 'NOT_AUTHENTICATED' };
  }
  const logError = (stage: 'presign' | 'put', error: unknown) => {
    try { deps.onError?.(stage, requestErrorMessage(error)); }
    catch { }
  };

  let presign: PresignPutResponse;
  try {
    const response = await fetchWithTimeout(
      deps.fetchImpl,
      `${deps.getBaseUrl()}/api/oss/presign-put`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          scene: params.scene,
          contentType: params.contentType,
          size: params.body.byteLength,
        }),
      },
      PRESIGN_TIMEOUT_MS,
    );
    if (!response.ok) {
      let code: string | undefined;
      try {
        const data = (await response.json()) as { error?: { code?: string } } | null;
        code = data?.error?.code;
      } catch (error) {
        logError('presign', error);
      }
      return { ok: false, stage: 'presign', status: response.status, ...(code ? { code } : {}) };
    }
    const parsed = parsePresignResponse(await response.json());
    if (!parsed) {
      return { ok: false, stage: 'presign', status: response.status, code: 'MALFORMED_RESPONSE' };
    }
    presign = parsed;
  } catch (error) {
    logError('presign', error);
    return { ok: false, stage: 'presign', status: 0 };
  }

  try {
    const response = await fetchWithTimeout(
      deps.fetchImpl,
      presign.putUrl,
      {
        method: 'PUT',
        headers: presign.headers,
        body: params.body as unknown as BodyInit,
      },
      PUT_TIMEOUT_MS,
    );
    if (!response.ok) {
      return { ok: false, stage: 'put', status: response.status };
    }
  } catch (error) {
    logError('put', error);
    return { ok: false, stage: 'put', status: 0 };
  }

  return { ok: true, publicUrl: presign.publicUrl, key: presign.key };
}
