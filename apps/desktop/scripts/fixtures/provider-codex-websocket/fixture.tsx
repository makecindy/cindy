import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { ProviderConnectionDialog } from '../../../src/renderer/components/settings/ProviderConnectionDialog';
import type { CustomProviderConfig } from '@cindy/model-providers';

const initial: CustomProviderConfig = {
  id: 'codex-websocket-fixture',
  name: 'Codex WebSocket fixture',
  auth: { method: 'apiKey' },
  runtimes: {
    codex: {
      baseUrl: 'https://fixture.example/v1',
      models: [{ id: 'gpt-fixture', name: 'GPT fixture' }],
      supportsWebSockets: true,
    },
  },
};

const evidence: { config?: CustomProviderConfig } = {};
Object.assign(window, { webSocketEvidence: evidence });

function Page() {
  const [closed, setClosed] = useState(false);
  return closed ? (
    <div data-ui-page-control>Fixture closed</div>
  ) : (
    <ProviderConnectionDialog
      initial={initial}
      onSaved={() => setClosed(true)}
      onClose={() => setClosed(true)}
    />
  );
}

mountPage({
  host: () => ({
    safeStorageRead: async () => 'fixture-codex-key',
    maker: {
      listProviderPresets: async () => ({ presets: [] }),
      updateCustomProvider: async (config: CustomProviderConfig) => {
        evidence.config = config;
        return { ok: true };
      },
    },
  }),
  render: () => <Page />,
});
