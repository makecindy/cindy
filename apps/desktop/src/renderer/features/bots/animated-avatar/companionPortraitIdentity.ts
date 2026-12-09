import { useEffect, useState } from 'react';
import { loadImageSourceBase64 } from '@/lib/annotationBurnIn';
import {
  PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
  matchPortraitFingerprint,
  portraitFingerprint,
  type PortraitFingerprintTable,
  type PortraitMatch,
} from '../../../../shared/companionPortraitFingerprint';
import fingerprints from './portraitFingerprints.json';

export const CINDY_PRESET_PORTRAIT_SENTINEL = 'cindy://avatar/preset/cindy';

const HOST_READ_PROTOCOLS: ReadonlySet<string> = new Set(['cindy-media:', 'cindy-remote-media:', 'data:']);
const DIRECT_READ_PROTOCOLS: ReadonlySet<string> = new Set(['blob:']);

const table: PortraitFingerprintTable = fingerprints;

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

const pendingIdentities = new Map<string, Promise<PortraitMatch | null>>();
const settledIdentities = new Map<string, PortraitMatch | null>();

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

async function readPortraitSample(artwork: string): Promise<Uint8ClampedArray | null> {
  const blob = await readArtworkBlob(artwork);
  if (!blob) return null;
  const bitmap = await createImageBitmap(blob, {
    resizeWidth: PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
    resizeHeight: PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
    resizeQuality: 'high',
  });
  try {
    const canvas = new OffscreenCanvas(PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE);
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE).data;
  } finally {
    bitmap.close();
  }
}

async function matchArtwork(artwork: string): Promise<PortraitMatch | null> {
  if (!isFingerprintableArtwork(artwork)) return null;
  const sample = await readPortraitSample(artwork);
  if (!sample) return null;
  return matchPortraitFingerprint(
    portraitFingerprint(sample, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE),
    table,
  );
}

export function identifyCompanionPortrait(artwork: string): Promise<PortraitMatch | null> {
  const known = pendingIdentities.get(artwork);
  if (known) return known;
  const pending = matchArtwork(artwork)
    .catch(() => null)
    .then((match) => {
      settledIdentities.set(artwork, match);
      return match;
    });
  pendingIdentities.set(artwork, pending);
  return pending;
}

function presetPortrait(avatar: string): number | null {
  return avatar.trim().toLowerCase() === CINDY_PRESET_PORTRAIT_SENTINEL ? 0 : null;
}

function settledIndex(artwork: string | null): number | null {
  return artwork ? (settledIdentities.get(artwork)?.index ?? null) : null;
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

export function resetCompanionPortraitIdentityForTests(): void {
  pendingIdentities.clear();
  settledIdentities.clear();
}
