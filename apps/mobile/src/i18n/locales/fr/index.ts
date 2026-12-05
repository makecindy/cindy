import automations from './automations.json';
import mcpApps from './mcpApps.json';
import plugins from './plugins.json';
import taskTags from './taskTags.json';
/**
 * 本 locale 的 catalog 组装:每个区域一个 JSON 文件、一个顶级 key,
 * 组装成单一 'common' namespace 的资源对象。
 * 区域清单各语言必须一致(与其余 locale 的 index.ts 逐行同构);新增区域时
 * 所有 locales/<locale>/index.ts 一起加,平价测试会拦截漏改。
 */

import apiErrors from './apiErrors.json';
import remoteDesktop from './remoteDesktop.json';
import remoteTerminal from './remoteTerminal.json';
import chat from './chat.json';
import composer from './composer.json';
import deviceLink from './deviceLink.json';
import devices from './devices.json';
import files from './files.json';
import giftCard from './giftCard.json';
import groupChat from './groupChat.json';
import home from './home.json';
import interaction from './interaction.json';
import message from './message.json';
import models from './models.json';
import providerShare from './providerShare.json';
import relay from './relay.json';
import session from './session.json';
import sharedTask from './sharedTask.json';
import settings from './settings.json';
import shared from './shared.json';
import startup from './startup.json';
import update from './update.json';

export default {
  automations,
  mcpApps,
  plugins,
  taskTags,
  remoteDesktop,
  remoteTerminal,
  apiErrors,
  chat,
  composer,
  deviceLink,
  devices,
  files,
  giftCard,
  groupChat,
  home,
  interaction,
  message,
  models,
  providerShare,
  relay,
  session,
  sharedTask,
  settings,
  shared,
  startup,
  update,
} as const;
