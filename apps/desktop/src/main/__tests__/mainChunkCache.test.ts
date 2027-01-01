import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build, loadConfigFromFile } from 'vite';
import { expect, it } from 'vitest';
import type { ModelDescriptor } from '@cindy/maker-core';
import { BUNDLED_CATALOG, buildUserProvider, type AgentKind, type CatalogModel } from '@cindy/model-providers';
import { refreshCatalogDerivedModels } from '../maker-host/catalog-to-descriptors';
import { resolveSessionExecutionSelection, SessionModelUnavailableError } from '../maker-ipc/sessionExecutionSelection';

const root = path.resolve(__dirname, '../../..');
const nodeRequire = createRequire(import.meta.url);
const flash = 'deepseek/deepseek-v4-flash';
const managed = 'deepseek/deepseek-v4.1-flash';

interface Service {
  getCapabilities(agent: AgentKind): { availableModels: ModelDescriptor[] };
}

it('keeps session admission and catalog listeners on the same main chunk across repeated requires', async () => {
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.main.config.ts'), root);
  const conf = createRequire(nodeRequire.resolve('electron-store')).resolve('conf');
  const confRequire = createRequire(conf);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-main-cache-'));
  const chunk = path.join(dir, 'out/service.cjs');
  try {
    const entry = path.join(dir, 'service.js');
    fs.writeFileSync(entry, `
      export { default as Conf } from ${JSON.stringify(conf)};
      const capabilities = { pi: { availableModels: [] }, codex: { availableModels: [] }, 'claude-code': { availableModels: [] } };
      export const getCapabilities = agent => capabilities[agent];
    `);
    await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: loaded?.config.plugins,
      build: {
        minify: false,
        outDir: path.join(dir, 'out'),
        lib: { entry, formats: ['cjs'], fileName: () => 'service.cjs' },
        rollupOptions: {
          external: id => !id.startsWith('.') && !id.startsWith('\0') && !path.isAbsolute(id),
          output: { paths: id => confRequire.resolve(id) },
        },
      },
    });
    const admission: Service = nodeRequire(chunk);
    const listener: Service = nodeRequire(chunk);
    const relay = buildUserProvider({
      id: 'relay', name: 'Relay',
      runtimes: { pi: { baseUrl: 'https://relay.example/v1', models: [{ id: flash, name: flash }] } },
    });
    const xd = BUNDLED_CATALOG.providers.find(provider => provider.id === 'xd')!;
    const model: CatalogModel = { id: managed, name: managed, contextWindow: 128_000, efforts: [], defaultEffort: null };
    const gateway = { ...xd, models: { codex: [model] } };
    refreshCatalogDerivedModels(listener, { ...BUNDLED_CATALOG, providers: [relay, gateway] });
    const resolve = (agentKind: 'pi' | 'codex', model: string, providerId: string) => resolveSessionExecutionSelection({
      selection: { agentKind, model, providerId },
      availableAgents: ['pi', 'codex'],
      availableModels: admission.getCapabilities(agentKind).availableModels,
      hasCindyAiApiKey: true,
      providerRouting: {
        availability: {
          pi: [{ id: 'relay', name: 'Relay', models: [flash] }],
          codex: [{ id: 'xd', name: 'Cindy AI', models: [managed] }],
          'claude-code': [],
        },
        resolveDefaultProviderIdForModel: () => null,
      },
    });
    expect(resolve('pi', flash, 'relay')).toMatchObject({ agentKind: 'pi', model: flash, providerId: 'relay' });
    expect(resolve('codex', managed, 'xd')).toMatchObject({ agentKind: 'codex', model: managed, providerId: 'xd' });
    expect(listener).toBe(admission);
    expect(() => resolve('pi', flash, 'disconnected')).toThrow(/disconnected/);
    for (const restriction of [{ disabled: true }, { status: 'retired' }, { availability: 'requires_payment' }] as const) {
      const restricted = { ...gateway, models: { codex: [{ ...model, ...restriction }] } };
      refreshCatalogDerivedModels(listener, { ...BUNDLED_CATALOG, providers: [restricted] });
      expect(() => resolve('codex', managed, 'xd')).toThrow(SessionModelUnavailableError);
    }
    refreshCatalogDerivedModels(listener, { ...BUNDLED_CATALOG, providers: [] });
    expect(() => resolve('codex', managed, 'xd')).toThrow(SessionModelUnavailableError);
  } finally {
    delete nodeRequire.cache[chunk];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
