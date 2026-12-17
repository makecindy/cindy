import { APPLICATION_MENU_LABELS } from '../applicationMenuLabels';

import { describeShadowCatalogGlossary, flattenShadowCatalog } from './shadowCatalogGlossary';

describeShadowCatalogGlossary(
  '原生应用菜单标签符合术语表',
  flattenShadowCatalog(APPLICATION_MENU_LABELS, 'desktop:menu.'),
  '原生菜单',
);
