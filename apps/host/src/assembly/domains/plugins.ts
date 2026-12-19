import { ghostsFamily } from '../ghosts.js';
import { pluginAuthorFamily } from '../plugin-author.js';
import { pluginsMountFamily } from '../plugins-mount.js';
import { pluginUiFamily } from '../plugin-ui.js';

export const families = [
  ghostsFamily,
  pluginAuthorFamily,
  pluginsMountFamily,
  pluginUiFamily,
] as const;
