import { createHash, type KeyObject } from 'node:crypto';
import path from 'node:path';
import type { RegionalReceipt } from './regionalOwnershipCore.js';
import type { WechatChannelSettingsState } from '../savedSettingsProjections.js';
import { CROSS_PROCESS_CLOCK_SKEW_MS } from '../maker-ipc/writableDirectoryPickerGrant.js';

const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts), 'utf8').digest('hex');
export function regionalDesktopId(instance: string, key: KeyObject) {
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw new Error('Invalid window key');
  return 'im-v1:' + hash(instance, key.export({ type: 'spki', format: 'der' }).toString('base64url'));
}
export const regionalConnectionId = (stream: string, document: string, ticket: string) => hash(stream, document, ticket);
export const regionalReceiptConnection = (connection: string) => hash(connection);

type Drain = readonly [move: string, epoch: number, generation: number];
export type RegionalCommand = {
  realm: 'cn' | 'global'; profile: string; operationId: string; epoch: number; preflight?: true;
} & (
  | { operation: 'query' | 'active' | 'abort' | 'prepare' | 'wx.pick' | 'wx.settings'; payload: readonly [] }
  | { operation: 'take'; payload: readonly [] | Drain }
  | { operation: 'drained'; payload: Drain }
  | { operation: 'wx.begin' | 'wx.cancel' | 'wx.discard' | 'wx.query'; payload: readonly [string] }
  | { operation: 'wx.next'; payload: readonly [string, number] }
  | { operation: 'wx.ack'; payload: readonly [string, number, string, boolean] }
  | { operation: 'wx.commit'; payload: readonly [string, string, string, readonly string[]] }
);
export type RegionalRequest = RegionalCommand & {
  version: 2; requestId: string; expiresAt: number; peerInstance: string; documentTicket: string;
  owner: { dataOwnerId: string; ownerGeneration: number };
};
export type RegionalFrame = {
  instanceId: string; streamId: string; documentId: string; connectionGeneration: number; connectionId: string;
};
type Fields = Record<string, unknown>;
function exact(value: unknown, fields: string): value is Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = fields.split(' ');
  return keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key));
}
const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const id = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
const count = (v: unknown, min = 1): v is number => Number.isSafeInteger(v) && !Object.is(v, -0) && (v as number) >= min;
const directory = (v: unknown) => typeof v === 'string' && !v.includes('\0') && path.isAbsolute(v);
function payloadValid(b: Fields, generation: number) {
  const p = b.payload;
  if (!Array.isArray(p)) return false;
  const [first, second, third, last] = p;
  switch (b.operation) {
    case 'query': case 'active': case 'abort': case 'prepare': case 'wx.pick': case 'wx.settings': return !p.length;
    case 'take': return !p.length || (p.length === 3 && id(first) && first !== b.operationId
      && count(second) && second + 1 === b.epoch && count(third, 0) && third === generation);
    case 'drained': return p.length === 3 && first === b.operationId && second === b.epoch && count(third, 0) && third === generation;
    case 'wx.begin': case 'wx.cancel': case 'wx.discard': return p.length === 1 && uuid(first);
    case 'wx.query': return p.length === 1 && uuid(first) && first !== b.requestId;
    case 'wx.next': return p.length === 2 && uuid(first) && count(second, 0);
    case 'wx.ack': return p.length === 4 && uuid(first) && count(second) && uuid(third) && typeof last === 'boolean';
    case 'wx.commit': return p.length === 4 && uuid(first) && directory(second) && directory(third)
      && Array.isArray(last) && last.length > 0 && last.length <= 1024
      && last.every(key => typeof key === 'string' && /^\d+:\d+$/.test(key));
    default: return false;
  }
}
export function isRegionalRequest(b: Fields): b is Fields & RegionalRequest {
  const preflight = Object.hasOwn(b, 'preflight');
  return exact(b, 'version requestId expiresAt peerInstance documentTicket owner realm profile operation operationId epoch payload'
    + (preflight ? ' preflight' : '')) && b.version === 2 && uuid(b.requestId) && count(b.expiresAt)
    && uuid(b.documentTicket) && typeof b.peerInstance === 'string' && /^im-v1:[a-f0-9]{64}$/.test(b.peerInstance)
    && exact(b.owner, 'dataOwnerId ownerGeneration') && typeof b.owner.dataOwnerId === 'string'
    && !!b.owner.dataOwnerId && b.owner.dataOwnerId.trim() === b.owner.dataOwnerId && count(b.owner.ownerGeneration, 0)
    && (b.realm === 'cn' || b.realm === 'global') && directory(b.profile) && id(b.operationId) && count(b.epoch)
    && (!preflight || (b.operation === 'query' && b.preflight === true)) && payloadValid(b, b.owner.ownerGeneration);
}
export function regionalSigningBytes(f: RegionalFrame, b: RegionalRequest) {
  return Buffer.from(JSON.stringify(['cindy-im-control', 2, f.instanceId, f.streamId, f.documentId,
    f.connectionGeneration, f.connectionId, b.owner.dataOwnerId, b.owner.ownerGeneration, b.realm, b.profile,
    b.peerInstance, b.operation, b.operationId, b.epoch, b.preflight === true, b.requestId, b.expiresAt, b.payload]), 'utf8');
}

