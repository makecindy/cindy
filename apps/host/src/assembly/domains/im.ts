import { botDirectMessagesAssembly } from '../bot-direct-messages.js';
import { botResourcesFamily } from '../bot-resources.js';
import { imBindingsAssembly } from '../im-bindings.js';
import { imMountFamily } from '../im-mount.js';
import { officialFeishuSettingsAssembly } from '../official-feishu-settings.js';

export const families = [
  botDirectMessagesAssembly,
  botResourcesFamily,
  imBindingsAssembly,
  imMountFamily,
  officialFeishuSettingsAssembly,
] as const;
