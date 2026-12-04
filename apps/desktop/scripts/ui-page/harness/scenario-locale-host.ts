import type { LocalePreference } from '../../../src/shared/locale';
import { registerHost } from './host';

// The fixture's seeded storage supplies its locale. There is no desktop profile.
registerHost({ restoreDisplayLanguage: async (legacy: LocalePreference | null) => legacy });
