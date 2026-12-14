import { skillhubApiFetch } from './hubApi';
import { assertSkillhubVisibilityAllowed, assertSkillhubWriteAllowed } from './identityPolicy';
import { SkillhubMarketService, type SkillhubMarketServiceOptions } from './marketService';

export function createDesktopSkillhubMarketService(options: SkillhubMarketServiceOptions = {}) {
  return new SkillhubMarketService({
    fetch: options.fetch ?? skillhubApiFetch,
    assertWriteAllowed: options.assertWriteAllowed ?? assertSkillhubWriteAllowed,
    assertVisibilityAllowed: options.assertVisibilityAllowed ?? assertSkillhubVisibilityAllowed,
    updateRegistryCatalogScope: options.updateRegistryCatalogScope,
  });
}
