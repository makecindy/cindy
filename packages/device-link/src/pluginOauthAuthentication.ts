import {
  PLUGIN_OAUTH_TTL_MS,
  oauthId,
  oauthGhostId,
  parsePluginOauthAction,
  type PluginOauthAction,
} from "./pluginOauth.js";

export const PLUGIN_OAUTH_CLOCK_SKEW_MS = 5_000;
export const PLUGIN_OAUTH_IDENTITY_TTL_MS = 60_000;

export class PluginOauthClockSkewError extends Error {
  constructor() {
    super("REMOTE_AUTH_CLOCK_SKEW");
    this.name = "PluginOauthClockSkewError";
  }
}

export function assertPluginOauthIdentityTime(
  identity: Pick<PluginOauthPeerIdentity, "observedAtMs" | "expiresAtMs">,
  now: number,
): void {
  if (identity.observedAtMs > now + PLUGIN_OAUTH_CLOCK_SKEW_MS)
    throw new PluginOauthClockSkewError();
  if (
    now - identity.observedAtMs > PLUGIN_OAUTH_IDENTITY_TTL_MS ||
    identity.expiresAtMs <= now ||
    identity.expiresAtMs > identity.observedAtMs + PLUGIN_OAUTH_IDENTITY_TTL_MS
  )
    throw new Error("OAUTH_IDENTITY_UNAVAILABLE");
}

export function pluginOauthIdentityDeadline(
  identity: Pick<PluginOauthPeerIdentity, "observedAtMs" | "expiresAtMs">,
  requestedAtMs: number,
  now: number,
): number {
  assertPluginOauthIdentityTime(identity, now);
  const deadline = Math.min(
    identity.expiresAtMs,
    requestedAtMs + PLUGIN_OAUTH_IDENTITY_TTL_MS,
  );
  if (deadline <= now) throw new Error("OAUTH_IDENTITY_UNAVAILABLE");
  return deadline;
}

export function pluginOauthControllerDeadline(
  expiresAtMs: number,
  startedAtMs: number,
  now: number,
): number {
  if (expiresAtMs > now + PLUGIN_OAUTH_TTL_MS + PLUGIN_OAUTH_CLOCK_SKEW_MS)
    throw new PluginOauthClockSkewError();
  const deadline = Math.min(expiresAtMs, startedAtMs + PLUGIN_OAUTH_TTL_MS);
  if (deadline <= now) throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
  return deadline;
}

export interface PluginOauthPublicIdentity {
  version: 1;
  publicKey: string;
  bootId: string;
}
export interface PluginOauthPeerIdentity extends PluginOauthPublicIdentity {
  realm: "cn" | "global";
  deviceId: string;
  membershipId: string;
  observedAtMs: number;
  expiresAtMs: number;
}
export interface PluginOauthHello {
  op: "hello";
  version: 3;
  nonce: string;
  publicKey: string;
  action: PluginOauthAction;
}
export interface PluginOauthHelloReply {
  version: 3;
  id: string;
  publicKey: string;
  bootId: string;
  ghostId: string;
  expiresAtMs: number;
  signature: string;
}
export function oauthExact(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(",") !== [...fields].sort().join(",")
  )
    throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
  return value as Record<string, unknown>;
}
export const oauthNonce = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
export const oauthPublicKey = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{59}$/.test(v);
export function parsePluginOauthPublicIdentity(
  value: unknown,
): PluginOauthPublicIdentity {
  const v = oauthExact(value, ["version", "publicKey", "bootId"]);
  if (v.version !== 1 || !oauthPublicKey(v.publicKey) || !oauthId(v.bootId))
    throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
  return v as unknown as PluginOauthPublicIdentity;
}
export function parsePluginOauthPeerIdentity(
  value: unknown,
): PluginOauthPeerIdentity {
  const v = oauthExact(value, [
    "version",
    "publicKey",
    "bootId",
    "realm",
    "deviceId",
    "membershipId",
    "observedAtMs",
    "expiresAtMs",
  ]);
  parsePluginOauthPublicIdentity({
    version: v.version,
    publicKey: v.publicKey,
    bootId: v.bootId,
  });
  if (
    ![v.deviceId, v.membershipId].every(oauthId) ||
    !["cn", "global"].includes(String(v.realm)) ||
    !Number.isSafeInteger(v.observedAtMs) ||
    !Number.isSafeInteger(v.expiresAtMs)
  )
    throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
  return v as unknown as PluginOauthPeerIdentity;
}
export function parsePluginOauthHello(value: unknown): PluginOauthHello {
  const v = oauthExact(value, [
    "op",
    "version",
    "nonce",
    "publicKey",
    "action",
  ]);
  const action = parsePluginOauthAction(v.action);
  if (
    v.op !== "hello" ||
    v.version !== 3 ||
    !oauthNonce(v.nonce) ||
    !oauthPublicKey(v.publicKey) ||
    !action
  )
    throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
  return { ...v, action } as unknown as PluginOauthHello;
}
export function parsePluginOauthHelloReply(
  value: unknown,
): PluginOauthHelloReply {
  const v = oauthExact(value, [
    "version",
    "id",
    "publicKey",
    "bootId",
    "ghostId",
    "expiresAtMs",
    "signature",
  ]);
  if (
    v.version !== 3 ||
    ![v.id, v.bootId].every(oauthId) ||
    !oauthGhostId(v.ghostId) ||
    !oauthPublicKey(v.publicKey) ||
    !Number.isSafeInteger(v.expiresAtMs) ||
    typeof v.signature !== "string" ||
    !/^[A-Za-z0-9_-]{86}$/.test(v.signature)
  )
    throw new Error("OAUTH_BRIDGE_UNAVAILABLE");
  return v as unknown as PluginOauthHelloReply;
}

export function pluginOauthTranscript(
  hello: PluginOauthHello,
  reply: Omit<PluginOauthHelloReply, "signature">,
  target: Pick<
    PluginOauthPeerIdentity,
    "realm" | "membershipId" | "deviceId" | "publicKey"
  >,
  peer: string,
): string {
  return JSON.stringify([
    "cindy-plugin-oauth-authentication-v3",
    target.realm,
    target.membershipId,
    target.deviceId,
    peer,
    target.publicKey,
    reply.bootId,
    hello.nonce,
    hello.publicKey,
    reply.publicKey,
    reply.id,
    reply.expiresAtMs,
    hello.action.requestId,
    hello.action.actionId,
    hello.action.expectedRevision,
    reply.ghostId,
  ]);
}
