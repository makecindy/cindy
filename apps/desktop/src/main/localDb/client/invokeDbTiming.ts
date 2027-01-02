import { AsyncLocalStorage } from 'node:async_hooks';

export interface InvokeDbTiming {
  submitted: number;
  dispatched: number;
  replies: number;
  queueTimeouts: number;
  timeouts: number;
  measured: number;
  maxQueueMs: number;
  maxWorkerWaitMs: number | null;
  maxWorkerExecutionMs: number | null;
  maxDeliveryMs: number | null;
}

export const invokeDbTiming = new AsyncLocalStorage<InvokeDbTiming>();

export function createInvokeDbTiming(): InvokeDbTiming {
  return {
    submitted: 0, dispatched: 0, replies: 0, queueTimeouts: 0, timeouts: 0, measured: 0,
    maxQueueMs: 0, maxWorkerWaitMs: null, maxWorkerExecutionMs: null, maxDeliveryMs: null,
  };
}
