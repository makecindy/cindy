import {
  compareMcpAppRetention,
  MCP_APP_HIDDEN_CARD_KEEP_MS,
  MCP_APP_HIDDEN_PAGE_KEEP_MS,
  MCP_APP_OFFSCREEN_KEEP_MS,
  MCP_APP_WINDOW_RETENTION_LIMIT,
  type McpAppRetentionOrder,
} from './mcpApps';

const DESKTOP_PLUGIN_RETENTION_LIMIT = 2;

export interface McpAppRetentionEntry<Owner = string> extends McpAppRetentionOrder {
  readonly viewId: string;
  readonly caller: string;
  readonly owner: Owner;
  readonly mount?: object;
  readonly generation: number;
  readonly windowHidden: boolean;
  readonly expiresAt: number;
}

type RetentionView<Owner> = Pick<McpAppRetentionEntry<Owner>, 'viewId' | 'caller' | 'owner' | 'mount' | 'generation' | 'lastInteractionAt'>;
type Pool<Owner = string> = readonly McpAppRetentionEntry<Owner>[];

function entryFor<Owner>(view: RetentionView<Owner>, offscreenSince: number, windowHidden: boolean, resource: boolean): McpAppRetentionEntry<Owner> {
  const duration = !windowHidden ? MCP_APP_OFFSCREEN_KEEP_MS
    : resource ? MCP_APP_HIDDEN_PAGE_KEEP_MS : MCP_APP_HIDDEN_CARD_KEEP_MS;
  return { ...view, offscreenSince, expiresAt: offscreenSince + duration, windowHidden };
}

function insert<Owner>(pool: Pool<Owner>, entry: McpAppRetentionEntry<Owner>, desktop: boolean) {
  let retained = [...pool, entry];
  const evicted: McpAppRetentionEntry<Owner>[] = [];
  const evictOldest = (entries: Pool<Owner>) => {
    const oldest = [...entries].sort(compareMcpAppRetention)[0];
    evicted.push(oldest);
    retained = retained.filter(item => item !== oldest);
  };
  const sameWindow = desktop ? retained.filter(item => item.caller === entry.caller) : retained;
  if (sameWindow.length > MCP_APP_WINDOW_RETENTION_LIMIT) evictOldest(sameWindow);
  if (desktop && retained.length > DESKTOP_PLUGIN_RETENTION_LIMIT) evictOldest(retained);
  return { retained, evicted };
}

function decideWindowRetention<Owner>(pool: Pool<Owner>, view: RetentionView<Owner>, input: {
  now: number;
  windowVisible: boolean;
  regionVisible: boolean;
  intersecting: boolean;
  wasVisible: boolean;
  revealed: boolean;
  localPlugin: boolean;
  eligible: boolean;
  resource: boolean;
}) {
  const existing = pool.find(item => item.viewId === view.viewId && item.caller === view.caller &&
    item.owner === view.owner && item.mount === view.mount);
  const visible = input.windowVisible && input.regionVisible && input.intersecting;
  const hidden = !input.windowVisible && input.localPlugin && input.revealed && (input.wasVisible || !!existing);
  const canKeep = (input.wasVisible || !!existing) && input.eligible && input.regionVisible && !visible &&
    (input.windowVisible || hidden) && !(input.windowVisible && existing?.windowHidden);
  if (!canKeep) {
    return { visible, retained: pool.filter(item => item !== existing), evicted: [], suspend: undefined,
      offscreenBeforeHide: false };
  }
  if (existing) {
    return { visible, retained: pool, evicted: [], suspend: undefined,
      offscreenBeforeHide: hidden && !existing.windowHidden };
  }
  const entry = entryFor(view, input.now, hidden, input.resource);
  const decision = insert(pool, entry, false);
  return { visible, ...decision, suspend: decision.retained.includes(entry) ? hidden : undefined,
    offscreenBeforeHide: false };
}