export const regionalCapabilities = Object.freeze(['team-proof-v1', 'wx-auth-v1', 'wx-picker-v1'] as const);
const stages = ['idle', 'starting', 'pairReady', 'teamStarting', 'ready', 'degraded', 'failed'] as const;
type WriteResult = { ok: true } | { started: true } | { canceled: boolean; state: WechatChannelSettingsState }
  | { pickId: string; expiresAt: number };
type Result = RegionalReceipt | null | WechatChannelSettingsState | WriteResult
  | { seq: number; kind: 'waiting' | 'done' | 'failed' }
  | { seq: number; kind: 'open'; openId: string; url: string; expiresAt: number }
  | { status: 'pending' | 'committed' | 'failed' | 'unknown'; result?: WriteResult };
export type RegionalReply = { result: Result; capabilities?: readonly string[]; stage?: typeof stages[number]; proofAccepted?: boolean };

function settings(r: unknown) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
  const fields = r as Fields;
  if (!['version', 'workingDir', 'workingDirAvailable'].every(key => Object.hasOwn(fields, key))) return false;
  if (Object.keys(fields).some(key => !['version', 'workingDir', 'workingDirAvailable', 'companionBotId', 'syncDesktopReplies', 'longTaskProcessingNotice'].includes(key))) return false;
  return fields.version === 1 && (fields.workingDir === null || directory(fields.workingDir))
    && typeof fields.workingDirAvailable === 'boolean'
    && (fields.companionBotId === undefined || id(fields.companionBotId))
    && (fields.syncDesktopReplies === undefined || typeof fields.syncDesktopReplies === 'boolean')
    && (fields.longTaskProcessingNotice === undefined || typeof fields.longTaskProcessingNotice === 'boolean');
}
function writeResult(op: string, r: unknown, now: number): boolean {
  switch (op) {
    case 'wx.begin': return exact(r, 'started') && r.started === true;
    case 'wx.ack': case 'wx.cancel': return exact(r, 'ok') && r.ok === true;
    case 'wx.pick': return exact(r, 'pickId expiresAt') && uuid(r.pickId) && count(r.expiresAt)
      && r.expiresAt > now && r.expiresAt <= now + 120_000 + CROSS_PROCESS_CLOCK_SKEW_MS;
    case 'wx.commit': case 'wx.discard': return exact(r, 'canceled state') && r.canceled === (op === 'wx.discard') && settings(r.state);
    default: return false;
  }
}
function wechatResult(b: RegionalRequest, r: unknown, now: number) {
  switch (b.operation) {
    case 'wx.settings': return settings(r);
    case 'wx.query': return exact(r, 'status') ? ['pending', 'failed', 'unknown', 'committed'].some(s => r.status === s)
      : exact(r, 'status result') && r.status === 'committed'
        && ['wx.begin', 'wx.cancel', 'wx.pick', 'wx.commit', 'wx.discard'].some(op => writeResult(op, r.result, now));
    case 'wx.next': {
      if (exact(r, 'seq kind')) return count(r.seq) && ['waiting', 'done', 'failed'].some(k => k === r.kind);
      if (!exact(r, 'seq kind openId url expiresAt') || r.kind !== 'open' || !uuid(r.openId)
        || !count(r.seq) || r.seq <= b.payload[1] || !count(r.expiresAt)
        || r.expiresAt <= now || r.expiresAt > now + 30_000 + CROSS_PROCESS_CLOCK_SKEW_MS
        || typeof r.url !== 'string' || !URL.canParse(r.url)) return false;
      const u = new URL(r.url);
      return u.protocol === 'https:' && !u.username && !u.password && /(^|\.)weixin\.qq\.com$/.test(u.hostname);
    }
    default: return writeResult(b.operation, r, now);
  }
}
export function validRegionalReply(f: RegionalFrame, b: RegionalRequest, reply: unknown, now = Date.now()): reply is RegionalReply {
  if (b.operation === 'query') {
    if (!exact(reply, 'result capabilities stage proofAccepted') || typeof reply.proofAccepted !== 'boolean'
      || !stages.some(s => reply.stage === s) || !Array.isArray(reply.capabilities)
      || !reply.capabilities.every(c => regionalCapabilities.includes(c))
      || new Set(reply.capabilities).size !== reply.capabilities.length
      || (b.preflight && reply.capabilities.length !== regionalCapabilities.length)) return false;
  } else if (!exact(reply, 'result')) return false;
  const r = reply.result;
  if (b.operation.startsWith('wx.')) return wechatResult(b, r, now);
  if (r === null) return b.operation === 'query';
  return exact(r, 'operationId epoch phase generation source target holder connection')
    && r.operationId === b.operationId && r.generation === b.owner.ownerGeneration
    && count(r.epoch) && r.epoch === b.epoch + Number(b.operation === 'prepare')
    && ['prepare', 'drained', 'take', 'active', 'abort'].some(p => r.phase === p)
    && (r.holder === 'host' || r.holder === 'desktop') && r.connection === regionalReceiptConnection(f.connectionId)
    && ((r.source === b.peerInstance && r.target === f.instanceId) || (r.target === b.peerInstance && r.source === f.instanceId));
}

