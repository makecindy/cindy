import { ghostsFamily } from '../ghosts.js';
import { pluginAuthorFamily } from '../plugin-author.js';
import { pluginUiFamily } from '../plugin-ui.js';
import { pluginsMountFamily } from '../plugins-mount.js';

export const families = [
  ghostsFamily,
  pluginAuthorFamily,
  pluginUiFamily,
  pluginsMountFamily,
] as const;
