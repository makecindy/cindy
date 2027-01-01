import { AsyncLocalStorage } from 'node:async_hooks';

import type { IMHost, IMMessageEvent } from '../types.js';
import { defaultLogger, type Logger } from '../logger.js';
import { FeishuEventBus } from './events.js';
import type { FeishuRequestGuard } from './restHttp.js';

export interface FeishuScopeOptions {
  host: IMHost | null;
  log?: Logger;
  secretKeyPrefix?: string;
  ipc?: boolean;
  directTopics?: () => boolean;
  guests?: boolean | ((chatId: string) => boolean);
  prepareGuests?: () => Promise<void>;
  shouldAnnounceLifecycle?: () => boolean;
  redactRestErrors?: boolean;
  requestGuard?: FeishuRequestGuard;
}

export interface FeishuScope {
  host: IMHost | null;
  log: Logger;
  scheduledTopicUpgrade: boolean;
  readonly secretKeyPrefix: string;
  readonly ipc: boolean;
  directTopics?: () => boolean;
  guestsFor(chatId: string): boolean;
  readonly prepareGuests?: () => Promise<void>;
  readonly shouldAnnounceLifecycle?: () => boolean;
  readonly redactRestErrors?: boolean;
  readonly requestGuard?: FeishuRequestGuard;
  readonly events: FeishuEventBus;
  readonly slots: Map<symbol, unknown>;
  admitInbound?: (event: IMMessageEvent) => Promise<boolean>;
}

const als = new AsyncLocalStorage<FeishuScope>();
let defaultScope: FeishuScope | null = null;

export function createFeishuScope(options: FeishuScopeOptions): FeishuScope {
  return {
    host: options.host,
    scheduledTopicUpgrade: false,
    log: options.log ?? defaultLogger('im:feishu'),
    secretKeyPrefix: options.secretKeyPrefix ?? '',
    ipc: options.ipc !== false,
    guestsFor: (chatId) => {
      const guests = options.guests;
      if (typeof guests !== 'function') return guests === true;
      try {
        return guests(chatId) === true;
      } catch {
        return false;
      }
    },
    prepareGuests: options.prepareGuests,
    directTopics: options.directTopics,
    shouldAnnounceLifecycle: options.shouldAnnounceLifecycle,
    redactRestErrors: options.redactRestErrors,
    requestGuard: options.requestGuard,
    events: new FeishuEventBus(),
    slots: new Map(),
  };
}

export function registerDefaultScope(scope: FeishuScope): void {
  defaultScope = scope;
}

export function getScope(): FeishuScope {
  const active = als.getStore();
  if (active) return active;
  if (!defaultScope) defaultScope = createFeishuScope({ host: null });
  return defaultScope;
}

export function runInScope<T>(scope: FeishuScope, fn: () => T): T {
  return als.run(scope, fn);
}

export function bindScope<A extends unknown[], R>(
  scope: FeishuScope,
  fn: (...args: A) => R,
): (...args: A) => R {
  return (...args: A) => als.run(scope, () => fn(...args));
}

export function scopeSlot<T>(key: symbol, create: () => T): T {
  const scope = getScope();
  const existing = scope.slots.get(key);
  if (existing !== undefined) return existing as T;
  const created = create();
  scope.slots.set(key, created);
  return created;
}

export function setHost(host: IMHost, log: Logger): void {
  const scope = getScope();
  scope.host = host;
  scope.log = log;
}

export function getHost(): IMHost {
  const host = getScope().host;
  if (!host) {
    throw new Error('FeishuIM not initialized — call createFeishuIM(host) first');
  }
  return host;
}

export function getLog(): Logger {
  return getScope().log;
}

export function makeScopedLogger(scope: string): Logger {
  const host = getScope().host;
  return host?.createLogger?.(`im:feishu:${scope}`) ?? defaultLogger(`im:feishu:${scope}`);
}
