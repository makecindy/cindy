import { EventEmitter } from 'node:events';

import type {
  IMCardActionEvent,
  IMMessageEvent,
  IMStatus,
} from '../types.js';
import type { FeishuStatusUpdate } from './internal-types.js';
import { getScope } from './moduleScope.js';

import type { FeishuTaskCardAction } from './taskCardAction.js';

export interface FeishuChannelEvents {
  taskCard: (event: FeishuTaskCardAction) => void;
  status: (update: FeishuStatusUpdate) => void;
  conflict: (payload: { appId: string }) => void;
  message: (event: IMMessageEvent) => void;
  cardAction: (event: IMCardActionEvent) => void;
  imStatus: (status: IMStatus) => void;
}

export class FeishuEventBus extends EventEmitter {
  override on<K extends keyof FeishuChannelEvents>(
    event: K,
    listener: FeishuChannelEvents[K],
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }
  override off<K extends keyof FeishuChannelEvents>(
    event: K,
    listener: FeishuChannelEvents[K],
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }
  override emit<K extends keyof FeishuChannelEvents>(
    event: K,
    ...args: Parameters<FeishuChannelEvents[K]>
  ): boolean {
    return super.emit(event, ...args);
  }
}

export const feishuEvents = {
  on<K extends keyof FeishuChannelEvents>(event: K, listener: FeishuChannelEvents[K]): FeishuEventBus {
    return getScope().events.on(event, listener);
  },
  off<K extends keyof FeishuChannelEvents>(event: K, listener: FeishuChannelEvents[K]): FeishuEventBus {
    return getScope().events.off(event, listener);
  },
  emit<K extends keyof FeishuChannelEvents>(
    event: K,
    ...args: Parameters<FeishuChannelEvents[K]>
  ): boolean {
    return getScope().events.emit(event, ...args);
  },
  removeAllListeners(event?: keyof FeishuChannelEvents): FeishuEventBus {
    return getScope().events.removeAllListeners(event);
  },
  listenerCount(event: keyof FeishuChannelEvents): number {
    return getScope().events.listenerCount(event);
  },
};
