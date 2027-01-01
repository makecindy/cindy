import { ghostCardRootCallId } from '../../shared/ghost';
import type { GhostCardEntry, GhostCardSnapshot } from './ghostCardStore';
import type { GalleryImage } from '@/components/chat/ImageGalleryContext';
import { parseRemoteMediaUrl, stripRemoteMediaPreview } from '../../shared/remoteMediaUrl';

const CINDY_MEDIA_IMAGE_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|gif|webp)$/;

type ReadyGhostCardEntry = Extract<GhostCardEntry, { status: 'ready' }>;
type SpawnCard = { callId: string; entry: ReadyGhostCardEntry };
export type GhostCardSpawnIndex = ReadonlyMap<string, readonly SpawnCard[]>;

export function getGhostCardGalleryImages(cardDocument: Document): HTMLImageElement[] {
  return [...cardDocument.querySelectorAll<HTMLImageElement>('img[src]')].filter((img) => {
    const src = img.getAttribute('src')?.trim() ?? '';
    return (
      CINDY_MEDIA_IMAGE_RE.test(parseRemoteMediaUrl(src)?.origUrl ?? src) &&
      !img.closest('[data-ghost-action], [data-ghost-link]') &&
      !img.dataset.ghostModel
    );
  });
}

export function extractGhostCardGallerySrcs(html: string): string[] {
  const cardDocument = new DOMParser().parseFromString(html, 'text/html');
  return getGhostCardGalleryImages(cardDocument).map((img) => stripRemoteMediaPreview(img.getAttribute('src')!.trim()));
}

export function ghostCardGalleryId(callId: string, imageIndex: number): string {
  return `ghost-card:${callId}:${imageIndex}`;
}

function visibleCardHtml(entry: ReadyGhostCardEntry, running: boolean): string {
  return running && entry.animatedHtml ? entry.animatedHtml : entry.html;
}

function projectCard(callId: string, entry: ReadyGhostCardEntry, running: boolean): GalleryImage[] {
  return extractGhostCardGallerySrcs(visibleCardHtml(entry, running)).map((src, imageIndex) => ({
    src,
    galleryId: ghostCardGalleryId(callId, imageIndex),
  }));
}

interface SpawnIndexBatch {
  snapshot: GhostCardSnapshot;
  version: number;
  byCallId: GhostCardSnapshot['byCallId'];
  size: number;
  index: GhostCardSpawnIndex;
}

let projectionBatch: SpawnIndexBatch | undefined;

function clearProjectionBatch(): void {
  projectionBatch = undefined;
}

export function createGhostCardSpawnIndex(snapshot: GhostCardSnapshot): GhostCardSpawnIndex {
  const { version, byCallId } = snapshot;
  if (
    projectionBatch?.snapshot === snapshot &&
    projectionBatch.version === version &&
    projectionBatch.byCallId === byCallId &&
    projectionBatch.size === byCallId.size
  ) {
    return projectionBatch.index;
  }

  const mutable = new Map<string, SpawnCard[]>();
  for (const [callId, entry] of byCallId) {
    if (entry.status !== 'ready') continue;
    const rootCallId = ghostCardRootCallId(callId);
    if (rootCallId === callId) continue;
    const cards = mutable.get(rootCallId) ?? [];
    cards.push({ callId, entry });
    mutable.set(rootCallId, cards);
  }
  for (const cards of mutable.values()) {
    cards.sort((left, right) =>
      left.callId < right.callId ? -1 : left.callId > right.callId ? 1 : 0,
    );
  }
  if (!projectionBatch) queueMicrotask(clearProjectionBatch);
  projectionBatch = { snapshot, version, byCallId, size: byCallId.size, index: mutable };
  return mutable;
}

export function collectGhostCardGalleryImages(
  rootCallId: string,
  snapshot: GhostCardSnapshot,
  rootRunning: boolean,
  spawnIndex: GhostCardSpawnIndex,
): GalleryImage[] {
  const root = snapshot.byCallId.get(rootCallId);
  const images: GalleryImage[] = [];
  if (root?.status === 'ready') {
    images.push(...projectCard(rootCallId, root, rootRunning || root.state === 'working'));
  }

  for (const { callId, entry } of spawnIndex.get(rootCallId) ?? []) {
    images.push(...projectCard(callId, entry, entry.state === 'working'));
  }
  return images;
}
