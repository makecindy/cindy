import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { createAsyncQueue } from './async-queue.js';
import { NOTIFICATIONS, METHODS } from './protocol.js';
import type {
  QueryEventNotification,
  QueryStartParams,
  QueryStartResult,
  SessionAttachResult,
  SessionClosedNotification,
} from './protocol.js';
import type { RpcClient } from './client.js';

const MAX_ERROR_DETAIL_LENGTH = 2048;

export interface RemoteQueryOptions {
  client: RpcClient;
  sessionId: string;
}

export interface CreateRemoteQueryOptions extends RemoteQueryOptions {
  startParams?: Omit<QueryStartParams, 'sessionId'>;
  attach?: { sinceSeq?: number };
  rpcTimeoutMs?: number;
  onReplayLossy?: (result: SessionAttachResult) => void;
}

export interface RemoteQuery extends AsyncIterable<unknown> {
  readonly sessionId: string;
  send(message: unknown): Promise<void>;
  setModel(model?: string): Promise<void>;
  setPermissionMode(mode: string): Promise<void>;
  applyFlagSettings(settings: Record<string, unknown>): Promise<void>;
  getContextUsage(): Promise<unknown>;
  interrupt(): Promise<void>;
  stopTask(taskId: string): Promise<void>;
  close(): Promise<void>;
  detach(): Promise<void>;
}

export async function createRemoteQuery(opts: CreateRemoteQueryOptions): Promise<RemoteQuery> {
  if (opts.startParams && opts.attach) {
    throw new Error('createRemoteQuery: startParams and attach are mutually exclusive');
  }
  if (!opts.startParams && !opts.attach) {
    throw new Error('createRemoteQuery: must specify either startParams or attach');
  }

  const messageQueue = createAsyncQueue<{ seq: number; message: unknown }>();
  let closed = false;
  let terminalError: Error | undefined;
  const rpcOpts = opts.rpcTimeoutMs !== undefined ? { timeoutMs: opts.rpcTimeoutMs } : {};

  const unsubscribe = opts.client.subscribe((n) => {
    if (n.method === NOTIFICATIONS.QUERY_EVENT) {
      const evt = n.params as QueryEventNotification;
      if (evt.sessionId === opts.sessionId) {
        messageQueue.push({ seq: evt.seq, message: evt.message });
      }
      return;
    }
    if (n.method === NOTIFICATIONS.SESSION_CLOSED) {
      const evt = n.params as SessionClosedNotification;
      if (evt.sessionId === opts.sessionId) {
        if (!closed) {
          if (evt.reason === 'error') {
            const detail = typeof evt.detail === 'string'
              ? redactSensitiveText(evt.detail).trim().slice(0, MAX_ERROR_DETAIL_LENGTH)
              : '';
            terminalError = new Error(detail || 'Remote Claude Code session failed');
          }
          closed = true;
          messageQueue.end();
        }
      }
      return;
    }
    if (n.method === NOTIFICATIONS.CLIENT_REPLACED) {
      const evt = n.params as { sessionId: string };
      if (evt.sessionId === opts.sessionId) {
        if (!closed) {
          closed = true;
          messageQueue.end();
        }
      }
      return;
    }
  });

  const unsubscribeClose = opts.client.subscribeClose(() => {
    if (!closed) {
      closed = true;
      messageQueue.end();
    }
  });

  if (opts.startParams) {
    const params: QueryStartParams = {
      sessionId: opts.sessionId,
      ...opts.startParams,
    };
    await opts.client.request<QueryStartResult>(METHODS.QUERY_START, params, rpcOpts);
  } else if (opts.attach) {
    const params = {
      sessionId: opts.sessionId,
      ...(opts.attach.sinceSeq !== undefined ? { sinceSeq: opts.attach.sinceSeq } : {}),
    };
    const result = await opts.client.request<SessionAttachResult>(METHODS.SESSION_ATTACH, params, rpcOpts);
    if (result.replayLossy) {
      closed = true;
      unsubscribe();
      unsubscribeClose();
      messageQueue.end();
      opts.onReplayLossy?.(result);
      throw new Error(
        `RemoteQuery(${opts.sessionId}) replay buffer is lossy; start a new remote session`,
      );
    }
    if (!result.alive) {
      closed = true;
      messageQueue.end();
    }
  }

  async function send(message: unknown): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await opts.client.request(METHODS.QUERY_SEND, {
      sessionId: opts.sessionId,
      message,
    }, rpcOpts);
  }

  async function setModel(model?: string): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await opts.client.request(METHODS.QUERY_SET_MODEL, {
      sessionId: opts.sessionId,
      model: model ?? '',
    }, rpcOpts);
  }

  async function setPermissionMode(mode: string): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await opts.client.request(METHODS.QUERY_SET_PERMISSION_MODE, {
      sessionId: opts.sessionId,
      mode,
    }, rpcOpts);
  }

  async function applyFlagSettings(settings: Record<string, unknown>): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await opts.client.request(METHODS.QUERY_APPLY_FLAG_SETTINGS, {
      sessionId: opts.sessionId,
      settings,
    }, rpcOpts);
  }

  async function getContextUsage(): Promise<unknown> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    return opts.client.request(METHODS.QUERY_GET_CONTEXT_USAGE, {
      sessionId: opts.sessionId,
    }, rpcOpts);
  }

  async function interrupt(): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await opts.client.request(METHODS.QUERY_INTERRUPT, {
      sessionId: opts.sessionId,
    }, rpcOpts);
  }

  async function stopTask(taskId: string): Promise<void> {
    if (closed) throw new Error(`RemoteQuery(${opts.sessionId}) is closed`);
    await opts.client.request(METHODS.QUERY_STOP_TASK, {
      sessionId: opts.sessionId,
      taskId,
    }, rpcOpts);
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    unsubscribe();
    unsubscribeClose();
    try {
      await opts.client.request(METHODS.QUERY_CLOSE, {
        sessionId: opts.sessionId,
      }, rpcOpts);
    } catch {
    }
    messageQueue.end();
  }

  async function detach(): Promise<void> {
    if (closed) return;
    closed = true;
    unsubscribe();
    unsubscribeClose();
    messageQueue.end();
  }

  return {
    sessionId: opts.sessionId,
    send,
    setModel,
    setPermissionMode,
    applyFlagSettings,
    getContextUsage,
    interrupt,
    stopTask,
    close,
    detach,
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<unknown> {
      for await (const evt of messageQueue) {
        yield evt.message;
      }
      if (terminalError) throw terminalError;
    },
  };
}
