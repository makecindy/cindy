import { isSkillhubCatalogScope } from '../../shared/skillhubCatalog.js';
import { throwIpcError } from '../utils/ipcValidate.js';

/** Bound authenticated review reads without changing native/team catalog selection. */
export function reviewReadParams(value: unknown, nameField: 'name' | 'slug') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'Invalid Skill review request');
  }
  const params = value as Record<string, unknown>;
  const slug = params[nameField];
  // Existing scan callers may use an empty optional version to request the latest release.
  const version = params.version === '' ? undefined : params.version;
  const catalogScope = params.catalogScope;
  const validText = (text: unknown): text is string => typeof text === 'string'
    && text.trim().length > 0 && text.length <= 128 && !/[\u0000-\u001f\u007f]/.test(text);
  if (!validText(slug) || (version !== undefined && !validText(version))
    || (catalogScope !== undefined && !isSkillhubCatalogScope(catalogScope))) {
    throwIpcError('INVALID_PARAMS', 'Invalid Skill review request');
  }
  return {
    slug,
    ...(version !== undefined ? { version } : {}),
    ...(catalogScope !== undefined ? { catalogScope } : {}),
  };
}
