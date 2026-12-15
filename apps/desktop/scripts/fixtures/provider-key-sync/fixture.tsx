import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { ProviderConnectionDialog } from '../../../src/renderer/components/settings/ProviderConnectionDialog';
import type { CustomProviderConfig } from '@cindy/model-providers';

const initial: CustomProviderConfig = {
  id: 'key-sync-fixture', name: 'Key sync fixture', auth: { method: 'apiKey' },
  runtimes: {
    'claude-code': { baseUrl: 'https://fixture.example/anthropic', models: [{ id: 'fixture-model', name: 'Fixture model' }] },
    codex: { baseUrl: 'https://fixture.example/responses', models: [{ id: 'fixture-model', name: 'Fixture model' }] },
    pi: { baseUrl: 'https://fixture.example/chat', wireProtocol: 'openai-chat', models: [{ id: 'fixture-model', name: 'Fixture model', piApi: 'openai-completions' }] },
  },
};
const evidence: { config?: unknown; keys?: unknown } = {};
Object.assign(window, { keySyncEvidence: evidence });
function Page() {
  const [closed, setClosed] = useState(false);
  return closed ? <div data-ui-page-control>Fixture closed</div> : <ProviderConnectionDialog
    initial={initial} onSaved={() => setClosed(true)} onClose={() => setClosed(true)} />;
}
mountPage({
  host: ctx => ({
    safeStorageRead: async (key: string) => ctx.case === 'different-key' && key.endsWith('_pi')
      ? 'fake-independent-key' : 'fake-shared-key',
    maker: {
      listProviderPresets: async () => ({ presets: [] }),
      updateCustomProvider: async (config: unknown, keys: unknown) => {
        evidence.config = config; evidence.keys = keys; return { ok: true };
      },
    },
  }),
  render: () => <Page />,
});
