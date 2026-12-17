import { ghostsFamily } from '../ghosts.js';
import { pluginAuthorFamily } from '../plugin-author.js';
import { pluginsMountFamily } from '../plugins-mount.js';

export const families = [
  ghostsFamily,
  pluginAuthorFamily,
  pluginsMountFamily,
] as const;
