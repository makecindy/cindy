// 类型声明隔离：避免 tsc 对 4.6 万行 cli-manifest.json 做字面量类型推导。
// 运行时（Vite/esbuild/Vitest/Node）仍直接加载真实 cli-manifest.json。
import type { CatalogEntry } from './cindy/catalog.js';

declare const manifest: CatalogEntry[];

export default manifest;
