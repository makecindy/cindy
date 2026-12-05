/**
 * Electron 窗口侧的自定义提示词读取器（module-level port setter）。
 *
 * 静态 import app-settings/preferences 会把 deepLink / trustedAppRenderer
 * （顶层 `electron` 导入）拉进 Node Host 的构建图：host 服务器经
 * session-runner / turnRunner / register.ts 复用本模块。即便改用动态
 * import 也躲不掉：esbuild 对 cjs 子 bundle 会内联动态导入并在
 * runtime-dependencies 插件上构建失败；对 esm 主 bundle 则留成运行时
 * 导入，而 Host dist 里没有 preferences.js，首次调用即 MODULE_NOT_FOUND。
 * 因此读取器的实现与本模块解耦（desktop-module-setters 模式）：桌面启动时经
 * setWindowUserPromptReader 注入真实现（userPromptWindowRead.desktop.ts，
 * 动态 import preferences.js）；Node Host 不注入，readWindowUserPrompt 返回
 * undefined（无窗口读不到当前值，admit 保留已存的启动提示词）。
 */
export type WindowUserPromptReader = () => Promise<string | undefined>;

let reader: WindowUserPromptReader | null = null;

/** 桌面启动注入（bootstrap-electron.ts）；传 null 恢复「无窗口」语义。 */
export function setWindowUserPromptReader(impl: WindowUserPromptReader | null): void {
  reader = impl;
}

export function readWindowUserPrompt(): Promise<string | undefined> {
  return reader ? reader() : Promise.resolve(undefined);
}
