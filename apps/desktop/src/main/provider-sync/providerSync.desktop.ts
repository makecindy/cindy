/**
 * 供应商清单与使用方式表的同步在 Desktop 上的接法:用当前登录账号读写,文件放在账号自己的目录下。
 *
 * 这一版只把它接好,还没有地方调用 `start()`:不发请求、不写文件,用户看不到任何变化。
 * 把这台电脑现有的供应商合并进清单、按表生效、以及界面,在后续改动里接上。
 */
import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDeviceId } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { ownerScopedPath } from '../ownerContext.js';
import { createProviderSync } from './providerSyncCore.js';
import { createProviderSyncFileStorage, providerSyncFileName } from './providerSyncStorage.js';

const log = desktopMakerLogger.child('provider-sync');

function chatEndpoint(): string | null {
  try {
    return getClientEndpoint('chatApiBaseUrl') || null;
  } catch {
    // 服务地址还没加载好。
    return null;
  }
}

/** 登录的云端账号 + 它连的聊天服务;本地模式、没登录、正在换账号时为 null(行为与没有这张表时一样)。 */
function account(): string | null {
  if (isAppSessionBoundaryPending()) return null;
  const session = getActiveAppSession();
  if (session.mode !== 'cloud' || !session.dataOwnerId) return null;
  const endpoint = chatEndpoint();
  return endpoint ? JSON.stringify([activeOwnerScopeKey(), endpoint]) : null;
}

export const desktopProviderSync = createProviderSync({
  preferences: createDesktopAccountPreferences('providers'),
  storage: createProviderSyncFileStorage({
    account,
    filePath: () => ownerScopedPath('provider-sync', providerSyncFileName(chatEndpoint())),
    log,
  }),
  account,
  deviceId: () => getDeviceId() || null,
  now: () => Date.now(),
  log,
});
