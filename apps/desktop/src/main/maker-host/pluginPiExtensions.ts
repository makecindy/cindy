import { listAvailableGhostsAsync } from '../cindy-brain/index.js';
import { hashApprovedPluginTree, resolveGhostContentPath } from '../cindy-brain/ghostContentTree.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  approvedGhostPiExtensions,
  declaredFileEntryDigest,
  declaredFileEntryPath,
  isSafeGhostRelativePath,
} from '../../shared/ghost.js';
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
    // 批准的是「装进去的那棵树」：入口可以加载同目录的任意模块，所以判据必须是磁盘上
    // 整棵树的指纹，而不是入口文件或库里的字符串。任何文件（入口、辅助代码、依赖）
    // 变了都要重新确认。
    const approvedPackage = declaredFileEntryDigest(declared[0]);
    const onDisk = approvedPackage
      ? await hashApprovedPluginTree(ghost.dir, 'approved plugin Pi extension').catch(() => null)
      : null;
    if (!approvedPackage || onDisk !== approvedPackage) {
      desktopMakerLogger.warn('approved plugin Pi extension package changed since approval', {
        ghostId: ghost.manifest.id,
      });
      continue;
    }
    for (const approval of declared) {
      const entry = declaredFileEntryPath(approval);
      if (!isSafeGhostRelativePath(entry)) continue;
      try {
        paths.push(
          await resolveGhostContentPath(ghost.dir, entry, {
            expect: 'file',
            label: 'approved Pi extension',
          }),
        );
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
