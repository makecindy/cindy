import { EDITABLE_CONTEXT_MENU_LABELS } from '../editableContextMenuLabels';

import { describeShadowCatalogGlossary, flattenShadowCatalog } from './shadowCatalogGlossary';

describeShadowCatalogGlossary(
  '可编辑控件右键菜单标签符合术语表',
  flattenShadowCatalog(EDITABLE_CONTEXT_MENU_LABELS, 'desktop:editMenu.'),
  '可编辑控件右键菜单',
);
