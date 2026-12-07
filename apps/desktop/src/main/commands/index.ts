import { DesktopCommandRegistry } from './registry.js';

export { DesktopCommandRegistry } from './registry.js';
export type { DesktopCommandContext, DesktopCommandDefinition } from './registry.js';
export { registerBuiltinDesktopCommands } from './builtins.js';
export type { DesktopCommandTriggeredPayload } from './builtins.js';

let singleton: DesktopCommandRegistry | undefined;

export function getDesktopCommandRegistry(): DesktopCommandRegistry {
  if (!singleton) singleton = new DesktopCommandRegistry();
  return singleton;
}
