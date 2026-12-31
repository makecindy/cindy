import { AsyncLocalStorage } from 'node:async_hooks';
import { projectRequestImages, requestImageRejection } from '@cindy/model-compat';

interface BridgeImageScope {
  high?: number;
  signal: AbortSignal;
  retried: boolean;
  preserve(images: Array<{ bytes: Buffer; mime: string }>): Promise<string[] | null>;
}

export const bridgeImages = new AsyncLocalStorage<BridgeImageScope>();
export const imageAdvice = 'Image count exceeds the request limit. Lower the image limit or compact the conversation.';

export function retryImageBudget(scope: BridgeImageScope, count: number, status: number | undefined, error: string) {
  if (status !== 400 || scope.retried || scope.signal.aborted || !count) return;
  const limit = requestImageRejection(error);
  if (limit === undefined) return;
  scope.retried = true;
  return limit !== null && limit < count ? limit : Math.floor(count * 0.44);
}

export async function fitBridgeImages(scope: BridgeImageScope, payload: unknown, high = scope.high) {
  const images: Array<{ bytes: Buffer; mime: string }> = [];
  const plan = projectRequestImages(payload, high, (data, mime) => {
    images.push({ bytes: typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data), mime });
    return '';
  });
  if (!images.length) return plan;
  const files = await scope.preserve(images);
  scope.signal.throwIfAborted();
  if (!files || files.length !== images.length) throw new Error(imageAdvice);
  let index = 0;
  return projectRequestImages(payload, high, () =>
    'Earlier image omitted. Use read on ' + JSON.stringify(files[index++]) + ' if needed.');
}

export async function sendImageBridge(
  send: typeof fetch, input: Parameters<typeof fetch>[0], init: RequestInit | undefined,
  readError: (res: Response) => Promise<string>,
): Promise<Response> {
  const scope = bridgeImages.getStore();
  if (!scope || typeof init?.body !== 'string') return send(input, init);
  const original = JSON.parse(init.body) as unknown;
  const initial = await fitBridgeImages(scope, original);
  const dispatch = (body: unknown) => {
    scope.signal.throwIfAborted();
    init.signal?.throwIfAborted();
    if (body === original) return send(input, init);
    const headers = new Headers(init.headers);
    headers.delete('content-length');
    return send(input, { ...init, headers, body: JSON.stringify(body) });
  };
  const response = await dispatch(initial.payload);
  if (response.status !== 400 || !initial.images || scope.retried) return response;
  const high = retryImageBudget(scope, initial.images, response.status, await readError(response.clone()));
  if (high === undefined) return response;
  const retry = await fitBridgeImages(scope, initial.payload, high);
  if (retry.images >= initial.images) return response;
  void response.body?.cancel();
  return dispatch(retry.payload);
}
