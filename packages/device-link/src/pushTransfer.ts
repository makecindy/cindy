import type { DeviceLinkTransferCodec } from './invokeTransfer.js';
import type { PushPayload } from './protocol.js';
import { PUSH_TRANSFER_DICTIONARY_V1 } from './pushTransferDictionary.js';
import { byteLength } from './transport.js';
import { DL_VOICE_CALL_EVENT_CHANNEL } from './voiceCall.js';

export const DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1 = 'push-deflate-v1';

export const PUSH_TRANSFER_DICTIONARIES: ReadonlyArray<{ id: number; capability: string; dictionary: string }> = [
  { id: 1, capability: DEVICE_LINK_CAPABILITY_PUSH_DEFLATE_V1, dictionary: PUSH_TRANSFER_DICTIONARY_V1 },
];

export function pushDeflateCapabilities(): string[] {
  return PUSH_TRANSFER_DICTIONARIES.map((entry) => entry.capability);
}

export function acceptedPushDeflateDictionaries(capabilities: readonly string[]): number[] {
  return PUSH_TRANSFER_DICTIONARIES.filter((entry) => capabilities.includes(entry.capability)).map((entry) => entry.id);
}

export function selectPushDeflateDictionary(capabilities: readonly string[]): number | undefined {
  const accepted = acceptedPushDeflateDictionaries(capabilities);
  return accepted.length > 0 ? Math.max(...accepted) : undefined;
}

function dictionaryById(id: number): string | undefined {
  return PUSH_TRANSFER_DICTIONARIES.find((entry) => entry.id === id)?.dictionary;
}

export const PUSH_TRANSFER_MIN_BYTES = 256;
export const PUSH_TRANSFER_MAX_BYTES = 512 * 1024;
export const PUSH_TRANSFER_MAX_CHARS = PUSH_TRANSFER_MAX_BYTES;

export interface PushTransfer {
  deflateBase64: string;
  dict?: number;
}

export interface EncodedPushPayload extends PushPayload {
  payload: null;
  transfer: PushTransfer;
}

export function encodePushTransfer(
  push: PushPayload,
  codec: DeviceLinkTransferCodec,
  dict: number,
): PushPayload | EncodedPushPayload {
  if (
    push.channel === DL_VOICE_CALL_EVENT_CHANNEL &&
    push.payload &&
    typeof push.payload === 'object' &&
    (push.payload as { event?: { type?: unknown } }).event?.type === 'realtime-audio-chunk'
  ) {
    return push;
  }
  const dictionary = dictionaryById(dict);
  if (!dictionary || !codec.deflateRawBase64 || push.payload === null || push.payload === undefined) return push;
  let text: string | undefined;
  try {
    text = JSON.stringify(push.payload);
  } catch {
    return push;
  }
  if (text === undefined || text.length > PUSH_TRANSFER_MAX_BYTES) return push;
  const bytes = byteLength(text);
  if (bytes < PUSH_TRANSFER_MIN_BYTES || bytes > PUSH_TRANSFER_MAX_BYTES) return push;
  const deflateBase64 = codec.deflateRawBase64(text, dictionary);
  const wrapper = ENCODED_WRAPPER_BYTES + (dict !== 1 ? ENCODED_DICT_FIELD_BYTES : 0);
  if (deflateBase64.length + wrapper >= byteLength(JSON.stringify(text)) * 0.9) return push;
  return {
    channel: push.channel,
    payload: null,
    transfer: { deflateBase64, ...(dict !== 1 ? { dict } : {}) },
    ...(push.ownerStamp ? { ownerStamp: push.ownerStamp } : {}),
  };
}

export function encodedPushDictionary(push: EncodedPushPayload): number {
  const dict = (push.transfer as { dict?: unknown }).dict;
  if (dict === undefined) return 1;
  return typeof dict === 'number' && Number.isSafeInteger(dict) && dict > 0 ? dict : -1;
}

const ENCODED_WRAPPER_BYTES = 48;
const ENCODED_DICT_FIELD_BYTES = 14;

export function isEncodedPushPayload(value: unknown): value is EncodedPushPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const push = value as Record<string, unknown>;
  if (push.payload !== null || typeof push.channel !== 'string') return false;
  const transfer = push.transfer;
  return !!transfer && typeof transfer === 'object' && !Array.isArray(transfer)
    && typeof (transfer as Record<string, unknown>).deflateBase64 === 'string';
}

export type DecodedPush =
  | { ok: true; push: PushPayload }
  | { ok: false; reason: string };

export function decodePushTransfer(
  push: EncodedPushPayload,
  codec: DeviceLinkTransferCodec | undefined,
): DecodedPush {
  if (!codec?.inflateRawBase64) return { ok: false, reason: 'no deflate decoder' };
  const dictionary = dictionaryById(encodedPushDictionary(push));
  if (!dictionary) return { ok: false, reason: `unknown dictionary ${String(push.transfer.dict)}` };
  let payload: unknown;
  try {
    payload = JSON.parse(codec.inflateRawBase64(push.transfer.deflateBase64, PUSH_TRANSFER_MAX_CHARS, dictionary));
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  return {
    ok: true,
    push: {
      channel: push.channel,
      payload,
      ...(push.ownerStamp ? { ownerStamp: push.ownerStamp } : {}),
    },
  };
}
