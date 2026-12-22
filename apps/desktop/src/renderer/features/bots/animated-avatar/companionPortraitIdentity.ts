import { useEffect, useState } from 'react';
import { loadImageSourceBase64 } from '@/lib/annotationBurnIn';
import {
  PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
  PORTRAIT_SIGNATURE_SIZE,
  findByPortraitSignature,
  matchPortraitFingerprint,
  portraitFingerprintSample,
  portraitPixelSignature,
  type PortraitFingerprintTable,
  type PortraitMatch,
} from '../../../../shared/companionPortraitFingerprint';

export const CINDY_PRESET_PORTRAIT_SENTINEL = 'cindy://avatar/preset/cindy';
export const COMPANION_PORTRAIT_IDENTITY_CACHE_LIMIT = 64;

const IDENTITY_KEY_MAX_LENGTH = 128;

const HOST_READ_PROTOCOLS: ReadonlySet<string> = new Set(['cindy-media:', 'cindy-remote-media:', 'data:']);
const DIRECT_READ_PROTOCOLS: ReadonlySet<string> = new Set(['blob:']);

type PortraitTableLoader = () => Promise<PortraitFingerprintTable>;

const defaultTableLoader: PortraitTableLoader = () =>
  import('./portraitFingerprints.json').then((module) => module.default as PortraitFingerprintTable);

let tableLoader: PortraitTableLoader = defaultTableLoader;
let tablePromise: Promise<PortraitFingerprintTable> | null = null;

function loadPortraitFingerprintTable(): Promise<PortraitFingerprintTable> {
  const pending = tablePromise ?? (tablePromise = tableLoader());
  return pending.catch((error: unknown) => {
    if (tablePromise === pending) tablePromise = null;
    throw error;
  });
}

function artworkUrl(artwork: string): URL | null {
  try {
    return new URL(artwork, window.location.href);
  } catch {
    return null;
  }
}

function readsDirectly(url: URL): boolean {
  return DIRECT_READ_PROTOCOLS.has(url.protocol);
}

function isFingerprintableArtwork(artwork: string): boolean {
  const url = artworkUrl(artwork);
  return !!url && (HOST_READ_PROTOCOLS.has(url.protocol) || readsDirectly(url));
}

function artworkDigest(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x01000193;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x85ebca6b);
  }
  return `${value.length.toString(36)}-${(first >>> 0).toString(36)}-${(second >>> 0).toString(36)}`;
}

function identityKey(artwork: string): string {
  return artwork.length <= IDENTITY_KEY_MAX_LENGTH ? artwork : artworkDigest(artwork);
}

const pendingIdentities = new Map<string, Promise<PortraitMatch | null>>();
const settledIdentities = new Map<string, PortraitMatch | null>();
const pendingArtworkReads = new Map<string, Promise<Blob | null>>();
const decodeFailures = new Map<string, { fingerprint: string; count: number }>();
const DECODE_FAILURES_BEFORE_SETTLE = 2;

function readSettledIdentity(key: string): PortraitMatch | null | undefined {
  if (!settledIdentities.has(key)) return undefined;
  const match = settledIdentities.get(key) ?? null;
  settledIdentities.delete(key);
  settledIdentities.set(key, match);
  return match;
}

function peekSettledIdentity(key: string): PortraitMatch | null | undefined {
  return settledIdentities.has(key) ? (settledIdentities.get(key) ?? null) : undefined;
}

function writeSettledIdentity(key: string, match: PortraitMatch | null): void {
  settledIdentities.delete(key);
  settledIdentities.set(key, match);
  while (settledIdentities.size > COMPANION_PORTRAIT_IDENTITY_CACHE_LIMIT) {
    const oldest = settledIdentities.keys().next().value;
    if (oldest === undefined) break;
    settledIdentities.delete(oldest);
  }
}

async function readArtworkBlob(artwork: string): Promise<Blob | null> {
  const url = artworkUrl(artwork);
  if (!url) return null;
  if (readsDirectly(url)) {
    const response = await fetch(artwork);
    return response.ok ? response.blob() : null;
  }
  if (!HOST_READ_PROTOCOLS.has(url.protocol)) return null;
  const { base64, mimeType } = await loadImageSourceBase64(artwork);
  return new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], { type: mimeType });
}

function readArtworkBlobShared(artwork: string): Promise<Blob | null> {
  const key = identityKey(artwork);
  const known = pendingArtworkReads.get(key);
  if (known) return known;
  const pending = readArtworkBlob(artwork).finally(() => {
    pendingArtworkReads.delete(key);
  });
  pendingArtworkReads.set(key, pending);
  return pending;
}

type ArtworkProcessingResult<T> =
  | { kind: 'read-failed' }
  | { kind: 'decode-failed'; fingerprint: string | null }
  | { kind: 'processing-failed' }
  | { kind: 'no-match' }
  | { kind: 'success'; value: T };

function hexOf(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

async function artworkFingerprint(blob: Blob): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  try {
    const digest = await subtle.digest('SHA-256', await blob.arrayBuffer());
    return hexOf(new Uint8Array(digest));
  } catch {
    return null;
  }
}

async function readPortraitSample(artwork: string): Promise<ArtworkProcessingResult<Uint8ClampedArray>> {
  let blob: Blob | null;
  try {
    blob = await readArtworkBlobShared(artwork);
  } catch {
    return { kind: 'read-failed' };
  }
  if (!blob) return { kind: 'read-failed' };

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob, {
      resizeWidth: PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
      resizeHeight: PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
      resizeQuality: 'high',
    });
  } catch {
    return { kind: 'decode-failed', fingerprint: await artworkFingerprint(blob) };
  }
  try {
    const canvas = new OffscreenCanvas(PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE);
    const context = canvas.getContext('2d');
    if (!context) return { kind: 'processing-failed' };
    context.drawImage(bitmap, 0, 0);
    return {
      kind: 'success',
      value: context.getImageData(0, 0, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE).data,
    };
  } catch {
    return { kind: 'processing-failed' };
  } finally {
    bitmap.close();
  }
}

