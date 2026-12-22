import type { ProviderModelRecord } from '../src/providerModelCatalog.js';

declare const catalog: {
  schemaVersion: number;
  generatedAt: string;
  providers: Record<string, ProviderModelRecord[]>;
};

export default catalog;
