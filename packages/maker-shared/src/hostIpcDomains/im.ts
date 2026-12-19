import { OFFICIAL_FEISHU_SETTINGS_IPC } from '../hostIpcEntries/officialFeishuSettings.js';
import { BOT_DIRECT_MESSAGES_IPC } from '../hostIpcEntries/botDirectMessages.js';
import { BOT_DIRECTORY_IPC } from '../hostIpcEntries/botDirectory.js';
import { BOT_IM_SETTINGS_IPC } from '../hostIpcEntries/botImSettings.js';
import { BOT_PROFILES_IPC } from '../hostIpcEntries/botProfiles.js';
import { BOT_RESOURCES_IPC } from '../hostIpcEntries/botResources.js';
import { IM_BINDINGS_IPC } from '../hostIpcEntries/imBindings.js';
import { IM_MOUNT_IPC } from '../hostIpcEntries/imMount.js';
import { MAKER_BOT_GROUP_OUTBOX_IPC } from '../hostIpcEntries/makerBotGroupOutbox.js';

export const families = {
  'bot-direct-messages': BOT_DIRECT_MESSAGES_IPC,
  'bot-directory': BOT_DIRECTORY_IPC,
  'bot-im-settings': BOT_IM_SETTINGS_IPC,
  'bot-profiles': BOT_PROFILES_IPC,
  'bot-resources': BOT_RESOURCES_IPC,
  'im-bindings': IM_BINDINGS_IPC,
  'im-mount': IM_MOUNT_IPC,
  'official-feishu-settings': OFFICIAL_FEISHU_SETTINGS_IPC,
  'maker-bot-group-outbox': MAKER_BOT_GROUP_OUTBOX_IPC,
};
