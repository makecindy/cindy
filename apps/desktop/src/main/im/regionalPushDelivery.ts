export const REGIONAL_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'wecomBot:registration-status',
  'botImConnection:wecom-registration-status',
  'wecomBot:status-changed',
  'dingtalkBot:status-change',
  'dingtalkBot:owner-change',
  'wechatBot:state-changed',
]);

export const DOCUMENT_SCOPED_IM_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'feishuBot:registration-status',
]);

export const WECHAT_AUTHORIZATION_PUSH_CHANNEL = 'wechatBot:authorization-url';

export interface RegionalPushOwner {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
}

export interface RegionalPushContents {
  isDestroyed(): boolean;
}

export interface RegionalPushFrameTarget {
  readonly detached?: boolean;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

export interface RegionalPushDocumentTarget {
  readonly contents: RegionalPushContents;
  readonly frame: RegionalPushFrameTarget;
  pageGeneration(): number;
  watchGone(onGone: () => void): () => void;
}

export interface RegionalPushDeliveryPorts {
  owner(): RegionalPushOwner | null;
  boundaryPending(): boolean;
}

export interface RegionalPushRegistration {
  retire(): void;
}

interface Entry {
  readonly owner: RegionalPushOwner & { readonly dataOwnerId: string };
  readonly page: number;
  readonly target: RegionalPushDocumentTarget;
  retire(): void;
}

function ownerStamp(value: unknown): (RegionalPushOwner & { readonly dataOwnerId: string }) | null {
  if (!value || typeof value !== 'object') return null;
  const stamp = value as { dataOwnerId?: unknown; ownerGeneration?: unknown };
  if (typeof stamp.dataOwnerId !== 'string' || !stamp.dataOwnerId || !Number.isSafeInteger(stamp.ownerGeneration)) return null;
  return { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration as number };
}

function sameOwner(left: RegionalPushOwner, right: RegionalPushOwner | null): boolean {
  return !!right && left.dataOwnerId === right.dataOwnerId && left.ownerGeneration === right.ownerGeneration;
}

function alive(target: RegionalPushDocumentTarget): boolean {
  try {
    return !target.contents.isDestroyed() && !target.frame.isDestroyed() && target.frame.detached !== true;
  } catch {
    return false;
  }
}

export function createRegionalPushDelivery(
  ports: RegionalPushDeliveryPorts,
  channels: ReadonlySet<string> = REGIONAL_PUSH_CHANNELS,
) {
  const connections = new WeakMap<object, Map<string, Entry>>();
  const open = new Set<Map<string, Entry>>();
  let closed = false;

  function currentOwner(): RegionalPushOwner | null {
    if (ports.boundaryPending()) return null;
    return ports.owner();
  }

  function register(connection: object, document: string, stamp: unknown,
    target: RegionalPushDocumentTarget): RegionalPushRegistration | null {
    if (closed || !connection || typeof document !== 'string' || !document || !target) return null;
    const owner = ownerStamp(stamp);
    if (!owner || !sameOwner(owner, currentOwner()) || !alive(target)) return null;
    let page: number;
    try { page = target.pageGeneration(); } catch { return null; }
    let documents = connections.get(connection);
    if (documents?.has(document)) return null;
    if (!documents) { documents = new Map(); connections.set(connection, documents); }
    const map = documents;
    let unwatch = () => {};
    let retired = false;
    const entry: Entry = {
      owner,
      page,
      target,
      retire() {
        if (map.get(document) !== entry) return;
        retired = true;
        map.delete(document);
        if (!map.size) open.delete(map);
        unwatch();
      },
    };
    map.set(document, entry);
    open.add(map);
    try {
      unwatch = target.watchGone(() => entry.retire());
    } catch {
      entry.retire();
      return null;
    }
    if (retired) { unwatch(); return null; }
    return { retire: () => entry.retire() };
  }

  function receive(connection: object, frame: unknown): boolean {
    if (closed || !connection || !frame || typeof frame !== 'object') return false;
    const value = frame as { type?: unknown; channel?: unknown; payload?: unknown; document?: unknown; ownerStamp?: unknown };
    if (value.type !== 'plugin_push' || typeof value.channel !== 'string' || !channels.has(value.channel)) return false;
    if (typeof value.document !== 'string' || !value.payload || typeof value.payload !== 'object' || Array.isArray(value.payload)) return false;
    const stamp = ownerStamp(value.ownerStamp);
    if (!stamp) return false;
    const entry = connections.get(connection)?.get(value.document);
    if (!entry || !sameOwner(entry.owner, stamp) || !sameOwner(stamp, currentOwner())) return false;
    if (!alive(entry.target)) { entry.retire(); return false; }
    try {
      if (entry.target.pageGeneration() !== entry.page) { entry.retire(); return false; }
      entry.target.frame.send(value.channel, value.payload);
      return true;
    } catch {
      entry.retire();
      return false;
    }
  }

  function closeConnection(connection: object): void {
    const documents = connections.get(connection);
    if (!documents) return;
    for (const entry of [...documents.values()]) entry.retire();
    connections.delete(connection);
  }

  return {
    register,
    receive,
    closeConnection,
    close() {
      closed = true;
      for (const documents of [...open]) for (const entry of [...documents.values()]) entry.retire();
    },
    size() {
      let total = 0;
      for (const documents of open) total += documents.size;
      return total;
    },
  };
}

export type RegionalPushDelivery = ReturnType<typeof createRegionalPushDelivery>;