function clampWechatResult(operation: RegionalRequest['operation'], r: Result, now: number): Result {
  if (!r || typeof r !== 'object') return r;
  if (operation === 'wx.pick' && 'pickId' in r && 'expiresAt' in r) {
    return { ...r, expiresAt: Math.min(r.expiresAt, now + 120_000) };
  }
  if (operation === 'wx.next' && 'kind' in r && r.kind === 'open') {
    return { ...r, expiresAt: Math.min(r.expiresAt, now + 30_000) };
  }
  if (operation === 'wx.query' && 'status' in r && r.status === 'committed' && r.result && 'pickId' in r.result && 'expiresAt' in r.result) {
    return { ...r, result: { ...r.result, expiresAt: Math.min(r.result.expiresAt, now + 120_000) } };
  }
  return r;
}

export function decodeRegionalResponse(f: RegionalFrame, b: RegionalRequest, body: unknown, now = Date.now()): RegionalReply {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { instance, document, operationId, requestId, epoch, ...reply } = body as Fields;
    if (instance === f.instanceId && document === f.documentId && operationId === b.operationId
      && requestId === b.requestId && epoch === b.epoch && validRegionalReply(f, b, reply, now)) {
      return b.operation.startsWith('wx.')
        ? { ...reply, result: clampWechatResult(b.operation, reply.result, now) }
        : reply;
    }
  }
  throw new Error('Regional control response mismatch');
}
