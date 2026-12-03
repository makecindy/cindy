// 类型声明隔离：复用 en/common.json 作为唯一键名类型真源，避免 tsc 重复解析 12 套 2.5 万行 JSON。
// 运行时（Vite/esbuild/Vitest/Node）仍直接加载真实 common.json，i18n 键一致性由 pnpm check:i18n 保障。
import type en from '../en/common.json';

declare const common: typeof en;
export default common;
