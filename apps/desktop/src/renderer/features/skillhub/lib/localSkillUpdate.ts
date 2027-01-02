import { invalidateHash } from '../hooks/useSkillFolderHash';
import { refresh } from '../hooks/useSkillhub';
import { invalidate as invalidateInfo } from './infoDedupe';
import type { SkillhubCatalogScope } from '../../../../shared/skillhubCatalog';

export async function installLocalSkillUpdate(
  absolutePath: string,
  market: { name: string; latestVersion: string; catalogScope?: SkillhubCatalogScope },
  isCurrent: () => boolean,
) {
  const result = await window.electronAPI.skillhub.install({
    name: market.name,
    version: market.latestVersion,
    catalogScope: market.catalogScope,
    installPath: absolutePath,
    force: true,
    skipBackup: false,
  });
  if (!isCurrent()) return result;
  if (result.success) {
    invalidateHash(absolutePath);
    invalidateInfo(market.name, market.catalogScope);
    await refresh();
  }
  return result;
}
