import { botDirectMessagesAssembly } from '../bot-direct-messages.js';
import { botResourcesFamily } from '../bot-resources.js';
import { imBindingsAssembly } from '../im-bindings.js';

export const families = [
  botDirectMessagesAssembly,
  botResourcesFamily,
  imBindingsAssembly,
] as const;
