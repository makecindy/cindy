import { throwIpcError } from '../utils/ipcValidate.js';

type ReplyKind = 'picker' | 'form' | 'forge';
interface PendingReply { kind: ReplyKind; current(): boolean; expires: number }

export function createPluginWindowReplies(now = Date.now) {
  const pending = new WeakMap<object, Map<string, PendingReply>>();
  return {
    issue(document: object, kind: ReplyKind, requestId: string, current: () => boolean, timeout: number) {
      const requests = pending.get(document) ?? new Map<string, PendingReply>();
      const time = now();
      for (const [id, entry] of requests) if (entry.expires <= time) requests.delete(id);
      requests.set(requestId, { kind, current, expires: time + timeout });
      pending.set(document, requests);
    },
    permits(document: object | null, kind: ReplyKind, id: string) {
      const entry = document && pending.get(document)?.get(id);
      return !!entry && entry.kind === kind && entry.expires > now() && entry.current();
    },
    consume(document: object | null, kind: ReplyKind, requestId: string): boolean {
      const requests = document && pending.get(document);
      const entry = requests?.get(requestId);
      if (!entry || entry.kind !== kind) return false;
      requests!.delete(requestId);
      return entry.expires > now() && entry.current();
    },
  };
}

export function panelSlotToken(raw: unknown, name: string, maxLength = 128): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > maxLength)
    throwIpcError('INVALID_PARAMS', `${name} must be a non-empty string`);
  return raw;
}

export async function acquireDocumentPanelSlot<T extends { acquired: boolean; token: string | null }>(
  current: () => boolean, acquire: () => Promise<T>, release: (token: string) => void,
) {
  if (!current()) return { acquired: false, token: null };
  const grant = await acquire();
  if (current()) return grant;
  if (grant.acquired && grant.token) release(grant.token);
  return { acquired: false, token: null };
}

export function releaseDocumentPanelSlot(current: () => boolean, release: () => boolean) {
  return { released: current() && release() };
}

type WindowReplyChannel = 'ghosts:model-picker:resolve' | 'ghosts:form:resolve' | 'forge-oidc-install:resolve-confirm';
export interface WindowReplyTarget {
  document: object | null;
  replies: ReturnType<typeof createPluginWindowReplies>;
  picker(id: string, route: unknown, options?: { cleared?: boolean; decisionChoice?: unknown }): Promise<{ handled: boolean; accepted: boolean }>;
  form(id: string, answer: unknown): boolean;
  forge(id: string, confirmed: boolean): boolean;
}

export async function resolvePluginWindowReply(channel: WindowReplyChannel, raw: unknown, target: WindowReplyTarget) {
  const p = raw as { requestId?: unknown; route?: unknown; cleared?: unknown; decisionChoice?: unknown; answer?: unknown; confirmed?: unknown } | null;
  const id = p?.requestId;
  if (!p || typeof id !== 'string' || !id || id.length > 128) throwIpcError('INVALID_PARAMS', 'Invalid plugin window response');
  if (channel === 'ghosts:model-picker:resolve') {
    if (!target.replies.permits(target.document, 'picker', id)) return { handled: false, accepted: false };
    const options = p.cleared === true || p.decisionChoice !== undefined ? {
      ...(p.cleared === true ? { cleared: true } : {}), ...(p.decisionChoice !== undefined ? { decisionChoice: p.decisionChoice } : {}),
    } : undefined;
    return target.picker(id, p.route, options);
  }
  if (channel === 'ghosts:form:resolve')
    return { handled: target.replies.consume(target.document, 'form', id) && target.form(id, p.answer) };
  if (typeof p.confirmed !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid Forge OIDC install confirmation');
  return { handled: target.replies.consume(target.document, 'forge', id) && target.forge(id, p.confirmed) };
}
