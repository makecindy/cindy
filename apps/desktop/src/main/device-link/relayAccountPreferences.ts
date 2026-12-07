/**
 * 读写 Chat Server 账号私有的 preferences(同账号中转目录,格式见 `@cindy/device-link` 的
 * relayAccountDirectory.ts)。
 *
 * 只在需要时请求:所有者电脑在正在用的中转变化时写一次、收到变更通知时读一次;加入方在打开中转页
 * 与等待用户回写链接时读。请求与读写规则(带 revision 写、冲突重试)在 account-preferences/。
 */
import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';

export { AccountPreferenceError } from '../account-preferences/accountPreferencesCore.js';

const preferences = createDesktopAccountPreferences('relay');

export function readAccountPreference(key: string): Promise<{ value: unknown; revision: number }> {
  return preferences.read(key);
}

/**
 * 读出当前值交给 `update`,写回它返回的新值;返回 `undefined` 表示不用改。
 * 别的设备同时写入时(REVISION_CONFLICT)按新值重来,最多几次。
 */
export function updateAccountPreference(key: string, update: (value: unknown) => unknown): Promise<void> {
  return preferences.update(key, update);
}
