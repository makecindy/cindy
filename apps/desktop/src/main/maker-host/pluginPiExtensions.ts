import { listAvailableGhostsAsync } from '../cindy-brain/index.js';
import { resolveGhostContentPath } from '../cindy-brain/ghostContentTree.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { approvedGhostPiExtensions, isSafeGhostRelativePath } from '../../shared/ghost.js';
import { desktopMakerLogger } from './logger-adapter.js';

/**
 * Absolute paths of the packaged Pi extensions a task's pi process must load.
 *
 * Same admission as Cindy-managed plugin Skills: the plugin is enabled and its install approval is
 * valid, and the receipt separately recorded the extension permission row the user confirmed
 * (`approvedPiExtensions`) — a manifest that gained `piExtensions` after its install never loads
 * silently. Nothing is written to the user's Pi directories: the Host hands Pi `--extension` with
 * the file inside the plugin's install directory.
 *
 * Resolution goes through the shared content-path judgement, so a missing file or a path swapped
 * for a link is skipped (never guessed) and the rest of the task keeps starting. Only local
 * sessions on this computer can use these paths.
 */
export async function collectPluginPiExtensionPaths(): Promise<string[]> {
  const owner = activeOwnerScopeKey();
  if (isAppSessionBoundaryPending()) return [];
  const paths: string[] = [];
  for (const ghost of await listAvailableGhostsAsync()) {
    const declared = approvedGhostPiExtensions(ghost);
    if (declared.length === 0) continue;
    for (const entry of declared) {
      if (!isSafeGhostRelativePath(entry)) continue;
      try {
        paths.push(await resolveGhostContentPath(ghost.dir, entry, {
          expect: 'file',
          label: 'approved Pi extension',
        }));
      } catch (error) {
        desktopMakerLogger.warn('approved plugin Pi extension unavailable', {
          ghostId: ghost.manifest.id,
          entry,
          error: String(error),
        });
      }
    }
  }
  if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return [];
  return paths;
}
