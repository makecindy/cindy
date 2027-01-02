import { inputTextEditAssembly } from '../input-text-edit.js';
import { wave4InputQueueAssembly } from '../wave4-input-queue.js';
import { wave4SessionToolsAssembly } from '../wave4-session-tools.js';

export const families = [
  inputTextEditAssembly,
  wave4InputQueueAssembly,
  wave4SessionToolsAssembly,
] as const;
