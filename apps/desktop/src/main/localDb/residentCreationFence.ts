import { AsyncLocalStorage } from 'node:async_hooks';

export interface ResidentCreationFence {
  scheduleId: string;
  generation: number;
  signal?: AbortSignal;
}

export const residentCreationFence = new AsyncLocalStorage<ResidentCreationFence>();
