import { ApiError } from '@/api/client';

export function isSharedTaskGone(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === 'NOT_FOUND';
}

export function watchSharedTaskAccess(options: {
  sharedTaskId: string;
  sessionId: string;
  read(): Promise<{ sharedTaskId: string; sessionId: string; status: string }>;
  isCurrent(): boolean;
  onRevoked(): void;
}) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = () => !stopped && options.isCurrent();
  const revoke = () => {
    if (!current()) return;
    stopped = true;
    options.onRevoked();
  };
  const check = async () => {
    if (!current()) return;
    try {
      const detail = await options.read();
      if (!current()) return;
      if (detail.sharedTaskId === options.sharedTaskId && detail.sessionId === options.sessionId
          && detail.status === 'closed') revoke();
    } catch (error) {
      if (isSharedTaskGone(error)) revoke();
    } finally {
      if (current()) timer = setTimeout(() => void check(), 5_000);
    }
  };
  void check();
  return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); };
}