function decideHostRetention<Owner>(pool: Pool<Owner>, view: RetentionView<Owner>, input: {
  now: number;
  offscreenSince: number;
  windowHidden: boolean;
  resource: boolean;
  plugin: boolean;
  suspended: boolean;
  hiddenSuspended: boolean;
  resuming: boolean;
  closing: boolean;
  waitingForThisCaller: boolean;
}): { retained: Pool<Owner>; evicted: Pool<Owner>; reply: 'keep-waiting' | 'evict' | 'resume' | 'invalid'; consumedWaiter: boolean } {
  if (!/^(?:renderer|window):/.test(view.caller) || !input.plugin || !input.suspended || input.resuming || input.closing)
    return { retained: pool, evicted: [], reply: 'resume', consumedWaiter: false };
  if (input.windowHidden && !input.hiddenSuspended)
    return { retained: pool, evicted: [], reply: 'evict', consumedWaiter: false };
  if (pool.some(item => item.viewId === view.viewId))
    return { retained: pool, evicted: [], reply: 'invalid', consumedWaiter: false };

  const evicted = pool.filter(item => item.owner !== view.owner || item.expiresAt <= input.now);
  const retained = pool.filter(item => item.owner === view.owner && item.expiresAt > input.now);
  const start = Math.min(input.offscreenSince, input.now);
  const entry = entryFor({ ...view, lastInteractionAt: Math.min(view.lastInteractionAt, start) },
    start, input.windowHidden, input.resource);
  if (input.waitingForThisCaller || entry.expiresAt <= input.now)
    return { retained, evicted: [...evicted, entry], reply: 'evict', consumedWaiter: input.waitingForThisCaller };

  const decision = insert(retained, entry, true);
  return { retained: decision.retained, evicted: [...evicted, ...decision.evicted],
    reply: decision.retained.includes(entry) ? 'keep-waiting' : 'evict', consumedWaiter: false };
}

type WindowRetentionInput = Parameters<typeof decideWindowRetention>[2];
export type McpAppRetentionVisibility = Readonly<Omit<WindowRetentionInput, 'now'>>;
type HostRetentionInput = Parameters<typeof decideHostRetention>[2];
type RetentionInput = { layer: 'window' } & WindowRetentionInput | { layer: 'host' } & HostRetentionInput;

export function decideMcpAppRetention(pool: Pool, view: RetentionView<string>, input: { layer: 'window' } & WindowRetentionInput): ReturnType<typeof decideWindowRetention<string>>;
export function decideMcpAppRetention<Owner>(pool: Pool<Owner>, view: RetentionView<Owner>, input: { layer: 'host' } & HostRetentionInput): ReturnType<typeof decideHostRetention<Owner>>;
export function decideMcpAppRetention(pool: Pool<unknown>, view: RetentionView<unknown>, input: RetentionInput) {
  return input.layer === 'window' ? decideWindowRetention(pool, view, input) : decideHostRetention(pool, view, input);
}

export function decideMcpAppViewSlot<Owner>(pool: Pool<Owner>, input: {
  owner: Owner;
  caller: string;
  mountedForCaller: number;
  waiting: boolean;
}): { admission: 'open' | 'reject' | 'queue'; evict?: McpAppRetentionEntry<Owner> } {
  const limit = input.caller.startsWith('device:') ? 4 : 16;
  if (input.mountedForCaller < limit) return { admission: 'open' };
  if (!input.waiting) return { admission: 'reject' };
  const evict = [...pool].filter(item => item.caller === input.caller && item.owner === input.owner)
    .sort(compareMcpAppRetention)[0];
  return { admission: 'queue', evict };
}

export function finishMcpAppRetention(pool: Pool, signal: {
  viewId: string;
  owner: string;
  generation: number;
  event: 'timer' | 'host-eviction' | 'host-unavailable' | 'hidden-activity';
  now: number;
}): { retained: Pool; close?: { entry: McpAppRetentionEntry; retainedHandshake: boolean } } {
  const entry = pool.find(item => item.viewId === signal.viewId && item.owner === signal.owner && item.generation === signal.generation);
  if (!entry || (signal.event === 'timer' && signal.now < entry.expiresAt) ||
      (signal.event === 'hidden-activity' && !entry.windowHidden)) return { retained: pool };
  return {
    retained: pool.filter(item => item !== entry),
    close: { entry, retainedHandshake: entry.windowHidden && (signal.event === 'timer' || signal.event === 'host-eviction') },
  };
}

export interface McpAppRetainedClose {
  readonly generation: number;
  readonly owner: string;
  readonly deadline: number;
  readonly teardownId: string | number;
  readonly saved: boolean;
  readonly released: boolean;
}

export function decideMcpAppRetainedClose(close: McpAppRetainedClose, signal: {
  generation: number;
  owner: string;
  now: number;
  event: 'save' | 'reply' | 'timeout' | 'dispose';
  replyId?: string | number;
}): { close: McpAppRetainedClose; save: boolean; release: boolean } {
  let save = false;
  let release = false;
  if (!close.released && signal.generation === close.generation) {
    if (signal.event === 'dispose' || (signal.event === 'timeout' && signal.now >= close.deadline)) release = true;
    else if (signal.owner === close.owner) {
      save = signal.event === 'save' && !close.saved;
      release = signal.event === 'reply' && signal.replyId === close.teardownId;
    }
  }
  return { close: save ? { ...close, saved: true } : release ? { ...close, released: true } : close, save, release };
}

export function chooseMcpAppSuspendedSave<T>(validSaves: readonly T[], retainedHandshake: boolean): T | undefined {
  return retainedHandshake ? undefined : validSaves.at(-1);
}
