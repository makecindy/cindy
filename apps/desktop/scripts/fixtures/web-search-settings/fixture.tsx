import { mountPage, subscription } from '../../ui-page/harness';
import { LinkOpenSection } from '../../../src/renderer/components/settings/LinkOpenSection';
import {
  validateWebSearchUrlTemplate,
  type WebSearchSettingsWire,
} from '../../../src/shared/webSearchEngine';

const DEFAULTS: WebSearchSettingsWire = { engine: 'bing', customUrlTemplate: '', isCustomized: false, defaultEngine: 'bing' };

mountPage({
  host: (ctx) => {
    // In-memory stand-in for main's web-search-settings store, with the same validation.
    let state: WebSearchSettingsWire = ctx.case === 'custom'
      ? { ...DEFAULTS, engine: 'custom', customUrlTemplate: 'https://www.google.com/search?q=%s', isCustomized: true }
      : { ...DEFAULTS };
    return {
      // The row only exists where the selection menu offers web search (Windows / Linux).
      platform: ctx.platform === 'darwin' ? 'win32' : ctx.platform,
      appPreferenceControl: { onSettingsChanged: subscription('settingsChanged') },
      webSearch: {
        getSettings: async () => state,
        setSettings: async (patch: Partial<WebSearchSettingsWire>) => {
          if (patch.customUrlTemplate !== undefined && !validateWebSearchUrlTemplate(patch.customUrlTemplate).ok) {
            throw new Error('INVALID_PARAMS');
          }
          state = { ...state, ...patch, isCustomized: true };
          return state;
        },
        resetSettings: async () => { state = { ...DEFAULTS }; return state; },
      },
    };
  },
  render: () => <div className="mx-auto max-w-3xl p-6"><LinkOpenSection /></div>,
});
