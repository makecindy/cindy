const INVALID_GUEST_INSTANCE_ID_RE = /\bInvalid guestInstanceId:\s*(\d+)\b/i;
const UNATTACHED_WEBVIEW_RE = /\bInvalid guestInstanceId\b|WebView must be attached to the DOM/i;

export function isPromiseLike<T = unknown>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}

export function extractWebviewErrorMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === 'string') return reason;
  if (reason && typeof reason === 'object' && 'message' in reason) {
    const message = (reason as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

export function parseInvalidGuestInstanceId(reason: unknown): number | null {
  const match = INVALID_GUEST_INSTANCE_ID_RE.exec(extractWebviewErrorMessage(reason));
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function isUnattachedOrInvalidGuestError(reason: unknown): boolean {
  return UNATTACHED_WEBVIEW_RE.test(extractWebviewErrorMessage(reason));
}

export function invokeWebviewAsync<T>(invoke: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(invoke());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function callWebviewSafely(
  invoke: () => unknown,
  onError?: (reason: unknown) => void,
): boolean {
  try {
    const result = invoke();
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch((reason) => {
        onError?.(reason);
      });
    }
    return true;
  } catch (error) {
    onError?.(error);
    return false;
  }
}
