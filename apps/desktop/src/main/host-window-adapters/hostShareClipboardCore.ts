const SHARE_PATH_RE = /^\/s\/[A-Za-z0-9_-]{32}$/;
const MAX_GRANTS_PER_SENDER = 64;

export interface ShareClipboardFrame {
  readonly frameToken?: string;
  readonly parent?: ShareClipboardFrame | null;
  readonly detached?: boolean;
  isDestroyed?(): boolean;
}

export interface ShareClipboardSender {
  readonly mainFrame?: ShareClipboardFrame | null;
  isDestroyed?(): boolean;
}

export interface ShareClipboardEvent {
  readonly sender?: ShareClipboardSender | null;
  readonly senderFrame?: ShareClipboardFrame | null;
}

export interface HostShareClipboardScope {
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}

interface ShareGrant {
  readonly frame: ShareClipboardFrame;
  readonly frameToken?: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly generation: number;
}

const grantsBySender = new WeakMap<ShareClipboardSender, Map<string, ShareGrant>>();
let clearGeneration = 0;

export function isMarketSharePrepareChannel(channel: string): boolean {
  return channel === 'plugin-market:prepare-share' || channel === 'plugin-market:prepare-local-share';
}

export function isValidHostShareUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.href !== value || parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (!SHARE_PATH_RE.test(parsed.pathname)) return false;
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
}

function isLiveSenderFrame(sender: ShareClipboardSender, frame: ShareClipboardFrame): boolean {
  try {
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return false;
    if (frame.detached === true) return false;
    if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) return false;
    if (frame.parent !== undefined && frame.parent !== null) return false;
    if (sender.mainFrame !== undefined && sender.mainFrame !== frame) return false;
    return true;
  } catch {
    return false;
  }
}

export function recordHostIssuedShareUrl(
  event: ShareClipboardEvent,
  url: unknown,
  scope: HostShareClipboardScope,
): boolean {
  const sender = event.sender;
  const frame = event.senderFrame;
  if (!sender || !frame || !isValidHostShareUrl(url) || scope.signal.aborted) return false;
  if (!isLiveSenderFrame(sender, frame)) return false;
  try {
    if (!scope.isCurrent()) return false;
  } catch {
    return false;
  }
  let entries = grantsBySender.get(sender);
  if (!entries) {
    entries = new Map();
    grantsBySender.set(sender, entries);
  }
  const grant: ShareGrant = {
    frame,
    frameToken: frame.frameToken,
    signal: scope.signal,
    isCurrent: scope.isCurrent,
    generation: clearGeneration,
  };
  entries.delete(url);
  entries.set(url, grant);
  while (entries.size > MAX_GRANTS_PER_SENDER) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  scope.signal.addEventListener('abort', () => {
    const current = grantsBySender.get(sender);
    if (current?.get(url) === grant) {
      current.delete(url);
      if (current.size === 0) grantsBySender.delete(sender);
    }
  }, { once: true });
  return true;
}

export function isHostIssuedShareUrlForEvent(event: ShareClipboardEvent, text: string): boolean {
  const sender = event.sender;
  const frame = event.senderFrame;
  if (!sender || !frame || !text) return false;
  const entries = grantsBySender.get(sender);
  const grant = entries?.get(text);
  if (!grant) return false;
  const drop = () => {
    if (entries?.get(text) === grant) {
      entries.delete(text);
      if (entries.size === 0) grantsBySender.delete(sender);
    }
    return false;
  };
  if (grant.generation !== clearGeneration || grant.signal.aborted) return drop();
  if (grant.frame !== frame || !isLiveSenderFrame(sender, frame)) return drop();
  if (grant.frameToken !== undefined && frame.frameToken !== grant.frameToken) return drop();
  try {
    if (!grant.isCurrent()) return drop();
  } catch {
    return drop();
  }
  return true;
}

export function clearHostIssuedShareUrls(): void {
  clearGeneration += 1;
}
