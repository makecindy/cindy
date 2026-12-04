/**
 * setWindowUserPromptReader 的桌面实现：真正的窗口偏好读取。只有桌面进程
 * 加载本文件（bootstrap-electron.ts），Node Host 的构建图不含 preferences.js。
 */
import { setWindowUserPromptReader } from './userPromptWindowRead.js';

export function installWindowUserPromptReader(): void {
  setWindowUserPromptReader(async () => {
    const { manageAppPreferences } = await import('../app-settings/preferences.js');
    const prefs = await manageAppPreferences('user-prompt');
    return typeof prefs.userPrompt === 'string' ? prefs.userPrompt : undefined;
  });
}
