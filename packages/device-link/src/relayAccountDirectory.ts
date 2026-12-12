import { isRelayPublicKey } from './selfHostedRelayAuth.js';
import { normalizeRelayBaseUrl, parseRelayJoinLink } from './selfHostedRelay.js';

export const RELAY_OFFERS_PREFERENCE = 'relay.offers.v1';
export const RELAY_JOIN_PREFERENCE = 'relay.join.v1';
export const RELAY_ACCOUNT_JOIN_TTL_MS = 10 * 60 * 1000;
export const RELAY_ACCOUNT_INVITE_WAIT_MS = 45 * 1000;
export const RELAY_ACCOUNT_ACK_WAIT_MS = 12 * 1000;

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const RELAY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ENTRIES = 32;

export type RelayAccountOfferKind = 'server' | 'host' | 'shared';

export interface RelayAccountOffer {
  ownerDeviceId: string;
  ownerDeviceName: string;
  relayId: string;
  name: string;
  baseUrl: string;
  ownerPublicKey: string;
  kind: RelayAccountOfferKind;
  sharedBy?: string | null;
  updatedAt: number;
}

export interface RelayAccountJoinRequest {
  requestId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  relayId: string;
  ownerDeviceId: string;
  publicKey: string;
  createdAt: number;
}

export type RelayAccountInviteError = 'RELAY_UNAVAILABLE';

export interface RelayAccountJoinInvite {
  requestId: string;
  relayId: string;
  link?: string;
  error?: RelayAccountInviteError;
  pending?: true;
  expiresAt: number;
}

export interface RelayAccountJoinBoard {
  requests: Record<string, RelayAccountJoinRequest>;
  invites: Record<string, RelayAccountJoinInvite>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() && value.length <= max ? value : null;
}

function time(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function parseOffer(ownerDeviceId: string, raw: unknown): RelayAccountOffer | null {
  if (!ID_PATTERN.test(ownerDeviceId) || !isRecord(raw)) return null;
  const ownerDeviceName = text(raw.ownerDeviceName, 128);
  const relayId = typeof raw.relayId === 'string' && RELAY_ID_PATTERN.test(raw.relayId) ? raw.relayId : null;
  const name = text(raw.name, 64);
  const baseUrl = typeof raw.baseUrl === 'string' ? normalizeRelayBaseUrl(raw.baseUrl) : null;
  const kind = raw.kind === 'server' || raw.kind === 'host' || raw.kind === 'shared' ? raw.kind : null;
  const updatedAt = time(raw.updatedAt);
  if (!ownerDeviceName || !relayId || !name || !baseUrl || !kind || !updatedAt || !isRelayPublicKey(raw.ownerPublicKey)) return null;
  return {
    ownerDeviceId, ownerDeviceName, relayId, name, baseUrl, ownerPublicKey: raw.ownerPublicKey, kind,
    ...(kind === 'shared' ? { sharedBy: text(raw.sharedBy, 64) } : {}),
    updatedAt,
  };
}

export function parseRelayAccountOffers(value: unknown): RelayAccountOffer[] {
  const offers = isRecord(value) && value.v === 1 && isRecord(value.offers) ? value.offers : {};
  return Object.entries(offers)
    .slice(0, MAX_ENTRIES)
    .flatMap(([deviceId, raw]) => {
      const offer = parseOffer(deviceId, raw);
      return offer ? [offer] : [];
    });
}

export function withRelayAccountOffer(
  value: unknown,
  ownerDeviceId: string,
  offer: Omit<RelayAccountOffer, 'ownerDeviceId' | 'updatedAt'> | null,
  now: number,
): { v: 1; offers: Record<string, Omit<RelayAccountOffer, 'ownerDeviceId'>> } {
  const offers: Record<string, Omit<RelayAccountOffer, 'ownerDeviceId'>> = {};
  for (const item of parseRelayAccountOffers(value)) {
    if (item.ownerDeviceId === ownerDeviceId) continue;
    const { ownerDeviceId: _id, ...rest } = item;
    offers[item.ownerDeviceId] = rest;
  }
  if (offer) offers[ownerDeviceId] = { ...offer, updatedAt: now };
  return { v: 1, offers };
}

function parseRequest(deviceId: string, raw: unknown): RelayAccountJoinRequest | null {
  if (!ID_PATTERN.test(deviceId) || !isRecord(raw)) return null;
  const requestId = typeof raw.requestId === 'string' && RELAY_ID_PATTERN.test(raw.requestId) ? raw.requestId : null;
  const deviceName = text(raw.deviceName, 128);
  const platform = text(raw.platform, 32);
  const relayId = typeof raw.relayId === 'string' && RELAY_ID_PATTERN.test(raw.relayId) ? raw.relayId : null;
  const ownerDeviceId = typeof raw.ownerDeviceId === 'string' && ID_PATTERN.test(raw.ownerDeviceId) ? raw.ownerDeviceId : null;
  const createdAt = time(raw.createdAt);
  if (!requestId || !deviceName || !platform || !relayId || !ownerDeviceId || !createdAt || !isRelayPublicKey(raw.publicKey)) return null;
  return { requestId, deviceId, deviceName, platform, relayId, ownerDeviceId, publicKey: raw.publicKey, createdAt };
}

function parseInvite(raw: unknown): RelayAccountJoinInvite | null {
  if (!isRecord(raw)) return null;
  const requestId = typeof raw.requestId === 'string' && RELAY_ID_PATTERN.test(raw.requestId) ? raw.requestId : null;
  const relayId = typeof raw.relayId === 'string' && RELAY_ID_PATTERN.test(raw.relayId) ? raw.relayId : null;
  const expiresAt = time(raw.expiresAt);
  if (!requestId || !relayId || !expiresAt) return null;
  if (raw.error === 'RELAY_UNAVAILABLE') return { requestId, relayId, error: raw.error, expiresAt };
  if (raw.pending === true && raw.link === undefined) return { requestId, relayId, pending: true, expiresAt };
  const link = typeof raw.link === 'string' ? parseRelayJoinLink(raw.link) : null;
  return link ? { requestId, relayId, link: raw.link as string, expiresAt } : null;
}

export function parseRelayAccountJoinBoard(value: unknown, now: number): RelayAccountJoinBoard {
  const board: RelayAccountJoinBoard = { requests: {}, invites: {} };
  if (!isRecord(value) || value.v !== 1) return board;
  const requests = isRecord(value.requests) ? Object.entries(value.requests).slice(0, MAX_ENTRIES) : [];
  for (const [deviceId, raw] of requests) {
    const request = parseRequest(deviceId, raw);
    if (request && request.createdAt + RELAY_ACCOUNT_JOIN_TTL_MS > now) board.requests[deviceId] = request;
  }
  const invites = isRecord(value.invites) ? Object.entries(value.invites).slice(0, MAX_ENTRIES) : [];
  for (const [deviceId, raw] of invites) {
    const invite = ID_PATTERN.test(deviceId) ? parseInvite(raw) : null;
    if (invite && invite.expiresAt > now) board.invites[deviceId] = invite;
  }
  return board;
}

export function serializeRelayAccountJoinBoard(board: RelayAccountJoinBoard): { v: 1 } & RelayAccountJoinBoard {
  return { v: 1, requests: board.requests, invites: board.invites };
}
