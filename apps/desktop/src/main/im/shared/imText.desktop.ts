import { t, tCount } from '../../i18n.desktop';
import { createImText } from './imTextCore';

export type { ImTextVars } from './imTextCore';
export const imText = createImText((key) => t(key), (key, count) => tCount(key, count));
