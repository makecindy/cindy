import { GHOST_SCHEME } from './ghost.js';

export function pickGhostPanelMediaUri(
  params: { srcURL?: string; linkURL?: string },
  ghostId: string,
): string | null {
  const re = new RegExp(`^${GHOST_SCHEME}://${ghostId}/(media|preview)/[^/?#]+$`);
  for (const candidate of [params.srcURL, params.linkURL]) {
    if (candidate && re.test(candidate)) return candidate;
  }
  return null;
}
