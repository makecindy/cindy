import { GHOSTS_IPC } from '../hostIpcEntries/ghosts.js';
import { MAKER_BROWSER_IPC } from '../hostIpcEntries/makerBrowser.js';
import { MAKER_MCP_IPC } from '../hostIpcEntries/makerMcp.js';
import { MAKER_PI_PACKAGES_IPC } from '../hostIpcEntries/makerPiPackages.js';
import { MAKER_PLUGINS_IPC } from '../hostIpcEntries/makerPlugins.js';
import { PLUGIN_AUTHOR_IPC } from '../hostIpcEntries/pluginAuthor.js';
import { PLUGIN_MARKET_IPC } from '../hostIpcEntries/pluginMarket.js';
import { PLUGINS_MOUNT_IPC } from '../hostIpcEntries/pluginsMount.js';
import { PLUGIN_UI_IPC } from '../hostIpcEntries/pluginUi.js';
import { SKILLHUB_IPC } from '../hostIpcEntries/skillhub.js';

export const families = {
  'ghosts': GHOSTS_IPC,
  'maker-browser': MAKER_BROWSER_IPC,
  'maker-mcp': MAKER_MCP_IPC,
  'maker-pi-packages': MAKER_PI_PACKAGES_IPC,
  'maker-plugins': MAKER_PLUGINS_IPC,
  'plugin-author': PLUGIN_AUTHOR_IPC,
  'plugin-market': PLUGIN_MARKET_IPC,
  'plugin-ui': PLUGIN_UI_IPC,
  'plugins-mount': PLUGINS_MOUNT_IPC,
  'skillhub': SKILLHUB_IPC,
};
