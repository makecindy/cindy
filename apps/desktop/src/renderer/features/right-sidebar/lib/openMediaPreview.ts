import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { parseSidebarMediaPreview, type SidebarMediaPreview } from '../../../../shared/sidebarMediaPreview';
import { requestRevealSessionTab } from '../globalTabs';
import { addTab, ensureHydrated, getBucket, setActiveTab } from '../store';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { isTabHostedHere } from './tabHosting';

export async function openMediaPreview(
  sessionId: string,
  media: SidebarMediaPreview,
  forwarded = false,
): Promise<boolean> {
  const preview = parseSidebarMediaPreview(media);
  if (!sessionId || !preview) return false;
  const owner = getDataOwnerGeneration();
  const route = forwarded ? 'attached' : await routeSidebarCommand({
    type: 'open-media-preview', sessionId, preview,
  });
  if (!isDataOwnerGenerationCurrent(owner) || route === 'stale-context') return false;
  if (route === 'queued') return true;
  if (route === 'attached') {
    await ensureHydrated(sessionId);
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    const existing = preview.kind === 'image' && getBucket(sessionId).tabs.find((tab) => {
      if (tab.kind !== 'media-preview' || !isTabHostedHere(tab.id)) return false;
      const state = parseSidebarMediaPreview(tab.state);
      return state?.kind === 'image' && state.src === preview.src;
    });
    const tab = existing || await addTab(sessionId, 'media-preview', preview);
    if (existing) await setActiveTab(sessionId, existing.id);
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    requestRevealSessionTab(sessionId, tab.id);
  }
  requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
  return true;
}
