/**
 * Electron 窗口侧的自定义提示词读取器。
 *
 * 静态 import app-settings/preferences 会把 deepLink（顶层 `electron` 导入）
 * 拉进 Node Host 的构建图：host 服务器经 scheduler-host / goal-host 复用多个
 * 桌面模块，而 host 的 electron stub 不提供全部具名导出，顶层链接即崩。因此
 * 这里用动态 import —— 静态图保持无 Electron，只有桌面进程真正执行到读取时
 * 才加载。Node Host 不注入、不调用。
 */
export async function readWindowUserPrompt(): Promise<string | undefined> {
  const { manageAppPreferences } = await import('../app-settings/preferences.js');
  const prefs = await manageAppPreferences('user-prompt');
  return typeof prefs.userPrompt === 'string' ? prefs.userPrompt : undefined;
}
