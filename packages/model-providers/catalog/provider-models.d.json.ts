// 类型声明隔离：避免 tsc 对 7.7 万行生成的 provider-models.json 做字面量类型推导。
// 运行时（Vite/esbuild/Vitest/Node）仍直接加载真实 provider-models.json。
import type { ProviderModelRecord } from '../src/providerModelCatalog.js';

declare const catalog: {
  schemaVersion: number;
  generatedAt: string;
  providers: Record<string, ProviderModelRecord[]>;
};

export default catalog;
