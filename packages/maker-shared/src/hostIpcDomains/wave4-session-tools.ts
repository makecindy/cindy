import { INPUT_TEXT_EDIT_IPC } from '../hostIpcEntries/inputTextEdit.js';
import { WAVE4_INPUT_QUEUE_IPC } from '../hostIpcEntries/wave4InputQueue.js';
import { WAVE4_SESSION_TOOLS_IPC } from '../hostIpcEntries/wave4SessionTools.js';

export const families = {
  'input-text-edit': INPUT_TEXT_EDIT_IPC,
  'wave4-input-queue': WAVE4_INPUT_QUEUE_IPC,
  'wave4-session-tools': WAVE4_SESSION_TOOLS_IPC,
};
