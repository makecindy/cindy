import {
  findTrustedPublicFeishuGhostForScript,
  findTrustedXdGhostForScript,
  isGhostOauthAccountConnectedForScript,
} from '../cindy-brain/index.js';
import type { ScriptGhostResolverRuntime } from './script-capability-ghosts';

export const desktopScriptGhostResolverRuntime: ScriptGhostResolverRuntime = {
  findTrustedXdGhostForScript: (id) => findTrustedXdGhostForScript(id),
  findTrustedPublicFeishuGhostForScript: () => findTrustedPublicFeishuGhostForScript(),
  isScriptGhostAccountConnected: (ghost) => isGhostOauthAccountConnectedForScript(ghost),
};