export interface LegacyPortraitSignatureMatch {
  index: number;
  source: string;
}

interface PortraitRead {
  settled: boolean;
  match: PortraitMatch | null;
}

async function readArtworkPixels(
  artwork: string,
): Promise<ArtworkProcessingResult<{ width: number; height: number; rgba: Uint8ClampedArray }>> {
  let blob: Blob | null;
  try {
    blob = await readArtworkBlobShared(artwork);
  } catch {
    return { kind: 'read-failed' };
  }
  if (!blob) return { kind: 'read-failed' };

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return { kind: 'decode-failed', fingerprint: await artworkFingerprint(blob) };
  }
  try {
    const { width, height } = bitmap;
    if (width !== PORTRAIT_SIGNATURE_SIZE || height !== PORTRAIT_SIGNATURE_SIZE) return { kind: 'no-match' };
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) return { kind: 'processing-failed' };
    context.drawImage(bitmap, 0, 0);
    return { kind: 'success', value: { width, height, rgba: context.getImageData(0, 0, width, height).data } };
  } catch {
    return { kind: 'processing-failed' };
  } finally {
    bitmap.close();
  }
}

export async function identifyLegacyPortraitSignature(
  artwork: string,
): Promise<LegacyPortraitSignatureMatch | null> {
  if (!isFingerprintableArtwork(artwork)) return null;
  try {
    const pixels = await readArtworkPixels(artwork);
    if (pixels.kind !== 'success') return null;
    const signature = await portraitPixelSignature(pixels.value.width, pixels.value.height, pixels.value.rgba);
    if (!signature) return null;
    const table = await loadPortraitFingerprintTable();
    const entry = findByPortraitSignature(table, signature);
    return entry ? { index: entry.index, source: entry.source } : null;
  } catch {
    return null;
  }
}

async function resolvePortraitIdentity(artwork: string): Promise<PortraitRead> {
  if (!isFingerprintableArtwork(artwork)) return { settled: true, match: null };
  let table: PortraitFingerprintTable;
  const read = await readPortraitSample(artwork);
  const key = identityKey(artwork);
  if (read.kind === 'read-failed') {
    decodeFailures.delete(key);
    return { settled: false, match: null };
  }
  if (read.kind === 'decode-failed') {
    const previous = decodeFailures.get(key);
    const count = previous?.fingerprint === read.fingerprint ? previous.count + 1 : 1;
    if (read.fingerprint) decodeFailures.set(key, { fingerprint: read.fingerprint, count });
    else decodeFailures.delete(key);
    return { settled: !!read.fingerprint && count >= DECODE_FAILURES_BEFORE_SETTLE, match: null };
  }
  if (read.kind === 'processing-failed') return { settled: false, match: null };
  if (read.kind === 'no-match') {
    decodeFailures.delete(key);
    return { settled: true, match: null };
  }
  const sample = read.value;
  decodeFailures.delete(key);
  try {
    table = await loadPortraitFingerprintTable();
  } catch {
    return { settled: false, match: null };
  }
  return {
    settled: true,
    match: matchPortraitFingerprint(
      portraitFingerprintSample(sample, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE),
      table,
    ),
  };
}

export function identifyCompanionPortrait(artwork: string): Promise<PortraitMatch | null> {
  const key = identityKey(artwork);
  const settled = readSettledIdentity(key);
  if (settled !== undefined) return Promise.resolve(settled);
  const known = pendingIdentities.get(key);
  if (known) return known;
  const pending = resolvePortraitIdentity(artwork)
    .then((read) => {
      if (read.settled) writeSettledIdentity(key, read.match);
      return read.match;
    })
    .catch(() => null)
    .finally(() => {
      pendingIdentities.delete(key);
    });
  pendingIdentities.set(key, pending);
  return pending;
}

function presetPortrait(avatar: string): number | null {
  return avatar.trim().toLowerCase() === CINDY_PRESET_PORTRAIT_SENTINEL ? 0 : null;
}

function settledIndex(artwork: string | null): number | null {
  return artwork ? (peekSettledIdentity(identityKey(artwork))?.index ?? null) : null;
}

export function useCompanionPortraitIndex(avatar: string, artwork: string | null): number | null {
  const preset = presetPortrait(avatar);
  const [index, setIndex] = useState<number | null>(() => preset ?? settledIndex(artwork));
  useEffect(() => {
    if (preset !== null || !artwork) {
      setIndex(preset);
      return;
    }
    let active = true;
    setIndex(settledIndex(artwork));
    void identifyCompanionPortrait(artwork).then((match) => {
      if (active) setIndex(match?.index ?? null);
    });
    return () => {
      active = false;
    };
  }, [preset, artwork]);
  return index;
}

export function companionPortraitIdentityCacheStatsForTests(): { pending: number; settled: number } {
  return { pending: pendingIdentities.size, settled: settledIdentities.size };
}

export function setCompanionPortraitFingerprintTableLoaderForTests(loader: PortraitTableLoader | null): void {
  tableLoader = loader ?? defaultTableLoader;
  tablePromise = null;
}

export function resetCompanionPortraitIdentityForTests(): void {
  pendingIdentities.clear();
  settledIdentities.clear();
  pendingArtworkReads.clear();
  decodeFailures.clear();
  tableLoader = defaultTableLoader;
  tablePromise = null;
}
